/**
 * SQL 186 (aws/workflows/sql/186_second_loss_draft.sql) in the staging guarded executor, on the release engine shared
 * with SQL 90-185 (scripts/deployment-guard/lib/release-sql-state.mjs). Owner 2026-12-07: "Users need to be able to add
 * another mortgage to be handled by the mortgage agent. ..." (the Rossi check). release-sql90-97-executor.test.mjs runs
 * what every release key shares (SQL 186 included); this file covers what is new:
 *
 *   - the pin: staging-authorized (wave 78) from staging read-live run 47860135138, code-derived, selectable, packed, in step with the
 *     production pin (applied 2026-12-08 from the same pre-state, retired); the pinned commit authored the bytes; predecessor and supersedes SQL 166 (as SQL 150 for SQL 147),
 *     no superseded_intended_sha256 (SQL 166 has no object SQL 186 does not replace); the expected pre-state (SQL 166's
 *     function as SQL 166 left it, the new function absent, the Supabase index) derived from SQL 166's bytes;
 *   - the file and spec: the new DEFINER aws_add_second_loss_draft, SQL 166's aws_mortgage_desk_set_monitoring with the
 *     same attributes and ACL and SQL 166's body plus one line (the request's own endorsement order), and
 *     idx_loss_draft_check_id redefined in place (as SQL 148); the prerequisite block, the index block, the REVOKEs and
 *     GRANTs, nothing else; the spec; pre- and post-conditions;
 *   - on PostgreSQL 16 (the release fixture, helpers/sql166-desk-monitoring-schema.mjs and the two-mortgagee columns,
 *     the Supabase index, check_audit_log and SQL 90's aws_is_tenant_member): refused before SQL 166
 *     (predecessors_applied); with SQL 166 applied as the owner the inspect reads the derived pre-state; refused under
 *     FORCE ROW LEVEL SECURITY, with a column missing, with another per-check unique index, or with the index absent or
 *     another definition; a pending pin, drift and an unexpected pre-state cannot apply; one apply through the executor
 *     reaches the intended fingerprint, then a second apply is refused; SQL 166 still reads applied through SQL 186
 *     (supersedes), its own fingerprint the one derived from both files.
 * The behavior is aws/tests/sql186-second-loss-draft-pg.test.mjs.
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
  AUTHORIZED_SQL186_SECOND_LOSS_DRAFT,
  AUTHORIZED_STAGING_SQL,
  RELEASE_2026_10_17_PENDING_SQL_PINS as PINS,
  authorizationFingerprint,
  resolveAuthorizedMigration,
} from '../../scripts/deployment-guard/lib/sql-executor-auth.mjs';
import {
  RELEASE_SQL_KEYS,
  RELEASE_SQL_SPECS,
  RELEASE_STAGING_SQL_KEYS,
  collapse,
  releaseFunctionDefinitions,
  releaseIntendedHash,
  releaseIntendedState,
  releaseReplacedPreState,
  releaseSharedPostconditionFailures,
  releaseSharedPreconditionFailures,
  releaseSqlExecutableText,
  releaseSqlReport,
  releaseStateHash,
  releaseStateText,
  releaseSupersededIntendedHash,
  releaseUnrelatedScope,
} from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import { EXECUTOR_PACK_MEMBERS } from '../../scripts/deployment-guard/sql-executor-ensure.mjs';
import { MIGRATIONS } from '../../scripts/deployment-guard/github-staging-sql-executor.mjs';
import { READ_LIVE_EXPECTED_SENTINEL } from '../../scripts/deployment-guard/lib/sql-executor-read-live.mjs';
import { importGuardedSqlExecutor } from './helpers/import-guarded-sql-executor.mjs';
import { assertStagingPinState, pendingPin } from './helpers/staging-sql-wave1.mjs';
import { pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { deskMonitoringSchema } from './helpers/sql166-desk-monitoring-schema.mjs';
import { DRAFT_NULL } from './helpers/sql134-loss-draft-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-07T12:00:00.000Z';
const KEY = 'sql186';
const ADD = 'public.aws_add_second_loss_draft(uuid, text, text)';
const SET = 'public.aws_mortgage_desk_set_monitoring(uuid, text)';
const IDENTITIES = Object.freeze([ADD, SET]);
const TABLE = 'public.loss_draft_tracking';
const INDEX = 'idx_loss_draft_check_id';
const INDEX_KEY = `${TABLE} ${INDEX}`;
const INDEX_REPORT_NAME = `loss_draft_tracking ${INDEX}`;
const SUPABASE_LABEL = 'supabase_20260309012836';
const RELATIONS = Object.freeze(['public.check_audit_log', 'public.check_intake_items', 'public.check_messages', 'public.loss_draft_audit_log',
  'public.loss_draft_tracking', 'public.mortgage_handling_requests']);
const ACL = Object.freeze(['checksops EXECUTE', 'owner EXECUTE']);
const REVOKES = Object.freeze(['PUBLIC EXECUTE', 'anon EXECUTE', 'authenticated EXECUTE', 'service_role EXECUTE']);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
const SQL166 = fs.readFileSync(path.join(ROOT, PINS.sql166.filename), 'utf8');
const SQL90 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/90_users_only_tenant_roles.sql'), 'utf8');
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));

/** The file's two index constants, as PostgreSQL renders them (the '' quoting undone). */
const fileConstant = (name) => {
  const m = new RegExp(`${name} constant text := '((?:[^']|'')*)';`).exec(TEXT);
  assert.ok(m, name);
  return m[1].replace(/''/g, "'");
};
const SQL186_DEF = fileConstant('c_sql186');
const SUPABASE_DEF = fileConstant('c_supabase');

/** SQL 166's function as SQL 166 left it (applied in both databases). */
const SQL166_FN = releaseIntendedState('sql166', SQL166).functions[SET];
const SQL166_BODY = releaseFunctionDefinitions(SQL166).aws_mortgage_desk_set_monitoring.prosrc;
/** The pre-state both databases are expected to have: SQL 166's function, the new function absent, the Supabase index. */
const PRE_STATE = (() => {
  const state = releaseReplacedPreState(KEY);
  state.functions[SET] = SQL166_FN;
  return state;
})();
const PRE = releaseStateHash(KEY, PRE_STATE);
/** SQL 166's own fingerprint once SQL 186 replaced its function (derived from both files; not pinned). */
const SQL166_AFTER = releaseSupersededIntendedHash('sql166', SQL166, KEY, TEXT);

/** SQL 166's body with the loss draft of the request's own endorsement order: what SQL 186's must be, exactly. */
const expectedSetBody = () => {
  const from = '   WHERE ld.check_intake_item_id = v_req.check_intake_item_id\n';
  assert.equal(SQL166_BODY.split(from).length, 2, 'exactly one lookup in SQL 166\'s body');
  return SQL166_BODY.replace(from, `${from}     AND COALESCE(ld.endorsement_order, 1) = COALESCE(v_req.endorsement_order, 1)\n`);
};

const slice = (text, start, end) => {
  const from = text.indexOf(start);
  const to = from < 0 ? -1 : text.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `${start} not found`);
  return text.slice(from, to + end.length);
};

/**
 * What SQL 186 reads on top of the release fixture and helpers/sql166-desk-monitoring-schema.mjs (run as the superuser
 * before everything is handed to checksops_admin): the two-mortgagee columns (supabase migration 20260716192918 and
 * SQL 148's), the Supabase per-check unique index, check_audit_log and SQL 90's aws_is_tenant_member.
 */
const SECOND_LOSS_DRAFT_SCHEMA = `
ALTER TABLE public.loss_draft_tracking
  ADD COLUMN IF NOT EXISTS created_by uuid,
  ADD COLUMN IF NOT EXISTS endorsement_order integer,
  ADD COLUMN IF NOT EXISTS predecessor_loss_draft_id uuid REFERENCES public.loss_draft_tracking(id) ON DELETE SET NULL;
UPDATE public.loss_draft_tracking SET check_intake_item_id = NULL WHERE id = '${DRAFT_NULL}';
${SUPABASE_DEF};
ALTER TABLE public.mortgage_handling_requests
  ADD COLUMN IF NOT EXISTS endorsement_order integer,
  ADD COLUMN IF NOT EXISTS total_mortgagees integer,
  ADD COLUMN IF NOT EXISTS predecessor_request_id uuid;
CREATE TABLE public.check_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL, tenant_id uuid, actor_id uuid, event_type text NOT NULL,
  event_description text, event_data jsonb, created_at timestamptz DEFAULT now());
ALTER TABLE public.check_audit_log ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.check_audit_log TO checksops, authenticated;
${slice(SQL90, 'CREATE OR REPLACE FUNCTION public.aws_is_tenant_member(_tenant_id uuid)', '$$;')}`;

const { module: executorModule } = await importGuardedSqlExecutor();
const { createHandler } = executorModule;

function releaseEvent(overrides = {}) {
  const key = overrides.key || KEY;
  const pin = overrides.pin || PINS[key];
  const rest = { ...overrides };
  delete rest.pin;
  delete rest.key;
  const event = {
    action: 'apply',
    workstream_id: `staging-${RELEASE_SQL_SPECS[key].choice}`,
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
    one_use_id: `${key}-test-${process.pid}-${Math.random().toString(16).slice(2)}`,
    expiry: '2026-12-07T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = (key = KEY) => releaseEvent({ key, action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql186-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 186 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; predecessor and supersedes SQL 166; the derived pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL186_SECOND_LOSS_DRAFT, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/186_second_loss_draft.sql');
  assert.equal(pin.migration_id, '186_second_loss_draft');
  assert.equal(spec.choice, 'sql186-second-loss-draft');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-07) from staging read-live run 47860135138: already_applied false,
  // precondition_failures [], predecessors {"sql166": true}. It read the derived pre-state.
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-07: staging apply (wave 78) from staging read-live run 47860135138');
  assert.equal(pin.expected_live_definition_sha256, PRE);
  assert.equal(pin.expected_live_definition_sha256, '083a1ff78616a0c521393d80828a8a20da1b62259e9bd1d93e20d83490bb62cd');
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // The expected pre-state: SQL 166's function (derived from SQL 166's bytes), the new function absent and the Supabase
  // index (read back on PostgreSQL 16 below). It is neither the intended state, nor "everything absent", nor SQL 148's
  // helper alone (SQL 166's function present), nor SQL 166's own intended fingerprint (another key's text).
  assert.notEqual(PRE, pin.intended_replacement_sha256);
  assert.notEqual(PRE, releaseStateHash(KEY, {}));
  assert.notEqual(PRE, releaseStateHash(KEY, releaseReplacedPreState(KEY)));
  assert.notEqual(PRE, PINS.sql166.intended_replacement_sha256);
  assert.equal(releaseIntendedHash('sql166', SQL166), PINS.sql166.intended_replacement_sha256);
  // SQL 166 after SQL 186: its one function as SQL 186 renders it. Not pinned (superseded_intended_sha256): SQL 186's
  // fingerprint already fixes it, since SQL 166 has no other object.
  assert.equal(pin.superseded_intended_sha256, undefined);
  assert.deepEqual(RELEASE_SQL_SPECS.sql166.functions.map((fn) => fn.identity), [SET]);
  for (const kind of ['tables', 'policies', 'views', 'indexes', 'triggers', 'added_columns', 'column_acl', 'acl_functions', 'dropped_functions', 'table_privileges']) {
    assert.equal(RELEASE_SQL_SPECS.sql166[kind], undefined, `SQL 166 has no ${kind}`);
  }
  assert.notEqual(SQL166_AFTER, PINS.sql166.intended_replacement_sha256);
  assert.equal(SQL166_AFTER, releaseStateHash('sql166', { functions: { [SET]: releaseIntendedState(KEY, TEXT).functions[SET] } }));
  // The runbook and the production pin name the expected pre-state (derived here), the intended fingerprint, the source
  // and both state texts.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-186-apply.md'), 'utf8');
  for (const value of [PRE, pin.intended_replacement_sha256, pin.source_sha256]) assert.ok(runbook.includes(value), value);
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, PRE_STATE)}\n\`\`\``));
  assert.ok(runbook.includes("**Status:** applied in staging (wave 78, 2026-12-08, apply run 47957183511); staging acceptance: the staging apply under the owner's run approval (\"open the SQL 184 record PR, and run the SQL 186 staging steps and the read-only production check\"); production pin execute-authorized on production's own pre-state (read-only inspect SSM `bb97f4be-ab96-418e-8b41-140262fa9b2c`, 2026-12-08) by the owner-reviewed pin change; applied to production (2026-12-08); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Staging apply \(2026-12-08\)\.\*\* /);
  assert.match(runbook, /\*\*Staging read-live \(2026-12-07\)\.\*\* Run 47860135138/);
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql186-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], [...IDENTITIES]);
  assert.deepEqual([...pin.function_identities], spec.functions.map((fn) => fn.identity));
  assert.deepEqual(spec.predecessors, ['sql166']);
  assert.deepEqual(spec.supersedes, ['sql166']);
  for (const absent of ['runs_before', 'refuse_after', 'production_only']) assert.equal(spec[absent], undefined, absent);
  // Only SQL 186 supersedes SQL 166; nothing supersedes, refuses after or depends on SQL 186.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes('sql166')), [KEY]);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  // No other release migration but SQL 166 creates, replaces, drops or re-grants either function, or names the index.
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const touched = [...(other.functions || []).map((fn) => fn.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((fn) => fn.identity)];
    assert.ok(!touched.includes(ADD), key);
    if (key !== 'sql166') assert.ok(!touched.includes(SET), key);
    assert.ok(!(other.indexes || []).some((i) => i.name === INDEX) && !(other.added_indexes || []).includes(`public.${INDEX}`), key);
  }
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [...IDENTITIES]);
  assert.deepEqual(prod.predecessors, ['sql166']);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-08) on the staging apply. Its pre-state is
  // production's own (read-only inspect SSM bb97f4be): SQL 166's function, the new function absent, the Supabase index,
  // the same as the staging pin's pre-state.
  // Then applied 2026-12-08 ("ADD_SECOND_LOSS_DRAFT") and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-08; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, PRE);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47957183511');
  assert.ok(prod.production_inspect.note.includes(PRE));
  assert.ok(prod.order_note.includes(PRE));
  assert.ok(prod.intended_post_state.note.includes(pin.intended_replacement_sha256));
  // SQL 166's pins are as applied and retired; this change does not touch them.
  assert.equal(PINS.sql166.execute, true, 'the staging SQL 166 pin as committed');
  const sql166 = JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS.sql166.production_pin_rel), 'utf8'));
  assert.equal(sql166.execute, false);
  assert.equal(sql166.applied.result, 'applied');
  assert.equal(sql166.applied.receipt.after_hash, PINS.sql166.intended_replacement_sha256);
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

test('reviewed file and spec: the new DEFINER function, SQL 166\'s function with one line added, the index redefined in place; the prerequisite and index blocks, the REVOKEs and GRANTs, nothing else; the spec; pre- and post-conditions', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  assert.deepEqual(Object.keys(defs), ['aws_add_second_loss_draft', 'aws_mortgage_desk_set_monitoring']);
  for (const def of Object.values(defs)) {
    assert.equal(def.language, 'plpgsql');
    assert.equal(def.volatility, 'v');
    assert.equal(def.parallel, 'u');
    assert.equal(def.security_definer, true);
    assert.equal(def.result, 'jsonb');
    assert.deepEqual(def.config, ['search_path=public, pg_temp']);
  }
  // SQL 166's function: the same attributes, result and ACL; SQL 166's body with exactly one line added.
  const ours = releaseIntendedState(KEY, TEXT).functions[SET];
  const { prosrc_sha256: newBody, ...newAttrs } = ours;
  const { prosrc_sha256: oldBody, ...oldAttrs } = SQL166_FN;
  assert.deepEqual(newAttrs, oldAttrs);
  assert.notEqual(newBody, oldBody);
  assert.equal(defs.aws_mortgage_desk_set_monitoring.prosrc, expectedSetBody());
  // The new function: the member gate on the 1st loss draft's check, the refusals, the writes.
  const add = defs.aws_add_second_loss_draft.prosrc.replace(/--[^\n]*/g, '');
  assert.match(add, /IF v_uid IS NULL THEN\s+RAISE EXCEPTION 'not_authorized' USING ERRCODE = '42501';/);
  assert.match(add, /IF v_tenant IS NULL OR NOT COALESCE\(public\.aws_is_tenant_member\(v_tenant\), false\) THEN\s+RAISE EXCEPTION 'loss_draft_not_found' USING ERRCODE = 'P0002';/);
  assert.match(add, /RAISE EXCEPTION 'second_loss_draft_exists' USING ERRCODE = '23505';/);
  assert.equal([...add.matchAll(/FOR UPDATE/g)].length, 2);
  assert.deepEqual([...add.matchAll(/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE)\s+(public\.[a-z_]+)?/gi)].map((m) => m[0].trim()),
    ['UPDATE public.loss_draft_tracking', 'INSERT INTO public.loss_draft_tracking', 'INSERT INTO public.loss_draft_audit_log', 'INSERT INTO public.check_audit_log']);
  assert.doesNotMatch(add, /_tenant_id|tenant_id\s*=\s*_/, 'the tenant comes from the check, never from the caller');

  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.functions, IDENTITIES.map((identity) => ({ identity, acl: [...ACL], revokes: [...REVOKES] })));
  assert.deepEqual(spec.functions[1], RELEASE_SQL_SPECS.sql166.functions[0]);
  assert.deepEqual(spec.indexes, [{ table: TABLE, name: INDEX, def: SQL186_DEF, replaces: [{ label: SUPABASE_LABEL, def: SUPABASE_DEF }] }]);
  // The Supabase definition is the migration's, as PostgreSQL renders it.
  const supabase = fs.readFileSync(path.join(ROOT, fs.readdirSync(path.join(ROOT, 'supabase/migrations')).filter((f) => f.startsWith('20260309012836'))
    .map((f) => `supabase/migrations/${f}`)[0]), 'utf8');
  assert.ok(supabase.includes(`${SUPABASE_DEF.replace('CREATE UNIQUE INDEX ', 'CREATE UNIQUE INDEX IF NOT EXISTS ')};\n`));
  assert.deepEqual(spec.extra_preconditions, ['no_other_per_check_unique_index']);
  assert.deepEqual(Object.keys(spec.counts), ['other_per_check_unique_indexes']);
  assert.deepEqual(spec.counts.other_per_check_unique_indexes.requires, [TABLE]);
  assert.deepEqual(spec.definer_writes, [...RELATIONS]);
  // The file's prerequisite block names the same objects, and every column it checks is a spec prerequisite, and
  // nothing else.
  const fileObjects = [...TEXT.matchAll(/^\s+\('([^']+)', (?:pg_catalog\.to_reg|\(SELECT r\.oid)/gm)].map((m) => m[1]);
  assert.equal(fileObjects.length, 11);
  assert.deepEqual(spec.prerequisites.slice(0, 11), fileObjects);
  const tables = RELATIONS.map((r) => r.replace(/^public\./, '')).join('|');
  const fileColumns = [...TEXT.matchAll(new RegExp(`\\('(${tables})', '([a-z_]+)'\\)`, 'g'))].map((m) => `column public.${m[1]}.${m[2]}`);
  assert.equal(fileColumns.length, 40);
  assert.deepEqual(spec.prerequisites.slice(11), fileColumns);
  assert.ok(spec.prerequisites.includes(SET), 'the file requires SQL 166\'s function (predecessor)');
  assert.ok(!spec.prerequisites.includes(ADD));
  for (const absent of ['tables', 'policies', 'views', 'column_acl', 'unique_covers', 'whole_tables', 'dropped_functions', 'added_indexes',
    'triggers', 'table_privileges', 'acl_functions', 'render', 'production_noop', 'added_columns', 'altered_relations', 'dropped_triggers',
    'constraints', 'altered_columns', 'dropped_policies']) {
    assert.equal(spec[absent], undefined, absent);
  }
  // The prerequisite and index DO blocks, two CREATE OR REPLACE FUNCTION, one COMMENT, the REVOKE from PUBLIC, the role
  // REVOKE block (both functions), the two GRANTs; the refusal codes.
  const code = TEXT.replace(/--[^\n]*/g, '');
  const outside = code.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$').replace(/'(?:[^']|'')*'/g, "''");
  for (const block of ['sql186_prerequisites', 'sql186_index', 'sql186_revoke']) assert.equal([...code.matchAll(new RegExp(`\\bDO\\s+\\$${block}\\$`, 'g'))].length, 1, block);
  for (const token of ['sql186_prerequisite_missing', 'sql186_definer_cannot_reach', 'sql186_unexpected_index', 'sql186_other_per_check_unique',
    'sql186_duplicate_loss_drafts', 'sql186_index_not_created']) {
    assert.match(code, new RegExp(token), token);
  }
  assert.equal([...code.matchAll(/\bCREATE OR REPLACE FUNCTION\b/g)].length, 2);
  assert.deepEqual([...code.matchAll(/^GRANT\b.*$/gm)].map((m) => m[0]), [`GRANT EXECUTE ON FUNCTION ${ADD} TO checksops;`, `GRANT EXECUTE ON FUNCTION ${SET} TO checksops;`]);
  assert.deepEqual([...code.matchAll(/^REVOKE\b.*$/gm)].map((m) => m[0]), [`REVOKE ALL ON FUNCTION ${ADD} FROM PUBLIC;`, `REVOKE ALL ON FUNCTION ${SET} FROM PUBLIC;`]);
  assert.deepEqual([...outside.matchAll(/\bCOMMENT ON\s+(\w+)\s+(\S+)/g)].map((m) => `${m[1]} ${m[2]}`), ['FUNCTION public.aws_add_second_loss_draft(uuid,']);
  for (const forbidden of [/\bDROP\b/, /\bALTER\b/, /\bCREATE\s+(TABLE|POLICY|VIEW|INDEX|TRIGGER)\b/i,
    /\bTRUNCATE\b/i, /\bINSERT\s+INTO\b/i, /\bUPDATE\s+public\./i, /\bDELETE\s+FROM\b/i, /\bBEGIN\s*;/i, /\bCOMMIT\b/, /\bPOLICY\b/]) {
    assert.doesNotMatch(outside, forbidden, String(forbidden));
  }
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, [...IDENTITIES]);
  assert.deepEqual(scope.skip_indexes, [`public.${INDEX}`]);
  assert.deepEqual(scope.skip_views, []);

  assert.deepEqual(releaseStateText(KEY, releaseIntendedState(KEY, TEXT)).split('\n'), [
    'release sql186 v1',
    `function ${ADD}: lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=search_path=public, pg_temp prosrc=${sha(defs.aws_add_second_loss_draft.prosrc)} acl=checksops EXECUTE;owner EXECUTE`,
    `function ${SET}: lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=search_path=public, pg_temp prosrc=${sha(expectedSetBody())} acl=checksops EXECUTE;owner EXECUTE`,
    `index ${TABLE} ${INDEX}: ${sha(SQL186_DEF)}`,
  ]);
  assert.deepEqual(releaseStateText(KEY, PRE_STATE).split('\n'), [
    'release sql186 v1',
    `function ${ADD}: absent`,
    `function ${SET}: lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=search_path=public, pg_temp prosrc=${sha(SQL166_BODY)} acl=checksops EXECUTE;owner EXECUTE`,
    `index ${TABLE} ${INDEX}: ${sha(SUPABASE_DEF)}`,
  ]);

  // Pre-conditions: SQL 166's function, the new one absent and the Supabase index pass; SQL 166 not applied, a relation
  // unreachable or missing refuses; the index absent or another definition, or another per-check unique index, refuses;
  // SQL 166's function owned by another role, with another grant or another result refuses.
  const at = (def) => ({ [INDEX_KEY]: def == null ? { exists: false } : { exists: true, def: collapse(def) } });
  const definer = Object.fromEntries(RELATIONS.map((table) => [table, true]));
  const base = {
    prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [], dependents: {}, definer,
    indexes: at(SUPABASE_DEF), counts: { other_per_check_unique_indexes: 0 },
  };
  const fn = (acl, over = {}) => ({ functions: { [ADD]: { exists: false }, [SET]: { ...SQL166_FN, owner_is_login: true, acl: [...acl], ...over } } });
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...fn(ACL), ...over }, TEXT);
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({ predecessors_applied: false }), ['predecessors_applied']);
  for (const table of RELATIONS) {
    assert.deepEqual(pre({ definer: { ...definer, [table]: false } }), ['definer_can_write_relations'], table);
    assert.ok(pre({ prerequisites_missing: [table] }).includes('prerequisites_present'), table);
  }
  assert.deepEqual(pre({ indexes: at(SQL186_DEF) }), []);
  assert.deepEqual(pre({ indexes: at(null) }), ['replaced_indexes_replaceable']);
  assert.deepEqual(pre({ indexes: at(SUPABASE_DEF.replace(' WHERE (check_intake_item_id IS NOT NULL)', '')) }), ['replaced_indexes_replaceable']);
  assert.deepEqual(pre({ counts: { other_per_check_unique_indexes: 1 } }), ['no_other_per_check_unique_index']);
  assert.deepEqual(pre({ counts: {} }), ['no_other_per_check_unique_index']);
  assert.deepEqual(pre(fn([...REVOKES, ...ACL])), []);
  assert.deepEqual(pre(fn([...ACL, 'sql186_plain EXECUTE'])), ['function_acl_replaceable']);
  assert.deepEqual(pre(fn(ACL, { owner_is_login: false })), ['functions_owned_by_login']);
  assert.deepEqual(pre(fn(ACL, { result: 'SETOF record' })), ['function_results_match']);
  const report = (indexes) => releaseSqlReport(KEY, { ...base, ...fn(ACL), indexes }, TEXT);
  assert.deepEqual(report(at(SUPABASE_DEF)).index_definitions, [{ name: INDEX_REPORT_NAME, definition: SUPABASE_LABEL }]);
  assert.deepEqual(report(at(SQL186_DEF)).index_definitions, [{ name: INDEX_REPORT_NAME, definition: 'intended' }]);
  // Post-conditions: the intended fingerprint with both functions owned by the login.
  const post = (over = {}) => ({
    live_definition_sha256: PINS[KEY].intended_replacement_sha256,
    functions: Object.fromEntries(IDENTITIES.map((identity) => [identity, { exists: true, owner_is_login: true }])),
    ...over,
  });
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, {}, post(), PINS[KEY]), []);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, {}, post({ live_definition_sha256: PRE }), PINS[KEY]), ['intended_state']);
});

test('PostgreSQL 16: SQL 186 through the executor: refused before SQL 166; the pre-state as derived; refused under FORCE ROW LEVEL SECURITY, with a column missing, another per-check unique index, or the index absent or another definition; a pending pin, drift and an unexpected pre-state cannot apply; one apply on the intended fingerprint, then refused; SQL 166 still applied through SQL 186', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql186-exec-', 61886, { extra: [...deskMonitoringSchema(), SECOND_LOSS_DRAFT_SCHEMA] });
  const { admin, connectAs } = fx;
  try {
    const asOwner = async (sql) => {
      const owner = await connectAs('checksops_admin');
      try { await owner.query(sql); } finally { await owner.end(); }
    };
    const seen = [];
    const connect = async () => {
      const client = await connectAs('checksops_admin');
      const query = client.query.bind(client);
      client.query = (sql, params) => { seen.push(String(sql)); return query(sql, params); };
      return client;
    };
    const inspect = async (key = KEY) => {
      seen.length = 0;
      const result = await handlerFor(connect)(inspectEvent(key));
      assert.equal(result.ok, true, `${key}: ${JSON.stringify(result)}`);
      assert.equal(seen[0], 'BEGIN READ ONLY');
      assert.ok(seen.every((text) => READ_ONLY_STATEMENT_RE.test(text)), JSON.stringify(seen.filter((text) => !READ_ONLY_STATEMENT_RE.test(text))));
      return result.details.receipt;
    };
    const apply = async (live) => {
      const pin = Object.freeze({ ...PINS[KEY], expected_live_definition_sha256: live, execute: true, authorization: 'Owner approved test fixture' });
      return handlerFor(connect, { pins: { [KEY]: pin } })(releaseEvent({ pin }));
    };
    const proc = async (identity) => (await admin.query(`SELECT p.oid::int AS oid, p.prosrc, pg_catalog.pg_get_userbyid(p.proowner) AS owner, p.prosecdef,
        p.proconfig, p.provolatile,
        (SELECT pg_catalog.array_agg(g.name ORDER BY g.name)::text[] FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee)::text END AS name
           FROM pg_catalog.aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE') g) AS execute
      FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure($1)`, [identity])).rows[0] ?? null;
    const indexDef = async () => (await admin.query(`SELECT pg_catalog.pg_get_indexdef(i.indexrelid) AS d, pg_catalog.pg_get_userbyid(c.relowner) AS owner
      FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid WHERE c.relname = $1`, [INDEX])).rows[0] || null;
    const rows = async () => (await admin.query(`SELECT (SELECT count(*) FROM public.loss_draft_audit_log)::int + (SELECT count(*) FROM public.check_audit_log)::int
      + (SELECT count(*) FROM public.check_messages)::int AS n, (SELECT count(*) FROM public.loss_draft_tracking)::int AS drafts`)).rows[0];
    const allOk = RELATIONS.map((table) => ({ name: table.replace(/^public\./, ''), ok: true }));
    const unchanged = async () => {
      assert.equal(await proc(ADD), null);
      assert.equal((await proc(SET))?.prosrc ?? null, SQL166_BODY);
      assert.equal((await indexDef()).d, SUPABASE_DEF);
    };
    const restoreSupabase = async () => asOwner(`DROP INDEX IF EXISTS public.${INDEX}; ${SUPABASE_DEF}`);
    const rowsBefore = await rows();

    // Before SQL 166: refused on the predecessor. Nothing applied.
    assert.equal(await proc(SET), null);
    const early = await inspect();
    assert.deepEqual(early.release_sql_inspect.predecessors, { sql166: false });
    assert.ok(early.precondition_failures.includes('predecessors_applied'), JSON.stringify(early.release_sql_inspect));
    assert.equal((await apply(early.live_definition_sha256)).code, CODES.DEPLOYMENT_COLLISION);
    assert.equal(await proc(ADD), null);
    assert.equal(await proc(SET), null);

    // SQL 166 as the owner: the pre-state both databases are expected to have.
    await asOwner(SQL166);
    assert.equal((await inspect('sql166')).already_applied, true);
    assert.deepEqual(await indexDef(), { d: SUPABASE_DEF, owner: 'checksops_admin' });
    const pre = await inspect();
    assert.deepEqual(pre.precondition_failures, [], JSON.stringify(pre.release_sql_inspect));
    assert.deepEqual(pre.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(pre.release_sql_inspect.predecessors, { sql166: true });
    assert.deepEqual(pre.release_sql_inspect.definer_writes, allOk);
    assert.deepEqual(pre.release_sql_inspect.index_definitions, [{ name: INDEX_REPORT_NAME, definition: SUPABASE_LABEL }]);
    assert.deepEqual(pre.release_sql_inspect.counts, { other_per_check_unique_indexes: 0 });
    assert.deepEqual(pre.release_sql_inspect.functions.map((row) => row.state), ['absent', 'different']);
    assert.equal(pre.already_applied, false);
    assert.equal(pre.live_definition_sha256, PRE, 'the live pre-state equals the one derived from SQL 166\'s bytes and the spec');
    await unchanged();
    const before = await proc(SET);
    assert.deepEqual({ ...before, oid: undefined, prosrc: undefined }, {
      oid: undefined, prosrc: undefined, owner: 'checksops_admin', prosecdef: true, proconfig: ['search_path=public, pg_temp'], provolatile: 'v', execute: ['checksops', 'checksops_admin'],
    });

    // Any relation under FORCE ROW LEVEL SECURITY (the DEFINER owner would be filtered): refused, nothing applied.
    for (const table of RELATIONS) {
      await admin.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      const forced = await inspect();
      assert.deepEqual(forced.precondition_failures, ['definer_can_write_relations'], `${table}: ${JSON.stringify(forced.release_sql_inspect)}`);
      assert.deepEqual(forced.release_sql_inspect.definer_writes, allOk.map((row) => (row.name === table.replace(/^public\./, '') ? { ...row, ok: false } : row)), table);
      assert.equal((await apply(PRE)).code, CODES.DEPLOYMENT_COLLISION, table);
      await unchanged();
      await admin.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
    }
    assert.deepEqual((await inspect()).precondition_failures, []);

    // A column it reads or writes missing: refused, nothing applied.
    await admin.query(`ALTER TABLE ${TABLE} RENAME COLUMN predecessor_loss_draft_id TO predecessor_moved`);
    const missing = await inspect();
    assert.ok(missing.release_sql_inspect.prerequisites_missing.includes(`column ${TABLE}.predecessor_loss_draft_id`), JSON.stringify(missing.release_sql_inspect.prerequisites_missing));
    assert.deepEqual(missing.precondition_failures, ['prerequisites_present']);
    assert.equal((await apply(missing.live_definition_sha256)).code, CODES.DEPLOYMENT_COLLISION);
    await admin.query(`ALTER TABLE ${TABLE} RENAME COLUMN predecessor_moved TO predecessor_loss_draft_id`);
    await unchanged();

    // Another unique index keying the table on check_intake_item_id alone: refused (the file would refuse too).
    await asOwner(`CREATE UNIQUE INDEX ldt_other_per_check ON ${TABLE} (check_intake_item_id) WHERE escrow_status = 'in_escrow'`);
    const other = await inspect();
    assert.deepEqual(other.precondition_failures, ['no_other_per_check_unique_index']);
    assert.deepEqual(other.release_sql_inspect.counts, { other_per_check_unique_indexes: 1 });
    assert.equal(other.live_definition_sha256, PRE, 'the count is a precondition, not part of the fingerprint');
    assert.equal((await apply(PRE)).code, CODES.DEPLOYMENT_COLLISION);
    await asOwner('DROP INDEX public.ldt_other_per_check');
    await unchanged();

    // The index under another definition, then absent: refused, reported by label, nothing applied.
    await asOwner(`DROP INDEX public.${INDEX}; CREATE UNIQUE INDEX ${INDEX} ON ${TABLE} (check_intake_item_id, escrow_status)`);
    const otherDef = await inspect();
    assert.deepEqual(otherDef.precondition_failures, ['replaced_indexes_replaceable']);
    assert.deepEqual(otherDef.release_sql_inspect.index_definitions, [{ name: INDEX_REPORT_NAME, definition: 'other' }]);
    assert.notEqual(otherDef.live_definition_sha256, PRE);
    assert.equal((await apply(otherDef.live_definition_sha256)).code, CODES.DEPLOYMENT_COLLISION);
    await asOwner(`DROP INDEX public.${INDEX}`);
    const absent = await inspect();
    assert.deepEqual(absent.precondition_failures, ['replaced_indexes_replaceable']);
    assert.deepEqual(absent.release_sql_inspect.index_definitions, [{ name: INDEX_REPORT_NAME, definition: 'absent' }]);
    assert.equal((await apply(absent.live_definition_sha256)).code, CODES.DEPLOYMENT_COLLISION);
    assert.equal(await proc(ADD), null);
    assert.equal(await indexDef(), null);
    await restoreSupabase();
    await unchanged();
    assert.equal((await inspect()).live_definition_sha256, PRE);

    // A pending pin cannot apply (pend a copy of the committed pin with the pre-state recorded).
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: PRE });
    const pending = await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }));
    assert.equal(pending.ok, false);
    assert.equal(pending.code, CODES.GUARD_APPLY_FORBIDDEN);
    await unchanged();
    // Drift between the recorded pre-state and the apply refuses (an extra EXECUTE grant); so does SQL 166's function
    // owned by another role. A pin recording the intended state or an unknown hash as the pre-state is refused too.
    await admin.query(`GRANT EXECUTE ON FUNCTION ${SET} TO PUBLIC`);
    assert.equal((await apply(PRE)).code, CODES.DEPLOYMENT_COLLISION);
    await admin.query(`REVOKE EXECUTE ON FUNCTION ${SET} FROM PUBLIC`);
    await admin.query(`ALTER FUNCTION ${SET} OWNER TO checksops`);
    try {
      const foreign = await inspect();
      assert.ok(foreign.precondition_failures.includes('functions_owned_by_login'), JSON.stringify(foreign.precondition_failures));
      assert.equal((await apply(PRE)).code, CODES.DEPLOYMENT_COLLISION);
    } finally {
      // Back to SQL 166's owner; the owner change dropped checksops's own EXECUTE entry (it was the owner's), so it is
      // granted again, as SQL 166 left it.
      await admin.query(`ALTER FUNCTION ${SET} OWNER TO checksops_admin`);
      await admin.query(`GRANT EXECUTE ON FUNCTION ${SET} TO checksops`);
    }
    assert.equal((await apply(PINS[KEY].intended_replacement_sha256)).code, CODES.INVALID_MANIFEST);
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    await unchanged();
    assert.equal((await inspect()).live_definition_sha256, PRE);
    assert.deepEqual((await inspect()).precondition_failures, []);

    // One apply on the intended fingerprint: the new function, SQL 166's function with SQL 186's body (same oid, owner,
    // attributes and ACL), the index re-keyed and owned with the table; no row written.
    const applied = await apply(PRE);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, PRE);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(applied.details.receipt.release_sql_inspect.index_definitions, [{ name: INDEX_REPORT_NAME, definition: 'intended' }]);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(after.precondition_failures, []);
    assert.deepEqual(after.release_sql_inspect.functions.map((row) => row.state), ['intended', 'intended']);
    assert.deepEqual(after.release_sql_inspect.indexes, [{ name: INDEX_REPORT_NAME, state: 'intended' }]);
    assert.deepEqual(await proc(SET), { ...before, prosrc: expectedSetBody() });
    assert.deepEqual({ ...(await proc(ADD)), oid: undefined, prosrc: undefined }, {
      oid: undefined, prosrc: undefined, owner: 'checksops_admin', prosecdef: true, proconfig: ['search_path=public, pg_temp'], provolatile: 'v', execute: ['checksops', 'checksops_admin'],
    });
    assert.deepEqual(await indexDef(), { d: SQL186_DEF, owner: 'checksops_admin' });
    assert.deepEqual(await rows(), rowsBefore, 'no row written');
    // A second apply: refused, the database already past the pinned pre-state.
    assert.equal((await apply(PRE)).code, CODES.UNRELATED_MUTATION);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);

    // SQL 166's own fingerprint has moved on (its function is SQL 186's now), to the one derived from both files, but
    // SQL 166 still counts as applied through SQL 186 (supersedes).
    const sql166 = await inspect('sql166');
    assert.equal(sql166.already_applied, false);
    assert.equal(sql166.live_definition_sha256, SQL166_AFTER);
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, { sql166: true });
  } finally {
    await fx.close();
  }
});
