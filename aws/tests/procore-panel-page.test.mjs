/**
 * The Procore side panel page (src/pages/ProcorePanel.tsx, /integrations/procore/panel): Procore opens it next to a project
 * with the project's ids in the address; the person signs in inside the panel and sees the linked ChecksOps claim or cash
 * job and its checks, or links one. Owner 2026-12-17: "yes start the panel page". The server side is
 * aws/functions/api/procore.mjs (actions panel, jobs, link, unlink; aws/tests/procore-panel.test.mjs).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  PROCORE_PANEL_PATH,
  PROCORE_PANEL_URL_TEMPLATE,
  panelAmount,
  panelJobDetail,
  panelJobsFrom,
  panelLinkBody,
  panelMembershipsFrom,
  panelSearchText,
  panelStateFrom,
  panelTenantChoice,
  procorePanelId,
  procorePanelParams,
} from '../../src/lib/procorePanel.ts';
import { procoreErrorMessage } from '../../src/lib/procoreConnection.ts';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const CLAIM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CASH = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

test('the address: Procore company and project ids, digits only; an unfilled {{…}} placeholder is refused', () => {
  assert.deepEqual(procorePanelParams('?procore_company_id=4280123&procore_project_id=562949953421312'), { kind: 'ok', companyId: '4280123', projectId: '562949953421312' });
  assert.deepEqual(procorePanelParams('?company_id=7&project_id=9'), { kind: 'ok', companyId: '7', projectId: '9' });
  for (const bad of ['', '?procore_company_id=7', '?procore_company_id={{procore.company.id}}&procore_project_id=9', '?procore_company_id=0&procore_project_id=9',
    '?procore_company_id=-7&procore_project_id=9', '?procore_company_id=7&procore_project_id=1e3', `?procore_company_id=7&procore_project_id=${'9'.repeat(16)}`]) {
    assert.deepEqual(procorePanelParams(bad), { kind: 'invalid' }, bad);
  }
  assert.equal(procorePanelId(12), '12');
  assert.equal(procorePanelId(1.5), null);
  // The URL to save in the Procore developer portal points at this page, with Procore's placeholders.
  const url = new URL(PROCORE_PANEL_URL_TEMPLATE.replace('{{procore.company.id}}', '7').replace('{{procore.project.id}}', '9'));
  assert.equal(url.origin, 'https://staging.checksops.com');
  assert.equal(url.pathname, PROCORE_PANEL_PATH);
  assert.deepEqual(procorePanelParams(url.search), { kind: 'ok', companyId: '7', projectId: '9' });
});

test('the panel reply: link, job and checks; malformed parts are dropped; no link means no job and no checks', () => {
  const reply = {
    ok: true,
    link: { procore_company_id: 7, procore_project_id: 9, job_type: 'claim', job_id: CLAIM, linked_at: '2026-12-17T19:00:00.000Z', linked_by_you: true },
    job: { type: 'claim', id: CLAIM, title: 'Pat Doe', claim_number: 'CLM-1', address: '1 Main St', status: 'open' },
    checks: [{ id: 'c1', check_number: '1001', amount: 12500.5, carrier_name: 'State Farm', status: 'received' }, { nope: true }, 'x'],
  };
  const state = panelStateFrom(reply);
  assert.deepEqual(state.link, { job_type: 'claim', job_id: CLAIM, linked_at: '2026-12-17T19:00:00.000Z', linked_by_you: true });
  assert.equal(state.job.title, 'Pat Doe');
  assert.equal(panelJobDetail(state.job), 'CLM-1 · 1 Main St');
  assert.deepEqual(state.checks.map((c) => [c.id, c.amount]), [['c1', 12500.5]]);
  assert.equal(panelAmount(12500.5), '$12,500.50');
  assert.equal(panelAmount(null), '—');
  assert.deepEqual(panelStateFrom({ ok: true, link: null, job: null, checks: [] }), { link: null, job: null, checks: [] });
  assert.deepEqual(panelStateFrom({ link: { job_type: 'other', job_id: CLAIM }, checks: [{ id: 'c' }] }), { link: null, job: null, checks: [] });
  assert.deepEqual(panelStateFrom(null), { link: null, job: null, checks: [] });
});

test('jobs, link bodies and the search text', () => {
  const jobs = panelJobsFrom({ jobs: [
    { type: 'claim', id: CLAIM, title: '', claim_number: 'CLM-1' },
    { type: 'cash_job', id: CASH, title: 'Roof', customer_name: 'Lee' },
    { type: 'claim', id: 'not-a-uuid' },
    { type: 'deal', id: CASH },
  ] });
  assert.deepEqual(jobs.map((j) => [j.type, j.title]), [['claim', 'Claim'], ['cash_job', 'Roof']]);
  assert.equal(panelJobDetail(jobs[1]), 'Lee');
  assert.deepEqual(panelLinkBody(jobs[0]), { action: 'link', claim_id: CLAIM });
  assert.deepEqual(panelLinkBody(jobs[1]), { action: 'link', cash_job_id: CASH });
  assert.equal(panelSearchText('  roof  '), 'roof');
  assert.equal(panelSearchText('x'.repeat(150)).length, 100);
  assert.deepEqual(panelJobsFrom({}), []);
});

test('the company: the remembered one if still a membership, else the only one, else the person chooses', () => {
  const list = panelMembershipsFrom([
    { tenant_id: 't1', tenants: { name: 'Acme Roofing' } },
    { tenant_id: 't1', tenants: { name: 'dup' } },
    { tenant_id: 't2', tenants: [{ name: 'Beta' }] },
    { tenant_id: 't3', tenants: null },
    { nope: 1 },
  ]);
  assert.deepEqual(list, [{ tenantId: 't1', name: 'Acme Roofing' }, { tenantId: 't2', name: 'Beta' }, { tenantId: 't3', name: 'Company' }]);
  assert.equal(panelTenantChoice(list, 't2'), 't2');
  assert.equal(panelTenantChoice(list, 'gone'), null);
  assert.equal(panelTenantChoice(list.slice(0, 1), null), 't1');
  assert.equal(panelTenantChoice([], 't1'), null);
});

test('the server\'s panel refusals have plain messages', () => {
  for (const code of ['invalid_procore_ids', 'invalid_job', 'job_not_found', 'project_not_found', 'procore_panel_not_ready', 'not_connected', 'not_member', 'not_configured']) {
    assert.notEqual(procoreErrorMessage(code, 'FALLBACK'), 'FALLBACK', code);
  }
});

test('the website: the route before the tenant catch-all; the page signs in inside the panel and calls only the four panel actions', () => {
  const app = read('src/App.tsx');
  const route = app.indexOf('path="/integrations/procore/panel"');
  assert.ok(route > 0);
  assert.ok(route < app.indexOf('path="/:slug/*"'));
  assert.match(app, /const ProcorePanel = lazy\(\(\) => import\("\.\/pages\/ProcorePanel"\)\);/);
  const page = read('src/pages/ProcorePanel.tsx');
  assert.match(page, /startAwsEmailOtp/);
  assert.match(page, /verifyAwsEmailOtp/);
  const hook = read('src/hooks/useProcorePanel.ts');
  assert.deepEqual([...hook.matchAll(/action: "([a-z]+)"/g)].map((m) => m[1]).sort(), ['jobs', 'panel', 'unlink']);
  assert.match(hook, /panelLinkBody\(job\)/);
  // Nothing in the page or its helpers touches a Procore token or a bank number.
  for (const text of [page, hook, read('src/lib/procorePanel.ts')]) {
    for (const word of ['access_token', 'refresh_token', 'routing_number', 'account_number']) assert.ok(!text.includes(word), word);
  }
});
