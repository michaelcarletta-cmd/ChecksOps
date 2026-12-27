#!/usr/bin/env node
/**
 * Tries JobNimbus's API on one practice job (.github/workflows/jobnimbus-check.yml), before any of
 * docs/JOBNIMBUS_TWO_WAY_DESIGN.md is built. It answers §9's V1 to V4 and V7.
 *
 *   look   reads only: the practice job, which field holds its claim number, whether jobs can be asked for by last change
 *   write  the same, then adds one note and one tiny picture to that job and reads them back
 *
 * It only ever touches a job whose name starts with "ChecksOps Test". The repository's logs are public, so it prints
 * answers (yes, no, a status code, a field's name), never the key, an id, an address or anything read from a record.
 *
 * Formats: JobNimbus's public reference, documenter.getpostman.com/view/3919598/S11PpG4x.
 */
import { pathToFileURL } from 'node:url';

export const API = 'https://app.jobnimbus.com/api1';
export const UPLOADS = 'https://api.jobnimbus.com/files/v1/uploads/url';
export const FILES = 'https://app.jobnimbus.com/files';
export const PRACTICE_NAME = 'ChecksOps Test';
export const PRACTICE_CLAIM = 'CHECKSOPS-TEST-001';
export const NOTE = 'ChecksOps test note. Safe to ignore.';
/** A one-pixel picture. */
export const PICTURE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const PICTURE_TYPE = 2; // the reference's own example for a photo

export class Stop extends Error {}

const ID = /^[A-Za-z0-9_-]{2,64}$/;
const hostIs = (url, ...domains) => url.protocol === 'https:' && domains.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`));
const filter = (...must) => encodeURIComponent(JSON.stringify({ must }));
/** A field's name for the log: a company names its own fields, so only plain characters, cut short. */
const fieldName = (name) => name.replace(/[^\w .#/-]/g, '?').slice(0, 60);

export async function run({ mode, apiKey, jobNumber, fetchImpl = fetch, log = console.log, wait = (ms) => new Promise((done) => { setTimeout(done, ms); }) }) {
  if (!['look', 'write'].includes(mode)) throw new Stop('mode must be look or write');
  if (!apiKey) throw new Stop('JOBNIMBUS_TEST_API_KEY is not saved in the repository secrets yet.');
  if (!/^[A-Za-z0-9-]{1,30}$/.test(jobNumber || '')) throw new Stop('Give the practice job\'s number, as JobNimbus shows it.');

  const send = (url, { method = 'GET', body, headers = {}, redirect = 'error' } = {}) => fetchImpl(url, { method, body, headers, redirect, signal: AbortSignal.timeout(20_000) });
  const signedIn = (url, { method, json, redirect } = {}) => send(url, {
    method,
    redirect,
    headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}`, ...(json ? { 'Content-Type': 'application/json' } : {}) },
    ...(json ? { body: JSON.stringify(json) } : {}),
  });
  const call = async (what, url, options) => {
    const response = await signedIn(url, options);
    if (response.status === 401 || response.status === 403) throw new Stop(`JobNimbus refused to ${what} (${response.status}): the key is wrong, or its access profile does not allow this.`);
    if (response.status < 200 || response.status > 299) throw new Stop(`JobNimbus answered ${response.status} when asked to ${what}.`);
    return { body: await response.json(), headers: response.headers };
  };
  const answers = {};
  const answer = (key, value, text) => { answers[key] = value; log(`${value === true ? 'YES' : value === false ? 'NO ' : '   '} ${text}`); };
  /** JobNimbus may need a moment before a new record is listed. */
  const soon = async (look) => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (attempt) await wait(3000);
      if (await look()) return true;
    }
    return false;
  };

  // The practice job, and no other. At most two rows are asked for.
  const byNumber = { term: { number: jobNumber } };
  const list = async (...must) => (await call('list jobs', `${API}/jobs?size=2&filter=${filter(...must)}`)).body.results;
  const found = await list(byNumber);
  if (!Array.isArray(found)) throw new Stop('JobNimbus answered the job list in a form this script does not know.');
  if (found.length !== 1 || String(found[0].number) !== jobNumber) throw new Stop('That number did not give exactly one job. Nothing was changed.');
  const { jnid } = found[0];
  if (!ID.test(jnid || '')) throw new Stop('The job has no id this script recognises.');
  const { body: job, headers } = await call('read a job', `${API}/jobs/${jnid}`);
  if (job.jnid !== jnid || !String(job.name || '').trim().toLowerCase().startsWith(PRACTICE_NAME.toLowerCase())) {
    throw new Stop(`That job's name does not start with "${PRACTICE_NAME}". Nothing was changed.`);
  }
  answer('signIn', true, 'The key works, and the practice job can be read.');

  const holding = Object.entries(job).filter(([, value]) => String(value ?? '').trim().toUpperCase() === PRACTICE_CLAIM).map(([name]) => name);
  answer('claimField', holding.length > 0, holding.length
    ? `The claim number is on the job, in: ${holding.map((name) => `"${fieldName(name)}"`).join(', ')}.`
    : `No field on the job holds exactly ${PRACTICE_CLAIM}.`);

  const changed = Number(job.date_updated);
  if (Number.isFinite(changed)) {
    const inside = await list(byNumber, { range: { date_updated: { gte: changed - 1, lte: changed + 1 } } });
    const outside = await list(byNumber, { range: { date_updated: { gte: changed + 86_400 } } });
    answer('byChange', inside?.length === 1 && outside?.length === 0, 'Jobs can be asked for by when they last changed.');
  } else answer('byChange', false, 'The job does not say when it last changed.');

  const limits = [...headers].filter(([name]) => /rate-?limit/i.test(name)).map(([name]) => name);
  answer('limits', limits.length > 0, limits.length ? `JobNimbus states a rate limit, in: ${limits.map(fieldName).join(', ')}.` : 'JobNimbus does not state a rate limit in its answers.');
  if (mode === 'look') {
    log('Nothing was changed.');
    return { changed: false, answers };
  }

  // One note.
  const { body: note } = await call('add a note', `${API}/activities`, {
    method: 'POST', json: { note: NOTE, record_type_name: 'Note', date_created: Math.floor(Date.now() / 1000), primary: { id: jnid } },
  });
  log('    A note was added.');
  if (ID.test(note?.jnid || '')) {
    const { body: again } = await call('read a note', `${API}/activities/${note.jnid}`);
    answer('note', again.note === NOTE && again.primary?.id === jnid, 'The note is on the practice job, word for word.');
  } else answer('note', false, 'JobNimbus did not answer with an id for the note.');

  // One picture: ask for an address, then send the bytes there without the key.
  const { body: slot } = await call('start a file upload', UPLOADS, {
    method: 'POST', json: { isPrivate: false, related: [jnid], type: PICTURE_TYPE, filename: 'checksops-test.png', description: 'ChecksOps test picture. Safe to delete.' },
  });
  const fileId = slot?.data?.jnid;
  if (!ID.test(fileId || '') || !URL.canParse(slot?.data?.url)) throw new Stop('JobNimbus did not answer with an upload address. The note was added; no file was.');
  const address = new URL(slot.data.url);
  if (!hostIs(address, 'amazonaws.com', 'jobnimbus.com')) throw new Stop('The upload address is not one this script trusts. The note was added; no file was.');
  const put = await send(address.href, { method: 'PUT', body: PICTURE, headers: { 'Content-Type': 'application/octet-stream' } });
  if (put.status !== 200) throw new Stop(`The upload address answered ${put.status}. The note was added; the file did not arrive.`);
  log('    A picture was sent.');
  let listed;
  await soon(async () => {
    const { body } = await call('list files', `${API}/files?size=20&filter=${filter({ term: { 'related.id': jnid } })}`);
    listed = (body.files || body.results || []).find((file) => file.jnid === fileId);
    return Boolean(listed);
  });
  answer('fileListed', Boolean(listed), 'The picture is listed on the practice job.');
  if (listed) answer('fileType', Boolean(listed.record_type_name), 'A listed file says what type it is.');

  // Downloading may go through another address, which never gets the key.
  let reply = await signedIn(`${FILES}/${fileId}`, { redirect: 'manual' });
  for (let hop = 0; hop < 3 && reply.status >= 300 && reply.status < 400; hop += 1) {
    const next = reply.headers.get('location');
    if (!next || !URL.canParse(next) || !hostIs(new URL(next), 'amazonaws.com', 'jobnimbus.com')) break;
    reply = await send(next, { redirect: 'manual' });
  }
  const same = reply.status === 200 && Buffer.from(await reply.arrayBuffer()).equals(PICTURE);
  answer('fileDownload', same, same ? 'The picture can be downloaded again, unchanged.' : `The picture could not be downloaded as it was sent (status ${reply.status}).`);
  log('One note and one picture were added to the practice job. Nothing else was changed.');
  return { changed: true, answers };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await run({ mode: process.argv[2], apiKey: String(process.env.JOBNIMBUS_TEST_API_KEY || '').trim(), jobNumber: String(process.env.INPUT_JOB_NUMBER || '').trim() });
  } catch (error) {
    console.error(error instanceof Stop ? `STOP: ${error.message}` : `STOP: ${error?.name || 'Error'} while talking to JobNimbus`);
    process.exitCode = 1;
  }
}
