// scripts/jobnimbus-check.mjs and its workflow: what it asks JobNimbus and what it prints, against a stand-in.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { API, FILES, NOTE, PICTURE, PRACTICE_CLAIM, Stop, UPLOADS, run } from '../../scripts/jobnimbus-check.mjs';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const KEY = 'jn-key-never-print';
const JOB = { jnid: 'job1abc', number: '1001', name: 'ChecksOps Test roof', date_updated: 1_800_000_000, 'Insurance Claim #': PRACTICE_CLAIM, address_line1: '9 Private Road' };
const PRIVATE = [KEY, 'job1abc', 'Private Road', 'note1abc', 'file1abc', 'signature'];
const S3 = 'https://files.s3.us-west-2.amazonaws.com/up?signature=x';

const jobnimbus = ({ job = JOB, jobs = [job], refuse, slotUrl = S3, putStatus = 200, listedAfter = 0, download = S3, ignoresDates = false, noteBack = NOTE } = {}) => {
  const state = { calls: [], lines: [], lists: 0 };
  const reply = (body, status = 200, headers = {}) => ({ status, headers: new Headers(headers), json: async () => body, arrayBuffer: async () => body });
  const fetchImpl = async (raw, { method, headers, body, redirect }) => {
    const url = new URL(raw);
    const ours = ['app.jobnimbus.com', 'api.jobnimbus.com'].includes(url.hostname);
    assert.equal(headers.Authorization, ours ? `Bearer ${KEY}` : undefined, 'the key goes to JobNimbus only');
    assert.ok(['error', 'manual'].includes(redirect));
    const place = `${url.origin}${url.pathname}`;
    state.calls.push(`${method} ${place}`);
    if (refuse?.[place]) return reply({ detail: 'secret detail' }, refuse[place]);
    const must = url.searchParams.has('filter') ? JSON.parse(url.searchParams.get('filter')).must : [];
    if (place === `${API}/jobs`) {
      assert.equal(url.searchParams.get('size'), '2');
      assert.ok(must.some((part) => part.term?.number === '1001'), 'every list names the one job');
      const range = must.find((part) => part.range)?.range.date_updated;
      const kept = !range || ignoresDates ? jobs : jobs.filter((row) => row.date_updated >= range.gte && row.date_updated <= (range.lte ?? Infinity));
      return reply({ count: kept.length, results: kept });
    }
    if (place === `${API}/jobs/${job.jnid}`) return reply(job, 200, { 'X-RateLimit-Limit': '100' });
    if (method === 'POST' && place === `${API}/activities`) { state.note = JSON.parse(body); return reply({ jnid: 'note1abc' }); }
    if (place === `${API}/activities/note1abc`) return reply({ note: noteBack, primary: { id: job.jnid } });
    if (method === 'POST' && place === UPLOADS) { state.slot = JSON.parse(body); return reply({ data: { url: slotUrl, jnid: 'file1abc' } }); }
    if (method === 'PUT') { state.sent = body; return reply(null, putStatus); }
    if (place === `${API}/files`) { state.lists += 1; return reply({ files: state.lists > listedAfter ? [{ jnid: 'file1abc', record_type_name: 'Photo' }] : [] }); }
    if (place === `${FILES}/file1abc`) return reply(null, 302, { location: download });
    if (raw === S3) return reply(PICTURE);
    throw new Error(`unexpected ${method} ${raw}`);
  };
  const go = (mode, over = {}) => run({ mode, apiKey: KEY, jobNumber: '1001', fetchImpl, log: (line) => state.lines.push(line), wait: async () => {}, ...over });
  const quiet = () => { for (const secret of PRIVATE) assert.equal(state.lines.join('\n').includes(secret), false, secret); };
  return { state, go, quiet };
};

test('look only reads, and names the field that holds the claim number', async () => {
  const { state, go, quiet } = jobnimbus();
  assert.deepEqual(await go('look'), { changed: false, answers: { signIn: true, claimField: true, byChange: true, limits: true } });
  assert.ok(state.calls.every((call) => call.startsWith('GET ')));
  assert.match(state.lines.join('\n'), /in: "Insurance Claim #"/);
  assert.equal(state.lines.at(-1), 'Nothing was changed.');
  quiet();
});

test('look says no when a thing does not work', async () => {
  const { answers } = await jobnimbus({ job: { ...JOB, 'Insurance Claim #': 'other' }, ignoresDates: true }).go('look');
  assert.deepEqual([answers.claimField, answers.byChange], [false, false]);
});

test('write adds one note and one picture to the practice job and reads them back', async () => {
  const { state, go, quiet } = jobnimbus({ listedAfter: 2 });
  const { changed, answers } = await go('write');
  assert.equal(changed, true);
  assert.deepEqual(Object.entries(answers).filter(([, ok]) => ok !== true), []);
  assert.deepEqual([state.note.note, state.note.record_type_name, state.note.primary], [NOTE, 'Note', { id: 'job1abc' }]);
  assert.deepEqual([state.slot.related, state.slot.filename], [['job1abc'], 'checksops-test.png']);
  assert.ok(PICTURE.equals(state.sent));
  assert.equal(state.calls.filter((call) => !call.startsWith('GET ')).length, 3);
  quiet();
  // What does not work is an answer, not a crash. A download address that is not trusted is not followed.
  const poor = await jobnimbus({ listedAfter: 99, noteBack: 'changed', download: 'https://elsewhere.example/x' }).go('write');
  assert.deepEqual([poor.answers.note, poor.answers.fileListed, poor.answers.fileDownload], [false, false, false]);
});

test('it stops before writing when the job is not the practice job or anything is not as expected', async () => {
  for (const [options, over, message] of [
    [{}, { apiKey: '' }, /not saved/],
    [{}, { jobNumber: '1001"}' }, /practice job's number/],
    [{ job: { ...JOB, name: 'Smith roof' } }, {}, /does not start with "ChecksOps Test"/],
    [{ jobs: [] }, {}, /exactly one job/],
    [{ jobs: [JOB, JOB] }, {}, /exactly one job/],
    [{ job: { ...JOB, number: '2002' } }, {}, /exactly one job/],
    [{ job: { ...JOB, jnid: '../x' } }, {}, /no id/],
    [{ refuse: { [`${API}/jobs`]: 403 } }, {}, /refused to list jobs \(403\)/],
    [{ refuse: { [`${API}/jobs`]: 500 } }, {}, /answered 500/],
  ]) {
    const { state, go, quiet } = jobnimbus(options);
    await assert.rejects(go('write', over), (error) => error instanceof Stop && message.test(error.message) && ![...PRIVATE, 'secret detail'].some((secret) => error.message.includes(secret)), String(message));
    assert.ok(state.calls.every((call) => call.startsWith('GET ')), String(message));
    quiet();
  }
  await assert.rejects(jobnimbus().go('delete'), /look or write/);
  for (const [options, message] of [
    [{ refuse: { [`${API}/activities`]: 403 } }, /refused to add a note/],
    [{ slotUrl: 'https://elsewhere.example/up' }, /not one this script trusts/],
    [{ slotUrl: 'https://amazonaws.com.example/up' }, /not one this script trusts/],
    [{ slotUrl: 'http://files.s3.amazonaws.com/up' }, /not one this script trusts/],
  ]) {
    const { state, go } = jobnimbus(options);
    await assert.rejects(go('write'), message);
    assert.equal(state.sent, undefined);
  }
  await assert.rejects(jobnimbus({ putStatus: 500 }).go('write'), /the file did not arrive/);
});

test('the workflow: by hand, from main, an approved commit for write, the key in the last step only', () => {
  const workflow = read('.github/workflows/jobnimbus-check.yml');
  assert.match(workflow, /^on:\n {2}workflow_dispatch:\n/m);
  assert.doesNotMatch(workflow, /\b(push|pull_request|schedule|workflow_run):/);
  assert.match(workflow, /test "\$GITHUB_REF" = "refs\/heads\/main"/);
  assert.match(workflow, /write\) test "\$INPUT_APPROVED_COMMIT" = "\$GITHUB_SHA"/);
  assert.match(workflow, /^permissions:\n {2}contents: read\n\n/m);
  assert.equal(workflow.match(/secrets\./g).length, 1);
  assert.ok(workflow.indexOf('secrets.JOBNIMBUS_TEST_API_KEY') > workflow.indexOf('- name: Look or write'));
  for (const block of workflow.split(/\n {6}- /).slice(1)) if (block.includes('run:')) assert.doesNotMatch(block.slice(block.indexOf('run:')), /\$\{\{/);
  for (const uses of workflow.match(/uses: .*/g)) assert.match(uses, /@[0-9a-f]{40}$/);
});
