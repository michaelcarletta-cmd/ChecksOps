/**
 * SQL 204 (aws/workflows/sql/204_claimtitan_note_outbox.sql) in the staging guarded executor, on the release engine shared
 * with SQL 90-203 (scripts/deployment-guard/lib/release-sql-state.mjs). Owner 2026-12-20: "Start phase B", the design
 * docs/CLAIMTITAN_PHASE_B_NOTES_DESIGN.md ("accept B1–B6 as recommended and merge PR 2646"), then "Start the migration
 * PR". release-sql90-97-executor.test.mjs runs what every release key shares (SQL 204 included); this file covers what
 * is new:
 *
 *   - the pin: staging-authorized (wave 96) from staging read-live run 50624404474, code-derived, selectable, packed, in step with the applied and retired production pin; the pinned commit
 *     authored the bytes; no predecessor, supersedes nothing; nothing names it;
 *   - the file and spec: one table (claimtitan_note_outbox: RLS on, one tenant SELECT policy in the
 *     12_final_select_policies form, SELECT for checksops and authenticated, the ACL reset; no token, secret or note text
 *     column), one trigger on check_intake_items, and four SECURITY DEFINER functions (search_path public, row_security
 *     off; EXECUTE checksops and the owner, the trigger function the owner only); the member switch with SQL 90's
 *     membership check; the trigger never fails the change it watches; no other release migration touches them; the
 *     absent and intended states derived;
 *   - on PostgreSQL 16 with SQL 202 applied and default privileges granting new tables to checksops and authenticated:
 *     the absent state read back as derived; a pending pin, drift and check_intake_items unreadable past RLS cannot apply;
 *     one apply through the executor reaches the intended fingerprint with only the file's grants on the new table, then
 *     is refused as already in place; a drifted function grant, table grant, policy or trigger is not intended; a re-run
 *     of the bytes keeps the fingerprint.
 * The behavior is aws/tests/sql204-claimtitan-note-outbox-pg.test.mjs.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CODES } from '../../scripts/deployment-guard/lib/errors.mjs';
import {
  AUTHORIZED_SQL204_CLAIMTITAN_NOTE_OUTBOX,
  AUTHORIZED_STAGING_SQL,
  RELEASE_2026_10_17_PENDING_SQL_PINS as PINS,
  authorizationFingerprint,
  resolveAuthorizedMigration,
} from '../../scripts/deployment-guard/lib/sql-executor-auth.mjs';
import {
  RELEASE_SQL_KEYS,
  RELEASE_SQL_SPECS,
  RELEASE_STAGING_SQL_KEYS,
  releaseFunctionDefinitions,
  releaseIntendedHash,
  releaseIntendedState,
  releaseSharedPreconditionFailures,
  releaseSqlExecutableText,
  releaseStateHash,
  releaseStateText,
  releaseUnrelatedScope,
} from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import { EXECUTOR_PACK_MEMBERS } from '../../scripts/deployment-guard/sql-executor-ensure.mjs';
import { MIGRATIONS } from '../../scripts/deployment-guard/github-staging-sql-executor.mjs';
import { READ_LIVE_EXPECTED_SENTINEL } from '../../scripts/deployment-guard/lib/sql-executor-read-live.mjs';
import { importGuardedSqlExecutor } from './helpers/import-guarded-sql-executor.mjs';
import { assertStagingPinState, pendingPin } from './helpers/staging-sql-wave1.mjs';
import { pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { SQL204_SCHEMA } from './helpers/sql204-claimtitan-notes-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-20T12:00:00.000Z';
const KEY = 'sql204';
const OUTBOX = 'public.claimtitan_note_outbox';
const POLICY = 'aws_select_claimtitan_note_outbox';
const CHECKS = 'public.check_intake_items';
const TRIGGER = 'aws_claimtitan_note_check_change';
const API_ACL = ['checksops EXECUTE', 'owner EXECUTE'];
const OWNER_ACL = ['owner EXECUTE'];
const CLAIM_RESULT = 'TABLE(note_id uuid, tenant_id uuid, connection_id uuid, team_id bigint, ct_claim_id bigint, check_id uuid, milestone text, attempt integer, queued_at timestamp with time zone, carrier_name text, check_number text, amount numeric, issue_date date)';
const RESULTS = Object.freeze({
  'public.aws_claimtitan_connection_set_notes(uuid, uuid, boolean, uuid)': 'boolean',
  'public.aws_claimtitan_on_check_change()': 'trigger',
  'public.aws_claimtitan_notes_claim(integer)': CLAIM_RESULT,
  'public.aws_claimtitan_note_finish(uuid, boolean, integer, text, bigint, integer)': 'text',
});
const FNS = Object.keys(RESULTS);
const TRIGGER_FN = 'public.aws_claimtitan_on_check_change()';
const aclOf = (fn) => (fn === TRIGGER_FN ? OWNER_ACL : API_ACL);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
/** Everything SQL 204 creates absent: the pre-state both databases are expected to have. */
const ABSENT = releaseStateHash(KEY, {});
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));

// SQL 90's helpers, the check columns, SQL 202's file, and default privileges that grant new tables to checksops and
// authenticated (the case that rolled SQL 117 back in staging): the file must leave only its own SELECT grants.
const EXTRA = [
  ...SQL204_SCHEMA,
  'ALTER DEFAULT PRIVILEGES FOR ROLE checksops_admin IN SCHEMA public GRANT ALL ON TABLES TO checksops, authenticated;',
];

const { module: executorModule } = await importGuardedSqlExecutor();
const { createHandler } = executorModule;

function releaseEvent(overrides = {}) {
  const pin = overrides.pin || PINS[KEY];
  const rest = { ...overrides };
  delete rest.pin;
  const event = {
    action: 'apply',
    workstream_id: `staging-${RELEASE_SQL_SPECS[KEY].choice}`,
    branch: 'main',
    commit: pin.commit,
    operator: 'test-agent',
    target_environment: 'staging',
    target_component: 'staging-sql',
    deployment_type: 'sql-executor-invoke',
    owned_components: [pin.filename],
    filename: pin.filename,
    migration_id: pin.migration_id,
    source_sha256: pin.source_sha256,
    intended_replacement_sha256: pin.intended_replacement_sha256,
    expected_live_definition_sha256: pin.expected_live_definition_sha256 || READ_LIVE_EXPECTED_SENTINEL,
    one_use_id: `${KEY}-test-${process.pid}-${Math.random().toString(16).slice(2)}`,
    expiry: '2026-12-20T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = () => releaseEvent({ action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql204-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 204 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; no predecessor; the derived pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL204_CLAIMTITAN_NOTE_OUTBOX, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/204_claimtitan_note_outbox.sql');
  assert.equal(pin.migration_id, '204_claimtitan_note_outbox');
  assert.equal(spec.choice, 'sql204-claimtitan-note-outbox');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-20) from staging read-live run 50624404474: already_applied false,
  // precondition_failures []. It read the derived absent pre-state.
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-20: staging apply (wave 96) from staging read-live run 50624404474');
  assert.equal(pin.expected_live_definition_sha256, ABSENT);
  assert.equal(pin.expected_live_definition_sha256, '7e9937bd39570660f83d8d3178256f9a3f0f88e861d13188c417197baecb4cba');
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(ABSENT, pin.intended_replacement_sha256);
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // The runbook names the absent and intended states (derived here), the intended fingerprint and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-204-apply.md'), 'utf8');
  for (const value of [ABSENT, pin.intended_replacement_sha256, pin.source_sha256]) assert.ok(runbook.includes(value), value);
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, {})}\n\`\`\``));
  assert.ok(runbook.includes("**Status:** applied in staging (wave 96, 2026-12-20, apply run 50633411233); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `a8395d2b-9f17-4d2a-8b2d-d98b0889fbe0`, 2026-12-20) by the owner-approved pin change; applied to production (2026-12-20); the production pin is retired (`execute: false`)."));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql204-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], FNS);
  assert.deepEqual(spec.functions.map((f) => f.identity), FNS);
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'runs_before', 'refuse_after', 'production_only']) assert.equal(spec[absent], undefined, absent);
  // Nothing supersedes, refuses after or depends on SQL 204, and no other release migration names its table, functions
  // or trigger.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    assert.ok(!(other.tables || []).some((t) => t.name === OUTBOX), `${key} ${OUTBOX}`);
    assert.ok(!(other.triggers || []).some((t) => t.name === TRIGGER), `${key} ${TRIGGER}`);
    for (const fn of FNS) assert.ok(!(other.functions || []).some((f) => f.identity === fn), `${key} ${fn}`);
  }
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [...pin.function_identities]);
  assert.deepEqual(prod.predecessors, []);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-20) on the staging apply. Its pre-state is
  // production's own (read-only inspect SSM a8395d2b): the table, trigger and functions absent, the same as the staging pin's.
  // Then applied 2026-12-20 (the owner's "Yes" for that run) and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-20; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.authorization_phrase, 'QUEUE_CLAIMTITAN_NOTES');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, ABSENT);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50633411233');
  assert.ok(prod.production_inspect.note.includes(ABSENT));
  assert.ok(prod.order_note.includes(ABSENT));
  assert.ok(prod.intended_post_state.note.includes(pin.intended_replacement_sha256));
  let bytes = null;
  if (/^[0-9a-f]{40}$/.test(pin.commit)) {
    try {
      bytes = execFileSync('git', ['-C', ROOT, 'show', `${pin.commit}:${pin.filename}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      bytes = null;
    }
  }
  if (bytes !== null) assert.equal(sha(bytes), pin.source_sha256, 'the pinned commit carries the pinned bytes');
});

test('reviewed file and spec: one table (one tenant SELECT policy, SELECT for checksops and authenticated, the ACL reset, no credential or note text column), one trigger that never fails the change, four SECURITY DEFINER functions with their ACLs; no other object', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  assert.deepEqual(Object.keys(defs).sort(), ['aws_claimtitan_connection_set_notes', 'aws_claimtitan_note_finish',
    'aws_claimtitan_notes_claim', 'aws_claimtitan_on_check_change']);
  for (const name of Object.keys(defs)) {
    assert.equal(defs[name].security_definer, true, name);
    assert.equal(defs[name].language, 'plpgsql', name);
    assert.equal(defs[name].volatility, 'v', name);
    assert.deepEqual([...defs[name].config].sort(), ['row_security=off', 'search_path=public'], name);
    // Never a token, a password or a secret.
    assert.doesNotMatch(defs[name].prosrc, /token|password|secret/i, name);
    // Writes only the new table, and the member switch also SQL 202's notes_enabled.
    const written = [...new Set([...defs[name].prosrc.matchAll(/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(public\.\w+)/gi)].map((m) => m[1]))].sort();
    const allowed = name === 'aws_claimtitan_connection_set_notes' ? ['public.claimtitan_connections', OUTBOX] : [OUTBOX];
    assert.deepEqual(written, allowed, name);
  }
  // The member switch's caller check: the passed user is the signed-in user and a member of the tenant (SQL 90, as SQL 202).
  assert.match(defs.aws_claimtitan_connection_set_notes.prosrc, /IF p_user_id IS NULL OR p_user_id IS DISTINCT FROM auth\.uid\(\) OR p_tenant_id IS NULL\s+OR NOT COALESCE\(public\.aws_can_write_tenant\(p_tenant_id\), false\) THEN\s+RAISE EXCEPTION 'claimtitan_forbidden' USING ERRCODE = '42501';/);
  assert.match(defs.aws_claimtitan_connection_set_notes.prosrc, /WHERE c\.id = p_connection_id AND c\.tenant_id = p_tenant_id AND c\.status <> 'disconnected';/);
  // The trigger: only a link (not stale) of an active connection of the check's own company with notes on; one row per
  // link, check, milestone and transaction; any error is a WARNING, never the change's failure (SQL 187's pattern).
  const trigger = defs.aws_claimtitan_on_check_change.prosrc;
  assert.match(trigger, /WHERE l\.claim_id = NEW\.claim_id\s+AND l\.tenant_id = NEW\.tenant_id\s+AND c\.tenant_id = l\.tenant_id\s+AND NOT l\.stale\s+AND c\.status = 'active'\s+AND c\.notes_enabled/);
  assert.match(trigger, /ON CONFLICT \(dedupe_key\) DO NOTHING;/);
  assert.match(trigger, /v_link\.id::text \|\| ':' \|\| NEW\.id::text \|\| ':' \|\| v_milestone \|\| ':' \|\| v_xact/);
  assert.match(trigger, /EXCEPTION WHEN OTHERS THEN\s+RAISE WARNING 'sql204_claimtitan_note_failed: check_intake_items % \(%\)', NEW\.id, SQLSTATE;\s+END;\s+RETURN NULL;\s+END\s*$/);
  // Decision B1's milestones, nothing else.
  for (const [from, to] of [['endorsements_in_progress', 'signatures_requested'], ['approved_for_deposit', 'approved_for_deposit'],
    ['branch_deposit_required', 'branch_deposit_required'], ['loss_draft_required', 'loss_draft'], ['reissue_requested', 'reissue_requested'],
    ['voided', 'voided'], ['deposited', 'deposited'], ['funds_released', 'funds_released']]) {
    assert.match(trigger, new RegExp(`WHEN '${from}' THEN '${to}'`), from);
  }
  assert.equal([...trigger.matchAll(/WHEN '\w+' THEN '\w+'/g)].length, 9);
  // The sender: SKIP LOCKED, at most 20 per connection, a limit of 1 to 100; the finish only moves a row it claimed.
  assert.match(defs.aws_claimtitan_notes_claim.prosrc, /FOR UPDATE OF o SKIP LOCKED/);
  assert.match(defs.aws_claimtitan_notes_claim.prosrc, /CONTINUE WHEN v_count >= 20;/);
  assert.match(defs.aws_claimtitan_notes_claim.prosrc, /LEAST\(GREATEST\(COALESCE\(p_limit, 50\), 1\), 100\)/);
  assert.match(defs.aws_claimtitan_note_finish.prosrc, /WHERE o\.id = p_id AND o\.status = 'sending'/);
  // The ACL reset: SQL 200's loop, over the new table.
  const revoke = /DO \$sql204_table_acl\$[\s\S]*?\$sql204_table_acl\$;\n/;
  assert.match(TEXT, revoke);
  const block = TEXT.match(revoke)[0];
  assert.match(block, /WHERE c\.oid = 'public\.claimtitan_note_outbox'::regclass\s+AND a\.grantee <> c\.relowner/);
  assert.match(block, /REVOKE ALL ON TABLE public\.claimtitan_note_outbox FROM PUBLIC;/);
  assert.match(block, /EXECUTE format\('REVOKE ALL ON TABLE public\.claimtitan_note_outbox FROM %I', pg_catalog\.pg_get_userbyid\(r\.grantee\)\);/);
  for (const code55000 of ['sql204_prerequisite_missing', 'sql204_definer_cannot_read', 'sql204_unexpected_table']) {
    assert.match(TEXT, new RegExp(`RAISE EXCEPTION '${code55000}`), code55000);
  }
  assert.match(TEXT, /RAISE NOTICE 'sql204_already_current'/);
  assert.match(TEXT, /NOT APPLIED\. Apply only through the guarded SQL path/);
  // The only grants: SELECT on the new table, EXECUTE on the three API functions to checksops.
  assert.deepEqual([...TEXT.matchAll(/^GRANT [^\n]+/gm)].map((m) => m[0]), [
    'GRANT SELECT ON TABLE public.claimtitan_note_outbox TO checksops, authenticated;',
    'GRANT EXECUTE ON FUNCTION public.aws_claimtitan_connection_set_notes(uuid, uuid, boolean, uuid) TO checksops;',
    'GRANT EXECUTE ON FUNCTION public.aws_claimtitan_notes_claim(integer) TO checksops;',
    'GRANT EXECUTE ON FUNCTION public.aws_claimtitan_note_finish(uuid, boolean, integer, text, bigint, integer) TO checksops;',
  ]);
  const code = TEXT.replace(/--[^\n]*/g, '').replace(/'(?:[^']|'')*'/g, "''");
  for (const forbidden of [/\bFORCE\b/i,
    /\bDROP\s+(?!POLICY IF EXISTS aws_select_claimtitan_note_outbox ON public\.claimtitan_note_outbox;|TRIGGER IF EXISTS aws_claimtitan_note_check_change ON public\.check_intake_items;)/i,
    /\bBEGIN\s*;/i, /\bCOMMIT\b/i, /ADD COLUMN/i, /ALTER COLUMN/i, /\bDELETE\s+FROM\b/i, /ALTER TABLE public\.(?!claimtitan_note_outbox ENABLE ROW LEVEL SECURITY;)/i,
    /\bUPDATE\s+public\.(?!claimtitan_(?:note_outbox|connections)\b)/i, /\bINSERT\s+INTO\s+public\.(?!claimtitan_note_outbox\b)/i, /\bFOR\s+(INSERT|UPDATE|DELETE|ALL)\s+TO\b/i]) {
    assert.doesNotMatch(code, forbidden, String(forbidden));
  }
  // One trigger, created once.
  assert.deepEqual([...code.matchAll(/CREATE TRIGGER (\w+)/g)].map((m) => m[1]), [TRIGGER]);
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.functions.map(({ identity, acl, result }) => [identity, acl, result]), FNS.map((fn) => [fn, aclOf(fn), fn === 'public.aws_claimtitan_notes_claim(integer)' ? CLAIM_RESULT : undefined]));
  for (const f of spec.functions) assert.deepEqual(f.revokes, ['PUBLIC EXECUTE', 'anon EXECUTE', 'authenticated EXECUTE', 'service_role EXECUTE'], f.identity);
  for (const name of spec.prerequisites) {
    assert.ok(TEXT.includes(name.replace(/^role /, '').replace(/^column public\.(\w+)\.(\w+)$/, "('$1', '$2')")), name);
  }
  assert.deepEqual(spec.definer_writes, [CHECKS, 'public.claimtitan_connections', 'public.claimtitan_claim_links']);
  assert.deepEqual(spec.altered_relations, [CHECKS]);
  assert.deepEqual(spec.triggers, [{ table: CHECKS, name: TRIGGER, def: `CREATE TRIGGER ${TRIGGER} AFTER INSERT OR UPDATE OF status, check_stage, claim_id ON public.check_intake_items FOR EACH ROW EXECUTE FUNCTION public.aws_claimtitan_on_check_change()` }]);
  assert.deepEqual(spec.tables.map((t) => [t.name, t.rls, t.forced, t.acl]), [[OUTBOX, true, false, ['authenticated SELECT', 'checksops SELECT']]]);
  const [outbox] = spec.tables;
  assert.deepEqual(outbox.columns.map(([name]) => name), ['id', 'tenant_id', 'connection_id', 'link_id', 'ct_claim_id', 'check_id', 'milestone',
    'dedupe_key', 'status', 'attempts', 'next_attempt_at', 'claimed_at', 'sent_at', 'finished_at', 'last_status_code', 'last_error', 'ct_note_id', 'created_at']);
  assert.deepEqual(outbox.constraints.map(([name]) => name), ['claimtitan_note_outbox_attempts', 'claimtitan_note_outbox_check_id_fkey',
    'claimtitan_note_outbox_connection_id_fkey', 'claimtitan_note_outbox_ct_claim', 'claimtitan_note_outbox_dedupe_key', 'claimtitan_note_outbox_error',
    'claimtitan_note_outbox_link_id_fkey', 'claimtitan_note_outbox_milestone', 'claimtitan_note_outbox_note_id', 'claimtitan_note_outbox_pkey',
    'claimtitan_note_outbox_status', 'claimtitan_note_outbox_status_code']);
  assert.deepEqual(outbox.indexes.map(([name]) => name), ['claimtitan_note_outbox_connection_idx', 'claimtitan_note_outbox_dedupe',
    'claimtitan_note_outbox_due_idx', 'claimtitan_note_outbox_pkey']);
  // No token, secret, password or note text column: the sender composes the note from the check at send time.
  assert.ok(!outbox.columns.some(([name]) => /token|secret|password|cipher|credential|body|text|payload/i.test(name)));
  assert.deepEqual(spec.policies.map((p) => [p.table, p.name, p.cmd, p.roles, p.permissive, p.with_check]), [[OUTBOX, POLICY, 'SELECT', ['authenticated'], true, null]]);
  assert.equal(spec.counts, undefined);
  assert.equal(spec.extra_preconditions, undefined);
  for (const kind of ['table_privileges', 'column_acl', 'acl_functions', 'dropped_functions', 'views', 'indexes', 'added_columns', 'constraints', 'render', 'dropped_policies']) {
    assert.equal(spec[kind], undefined, kind);
  }
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, FNS);
  assert.deepEqual(scope.skip_relations, [OUTBOX]);
  assert.deepEqual(scope.skip_policies, [`${OUTBOX}.${POLICY}`]);
  assert.deepEqual(scope.skip_triggers, [`${CHECKS}.${TRIGGER}`]);
  const intended = releaseIntendedState(KEY, TEXT);
  for (const fn of FNS) {
    assert.deepEqual(intended.functions[fn].acl, aclOf(fn), fn);
  }
  const text = releaseStateText(KEY, intended);
  assert.match(text, /^release sql204 v1\n/);
  assert.ok(text.includes(`\ntable ${OUTBOX}: kind=r rls=true forced=false\n`));
  assert.ok(text.includes(`\ntable ${OUTBOX} policies: ${POLICY}\ntable ${OUTBOX} triggers: \ntable ${OUTBOX} acl: authenticated SELECT;checksops SELECT`));
  assert.ok(text.includes(`\ntrigger ${CHECKS} ${TRIGGER}: enabled=O def=`));
  assert.ok(text.includes(`function public.aws_claimtitan_notes_claim(integer): lang=plpgsql vol=v parallel=u secdef=true result=${CLAIM_RESULT} `));
  assert.equal(sha(text), PINS[KEY].intended_replacement_sha256);
  assert.equal(releaseStateText(KEY, {}), ['release sql204 v1', ...FNS.map((fn) => `function ${fn}: absent`),
    `policy ${OUTBOX} ${POLICY}: absent`, `table ${OUTBOX}: absent`, `trigger ${CHECKS} ${TRIGGER}: absent`].join('\n'));
  // Pre-conditions: the prerequisites; the three relations readable past RLS; a present table only as intended; present
  // functions owned by the login with no EXECUTE grant the file neither keeps nor revokes. No predecessor.
  const base = {
    prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [],
    definer: { [CHECKS]: true, 'public.claimtitan_connections': true, 'public.claimtitan_claim_links': true },
  };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({ prerequisites_missing: ['public.claimtitan_connections'] }), ['prerequisites_present']);
  assert.deepEqual(pre({ definer: { ...base.definer, [CHECKS]: false } }), ['definer_can_write_relations']);
  assert.deepEqual(pre({ definer: { ...base.definer, 'public.claimtitan_claim_links': false } }), ['definer_can_write_relations']);
  assert.deepEqual(pre({ tables: { [OUTBOX]: intended.tables[OUTBOX] } }), []);
  assert.deepEqual(pre({ tables: { [OUTBOX]: { ...intended.tables[OUTBOX], acl: ['authenticated SELECT', 'checksops SELECT', 'checksops INSERT'] } } }), ['created_tables_absent_or_intended']);
  const fnRow = (over) => ({ functions: { [FNS[0]]: { ...intended.functions[FNS[0]], owner_is_login: true, ...over } } });
  assert.deepEqual(pre(fnRow({})), []);
  assert.deepEqual(pre(fnRow({ owner_is_login: false })), ['functions_owned_by_login']);
  // The file revokes PUBLIC, anon, authenticated and service_role (spec revokes); any other grant it would keep refuses.
  assert.deepEqual(pre(fnRow({ acl: [...API_ACL, 'authenticated EXECUTE'] })), []);
  assert.deepEqual(pre(fnRow({ acl: [...API_ACL, 'reporting EXECUTE'] })), ['function_acl_replaceable']);
  assert.deepEqual(pre(fnRow({ acl: [...API_ACL, 'PUBLIC EXECUTE'] })), []);
  assert.deepEqual(pre(fnRow({ result: 'text' })), ['function_results_match']);
});

test('PostgreSQL 16, SQL 202 applied, default privileges on: SQL 204 through the executor: the absent state as derived, a pending pin and drift cannot apply, one apply on the intended fingerprint (SELECT only on the new table, the trigger on check_intake_items), then already in place; drifted grants, a policy or the trigger disabled are not intended', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql204-exec-', 62400, { extra: EXTRA });
  const { admin, connectAs } = fx;
  try {
    const seen = [];
    const connect = async () => {
      const client = await connectAs('checksops_admin');
      const query = client.query.bind(client);
      client.query = (sql, params) => { seen.push(String(sql)); return query(sql, params); };
      return client;
    };
    const inspect = async () => {
      seen.length = 0;
      const result = await handlerFor(connect)(inspectEvent());
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(seen[0], 'BEGIN READ ONLY');
      assert.ok(seen.every((text) => READ_ONLY_STATEMENT_RE.test(text)), JSON.stringify(seen.filter((text) => !READ_ONLY_STATEMENT_RE.test(text))));
      return result.details.receipt;
    };
    const apply = async (live) => {
      const pin = Object.freeze({ ...PINS[KEY], expected_live_definition_sha256: live, execute: true, authorization: 'Owner approved test fixture' });
      return handlerFor(connect, { pins: { [KEY]: pin } })(releaseEvent({ pin }));
    };
    const asOwner = async (text) => {
      const owner = await connectAs('checksops_admin');
      try { await owner.query(text); } finally { await owner.end(); }
    };
    const tableGrants = async (table) => (await admin.query(`SELECT a.grantee::regrole::text || ' ' || a.privilege_type AS g FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
      WHERE c.oid = '${table}'::regclass AND a.grantee <> c.relowner ORDER BY 1`)).rows.map((row) => row.g);

    // The table, its policy, the trigger and the four functions absent: the derived state.
    const r = await inspect();
    assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
    assert.deepEqual(r.release_sql_inspect.prerequisites_missing, []);
    assert.equal(r.already_applied, false);
    assert.equal(r.live_definition_sha256, ABSENT);
    // The committed staging pin is staging-authorized on this state: executable, preconditions met.
    assert.equal(r.pin_executable, true);
    assert.equal(r.apply_preconditions_met, true);
    // A pending pin cannot apply, even on exactly this pre-state (pend a copy of the committed pin).
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: ABSENT });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).ok, false);
    assert.equal((await admin.query(`SELECT to_regclass('${OUTBOX}') AS t`)).rows[0].t, null);
    // Drift between the recorded pre-state and the apply refuses.
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    // check_intake_items unreadable past RLS (another owner) refuses.
    await admin.query('CREATE ROLE other_owner_sql204 NOLOGIN');
    await admin.query('ALTER TABLE public.check_intake_items OWNER TO other_owner_sql204');
    try {
      const blocked = await inspect();
      assert.ok(blocked.precondition_failures.includes('definer_can_write_relations'), JSON.stringify(blocked.precondition_failures));
    } finally {
      await admin.query('ALTER TABLE public.check_intake_items OWNER TO checksops_admin');
    }

    const applied = await apply(ABSENT);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, ABSENT);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    // The default-privilege grants on the new table are gone; SELECT for checksops and authenticated only.
    assert.deepEqual(await tableGrants(OUTBOX), ['authenticated SELECT', 'checksops SELECT']);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.deepEqual(after.precondition_failures, []);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(after.release_sql_inspect.functions.map((row) => row.state), FNS.map(() => 'intended'));
    assert.deepEqual(after.release_sql_inspect.function_acl.map((row) => row.acl), FNS.map((fn) => aclOf(fn)));
    for (const fn of FNS) {
      assert.equal((await admin.query('SELECT pg_get_function_result($1::regprocedure) AS r', [fn])).rows[0].r, RESULTS[fn], fn);
      assert.equal((await admin.query(`SELECT has_function_privilege('authenticated', $1, 'EXECUTE') AS a`, [fn])).rows[0].a, false, fn);
    }
    assert.equal((await admin.query(`SELECT has_function_privilege('checksops', $1, 'EXECUTE') AS a`, [TRIGGER_FN])).rows[0].a, false);
    // One policy (SELECT) on the table and no trigger there; the one new trigger on check_intake_items.
    assert.deepEqual((await admin.query(`SELECT polname::text AS n, polcmd::text AS c FROM pg_policy WHERE polrelid = '${OUTBOX}'::regclass`)).rows, [{ n: POLICY, c: 'r' }]);
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid = '${OUTBOX}'::regclass AND NOT tgisinternal`)).rows[0].n, 0);
    assert.deepEqual((await admin.query(`SELECT tgname::text AS n FROM pg_trigger WHERE tgrelid = '${CHECKS}'::regclass AND NOT tgisinternal AND tgname LIKE 'aws\\_claimtitan%' ORDER BY 1`)).rows, [{ n: TRIGGER }]);
    // A second apply: refused, the database already past the pinned pre-state.
    assert.notEqual((await apply(ABSENT)).ok, true);
    // A drifted function grant is not intended, nor a table grant, nor another policy, nor the trigger disabled.
    await admin.query(`GRANT EXECUTE ON FUNCTION ${FNS[2]} TO authenticated`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${FNS[2]} FROM authenticated`);
    }
    await admin.query(`GRANT INSERT ON ${OUTBOX} TO authenticated`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`REVOKE INSERT ON ${OUTBOX} FROM authenticated`);
    }
    await admin.query(`CREATE POLICY drift_sql204 ON ${OUTBOX} FOR INSERT TO authenticated WITH CHECK (true)`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`DROP POLICY drift_sql204 ON ${OUTBOX}`);
    }
    await admin.query(`ALTER TABLE ${CHECKS} DISABLE TRIGGER ${TRIGGER}`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`ALTER TABLE ${CHECKS} ENABLE TRIGGER ${TRIGGER}`);
    }
    // Re-running the reviewed bytes is a no-op on the fingerprint (idempotent).
    await asOwner(TEXT);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  } finally {
    await fx.close();
  }
});
