// scripts/zapier-upload.mjs and its workflow: what reaches the owner's Zapier account, against a stand-in for Zapier.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { API, CATEGORIES, REGISTRATION, Stop, run } from '../../scripts/zapier-upload.mjs';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const KEY = 'd'.repeat(32);
const VERSION = '0.1.0';

const zapier = ({ apps = [], versions = [], status = 200, choices } = {}) => {
  const state = { apps: [...apps], versions: [...versions], calls: [], links: [], pushes: 0, lines: [] };
  const reply = (body, code = 200) => ({ status: code, json: async () => body });
  const fetchImpl = async (url, { method, headers, body, redirect }) => {
    assert.ok(url.startsWith(`${API}/`));
    assert.equal(headers['X-Deploy-Key'], KEY);
    assert.equal(redirect, 'error');
    const path = url.slice(API.length);
    state.calls.push(`${method} ${path}`);
    if (status !== 200) return reply({ errors: ['no'] }, status);
    if (path === '/apps/fields-choices') {
      return reply(choices || { intention: [{ value: 'private' }], role: [{ value: 'employee' }], app_category: [{ value: 'crm' }, { value: 'accounting' }] });
    }
    if (method === 'POST' && path === '/apps?formId=create') {
      state.registered = JSON.parse(body);
      state.apps.push({ id: 77, key: 'App77', title: state.registered.title, status: 'private' });
      return reply(state.apps.at(-1));
    }
    if (path === '/apps') return reply({ objects: state.apps });
    if (/^\/apps\/\d+\/versions$/.test(path)) return reply({ objects: state.versions });
    throw new Error(`unexpected ${method} ${path}`);
  };
  const go = (mode, over = {}) => run({
    mode, deployKey: KEY, version: VERSION, fetchImpl, link: (config) => state.links.push(config), log: (line) => state.lines.push(line),
    push: async ({ deployKey }) => { assert.equal(deployKey, KEY); state.pushes += 1; state.versions = [{ version: VERSION, lifecycle: { status: 'private' } }]; return 0; },
    ...over,
  });
  return { state, go };
};
const APP = { id: 5, key: 'App5', title: 'ChecksOps', status: 'private' };

test('check only reads, whether or not the app exists', async () => {
  for (const world of [zapier(), zapier({ apps: [APP, { id: 6, title: 'Other' }], versions: [{ version: VERSION, lifecycle: { status: 'private' } }] })]) {
    assert.equal((await world.go('check')).changed, false);
    assert.ok(world.state.calls.every((call) => call.startsWith('GET ')), world.state.calls.join());
    assert.deepEqual([world.state.pushes, world.state.links], [0, []]);
    assert.match(world.state.lines.at(-1), /Nothing was changed/);
  }
});

test('upload creates a private app once, then reuses it', async () => {
  const { state, go } = zapier();
  assert.deepEqual(await go('upload'), { changed: true, appId: 77 });
  assert.deepEqual(state.registered, { ...REGISTRATION, app_category: 'accounting' });
  assert.deepEqual([state.registered.intention, state.registered.subscription], ['private', false]);
  assert.deepEqual([state.links, state.pushes], [[{ id: 77, key: 'App77' }], 1]);
  assert.deepEqual(await go('upload'), { changed: true, appId: 77 });
  assert.equal(state.calls.filter((call) => call.startsWith('POST')).length, 1);
  assert.equal(state.lines.join('\n').includes(KEY), false);
  assert.ok(CATEGORIES.includes(state.registered.app_category));
});

test('it stops, and uploads nothing, when anything is not as expected', async () => {
  for (const [options, over, message] of [
    [{}, { deployKey: '' }, /not saved/],
    [{ status: 401 }, {}, /refused the deploy key/],
    [{ status: 500 }, {}, /answered 500/],
    [{ apps: [APP, { ...APP, id: 6 }] }, {}, /2 apps called/],
    [{ apps: [{ ...APP, status: 'public' }] }, {}, /published/],
    [{ apps: [{ ...APP, status: 'beta' }] }, {}, /published/],
    [{ apps: [APP], versions: [{ version: VERSION, lifecycle: { status: 'promoted' } }] }, {}, /not private/],
    [{ apps: [APP], versions: [{ version: VERSION }] }, {}, /not private/],
    [{ choices: { intention: [{ value: 'private' }], role: [{ value: 'employee' }], app_category: [{ value: 'games' }] } }, {}, /offers: games/],
    [{ choices: { intention: [{ value: 'global' }], role: [{ value: 'employee' }] } }, {}, /no longer offers "private"/],
  ]) {
    const { state, go } = zapier(options);
    await assert.rejects(go('upload', over), (error) => error instanceof Stop && message.test(error.message) && !error.message.includes(KEY), String(message));
    assert.deepEqual([state.pushes, state.calls.some((call) => call.startsWith('POST'))], [0, false], String(message));
  }
  await assert.rejects(zapier({ apps: [APP] }).go('upload', { push: async () => 1 }), /did not finish/);
  await assert.rejects(zapier({ apps: [APP] }).go('upload', { push: async () => 0 }), /does not list version/);
  await assert.rejects(zapier().go('promote'), /check or upload/);
});

test('the workflow: by hand, from main, an approved commit for upload, the key in the last step only, nothing public', () => {
  const workflow = read('.github/workflows/zapier-upload.yml');
  assert.match(workflow, /^on:\n {2}workflow_dispatch:\n/m);
  assert.doesNotMatch(workflow, /\b(push|pull_request|schedule|workflow_run):/);
  assert.match(workflow, /test "\$GITHUB_REF" = "refs\/heads\/main"/);
  assert.match(workflow, /upload\) test "\$INPUT_APPROVED_COMMIT" = "\$GITHUB_SHA"/);
  assert.match(workflow, /^permissions:\n {2}contents: read\n\n/m);
  assert.equal(workflow.match(/secrets\./g).length, 1);
  assert.ok(workflow.indexOf('secrets.ZAPIER_DEPLOY_KEY') > workflow.indexOf('- name: Check or upload'));
  // Inputs reach the shell through env only.
  for (const block of workflow.split(/\n {6}- /).slice(1)) assert.doesNotMatch(block.slice(block.indexOf('run:')), /\$\{\{/);
  for (const uses of workflow.match(/uses: .*/g)) assert.match(uses, /@[0-9a-f]{40}$/);
  assert.match(workflow, /npm ci --ignore-scripts/);
  const script = read('scripts/zapier-upload.mjs');
  assert.doesNotMatch(script, /'(promote|migrate|users:add|team:add|delete[^']*)'/);
  // The tool is pinned, as is the engine it uploads, and both are the same release.
  const pkg = JSON.parse(read('integrations/zapier/package.json'));
  assert.equal(pkg.version, VERSION);
  assert.match(pkg.devDependencies['zapier-platform-cli'], /^\d+\.\d+\.\d+$/);
  assert.equal(pkg.devDependencies['zapier-platform-cli'], pkg.dependencies['zapier-platform-core']);
  assert.match(read('integrations/zapier/.gitignore'), /^\.zapierapprc$/m);
});
