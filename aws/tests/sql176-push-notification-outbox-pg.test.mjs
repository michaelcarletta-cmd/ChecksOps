/**
 * SQL 176 (aws/workflows/sql/176_push_notification_outbox.sql) on PostgreSQL 16, through its production tool, the owner
 * the non-superuser checksops_admin login (production's admin login, which applies the file), after SQL 171 (its
 * predecessor, device_push_tokens). Owner 2026-11-19, decisions 2026-12-03: phone notifications when a signature is
 * received, funds are disbursed or received, the wallet changes, or a message arrives, to everyone in the company that
 * owns the check or transfer except the person who did it. The tables the triggers watch have row level security on (as
 * in production); the changes are written with request.app_user_id set as the API sets it (auth.uid() is main's own
 * text, aws/identity/sql/02_auth_uid_guc.sql); the sender's functions are called as checksops, the API login; the
 * applying login has default privileges that grant new tables to checksops and authenticated.
 *
 *   - one apply through the production tool reaches the intended fingerprint from the absent pre-state (SQL 171
 *     applied); push_outbox has no grant left, no policy, no trigger; the five triggers are in place;
 *   - each trigger queues the right kind, title, body and audience: an endorsement signed; a document signer signed; a
 *     transfer completed with a destination company (the sender's and the receiver's rows); wallet funding completed (a
 *     wallet row); failed and returned (the sender's row only); facilitator-fee legs and legs outside the four roles queue
 *     nothing; a repeated status update queues nothing new; check and shared-check messages leave the sender out
 *     (exclude_user_id); a deleted message queues nothing;
 *   - a failing enqueue never fails the write it watches (a WARNING sql176_push_enqueue_failed, the row written);
 *   - as checksops: aws_push_outbox_claim returns each due row with the phones of the company's members (and the named
 *     user) minus the excluded user, marks it sending, closes a row with no phone as no_devices, expires rows older than a
 *     day, takes a row left sending for 5 minutes again and fails it after 3 attempts; aws_push_outbox_finish records
 *     sent, back to pending (attempts left, an error) or failed; aws_push_remove_tokens deletes tokens;
 *   - checksops cannot read push_outbox or call the internal functions; authenticated cannot call any of them;
 *   - the file run again is a no-op (the rows kept) and the tool refuses a re-apply;
 *   - the file refuses (55000 sql176_unexpected_table), and changes nothing, when a push_outbox table with other
 *     columns exists, and (55000 sql176_prerequisite_missing) without SQL 171's table or a column the triggers read.
 *
 * Run: node --test aws/tests/sql176-push-notification-outbox-pg.test.mjs (needs PostgreSQL 16; as root the PG helpers
 * run the server as the ubuntu account).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CODES } from '../../scripts/deployment-guard/lib/errors.mjs';
import {
  executeReleaseProductionApply,
  inspectReleaseProduction,
  loadReleaseProductionPin,
} from '../../scripts/deployment-guard/lib/release-sql-production-apply.mjs';
import { releaseStateHash } from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import { MEMBER_A, MEMBER_B, TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { SQL176_SCHEMA, applySql171 } from './helpers/sql176-push-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql176';
const TABLE = 'public.push_outbox';
const FNS = Object.freeze([
  'public.aws_push_enqueue(text, text, uuid, uuid, uuid, text, text, jsonb, text, uuid, text)',
  'public.aws_push_money_text(bigint)',
  'public.aws_push_actor()',
  'public.aws_push_on_endorsement_signed()',
  'public.aws_push_on_signer_signed()',
  'public.aws_push_on_transfer_status()',
  'public.aws_push_on_check_message()',
  'public.aws_push_on_shared_check_message()',
  'public.aws_push_outbox_claim(integer)',
  'public.aws_push_outbox_finish(uuid, integer, integer, text)',
  'public.aws_push_remove_tokens(text[])',
]);
const SENDER_FNS = FNS.slice(8);
const TRIGGERS = Object.freeze([
  ['public.check_endorsements', 'aws_push_endorsement_signed'],
  ['public.signature_signers', 'aws_push_signer_signed'],
  ['public.payment_transfers', 'aws_push_transfer_status'],
  ['public.check_messages', 'aws_push_check_message'],
  ['public.shared_check_messages', 'aws_push_shared_check_message'],
]);
/** The expected pre-state: everything SQL 176 creates absent. */
const ABSENT = releaseStateHash(KEY, {});
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PIN = loadReleaseProductionPin(KEY, ROOT);
const TEXT = fs.readFileSync(path.join(ROOT, PIN.filename), 'utf8');

// A second member of tenant A; the seed has MEMBER_A in A and MEMBER_B in B.
const MEMBER_A2 = 'a1760000-0000-4000-8000-0000000000a2';
const CHECK_1 = 'c1760000-0000-4000-8000-000000000001';
const CHECK_2 = 'c1760000-0000-4000-8000-000000000002';
const TOKEN_A = 'apns-member-a';
const TOKEN_A2 = 'apns-member-a2';
const TOKEN_B = 'fcm-member-b';

/** Default privileges that grant new tables to the API roles: the file must leave none on its table. */
const DEFAULT_PRIVILEGES = 'ALTER DEFAULT PRIVILEGES FOR ROLE checksops_admin IN SCHEMA public GRANT ALL ON TABLES TO checksops, authenticated;';

const authorized = (pin, live) => Object.freeze({
  ...pin,
  authorization: 'Owner approved test fixture',
  execute: true,
  expected_live_definition_sha256: live,
  staging_acceptance: { ok: true, reference: STAGING_REF, basis: 'test fixture' },
});
function manifest(pin) {
  const live = pin.expected_live_definition_sha256;
  const fingerprint = { sql: live };
  const workstream = `prod-${pin.migration}-pg-test`;
  return {
    workstream_id: workstream,
    branch: 'main',
    commit: 'a'.repeat(40),
    operator: 'owner',
    target_environment: 'production',
    target_component: 'production-sql',
    deployment_type: 'sql-apply',
    owned_components: [pin.filename],
    filename: pin.filename,
    migration_id: pin.migration_id,
    source_sha256: pin.source_sha256,
    expected_live_definition_sha256: live,
    intended_replacement_sha256: pin.intended_replacement_sha256,
    live_definition_sha256: live,
    preflight_live_fingerprint: fingerprint,
    production_fingerprint: fingerprint,
    immediately_before_fingerprint: fingerprint,
    staging_acceptance: pin.staging_acceptance,
    approval: { approved: true, workstream_id: workstream },
    authorization_phrase: pin.authorization_phrase,
    one_use_id: `${pin.migration}-prod-${process.pid}-${Math.random().toString(16).slice(2)}`,
    build_timestamp: '2026-12-03T20:00:00.000Z',
  };
}
const consumedPath = () => path.join(os.tmpdir(), `sql176-pg-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

async function withPg(t, prefix, port, extra, fn) {
  const reason = pgSkipReason();
  if (reason) {
    t.skip(reason);
    return;
  }
  let pg;
  try {
    pg = (await import('pg')).default;
  } catch {
    t.skip('pg module is not installed');
    return;
  }
  const fx = await releaseFixture(pg, prefix, port, { extra });
  try {
    await fn(fx);
  } finally {
    await fx.close();
  }
}

/** The file as the owner; returns the error or null. */
async function runFile(connectAs) {
  const owner = await connectAs('checksops_admin');
  try {
    await owner.query(TEXT);
    return null;
  } catch (error) {
    return error;
  } finally {
    await owner.end();
  }
}

const NAMES = ['aws_push_enqueue', 'aws_push_money_text', 'aws_push_actor', 'aws_push_on_endorsement_signed', 'aws_push_on_signer_signed',
  'aws_push_on_transfer_status', 'aws_push_on_check_message', 'aws_push_on_shared_check_message', 'aws_push_outbox_claim',
  'aws_push_outbox_finish', 'aws_push_remove_tokens'];
const catalog = async (admin) => (await admin.query(`SELECT
  (SELECT count(*)::int FROM pg_catalog.pg_proc WHERE proname = ANY ($1::text[])) AS functions,
  (SELECT count(*)::int FROM pg_catalog.pg_trigger WHERE tgname LIKE 'aws_push_%' AND NOT tgisinternal) AS triggers,
  (SELECT pg_catalog.array_agg(a.attname::text ORDER BY a.attnum) FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = pg_catalog.to_regclass('${TABLE}') AND a.attnum > 0 AND NOT a.attisdropped) AS columns`, [NAMES])).rows[0];

/** The outbox rows of one source row, by audience. */
const queued = async (admin, sourceId) => (await admin.query(`SELECT kind, audience, tenant_id::text, user_id::text, exclude_user_id::text,
  title, body, data, source_table, source_event, status FROM ${TABLE} WHERE source_id = $1::uuid ORDER BY audience`, [sourceId])).rows;
const outboxCount = async (admin) => (await admin.query(`SELECT count(*)::int AS n FROM ${TABLE}`)).rows[0].n;

test('PostgreSQL 16: SQL 176 through its production tool: the outbox, triggers and sender functions as intended; each trigger queues the right notification, never failing the write; claim, finish and remove_tokens as checksops; re-run a no-op', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql176-prod-', 62760, [SQL176_SCHEMA, DEFAULT_PRIVILEGES], async ({ admin, connectAs }) => {
  await applySql171(connectAs);
  const connect = () => connectAs('checksops_admin');
  const s = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
  assert.deepEqual(s.precondition_failures, [], JSON.stringify(s.release_sql_inspect));
  assert.deepEqual(s.release_sql_inspect.prerequisites_missing, []);
  assert.equal(s.already_applied, false);
  assert.deepEqual(s.predecessors, { sql171: true });
  assert.equal(s.live_definition_sha256, ABSENT);
  const pin = authorized(PIN, s.live_definition_sha256);
  const applied = await executeReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect, consumedPath: consumedPath() });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.details.receipt.before_hash, ABSENT);
  assert.equal(applied.details.receipt.after_hash, PIN.intended_replacement_sha256);

  // The table: owned by the login, RLS on, no policy, no trigger, no grant left from the default privileges.
  const table = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
    (SELECT count(*)::int FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid) AS policies,
    (SELECT count(*)::int FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND NOT g.tgisinternal) AS triggers,
    ARRAY(SELECT a.grantee::regrole::text FROM pg_catalog.aclexplode(c.relacl) a WHERE a.grantee <> c.relowner ORDER BY 1)::text[] AS grants
    FROM pg_catalog.pg_class c WHERE c.oid = '${TABLE}'::regclass`)).rows[0];
  assert.deepEqual(table, { owner: 'checksops_admin', rls: true, forced: false, policies: 0, triggers: 0, grants: [] });
  for (const fn of FNS) {
    const f = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(p.proowner) AS owner,
      has_function_privilege('checksops', p.oid, 'EXECUTE') AS api, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated
      FROM pg_catalog.pg_proc p WHERE p.oid = $1::regprocedure`, [fn])).rows[0];
    assert.deepEqual(f, { owner: 'checksops_admin', api: SENDER_FNS.includes(fn), authenticated: false }, fn);
  }
  for (const [rel, name] of TRIGGERS) {
    const g = (await admin.query('SELECT tgenabled::text AS enabled FROM pg_catalog.pg_trigger WHERE tgrelid = $1::regclass AND tgname = $2', [rel, name])).rows;
    assert.deepEqual(g, [{ enabled: 'O' }], `${rel} ${name}`);
  }

  // Seed (as the superuser; the triggers run as their owner whoever writes): a second member of A, three phones, two checks.
  await admin.query(`INSERT INTO public.tenant_users (tenant_id, user_id, role) VALUES ('${TENANT_A}', '${MEMBER_A2}', 'viewer');
    INSERT INTO public.device_push_tokens (user_id, platform, token) VALUES
      ('${MEMBER_A}', 'ios', '${TOKEN_A}'), ('${MEMBER_A2}', 'ios', '${TOKEN_A2}'), ('${MEMBER_B}', 'android', '${TOKEN_B}');
    INSERT INTO public.check_intake_items (id, tenant_id, uploaded_by, check_number, amount) VALUES
      ('${CHECK_1}', '${TENANT_A}', '${MEMBER_A}', ' 1001 ', 1234.56), ('${CHECK_2}', NULL, '${MEMBER_B}', NULL, NULL);`);
  const warnings = [];
  admin.on('notice', (n) => { if (n.severity === 'WARNING') warnings.push(n.message); });
  /** One write in its own transaction with request.app_user_id set as the API sets it (undefined: no signed-in user). */
  const write = async (actor, sql, params = []) => {
    await admin.query('BEGIN');
    try {
      if (actor !== undefined) await admin.query("SELECT set_config('request.app_user_id', $1, true)", [actor]);
      const res = await admin.query(sql, params);
      await admin.query('COMMIT');
      return res.rows;
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  };
  const id = async (actor, sql, params = []) => (await write(actor, `${sql} RETURNING id::text`, params))[0].id;

  // a) An endorsement is signed: the check's company, the signer left out; nothing while pending; once per event.
  const e1 = await id(MEMBER_A2, `INSERT INTO public.check_endorsements (check_id, tenant_id, payee_name) VALUES ('${CHECK_1}', '${TENANT_A}', 'Jane Payee')`);
  assert.deepEqual(await queued(admin, e1), []);
  await write(MEMBER_A2, `UPDATE public.check_endorsements SET status = 'signed' WHERE id = $1`, [e1]);
  assert.deepEqual(await queued(admin, e1), [{
    kind: 'signature', audience: TENANT_A, tenant_id: TENANT_A, user_id: null, exclude_user_id: MEMBER_A2,
    title: 'Endorsement signed', body: 'Jane Payee signed the endorsement for check #1001 ($1,234.56).',
    data: { type: 'endorsement_signed', check_id: CHECK_1, endorsement_id: e1 },
    source_table: 'check_endorsements', source_event: 'signed', status: 'pending',
  }]);
  await write(MEMBER_A2, `UPDATE public.check_endorsements SET status = 'signed' WHERE id = $1`, [e1]);
  await write(MEMBER_A2, `UPDATE public.check_endorsements SET status = 'sent' WHERE id = $1`, [e1]);
  await write(MEMBER_A2, `UPDATE public.check_endorsements SET status = 'signed' WHERE id = $1`, [e1]);
  assert.equal((await queued(admin, e1)).length, 1, 'a repeated signed queues nothing new');
  // A check with no company: the uploader, by user; no payee name, number or amount.
  const e2 = await id(undefined, `INSERT INTO public.check_endorsements (check_id, tenant_id, payee_name, status) VALUES ('${CHECK_2}', NULL, '  ', 'signed')`);
  assert.deepEqual((await queued(admin, e2)).map((r) => [r.audience, r.tenant_id, r.user_id, r.exclude_user_id, r.body]),
    [['user', null, MEMBER_B, null, 'A payee signed the endorsement for a check.']]);

  // b) A document signer signs (a public signer: no signed-in user): the request's creator and the check's company.
  const r1 = (await write(undefined, `INSERT INTO public.signature_requests (id, check_intake_item_id, created_by, document_name)
    VALUES (gen_random_uuid(), '${CHECK_1}', '${MEMBER_A}', 'Lien waiver') RETURNING id::text`))[0].id;
  const s1 = await id(undefined, `INSERT INTO public.signature_signers (signature_request_id, signer_name) VALUES ($1, 'Bob Signer')`, [r1]);
  assert.deepEqual(await queued(admin, s1), []);
  await write(undefined, `UPDATE public.signature_signers SET status = 'signed' WHERE id = $1`, [s1]);
  assert.deepEqual(await queued(admin, s1), [{
    kind: 'signature', audience: TENANT_A, tenant_id: TENANT_A, user_id: MEMBER_A, exclude_user_id: null,
    title: 'Document signed', body: 'Bob Signer signed Lien waiver.',
    data: { type: 'document_signed', signature_request_id: r1, check_id: CHECK_1 },
    source_table: 'signature_signers', source_event: 'signed', status: 'pending',
  }]);

  // c) Money: a completed send to another ChecksOps company queues the sender's and the receiver's rows.
  const transfer = (tenant, dest, leg, status, cents, fee = false) => id(MEMBER_A, `INSERT INTO public.payment_transfers
    (tenant_id, destination_tenant_id, leg_role, status, amount_cents, check_id, is_facilitator_fee) VALUES ($1, $2, $3, $4, $5, '${CHECK_1}', $6)`,
  [tenant, dest, leg, status, cents, fee]);
  const t1 = await transfer(TENANT_A, TENANT_B, 'send_wallet', 'pending', 12345);
  assert.deepEqual(await queued(admin, t1), []);
  await write(MEMBER_A, `UPDATE public.payment_transfers SET status = 'completed' WHERE id = $1`, [t1]);
  const t1Data = { type: 'transfer_completed', transfer_id: t1, check_id: CHECK_1 };
  // Ordered by audience: TENANT_A (11...) before TENANT_B (33...).
  assert.deepEqual(await queued(admin, t1), [
    { kind: 'money', audience: TENANT_A, tenant_id: TENANT_A, user_id: null, exclude_user_id: MEMBER_A, title: 'Payment sent',
      body: '$123.45 was sent to B.', data: t1Data, source_table: 'payment_transfers', source_event: 'completed', status: 'pending' },
    { kind: 'money', audience: TENANT_B, tenant_id: TENANT_B, user_id: null, exclude_user_id: MEMBER_A, title: 'Payment received',
      body: '$123.45 received from A.', data: t1Data, source_table: 'payment_transfers', source_event: 'completed', status: 'pending' },
  ]);
  // The same status again (any case) queues nothing new.
  await write(MEMBER_A, `UPDATE public.payment_transfers SET status = 'completed' WHERE id = $1`, [t1]);
  await write(MEMBER_A, `UPDATE public.payment_transfers SET status = 'COMPLETED' WHERE id = $1`, [t1]);
  assert.equal((await queued(admin, t1)).length, 2);
  // Wallet funding completed (inserted completed, no signed-in user: a webhook): one wallet row.
  const t2 = await id(undefined, `INSERT INTO public.payment_transfers (tenant_id, leg_role, status, amount_cents) VALUES ('${TENANT_B}', 'wallet_funding', 'completed', 50000)`);
  assert.deepEqual((await queued(admin, t2)).map((r) => [r.kind, r.audience, r.exclude_user_id, r.title, r.body, r.source_event]),
    [['wallet', TENANT_B, null, 'Wallet funded', '$500.00 was added to your wallet.', 'completed']]);
  // Failed, then returned: the sender's row only for each, even with a destination company.
  const t3 = await transfer(TENANT_A, TENANT_B, 'send_bank', 'pending', 1000);
  await write(MEMBER_A, `UPDATE public.payment_transfers SET status = 'failed' WHERE id = $1`, [t3]);
  await write(MEMBER_A, `UPDATE public.payment_transfers SET status = 'returned' WHERE id = $1`, [t3]);
  assert.deepEqual((await queued(admin, t3)).map((r) => [r.audience, r.title, r.body, r.source_event]).sort((x, y) => (x[3] < y[3] ? -1 : 1)), [
    [TENANT_A, 'Payment failed', 'Your payment of $10.00 to B failed.', 'failed'],
    [TENANT_A, 'Payment returned', 'Your payment of $10.00 to B was returned.', 'returned'],
  ]);
  // A facilitator-fee leg, a leg outside the four roles and a leg with no role queue nothing.
  for (const [leg, fee] of [['send_wallet', true], ['collection', false], [null, false]]) {
    const tx = await transfer(TENANT_A, TENANT_B, leg, 'completed', 500, fee);
    assert.deepEqual(await queued(admin, tx), [], `${leg} ${fee}`);
  }

  // d) A message on a check: the check's company, the sender left out; whitespace collapsed; a deleted one queues nothing.
  const m1 = await id(MEMBER_A, `INSERT INTO public.check_messages (check_id, sender_id, body) VALUES ('${CHECK_1}', '${MEMBER_A}', E'  Hello\\n   there  ')`);
  assert.deepEqual(await queued(admin, m1), [{
    kind: 'message', audience: TENANT_A, tenant_id: TENANT_A, user_id: null, exclude_user_id: MEMBER_A,
    title: 'Message on check #1001', body: 'Hello there',
    data: { type: 'check_message', check_id: CHECK_1, message_id: m1 },
    source_table: 'check_messages', source_event: 'created', status: 'pending',
  }]);
  const m2 = await id(MEMBER_A, `INSERT INTO public.check_messages (check_id, sender_id, body, is_deleted) VALUES ('${CHECK_1}', '${MEMBER_A}', 'gone', true)`);
  assert.deepEqual(await queued(admin, m2), []);

  // e) A message on a shared check: every company it is shared between (a revoked share left out), the sender left out.
  await admin.query(`INSERT INTO public.tenants (id, name) VALUES ('c1760000-0000-4000-8000-0000000000cc', 'C');
    INSERT INTO public.shared_checks (check_id, source_tenant_id, target_tenant_id) VALUES ('${CHECK_1}', '${TENANT_A}', '${TENANT_B}');
    INSERT INTO public.shared_checks (check_id, source_tenant_id, target_tenant_id, revoked_at)
      VALUES ('${CHECK_1}', '${TENANT_A}', 'c1760000-0000-4000-8000-0000000000cc', now());`);
  const sm = await id(MEMBER_B, `INSERT INTO public.shared_check_messages (check_id, sender_user_id, sender_tenant_id, body) VALUES ('${CHECK_1}', '${MEMBER_B}', '${TENANT_B}', 'Got it')`);
  assert.deepEqual((await queued(admin, sm)).map((r) => [r.kind, r.audience, r.exclude_user_id, r.title, r.body, r.data.type]).sort(), [
    ['message', TENANT_A, MEMBER_B, 'Message on shared check #1001', 'Got it', 'shared_check_message'],
    ['message', TENANT_B, MEMBER_B, 'Message on shared check #1001', 'Got it', 'shared_check_message'],
  ].sort());

  // A failing enqueue never fails the write it watches: a WARNING, the message kept, no outbox row.
  await admin.query(`ALTER TABLE ${TABLE} ADD CONSTRAINT sql176_test_block CHECK (false) NOT VALID`);
  let m3;
  try {
    warnings.length = 0;
    m3 = await id(MEMBER_A, `INSERT INTO public.check_messages (check_id, sender_id, body) VALUES ('${CHECK_1}', '${MEMBER_A}', 'still saved')`);
    await write(MEMBER_A, `UPDATE public.payment_transfers SET status = 'returned' WHERE id = $1`, [t1]);
  } finally {
    await admin.query(`ALTER TABLE ${TABLE} DROP CONSTRAINT sql176_test_block`);
  }
  assert.deepEqual((await admin.query('SELECT body FROM public.check_messages WHERE id = $1', [m3])).rows, [{ body: 'still saved' }]);
  assert.equal((await admin.query('SELECT status FROM public.payment_transfers WHERE id = $1', [t1])).rows[0].status, 'returned');
  assert.deepEqual(await queued(admin, m3), []);
  assert.equal((await queued(admin, t1)).length, 2);
  assert.deepEqual(warnings.map((w) => w.replace(/[0-9a-f-]{36}/, '<id>')).sort(), [
    'sql176_push_enqueue_failed: check_messages <id> (23514)',
    'sql176_push_enqueue_failed: payment_transfers <id> (23514)',
  ]);

  // An old row (two days) is expired by the next claim, never sent.
  const old = (await admin.query(`INSERT INTO ${TABLE} (kind, audience, tenant_id, title, body, source_table, source_id, source_event, created_at)
    VALUES ('message', '${TENANT_A}', '${TENANT_A}', 'Old', 'Old', 'check_messages', gen_random_uuid(), 'created', now() - interval '2 days') RETURNING id::text`)).rows[0].id;

  // The sender, as checksops (the API login), one transaction per call.
  const api = await connectAs('checksops');
  const call = async (sql, params = []) => {
    await api.query('BEGIN');
    try {
      const res = await api.query(sql, params);
      await api.query('COMMIT');
      return { rows: res.rows, error: null };
    } catch (error) {
      await api.query('ROLLBACK');
      return { rows: null, error };
    }
  };
  try {
    const rowOf = async (outboxId) => (await admin.query(`SELECT status, attempts, sent_count, failed_count, last_error,
      claimed_at IS NOT NULL AS claimed, finished_at IS NOT NULL AS finished FROM ${TABLE} WHERE id = $1`, [outboxId])).rows[0];
    const idOf = async (sourceId, audience) => (await admin.query(`SELECT id::text FROM ${TABLE} WHERE source_id = $1 AND audience = $2`, [sourceId, audience])).rows[0].id;
    const due = (await admin.query(`SELECT count(*)::int AS n FROM ${TABLE} WHERE status = 'pending' AND created_at > now() - interval '1 day'`)).rows[0].n;
    // e1, e2, s1, t1 (2), t2, t3 (2), m1 and sm (2).
    assert.equal(due, 11);
    const claimed = await call('SELECT outbox_id::text, kind, title, body, data, devices FROM public.aws_push_outbox_claim(100)');
    assert.equal(claimed.error, null, claimed.error?.message);
    const devices = Object.fromEntries(claimed.rows.map((r) => [r.outbox_id, r.devices.map((d) => `${d.platform}:${d.token}`)]));
    const ios = (token) => `ios:${token}`;
    // The company's members minus the excluded user; a named user added; each phone once, by token.
    assert.deepEqual(devices[await idOf(e1, TENANT_A)], [ios(TOKEN_A)]);
    assert.deepEqual(devices[await idOf(e2, 'user')], [`android:${TOKEN_B}`]);
    assert.deepEqual(devices[await idOf(s1, TENANT_A)], [ios(TOKEN_A), ios(TOKEN_A2)]);
    assert.deepEqual(devices[await idOf(t1, TENANT_A)], [ios(TOKEN_A2)]);
    assert.deepEqual(devices[await idOf(t1, TENANT_B)], [`android:${TOKEN_B}`]);
    assert.deepEqual(devices[await idOf(t2, TENANT_B)], [`android:${TOKEN_B}`]);
    assert.deepEqual(devices[await idOf(m1, TENANT_A)], [ios(TOKEN_A2)]);
    assert.deepEqual(devices[await idOf(sm, TENANT_A)], [ios(TOKEN_A), ios(TOKEN_A2)]);
    // The shared-check row for B: B's only member sent the message, so no phone: closed as no_devices, not returned.
    const smB = await idOf(sm, TENANT_B);
    assert.equal(devices[smB], undefined);
    assert.deepEqual(await rowOf(smB), { status: 'no_devices', attempts: 0, sent_count: 0, failed_count: 0, last_error: null, claimed: false, finished: true });
    assert.equal(claimed.rows.length, due - 1);
    const first = claimed.rows.find((r) => r.data.endorsement_id === e1);
    assert.deepEqual([first.kind, first.title, first.body], ['signature', 'Endorsement signed', 'Jane Payee signed the endorsement for check #1001 ($1,234.56).']);
    for (const r of claimed.rows) assert.deepEqual(await rowOf(r.outbox_id), { status: 'sending', attempts: 1, sent_count: 0, failed_count: 0, last_error: null, claimed: true, finished: false }, r.outbox_id);
    assert.deepEqual(await rowOf(old), { status: 'expired', attempts: 0, sent_count: 0, failed_count: 0, last_error: null, claimed: false, finished: true });
    // Nothing is due now: the rows are sending and not yet 5 minutes old.
    assert.deepEqual((await call('SELECT * FROM public.aws_push_outbox_claim(100)')).rows, []);

    // Finish: sent; no phone reached with an error and attempts left: back to pending; none reached with no error: failed.
    const finish = async (outboxId, sent, failedCount, error) => (await call('SELECT public.aws_push_outbox_finish($1, $2, $3, $4) AS s', [outboxId, sent, failedCount, error])).rows[0].s;
    const sentId = await idOf(e1, TENANT_A);
    assert.equal(await finish(sentId, 1, 0, null), 'sent');
    assert.deepEqual(await rowOf(sentId), { status: 'sent', attempts: 1, sent_count: 1, failed_count: 0, last_error: null, claimed: true, finished: true });
    assert.equal(await finish(sentId, 1, 0, null), null, 'a row not sending is not finished again');
    const retryId = await idOf(t1, TENANT_A);
    assert.equal(await finish(retryId, 0, 1, 'BadDeviceToken'), 'pending');
    assert.deepEqual(await rowOf(retryId), { status: 'pending', attempts: 1, sent_count: 0, failed_count: 1, last_error: 'BadDeviceToken', claimed: true, finished: false });
    const failId = await idOf(t1, TENANT_B);
    assert.equal(await finish(failId, 0, 0, null), 'failed');
    assert.deepEqual(await rowOf(failId), { status: 'failed', attempts: 1, sent_count: 0, failed_count: 0, last_error: null, claimed: true, finished: true });
    // A partial send counts as sent.
    const partId = await idOf(s1, TENANT_A);
    assert.equal(await finish(partId, 1, 1, 'Unregistered'), 'sent');
    assert.deepEqual(await rowOf(partId), { status: 'sent', attempts: 1, sent_count: 1, failed_count: 1, last_error: 'Unregistered', claimed: true, finished: true });

    // The retried row is due again; a row left sending for 5 minutes is taken again; after 3 attempts a stuck row fails.
    const stuckId = await idOf(m1, TENANT_A);
    await admin.query(`UPDATE ${TABLE} SET claimed_at = now() - interval '6 minutes' WHERE id = $1`, [stuckId]);
    const deadId = await idOf(t2, TENANT_B);
    await admin.query(`UPDATE ${TABLE} SET claimed_at = now() - interval '6 minutes', attempts = 3 WHERE id = $1`, [deadId]);
    const again = (await call('SELECT outbox_id::text FROM public.aws_push_outbox_claim(100)')).rows.map((r) => r.outbox_id).sort();
    assert.deepEqual(again, [retryId, stuckId].sort());
    assert.equal((await rowOf(retryId)).attempts, 2);
    assert.equal((await rowOf(stuckId)).attempts, 2);
    assert.deepEqual(await rowOf(deadId), { status: 'failed', attempts: 3, sent_count: 0, failed_count: 0, last_error: 'not_finished', claimed: true, finished: true });
    // A limit: at most _limit rows (clamped to 1 .. 100).
    await admin.query(`UPDATE ${TABLE} SET status = 'pending' WHERE id = ANY ($1::uuid[])`, [[retryId, stuckId]]);
    assert.equal((await call('SELECT * FROM public.aws_push_outbox_claim(0)')).rows.length, 1);
    assert.equal((await call('SELECT * FROM public.aws_push_outbox_claim(1)')).rows.length, 1);

    // Tokens Apple rejected: removed (at most 500 per call); none, or no array: 0.
    const removed = await call('SELECT public.aws_push_remove_tokens($1::text[]) AS n', [[TOKEN_A2, 'not-a-token']]);
    assert.equal(removed.rows[0].n, 1);
    assert.deepEqual((await admin.query('SELECT token FROM public.device_push_tokens ORDER BY token')).rows.map((r) => r.token), [TOKEN_A, TOKEN_B].sort());
    assert.equal((await call('SELECT public.aws_push_remove_tokens($1::text[]) AS n', [[]])).rows[0].n, 0);
    assert.equal((await call('SELECT public.aws_push_remove_tokens(NULL) AS n')).rows[0].n, 0);

    // The API role never reads or writes the outbox itself, and cannot call the internal functions.
    for (const sql of [`SELECT * FROM ${TABLE}`, `DELETE FROM ${TABLE}`, `UPDATE ${TABLE} SET status = 'sent'`,
      `INSERT INTO ${TABLE} (kind, audience, tenant_id, title, body, source_table, source_id, source_event) VALUES ('message', 'x', '${TENANT_A}', 't', 'b', 'x', gen_random_uuid(), 'x')`,
      `SELECT public.aws_push_enqueue('message', 'x', '${TENANT_A}', NULL, NULL, 't', 'b', '{}', 'x', gen_random_uuid(), 'x')`,
      'SELECT public.aws_push_money_text(100)', 'SELECT public.aws_push_actor()']) {
      const r = await call(sql);
      assert.equal(r.error?.code, '42501', sql);
    }
  } finally {
    await api.end();
  }
  // authenticated cannot read the table or call any of the functions.
  assert.equal((await admin.query(`SELECT has_table_privilege('authenticated', '${TABLE}', 'SELECT') AS t`)).rows[0].t, false);
  for (const fn of FNS) {
    assert.equal((await admin.query(`SELECT has_function_privilege('authenticated', $1, 'EXECUTE') AS a`, [fn])).rows[0].a, false, fn);
  }

  // The file again is a no-op (the rows kept); the tool sees it in place and refuses a re-apply.
  const kept = (await admin.query(`SELECT id::text, status, attempts FROM ${TABLE} ORDER BY id`)).rows;
  assert.equal(await runFile(connectAs), null);
  assert.deepEqual((await admin.query(`SELECT id::text, status, attempts FROM ${TABLE} ORDER BY id`)).rows, kept);
  const inspected = (await inspectReleaseProduction(KEY, { connect, pin, root: ROOT })).details;
  assert.equal(inspected.already_applied, true);
  assert.deepEqual(inspected.precondition_failures, []);
  assert.equal(inspected.live_definition_sha256, PIN.intended_replacement_sha256);
  const replay = await executeReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect, consumedPath: consumedPath() });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, CODES.UNRELATED_MUTATION);
  assert.ok(await outboxCount(admin) > 0);
}));

test('PostgreSQL 16: the file refuses, and changes nothing, when a push_outbox table with other columns exists, without SQL 171\'s table, or without a column the triggers read', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql176-refuse-', 62860, [
  SQL176_SCHEMA,
  `CREATE TABLE ${TABLE} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title text NOT NULL);
   INSERT INTO ${TABLE} (title) VALUES ('kept');`,
], async ({ admin, connectAs }) => {
  const connect = () => connectAs('checksops_admin');
  // Without SQL 171's table: the prerequisite refusal, before anything else.
  const noTokens = await runFile(connectAs);
  assert.equal(noTokens?.code, '55000', noTokens?.message);
  assert.equal(noTokens.message, 'sql176_prerequisite_missing: table device_push_tokens');
  await applySql171(connectAs);

  const before = await catalog(admin);
  assert.deepEqual(before, { functions: 0, triggers: 0, columns: ['id', 'title'] });
  // The engine refuses the pre-state too: the table is not the intended one.
  const s = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
  assert.ok(s.precondition_failures.includes('created_tables_absent_or_intended'), JSON.stringify(s.precondition_failures));
  assert.equal(s.already_applied, false);

  const error = await runFile(connectAs);
  assert.equal(error?.code, '55000', error?.message);
  assert.equal(error.message, 'sql176_unexpected_table: public.push_outbox has columns {id,title}');
  assert.deepEqual(await catalog(admin), before);
  assert.deepEqual((await admin.query(`SELECT title FROM ${TABLE}`)).rows, [{ title: 'kept' }]);

  // Without a column a trigger reads (and with the other table gone) it refuses on the prerequisite, creating nothing.
  await admin.query(`DROP TABLE ${TABLE}`);
  await admin.query('ALTER TABLE public.payment_transfers RENAME COLUMN is_facilitator_fee TO fee_sql176_test');
  try {
    const missing = await runFile(connectAs);
    assert.equal(missing?.code, '55000', missing?.message);
    assert.equal(missing.message, 'sql176_prerequisite_missing: payment_transfers.is_facilitator_fee');
    assert.deepEqual(await catalog(admin), { functions: 0, triggers: 0, columns: null });
    const engine = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
    assert.deepEqual(engine.release_sql_inspect.prerequisites_missing, ['column public.payment_transfers.is_facilitator_fee']);
    assert.ok(engine.precondition_failures.includes('prerequisites_present'));
  } finally {
    await admin.query('ALTER TABLE public.payment_transfers RENAME COLUMN fee_sql176_test TO is_facilitator_fee');
  }
  // With everything in place the file applies.
  assert.equal(await runFile(connectAs), null);
  assert.deepEqual(await catalog(admin), {
    functions: 11,
    triggers: 5,
    columns: ['id', 'kind', 'audience', 'tenant_id', 'user_id', 'exclude_user_id', 'title', 'body', 'data', 'source_table',
      'source_id', 'source_event', 'status', 'attempts', 'sent_count', 'failed_count', 'last_error', 'created_at', 'claimed_at', 'finished_at'],
  });
}));
