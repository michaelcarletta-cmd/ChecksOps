/**
 * SQL 190 (aws/workflows/sql/190_check_access_non_partner.sql) in the staging guarded executor, on the release engine
 * shared with SQL 90-189 (scripts/deployment-guard/lib/release-sql-state.mjs). Owner 2026-12-09: "Start SQL 190 (a new
 * migration PR that adds public.aws_can_access_check_non_partner(uuid); nothing applied".
 * release-sql90-97-executor.test.mjs runs what every release key shares (SQL 190 included); this file covers what is
 * new:
 *
 *   - the pin: staging-authorized (wave 81) from staging read-live run 48207281539, code-derived, selectable, packed, in step with the applied and retired production pin; the pinned commit
 *     authored the bytes; no predecessor, nothing superseded; SQL 189 names the function as a prerequisite and its spec
 *     and pins are untouched;
 *   - the spec: one new SECURITY DEFINER function with EXECUTE for checksops, authenticated and the owner; the file's
 *     prerequisite list; the relation its definer must reach; the two catalog counts that mirror the file's
 *     sql190_unexpected_function refusals, with the body hash re-derived from aws/rls 34's bytes; pre- and
 *     post-conditions; the unrelated snapshot; the absent pre-state;
 *   - on PostgreSQL 16 (the live read rule as aws/rls 34 defines it, no non-partner function): the absent pre-state read
 *     back as derived; refused when the live rule's body differs, when the definer cannot reach check_intake_items and
 *     when a foreign function of the name exists; a pending pin and drift cannot apply; one apply through the executor
 *     reaches the intended fingerprint, then is refused as in place; nothing else changes; SQL 189's inspect stops
 *     reporting the prerequisite missing.
 * The behavior is aws/tests/sql190-check-access-non-partner-pg.test.mjs.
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
  AUTHORIZED_SQL190_CHECK_ACCESS_NON_PARTNER,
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
import { policyBlock } from './helpers/stakeholder-policies-pg.mjs';
import { definerReadsSchema } from './helpers/sql126-definer-reads-schema.mjs';
import { RLS34_CAN_ACCESS_CHECK, RLS34_CAN_ACCESS_CHECK_BODY, RLS34_SHARED_TARGET } from './helpers/sql190-check-access-non-partner-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-09T12:00:00.000Z';
const KEY = 'sql190';
const FUNCTION = 'public.aws_can_access_check_non_partner(uuid)';
const RULE = 'public.aws_can_access_check(uuid)';
const TABLE = 'public.check_intake_items';
const ACL = Object.freeze(['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE']);
const REVOKES = Object.freeze(['PUBLIC EXECUTE', 'anon EXECUTE', 'service_role EXECUTE']);
const COUNTS = Object.freeze(['check_access_rule_is_rls34', 'check_access_non_partner_absent_or_replaceable']);
const PREREQUISITES = Object.freeze(['public.check_intake_items', 'column public.check_intake_items.id', 'column public.check_intake_items.tenant_id',
  'public.aws_is_cross_tenant_reader()', 'public.aws_can_access_tenant(uuid)', 'public.aws_can_access_check(uuid)', 'role authenticated', 'role checksops']);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const flat = (sql) => sql.replace(/\s+/g, ' ');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
const RLS34 = fs.readFileSync(path.join(ROOT, 'aws/rls/sql/34_c1c_partner_visibility.sql'), 'utf8');
const RLS11 = fs.readFileSync(path.join(ROOT, 'aws/rls/sql/11_access_helpers.sql'), 'utf8');
/** sha256 of the body PostgreSQL stores for aws/rls 34's public.aws_can_access_check, derived from that file's bytes. */
const RLS34_BODY_SHA256 = sha(releaseFunctionDefinitions(RLS34).aws_can_access_check.prosrc);
/** The function absent: the pre-state both databases are expected to have. */
const ABSENT = releaseStateHash(KEY, {});
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));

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
    expiry: '2026-12-09T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = (key = KEY) => releaseEvent({ key, action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql190-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 190 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; no predecessor, nothing superseded; SQL 189 untouched; the absent pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL190_CHECK_ACCESS_NON_PARTNER, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/190_check_access_non_partner.sql');
  assert.equal(pin.migration_id, '190_check_access_non_partner');
  assert.equal(spec.choice, 'sql190-check-access-non-partner');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-09) from staging read-live run 48207281539: already_applied false,
  // precondition_failures []. It read the derived absent state.
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-09: staging apply (wave 81) from staging read-live run 48207281539');
  assert.equal(pin.expected_live_definition_sha256, ABSENT);
  assert.equal(pin.expected_live_definition_sha256, '9b4e0b87a0e8c7b2d6af01135759ede81110b25c0c3275a03ed056276567fb7a');
  assert.equal(pin.superseded_intended_sha256, undefined);
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(ABSENT, pin.intended_replacement_sha256);
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // The runbook names the absent and intended states (derived here), the fingerprints, the source, the body hash of
  // aws/rls 34's rule (derived here from that file) and the two counts.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-190-apply.md'), 'utf8');
  for (const value of [ABSENT, pin.intended_replacement_sha256, pin.source_sha256, RLS34_BODY_SHA256, 'ADD_CHECK_ACCESS_NON_PARTNER', ...COUNTS]) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, {})}\n\`\`\``));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql190-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], [FUNCTION]);
  assert.deepEqual(spec.functions.map((f) => f.identity), [FUNCTION]);
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  // Nothing supersedes, refuses after or depends on SQL 190 as a predecessor. SQL 189 names the function as a
  // prerequisite (so it refuses until SQL 190 is applied); its spec is as it was.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  assert.ok(RELEASE_SQL_SPECS.sql189.prerequisites.includes(FUNCTION));
  assert.deepEqual(RELEASE_SQL_SPECS.sql189.predecessors, ['sql126']);
  // No other release migration creates, replaces, drops or sets the ACL of the function.
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const touched = [...(other.functions || []).map((fn) => fn.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((fn) => fn.identity)];
    assert.ok(!touched.includes(FUNCTION), key);
  }
  // Under aws/ only aws/rls 11 (the wider text, live in neither database) and SQL 190 define the function.
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', 'aws/**/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
  assert.deepEqual(sqlFiles.filter((f) => /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\.aws_can_access_check_non_partner\s*\(/i.test(read(f))).sort(),
    ['aws/rls/sql/11_access_helpers.sql', pin.filename].sort());
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [FUNCTION]);
  assert.deepEqual(prod.predecessors, []);
  assert.equal(prod.authorization_phrase, 'ADD_CHECK_ACCESS_NON_PARTNER');
  // Production pin execute-authorized (owner-approved pin change of 2026-12-09) on the staging apply. Its pre-state is
  // production's own (read-only inspect SSM 6a26d2bb): the function absent, the same as the staging pin's.
  // Then applied 2026-12-09 ("Run the SQL 190 production apply") and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-09; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, ABSENT);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/48211686473');
  assert.ok(prod.production_inspect.note.includes(ABSENT));
  assert.ok(prod.order_note.includes(ABSENT));
  assert.ok(prod.order_note.includes(RLS34_BODY_SHA256));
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

test('reviewed file and spec: one SECURITY DEFINER function for checksops and authenticated, no table change; the file\'s prerequisites; the two counts; pre- and post-conditions; the unrelated snapshot', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  assert.deepEqual(Object.keys(releaseFunctionDefinitions(TEXT)), ['aws_can_access_check_non_partner']);
  const code = TEXT.replace(/--[^\n]*/g, '');
  assert.match(code, /GRANT EXECUTE ON FUNCTION public\.aws_can_access_check_non_partner\(uuid\) TO checksops, authenticated;/);
  assert.match(code, /REVOKE ALL ON FUNCTION public\.aws_can_access_check_non_partner\(uuid\) FROM PUBLIC;/);
  assert.match(code, /FOREACH v_role IN ARRAY ARRAY\['anon', 'service_role'\] LOOP/);
  assert.match(code, /REVOKE ALL ON FUNCTION public\.aws_can_access_check_non_partner\(uuid\) FROM %I/);
  for (const token of ['sql190_prerequisite_missing', 'sql190_definer_cannot_reach', 'sql190_unexpected_function']) {
    assert.match(code, new RegExp(`RAISE EXCEPTION '${token}: `), token);
  }
  // One function, one grant statement; no table change, policy, RLS, trigger, drop or row change.
  assert.equal((code.match(/\bCREATE OR REPLACE FUNCTION\b/g) || []).length, 1);
  assert.equal((code.match(/\bGRANT\b/g) || []).length, 1);
  for (const forbidden of [/\bALTER TABLE\b/i, /\bCREATE POLICY\b/i, /\bDROP\b/i, /\bTRUNCATE\b/i, /\bCREATE TRIGGER\b/i, /\bCREATE (UNIQUE )?INDEX\b/i, /\bCREATE TABLE\b/i,
    /\bDELETE FROM\b/i, /\bINSERT INTO\b/i, /\bUPDATE public\./i, /\bALTER FUNCTION\b/i]) {
    assert.doesNotMatch(code, forbidden, String(forbidden));
  }
  assert.match(TEXT, /NOT APPLIED\./);
  const spec = RELEASE_SQL_SPECS[KEY];
  // No `result`: the file states RETURNS boolean, which the engine reads from its bytes.
  assert.deepEqual(spec.functions, [{ identity: FUNCTION, acl: [...ACL], revokes: [...REVOKES] }]);
  // The file's own prerequisite list, every entry, and no more.
  assert.deepEqual(spec.prerequisites, [...PREREQUISITES]);
  const named = [...TEXT.matchAll(/^\s+\('([^']+)', (?:pg_catalog\.to_reg|\(SELECT r\.oid)/gm)].map((m) => m[1]);
  const columns = [.../FROM \(VALUES ((?:\('[a-z_]+'\)(?:, )?)+)\) AS want\(col\)/.exec(TEXT)[1].matchAll(/'([a-z_]+)'/g)].map((m) => `column public.check_intake_items.${m[1]}`);
  assert.deepEqual([...spec.prerequisites].sort(), [...named, ...columns].sort());
  assert.equal(named.length, 6);
  assert.deepEqual(columns, ['column public.check_intake_items.id', 'column public.check_intake_items.tenant_id']);
  // The relation the definer must reach is the one the file's sql190_definer_cannot_reach check names.
  assert.deepEqual(spec.definer_writes, [TABLE]);
  assert.ok(flat(code).includes("WHERE t.oid = pg_catalog.to_regclass('public.check_intake_items') AND (me.rolsuper OR me.rolbypassrls OR (pg_catalog.pg_has_role(current_user, t.relowner, 'USAGE') AND NOT t.relforcerowsecurity))"));
  // The two counts are the file's sql190_unexpected_function refusals, with the file's own conditions.
  assert.deepEqual(spec.extra_preconditions, [...COUNTS]);
  assert.deepEqual(Object.keys(spec.counts), [...COUNTS]);
  for (const count of COUNTS) {
    assert.match(spec.counts[count].sql, /^SELECT \(?count\(\*\)/, count);
    assert.deepEqual(Object.keys(spec.counts[count]), ['sql'], count);
  }
  const ruleCondition = `WHERE p.oid = pg_catalog.to_regprocedure('${RULE}') AND l.lanname = 'plpgsql' AND p.prosecdef AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc, 'UTF8')), 'hex') = '${RLS34_BODY_SHA256}'`;
  assert.ok(spec.counts.check_access_rule_is_rls34.sql.endsWith(ruleCondition));
  assert.ok(flat(code).includes(ruleCondition));
  const ownCondition = `WHERE p.oid = pg_catalog.to_regprocedure('${FUNCTION}') AND NOT (l.lanname = 'sql' AND p.prosecdef AND NOT p.proretset AND p.prorettype = 'pg_catalog.bool'::pg_catalog.regtype AND pg_catalog.pg_has_role(current_user, p.proowner, 'USAGE'))`;
  assert.ok(spec.counts.check_access_non_partner_absent_or_replaceable.sql.endsWith(ownCondition));
  assert.ok(flat(code).includes(ownCondition));
  // The body hash the file and the spec compare with is aws/rls 34's, derived from that file's bytes (two ways).
  assert.equal(RLS34_BODY_SHA256, sha(RLS34_CAN_ACCESS_CHECK_BODY));
  assert.deepEqual([releaseFunctionDefinitions(RLS34).aws_can_access_check.language, releaseFunctionDefinitions(RLS34).aws_can_access_check.security_definer], ['plpgsql', true]);
  assert.equal((TEXT.match(new RegExp(RLS34_BODY_SHA256, 'g')) || []).length, 3);
  for (const absent of ['added_columns', 'constraints', 'altered_relations', 'column_acl', 'altered_columns', 'render', 'tables', 'policies', 'triggers', 'indexes', 'acl_functions', 'dropped_functions', 'dropped_policies', 'table_privileges']) {
    assert.equal(spec[absent], undefined, absent);
  }
  const intended = releaseIntendedState(KEY, TEXT);
  const fn = intended.functions[FUNCTION];
  assert.deepEqual([fn.language, fn.volatility, fn.security_definer, fn.result, fn.config, fn.acl],
    ['sql', 's', true, 'boolean', ['row_security=off', 'search_path=public'], [...ACL]]);
  assert.equal(releaseStateText(KEY, {}), ['release sql190 v1', `function ${FUNCTION}: absent`].join('\n'));
  assert.equal(releaseIntendedHash(KEY, TEXT), PINS[KEY].intended_replacement_sha256);
  // The function is aws/rls 34's ELSE branch and not aws/rls 11's wider text.
  const body = releaseFunctionDefinitions(TEXT).aws_can_access_check_non_partner.prosrc;
  const elseBranch = /\bELSE\s+SELECT (public\.aws_is_cross_tenant_reader\(\)[\s\S]*?)\s+INTO _ok;\s+END IF;/.exec(RLS34_CAN_ACCESS_CHECK_BODY)[1];
  assert.equal(flat(body), ` SELECT COALESCE( ${flat(elseBranch)}, false); `);
  assert.notEqual(sha(body), sha(releaseFunctionDefinitions(RLS11).aws_can_access_check_non_partner.prosrc));
  // Unrelated snapshot: only the function is skipped.
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, [FUNCTION]);
  for (const field of ['skip_columns', 'skip_not_null_columns', 'skip_constraints', 'skip_relations', 'skip_policies', 'skip_triggers', 'skip_views', 'skip_indexes', 'skip_sequences', 'acl_relations']) {
    assert.deepEqual(scope[field], [], field);
  }
  // Pre-conditions: absent or the file's own passes; an unreachable relation, a missing prerequisite, a count that is
  // not 1, another owner, another result or a grant the file would not remove refuse.
  const base = { prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [],
    definer: { [TABLE]: true }, counts: Object.fromEntries(COUNTS.map((c) => [c, 1])) };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({ definer: { [TABLE]: false } }), ['definer_can_write_relations']);
  assert.deepEqual(pre({ definer: undefined }), ['definer_can_write_relations']);
  for (const name of PREREQUISITES) assert.deepEqual(pre({ prerequisites_missing: [name] }), ['prerequisites_present'], name);
  // Each count must be exactly 1; an unreadable one refuses.
  for (const count of COUNTS) {
    assert.deepEqual(pre({ counts: { ...base.counts, [count]: 0 } }), [count], count);
    assert.deepEqual(pre({ counts: { ...base.counts, [count]: null } }), [count], count);
  }
  assert.deepEqual(pre({ counts: undefined }), [...COUNTS]);
  const live = { ...fn, owner_is_login: true };
  assert.deepEqual(pre({ functions: { [FUNCTION]: live } }), []);
  for (const revoked of REVOKES) assert.deepEqual(pre({ functions: { [FUNCTION]: { ...live, acl: [revoked, ...ACL].sort() } } }), [], revoked);
  assert.deepEqual(pre({ functions: { [FUNCTION]: { ...live, acl: ['owner EXECUTE', 'sql190_other EXECUTE'] } } }), ['function_acl_replaceable']);
  assert.deepEqual(pre({ functions: { [FUNCTION]: { ...live, owner_is_login: false } } }), ['functions_owned_by_login']);
  assert.deepEqual(pre({ functions: { [FUNCTION]: { ...live, result: 'SETOF boolean' } } }), ['function_results_match']);
  assert.equal(releaseStateHash(KEY, intended), PINS[KEY].intended_replacement_sha256);
  for (const other of [
    { ...intended, functions: {} },
    { ...intended, functions: { [FUNCTION]: { ...fn, acl: ['checksops EXECUTE', 'owner EXECUTE'] } } },
    { ...intended, functions: { [FUNCTION]: { ...fn, acl: ['PUBLIC EXECUTE', ...ACL] } } },
    { ...intended, functions: { [FUNCTION]: { ...fn, security_definer: false } } },
    { ...intended, functions: { [FUNCTION]: { ...fn, config: ['search_path=public'] } } },
    { ...intended, functions: { [FUNCTION]: { ...fn, prosrc_sha256: sha(releaseFunctionDefinitions(RLS11).aws_can_access_check_non_partner.prosrc) } } },
  ]) {
    assert.notEqual(releaseStateHash(KEY, other), PINS[KEY].intended_replacement_sha256);
  }
  // Post-conditions: the intended fingerprint, the function the login's.
  const pin = PINS[KEY];
  const owned = { ...intended, functions: { [FUNCTION]: { ...fn, owner_is_login: true } } };
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, { ...owned, functions: { [FUNCTION]: { ...fn, owner_is_login: false } }, live_definition_sha256: pin.intended_replacement_sha256 }, pin), ['functions_owned_by_login']);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, { ...owned, live_definition_sha256: pin.intended_replacement_sha256 }, pin), []);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, { ...owned, live_definition_sha256: 'f'.repeat(64) }, pin), ['intended_state']);
});

/**
 * The live databases as they are expected to be, on top of the release fixture (which runs aws/rls 11 and so carries
 * the wider non-partner function and aws/rls 11's read rule): the non-partner function dropped (both databases reported
 * it missing on 2026-12-09) and public.aws_can_access_check replaced by aws/rls 34's, verbatim, with aws/rls 34's
 * grants. Then SQL 189's tables, policies and SQL 126's functions' schema, so SQL 189's inspect can be read too.
 */
const RLS34_STATE = `
DROP FUNCTION public.aws_can_access_check_non_partner(uuid);
${RLS34_SHARED_TARGET}
${RLS34_CAN_ACCESS_CHECK}
REVOKE ALL ON FUNCTION public.aws_is_active_shared_check_target(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_can_access_check(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_is_active_shared_check_target(uuid) TO checksops, authenticated;
GRANT EXECUTE ON FUNCTION public.aws_can_access_check(uuid) TO checksops, authenticated;
`;
const SQL189_EXTRA = [
  policyBlock('12_final_select_policies.sql', 'aws_select_check_messages'),
  policyBlock('12_final_select_policies.sql', 'aws_select_check_message_reads'),
  policyBlock('24_complete_write_policies.sql', 'aws_write_check_messages'),
  policyBlock('24_complete_write_policies.sql', 'aws_write_check_message_reads'),
  'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.check_messages, public.check_message_reads TO checksops',
];

test('PostgreSQL 16: SQL 190 through the executor: the absent pre-state as derived; another live rule body, an unreachable table and a foreign function of the name refused; pending and drift refused; one apply on the intended fingerprint, then refused as in place; nothing else changes; SQL 189 no longer reports the prerequisite missing', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql190-exec-', 61890, { extra: [...definerReadsSchema(), ...SQL189_EXTRA, RLS34_STATE] });
  const { admin, connectAs } = fx;
  try {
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
    const asOwner = async (text) => {
      const owner = await connectAs('checksops_admin');
      try { await owner.query(text); } finally { await owner.end(); }
    };
    const present = async () => (await admin.query('SELECT pg_catalog.to_regprocedure($1) IS NOT NULL AS fn', [FUNCTION])).rows[0].fn;
    /** Every function of schema public but SQL 190's: definition, owner, ACL. */
    const otherFunctions = async () => (await admin.query(`SELECT p.oid::regprocedure::text AS fn, pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) AS def,
        pg_catalog.pg_get_userbyid(p.proowner) AS owner, COALESCE(p.proacl::text, '') AS acl
      FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f' AND p.oid IS DISTINCT FROM pg_catalog.to_regprocedure($1) ORDER BY 1`, [FUNCTION])).rows;
    const policies = async () => (await admin.query(`SELECT c.relname || '.' || p.polname AS name, p.polcmd::text AS cmd, p.polpermissive AS permissive, p.polroles::text AS roles,
        pg_catalog.pg_get_expr(p.polqual, p.polrelid) AS qual, pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) AS with_check
      FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid ORDER BY 1`)).rows;
    const tables = async () => (await admin.query(`SELECT c.relname, COALESCE(c.relacl::text, '') AS acl, c.relrowsecurity, c.relforcerowsecurity, pg_catalog.pg_get_userbyid(c.relowner) AS owner
      FROM pg_catalog.pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'v') ORDER BY 1`)).rows;
    const rows = async () => (await admin.query(`SELECT (SELECT count(*)::int FROM public.check_intake_items) AS checks, (SELECT count(*)::int FROM public.check_messages) AS messages,
        (SELECT count(*)::int FROM public.shared_checks) AS shares`)).rows[0];
    const ruleBody = async () => (await admin.query('SELECT p.prosrc FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure($1)', [RULE])).rows[0].prosrc;
    const ones = Object.fromEntries(COUNTS.map((c) => [c, 1]));
    const countsOf = (receipt) => Object.fromEntries(COUNTS.map((c) => [c, receipt.release_sql_inspect.counts?.[c]]));
    const reach = [{ name: 'check_intake_items', ok: true }];

    // The live rule is aws/rls 34's (the stored body is the file's, by the hash the file and the spec compare with) and
    // the non-partner function is absent: the absent state, read back as derived, both counts 1.
    assert.equal(sha(await ruleBody()), RLS34_BODY_SHA256);
    assert.equal(await present(), false);
    const r = await inspect();
    assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
    assert.deepEqual(r.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(r.release_sql_inspect.predecessors, {});
    assert.deepEqual(r.release_sql_inspect.definer_writes, reach);
    assert.equal(r.already_applied, false);
    assert.deepEqual(countsOf(r), ones);
    assert.equal(r.live_definition_sha256, ABSENT, 'the live pre-state equals the derived absent state');
    // SQL 189 reports exactly the one prerequisite missing, as both databases did on 2026-12-09.
    const sql189Before = await inspect('sql189');
    assert.deepEqual(sql189Before.release_sql_inspect.prerequisites_missing, [FUNCTION]);
    assert.ok(sql189Before.precondition_failures.includes('prerequisites_present'));

    const functionsBefore = await otherFunctions();
    const policiesBefore = await policies();
    const tablesBefore = await tables();
    const untouched = async () => {
      assert.equal(await present(), false);
      assert.deepEqual(await otherFunctions(), functionsBefore);
      assert.deepEqual(await policies(), policiesBefore);
      assert.deepEqual(await tables(), tablesBefore);
    };

    // The committed staging pin is staging-authorized on this state: executable, preconditions met.
    assert.equal(r.pin_executable, true);
    assert.equal(r.apply_preconditions_met, true);
    // A pending pin cannot apply, even on exactly this pre-state (pend a copy of the committed pin).
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: ABSENT });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).ok, false);
    // Drift between the recorded pre-state and the apply refuses.
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    await untouched();

    // The live rule's body differs (one more comment line in a plpgsql SECURITY DEFINER function; aws/rls 11's sql
    // rule; plpgsql without SECURITY DEFINER): refused by the count, the fingerprint still the absent one.
    const restoreRule = `${RLS34_CAN_ACCESS_CHECK}`;
    const variants = [
      ['another body', RLS34_CAN_ACCESS_CHECK.replace('AS $$', () => 'AS $$\n-- sql190 test: not the reviewed body')],
      ['aws/rls 11 (sql)', `CREATE OR REPLACE FUNCTION public.aws_can_access_check(_check_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public SET row_security = off AS $$ SELECT public.aws_can_write_check(_check_id) $$;`],
      ['not SECURITY DEFINER', RLS34_CAN_ACCESS_CHECK.replace(/\bSECURITY DEFINER\b/, 'SECURITY INVOKER')],
    ];
    for (const [label, statement] of variants) {
      assert.notEqual(statement, RLS34_CAN_ACCESS_CHECK, label);
      await asOwner(statement);
      try {
        const other = await inspect();
        assert.deepEqual(other.precondition_failures, ['check_access_rule_is_rls34'], `${label}: ${JSON.stringify(other.release_sql_inspect.counts)}`);
        assert.equal(other.release_sql_inspect.counts.check_access_rule_is_rls34, 0, label);
        assert.equal(other.live_definition_sha256, ABSENT, 'the live rule is not part of the fingerprint: the count is what refuses');
        assert.equal((await apply(ABSENT)).code, CODES.DEPLOYMENT_COLLISION, label);
        assert.equal(await present(), false, label);
      } finally {
        await asOwner(restoreRule);
      }
    }
    assert.equal(sha(await ruleBody()), RLS34_BODY_SHA256);
    await untouched();

    // The definer cannot reach check_intake_items (FORCE ROW LEVEL SECURITY; or a table the login does not own):
    // refused, nothing applied.
    await admin.query(`ALTER TABLE ${TABLE} FORCE ROW LEVEL SECURITY`);
    try {
      const forced = await inspect();
      assert.deepEqual(forced.precondition_failures, ['definer_can_write_relations'], JSON.stringify(forced.release_sql_inspect));
      assert.deepEqual(forced.release_sql_inspect.definer_writes, [{ name: 'check_intake_items', ok: false }]);
      assert.equal((await apply(ABSENT)).code, CODES.DEPLOYMENT_COLLISION);
      assert.equal(await present(), false);
    } finally {
      await admin.query(`ALTER TABLE ${TABLE} NO FORCE ROW LEVEL SECURITY`);
    }
    await admin.query(`ALTER TABLE ${TABLE} OWNER TO ubuntu`);
    try {
      assert.deepEqual((await inspect()).precondition_failures, ['definer_can_write_relations']);
      assert.equal((await apply(ABSENT)).code, CODES.DEPLOYMENT_COLLISION);
      assert.equal(await present(), false);
    } finally {
      await admin.query(`ALTER TABLE ${TABLE} OWNER TO checksops_admin`);
    }
    await untouched();

    // A foreign function of the name. (1) Another owner (the superuser's): refused by the count and by ownership.
    const ownShape = 'RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public SET row_security = off AS $$ SELECT true $$';
    await admin.query(`CREATE FUNCTION public.aws_can_access_check_non_partner(_check_id uuid) ${ownShape}`);
    try {
      const foreign = await inspect();
      assert.deepEqual([...foreign.precondition_failures].sort(), ['check_access_non_partner_absent_or_replaceable', 'functions_owned_by_login']);
      assert.notEqual(foreign.live_definition_sha256, ABSENT);
      assert.equal((await apply(ABSENT)).code, CODES.DEPLOYMENT_COLLISION);
      assert.equal((await apply(foreign.live_definition_sha256)).ok, false);
    } finally {
      await admin.query(`DROP FUNCTION ${FUNCTION}`);
    }
    // (2) The login's own, in another shape (plpgsql; not SECURITY DEFINER): refused by the count.
    for (const [label, shape] of [
      ['plpgsql', 'RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public SET row_security = off AS $$ BEGIN RETURN true; END $$'],
      ['invoker', 'RETURNS boolean LANGUAGE sql STABLE SET search_path = public SET row_security = off AS $$ SELECT true $$'],
    ]) {
      await asOwner(`CREATE FUNCTION public.aws_can_access_check_non_partner(_check_id uuid) ${shape}; REVOKE ALL ON FUNCTION ${FUNCTION} FROM PUBLIC`);
      try {
        const shaped = await inspect();
        assert.deepEqual(shaped.precondition_failures, ['check_access_non_partner_absent_or_replaceable'], label);
        assert.notEqual(shaped.live_definition_sha256, ABSENT, label);
        assert.equal((await apply(shaped.live_definition_sha256)).ok, false, label);
      } finally {
        await admin.query(`DROP FUNCTION ${FUNCTION}`);
      }
    }
    // (3) The login's own, of the file's kind but with another body (aws/rls 11's wider text): the file would replace
    // it, so no precondition fails, but it is another pre-state: the recorded absent one refuses as drift.
    await asOwner(`${/CREATE OR REPLACE FUNCTION public\.aws_can_access_check_non_partner\(_check_id uuid\)[\s\S]*?\$\$;/.exec(RLS11)[0]}
      REVOKE ALL ON FUNCTION ${FUNCTION} FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${FUNCTION} TO checksops, authenticated`);
    try {
      const wider = await inspect();
      assert.deepEqual(wider.precondition_failures, []);
      assert.equal(wider.already_applied, false);
      assert.notEqual(wider.live_definition_sha256, ABSENT);
      assert.notEqual(wider.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
      assert.equal((await apply(ABSENT)).code, CODES.DEPLOYMENT_COLLISION);
    } finally {
      await admin.query(`DROP FUNCTION ${FUNCTION}`);
    }
    // (4) A grant the file would not remove on the login's own function: refused.
    await asOwner(`CREATE FUNCTION public.aws_can_access_check_non_partner(_check_id uuid) ${ownShape}; REVOKE ALL ON FUNCTION ${FUNCTION} FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${FUNCTION} TO ubuntu`);
    try {
      assert.deepEqual((await inspect()).precondition_failures, ['function_acl_replaceable']);
    } finally {
      await admin.query(`DROP FUNCTION ${FUNCTION}`);
    }
    await untouched();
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
    assert.deepEqual(countsOf(after), ones);
    assert.equal(await present(), true);
    // The function as the file writes it, owned by the login; EXECUTE for checksops and authenticated, not anon.
    const fn = (await admin.query(`SELECT p.prosrc, pg_catalog.pg_get_userbyid(p.proowner) AS owner, l.lanname, p.prosecdef, p.provolatile::text AS vol, p.proconfig::text AS config
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang WHERE p.oid = pg_catalog.to_regprocedure($1)`, [FUNCTION])).rows[0];
    assert.deepEqual(fn, { prosrc: releaseFunctionDefinitions(TEXT).aws_can_access_check_non_partner.prosrc, owner: 'checksops_admin', lanname: 'sql', prosecdef: true, vol: 's', config: '{search_path=public,row_security=off}' });
    for (const [role, allowed] of [['checksops', true], ['authenticated', true], ['anon', false]]) {
      assert.equal((await admin.query('SELECT has_function_privilege($2, $1, \'EXECUTE\') AS a', [FUNCTION, role])).rows[0].a, allowed, role);
    }
    // Nothing else changes: every other function (public.aws_can_access_check included), every policy, every table's
    // owner, grants and RLS flags, and every row.
    assert.deepEqual(await otherFunctions(), functionsBefore);
    assert.equal(sha(await ruleBody()), RLS34_BODY_SHA256);
    assert.deepEqual(await policies(), policiesBefore);
    assert.deepEqual(await tables(), tablesBefore);
    assert.deepEqual(await rows(), beforeRows);
    assert.ok(beforeRows.checks > 0);
    // A second apply: refused, the database already past the pinned pre-state.
    assert.notEqual((await apply(ABSENT)).ok, true);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);

    // SQL 189 no longer reports the prerequisite missing (its other preconditions are its own).
    const sql189After = await inspect('sql189');
    assert.deepEqual(sql189After.release_sql_inspect.prerequisites_missing, []);
    assert.ok(!sql189After.precondition_failures.includes('prerequisites_present'));
    assert.deepEqual(sql189After.precondition_failures, sql189Before.precondition_failures.filter((name) => name !== 'prerequisites_present'));

    // Re-running the reviewed bytes is a no-op on the fingerprint; a dropped grant is not the intended state.
    await asOwner(TEXT);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    await admin.query(`REVOKE EXECUTE ON FUNCTION ${FUNCTION} FROM authenticated`);
    assert.equal((await inspect()).already_applied, false);
    await asOwner(TEXT);
    assert.equal((await inspect()).already_applied, true);
    assert.deepEqual(await rows(), beforeRows);
  } finally {
    await fx.close();
  }
});
