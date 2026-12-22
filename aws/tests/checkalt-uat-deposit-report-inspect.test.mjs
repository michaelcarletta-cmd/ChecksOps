import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BUS_UNIT_ID,
  METADATA_PATH,
  RUN_PATH,
  buildRunQueryBody,
  parseBusUnitId,
  commitDateRangeForNewYorkDay,
  inspectDepositReport,
  redact,
  rowsOf,
  uatLoginFromSecretJson,
} from '../../scripts/checkalt-uat-deposit-report-inspect.mjs';

const ENV = {
  CHECKALT_UAT_USER_ID: 'uat-user@example.test',
  CHECKALT_UAT_PASSWORD: 'Sup3rSecretPw!',
  CHECKALT_UAT_MERCHANT: 'lockbox5',
};
const TOKEN = 'eyJhbGciOiJSUzUxMiJ9.eyJleHAiOjF9.c2lnbmF0dXJlX3BhcnQ';

const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

const fakeCheckAlt = (overrides = {}) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    const path = new URL(url).pathname;
    if (overrides[path]) return overrides[path](init);
    if (path === '/public/jwtauth/authenticate') return response(200, TOKEN);
    if (path === METADATA_PATH) {
      return response(200, {
        queryPath: 'FreedomAdj_Deposits',
        rowType: 'APIItem',
        populatedFields: [{ name: 'transactionId', label: 'Transaction ID', dataType: 'Long' }],
        parameterDefs: [{ name: 'transactionCommitDate', dataType: 'Date', required: true }],
        defaultFilters: [{ name: 'busUnitId' }],
      });
    }
    if (path === RUN_PATH) {
      return response(200, {
        totalCount: 1,
        rows: [{ transactionId: 133589727, status: 'Accepted', depositAccountNumber: '1029004573', amount: 2191.3 }],
      });
    }
    return response(404, 'not found');
  };
  return { calls, fetchImpl };
};

test('commit date covers the whole New York day (standard time)', () => {
  assert.deepEqual(commitDateRangeForNewYorkDay('2026-11-25'), {
    min: '2026-11-25T05:00:00.000Z',
    max: '2026-11-26T04:59:59.999Z',
  });
});

test('commit date follows daylight saving time', () => {
  assert.deepEqual(commitDateRangeForNewYorkDay('2026-07-01'), {
    min: '2026-07-01T04:00:00.000Z',
    max: '2026-07-02T03:59:59.999Z',
  });
  // The day clocks go back (Nov 1 2026) is 25 hours long.
  assert.deepEqual(commitDateRangeForNewYorkDay('2026-11-01'), {
    min: '2026-11-01T04:00:00.000Z',
    max: '2026-11-02T04:59:59.999Z',
  });
  // The day clocks go forward (Mar 8 2026) is 23 hours long.
  assert.deepEqual(commitDateRangeForNewYorkDay('2026-03-08'), {
    min: '2026-03-08T05:00:00.000Z',
    max: '2026-03-09T03:59:59.999Z',
  });
});

test('bad dates are refused', () => {
  assert.throws(() => commitDateRangeForNewYorkDay('11/25/2026'), /YYYY-MM-DD/);
  assert.throws(() => commitDateRangeForNewYorkDay(undefined), /YYYY-MM-DD/);
});

test('request body uses the Freedom Adjustment business unit', () => {
  assert.equal(buildRunQueryBody('2026-11-25').busUnitId, BUS_UNIT_ID);
  assert.equal(buildRunQueryBody('2026-11-25', '3129254573').busUnitId, 3129254573);
});

test('business unit must be a positive whole number', () => {
  assert.equal(parseBusUnitId('207841'), 207841);
  for (const bad of ['0', '-1', '12.5', 'abc', '', '1234567890123']) {
    assert.throws(() => parseBusUnitId(bad), /positive whole number/);
  }
});

test('redact removes tokens, passwords and long digit runs', () => {
  const out = redact({ t: TOKEN, p: ENV.CHECKALT_UAT_PASSWORD, acct: '1029004573', id: 133589727, cents: 2191 }, [ENV.CHECKALT_UAT_PASSWORD]);
  assert.ok(!out.includes(TOKEN));
  assert.ok(!out.includes(ENV.CHECKALT_UAT_PASSWORD));
  assert.ok(!out.includes('1029004573'));
  assert.ok(out.includes('…4573'));
  assert.ok(out.includes('…9727'));
  assert.ok(out.includes('2191'));
});

test('rowsOf reads rows, results or a bare array', () => {
  assert.equal(rowsOf({ rows: [1, 2] }).length, 2);
  assert.equal(rowsOf({ results: [1] }).length, 1);
  assert.equal(rowsOf([1, 2, 3]).length, 3);
  assert.equal(rowsOf({ totalCount: 0 }).length, 0);
});

test('happy path: three read-only calls to the UAT host with merchant lockbox5', async () => {
  const { calls, fetchImpl } = fakeCheckAlt();
  const report = await inspectDepositReport({ env: ENV, date: '2026-11-25', fetchImpl });
  assert.equal(report.ok, true);
  assert.deepEqual(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`), [
    'POST /public/jwtauth/authenticate',
    `GET ${METADATA_PATH}`,
    `POST ${RUN_PATH}`,
  ]);
  for (const c of calls) {
    assert.equal(new URL(c.url).origin, 'https://uatapi.checkalt.com');
    assert.equal(c.headers.merchant, 'lockbox5');
  }
  assert.equal(calls[2].headers.Authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(calls[2].body).transactionCommitDate, {
    min: '2026-11-25T05:00:00.000Z',
    max: '2026-11-26T04:59:59.999Z',
  });
  assert.deepEqual(report.metadata.columns, [{ name: 'transactionId', label: 'Transaction ID', dataType: 'Long' }]);
  assert.equal(report.run.rowCount, 1);
  assert.ok(report.run.rowFields.includes('transactionId'));
});

test('nothing secret reaches the report', async () => {
  const { fetchImpl } = fakeCheckAlt();
  const report = await inspectDepositReport({ env: ENV, date: '2026-11-25', fetchImpl });
  const text = JSON.stringify(report);
  assert.ok(!text.includes(TOKEN));
  assert.ok(!text.includes(ENV.CHECKALT_UAT_PASSWORD));
  assert.ok(!text.includes(ENV.CHECKALT_UAT_USER_ID));
  assert.ok(!text.includes('1029004573'));
});

test('jwtauth sign-in sends the form fields CheckAlt documents', async () => {
  const { calls, fetchImpl } = fakeCheckAlt();
  await inspectDepositReport({ env: ENV, date: '2026-11-25', fetchImpl });
  assert.equal(calls[0].headers['Content-Type'], 'application/x-www-form-urlencoded');
  const form = new URLSearchParams(calls[0].body);
  assert.equal(form.get('userId'), ENV.CHECKALT_UAT_USER_ID);
  assert.equal(form.get('password'), ENV.CHECKALT_UAT_PASSWORD);
});

test('--sign-in fincapture uses only the FinCapture door, with no fallback', async () => {
  const { calls, fetchImpl } = fakeCheckAlt({
    '/public/fincapture/authenticate': () => response(404, 'no'),
  });
  const report = await inspectDepositReport({ env: ENV, date: '2026-11-25', signIn: 'fincapture', fetchImpl });
  assert.equal(report.ok, false);
  assert.equal(report.stoppedAt, 'auth');
  assert.deepEqual(calls.map((c) => new URL(c.url).pathname), ['/public/fincapture/authenticate']);
  assert.deepEqual(JSON.parse(calls[0].body), { userName: ENV.CHECKALT_UAT_USER_ID, password: ENV.CHECKALT_UAT_PASSWORD });
});

test('an unknown sign-in door is refused before any call', async () => {
  await assert.rejects(
    inspectDepositReport({ env: ENV, date: '2026-11-25', signIn: 'other', fetchImpl: async () => { throw new Error('no network'); } }),
    /jwtauth or fincapture/,
  );
});

test("CheckAlt's error message is shown, redacted", async () => {
  const { fetchImpl } = fakeCheckAlt({
    [METADATA_PATH]: () => response(404, { httpCode: '404', message: 'Query not found' }),
    [RUN_PATH]: () => response(500, { httpCode: '500', message: "Invalid Request: Couldn't find business unit for id 207841" }),
  });
  const report = await inspectDepositReport({ env: ENV, date: '2026-11-25', fetchImpl });
  assert.equal(report.ok, false);
  assert.equal(report.metadata.message, 'Query not found');
  assert.equal(report.run.message, "Invalid Request: Couldn't find business unit for id …7841");
  assert.equal(report.run.httpCode, '500');
});

test('stops after a failed sign-in and calls nothing else', async () => {
  const { calls, fetchImpl } = fakeCheckAlt({
    '/public/jwtauth/authenticate': () => response(403, 'bad credentials'),
  });
  const report = await inspectDepositReport({ env: ENV, date: '2026-11-25', fetchImpl });
  assert.equal(report.ok, false);
  assert.equal(report.stoppedAt, 'auth');
  assert.equal(calls.length, 1);
});

test('refuses to run without a login', async () => {
  await assert.rejects(
    inspectDepositReport({ env: {}, date: '2026-11-25', fetchImpl: async () => { throw new Error('no network'); } }),
    /not set/,
  );
});

test('only the CheckAlt UAT login is kept from the provider secret JSON', () => {
  const login = uatLoginFromSecretJson(JSON.stringify({
    ...ENV,
    MOOV_SANDBOX_SECRET_KEY: 'other-provider-key',
    CHECKALT_PASSWORD: 'production-password',
  }));
  assert.deepEqual(Object.keys(login).sort(), ['CHECKALT_UAT_MERCHANT', 'CHECKALT_UAT_PASSWORD', 'CHECKALT_UAT_USER_ID']);
  assert.equal(login.CHECKALT_UAT_PASSWORD, ENV.CHECKALT_UAT_PASSWORD);
  assert.throws(() => uatLoginFromSecretJson('not json'), /not a JSON object/);
});

test('a production-looking merchant is never sent', async () => {
  const { calls, fetchImpl } = fakeCheckAlt();
  await inspectDepositReport({ env: { ...ENV, CHECKALT_UAT_MERCHANT: 'prod-merchant' }, date: '2026-11-25', fetchImpl });
  for (const c of calls) assert.equal(c.headers.merchant, 'lockbox5');
});
