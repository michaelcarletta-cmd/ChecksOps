/**
 * SQL 175 (aws/workflows/sql/175_tenant_company_type.sql) in the staging guarded executor, on the release engine shared
 * with SQL 90-174 (scripts/deployment-guard/lib/release-sql-state.mjs). A company type on every tenant, contractor or
 * public adjuster, set only by the platform owner; every existing and new tenant starts as contractor.
 * Owner 2026-12-01: "For deductible build option A company settings. Platform tenant sets it. There should be a drop down
 * to select the type of company. If a company does both we will leave it as contractor so they see the deductible."
 * (contractor for every existing company is the operator's stated default, not objected to by the owner).
 * release-sql90-97-executor.test.mjs runs what every release key shares (SQL 175 included); this file covers what is new:
 *
 *   - the pin: staging-authorized (wave 67) from staging read-live run 46794205691 (applied in staging by run 46881135966), code-derived,
 *     selectable, packed, in step with the production pin (applied 2026-12-02 from production's own pre-state, retired); predecessor SQL 102,
 *     supersedes SQL 102 (two of its functions, the profile list and the setter, replaced in place), with
 *     superseded_intended_sha256.sql102 derived from the three files (SQL 102's state, SQL 154's guard, SQL 175's two
 *     functions);
 *   - the file and spec: the two functions are SQL 102's statements with only the reviewed lines added (the list gains
 *     company_type, the setter one branch), same attributes and ACL; one column and one CHECK; the guard and the audit
 *     trigger function are not in the file; the expected pre-state derived from SQL 102's bytes;
 *   - on PostgreSQL 16 (SQL 90-102 applied as the owner, then default privileges, then SQL 120, SQL 152 and SQL 154):
 *     the pre-state read back as derived; a pending pin and drift cannot apply; the file refuses with the guard trigger
 *     disabled; one apply through the executor reaches the intended fingerprint with the guard and the audit function
 *     untouched, then is refused as already in place; SQL 102 still reads applied, now through SQL 175, and only while
 *     its other objects match.
 * The behavior (the default, the setter, the guard, the audit) is aws/tests/sql175-tenant-company-type-pg.test.mjs.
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
  AUTHORIZED_SQL175_TENANT_COMPANY_TYPE,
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
import { pgSkipReason, releaseFixture, sql98To100Schema } from './helpers/release-sql-pg.mjs';
import { PAYMENT_SCHEMA } from './helpers/sql109-payment-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-01T12:00:00.000Z';
const KEY = 'sql175';
const COLS = 'public.aws_tenant_profile_columns()';
const SETTER = 'public.aws_platform_owner_set_tenant_profile(uuid, jsonb)';
const GUARD = 'public.aws_tenants_member_column_guard()';
const AUDIT = 'public.aws_tenant_profile_audit_row()';
const ACL = ['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE'];
const FNS = [COLS, SETTER];
const COLUMN = 'public.tenants.company_type';
const CHECK = 'tenants_company_type_valid';
const CHECK_DEF = "CHECK ((company_type = ANY (ARRAY['contractor'::text, 'public_adjuster'::text])))";
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
const SQL102 = fs.readFileSync(path.join(ROOT, PINS.sql102.filename), 'utf8');
const SQL120 = fs.readFileSync(path.join(ROOT, PINS.sql120.filename), 'utf8');
const SQL152 = fs.readFileSync(path.join(ROOT, PINS.sql152.filename), 'utf8');
const SQL154 = fs.readFileSync(path.join(ROOT, PINS.sql154.filename), 'utf8');
/** The pre-state both databases are expected to have: SQL 102's two functions, the column and the CHECK absent. */
const SQL102_STATE = releaseIntendedState('sql102', SQL102);
const PRE_STATE = Object.freeze({ functions: { [COLS]: SQL102_STATE.functions[COLS], [SETTER]: SQL102_STATE.functions[SETTER] } });
const PRE = releaseStateHash(KEY, PRE_STATE);
/**
 * SQL 102 after SQL 154 and SQL 175: every object of its own as its file renders it, with the functions the later
 * files replace as those files render them (the guard: SQL 154; the list and the setter: SQL 175).
 */
function sql102After(...laters) {
  const state = releaseIntendedState('sql102', SQL102);
  for (const [key, text] of laters) {
    for (const [identity, fn] of Object.entries(releaseIntendedState(key, text).functions)) {
      if (Object.hasOwn(state.functions, identity)) state.functions[identity] = fn;
    }
  }
  return releaseStateHash('sql102', state);
}
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const TEXTS = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, fs.readFileSync(FILES[key], 'utf8')])));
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
    expiry: '2026-12-01T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = (key = KEY) => releaseEvent({ key, action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql175-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

// The shapes SQL 120 and SQL 152 read and write that the release fixture lacks (production's), as in
// release-sql154-executor.test.mjs.
const SQL152_SCHEMA = `
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS next_day_rate_cents integer, ADD COLUMN IF NOT EXISTS same_day_rate_cents integer;
ALTER TABLE public.check_billing_events ADD COLUMN payment_transfer_id uuid, ADD COLUMN billed_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN invoice_id uuid, ADD COLUMN claim_id uuid, ADD COLUMN source_kind text, ADD COLUMN source_id uuid,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT check_billing_events_check_event_unique UNIQUE (check_intake_item_id, event_type);
ALTER TABLE public.check_billing_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_transfers ADD COLUMN speed text NOT NULL DEFAULT 'standard', ADD COLUMN requested_speed text;
CREATE TABLE public.checkalt_deposits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_intake_item_id uuid, tenant_id uuid,
  status text NOT NULL DEFAULT 'pending', submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE public.checkalt_deposits ENABLE ROW LEVEL SECURITY;
CREATE TABLE public.moov_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, status text NOT NULL DEFAULT 'draft',
  sent_at timestamptz, claim_id uuid, created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE public.moov_invoices ENABLE ROW LEVEL SECURITY;`;
// Staging and production give every new table grants through default privileges (SQL 117's failure).
const DEFAULT_PRIVILEGES = 'ALTER DEFAULT PRIVILEGES FOR ROLE checksops_admin IN SCHEMA public GRANT ALL ON TABLES TO checksops, authenticated;';

test('pin: SQL 175 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; predecessor SQL 102, supersedes SQL 102; the derived pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL175_TENANT_COMPANY_TYPE, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/175_tenant_company_type.sql');
  assert.equal(pin.migration_id, '175_tenant_company_type');
  assert.equal(spec.choice, 'sql175-tenant-company-type');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-02) from staging read-live run 46794205691: already_applied false,
  // precondition_failures [], predecessors { sql102: true }. It read the derived pre-state (SQL 102's two functions,
  // the column and the CHECK absent).
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-02: staging apply (wave 67) from staging read-live run 46794205691');
  assert.equal(pin.expected_live_definition_sha256, PRE);
  assert.equal(pin.expected_live_definition_sha256, 'd62217e16aa227c910dbedff7870ba3e5c91bd3437e8dd36fe4153f657d26d5d');
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/production-sql-175-apply.md'), 'utf8'), /\*\*Status:\*\* applied in staging \(wave 67, 2026-12-02, apply run 46881135966\); staging acceptance: the staging apply under the owner's run approval \("run the SQL 175 staging apply"\); applied to production \(2026-12-02\); the production pin is retired \(`execute: false`\)\./);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/production-sql-175-apply.md'), 'utf8'), /read-live \(2026-12-02\)\.\*\* Run 46794205691/);
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(PRE, pin.intended_replacement_sha256);
  assert.notEqual(PRE, releaseStateHash(KEY, {}), 'the pre-state is SQL 102\'s functions, not absent ones');
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // SQL 102 after SQL 175: every object of its own, with its guard as SQL 154 renders it (live since SQL 154) and the
  // list and the setter as SQL 175 renders them. SQL 154's own value for SQL 102 (SQL 102's list and setter) and the
  // one-file value (SQL 102's guard) are other states: neither is what a database holds after SQL 175.
  assert.deepEqual(Object.keys(pin.superseded_intended_sha256), ['sql102']);
  assert.equal(sql102After(['sql154', SQL154], [KEY, TEXT]), pin.superseded_intended_sha256.sql102);
  assert.equal(sql102After(['sql154', SQL154]), PINS.sql154.superseded_intended_sha256.sql102);
  assert.equal(sql102After(['sql154', SQL154]), releaseSupersededIntendedHash('sql102', SQL102, 'sql154', SQL154));
  assert.equal(sql102After([KEY, TEXT]), releaseSupersededIntendedHash('sql102', SQL102, KEY, TEXT));
  assert.notEqual(pin.superseded_intended_sha256.sql102, PINS.sql154.superseded_intended_sha256.sql102);
  assert.notEqual(pin.superseded_intended_sha256.sql102, releaseSupersededIntendedHash('sql102', SQL102, KEY, TEXT));
  assert.notEqual(pin.superseded_intended_sha256.sql102, releaseIntendedHash('sql102', SQL102));
  // The runbook names the pre-state and intended state (derived here), the fingerprints, the source and the bodies.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-175-apply.md'), 'utf8');
  const defs = releaseFunctionDefinitions(TEXT);
  const old = releaseFunctionDefinitions(SQL102);
  for (const value of [PRE, pin.intended_replacement_sha256, pin.source_sha256, pin.superseded_intended_sha256.sql102,
    PINS.sql154.superseded_intended_sha256.sql102,
    sha(defs.aws_tenant_profile_columns.prosrc), sha(old.aws_tenant_profile_columns.prosrc),
    sha(defs.aws_platform_owner_set_tenant_profile.prosrc), sha(old.aws_platform_owner_set_tenant_profile.prosrc)]) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, PRE_STATE)}\n\`\`\``));
  assert.match(runbook, /\*\*Status:\*\* applied in staging \(wave 67, 2026-12-02, apply run 46881135966\);/);
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql175-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], FNS);
  assert.deepEqual(spec.functions.map((fn) => fn.identity), FNS);
  assert.deepEqual(spec.predecessors, ['sql102']);
  assert.deepEqual(spec.supersedes, ['sql102']);
  for (const absent of ['runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  // SQL 154 and SQL 175 supersede SQL 102 (different functions of it); no refuse_after is added to SQL 102 (re-running
  // it puts back its list and setter: fail closed); nothing supersedes, refuses after or depends on SQL 175.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes('sql102')), ['sql154', KEY]);
  assert.equal(RELEASE_SQL_SPECS.sql102.refuse_after, undefined);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  // No release migration but SQL 102 defines the two functions; none names the column or the CHECK.
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const touched = [...(other.functions || []).map((fn) => fn.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((fn) => fn.identity)];
    for (const fn of FNS) assert.ok(!touched.includes(fn) || key === 'sql102', `${key} ${fn}`);
    assert.ok(!(other.added_columns || []).some((c) => `${c.table}.${c.column}` === COLUMN), key);
    assert.ok(!(other.constraints || []).some((c) => c.name === CHECK), key);
  }
  // The latest definition of each function is SQL 102's: no later file under aws/ defines either.
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', 'aws/**/*.sql', 'supabase/migrations/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const name of ['aws_tenant_profile_columns', 'aws_platform_owner_set_tenant_profile']) {
    const definers = sqlFiles.filter((file) => new RegExp(`CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+public\\.${name}\\s*\\(`, 'i').test(fs.readFileSync(path.join(ROOT, file), 'utf8')));
    assert.deepEqual(definers.filter((file) => file !== PINS[KEY].filename), [PINS.sql102.filename], name);
  }
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [...pin.function_identities]);
  assert.deepEqual(prod.predecessors, ['sql102']);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-02) on the staging apply from the same pre-state. Its
  // pre-state is production's own (read-only inspect SSM 1766ba87): SQL 102's two functions, the column and the CHECK absent, equal
  // to the staging pin's. Then applied 2026-12-02 ("ADD_TENANT_COMPANY_TYPE") and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-02; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.authorization_phrase, 'ADD_TENANT_COMPANY_TYPE');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, PRE);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/46881135966');
  assert.ok(prod.production_inspect.note.includes(PRE));
  assert.ok(prod.order_note.includes(PRE));
  assert.ok(prod.order_note.includes(pin.superseded_intended_sha256.sql102));
  assert.ok(prod.intended_post_state.note.includes(pin.intended_replacement_sha256));
  // SQL 102's and SQL 154's pins are as applied and retired; this change does not touch them.
  for (const key of ['sql102', 'sql154']) {
    assert.equal(PINS[key].execute, true, `the staging ${key} pin as committed`);
    const applied = JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[key].production_pin_rel), 'utf8'));
    assert.equal(applied.execute, false, key);
    assert.equal(applied.applied.result, 'applied', key);
  }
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

test('reviewed file and spec: SQL 102\'s two statements with only the reviewed lines added, same attributes and ACL; one column and one CHECK; the guard and the audit function are not in the file', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  const old = releaseFunctionDefinitions(SQL102);
  assert.deepEqual(Object.keys(defs).sort(), ['aws_platform_owner_set_tenant_profile', 'aws_tenant_profile_columns']);
  // Same attributes as SQL 102 (language, volatility, SECURITY DEFINER, result, proconfig, ACL); only the bodies differ.
  const intended = releaseIntendedState(KEY, TEXT);
  for (const fn of FNS) {
    const { prosrc_sha256: newBody, ...newAttrs } = intended.functions[fn];
    const { prosrc_sha256: oldBody, ...oldAttrs } = SQL102_STATE.functions[fn];
    assert.deepEqual(newAttrs, oldAttrs, fn);
    assert.notEqual(newBody, oldBody, fn);
    assert.deepEqual(intended.functions[fn].acl, ACL, fn);
  }
  assert.equal(defs.aws_platform_owner_set_tenant_profile.security_definer, true);
  assert.deepEqual([...defs.aws_platform_owner_set_tenant_profile.config].sort(), ['row_security=off', 'search_path=public, pg_temp']);
  assert.equal(defs.aws_platform_owner_set_tenant_profile.result, 'jsonb');
  assert.equal(defs.aws_tenant_profile_columns.security_definer, false);
  assert.equal(defs.aws_tenant_profile_columns.volatility, 'i');
  assert.equal(defs.aws_tenant_profile_columns.result, 'text[]');
  // The list: SQL 102's body with 'company_type' appended, nothing else.
  assert.equal(defs.aws_tenant_profile_columns.prosrc,
    old.aws_tenant_profile_columns.prosrc.replace("'kyc_notes', 'internal_notes'\n", "'kyc_notes', 'internal_notes',\n    'company_type'\n"));
  const listed = (body) => [...body.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  assert.deepEqual(listed(defs.aws_tenant_profile_columns.prosrc), [...listed(old.aws_tenant_profile_columns.prosrc), 'company_type']);
  assert.deepEqual(listed(old.aws_tenant_profile_columns.prosrc), ['name', 'custom_domain', 'subscription_status', 'max_checks_per_month',
    'is_test_account', 'kyc_status', 'kyc_notes', 'internal_notes']);
  // The setter: SQL 102's body byte for byte plus the one branch, placed between kyc_status and max_checks_per_month.
  const BRANCH = [
    "    ELSIF v_key = 'company_type' THEN",
    "      IF jsonb_typeof(v_value) <> 'string'",
    "         OR NOT ((v_value #>> '{}') = ANY (ARRAY['contractor', 'public_adjuster'])) THEN",
    "        RAISE EXCEPTION 'invalid_value' USING ERRCODE = '22023', DETAIL = v_key;",
    '      END IF;',
    '',
  ].join('\n');
  const body = defs.aws_platform_owner_set_tenant_profile.prosrc;
  assert.equal(body.split(BRANCH).length, 2);
  assert.equal(body.replace(BRANCH, ''), old.aws_platform_owner_set_tenant_profile.prosrc);
  assert.match(body, /ARRAY\['pending', 'approved', 'rejected'\]\)\) THEN\n\s+RAISE EXCEPTION 'invalid_value' USING ERRCODE = '22023', DETAIL = v_key;\n\s+END IF;\n\s+ELSIF v_key = 'company_type' THEN[\s\S]*?END IF;\n\s+ELSIF v_key = 'max_checks_per_month' THEN/);
  // The statements themselves (header, attributes, dollar quotes) are SQL 102's but for those lines.
  const statement = (text, name, close) => {
    const from = text.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
    return text.slice(from, text.indexOf(close, from) + close.length);
  };
  assert.equal(statement(TEXT, 'aws_platform_owner_set_tenant_profile', '$body$;\n').replace(BRANCH, ''), statement(SQL102, 'aws_platform_owner_set_tenant_profile', '$body$;\n'));
  // The saved profile is built from the list, the audit trigger and the guard read it: company_type follows in all three.
  assert.match(body, /\|\| public\.aws_tenant_profile_columns\(\)\) LOOP/);
  assert.match(releaseFunctionDefinitions(SQL102).aws_tenant_profile_audit_row.prosrc, /unnest\(public\.aws_tenant_profile_columns\(\) \|\| ARRAY\['moov_environment'\]\)/);
  const guard = releaseFunctionDefinitions(SQL154).aws_tenants_member_column_guard.prosrc;
  assert.match(guard, /IF COALESCE\(public\.is_platform_owner\(\), false\) THEN\s+v_allowed := v_allowed \|\| public\.aws_tenant_pricing_columns\(\) \|\| ARRAY\['deposits_enabled'\]\s+\|\| public\.aws_tenant_profile_columns\(\) \|\| ARRAY\['moov_environment'\]/);
  // Members: the guard's member list does not name the column, and the file does not touch the guard or the audit function.
  assert.doesNotMatch(guard.slice(guard.indexOf('v_member_columns CONSTANT'), guard.indexOf('v_allowed text[]')), /company_type/);
  assert.equal(defs.aws_tenants_member_column_guard, undefined);
  assert.equal(defs.aws_tenant_profile_audit_row, undefined);
  // The file: two guarded DO blocks, one ALTER TABLE outside them, the two functions, their REVOKE and GRANT as SQL 102.
  const code = TEXT.replace(/--[^\n]*/g, '');
  const outside = code.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$');
  const bare = outside.replace(/'(?:[^']|'')*'/g, "''");
  assert.equal([...outside.matchAll(/\bDO\s+\$/g)].length, 2);
  assert.deepEqual([...outside.matchAll(/\bALTER\s+TABLE\s+(\S+)\s+([^;]+);/gi)].map((m) => `${m[1]} ${m[2].replace(/\s+/g, ' ').trim()}`),
    ["public.tenants ADD COLUMN IF NOT EXISTS company_type text NOT NULL DEFAULT 'contractor'"]);
  assert.match(code, /ALTER TABLE public\.tenants ADD CONSTRAINT tenants_company_type_valid CHECK \(\s+company_type IN \('contractor', 'public_adjuster'\)\);/);
  assert.deepEqual([...bare.matchAll(/\b(GRANT|REVOKE)\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')), [
    `REVOKE ALL ON FUNCTION ${COLS} FROM PUBLIC;`,
    `GRANT EXECUTE ON FUNCTION ${COLS} TO checksops, authenticated;`,
    `REVOKE ALL ON FUNCTION ${SETTER} FROM PUBLIC;`,
    `GRANT EXECUTE ON FUNCTION ${SETTER} TO checksops, authenticated;`,
  ]);
  for (const grant of [`REVOKE ALL ON FUNCTION ${COLS} FROM PUBLIC;\nGRANT EXECUTE ON FUNCTION ${COLS} TO checksops, authenticated;`,
    `REVOKE ALL ON FUNCTION ${SETTER} FROM PUBLIC;\nGRANT EXECUTE ON FUNCTION ${SETTER} TO checksops, authenticated;`]) {
    assert.ok(SQL102.includes(grant), grant);
    assert.ok(TEXT.includes(grant), grant);
  }
  for (const forbidden of [/\bTRIGGER\s+\w+\s+(BEFORE|AFTER)\b/i, /\bDROP\b/i, /\bPOLICY\b/i, /\bBEGIN\s*;/i, /\bCOMMIT\b/i, /\bTRUNCATE\b/i, /\bDELETE\s+FROM\b/i, /\bINSERT\s+INTO\b/i]) {
    assert.doesNotMatch(bare, forbidden, String(forbidden));
  }
  assert.doesNotMatch(outside, /\bUPDATE\s+public\./i);
  for (const code55000 of ['sql175_prerequisite_missing', 'sql175_unexpected_column']) assert.match(TEXT, new RegExp(`RAISE EXCEPTION '${code55000}`), code55000);
  assert.match(TEXT, /NOT APPLIED\. Apply only through the guarded SQL path/);
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.functions, FNS.map((identity) => ({ identity, acl: ACL })));
  assert.deepEqual(spec.functions.map((fn) => fn.acl), FNS.map((fn) => RELEASE_SQL_SPECS.sql102.functions.find((f) => f.identity === fn).acl));
  assert.deepEqual(spec.added_columns, [{ table: 'public.tenants', column: 'company_type', type: 'text', notnull: true, default: "'contractor'::text", acl: [] }]);
  assert.deepEqual(spec.constraints, [{ table: 'public.tenants', name: CHECK, def: CHECK_DEF }]);
  assert.deepEqual(spec.definer_writes, ['public.tenants', 'public.tenant_pricing_audit']);
  assert.deepEqual(spec.altered_relations, ['public.tenants']);
  for (const name of spec.prerequisites) {
    assert.ok(TEXT.includes(name.replace(/^role /, "r.rolname = '").replace(/^column public\.tenants\.id$/, 'public.tenants')), name);
  }
  for (const name of [COLS, SETTER, GUARD, AUDIT, 'public.tenant_pricing_audit', 'public.is_platform_owner()', 'auth.uid()']) assert.ok(spec.prerequisites.includes(name), name);
  for (const kind of ['tables', 'policies', 'table_privileges', 'column_acl', 'acl_functions', 'dropped_functions', 'views', 'indexes', 'triggers', 'dropped_triggers', 'altered_columns', 'counts', 'extra_preconditions', 'render']) {
    assert.equal(spec[kind], undefined, kind);
  }
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, FNS);
  assert.deepEqual(scope.skip_columns, [COLUMN]);
  assert.deepEqual(scope.skip_not_null_columns, [COLUMN]);
  assert.deepEqual(scope.skip_constraints, [`public.tenants.${CHECK}`]);
  for (const field of ['skip_relations', 'acl_relations', 'skip_policies', 'skip_triggers', 'skip_views', 'skip_indexes']) assert.deepEqual(scope[field], [], field);
  const text = releaseStateText(KEY, intended);
  assert.equal(text, [
    'release sql175 v1',
    `function ${COLS}: lang=sql vol=i parallel=u secdef=false result=text[] config=search_path=public prosrc=${sha(defs.aws_tenant_profile_columns.prosrc)} acl=authenticated EXECUTE;checksops EXECUTE;owner EXECUTE`,
    `function ${SETTER}: lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public, pg_temp prosrc=${sha(defs.aws_platform_owner_set_tenant_profile.prosrc)} acl=authenticated EXECUTE;checksops EXECUTE;owner EXECUTE`,
    `column ${COLUMN}: text notnull=true default=${sha("'contractor'::text")} acl=`,
    `constraint public.tenants ${CHECK}: ${sha(CHECK_DEF)} validated=true`,
  ].join('\n'));
  assert.equal(sha(text), PINS[KEY].intended_replacement_sha256);
  assert.equal(releaseStateText(KEY, PRE_STATE), [
    'release sql175 v1',
    `function ${COLS}: lang=sql vol=i parallel=u secdef=false result=text[] config=search_path=public prosrc=${sha(old.aws_tenant_profile_columns.prosrc)} acl=authenticated EXECUTE;checksops EXECUTE;owner EXECUTE`,
    `function ${SETTER}: lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public, pg_temp prosrc=${sha(old.aws_platform_owner_set_tenant_profile.prosrc)} acl=authenticated EXECUTE;checksops EXECUTE;owner EXECUTE`,
    `column ${COLUMN}: absent`,
    `constraint public.tenants ${CHECK}: absent`,
  ].join('\n'));
  // Pre-conditions: the prerequisites, SQL 102 in place, tenants owned by the login and reachable by the definer, the
  // two functions owned by the login with SQL 102's result and no EXECUTE grant the file neither keeps nor revokes, a
  // present column only as intended.
  const live = (over = {}) => ({ ...SQL102_STATE.functions[SETTER], owner_is_login: true, ...over });
  const base = {
    prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [],
    definer: { 'public.tenants': true, 'public.tenant_pricing_audit': true },
    altered: { 'public.tenants': { exists: true, owner_is_login: true } },
    functions: { [COLS]: { ...SQL102_STATE.functions[COLS], owner_is_login: true }, [SETTER]: live() },
  };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({ prerequisites_missing: [GUARD] }), ['prerequisites_present']);
  assert.deepEqual(pre({ predecessors_applied: false }), ['predecessors_applied']);
  assert.deepEqual(pre({ definer: { ...base.definer, 'public.tenants': false } }), ['definer_can_write_relations']);
  assert.deepEqual(pre({ altered: { 'public.tenants': { exists: true, owner_is_login: false } } }), ['altered_relations_owned_by_login']);
  assert.deepEqual(pre({ functions: { ...base.functions, [SETTER]: live({ owner_is_login: false }) } }), ['functions_owned_by_login']);
  assert.deepEqual(pre({ functions: { ...base.functions, [SETTER]: live({ result: 'json' }) } }), ['function_results_match']);
  assert.deepEqual(pre({ functions: { ...base.functions, [SETTER]: live({ acl: [...ACL, 'anon EXECUTE'] }) } }), ['function_acl_replaceable']);
  assert.deepEqual(pre({ functions: { ...base.functions, [SETTER]: live({ acl: [...ACL, 'PUBLIC EXECUTE'] }) } }), []);
  assert.deepEqual(pre({ columns: { [COLUMN]: intended.columns[COLUMN] } }), []);
  assert.deepEqual(pre({ columns: { [COLUMN]: { ...intended.columns[COLUMN], notnull: false } } }), ['added_columns_absent_or_intended']);
  assert.deepEqual(pre({ columns: { [COLUMN]: { ...intended.columns[COLUMN], default: null } } }), ['added_columns_absent_or_intended']);
});

test('PostgreSQL 16, default privileges on: SQL 175 through the executor: the pre-state as derived, a pending pin, drift and a disabled guard trigger cannot apply, one apply on the intended fingerprint, then already in place; SQL 102 still applied, through SQL 175', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql175-exec-', 61750, { extra: [...sql98To100Schema(), PAYMENT_SCHEMA, SQL152_SCHEMA] });
  const { admin, connectAs } = fx;
  try {
    const asOwner = async (texts) => {
      const owner = await connectAs('checksops_admin');
      try { for (const text of texts) await owner.query(text); } finally { await owner.end(); }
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
    const bodyOf = async (identity) => (await admin.query('SELECT p.prosrc FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure($1)', [identity])).rows[0]?.prosrc ?? null;
    const hasColumn = async () => (await admin.query(`SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'tenants' AND column_name = 'company_type'`)).rows[0].n === 1;
    const old = releaseFunctionDefinitions(SQL102);
    const defs = releaseFunctionDefinitions(TEXT);

    // SQL 90-102 as the owner (SQL 29 and SQL 30 first), then SQL 120, SQL 152 and SQL 154, as both databases have them.
    await fx.applyPredecessors();
    await asOwner(['sql90', 'sql91', 'sql92', 'sql93', 'sql94', 'sql96', 'sql97', 'sql95', 'sql98', 'sql99', 'sql100', 'sql101', 'sql102'].map((key) => TEXTS[key]));
    assert.equal((await inspect('sql102')).already_applied, true);
    await admin.query(DEFAULT_PRIVILEGES);
    await asOwner([SQL120, SQL152, SQL154]);
    assert.equal((await inspect('sql154')).already_applied, true);
    // SQL 102's own fingerprint has moved on (SQL 154's guard); it reads applied through SQL 154.
    assert.equal((await inspect('sql102')).already_applied, false);
    assert.deepEqual((await inspect('sql154')).release_sql_inspect.predecessors, { sql102: true });

    // SQL 102's two functions, the column and the CHECK absent: the derived pre-state.
    const r = await inspect();
    assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
    assert.deepEqual(r.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(r.release_sql_inspect.predecessors, { sql102: true });
    assert.equal(r.already_applied, false);
    assert.deepEqual(r.release_sql_inspect.functions.map((row) => row.state), ['different', 'different']);
    assert.equal(r.live_definition_sha256, PRE, 'the live pre-state equals the one derived from SQL 102\'s bytes');
    assert.equal(await bodyOf(COLS), old.aws_tenant_profile_columns.prosrc);
    assert.equal(await bodyOf(SETTER), old.aws_platform_owner_set_tenant_profile.prosrc);
    // The committed staging pin is authorized on exactly this pre-state (wave 67, read-live run 46794205691).
    assert.equal(r.pin_executable, true);
    assert.equal(r.apply_preconditions_met, true);
    // A pending pin cannot apply: a pending copy of the committed pin (the committed pin is staging-authorized, wave 67).
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: PRE });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).ok, false);
    assert.equal(await hasColumn(), false);
    // Drift between the recorded pre-state and the apply refuses (a grant on the list revoked).
    await admin.query(`REVOKE EXECUTE ON FUNCTION ${COLS} FROM checksops`);
    assert.equal((await apply(PRE)).code, CODES.DEPLOYMENT_COLLISION);
    await admin.query(`GRANT EXECUTE ON FUNCTION ${COLS} TO checksops`);
    assert.equal((await inspect()).live_definition_sha256, PRE);
    // An EXECUTE grant the file neither keeps nor revokes refuses (it would survive CREATE OR REPLACE).
    await admin.query('CREATE ROLE other_grantee_sql175 NOLOGIN');
    await admin.query(`GRANT EXECUTE ON FUNCTION ${SETTER} TO other_grantee_sql175`);
    try {
      assert.ok((await inspect()).precondition_failures.includes('function_acl_replaceable'));
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${SETTER} FROM other_grantee_sql175`);
    }
    // The guard trigger disabled: nothing would keep the column the platform owner's, so the file itself refuses and
    // the transaction rolls back (the engine has no trigger prerequisite).
    await admin.query('ALTER TABLE public.tenants DISABLE TRIGGER aws_tenants_member_column_guard');
    try {
      const refused = await apply((await inspect()).live_definition_sha256);
      assert.notEqual(refused.ok, true, JSON.stringify(refused));
      assert.match(JSON.stringify(refused), /sql175_prerequisite_missing: trigger aws_tenants_member_column_guard on public\.tenants \(SQL 93\)/);
      assert.equal(await hasColumn(), false);
      assert.equal(await bodyOf(SETTER), old.aws_platform_owner_set_tenant_profile.prosrc);
    } finally {
      await admin.query('ALTER TABLE public.tenants ENABLE TRIGGER aws_tenants_member_column_guard');
    }
    assert.equal((await inspect()).live_definition_sha256, PRE);

    const guardBefore = await bodyOf(GUARD);
    const auditBefore = await bodyOf(AUDIT);
    const applied = await apply(PRE);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, PRE);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.deepEqual(after.precondition_failures, []);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(after.release_sql_inspect.functions.map((row) => row.state), ['intended', 'intended']);
    assert.equal(await bodyOf(COLS), defs.aws_tenant_profile_columns.prosrc);
    assert.equal(await bodyOf(SETTER), defs.aws_platform_owner_set_tenant_profile.prosrc);
    // The guard and the audit trigger function keep their bodies (SQL 154's and SQL 102's).
    assert.equal(await bodyOf(GUARD), guardBefore);
    assert.equal(guardBefore, releaseFunctionDefinitions(SQL154).aws_tenants_member_column_guard.prosrc);
    assert.equal(await bodyOf(AUDIT), auditBefore);
    assert.equal(auditBefore, old.aws_tenant_profile_audit_row.prosrc);
    // The column and the CHECK as PostgreSQL renders them; every tenant a contractor; the list gained the column.
    const column = (await admin.query(`SELECT format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS notnull, pg_get_expr(d.adbin, d.adrelid) AS def
      FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = 'public.tenants'::regclass AND a.attname = 'company_type'`)).rows[0];
    assert.deepEqual(column, { type: 'text', notnull: true, def: "'contractor'::text" });
    assert.equal((await admin.query(`SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
      WHERE c.conrelid = 'public.tenants'::regclass AND c.conname = $1`, [CHECK])).rows[0].def.replace(/\s+/g, ' '), CHECK_DEF);
    assert.deepEqual((await admin.query('SELECT DISTINCT company_type FROM public.tenants')).rows, [{ company_type: 'contractor' }]);
    assert.deepEqual((await admin.query(`SELECT ${COLS} AS cols`)).rows[0].cols, ['name', 'custom_domain', 'subscription_status', 'max_checks_per_month',
      'is_test_account', 'kyc_status', 'kyc_notes', 'internal_notes', 'company_type']);
    // SQL 102's ACL on both functions: checksops and authenticated, not PUBLIC.
    for (const fn of FNS) {
      const privs = (await admin.query(`SELECT has_function_privilege('checksops', $1, 'EXECUTE') AS api, has_function_privilege('authenticated', $1, 'EXECUTE') AS authenticated,
        EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a WHERE p.oid = to_regprocedure($1) AND a.grantee = 0) AS public`, [fn])).rows[0];
      assert.deepEqual(privs, { api: true, authenticated: true, public: false }, fn);
    }
    // A second apply: refused, the database already past the pinned pre-state.
    assert.notEqual((await apply(PRE)).ok, true);

    // SQL 102 still counts as applied, now through SQL 175 (its guard SQL 154's, its list and setter SQL 175's), for
    // SQL 175 itself and for SQL 154.
    assert.equal((await inspect('sql102')).already_applied, false);
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, { sql102: true });
    const s154 = await inspect('sql154');
    assert.equal(s154.already_applied, true);
    assert.deepEqual(s154.release_sql_inspect.predecessors, { sql102: true });
    // ...only while every other SQL 102 object still matches: a drifted SQL 102 grant is not SQL 102 applied.
    await admin.query('REVOKE EXECUTE ON FUNCTION public.aws_tenant_has_moov_account(uuid) FROM checksops');
    try {
      const drifted = await inspect();
      assert.equal(drifted.already_applied, true);
      assert.deepEqual(drifted.release_sql_inspect.predecessors, { sql102: false });
    } finally {
      await admin.query('GRANT EXECUTE ON FUNCTION public.aws_tenant_has_moov_account(uuid) TO checksops');
    }
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, { sql102: true });
    // A drifted grant on one of SQL 175's functions, another default or a dropped CHECK is not intended.
    await admin.query(`GRANT EXECUTE ON FUNCTION ${SETTER} TO PUBLIC`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${SETTER} FROM PUBLIC`);
    }
    await admin.query("ALTER TABLE public.tenants ALTER COLUMN company_type SET DEFAULT 'public_adjuster'");
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query("ALTER TABLE public.tenants ALTER COLUMN company_type SET DEFAULT 'contractor'");
    }
    // Re-running the reviewed bytes is a no-op on the fingerprint (idempotent).
    await asOwner([TEXT]);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  } finally {
    await fx.close();
  }
});
