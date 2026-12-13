/**
 * SQL 181 (aws/workflows/sql/181_push_outstanding_reminders.sql) in the staging guarded executor, on the release engine
 * shared with SQL 90-180 (scripts/deployment-guard/lib/release-sql-state.mjs). Outstanding-funds reminders. Owner
 * 2026-12-05: "If there is a claim check file that has outstanding money for more than 30 days, a notification should be
 * sent to all users and partners with the customer name and the subject line, advising there is outstanding funds for
 * that claim"; then 30 days from the last check, every 30 days, "Outstanding deductible is for contractors only to show".
 * release-sql90-97-executor.test.mjs runs what every release key shares (SQL 181 included); this file covers what is new:
 *
 *   - the pin: staging-authorized (wave 73) from staging read-live run 47546582009, code-derived, selectable, packed, in step with the applied and retired production pin; predecessors SQL 176
 *     and SQL 180, supersedes SQL 176 (aws_push_outbox_claim replaced in place), with superseded_intended_sha256.sql176
 *     derived from the three files (SQL 176's state with SQL 180's five trigger functions and SQL 181's claim); SQL 180's
 *     own value for SQL 176 unchanged;
 *   - the file and spec: four functions with their attributes and ACLs (the claim with SQL 176's attributes, result and
 *     ACL; the three new ones owner EXECUTE only), one table (RLS on, no policy, no grant); no other release migration
 *     defines the new objects and only SQL 176 the claim; the expected pre-state derived from SQL 176's bytes;
 *   - on PostgreSQL 16 (SQL 171, SQL 176 and SQL 180 applied as the owner, default privileges granting new tables to
 *     checksops and authenticated): without SQL 180 the predecessor refuses; the pre-state read back as derived; a pending
 *     pin, drift, an extra EXECUTE grant on the claim and a push_outstanding_runs of another shape cannot apply; one apply
 *     through the executor reaches the intended fingerprint, then is refused as already in place; the fingerprint does
 *     not move with rows or the time of day (the claim run as checksops, a run row written); SQL 176 still reads applied,
 *     now through SQL 181, and only while its other objects match, and SQL 180 still reads applied; a drifted function or
 *     table grant or RLS off is not intended; a re-run of the bytes keeps the fingerprint.
 * The behavior is aws/tests/sql181-push-outstanding-reminders-pg.test.mjs.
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
  AUTHORIZED_SQL181_PUSH_OUTSTANDING_REMINDERS,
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
  releaseSupersededIntendedHash,
  releaseUnrelatedScope,
} from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import { EXECUTOR_PACK_MEMBERS } from '../../scripts/deployment-guard/sql-executor-ensure.mjs';
import { MIGRATIONS } from '../../scripts/deployment-guard/github-staging-sql-executor.mjs';
import { READ_LIVE_EXPECTED_SENTINEL } from '../../scripts/deployment-guard/lib/sql-executor-read-live.mjs';
import { importGuardedSqlExecutor } from './helpers/import-guarded-sql-executor.mjs';
import { assertStagingPinState, pendingPin } from './helpers/staging-sql-wave1.mjs';
import { pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { SQL176_SCHEMA, applySql171 } from './helpers/sql176-push-schema.mjs';
import { SQL180_SCHEMA, applySql176 } from './helpers/sql180-push-names-schema.mjs';
import { SQL181_SCHEMA, applySql180 } from './helpers/sql181-push-outstanding-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-05T12:00:00.000Z';
const KEY = 'sql181';
const OWNER_ONLY = ['owner EXECUTE'];
const CLAIM_ACL = ['checksops EXECUTE', 'owner EXECUTE'];
const CLAIM = 'public.aws_push_outbox_claim(integer)';
const CLAIM_RESULT = 'TABLE(outbox_id uuid, kind text, title text, body text, data jsonb, devices jsonb)';
// identity -> [result as pg_get_function_result renders it, language, volatility, SECURITY DEFINER, ACL]
const FUNCTIONS = Object.freeze({
  'public.aws_push_claim_customer(uuid, uuid)': ['text', 'sql', 's', false, OWNER_ONLY],
  'public.aws_push_outstanding_scan(timestamp with time zone)': ['integer', 'plpgsql', 'v', true, OWNER_ONLY],
  'public.aws_push_outstanding_daily()': ['void', 'plpgsql', 'v', true, OWNER_ONLY],
  [CLAIM]: [CLAIM_RESULT, 'plpgsql', 'v', true, CLAIM_ACL],
});
const FNS = Object.keys(FUNCTIONS);
const NEW_FNS = FNS.filter((fn) => fn !== CLAIM);
const RUNS = 'public.push_outstanding_runs';
const DEFINER_READS = ['public.device_push_tokens', 'public.tenant_users', 'public.tenants', 'public.claims', 'public.check_intake_items',
  'public.check_payees', 'public.shared_checks', 'public.claim_settlements'];
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
const SQL176 = fs.readFileSync(path.join(ROOT, PINS.sql176.filename), 'utf8');
const SQL180 = fs.readFileSync(path.join(ROOT, PINS.sql180.filename), 'utf8');
/** The pre-state both databases are expected to have: SQL 176's claim, the new functions and the table absent. */
const SQL176_STATE = releaseIntendedState('sql176', SQL176);
const PRE_STATE = Object.freeze({ functions: { [CLAIM]: SQL176_STATE.functions[CLAIM] } });
const PRE = releaseStateHash(KEY, PRE_STATE);
/** SQL 176 after the later files: every object of its own as its file renders it, the replaced functions as theirs. */
function sql176After(...laters) {
  const state = releaseIntendedState('sql176', SQL176);
  for (const [key, text] of laters) {
    for (const [identity, fn] of Object.entries(releaseIntendedState(key, text).functions)) {
      if (Object.hasOwn(state.functions, identity)) state.functions[identity] = fn;
    }
  }
  return releaseStateHash('sql176', state);
}
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));

// Default privileges that grant new tables to checksops and authenticated (as in SQL 176's executor test): the file
// revokes every non-owner grant on push_outstanding_runs, and its functions keep only their reviewed EXECUTE.
const DEFAULT_PRIVILEGES = 'ALTER DEFAULT PRIVILEGES FOR ROLE checksops_admin IN SCHEMA public GRANT ALL ON TABLES TO checksops, authenticated;';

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
    expiry: '2026-12-05T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = (key = KEY) => releaseEvent({ key, action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql181-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 181 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; predecessors SQL 176 and SQL 180, supersedes SQL 176; the derived pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL181_PUSH_OUTSTANDING_REMINDERS, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/181_push_outstanding_reminders.sql');
  assert.equal(pin.migration_id, '181_push_outstanding_reminders');
  assert.equal(spec.choice, 'sql181-push-outstanding-reminders');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-05) from staging read-live run 47546582009 (after SQL 182 was applied in
  // staging): already_applied false, precondition_failures [], predecessors { sql176: true, sql180: true }. It read the
  // derived pre-state.
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-05: staging apply (wave 73) from staging read-live run 47546582009');
  assert.equal(pin.expected_live_definition_sha256, PRE);
  assert.equal(pin.expected_live_definition_sha256, '576c19eeeb3f73fcbbd61da45c780d7250814c48392c40cab926e3aa0866d7ea');
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/production-sql-181-apply.md'), 'utf8'), /read-live \(2026-12-05\)\.\*\* Run 47546582009/);
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(PRE, pin.intended_replacement_sha256);
  assert.notEqual(PRE, releaseStateHash(KEY, {}), 'the pre-state is SQL 176\'s claim, not an absent one');
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // SQL 176 after SQL 181: every object of its own, its five trigger functions as SQL 180 renders them and the claim as
  // SQL 181 renders it. SQL 180's value (one replacement) and SQL 181's alone are other states; SQL 180's is unchanged.
  assert.deepEqual(Object.keys(pin.superseded_intended_sha256), ['sql176']);
  assert.equal(sql176After(['sql180', SQL180], [KEY, TEXT]), pin.superseded_intended_sha256.sql176);
  assert.equal(sql176After([KEY, TEXT], ['sql180', SQL180]), pin.superseded_intended_sha256.sql176, 'the two replacements touch different functions');
  assert.equal(sql176After(['sql180', SQL180]), PINS.sql180.superseded_intended_sha256.sql176);
  assert.equal(releaseSupersededIntendedHash('sql176', SQL176, 'sql180', SQL180), PINS.sql180.superseded_intended_sha256.sql176);
  assert.equal(sql176After([KEY, TEXT]), releaseSupersededIntendedHash('sql176', SQL176, KEY, TEXT));
  assert.notEqual(pin.superseded_intended_sha256.sql176, PINS.sql180.superseded_intended_sha256.sql176);
  assert.notEqual(pin.superseded_intended_sha256.sql176, releaseSupersededIntendedHash('sql176', SQL176, KEY, TEXT));
  assert.notEqual(pin.superseded_intended_sha256.sql176, releaseIntendedHash('sql176', SQL176));
  assert.equal(releaseIntendedHash('sql176', SQL176), PINS.sql176.intended_replacement_sha256);
  // SQL 180 replaces none of SQL 181's functions and SQL 181 none of SQL 180's.
  const sql180Fns = Object.keys(releaseIntendedState('sql180', SQL180).functions);
  for (const fn of FNS) assert.ok(!sql180Fns.includes(fn), fn);
  // The runbook names the pre-state and intended state (derived here), the fingerprints and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-181-apply.md'), 'utf8');
  for (const value of [PRE, pin.intended_replacement_sha256, pin.source_sha256, pin.superseded_intended_sha256.sql176,
    PINS.sql180.superseded_intended_sha256.sql176, PINS.sql176.intended_replacement_sha256]) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, PRE_STATE)}\n\`\`\``));
  assert.ok(runbook.includes("**Status:** applied in staging (wave 73, 2026-12-05, apply run 47548632881); staging acceptance: the staging apply under the owner's run approval (\"Proceed with the SQL 181 staging steps\"); applied to production (2026-12-05); the production pin is retired (`execute: false`)."));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql181-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], FNS);
  assert.deepEqual(spec.functions.map((fn) => fn.identity), FNS);
  assert.deepEqual(spec.predecessors, ['sql176', 'sql180']);
  assert.deepEqual(spec.supersedes, ['sql176']);
  for (const absent of ['runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  // SQL 180 and SQL 181 supersede SQL 176; no refuse_after is added to SQL 176 or SQL 180; only SQL 191 (which replaces
  // the scan) supersedes or depends on SQL 181; nothing refuses after it.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes('sql176')), ['sql180', KEY]);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes('sql180')), []);
  assert.equal(RELEASE_SQL_SPECS.sql176.refuse_after, undefined);
  assert.equal(RELEASE_SQL_SPECS.sql180.refuse_after, undefined);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), ['sql191']);
  assert.deepEqual(RELEASE_SQL_SPECS.sql191.predecessors, [KEY]);
  assert.deepEqual(RELEASE_SQL_SPECS.sql191.supersedes, [KEY]);
  assert.equal(RELEASE_SQL_SPECS.sql191.refuse_after, undefined);
  // No release migration but SQL 176 defines the claim; none but SQL 191 (the scan) defines the new functions; none the table.
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const touched = [...(other.functions || []).map((fn) => fn.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((fn) => fn.identity)];
    assert.ok(!touched.includes(CLAIM) || key === 'sql176', `${key} ${CLAIM}`);
    for (const fn of NEW_FNS) assert.ok(!touched.includes(fn) || (key === 'sql191' && fn === 'public.aws_push_outstanding_scan(timestamp with time zone)'), `${key} ${fn}`);
    assert.ok(!(other.tables || []).some((t) => t.name === RUNS), `${key} ${RUNS}`);
  }
  // No other file under aws/ or supabase/migrations defines a function or the table of this file, but SQL 191 replaces the
  // scan (its 30 days count from the deposit) and names the runs table among its prerequisites.
  const SQL191 = 'aws/workflows/sql/191_push_outstanding_from_deposit.sql';
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', 'aws/**/*.sql', 'supabase/migrations/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const fn of FNS) {
    const name = /^public\.([a-z0-9_]+)\(/.exec(fn)[1];
    const definers = sqlFiles.filter((file) => new RegExp(`CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+public\\.${name}\\s*\\(`, 'i').test(fs.readFileSync(path.join(ROOT, file), 'utf8')));
    assert.deepEqual(definers.filter((file) => file !== PINS[KEY].filename), fn === CLAIM ? [PINS.sql176.filename] : name === 'aws_push_outstanding_scan' ? [SQL191] : [], name);
  }
  assert.deepEqual(sqlFiles.filter((file) => /push_outstanding_runs/.test(fs.readFileSync(path.join(ROOT, file), 'utf8'))), [PINS[KEY].filename, SQL191]);
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [...pin.function_identities]);
  assert.deepEqual(prod.predecessors, ['sql176', 'sql180']);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-05) on the staging apply from the same pre-state. Its
  // pre-state is production's own (read-only inspect SSM e3b01e1a): SQL 176's claim, the three new functions and the table
  // absent, equal to the staging pin's.
  // Then applied 2026-12-05 ("Run the SQL 181 production apply, REMIND_OUTSTANDING_FUNDS") and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-05; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.authorization_phrase, 'REMIND_OUTSTANDING_FUNDS');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, PRE);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47548632881');
  assert.ok(prod.production_inspect.note.includes(PRE));
  assert.ok(prod.order_note.includes(PRE));
  assert.ok(prod.order_note.includes(pin.superseded_intended_sha256.sql176));
  assert.ok(prod.order_note.includes(PINS.sql180.superseded_intended_sha256.sql176));
  assert.ok(prod.intended_post_state.note.includes(pin.intended_replacement_sha256));
  // SQL 176's pins are as applied and retired; this change does not touch them.
  assert.equal(PINS.sql176.execute, true, 'the staging sql176 pin as committed');
  const sql176 = JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS.sql176.production_pin_rel), 'utf8'));
  assert.equal(sql176.execute, false);
  assert.equal(sql176.applied.result, 'applied');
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

test('reviewed file and spec: four functions (the claim with SQL 176\'s attributes, result and ACL; three owner-only), one table (RLS on, no policy, no grant); no other object', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  const old = releaseFunctionDefinitions(SQL176);
  assert.deepEqual(Object.keys(defs), FNS.map((fn) => /^public\.([a-z0-9_]+)\(/.exec(fn)[1]));
  for (const fn of FNS) {
    const name = /^public\.([a-z0-9_]+)\(/.exec(fn)[1];
    const [, language, volatility, definer] = FUNCTIONS[fn];
    assert.equal(defs[name].language, language, name);
    assert.equal(defs[name].volatility, volatility, name);
    assert.equal(defs[name].security_definer, definer, name);
    assert.deepEqual([...defs[name].config].sort(), definer ? ['row_security=off', 'search_path=public'] : ['search_path=public'], name);
  }
  // The claim: SQL 176's attributes, and SQL 176's body after one guarded call to the daily gate.
  const claimName = 'aws_push_outbox_claim';
  for (const field of ['language', 'volatility', 'security_definer', 'result']) assert.equal(defs[claimName][field], old[claimName][field], field);
  assert.deepEqual([...defs[claimName].config].sort(), [...old[claimName].config].sort());
  assert.notEqual(defs[claimName].prosrc, old[claimName].prosrc);
  assert.match(defs[claimName].prosrc, /PERFORM public\.aws_push_outstanding_daily\(\);[\s\S]*EXCEPTION WHEN OTHERS THEN\n\s+RAISE WARNING 'sql181_outstanding_scan_failed: daily \(%\)'/);
  const oldBody = old[claimName].prosrc;
  assert.ok(defs[claimName].prosrc.includes(oldBody.slice(oldBody.indexOf('UPDATE public.push_outbox'))), 'SQL 176\'s body follows unchanged');
  for (const code55000 of ['sql181_prerequisite_missing', 'sql181_unexpected_table']) {
    assert.match(TEXT, new RegExp(`RAISE EXCEPTION '${code55000}`), code55000);
  }
  // Outside the dollar-quoted bodies: two DO blocks (the prerequisites and the table's grants), the table and the four
  // functions, RLS on the new table, the REVOKEs from PUBLIC and the claim's GRANT to checksops; no policy, no other
  // table change.
  const code = TEXT.replace(/--[^\n]*/g, '');
  const outside = code.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$');
  const bare = outside.replace(/'(?:[^']|'')*'/g, "''");
  assert.equal([...outside.matchAll(/\bDO\s+\$/g)].length, 2);
  assert.deepEqual([...outside.matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(TABLE|INDEX|FUNCTION|POLICY|TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?(\S+?)(?:\(|\s)/gi)].map((m) => `${m[1].toUpperCase()} ${m[2]}`), [
    `TABLE ${RUNS}`, ...FNS.map((fn) => `FUNCTION ${fn.replace(/\(.*$/, '')}`),
  ]);
  assert.deepEqual([...outside.matchAll(/\bALTER\s+TABLE\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')), [`ALTER TABLE ${RUNS} ENABLE ROW LEVEL SECURITY;`]);
  assert.deepEqual([...bare.matchAll(/\b(GRANT|REVOKE)\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')), [
    'REVOKE ALL ON FUNCTION public.aws_push_claim_customer(uuid, uuid) FROM PUBLIC;',
    'REVOKE ALL ON FUNCTION public.aws_push_outstanding_scan(timestamptz) FROM PUBLIC;',
    'REVOKE ALL ON FUNCTION public.aws_push_outstanding_daily() FROM PUBLIC;',
    `REVOKE ALL ON FUNCTION ${CLAIM} FROM PUBLIC;`,
    `GRANT EXECUTE ON FUNCTION ${CLAIM} TO checksops;`,
  ]);
  assert.deepEqual([...bare.matchAll(/\bDROP\s+[^;]+;/gi)], []);
  for (const forbidden of [/\bPOLICY\b/i, /\bFORCE\b/i, /\bBEGIN\s*;/i, /\bCOMMIT\b/i, /\bTRUNCATE\b/i, /ADD COLUMN/i, /ALTER COLUMN/i, /\bSECURITY\s+INVOKER\b/i, /\bTRIGGER\b/i]) {
    assert.doesNotMatch(bare, forbidden, String(forbidden));
  }
  // Row writes only inside the function bodies (the outbox and the run days), none at the apply.
  assert.deepEqual([...bare.matchAll(/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(public\.\w+)/gi)], []);

  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.functions, FNS.map((identity) => (identity === CLAIM
    ? { identity, acl: CLAIM_ACL, result: CLAIM_RESULT }
    : { identity, acl: OWNER_ONLY })));
  // The claim keeps SQL 176's ACL and result.
  assert.deepEqual(RELEASE_SQL_SPECS.sql176.functions.find((f) => f.identity === CLAIM), spec.functions.find((f) => f.identity === CLAIM));
  for (const name of ['public.push_outbox', 'public.device_push_tokens',
    'public.aws_push_enqueue(text, text, uuid, uuid, uuid, text, text, jsonb, text, uuid, text)', 'public.aws_push_money_text(bigint)',
    CLAIM, 'public.aws_push_short_name(text)', 'public.aws_push_insured_from_payee_line(text)', 'column public.tenants.company_type']) {
    assert.ok(spec.prerequisites.includes(name), name);
  }
  // Every function prerequisite is one the file's own check names.
  const fnList = TEXT.slice(TEXT.indexOf('FOREACH v_fn IN ARRAY ARRAY['), TEXT.indexOf('] LOOP'));
  assert.deepEqual(spec.prerequisites.filter((p) => p.includes('(')), [...fnList.matchAll(/'(public\.[^']+)'/g)].map((m) => m[1]));
  // Every table and column prerequisite is one the file's own check names.
  const values = TEXT.slice(TEXT.indexOf('SELECT * FROM (VALUES'), TEXT.indexOf(') AS v(tbl, col)'));
  const named = new Set([...values.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => `${m[1]}.${m[2]}`));
  assert.equal(named.size, 35);
  assert.deepEqual(spec.prerequisites.filter((p) => p.startsWith('column ')).map((p) => p.replace(/^column public\./, '')).sort(), [...named].sort());
  const tables = spec.prerequisites.filter((p) => /^public\.[a-z_]+$/.test(p)).map((p) => p.replace(/^public\./, ''));
  assert.deepEqual(tables.filter((t) => !['push_outbox', 'device_push_tokens'].includes(t)).sort(), [...new Set([...named].map((n) => n.split('.')[0]))].sort());
  assert.deepEqual(spec.tables, [{
    name: RUNS, rls: true, forced: false,
    columns: [['run_date', 'date', true, null], ['ran_at', 'timestamp with time zone', true, 'now()'], ['queued', 'integer', false, null]],
    constraints: [['push_outstanding_runs_pkey', 'PRIMARY KEY (run_date)']],
    indexes: [['push_outstanding_runs_pkey', 'CREATE UNIQUE INDEX push_outstanding_runs_pkey ON public.push_outstanding_runs USING btree (run_date)']],
    acl: [],
  }]);
  // The file's own column check matches the spec's columns.
  assert.match(TEXT, /v_cols IS DISTINCT FROM ARRAY\['queued', 'ran_at', 'run_date'\]::text\[\]/);
  assert.deepEqual(spec.definer_writes, DEFINER_READS);
  for (const kind of ['triggers', 'altered_relations', 'policies', 'table_privileges', 'column_acl', 'acl_functions', 'dropped_functions', 'views', 'indexes', 'added_columns', 'constraints', 'dropped_triggers', 'altered_columns', 'counts', 'extra_preconditions', 'render', 'whole_tables']) {
    assert.equal(spec[kind], undefined, kind);
  }
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, FNS);
  assert.deepEqual(scope.skip_relations, [RUNS]);
  for (const field of ['acl_relations', 'skip_columns', 'skip_constraints', 'skip_not_null_columns', 'skip_policies', 'skip_triggers', 'skip_views', 'skip_indexes']) {
    assert.deepEqual(scope[field], [], field);
  }
  const intended = releaseIntendedState(KEY, TEXT);
  for (const fn of FNS) {
    assert.equal(intended.functions[fn].result, FUNCTIONS[fn][0], fn);
    assert.deepEqual(intended.functions[fn].acl, FUNCTIONS[fn][4], fn);
  }
  const text = releaseStateText(KEY, intended);
  assert.match(text, /^release sql181 v1\n/);
  assert.match(text, /\ntable public\.push_outstanding_runs: kind=r rls=true forced=false\n/);
  assert.match(text, /\ntable public\.push_outstanding_runs acl: $/);
  assert.equal(releaseStateText(KEY, {}), ['release sql181 v1', ...FNS.map((fn) => `function ${fn}: absent`), `table ${RUNS}: absent`].join('\n'));
  // The pre-state: SQL 176's claim, rendered exactly as SQL 176's own state renders it.
  const preText = releaseStateText(KEY, PRE_STATE);
  const line = preText.split('\n').find((l) => l.startsWith(`function ${CLAIM}: `));
  assert.ok(releaseStateText('sql176', SQL176_STATE).split('\n').includes(line));
  for (const fn of NEW_FNS) assert.ok(preText.includes(`function ${fn}: absent`), fn);
  assert.ok(preText.includes(`table ${RUNS}: absent`));
  // Pre-conditions: the prerequisites, SQL 176 and SQL 180 applied, the definer reaching the tables it reads past RLS;
  // present functions owned by the login with no EXECUTE grant the file neither keeps nor revokes.
  const base = {
    prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [],
    definer: Object.fromEntries(DEFINER_READS.map((t) => [t, true])),
  };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({ prerequisites_missing: ['public.aws_push_short_name(text)'] }), ['prerequisites_present']);
  assert.deepEqual(pre({ predecessors_applied: false }), ['predecessors_applied']);
  assert.deepEqual(pre({ definer: { ...base.definer, 'public.claim_settlements': false } }), ['definer_can_write_relations']);
  const fnRow = (over) => ({ functions: { [CLAIM]: { ...PRE_STATE.functions[CLAIM], exists: true, owner_is_login: true, ...over } } });
  assert.deepEqual(pre(fnRow({})), []);
  assert.deepEqual(pre(fnRow({ owner_is_login: false })), ['functions_owned_by_login']);
  assert.deepEqual(pre(fnRow({ acl: [...CLAIM_ACL, 'authenticated EXECUTE'] })), ['function_acl_replaceable']);
  assert.deepEqual(pre(fnRow({ result: 'void' })), ['function_results_match']);
});

test('PostgreSQL 16, default privileges on: SQL 181 through the executor: SQL 180 required, the pre-state as derived, a pending pin, drift, an extra grant and another table shape cannot apply, one apply on the intended fingerprint, then already in place; rows and the time of day do not move it; SQL 176 reads applied through SQL 181; drifted grants or RLS off are not intended', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql181-exec-', 61810, { extra: [SQL176_SCHEMA, SQL180_SCHEMA, SQL181_SCHEMA] });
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
    const bodyOf = async (identity) => (await admin.query('SELECT p.prosrc FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure($1)', [identity])).rows[0]?.prosrc ?? null;
    const created = async () => (await admin.query(`SELECT (SELECT count(*)::int FROM pg_catalog.pg_proc WHERE proname IN
      ('aws_push_claim_customer', 'aws_push_outstanding_scan', 'aws_push_outstanding_daily')) AS fns,
      (SELECT count(*)::int FROM pg_catalog.pg_class WHERE oid = to_regclass('${RUNS}')) AS tables`)).rows[0];
    const old = releaseFunctionDefinitions(SQL176);
    const defs = releaseFunctionDefinitions(TEXT);

    // Without SQL 180: its two helpers are prerequisites and SQL 180 is a predecessor.
    await applySql171(connectAs);
    await applySql176(connectAs);
    assert.equal((await inspect('sql176')).already_applied, true);
    const before180 = await inspect();
    assert.ok(before180.release_sql_inspect.prerequisites_missing.includes('public.aws_push_short_name(text)'));
    assert.deepEqual(before180.release_sql_inspect.predecessors, { sql176: true, sql180: false });
    assert.ok(before180.precondition_failures.includes('predecessors_applied'));
    await applySql180(connectAs);
    assert.equal((await inspect('sql180')).already_applied, true);
    await admin.query(DEFAULT_PRIVILEGES);

    // SQL 176's claim, the new functions and the table absent: the derived pre-state.
    const r = await inspect();
    assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
    assert.deepEqual(r.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(r.release_sql_inspect.predecessors, { sql176: true, sql180: true });
    assert.equal(r.already_applied, false);
    assert.deepEqual(r.release_sql_inspect.functions.map((row) => row.state), FNS.map((fn) => (fn === CLAIM ? 'different' : 'absent')));
    assert.equal(r.live_definition_sha256, PRE, 'the live pre-state equals the one derived from SQL 176\'s bytes');
    assert.equal(await bodyOf(CLAIM), old.aws_push_outbox_claim.prosrc);
    // The committed staging pin is authorized on exactly this pre-state (wave 73, read-live run 47546582009).
    assert.equal(r.pin_executable, true);
    assert.equal(r.apply_preconditions_met, true);
    // A pending pin cannot apply: a pending copy of the committed pin (the committed pin is staging-authorized, wave 73).
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: PRE });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).ok, false);
    assert.deepEqual(await created(), { fns: 0, tables: 0 });
    // Drift between the recorded pre-state and the apply refuses.
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    // An EXECUTE grant on the claim the file neither keeps nor revokes refuses (it would survive CREATE OR REPLACE).
    await admin.query(`GRANT EXECUTE ON FUNCTION ${CLAIM} TO authenticated`);
    try {
      assert.ok((await inspect()).precondition_failures.includes('function_acl_replaceable'));
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${CLAIM} FROM authenticated`);
    }
    // A push_outstanding_runs of another shape refuses before the file runs.
    await asOwner(`CREATE TABLE ${RUNS} (run_date date PRIMARY KEY)`);
    try {
      const shaped = await inspect();
      assert.ok(shaped.precondition_failures.includes('created_tables_absent_or_intended'), JSON.stringify(shaped.precondition_failures));
      assert.notEqual((await apply(shaped.live_definition_sha256)).ok, true);
      assert.deepEqual(await created(), { fns: 0, tables: 1 });
    } finally {
      await asOwner(`DROP TABLE ${RUNS}`);
    }
    assert.equal((await inspect()).live_definition_sha256, PRE);

    const applied = await apply(PRE);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, PRE);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.deepEqual(after.precondition_failures, []);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(after.release_sql_inspect.functions.map((row) => row.state), FNS.map(() => 'intended'));
    assert.deepEqual(after.release_sql_inspect.function_acl.map((row) => row.acl), FNS.map((fn) => FUNCTIONS[fn][4]));
    for (const fn of FNS) {
      assert.equal(await bodyOf(fn), defs[/^public\.([a-z0-9_]+)\(/.exec(fn)[1]].prosrc, fn);
      assert.equal((await admin.query('SELECT pg_get_function_result($1::regprocedure) AS r', [fn])).rows[0].r, FUNCTIONS[fn][0], fn);
      assert.equal((await admin.query('SELECT has_function_privilege(\'checksops\', $1, \'EXECUTE\') AS a', [fn])).rows[0].a, fn === CLAIM, `${fn} checksops`);
      assert.equal((await admin.query('SELECT has_function_privilege(\'authenticated\', $1, \'EXECUTE\') AS a', [fn])).rows[0].a, false, `${fn} authenticated`);
    }
    // The table: RLS on, no policy, no grant to anyone but the owner despite the default privileges.
    const table = (await admin.query(`SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced, pg_get_userbyid(c.relowner) AS owner,
      (SELECT count(*)::int FROM pg_policy WHERE polrelid = c.oid) AS policies,
      (SELECT count(*)::int FROM aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a WHERE a.grantee <> c.relowner) AS grants
      FROM pg_class c WHERE c.oid = $1::regclass`, [RUNS])).rows[0];
    assert.deepEqual(table, { rls: true, forced: false, owner: 'checksops_admin', policies: 0, grants: 0 });
    // A second apply: refused, the database already past the pinned pre-state.
    assert.notEqual((await apply(PRE)).ok, true);

    // Rows and the time of day do not move the fingerprint: the claim as checksops (whatever the New York hour, it may
    // run the daily scan and record the day), a run row for another day, and the scan itself.
    const sender = await connectAs('checksops');
    try {
      await sender.query('SELECT * FROM public.aws_push_outbox_claim(10)');
    } finally {
      await sender.end();
    }
    await asOwner(`INSERT INTO ${RUNS} (run_date, queued) VALUES (DATE '2020-01-01', 3) ON CONFLICT (run_date) DO NOTHING;
      SELECT public.aws_push_outstanding_scan(now() + interval '400 days');`);
    assert.ok((await admin.query(`SELECT count(*)::int AS n FROM ${RUNS}`)).rows[0].n >= 1);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);

    // SQL 176's own fingerprint has moved on (its claim is SQL 181's); it reads applied through SQL 181, and only while
    // its other objects match. SQL 180 still reads applied (its predecessor SQL 176 through SQL 181).
    assert.equal((await inspect('sql176')).already_applied, false);
    const sql180After = await inspect('sql180');
    assert.equal(sql180After.already_applied, true);
    assert.deepEqual(sql180After.release_sql_inspect.predecessors, { sql176: true });
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, { sql176: true, sql180: true });
    await admin.query('GRANT EXECUTE ON FUNCTION public.aws_push_money_text(bigint) TO checksops');
    try {
      const drifted = await inspect();
      assert.equal(drifted.already_applied, true);
      // SQL 180 reads applied by its own fingerprint (its objects are untouched); SQL 176 no longer does.
      assert.deepEqual(drifted.release_sql_inspect.predecessors, { sql176: false, sql180: true });
    } finally {
      await admin.query('REVOKE EXECUTE ON FUNCTION public.aws_push_money_text(bigint) FROM checksops');
    }
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, { sql176: true, sql180: true });
    // A drifted grant on one of SQL 181's functions or on the table is not intended, nor RLS off.
    await admin.query(`GRANT EXECUTE ON FUNCTION ${NEW_FNS[0]} TO checksops`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${NEW_FNS[0]} FROM checksops`);
    }
    await admin.query(`GRANT SELECT ON TABLE ${RUNS} TO checksops`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`REVOKE SELECT ON TABLE ${RUNS} FROM checksops`);
    }
    await admin.query(`ALTER TABLE ${RUNS} DISABLE ROW LEVEL SECURITY`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`ALTER TABLE ${RUNS} ENABLE ROW LEVEL SECURITY`);
    }
    // Re-running the reviewed bytes is a no-op on the fingerprint (idempotent).
    await asOwner(TEXT);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  } finally {
    await fx.close();
  }
});
