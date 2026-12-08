/**
 * SQL 188 (aws/workflows/sql/188_loss_draft_add_document.sql) in the staging guarded executor, on the release engine
 * shared with SQL 90-187 (scripts/deployment-guard/lib/release-sql-state.mjs). Owner 2026-12-08: "I need to be able to add
 * documents in the loss draft. Right now, if I click the tab docs and hit add document, I receive an error when clicking
 * any document saying fail to add operation not allowed listed", then "Start PR 1" and "Yes start the tooling PR".
 * release-sql90-97-executor.test.mjs runs what every release key shares (SQL 188 included); this file covers what is
 * new:
 *
 *   - the pin: staging-authorized (wave 80) from staging read-live run 48139192593, code-derived, selectable, packed, in step with the
 *     production pin (applied 2026-12-08 from the same pre-state, retired); the pinned commit authored the bytes; no predecessor, supersedes nothing; nothing names it;
 *   - the spec: one SECURITY DEFINER function (EXECUTE checksops and the owner), no table change, the six relations it
 *     must reach past RLS and the reported count of required columns the file does not fill; pre- and post-conditions;
 *     the unrelated snapshot; the absent and intended states derived;
 *   - on PostgreSQL 16: the absent state read back as derived (count 0); refused while a relation it reaches is under
 *     FORCE ROW LEVEL SECURITY; an unexpected required column reported by the count and refused by the file; a pending
 *     pin and drift cannot apply; one apply through the executor reaches the intended fingerprint, then is refused as
 *     in place; no row changes at the apply.
 * The behavior is aws/tests/sql188-loss-draft-add-document-pg.test.mjs.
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
  AUTHORIZED_SQL188_LOSS_DRAFT_ADD_DOCUMENT,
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
  releaseSharedPostconditionFailures,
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
import { DRAFT_A, deskMonitoringSchema } from './helpers/sql166-desk-monitoring-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-08T12:00:00.000Z';
const KEY = 'sql188';
const FUNCTION = 'public.aws_add_loss_draft_document(uuid, text, text)';
const RELATIONS = Object.freeze(['public.check_intake_items', 'public.loss_draft_audit_log', 'public.loss_draft_documents',
  'public.loss_draft_tracking', 'public.mortgage_handling_requests', 'public.user_roles']);
const COUNT = 'loss_draft_documents_unexpected_required_columns';
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
const SQL90 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/90_users_only_tenant_roles.sql'), 'utf8');
/** The function absent: the pre-state both databases are expected to have. */
const ABSENT = releaseStateHash(KEY, {});
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));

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
    expiry: '2026-12-08T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = () => releaseEvent({ action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql188-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 188 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; no predecessor, supersedes nothing; nothing names it', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL188_LOSS_DRAFT_ADD_DOCUMENT, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/188_loss_draft_add_document.sql');
  assert.equal(pin.migration_id, '188_loss_draft_add_document');
  assert.equal(spec.choice, 'sql188-loss-draft-add-document');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-08) from staging read-live run 48139192593: already_applied false,
  // precondition_failures []. It read the derived absent state.
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-08: staging apply (wave 80) from staging read-live run 48139192593');
  assert.equal(pin.expected_live_definition_sha256, ABSENT);
  assert.equal(pin.expected_live_definition_sha256, 'd1fb85338d014922ffcc8ea1def988f96bb704521ac5f6ac85138a17c5e37990');
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(ABSENT, pin.intended_replacement_sha256);
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // The runbook names the absent and intended states (derived here), the intended fingerprint and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-188-apply.md'), 'utf8');
  for (const value of [ABSENT, pin.intended_replacement_sha256, pin.source_sha256, 'ADD_LOSS_DRAFT_DOCUMENT']) assert.ok(runbook.includes(value), value);
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, {})}\n\`\`\``));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql188-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], [FUNCTION]);
  assert.deepEqual(spec.functions.map((f) => f.identity), [FUNCTION]);
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'runs_before', 'refuse_after', 'production_only', 'production_noop', 'extra_preconditions']) assert.equal(spec[absent], undefined, absent);
  // Nothing supersedes, refuses after, depends on or names SQL 188's function.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => key !== KEY && JSON.stringify(RELEASE_SQL_SPECS[key]).includes('aws_add_loss_draft_document')), []);
  // Under aws/ and supabase/migrations only SQL 188 names the function.
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', 'aws/**/*.sql', 'supabase/migrations/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  assert.deepEqual(sqlFiles.filter((f) => f !== pin.filename && /\baws_add_loss_draft_document\b/.test(fs.readFileSync(path.join(ROOT, f), 'utf8'))), []);
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [FUNCTION]);
  assert.deepEqual(prod.predecessors, []);
  assert.equal(prod.authorization_phrase, 'ADD_LOSS_DRAFT_DOCUMENT');
  // Production pin execute-authorized (owner-approved pin change of 2026-12-08) on the staging apply. Its pre-state is
  // production's own (read-only inspect SSM 17e22f62): the function absent, the same as the staging pin's.
  // Then applied 2026-12-08 ("Run the SQL 188 production apply") and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-08; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, ABSENT);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/48148194716');
  assert.ok(prod.production_inspect.note.includes(ABSENT));
  assert.ok(prod.order_note.includes(ABSENT));
  assert.ok(prod.intended_post_state.note.includes(pin.intended_replacement_sha256));
  // The pinned commit authored the bytes.
  let bytes = null;
  try {
    bytes = execFileSync('git', ['-C', ROOT, 'show', `${pin.commit}:${pin.filename}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    bytes = null;
  }
  if (bytes !== null) assert.equal(sha(bytes), pin.source_sha256, 'the pinned commit carries the pinned bytes');
});

test('reviewed file and spec: one SECURITY DEFINER function for checksops, no table change; pre- and post-conditions; the unrelated snapshot', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  assert.deepEqual(Object.keys(releaseFunctionDefinitions(TEXT)), ['aws_add_loss_draft_document']);
  const code = TEXT.replace(/--[^\n]*/g, '');
  assert.match(code, /GRANT EXECUTE ON FUNCTION public\.aws_add_loss_draft_document\(uuid, text, text\) TO checksops;/);
  assert.match(code, /REVOKE ALL ON FUNCTION public\.aws_add_loss_draft_document\(uuid, text, text\) FROM PUBLIC;/);
  for (const token of ['sql188_prerequisite_missing', 'sql188_definer_cannot_reach', 'sql188_unexpected_required_column']) {
    assert.match(code, new RegExp(`RAISE EXCEPTION '${token}: `), token);
  }
  // One grant, no table change, policy, RLS, trigger or drop at the apply (the INSERTs are inside the function body).
  assert.equal((code.match(/\bGRANT\b/g) || []).length, 1);
  for (const forbidden of [/\bALTER TABLE\b/i, /\bCREATE POLICY\b/i, /\bDROP\b/i, /\bTRUNCATE\b/i, /\bCREATE TRIGGER\b/i, /\bCREATE (UNIQUE )?INDEX\b/i, /\bCREATE TABLE\b/i]) {
    assert.doesNotMatch(code, forbidden, String(forbidden));
  }
  const outsideFunction = code.replace(/CREATE OR REPLACE FUNCTION public\.aws_add_loss_draft_document[\s\S]*?\n\$\$;/, '');
  for (const forbidden of [/\bDELETE FROM\b/i, /\bINSERT INTO\b/i, /\bUPDATE public\./i]) assert.doesNotMatch(outsideFunction, forbidden, String(forbidden));
  assert.match(TEXT, /NOT APPLIED\./);
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.functions, [{ identity: FUNCTION, acl: ['checksops EXECUTE', 'owner EXECUTE'], revokes: ['PUBLIC EXECUTE', 'anon EXECUTE', 'authenticated EXECUTE', 'service_role EXECUTE'] }]);
  assert.deepEqual(spec.definer_writes, RELATIONS);
  assert.deepEqual(Object.keys(spec.counts), [COUNT]);
  assert.deepEqual(spec.counts[COUNT].requires, ['public.loss_draft_documents']);
  assert.match(spec.counts[COUNT].sql, /^SELECT count\(\*\)::int AS n FROM pg_catalog\.pg_attribute a WHERE /);
  for (const absent of ['added_columns', 'constraints', 'altered_relations', 'column_acl', 'altered_columns', 'render', 'tables', 'policies', 'triggers', 'indexes', 'acl_functions', 'dropped_functions', 'table_privileges']) {
    assert.equal(spec[absent], undefined, absent);
  }
  const intended = releaseIntendedState(KEY, TEXT);
  const fn = intended.functions[FUNCTION];
  assert.deepEqual([fn.language, fn.volatility, fn.security_definer, fn.result, fn.config, fn.acl],
    ['plpgsql', 'v', true, 'jsonb', ['search_path=public, pg_temp'], ['checksops EXECUTE', 'owner EXECUTE']]);
  assert.equal(releaseStateText(KEY, {}), ['release sql188 v1', `function ${FUNCTION}: absent`].join('\n'));
  assert.equal(releaseIntendedHash(KEY, TEXT), PINS[KEY].intended_replacement_sha256);
  // Unrelated snapshot: only the function is skipped.
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, [FUNCTION]);
  for (const field of ['skip_columns', 'skip_not_null_columns', 'skip_constraints', 'skip_relations', 'skip_policies', 'skip_triggers', 'skip_views', 'skip_indexes', 'skip_sequences', 'acl_relations']) {
    assert.deepEqual(scope[field], [], field);
  }
  // Pre-conditions: absent or intended passes; an unreachable relation, a missing prerequisite or another owner refuse.
  const definer = Object.fromEntries(RELATIONS.map((t) => [t, true]));
  const base = { prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [], definer };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  for (const table of RELATIONS) assert.deepEqual(pre({ definer: { ...definer, [table]: false } }), ['definer_can_write_relations'], table);
  assert.ok(pre({ prerequisites_missing: ['public.aws_is_tenant_member(uuid)'] }).includes('prerequisites_present'));
  assert.deepEqual(pre({ functions: { [FUNCTION]: { ...fn, owner_is_login: true, acl: ['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE'] } } }), []);
  assert.deepEqual(pre({ functions: { [FUNCTION]: { ...fn, owner_is_login: true, acl: ['sql188_other EXECUTE', 'owner EXECUTE'] } } }), ['function_acl_replaceable']);
  assert.deepEqual(pre({ functions: { [FUNCTION]: { ...fn, owner_is_login: false } } }), ['functions_owned_by_login']);
  assert.equal(releaseStateHash(KEY, intended), PINS[KEY].intended_replacement_sha256);
  for (const other of [{ ...intended, functions: {} }, { ...intended, functions: { [FUNCTION]: { ...fn, acl: ['owner EXECUTE'] } } },
    { ...intended, functions: { [FUNCTION]: { ...fn, security_definer: false } } }]) {
    assert.notEqual(releaseStateHash(KEY, other), PINS[KEY].intended_replacement_sha256);
  }
  // Post-conditions: the intended fingerprint, the function the login's.
  const pin = PINS[KEY];
  const owned = { ...intended, functions: { [FUNCTION]: { ...fn, owner_is_login: true } } };
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, { ...owned, functions: { [FUNCTION]: { ...fn, owner_is_login: false } }, live_definition_sha256: pin.intended_replacement_sha256 }, pin), ['functions_owned_by_login']);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, { ...owned, live_definition_sha256: pin.intended_replacement_sha256 }, pin), []);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, { ...owned, live_definition_sha256: 'f'.repeat(64) }, pin), ['intended_state']);
});

const slice = (text, start, end) => {
  const from = text.indexOf(start);
  const to = from < 0 ? -1 : text.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `${start} not found`);
  return text.slice(from, to + end.length);
};

/** What SQL 188 reads on top of the release fixture and the Mortgage Desk loss draft schema, as the merged pg test
 * builds it: loss_draft_documents as Supabase made it, RLS on, SQL 50 / SQL 66's grants (no INSERT). */
const EXTRA = `
CREATE TABLE public.loss_draft_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  loss_draft_id uuid NOT NULL REFERENCES public.loss_draft_tracking(id) ON DELETE CASCADE,
  document_type text NOT NULL, document_label text NOT NULL,
  is_required boolean NOT NULL DEFAULT true, is_submitted boolean NOT NULL DEFAULT false,
  submitted_at timestamptz, submitted_by uuid, file_id uuid, notes text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), file_path text, file_name text);
ALTER TABLE public.loss_draft_documents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.loss_draft_documents FROM checksops, authenticated;
GRANT SELECT, UPDATE, DELETE ON TABLE public.loss_draft_documents TO checksops;
GRANT SELECT, DELETE ON TABLE public.loss_draft_documents TO authenticated;
${slice(SQL90, 'CREATE OR REPLACE FUNCTION public.aws_is_tenant_member(_tenant_id uuid)', '$$;')}
INSERT INTO public.loss_draft_documents (loss_draft_id, document_type, document_label) VALUES ('${DRAFT_A}', 'proof_of_loss', 'Proof of Loss');
`;

test('PostgreSQL 16: SQL 188 through the executor: the absent state as derived, FORCE RLS refused, an unexpected required column counted and refused, pending and drift refused, one apply on the intended fingerprint, then refused as in place; no row changes', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql188-exec-', 61887, { extra: [...deskMonitoringSchema(), EXTRA] });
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
    const present = async () => (await admin.query('SELECT pg_catalog.to_regprocedure($1) IS NOT NULL AS fn', [FUNCTION])).rows[0].fn;
    const rows = async () => (await admin.query(`SELECT
        (SELECT count(*)::int FROM public.loss_draft_documents) AS docs, (SELECT count(*)::int FROM public.loss_draft_audit_log) AS draft_audits,
        (SELECT count(*)::int FROM public.loss_draft_tracking) AS drafts`)).rows[0];
    const allOk = RELATIONS.map((table) => ({ name: table.replace(/^public\./, ''), ok: true }));

    // The absent state, read back as derived (the value the runbook and both pins expect); no unexpected required column.
    const r = await inspect();
    assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
    assert.deepEqual(r.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(r.release_sql_inspect.predecessors, {});
    assert.deepEqual(r.release_sql_inspect.definer_writes, allOk);
    assert.equal(r.already_applied, false);
    assert.equal(r.live_definition_sha256, ABSENT);
    assert.equal(r.release_sql_inspect.counts?.[COUNT], 0, JSON.stringify(r.release_sql_inspect.counts));
    assert.equal(await present(), false);

    // A relation the function reaches under FORCE ROW LEVEL SECURITY: refused, nothing applied.
    for (const table of RELATIONS) {
      await admin.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      const forced = await inspect();
      assert.deepEqual(forced.precondition_failures, ['definer_can_write_relations'], `${table}: ${JSON.stringify(forced.release_sql_inspect)}`);
      assert.equal((await apply(ABSENT)).code, CODES.DEPLOYMENT_COLLISION, table);
      assert.equal(await present(), false, table);
      await admin.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
    }
    // A required column the file does not fill: reported by the count; the apply refuses on the file's own check.
    await admin.query('ALTER TABLE public.loss_draft_documents ADD COLUMN sql188_other uuid');
    await admin.query('UPDATE public.loss_draft_documents SET sql188_other = gen_random_uuid()');
    await admin.query('ALTER TABLE public.loss_draft_documents ALTER COLUMN sql188_other SET NOT NULL');
    assert.equal((await inspect()).release_sql_inspect.counts?.[COUNT], 1);
    assert.equal((await apply(ABSENT)).ok, false);
    assert.equal(await present(), false);
    await admin.query('ALTER TABLE public.loss_draft_documents DROP COLUMN sql188_other');
    assert.equal((await inspect()).release_sql_inspect.counts?.[COUNT], 0);

    // The committed pin is staging-authorized on this state: executable, preconditions met.
    const ready = await inspect();
    assert.equal(ready.pin_executable, true);
    assert.equal(ready.apply_preconditions_met, true);
    // A pending pin cannot apply (pend a copy of the committed pin with the pre-state recorded).
    const pendingCopy = pendingPin({ ...PINS[KEY], expected_live_definition_sha256: ABSENT });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy, expected_live_definition_sha256: ABSENT }))).ok, false);
    // A function of another shape under the same name: another pre-state; drift refuses the recorded one.
    await admin.query(`SET ROLE checksops_admin; CREATE FUNCTION public.aws_add_loss_draft_document(_loss_draft_id uuid, _document_type text, _document_label text) RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$; RESET ROLE`);
    const shaped = await inspect();
    assert.notEqual(shaped.live_definition_sha256, ABSENT);
    assert.equal((await apply(ABSENT)).code, CODES.DEPLOYMENT_COLLISION);
    await admin.query('DROP FUNCTION public.aws_add_loss_draft_document(uuid, text, text)');
    assert.equal((await inspect()).live_definition_sha256, ABSENT);

    const beforeRows = await rows();
    const applied = await apply(ABSENT);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, ABSENT);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(after.precondition_failures, []);
    assert.equal(await present(), true);
    // The apply writes no row: the loss draft and its one document are as they were.
    assert.deepEqual(await rows(), beforeRows);
    assert.equal(beforeRows.docs, 1);
    assert.equal(beforeRows.draft_audits, 0);
    assert.equal((await apply(ABSENT)).code, CODES.UNRELATED_MUTATION);
  } finally {
    await fx.close();
  }
});
