#!/usr/bin/env node
/**
 * Read-only CheckAlt UAT deposit report inspect.
 *
 * Runs the saved Clearingworks query CheckAlt built for Freedom Adjustment
 * (FreedomAdj_Deposits) on the CheckAlt TEST system only, so we can see the
 * report's real columns and one day of rows before the app depends on it.
 *
 * It makes exactly these calls and nothing else:
 *   1. POST /public/jwtauth/authenticate (the sign-in CheckAlt documents for this login;
 *      --sign-in fincapture uses /public/fincapture/authenticate instead). One door per run, no fallback.
 *   2. GET  /query/getQueryMetadata/FreedomAdj_Deposits
 *   3. POST /query/runQuery/FreedomAdj_Deposits   (a search; it changes nothing)
 *
 * Host is fixed to https://uatapi.checkalt.com and the merchant header to lockbox5
 * (sandbox-credentials.mjs). The login comes from CHECKALT_UAT_USER_ID /
 * CHECKALT_UAT_PASSWORD in the environment and is never printed. Output is a
 * redacted JSON summary: tokens removed, long digit runs cut to their last 4.
 *
 * Usage: node scripts/checkalt-uat-deposit-report-inspect.mjs --date 2026-11-25 [--sign-in jwtauth|fincapture] [--bus-unit-id 207841]
 *        <staging provider secret JSON> | node scripts/checkalt-uat-deposit-report-inspect.mjs --date 2026-11-25 --secret-stdin
 * With --secret-stdin only the CHECKALT_UAT_* fields are kept from the JSON; nothing else is read.
 * Workflow: .github/workflows/inspect-staging-checkalt-deposit-report.yml
 */
import { pathToFileURL } from 'node:url';
import {
  CHECKALT_UAT_HOST,
  merchantHeaderForCheckAltUat,
} from '../aws/functions/api/sandbox-credentials.mjs';

export const QUERY_NAME = 'FreedomAdj_Deposits';
/** Freedom Adjustment's business unit in CheckAlt's own example request. */
export const BUS_UNIT_ID = 207841;
export const SIGN_IN_PATHS = {
  jwtauth: '/public/jwtauth/authenticate',
  fincapture: '/public/fincapture/authenticate',
};
export const DEFAULT_SIGN_IN = 'jwtauth';
export const METADATA_PATH = `/query/getQueryMetadata/${QUERY_NAME}`;
export const RUN_PATH = `/query/runQuery/${QUERY_NAME}`;
export const MAX_SAMPLE_ROWS = 3;
const MAX_TEXT = 4000;

class InspectError extends Error {}

/** Offset of America/New_York from UTC, in minutes, at the given instant (-300 or -240). */
const newYorkOffsetMinutes = (instant) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    timeZoneName: 'longOffset',
  }).formatToParts(instant);
  const name = parts.find((p) => p.type === 'timeZoneName')?.value || 'GMT-05:00';
  const m = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
  if (!m) return -300;
  const sign = m[1] === '-' ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3]));
};

/** Start of a New York calendar day as a UTC Date. */
const newYorkMidnightUtc = (y, mo, d) => {
  // Take the offset that is in force at the resulting midnight itself (clocks change at 2 AM,
  // so the noon offset is wrong for midnight on the two changeover days).
  const wallMidnight = Date.UTC(y, mo - 1, d);
  let instant = wallMidnight - newYorkOffsetMinutes(new Date(wallMidnight + 12 * 3_600_000)) * 60_000;
  instant = wallMidnight - newYorkOffsetMinutes(new Date(instant)) * 60_000;
  return new Date(instant);
};

/**
 * The whole New York day as CheckAlt's transactionCommitDate filter:
 * from that day's midnight to one millisecond before the next midnight, in UTC ISO form.
 */
export const commitDateRangeForNewYorkDay = (date) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  if (!m) throw new InspectError('date must be YYYY-MM-DD');
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const start = newYorkMidnightUtc(y, mo, d);
  if (Number.isNaN(start.getTime()) || start.getUTCFullYear() < 2020) throw new InspectError('date out of range');
  const nextDay = new Date(Date.UTC(y, mo - 1, d + 1));
  const next = newYorkMidnightUtc(nextDay.getUTCFullYear(), nextDay.getUTCMonth() + 1, nextDay.getUTCDate());
  return { min: start.toISOString(), max: new Date(next.getTime() - 1).toISOString() };
};

/** A business unit id: a positive whole number of at most 12 digits. */
export const parseBusUnitId = (value = BUS_UNIT_ID) => {
  const s = String(value ?? '').trim();
  if (!/^[1-9]\d{0,11}$/.test(s)) throw new InspectError('bus unit id must be a positive whole number');
  return Number(s);
};

export const buildRunQueryBody = (date, busUnitId = BUS_UNIT_ID) => ({
  busUnitId: parseBusUnitId(busUnitId),
  transactionCommitDate: commitDateRangeForNewYorkDay(date),
});

/** Removes tokens and cuts any run of 6+ digits to its last 4 (account, routing, check numbers). */
export const redact = (value, secrets = []) => {
  let s = typeof value === 'string' ? value : JSON.stringify(value);
  if (s === undefined) return '';
  for (const secret of secrets) {
    if (secret && String(secret).length >= 4) s = s.split(String(secret)).join('<redacted>');
  }
  return s
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '<token>')
    .replace(/\d{6,}/g, (run) => `…${run.slice(-4)}`);
};

/** redact() applied to every value inside an object or array; the shape stays valid JSON. */
export const redactDeep = (value, secrets = [], depth = 0) => {
  if (depth > 8) return '<deep>';
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isInteger(value) && Math.abs(value) >= 100000 ? redact(String(value), secrets) : value;
  if (typeof value === 'string') return redact(value, secrets);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, secrets, depth + 1));
  if (typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v, secrets, depth + 1)]));
  }
  return null;
};

const parseJson = (text) => {
  try { return JSON.parse(text); } catch { return null; }
};

const parseToken = (text) => {
  const raw = String(text || '').trim();
  const json = parseJson(raw);
  if (typeof json === 'string') return json;
  if (json && typeof json === 'object') return json.token || json.jwt || json.accessToken || json.access_token || null;
  return raw.split('.').length === 3 ? raw : null;
};

/** Rows from whichever list the query result uses. */
export const rowsOf = (json) => {
  if (Array.isArray(json)) return json;
  if (!json || typeof json !== 'object') return [];
  for (const key of ['rows', 'results', 'items', 'data']) {
    if (Array.isArray(json[key])) return json[key];
  }
  return [];
};

/** Every leaf field path in a row, e.g. transaction.systemId. */
export const fieldPaths = (value, prefix = '', depth = 0, out = new Set()) => {
  if (depth > 5 || value === null || typeof value !== 'object') {
    if (prefix) out.add(prefix);
    return out;
  }
  if (Array.isArray(value)) {
    if (value.length) fieldPaths(value[0], `${prefix}[]`, depth + 1, out);
    else if (prefix) out.add(`${prefix}[]`);
    return out;
  }
  for (const [k, v] of Object.entries(value)) fieldPaths(v, prefix ? `${prefix}.${k}` : k, depth + 1, out);
  return out;
};

/** CheckAlt's own error text (message / httpCode), redacted, when the body carries one. */
const messageOf = (json, secrets) => {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return {};
  const out = {};
  if (typeof json.message === 'string') out.message = redact(json.message.slice(0, 500), secrets);
  if (json.httpCode !== undefined && json.httpCode !== null) out.httpCode = redact(String(json.httpCode).slice(0, 20), secrets);
  return out;
};

export const summarizeMetadata = (status, text, secrets) => {
  const json = parseJson(text);
  const base = { httpStatus: status };
  if (!json || typeof json !== 'object') return { ...base, body: redact(String(text).slice(0, MAX_TEXT), secrets) };
  const columns = (json.populatedFields || []).map((f) => ({
    name: f?.name ?? null,
    label: f?.label ?? null,
    dataType: f?.dataType ?? null,
  }));
  const filters = (json.parameterDefs || []).map((p) => ({
    name: p?.name ?? null,
    dataType: p?.dataType ?? null,
    required: p?.required ?? null,
  }));
  return {
    ...base,
    ...messageOf(json, secrets),
    queryPath: json.queryPath ?? null,
    rowType: json.rowType ?? null,
    columns,
    filters,
    defaultFilters: (json.defaultFilters || []).map((f) => f?.name ?? null),
    otherKeys: Object.keys(json).filter((k) => !['queryPath', 'rowType', 'populatedFields', 'parameterDefs', 'defaultFilters'].includes(k)),
  };
};

export const summarizeRun = (status, text, secrets) => {
  const json = parseJson(text);
  const base = { httpStatus: status };
  if (json === null) return { ...base, body: redact(String(text).slice(0, MAX_TEXT), secrets) };
  const rows = rowsOf(json);
  const paths = new Set();
  for (const row of rows.slice(0, 50)) fieldPaths(row, '', 0, paths);
  return {
    ...base,
    ...messageOf(json, secrets),
    topLevelKeys: Array.isArray(json) ? ['<array>'] : Object.keys(json),
    totalCount: Array.isArray(json) ? rows.length : (json.totalCount ?? null),
    rowCount: rows.length,
    rowFields: [...paths].sort(),
    sampleRows: redactDeep(rows.slice(0, MAX_SAMPLE_ROWS), secrets),
    ...(rows.length === 0 ? { body: redact(String(text).slice(0, MAX_TEXT), secrets) } : {}),
  };
};

const ALLOWED = new Set([
  ...Object.values(SIGN_IN_PATHS).map((p) => `POST ${p}`),
  `GET ${METADATA_PATH}`,
  `POST ${RUN_PATH}`,
]);

const guardedFetch = (fetchImpl) => async (method, path, init) => {
  if (!ALLOWED.has(`${method} ${path}`)) throw new InspectError(`refused: ${method} ${path} is not on the read-only list`);
  return fetchImpl(`${CHECKALT_UAT_HOST}${path}`, { ...init, method });
};

export async function inspectDepositReport({
  env = process.env,
  date,
  signIn = DEFAULT_SIGN_IN,
  busUnitId = BUS_UNIT_ID,
  fetchImpl = fetch,
} = {}) {
  const authPath = SIGN_IN_PATHS[signIn];
  if (!authPath) throw new InspectError('sign-in must be jwtauth or fincapture');
  const user = env.CHECKALT_UAT_USER_ID;
  const pass = env.CHECKALT_UAT_PASSWORD;
  if (!user || !pass) throw new InspectError('CHECKALT_UAT_USER_ID / CHECKALT_UAT_PASSWORD not set');
  const secrets = [user, pass];
  const merchant = merchantHeaderForCheckAltUat(env.CHECKALT_UAT_MERCHANT);
  const call = guardedFetch(fetchImpl);
  const runBody = buildRunQueryBody(date, busUnitId);

  const report = {
    host: CHECKALT_UAT_HOST,
    merchant,
    query: QUERY_NAME,
    date,
    signIn,
    request: runBody,
  };

  const finCapture = signIn === 'fincapture';
  const authRes = await call('POST', authPath, {
    headers: finCapture
      ? { 'Content-Type': 'application/json', merchant }
      : { 'Content-Type': 'application/x-www-form-urlencoded', merchant },
    body: finCapture
      ? JSON.stringify({ userName: user, password: pass })
      : new URLSearchParams({ userId: user, password: pass }).toString(),
  });
  const authText = await authRes.text();
  const tok = authRes.ok ? parseToken(authText) : null;
  report.auth = {
    path: authPath,
    httpStatus: authRes.status,
    token: tok ? 'received' : 'none',
    ...(tok ? {} : { body: redact(authText.slice(0, 300), secrets) }),
  };
  if (!tok) return { ...report, ok: false, stoppedAt: 'auth' };
  const token = tok.replace(/^"|"$/g, '');
  secrets.push(token);

  const headers = {
    Authorization: `Bearer ${token}`,
    merchant,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };

  const meta = await call('GET', METADATA_PATH, { headers });
  report.metadata = summarizeMetadata(meta.status, await meta.text(), secrets);

  const run = await call('POST', RUN_PATH, { headers, body: JSON.stringify(runBody) });
  report.run = summarizeRun(run.status, await run.text(), secrets);

  report.ok = meta.ok && run.ok;
  return report;
}

const argValue = (argv, name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

/** Only the CHECKALT_UAT_* login fields from a provider-secrets JSON; every other key is dropped. */
export const uatLoginFromSecretJson = (text) => {
  const json = parseJson(String(text || '').trim());
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new InspectError('secret on stdin is not a JSON object');
  return {
    CHECKALT_UAT_USER_ID: json.CHECKALT_UAT_USER_ID || '',
    CHECKALT_UAT_PASSWORD: json.CHECKALT_UAT_PASSWORD || '',
    CHECKALT_UAT_MERCHANT: json.CHECKALT_UAT_MERCHANT || '',
  };
};

const readStdin = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
};

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try {
    const date = argValue(process.argv, '--date');
    const env = process.argv.includes('--secret-stdin') ? uatLoginFromSecretJson(await readStdin()) : process.env;
    const report = await inspectDepositReport({
      env,
      date,
      signIn: argValue(process.argv, '--sign-in') ?? DEFAULT_SIGN_IN,
      busUnitId: argValue(process.argv, '--bus-unit-id') ?? BUS_UNIT_ID,
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = report.ok ? 0 : 1;
  } catch (error) {
    const message = error instanceof InspectError ? error.message : `unexpected ${error?.name || 'error'}`;
    process.stdout.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
    process.exitCode = 2;
  }
}
