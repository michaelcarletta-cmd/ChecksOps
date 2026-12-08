// Owner report 2026-12-08: on the platform owner's login, Property Pros Consulting's Messages list
// showed Freedom Adjustments' threads. Every other list is scoped to the company being viewed
// (useTenantFilter); the Messages list showed every thread the signed-in user may read, and the
// platform owner reads every company. scopeMessageRowsToTenant scopes it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { scopeMessageRowsToTenant } from '../../src/lib/messageListScope.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROPERTY_PROS = 'tenant-property-pros';
const FREEDOM = 'tenant-freedom';
const OTHER = 'tenant-other';

const row = (check_id, unread_count = 0, last_message_at = '2026-12-08T10:00:00Z') => ({ check_id, unread_count, last_message_at });
const share = (check_id, source, target, revoked_at = null) => ({ check_id, source_tenant_id: source, target_tenant_id: target, revoked_at });

test('the owner viewing one company sees only that company\'s threads', () => {
  const rows = [row('pp-1', 2), row('freedom-1', 5), row('freedom-2'), row('other-1', 1)];
  const scoped = scopeMessageRowsToTenant({
    rows,
    tenantId: PROPERTY_PROS,
    checkTenantIds: new Map([['pp-1', PROPERTY_PROS], ['freedom-1', FREEDOM], ['freedom-2', FREEDOM], ['other-1', OTHER]]),
    partnerLastMessageAt: new Map(),
    shares: [],
  });
  assert.deepEqual(scoped, [row('pp-1', 2)]);
});

test('a company\'s own user (who reads only its own checks) sees what it saw before', () => {
  const rows = [row('pp-1', 2), row('pp-2')];
  const scoped = scopeMessageRowsToTenant({
    rows,
    tenantId: PROPERTY_PROS,
    checkTenantIds: new Map([['pp-1', PROPERTY_PROS], ['pp-2', PROPERTY_PROS]]),
    partnerLastMessageAt: new Map([['pp-2', '2026-12-08T11:00:00Z']]),
    shares: [share('pp-2', PROPERTY_PROS, OTHER)],
  });
  assert.deepEqual(scoped, rows);
});

test('a check shared with the company is listed for its partner thread only', () => {
  const partnerAt = '2026-12-07T09:00:00Z';
  const base = {
    tenantId: PROPERTY_PROS,
    checkTenantIds: new Map([['freedom-1', FREEDOM]]),
    partnerLastMessageAt: new Map([['freedom-1', partnerAt]]),
  };
  // Target of an unrevoked share: listed, without the owning company's internal unread count or time.
  assert.deepEqual(
    scopeMessageRowsToTenant({ ...base, rows: [row('freedom-1', 4, '2026-12-08T12:00:00Z')], shares: [share('freedom-1', FREEDOM, PROPERTY_PROS)] }),
    [{ check_id: 'freedom-1', unread_count: 0, last_message_at: partnerAt }],
  );
  // Source of a reshare counts as a party too.
  assert.equal(scopeMessageRowsToTenant({ ...base, rows: [row('freedom-1')], shares: [share('freedom-1', PROPERTY_PROS, OTHER)] }).length, 1);
  // Not listed: a revoked share, a share between other companies, no share, or no partner message.
  for (const shares of [[share('freedom-1', FREEDOM, PROPERTY_PROS, '2026-12-01T00:00:00Z')], [share('freedom-1', FREEDOM, OTHER)], []]) {
    assert.deepEqual(scopeMessageRowsToTenant({ ...base, rows: [row('freedom-1')], shares }), []);
  }
  assert.deepEqual(
    scopeMessageRowsToTenant({ ...base, partnerLastMessageAt: new Map(), rows: [row('freedom-1', 4)], shares: [share('freedom-1', FREEDOM, PROPERTY_PROS)] }),
    [],
  );
});

test('a check the user cannot read is dropped; with no company in view nothing is filtered', () => {
  assert.deepEqual(scopeMessageRowsToTenant({
    rows: [row('unknown')], tenantId: PROPERTY_PROS, checkTenantIds: new Map(), partnerLastMessageAt: new Map(), shares: [],
  }), []);
  const rows = [row('a'), row('b')];
  assert.equal(scopeMessageRowsToTenant({ rows, tenantId: null, checkTenantIds: new Map(), partnerLastMessageAt: new Map(), shares: [] }), rows);
});

test('the Messages list uses the scope with the company in view', () => {
  const source = fs.readFileSync(path.join(root, 'src/components/check-messages/CheckMessagesPanel.tsx'), 'utf8');
  assert.match(source, /const \{ tenantId \} = useTenantFilter\(\);/);
  assert.match(source, /scopeMessageRowsToTenant\(\{\s+rows: mergedRows,\s+tenantId,/);
  assert.match(source, /\.select\("id, tenant_id, check_number/);
  assert.match(source, /\.from\("shared_checks"\)\s+\.select\("check_id, source_tenant_id, target_tenant_id, revoked_at"\)/);
});
