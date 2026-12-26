#!/usr/bin/env node
/**
 * Looks at, or uploads, the ChecksOps app in the owner's Zapier account (.github/workflows/zapier-upload.yml).
 *
 *   check   reads only: is there a ChecksOps app, and which versions does it have
 *   upload  creates the app as private the first time, then uploads integrations/zapier as the version in its package.json
 *
 * It never makes anything public: it refuses an app Zapier has published and a version that is no longer private, and it
 * never promotes. It never invites anyone. The deploy key comes from ZAPIER_DEPLOY_KEY and is sent only to zapier.com; the
 * repository's logs are public, so only app ids, versions and states are printed.
 *
 * The calls are the ones Zapier's own tool makes (zapier-platform-cli 19.4.0, src/utils/api.js); the upload itself is that tool.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const API = 'https://zapier.com/api/platform/cli';
export const APP_DIR = fileURLToPath(new URL('../integrations/zapier/', import.meta.url));
export const TITLE = 'ChecksOps';
export const REGISTRATION = Object.freeze({
  title: TITLE,
  description: 'ChecksOps tracks and processes insurance claim checks. Start a Zap when a check changes status.',
  homepage_url: 'https://checksops.com',
  intention: 'private',
  role: 'employee',
  subscription: false,
});
/** Zapier's category list is only known online: the first of these it offers is used. */
export const CATEGORIES = Object.freeze(['accounting', 'payment-processing', 'crm']);

export class Stop extends Error {}

const caller = ({ deployKey, fetchImpl }) => async (path, { method = 'GET', body } = {}) => {
  const response = await fetchImpl(`${API}${path}`, {
    method,
    redirect: 'error',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json; charset=utf-8', 'X-Requested-With': 'XMLHttpRequest', 'X-Deploy-Key': deployKey },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (response.status === 401 || response.status === 403) throw new Stop('Zapier refused the deploy key. Create a new one and save it again as ZAPIER_DEPLOY_KEY.');
  if (response.status >= 400) throw new Stop(`Zapier answered ${response.status} to ${method} ${path.split('?')[0]}`);
  return response.json();
};

const findApp = async (call) => {
  const apps = ((await call('/apps')).objects || []).filter((app) => String(app.title).trim().toLowerCase() === TITLE.toLowerCase());
  if (apps.length > 1) throw new Stop(`There are ${apps.length} apps called ${TITLE} in this Zapier account. Remove the ones that are not used first.`);
  return apps[0] || null;
};

const versionsOf = async (call, app) => ((await call(`/apps/${app.id}/versions`)).objects || [])
  .map((entry) => ({ version: String(entry.version), state: String(entry.lifecycle?.status ?? 'unknown') }));

const registration = async (call) => {
  const choices = await call('/apps/fields-choices');
  const offered = (field) => (choices[field] || []).map((choice) => choice.value);
  for (const [field, value] of [['intention', REGISTRATION.intention], ['role', REGISTRATION.role]]) {
    if (!offered(field).includes(value)) throw new Stop(`Zapier no longer offers "${value}" for ${field}. It offers: ${offered(field).join(', ')}`);
  }
  const category = CATEGORIES.find((value) => offered('app_category').includes(value));
  if (!category) throw new Stop(`None of the expected categories is offered. Zapier offers: ${offered('app_category').join(', ')}`);
  return { ...REGISTRATION, app_category: category };
};

const pushWithZapierTool = ({ deployKey }) => spawnSync('npx', ['--no-install', 'zapier-platform', 'push', '--skip-dep-install'], {
  cwd: APP_DIR,
  stdio: 'inherit',
  env: { PATH: process.env.PATH, HOME: process.env.HOME, CI: 'true', DISABLE_ZAPIER_ANALYTICS: '1', ZAPIER_DEPLOY_KEY: deployKey },
}).status;

export async function run({ mode, deployKey, version, fetchImpl = fetch, push = pushWithZapierTool, link, log = console.log }) {
  if (!['check', 'upload'].includes(mode)) throw new Stop('mode must be check or upload');
  if (!deployKey) throw new Stop('ZAPIER_DEPLOY_KEY is not saved in the repository secrets yet.');
  const call = caller({ deployKey, fetchImpl });
  let app = await findApp(call);
  const before = app ? await versionsOf(call, app) : [];
  log(app ? `ChecksOps is in this Zapier account (app ${app.id}).` : 'ChecksOps is not in this Zapier account yet.');
  for (const entry of before) log(`  version ${entry.version}: ${entry.state}`);
  if (app && ['public', 'beta'].includes(app.status)) throw new Stop('Zapier has published this app. This upload is for a private app only.');
  const current = before.find((entry) => entry.version === version);
  if (current && current.state !== 'private') throw new Stop(`Version ${version} is "${current.state}" in Zapier, not private. Raise the version in integrations/zapier/package.json.`);
  if (mode === 'check') {
    if (!app) log(`An upload would create it as private, in the category "${(await registration(call)).app_category}".`);
    log(`An upload would ${current ? 'replace' : 'add'} version ${version}. Nothing was changed.`);
    return { changed: false, appId: app?.id ?? null };
  }
  if (!app) {
    app = await call('/apps?formId=create', { method: 'POST', body: await registration(call) });
    if (!app?.id) throw new Stop('Zapier did not answer with the new app. Run check before trying again.');
    log(`Created ChecksOps in Zapier as private (app ${app.id}).`);
  }
  link({ id: app.id, key: app.key });
  if (await push({ deployKey }) !== 0) throw new Stop('Zapier\'s tool did not finish the upload; its message is above. Run check before trying again.');
  const after = (await versionsOf(call, app)).find((entry) => entry.version === version);
  if (!after) throw new Stop(`The upload ended, but Zapier does not list version ${version}.`);
  log(`Uploaded version ${version} (${after.state}).`);
  return { changed: true, appId: app.id };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await run({
      mode: process.argv[2],
      deployKey: String(process.env.ZAPIER_DEPLOY_KEY || '').trim(),
      version: JSON.parse(readFileSync(`${APP_DIR}package.json`, 'utf8')).version,
      link: (config) => writeFileSync(`${APP_DIR}.zapierapprc`, `${JSON.stringify(config, null, 2)}\n`),
    });
  } catch (error) {
    console.error(error instanceof Stop ? `STOP: ${error.message}` : `STOP: ${error?.name || 'Error'} while talking to Zapier`);
    process.exitCode = 1;
  }
}
