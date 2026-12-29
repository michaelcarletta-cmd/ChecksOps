/**
 * Authorization for the staging-only VPC SQL executor.
 *
 * This is not a weakening of sql-apply. evaluateSqlApply still requires
 * expected AND live definition hashes. The executor path is a separate
 * deployment_type so a VPC receipt cannot skip that collision check.
 *
 * Immediately-before live hashing happens inside the VPC executor via
 * evaluateSqlCollision. This module only binds the authorization package.
 */
import { createHash } from 'node:crypto';
import { CODES, errorEntry, fail, failMany, ok } from './errors.mjs';
import { validateWorkstreamIdentity } from './identity.mjs';

export const SQL_EXECUTOR_DEPLOYMENT_TYPE = 'sql-executor-invoke';
export const SQL_EXECUTOR_COMPONENT = 'staging-sql';
export const SQL_EXECUTOR_FUNCTION = 'checksops-staging-guarded-sql-executor';
export const FORBIDDEN_EXECUTOR_FUNCTIONS = Object.freeze([
  'checksops-staging-api',
  'checksops-staging-sql44-2d41',
  'checksops-production-prep-api',
  'checksops-production-origin-verify',
]);

export const AUTHORIZED_SQL44 = Object.freeze({
  filename: 'aws/write-path/sql/44_claim_ledger_link_or_create.sql',
  migration_id: '44_claim_ledger_link_or_create',
  commit: '0d965fb5a6ec190cc0b5e8edf29352a917382b30',
  source_sha256: '059f10e936f27439b9fddae7030b76fe594d6538087de389ab07950fefdf8763',
  intended_replacement_sha256: '059f10e936f27439b9fddae7030b76fe594d6538087de389ab07950fefdf8763',
  function_identity: 'public.claim_ledger_link_or_create(uuid,uuid,text,text)',
  sql43_function_identity: 'public.review_save_detected_claim_number(uuid,uuid,text)',
  expected_sql43_definition_sha256: '31a3d2fb20033987a3bdde93f102573c36acc99ae3969e84ad4dc50c916f4806',
});

export const AUTHORIZED_TENANT_USERS_SAME_CHECK_PERMISSIONS = Object.freeze({
  filename: 'supabase/migrations/20261001231500_tenant_users_same_check_permissions.sql',
  migration_id: '20261001231500_tenant_users_same_check_permissions',
  commit: '6b222b63c955e8c47569ef3704541303680c649e',
  source_sha256: '573ec6a0178d04a041e053aeb724560950b504d162b6f113563bec5108a0e518',
  intended_replacement_sha256: '573ec6a0178d04a041e053aeb724560950b504d162b6f113563bec5108a0e518',
  function_identities: Object.freeze([
    'public.user_can_move_tenant_checks(uuid,uuid)',
    'public.admin_override_check_status(uuid,text,uuid)',
  ]),
});

export const AUTHORIZED_SQL53 = Object.freeze({
  filename: 'aws/workflows/sql/53_claim_settlement_breakdown.sql',
  migration_id: '53_claim_settlement_breakdown',
  commit: '8de7888606b00e7d9a5f0776f2f9c4afe7c14fd1',
  source_sha256: '5a8f8bc35c69f2b339c78f3637d6bb1c606117967e3ab9d83b5dec1d37561197',
  intended_replacement_sha256: '6542c3f6fb3f7d50b758b3d7352fe6fb49cbe8cd2bd5c6061dbc35a6e9fccf52',
  function_identity: 'public.save_claim_settlement_breakdown(uuid,uuid,jsonb)',
  absent_live_definition_sha256: '0000000000000000000000000000000000000000000000000000000000000000',
  preserved_function_identities: Object.freeze([
    'public.sync_homeowner_ledger_from_check()',
    'public.aws_can_write_claim(uuid)',
    'public.hle_on_check_intake_insert()',
  ]),
});

// Replace-only: the live July definition (9f6ec2dc…) is the only accepted
// starting point. See ops/deployment-guard/ledger-20261007193200-staging-authorization.json.
export const AUTHORIZED_LEDGER_20261007193200 = Object.freeze({
  filename: 'supabase/migrations/20261007193200_skip_claim_ledger_event_for_endorsement_stage.sql',
  migration_id: '20261007193200_skip_claim_ledger_event_for_endorsement_stage',
  commit: 'b303311836fd597583929a792123c8f8f302fc89',
  source_sha256: '1a9e6d54c67d2068ba9497f10fcf6956c1699b3005e679b72c3cc3bf2e37878b',
  intended_replacement_sha256: '03fcea3c87b8ed087222b4071cbe36542df00dfca5c21ea44d20dc113a1047a2',
  expected_live_definition_sha256: '9f6ec2dc9a5bcb7b7651d5b556788eb73ba5b567d457196fe82544f98aca8699',
  function_identity: 'public.sync_homeowner_ledger_from_check()',
  preserved_function_definition_sha256: Object.freeze({
    'public.hle_on_check_intake_insert()': 'bdd9ec4b45b79ef3b3b21c5f18c2785d901edc606695fbc84f0daedecff5ff48',
    'public.aws_can_write_claim(uuid)': '0a7e62b26bf4dd07ce9c06a104773d472ccff6b5a0207d338de4ba594eb32caf',
  }),
  trigger_table: 'public.check_intake_items',
  required_ledger_triggers: Object.freeze({
    trg_hle_check_intake_insert: 'hle_on_check_intake_insert',
    trg_sync_homeowner_ledger_ins: 'sync_homeowner_ledger_from_check',
    trg_sync_homeowner_ledger_upd: 'sync_homeowner_ledger_from_check',
  }),
});

// Column privilege grant. The "definition" is the canonical privilege state
// string, hashed: AMOUNT_GRANT_STATE_TEXT.absent before, .granted after.
export const AMOUNT_GRANT_STATE_TEXT = Object.freeze({
  absent: 'checksops UPDATE (amount) ON public.check_intake_items: absent',
  granted: 'checksops UPDATE (amount) ON public.check_intake_items: granted',
});
export const AUTHORIZED_SQL71_AMOUNT_GRANT = Object.freeze({
  filename: 'aws/workflows/sql/71_review_amount_column_grant.sql',
  migration_id: '71_review_amount_column_grant',
  commit: 'a04461398e3250d49399ab1e3fc5cfa0e911cbb7',
  source_sha256: 'ada473038b3771232b9c9a290629362ad67ab31e0985bbc2d260aeafcda78966',
  expected_live_definition_sha256: '2d96f50bae23aac3c9893656a4e68eccb1f1c298d5c1085753dd1472e1a3df2a',
  intended_replacement_sha256: 'ff8e86f95a78474068f6b083087ac6fdad7af321aff9a6536ca38faadf5d35a9',
  grantee: 'checksops',
  table: 'public.check_intake_items',
  column: 'amount',
});

// SQL 89 replaces checksops' UPDATE on check_intake_items with UPDATE on exactly
// these columns: every SET target of an UPDATE the API issues as checksops
// (ops/production-sql-89-apply.md cites the code for each). Sorted, unique.
export const SQL89_COLUMNS = Object.freeze([
  'account_number',
  'amount',
  'back_image_deposit_path',
  'back_image_original_path',
  'back_image_path',
  'carrier_name',
  'check_number',
  'check_stage',
  'deposit_recommendation',
  'endorsement_override',
  'endorsement_packet_path',
  'endorsement_render_meta',
  'endorsement_render_status',
  'endorsement_render_version',
  'expiration_days',
  'front_image_path',
  'funds_type',
  'is_multi_payee',
  'issue_date',
  'mortgage_monitoring_type',
  'mortgage_received_at',
  'mortgage_sent_at',
  'mortgage_tracking_number',
  'ocr_needs_verification',
  'ocr_status',
  'payee_address',
  'payee_line',
  'pre_return_stage',
  'property_address',
  'return_code',
  'return_notes',
  'return_reason',
  'return_recorded_by',
  'return_resolution',
  'return_resolved_at',
  'return_source',
  'returned_at',
  'review_notes',
  'reviewed_at',
  'reviewed_by',
  'routing_number',
  'status',
  'updated_at',
]);
// The canonical UPDATE privilege state of checksops on the table, hashed for the
// live fingerprint: whether it has table-level UPDATE (by any route) and the sorted
// set of columns it can UPDATE (by any route). Staging and production share it.
export function columnUpdateStateText({ table_level_update: tableLevel, updatable_columns: columns } = {}) {
  return [
    'checksops UPDATE ON public.check_intake_items',
    `table_level_update: ${tableLevel === true}`,
    `updatable_columns: ${[...(columns || [])].map(String).sort().join(',')}`,
  ].join('\n');
}
// The roles SQL 89 revokes table-level UPDATE from (which also removes their column
// UPDATE grants): checksops itself, and authenticated and PUBLIC, whose UPDATE grants
// checksops holds through membership (aws/rls/sql/01_role_shim.sql: GRANT authenticated TO checksops).
export const SQL89_REVOKED_GRANTEES = Object.freeze(['checksops', 'authenticated', 'PUBLIC']);
// The file holds only comments and exactly these four statements (whitespace aside).
export const SQL89_CANONICAL_STATEMENTS = `${SQL89_REVOKED_GRANTEES.map((g) => `REVOKE UPDATE ON TABLE public.check_intake_items FROM ${g};`).join(' ')} GRANT UPDATE (${SQL89_COLUMNS.join(', ')}) ON TABLE public.check_intake_items TO checksops;`;
/** The file's statements with comments removed and whitespace collapsed. */
export function sql89StatementText(text) {
  return String(text || '')
    .replace(/--[^\n]*/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s+,/g, ',')
    .replace(/,(?=\S)/g, ', ')
    .trim();
}
export const AUTHORIZED_SQL89_CHECK_INTAKE_COLUMN_UPDATE = Object.freeze({
  filename: 'aws/workflows/sql/89_check_intake_items_column_update.sql',
  migration_id: '89_check_intake_items_column_update',
  // The commit that authored the file bytes (this branch's first commit).
  commit: '70518bbd7e459ae82d461941281465ce58d7a887',
  source_sha256: 'd91ab6576a2bda45f2a9b0d21fc98241dd8ee20adc24bd34ecb68fc09f92c28a',
  // Staging read-live run 82 (run id 38918803201), 2026-10-16, main 39f9b21ea (executor
  // deploy run 81): no table-level UPDATE, 31 updatable columns (routing_number and
  // account_number absent; detected_claim_number present), 13 to grant, 1 losing update,
  // SQL 70 ingest SECURITY DEFINER, no unsafe update functions; precondition_failures [].
  // Staging apply run 85 rolled back (UNRELATED_MUTATION, intended_state and
  // updatable_columns_exact): the file then revoked only checksops' own UPDATE, and
  // checksops kept UPDATE inherited from authenticated/PUBLIC. The fingerprint
  // (columnUpdateStateText of checksops' effective UPDATE) is unchanged by the fix, so
  // this recorded pre-state still describes staging.
  expected_live_definition_sha256: '6810985b26778774a633ad17f02b634ec7c19b956d0f5302251fd1d2d05b0c7f',
  // sha256(columnUpdateStateText({ table_level_update: false, updatable_columns: SQL89_COLUMNS })).
  intended_replacement_sha256: '2a1d45f9250083a605e9784aba628f6f87f52840010487974b29a94097a7e2f8',
  grantee: 'checksops',
  table: 'public.check_intake_items',
  columns: SQL89_COLUMNS,
  // SQL 70: the SECURITY DEFINER ingest. Without it ingest-shared-check.mjs falls back to an
  // inline UPDATE as checksops of columns SQL 89 does not grant, so it is a prerequisite.
  ingest_function: 'public.aws_ingest_shared_check(jsonb)',
});

// --- SQL 89 catalog reads (shared by the staging executor and the production tool) ---
// Names are qualified through pg_namespace and pg_catalog. No table row is read.

const SQL89_TABLE_NAME = 'check_intake_items';
const SQL89_GRANTEE = AUTHORIZED_SQL89_CHECK_INTAKE_COLUMN_UPDATE.grantee;
const SQL89_TABLE_PRIVILEGES = Object.freeze(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']);
const SQL89_TABLE_FILTER = `n.nspname = 'public' AND c.relname = '${SQL89_TABLE_NAME}' AND c.relkind IN ('r', 'p')`;
const SQL89_READS = Object.freeze({
  login: 'SELECT current_user::text AS current_user, session_user::text AS session_user',
  role: `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${SQL89_GRANTEE}') AS present`,
  table: `SELECT c.relacl::text AS table_acl, pg_catalog.pg_get_userbyid(c.relowner) AS table_owner,
  pg_catalog.has_table_privilege(current_user, c.oid, 'UPDATE WITH GRANT OPTION') AS login_can_grant
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE ${SQL89_TABLE_FILTER}`,
  // Every column and whether the grantee can UPDATE it by any route (column, table, PUBLIC, membership).
  columns: `SELECT a.attname::text AS column_name,
  pg_catalog.has_column_privilege('${SQL89_GRANTEE}', c.oid, a.attnum, 'UPDATE') AS can_update
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
WHERE ${SQL89_TABLE_FILTER}
ORDER BY 1`,
  // Table-level privileges of the grantee by any route.
  tablePrivileges: `SELECT ${SQL89_TABLE_PRIVILEGES.map((p) => `pg_catalog.has_table_privilege('${SQL89_GRANTEE}', c.oid, '${p}') AS ${p.toLowerCase()}`).join(', ')}
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE ${SQL89_TABLE_FILTER}`,
  // Direct table ACL entries of anyone but the owner, grantor included.
  tableAcl: `SELECT COALESCE(r.rolname, 'PUBLIC') AS grantee, pg_catalog.pg_get_userbyid(x.grantor) AS grantor, x.privilege_type, x.is_grantable
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) x
LEFT JOIN pg_catalog.pg_roles r ON r.oid = x.grantee
WHERE ${SQL89_TABLE_FILTER} AND x.grantee <> c.relowner
ORDER BY 1, 3, 2`,
  // Every direct column ACL entry on the table (all privileges, all grantees), grantor included.
  columnAcl: `SELECT a.attname::text AS column_name, COALESCE(r.rolname, 'PUBLIC') AS grantee,
  pg_catalog.pg_get_userbyid(x.grantor) AS grantor, x.privilege_type, x.is_grantable
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attacl IS NOT NULL
CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) x
LEFT JOIN pg_catalog.pg_roles r ON r.oid = x.grantee
WHERE ${SQL89_TABLE_FILTER}
ORDER BY 1, 2, 4, 3`,
  // Functions whose body UPDATEs the table. A SECURITY INVOKER one runs as its caller
  // (the API runs as checksops), and a SECURITY DEFINER one owned by a role with
  // checksops' privileges loses them too: SQL 89 refuses while either exists.
  // A superuser owner or the table's owner needs no grant; any other owner that inherits
  // checksops' privileges (or is checksops) would lose UPDATE with it.
  updateFunctions: `SELECT p.oid::regprocedure::text AS signature, p.prosecdef AS security_definer,
  (NOT o.rolsuper AND p.proowner <> COALESCE(t.relowner, 0)
    AND COALESCE(pg_catalog.pg_has_role(p.proowner, g.oid, 'USAGE'), false)) AS owner_has_grantee_privileges
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
JOIN pg_catalog.pg_roles o ON o.oid = p.proowner
LEFT JOIN pg_catalog.pg_roles g ON g.rolname = '${SQL89_GRANTEE}'
LEFT JOIN pg_catalog.pg_class t ON t.oid = pg_catalog.to_regclass('public.${SQL89_TABLE_NAME}')
WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prokind IN ('f', 'p')
  AND (CASE WHEN p.prosrc = '' THEN pg_catalog.pg_get_functiondef(p.oid) ELSE p.prosrc END)
    ~* '\\mupdate\\s+(only\\s+)?(public\\s*\\.\\s*)?"?${SQL89_TABLE_NAME}\\M'
ORDER BY 1`,
  revokedRolePresent: `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') AS present`,
  // Roles whose privileges the grantee can use: every chain of memberships each granted
  // with INHERIT or SET (an ADMIN-only membership confers nothing). Role names only.
  granteeMemberOf: `WITH RECURSIVE up(roleid) AS (
  SELECT m.roleid FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles g ON g.oid = m.member
  WHERE g.rolname = '${SQL89_GRANTEE}' AND (m.inherit_option OR m.set_option)
  UNION
  SELECT m.roleid FROM pg_catalog.pg_auth_members m JOIN up ON up.roleid = m.member WHERE m.inherit_option OR m.set_option
)
SELECT DISTINCT r.rolname::text AS role_name FROM up JOIN pg_catalog.pg_roles r ON r.oid = up.roleid ORDER BY 1`,
  // Roles that can use authenticated's privileges (same rule), with whether each can log in.
  authenticatedMembers: `WITH RECURSIVE down(member) AS (
  SELECT m.member FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles a ON a.oid = m.roleid
  WHERE a.rolname = 'authenticated' AND (m.inherit_option OR m.set_option)
  UNION
  SELECT m.member FROM pg_catalog.pg_auth_members m JOIN down ON down.member = m.roleid WHERE m.inherit_option OR m.set_option
)
SELECT DISTINCT r.rolname::text AS role_name, r.rolcanlogin AS can_login FROM down JOIN pg_catalog.pg_roles r ON r.oid = down.member ORDER BY 1`,
  ingest: `SELECT p.prosecdef AS security_definer
FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure('${AUTHORIZED_SQL89_CHECK_INTAKE_COLUMN_UPDATE.ingest_function}')`,
});

const sql89EntryLine = (row) => `${row.grantee} ${row.privilege_type}${row.is_grantable === true ? ' with grant option' : ''} granted by ${row.grantor}`;
const sql89SameList = (a, b) => Array.isArray(a) && Array.isArray(b) && JSON.stringify(a) === JSON.stringify(b);
const sql89Failed = (checks) => checks.filter(([, passed]) => !passed).map(([name]) => name);
const sql89Hash = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex');

/**
 * checksops' UPDATE privilege state on public.check_intake_items, the SQL 89 plan
 * (columns it would grant and columns that would lose UPDATE), its prerequisites and
 * the live fingerprint. Catalog reads only.
 */
export async function readSql89State(client) {
  const q = async (sql) => (await client.query(sql))?.rows || [];
  const login = (await q(SQL89_READS.login))[0] || {};
  const rolePresent = (await q(SQL89_READS.role))[0]?.present === true;
  const table = (await q(SQL89_READS.table))[0] || null;
  if (!table) return fail(CODES.SQL_COLLISION, 'public.check_intake_items is missing');
  const base = {
    current_user: typeof login.current_user === 'string' ? login.current_user : null,
    session_user: typeof login.session_user === 'string' ? login.session_user : null,
    grantee_role_present: rolePresent,
    table_present: true,
    table_owner: table.table_owner,
    table_acl: table.table_acl ?? null,
    login_can_grant: table.login_can_grant === true,
  };
  if (!rolePresent) return ok({ ...base, live_definition_sha256: null });
  const columnRows = await q(SQL89_READS.columns);
  if (!columnRows.length) return fail(CODES.SQL_COLLISION, 'public.check_intake_items has no columns visible to the login');
  const columns = columnRows.map((row) => row.column_name).sort();
  const updatable = columnRows.filter((row) => row.can_update === true).map((row) => row.column_name).sort();
  const privRow = (await q(SQL89_READS.tablePrivileges))[0] || {};
  const tablePrivileges = Object.fromEntries(SQL89_TABLE_PRIVILEGES.map((p) => [p, privRow[p.toLowerCase()] === true]));
  const tableEntries = await q(SQL89_READS.tableAcl);
  const columnEntries = await q(SQL89_READS.columnAcl);
  const functions = (await q(SQL89_READS.updateFunctions)).map((row) => ({
    signature: String(row.signature),
    security_definer: row.security_definer === true,
    owner_has_grantee_privileges: row.owner_has_grantee_privileges === true,
  }));
  const ingest = (await q(SQL89_READS.ingest))[0] || null;
  const authenticatedPresent = (await q(SQL89_READS.revokedRolePresent))[0]?.present === true;
  const memberOf = (await q(SQL89_READS.granteeMemberOf)).map((row) => String(row.role_name)).sort();
  const authenticatedMembers = (await q(SQL89_READS.authenticatedMembers))
    .map((row) => ({ role: String(row.role_name), can_login: row.can_login === true }))
    .sort((a, b) => (a.role < b.role ? -1 : a.role > b.role ? 1 : 0));
  const isGrantee = (row) => row.grantee === SQL89_GRANTEE;
  const updateEntry = (row) => isGrantee(row) && row.privilege_type === 'UPDATE';
  const tableLevel = tablePrivileges.UPDATE === true;
  // Where the grantee's UPDATE comes from: every direct UPDATE entry (table or column) of the
  // grantee, of PUBLIC and of each role the grantee can use the privileges of.
  const sources = [SQL89_GRANTEE, 'PUBLIC', ...memberOf.filter((r) => r !== SQL89_GRANTEE && r !== 'PUBLIC')];
  const allUpdate = (entries) => entries.filter((row) => row.privilege_type === 'UPDATE');
  const updateGrantSources = sources.map((grantee) => {
    const tableUpdate = allUpdate(tableEntries).some((row) => row.grantee === grantee);
    const cols = [...new Set(allUpdate(columnEntries).filter((row) => row.grantee === grantee).map((row) => row.column_name))].sort();
    return { grantee, table_level: tableUpdate, columns: cols };
  }).filter((src) => src.table_level || src.columns.length > 0);
  const updateProvenance = {};
  for (const name of [...new Set([...SQL89_COLUMNS, ...updatable])].sort()) {
    updateProvenance[name] = updateGrantSources
      .filter((src) => src.table_level || src.columns.includes(name))
      .map((src) => (src.table_level ? `${src.grantee} (table)` : src.grantee));
  }
  const revokedOthers = SQL89_REVOKED_GRANTEES.filter((g) => g !== SQL89_GRANTEE);
  const revokedOtherEntries = tableEntries.concat(columnEntries)
    .filter((row) => row.privilege_type === 'UPDATE' && revokedOthers.includes(row.grantee));
  const state = {
    ...base,
    table_acl_entries: tableEntries.map(sql89EntryLine).sort(),
    table_privileges: tablePrivileges,
    table_level_update: tableLevel,
    table_level_update_entry: tableEntries.some(updateEntry),
    columns,
    updatable_columns: updatable,
    updatable_columns_sha256: sql89Hash(updatable.join(',')),
    column_update_entries: columnEntries.filter(updateEntry).map((row) => `${row.column_name} ${sql89EntryLine(row)}`).sort(),
    column_acl_entries: columnEntries.map((row) => `${row.column_name} ${sql89EntryLine(row)}`).sort(),
    grantee_grant_option: tableEntries.concat(columnEntries).some((row) => isGrantee(row) && row.is_grantable === true),
    grantee_update_grantors: [...new Set(tableEntries.concat(columnEntries).filter(updateEntry).map((row) => row.grantor))].sort(),
    sql89_columns: [...SQL89_COLUMNS],
    sql89_columns_missing: SQL89_COLUMNS.filter((name) => !columns.includes(name)),
    columns_to_grant: SQL89_COLUMNS.filter((name) => columns.includes(name) && !updatable.includes(name)),
    columns_losing_update: updatable.filter((name) => !SQL89_COLUMNS.includes(name)),
    update_functions: functions,
    unsafe_update_functions: functions.filter((f) => !f.security_definer || f.owner_has_grantee_privileges).map((f) => f.signature),
    ingest_function_present: ingest !== null,
    ingest_function_security_definer: ingest?.security_definer === true,
    authenticated_role_present: authenticatedPresent,
    grantee_member_of: memberOf,
    authenticated_members: authenticatedMembers,
    other_login_authenticated_members: authenticatedMembers.filter((m) => m.can_login && m.role !== SQL89_GRANTEE).map((m) => m.role),
    update_grant_sources: updateGrantSources,
    update_provenance: updateProvenance,
    // UPDATE reaching the grantee through a role SQL 89 does not revoke from.
    other_inherited_update_roles: updateGrantSources.map((src) => src.grantee).filter((g) => !SQL89_REVOKED_GRANTEES.includes(g)),
    revoked_role_update_entries: revokedOtherEntries
      .map((row) => (row.column_name ? `${row.column_name} ${sql89EntryLine(row)}` : sql89EntryLine(row))).sort(),
    revoked_role_update_grantors: [...new Set(revokedOtherEntries.map((row) => row.grantor))].sort(),
    live_definition_sha256: sql89Hash(columnUpdateStateText({ table_level_update: tableLevel, updatable_columns: updatable })),
  };
  state.already_applied = state.live_definition_sha256 === AUTHORIZED_SQL89_CHECK_INTAKE_COLUMN_UPDATE.intended_replacement_sha256
    && state.table_level_update_entry === false
    && state.revoked_role_update_entries.length === 0
    && sql89SameList(state.column_update_entries, sql89ExpectedUpdateEntries(state.grantee_update_grantors.length === 1 ? state.grantee_update_grantors[0] : null));
  return ok(state);
}

/** The direct column ACL entries SQL 89 leaves for checksops when run as `grantor`. */
export function sql89ExpectedUpdateEntries(grantor) {
  return SQL89_COLUMNS.map((name) => `${name} ${SQL89_GRANTEE} UPDATE granted by ${grantor}`);
}

/** Rules both environments apply before SQL 89 runs. */
export function sql89SharedPreconditionFailures(state) {
  const login = state?.current_user;
  return sql89Failed([
    ['grantee_role_present', state?.grantee_role_present === true],
    ['table_present', state?.table_present === true],
    ['sql89_columns_present', Array.isArray(state?.sql89_columns_missing) && state.sql89_columns_missing.length === 0],
    ['no_grantee_grant_option', state?.grantee_grant_option === false],
    // The REVOKE removes only what the login granted; another grantor's UPDATE would survive it.
    ['grantee_update_granted_by_login', typeof login === 'string' && Array.isArray(state?.grantee_update_grantors)
      && state.grantee_update_grantors.every((grantor) => grantor === login)],
    ['login_can_grant', state?.login_can_grant === true],
    ['update_functions_safe', Array.isArray(state?.unsafe_update_functions) && state.unsafe_update_functions.length === 0],
    // SQL 95 drops SQL 70's ingest with the retired Freedom Claims bridge. SQL 89
    // needs it only to run: once SQL 89 is applied (already_applied, the intended
    // column state), the check is skipped so a later read-live of SQL 89 does not
    // report a collision for a function SQL 95 removed on purpose.
    ['sql70_ingest_function_security_definer', state?.already_applied === true
      || (state?.ingest_function_present === true && state?.ingest_function_security_definer === true)],
    // SQL 89 names authenticated; the REVOKE fails without the role.
    ['authenticated_role_present', state?.authenticated_role_present === true],
    // Every other LOGIN role that uses authenticated's privileges would lose UPDATE with it.
    ['authenticated_has_no_other_login_members', Array.isArray(state?.other_login_authenticated_members)
      && state.other_login_authenticated_members.length === 0],
    // UPDATE through any other role checksops is a member of would survive SQL 89.
    ['no_other_inherited_update', Array.isArray(state?.other_inherited_update_roles) && state.other_inherited_update_roles.length === 0],
    // The REVOKEs from authenticated and PUBLIC remove only what the login granted.
    ['inherited_update_granted_by_login', typeof login === 'string' && Array.isArray(state?.revoked_role_update_grantors)
      && state.revoked_role_update_grantors.every((grantor) => grantor === login)],
  ]);
}

/**
 * Rules both environments apply after SQL 89 ran, inside the transaction: no table-level
 * UPDATE (directly or via PUBLIC or membership), the updatable set and the direct column
 * UPDATE entries exactly SQL 89's, every other table and column ACL entry and the other
 * table privileges (SELECT, INSERT, DELETE, …) unchanged.
 */
export function sql89PostconditionFailures(before, after) {
  const grantor = after?.current_user;
  // ACL lines SQL 89 may remove: UPDATE of checksops, authenticated and PUBLIC (table or column).
  const notRevokedUpdate = (line) => !new RegExp(`^(?:[a-z0-9_]+ )?(?:${SQL89_REVOKED_GRANTEES.join('|')}) UPDATE`).test(line);
  const notGranteeUpdate = (line) => !new RegExp(`^(?:[a-z0-9_]+ )?${SQL89_GRANTEE} UPDATE`).test(line);
  const otherPrivileges = (state) => SQL89_TABLE_PRIVILEGES.filter((p) => p !== 'UPDATE').map((p) => `${p}=${state?.table_privileges?.[p] === true}`);
  return sql89Failed([
    ['intended_state', after?.live_definition_sha256 === AUTHORIZED_SQL89_CHECK_INTAKE_COLUMN_UPDATE.intended_replacement_sha256],
    ['no_table_level_update', after?.table_level_update === false && after?.table_level_update_entry === false],
    ['updatable_columns_exact', sql89SameList(after?.updatable_columns, [...SQL89_COLUMNS])],
    ['column_update_entries_exact', typeof grantor === 'string' && sql89SameList(after?.column_update_entries, sql89ExpectedUpdateEntries(grantor))],
    ['other_table_privileges_unchanged', sql89SameList(otherPrivileges(after), otherPrivileges(before))],
    ['other_table_acl_unchanged', sql89SameList(
      (after?.table_acl_entries || []).filter(notRevokedUpdate),
      (before?.table_acl_entries || []).filter(notRevokedUpdate),
    ) && !(after?.table_acl_entries || []).some((line) => !notGranteeUpdate(line))],
    ['other_column_acl_unchanged', sql89SameList(
      (after?.column_acl_entries || []).filter(notRevokedUpdate),
      (before?.column_acl_entries || []).filter(notRevokedUpdate),
    )],
    // authenticated and PUBLIC hold no UPDATE on the table at all (table or column).
    ['authenticated_and_public_hold_no_update', Array.isArray(after?.revoked_role_update_entries)
      && after.revoked_role_update_entries.length === 0
      && !(after?.table_acl_entries || []).concat(after?.column_acl_entries || [])
        .some((line) => /^(?:[a-z0-9_]+ )?(?:authenticated|PUBLIC) UPDATE/.test(line))],
    // checksops' UPDATE comes only from its own column grants.
    ['update_only_from_grantee', sql89SameList(after?.update_grant_sources,
      [{ grantee: SQL89_GRANTEE, table_level: false, columns: [...SQL89_COLUMNS] }])],
    ['no_grantee_grant_option', after?.grantee_grant_option === false],
    ['table_owner_unchanged', typeof before?.table_owner === 'string' && after?.table_owner === before.table_owner],
  ]);
}

// Everything SQL 89 must leave alone, by category: schema public's ACL, every other
// relation (owner, kind, RLS, ACL), every other table's column ACLs, functions (owner,
// body, SECURITY DEFINER, config, ACL), policies, and this table apart from its ACLs
// (columns, defaults, constraints, policies, triggers, RLS flags). The ACLs of this
// table are compared entry by entry in sql89PostconditionFailures.
const SQL89_UNRELATED_SQL = Object.freeze({
  schema: `SELECT n.nspname::text || ' ' || pg_catalog.pg_get_userbyid(n.nspowner) || ' ' || COALESCE(n.nspacl::text, '') AS d
FROM pg_catalog.pg_namespace n WHERE n.nspname = 'public'`,
  relations: `SELECT c.oid::regclass::text || ' ' || c.relkind::text || ' ' || pg_catalog.pg_get_userbyid(c.relowner) || ' '
  || c.relrowsecurity::text || ' ' || c.relforcerowsecurity::text || ' ' || COALESCE(c.relacl::text, '') AS d
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.oid <> pg_catalog.to_regclass('public.${SQL89_TABLE_NAME}') ORDER BY 1`,
  other_column_acls: `SELECT c.oid::regclass::text || '.' || a.attname || ' ' || a.attacl::text AS d
FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.oid <> pg_catalog.to_regclass('public.${SQL89_TABLE_NAME}') AND a.attnum > 0 AND a.attacl IS NOT NULL ORDER BY 1`,
  functions: `SELECT p.oid::regprocedure::text || ' ' || pg_catalog.pg_get_userbyid(p.proowner) || ' ' || md5(p.prosrc) || ' '
  || p.prosecdef::text || ' ' || COALESCE(p.proconfig::text, '') || ' ' || COALESCE(p.proacl::text, '') AS d
FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname IN ('public', 'auth') ORDER BY 1`,
  policies: `SELECT c.oid::regclass::text || ' ' || pol.polname || ' ' || pol.polcmd::text || ' ' || pol.polpermissive::text || ' ' || pol.polroles::text
  || ' ' || COALESCE(pg_catalog.pg_get_expr(pol.polqual, pol.polrelid), '') || ' ' || COALESCE(pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid), '') AS d
FROM pg_catalog.pg_policy pol JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' ORDER BY 1`,
  check_intake_items_except_acl: `SELECT 'relation ' || pg_catalog.pg_get_userbyid(c.relowner) || ' ' || c.relrowsecurity::text || ' ' || c.relforcerowsecurity::text AS d
FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('public.${SQL89_TABLE_NAME}')
UNION ALL
SELECT 'column ' || a.attnum::text || ' ' || a.attname || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod) || ' ' || a.attnotnull::text
  || ' ' || COALESCE(pg_catalog.pg_get_expr(d.adbin, d.adrelid), '')
FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE a.attrelid = pg_catalog.to_regclass('public.${SQL89_TABLE_NAME}') AND a.attnum > 0 AND NOT a.attisdropped
UNION ALL
SELECT 'constraint ' || con.conname || ' ' || pg_catalog.pg_get_constraintdef(con.oid)
FROM pg_catalog.pg_constraint con WHERE con.conrelid = pg_catalog.to_regclass('public.${SQL89_TABLE_NAME}')
UNION ALL
SELECT 'trigger ' || t.tgname || ' ' || t.tgenabled::text || ' ' || pg_catalog.pg_get_triggerdef(t.oid)
FROM pg_catalog.pg_trigger t WHERE t.tgrelid = pg_catalog.to_regclass('public.${SQL89_TABLE_NAME}') AND NOT t.tgisinternal
UNION ALL
SELECT 'index ' || pg_catalog.pg_get_indexdef(i.indexrelid)
FROM pg_catalog.pg_index i WHERE i.indrelid = pg_catalog.to_regclass('public.${SQL89_TABLE_NAME}')
ORDER BY 1`,
});

/** Hashes, by category, of everything SQL 89 must not change. */
export async function readSql89UnrelatedSnapshot(client) {
  const categories = {};
  const counts = {};
  for (const [name, sql] of Object.entries(SQL89_UNRELATED_SQL)) {
    const rows = (await client.query(sql))?.rows || [];
    categories[name] = sql89Hash(rows.map((row) => row.d).join('\n'));
    counts[name] = rows.length;
  }
  return { categories, counts, sha256: sql89Hash(JSON.stringify(categories)) };
}

/** Category names whose hash differs between two snapshots. */
export function sql89ChangedCategories(before, after) {
  return Object.keys(before?.categories || {}).filter((name) => before.categories[name] !== after?.categories?.[name]);
}

/** Readable, non-sensitive SQL 89 report (no owner or grantor names, no rows) for the executor's read-live. */
export function sql89Report(state) {
  return {
    table_level_update: state?.table_level_update === true,
    table_privileges: Object.fromEntries(Object.entries(state?.table_privileges || {}).map(([p, v]) => [p.toLowerCase(), v === true])),
    column_count: Array.isArray(state?.columns) ? state.columns.length : 0,
    updatable_column_count: Array.isArray(state?.updatable_columns) ? state.updatable_columns.length : 0,
    updatable_columns: [...(state?.updatable_columns || [])],
    sql89_column_count: SQL89_COLUMNS.length,
    columns_to_grant: [...(state?.columns_to_grant || [])],
    columns_losing_update: [...(state?.columns_losing_update || [])],
    sql89_columns_missing: [...(state?.sql89_columns_missing || [])],
    grantee_grant_option: state?.grantee_grant_option === true,
    grantee_update_grantor_count: Array.isArray(state?.grantee_update_grantors) ? state.grantee_update_grantors.length : 0,
    update_function_count: Array.isArray(state?.update_functions) ? state.update_functions.length : 0,
    unsafe_update_functions: [...(state?.unsafe_update_functions || [])],
    ingest_function_security_definer: state?.ingest_function_security_definer === true,
    authenticated_role_present: state?.authenticated_role_present === true,
    // Role names only (no owner or grantor names): where checksops' UPDATE comes from.
    grantee_member_of: [...(state?.grantee_member_of || [])],
    authenticated_members: (state?.authenticated_members || []).map((m) => ({ role: m.role, can_login: m.can_login === true })),
    other_login_authenticated_members: [...(state?.other_login_authenticated_members || [])],
    update_grant_sources: (state?.update_grant_sources || []).map((src) => ({ grantee: src.grantee, table_level: src.table_level === true, columns: [...src.columns] })),
    update_provenance: Object.fromEntries(Object.entries(state?.update_provenance || {}).map(([c, v]) => [c, [...v]])),
    other_inherited_update_roles: [...(state?.other_inherited_update_roles || [])],
    revoked_role_update_entry_count: Array.isArray(state?.revoked_role_update_entries) ? state.revoked_role_update_entries.length : 0,
    already_applied: state?.already_applied === true,
  };
}

// SQL 72 adds five tenant-member payment write policies. The "definition" is
// the canonical presence state of exactly those policies, hashed: all absent
// before, all present (well-formed) after. Every other policy on the three
// tables must be byte-identical before and after.
export const MEMBER_PAYMENT_POLICIES = Object.freeze([
  Object.freeze({ table: 'payment_event_log', name: 'aws_member_insert_payment_event_log', cmd: 'INSERT' }),
  Object.freeze({ table: 'payment_transfers', name: 'aws_member_insert_payment_transfers', cmd: 'INSERT' }),
  Object.freeze({ table: 'payment_transfers', name: 'aws_member_update_payment_transfers', cmd: 'UPDATE' }),
  Object.freeze({ table: 'payment_wallets', name: 'aws_member_insert_payment_wallets', cmd: 'INSERT' }),
  Object.freeze({ table: 'payment_wallets', name: 'aws_member_update_payment_wallets', cmd: 'UPDATE' }),
]);
export const MEMBER_PAYMENT_REQUIRED_FUNCTIONS = Object.freeze([
  'aws_financial_execution_active',
  'aws_is_authenticated',
  'aws_user_tenant_ids',
]);
/** `states`: one state for all five policies, or one per MEMBER_PAYMENT_POLICIES row. */
export function memberPaymentPolicyStateText(states = 'absent') {
  return MEMBER_PAYMENT_POLICIES
    .map((row, index) => `public.${row.table}.${row.name} ${row.cmd} TO authenticated: ${Array.isArray(states) ? states[index] : states}`)
    .join('\n');
}
export const AUTHORIZED_SQL72_MEMBER_PAYMENT_WRITES = Object.freeze({
  filename: 'aws/workflows/sql/72_member_payment_writes.sql',
  migration_id: '72_member_payment_writes',
  commit: '2ed4d26daff49341191e8abe6eacdceabec6701f',
  source_sha256: '5ed4d507f2b85c16d9a9cd8fccad6649325823f08b6ea5a79c2554712ee6fe7b',
  expected_live_definition_sha256: 'febc45bed8d64bb2001708bc83bba41b943063bec19c1165a2ca58daffdcfd26',
  intended_replacement_sha256: '57233f0f1fa7f204741f979779d91f92085204d9e1a31129d126f255cd26485b',
  tables: Object.freeze(['public.payment_event_log', 'public.payment_transfers', 'public.payment_wallets']),
});

// SQL 76 guards tenant_partnerships activation: a BEFORE INSERT OR UPDATE
// trigger (only the invitee side, or a statement inside
// aws_connect_partner_by_code, can make a row live) and the retirement of five
// Supabase-era write/admin policies. The "definition" is the canonical state
// text of exactly those objects, hashed. Each object is classified against the
// embedded file (guard function and trigger: absent | pinned | different;
// each retired policy: present | absent). The marker line records that
// aws_connect_partner_by_code carries no SET checksops.partnership_writer
// (missing_function | unset | pinned | different); SQL 76 no longer sets one
// (Postgres 15+ refuses it to a non-superuser), so it stays unset before and
// after. Every other policy and trigger on tenant_partnerships, and the rest of
// aws_connect_partner_by_code, must be byte-identical before and after.
export const PARTNERSHIP_CONSENT_GUARD_FUNCTION = 'public.aws_tenant_partnership_consent_guard()';
export const PARTNERSHIP_CONSENT_TRIGGER = 'aws_tenant_partnership_consent_guard';
export const PARTNERSHIP_CONNECT_FUNCTION = 'public.aws_connect_partner_by_code(text, uuid)';
export const PARTNERSHIP_WRITER_SETTING = 'checksops.partnership_writer';
export const PARTNERSHIP_WRITER_VALUE = 'aws_connect_partner_by_code';
export const PARTNERSHIP_RETIRED_POLICIES = Object.freeze([
  'Inviter can create partnerships',
  'Partners can update partnerships',
  'Admins can create any partnership',
  'Admins can view any partnership',
  'Admins can update any partnership',
]);
export const PARTNERSHIP_CONSENT_REQUIRED_FUNCTIONS = Object.freeze([
  'aws_can_write_tenant',
  'aws_user_tenant_ids',
]);
/**
 * `state.policies`: one state for all five retired policies, or one per
 * PARTNERSHIP_RETIRED_POLICIES row.
 */
// sha256 of aws_connect_partner_by_code's body (prosrc) in aws/rls/sql/32_partner_share_lifecycle.sql.
// SQL 76 makes that function the trusted writer, so its live body must be exactly
// the reviewed one (a test re-derives this from the file).
export const PARTNERSHIP_CONNECT_BODY_SHA256 = '1d8e36deefc46bf447b57f13d510a8a9184f61783c8e181fef4150384c327a08';
export const PARTNERSHIP_CONNECT_CONFIG = Object.freeze(['search_path=public', 'row_security=off']);
/**
 * `connect`: aws_connect_partner_by_code itself (SECURITY DEFINER, the SQL 32 body
 * and config apart from the marker): pinned | different | missing_function.
 * `otherTriggers`: none | present (any other trigger on tenant_partnerships could
 * run after the guard and change the row).
 */
export function partnershipConsentStateText({
  guard = 'absent',
  trigger = 'absent',
  marker = 'unset',
  policies = 'present',
  connect = 'pinned',
  otherTriggers = 'none',
} = {}) {
  return [
    `${PARTNERSHIP_CONSENT_GUARD_FUNCTION} RETURNS trigger: ${guard}`,
    `public.tenant_partnerships trigger ${PARTNERSHIP_CONSENT_TRIGGER} BEFORE INSERT OR UPDATE FOR EACH ROW: ${trigger}`,
    `public.tenant_partnerships other triggers: ${otherTriggers}`,
    `${PARTNERSHIP_CONNECT_FUNCTION} body and config: ${connect}`,
    `${PARTNERSHIP_CONNECT_FUNCTION} SET ${PARTNERSHIP_WRITER_SETTING}: ${marker}`,
    ...PARTNERSHIP_RETIRED_POLICIES.map((name, index) => (
      `public.tenant_partnerships policy "${name}": ${Array.isArray(policies) ? policies[index] : policies}`
    )),
  ].join('\n');
}
export const PARTNERSHIP_CONSENT_APPLIED_STATE = Object.freeze({
  guard: 'pinned',
  trigger: 'pinned',
  marker: 'unset',
  policies: 'absent',
  connect: 'pinned',
  otherTriggers: 'none',
});
// A later guarded production apply tool (SQL 72's used the phrase
// CREATE_MEMBER_PAYMENT_WRITE_POLICIES) would use GUARD_PARTNERSHIP_ACTIVATION.
export const SQL76_PROPOSED_AUTHORIZATION_PHRASE = 'GUARD_PARTNERSHIP_ACTIVATION';
export const AUTHORIZED_SQL76_PARTNERSHIP_CONSENT = Object.freeze({
  filename: 'aws/workflows/sql/76_tenant_partnership_invitee_consent.sql',
  migration_id: '76_tenant_partnership_invitee_consent',
  // The commit that authored the current file bytes. Re-pin if the branch is
  // rebased or squashed before it reaches main.
  commit: 'efbd03b2d3d8187c1dbd15344f786ec81f05ae89',
  source_sha256: '47ef66fa3b66b07ad1c3fe6a3accc7dc1696efeb85a2d3ca3b3bb9a001f7f3c7',
  // Reviewed live value: guarded staging SQL executor read-live run 38541967571
  // (2026-10-14) reported LIVE_DEFINITION_SHA256 7c5276d8…: guard and trigger
  // absent, marker unset, connect function pinned, no other triggers, and the
  // five retired policies already absent. Equals
  // sha256(partnershipConsentStateText({ policies: 'absent' })). The first apply
  // (run 38548817869) failed on the marker statement and rolled back, so this
  // is still the pre-apply state; the next read-live re-confirms it.
  expected_live_definition_sha256: '7c5276d8d04973c51f28238ec32091d77b01613c79dc8961d4dbc4bfd92d20d8',
  // Code-derived: sha256(partnershipConsentStateText(PARTNERSHIP_CONSENT_APPLIED_STATE)).
  intended_replacement_sha256: '2f195230b952217546297d932445cb8954b81441ed30222e711b50688a09df3e',
  table: 'public.tenant_partnerships',
});

// SQL 77 grants SELECT, INSERT, DELETE on public.check_stakeholders to checksops
// and authenticated. The "definition" is the canonical state text of exactly
// those grantees' direct SELECT/INSERT/UPDATE/DELETE table privileges (from the
// table ACL), hashed. Every other ACL entry must be identical before and after.
export const STAKEHOLDER_GRANT_TABLE = 'public.check_stakeholders';
export const STAKEHOLDER_GRANTEES = Object.freeze(['checksops', 'authenticated']);
export const STAKEHOLDER_GRANT_PRIVILEGES = Object.freeze(['SELECT', 'INSERT', 'UPDATE', 'DELETE']);
/** `state[grantee][privilege]` is 'granted' | 'absent' (missing reads as absent). */
export function stakeholderGrantStateText(state = {}) {
  return STAKEHOLDER_GRANTEES.flatMap((grantee) => STAKEHOLDER_GRANT_PRIVILEGES.map((privilege) => (
    `${grantee} ${privilege} ON ${STAKEHOLDER_GRANT_TABLE}: ${state?.[grantee]?.[privilege] === 'granted' ? 'granted' : 'absent'}`
  ))).join('\n');
}
export const STAKEHOLDER_GRANT_APPLIED_STATE = Object.freeze(Object.fromEntries(STAKEHOLDER_GRANTEES.map((grantee) => [
  grantee,
  Object.freeze({ SELECT: 'granted', INSERT: 'granted', UPDATE: 'absent', DELETE: 'granted' }),
])));
export const AUTHORIZED_SQL77_CHECK_STAKEHOLDERS_GRANT = Object.freeze({
  filename: 'aws/workflows/sql/77_check_stakeholders_write_grant.sql',
  migration_id: '77_check_stakeholders_write_grant',
  // The commit that authored the current file bytes. Re-pin if the branch is
  // rebased or squashed before it reaches main.
  commit: 'b70fadfb1e50baa0c5a32a0b17ecda8edd3981ed',
  source_sha256: 'ed7f1c809b8c66c63e60c4d3504b3cbcbf8088ad1336f418b72a26f528029ec1',
  // Staging read-live (run 38569427366, 2026-10-14): checksops SELECT only,
  // authenticated nothing, no UPDATE anywhere.
  expected_live_definition_sha256: '714659325ea58a54fdc2ad39b35224308f8f9df92629c3c53b8e3c6fe3faa4e7',
  // Code-derived: sha256(stakeholderGrantStateText(STAKEHOLDER_GRANT_APPLIED_STATE)).
  intended_replacement_sha256: 'e4d49fface305abc732bb225824e4f113e4a0a6ef4f5f2a145bdf3b0324043d1',
  table: STAKEHOLDER_GRANT_TABLE,
});

// SQL 78 creates public.check_partner_stakeholder_removals. The "definition" is
// the canonical state text of that table (columns, constraints, indexes, RLS,
// policies, non-owner ACL, whether the executor role owns it), hashed; while the table is
// absent it is the fixed absent text below. The owner's own ACL entries and the
// owner's name are left out so the text does not depend on the role name or on
// the server version's owner privilege set (PostgreSQL 17+ adds MAINTAIN), and
// PostgreSQL 18 NOT NULL constraint rows are covered by the column lines.
export const PARTNER_STAKEHOLDER_REMOVALS_TABLE = 'public.check_partner_stakeholder_removals';
export const PARTNER_STAKEHOLDER_REMOVALS_ABSENT_TEXT = `table ${PARTNER_STAKEHOLDER_REMOVALS_TABLE}: absent`;
/**
 * `state` is { present, columns: [{name,type,not_null,default}], constraints:
 * [{name,def}], indexes: [{name,def}], rls_enabled, rls_forced, policies: [{name,permissive,cmd,roles,
 * using,with_check}], acl: [{grantee,privilege,grantable}], owner_is_executor }.
 */
export function partnerStakeholderRemovalsStateText(state = {}) {
  if (state?.present !== true) return PARTNER_STAKEHOLDER_REMOVALS_ABSENT_TEXT;
  const lines = [`table ${PARTNER_STAKEHOLDER_REMOVALS_TABLE}: present`];
  for (const column of state.columns || []) {
    lines.push(`column ${column.name} ${column.type}${column.not_null ? ' not null' : ''}${column.default == null ? '' : ` default ${column.default}`}`);
  }
  for (const constraint of [...(state.constraints || [])].sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
    lines.push(`constraint ${constraint.name}: ${constraint.def}`);
  }
  for (const index of [...(state.indexes || [])].sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
    lines.push(`index ${index.name}: ${index.def}`);
  }
  lines.push(`row level security: ${state.rls_enabled === true ? 'enabled' : 'disabled'}`);
  lines.push(`force row level security: ${state.rls_forced === true ? 'on' : 'off'}`);
  for (const policy of [...(state.policies || [])].sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
    lines.push(`policy ${policy.name} ${policy.permissive === false ? 'restrictive' : 'permissive'} ${policy.cmd} to ${[...(policy.roles || [])].sort().join(',')} using ${policy.using ?? '-'} with check ${policy.with_check ?? '-'}`);
  }
  for (const entry of [...(state.acl || [])].map((row) => `grant ${row.grantee} ${row.privilege}${row.grantable === true ? ' with grant option' : ''}`).sort()) {
    lines.push(entry);
  }
  lines.push(`owner: ${state.owner_is_executor === true ? 'executor role' : 'another role'}`);
  return lines.join('\n');
}
export const AUTHORIZED_SQL78_PARTNER_STAKEHOLDER_REMOVALS = Object.freeze({
  filename: 'aws/workflows/sql/78_check_partner_stakeholder_removals.sql',
  migration_id: '78_check_partner_stakeholder_removals',
  // The commit that authored the current file bytes. Re-pin if the branch is
  // rebased or squashed before it reaches main.
  commit: '0d08a894c635c8790347e2e6e14b5383a0e3bef1',
  source_sha256: 'd4a33174a546e0623f22397db93eb4c622214f6ff2336e65c110449162797420',
  // Code-derived: the table does not exist before SQL 78, so the pre-apply
  // state is sha256(PARTNER_STAKEHOLDER_REMOVALS_ABSENT_TEXT). A staging
  // read-live run should confirm it before apply.
  expected_live_definition_sha256: '4031dea6c0fbb70af1b17befa7ffb161fec40227cda080cd87c222dec674d269',
  // The state read back after applying the file on PostgreSQL 16 as a
  // non-superuser owner whose default privileges are as expected (aws/tests/sql78-check-partner-stakeholder-removals-executor.test.mjs).
  intended_replacement_sha256: '3d650a56a2fd8a4ccfaeaf795ac0de8c4d0b849a748c1769400397d62e92dd40',
  table: PARTNER_STAKEHOLDER_REMOVALS_TABLE,
});

// SQL 79 adds tenant-member INSERT and DELETE policies to public.check_stakeholders
// and public.check_partner_stakeholder_removals. The "definition" is the
// canonical state text of both tables' row-level security (enabled, forced,
// whether the executor role owns the table, every policy as pg_get_expr prints
// it with only pg_catalog on the search_path) plus the sha256 of
// pg_get_functiondef for the two functions the new policies call, hashed. The
// function hashes pin aws_user_tenant_ids() to the reviewed body (tenant_users
// rows of auth.uid() only, no partner or shared tenants).
export const MEMBER_STAKEHOLDER_TABLES = Object.freeze([STAKEHOLDER_GRANT_TABLE, PARTNER_STAKEHOLDER_REMOVALS_TABLE]);
export const MEMBER_STAKEHOLDER_FUNCTIONS = Object.freeze(['public.aws_user_tenant_ids()', 'public.aws_is_authenticated()']);
// sha256(pg_get_functiondef) on PostgreSQL 16 of the definitions in
// aws/rls/sql/02_helpers.sql and aws/rls/sql/20_write_helpers.sql.
export const MEMBER_STAKEHOLDER_FUNCTION_SHA256 = Object.freeze({
  'public.aws_user_tenant_ids()': 'd18f604e0b82c2a71625a0f49311f3d1cfebd5d25830bb4d790333a8b598a42f',
  'public.aws_is_authenticated()': '5bfd3730b011857480c77910bf44e8736418c7537df24338a7e66d682dc43800',
});
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
/**
 * `state` is { tables: { [table]: { present, rls_enabled, rls_forced,
 * owner_is_executor, policies: [{name,permissive,cmd,roles,using,with_check}] } },
 * functions: { [signature]: sha256 | null } }.
 */
export function memberStakeholderWritesStateText(state = {}) {
  const lines = [];
  for (const table of MEMBER_STAKEHOLDER_TABLES) {
    const row = state?.tables?.[table];
    if (row?.present !== true) {
      lines.push(`table ${table}: absent`);
      continue;
    }
    lines.push(`table ${table}: present`);
    lines.push(`${table} row level security: ${row.rls_enabled === true ? 'enabled' : 'disabled'}`);
    lines.push(`${table} force row level security: ${row.rls_forced === true ? 'on' : 'off'}`);
    lines.push(`${table} owner: ${row.owner_is_executor === true ? 'executor role' : 'another role'}`);
    for (const policy of [...(row.policies || [])].sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
      lines.push(`${table} policy ${policy.name} ${policy.permissive === false ? 'restrictive' : 'permissive'} ${policy.cmd} to ${[...(policy.roles || [])].sort().join(',')} using ${policy.using ?? '-'} with check ${policy.with_check ?? '-'}`);
    }
  }
  for (const signature of MEMBER_STAKEHOLDER_FUNCTIONS) {
    const hash = state?.functions?.[signature];
    lines.push(`function ${signature}: ${SHA256_HEX_RE.test(String(hash || '')) ? `definition sha256 ${hash}` : 'absent'}`);
  }
  return lines.join('\n');
}
const reviewedPolicy = (name, cmd, using, withCheck) => Object.freeze({
  name, permissive: true, cmd, roles: Object.freeze(['authenticated']), using, with_check: withCheck,
});
// As PostgreSQL 16 prints them (aws/rls/sql/12_final_select_policies.sql,
// 24_complete_write_policies.sql, aws/workflows/sql/78 and 79).
const STAKEHOLDER_SELECT_EXPR = '(public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id))';
const STAKEHOLDER_WRITE_EXPR = 'public.aws_can_write_tenant(tenant_id)';
export const MEMBER_STAKEHOLDER_MEMBER_EXPR = '(public.aws_is_authenticated() AND (tenant_id IN ( SELECT public.aws_user_tenant_ids() AS aws_user_tenant_ids)))';
// check_stakeholders inserts also need a manual link on a check the row's tenant owns.
export const MEMBER_STAKEHOLDER_LINK_INSERT_EXPR = "(public.aws_is_authenticated() AND (tenant_id IN ( SELECT public.aws_user_tenant_ids() AS aws_user_tenant_ids)) AND (EXISTS ( SELECT 1\n   FROM public.check_intake_items c\n  WHERE ((c.id = check_stakeholders.check_intake_item_id) AND (c.tenant_id = check_stakeholders.tenant_id)))) AND (added_via = 'manual'::text))";
const MEMBER_STAKEHOLDER_SHORT = Object.freeze({
  [STAKEHOLDER_GRANT_TABLE]: 'check_stakeholders',
  [PARTNER_STAKEHOLDER_REMOVALS_TABLE]: 'check_partner_stakeholder_removals',
});
/** The two policies each table has before SQL 79. */
export const MEMBER_STAKEHOLDER_REVIEWED_POLICIES = Object.freeze(Object.fromEntries(MEMBER_STAKEHOLDER_TABLES.map((table) => [table, Object.freeze([
  reviewedPolicy(`aws_select_${MEMBER_STAKEHOLDER_SHORT[table]}`, 'SELECT', STAKEHOLDER_SELECT_EXPR, null),
  reviewedPolicy(`aws_write_${MEMBER_STAKEHOLDER_SHORT[table]}`, 'ALL', STAKEHOLDER_WRITE_EXPR, STAKEHOLDER_WRITE_EXPR),
])])));
/** The four policies SQL 79 adds, by table. */
export const MEMBER_STAKEHOLDER_NEW_POLICIES = Object.freeze(Object.fromEntries(MEMBER_STAKEHOLDER_TABLES.map((table) => [table, Object.freeze([
  reviewedPolicy(`aws_member_insert_${MEMBER_STAKEHOLDER_SHORT[table]}`, 'INSERT', null,
    table === STAKEHOLDER_GRANT_TABLE ? MEMBER_STAKEHOLDER_LINK_INSERT_EXPR : MEMBER_STAKEHOLDER_MEMBER_EXPR),
  reviewedPolicy(`aws_member_delete_${MEMBER_STAKEHOLDER_SHORT[table]}`, 'DELETE', MEMBER_STAKEHOLDER_MEMBER_EXPR, null),
])])));
const memberStakeholderState = (withNew) => ({
  tables: Object.fromEntries(MEMBER_STAKEHOLDER_TABLES.map((table) => [table, {
    present: true,
    rls_enabled: true,
    rls_forced: false,
    owner_is_executor: true,
    policies: [...MEMBER_STAKEHOLDER_REVIEWED_POLICIES[table], ...(withNew ? MEMBER_STAKEHOLDER_NEW_POLICIES[table] : [])],
  }])),
  functions: { ...MEMBER_STAKEHOLDER_FUNCTION_SHA256 },
});
export const MEMBER_STAKEHOLDER_PRE_STATE = Object.freeze(memberStakeholderState(false));
export const MEMBER_STAKEHOLDER_APPLIED_STATE = Object.freeze(memberStakeholderState(true));
export const AUTHORIZED_SQL79_MEMBER_STAKEHOLDER_WRITES = Object.freeze({
  filename: 'aws/workflows/sql/79_member_stakeholder_writes.sql',
  migration_id: '79_member_stakeholder_writes',
  // The commit that authored the current file bytes. Re-pin if the branch is
  // rebased or squashed before it reaches main.
  commit: '41a3231a211fda0d0bde8a8346e0496e0d7d43c6',
  source_sha256: '87556017ffbb97625af328c55cc468f1938566ad5760eac883375c187c1d1231',
  // Code-derived: sha256(memberStakeholderWritesStateText(MEMBER_STAKEHOLDER_PRE_STATE)),
  // the state SQL 12/24/77/78 leave. A staging read-live run should confirm it before apply.
  expected_live_definition_sha256: 'd9bc8921d75864abe9af5bf404f237fb561bc2c1cad21339e7f60decd0a6f0a4',
  // Code-derived: sha256(memberStakeholderWritesStateText(MEMBER_STAKEHOLDER_APPLIED_STATE)),
  // re-derived from the real catalog by aws/tests/sql79-member-stakeholder-writes-executor.test.mjs.
  intended_replacement_sha256: '878d6441902edf8050b01daf25b2d43a01bdfde62d17490550c4d7217a5baba7',
  table: STAKEHOLDER_GRANT_TABLE,
  tables: MEMBER_STAKEHOLDER_TABLES,
});

// SQL 80 CREATE OR REPLACEs the SQL 38 SECURITY DEFINER function
// public.aws_save_checkalt_tenant_auto_deposit(uuid, jsonb) so tenant
// owner/admin/manager/operator (not viewer) can save auto_approve_enabled and
// auto_approve_max_cents, and replaces its comment. Its REVOKE/GRANT lines
// restate SQL 38's EXECUTE grants, so the function ACL must not change. The
// "definition" is the canonical state text of the function: present, how many
// functions carry its name (any schema; no overloads), the sha256 of
// pg_get_functiondef, SECURITY DEFINER, proconfig, whether the executor role
// owns it, the sha256 of its comment and every non-owner ACL entry.
export const CHECKALT_AUTO_DEPOSIT_FUNCTION = 'public.aws_save_checkalt_tenant_auto_deposit(uuid, jsonb)';
export const CHECKALT_AUTO_DEPOSIT_FUNCTION_NAME = 'aws_save_checkalt_tenant_auto_deposit';
export const CHECKALT_AUTO_DEPOSIT_TABLE = 'public.checkalt_tenant_accounts';
export const CHECKALT_AUTO_DEPOSIT_SQL38_FILE = 'aws/rls/sql/38_checkalt_auto_deposit_persist.sql';
export const CHECKALT_AUTO_DEPOSIT_CONFIG = Object.freeze(['search_path=public', 'row_security=off']);
export const CHECKALT_AUTO_DEPOSIT_GRANTEES = Object.freeze(['authenticated', 'checksops']);
// sha256(pg_get_functiondef) and sha256(obj_description) on PostgreSQL 16 of
// the SQL 38 and SQL 80 files, re-derived by
// aws/tests/sql80-checkalt-member-auto-deposit-executor.test.mjs.
export const CHECKALT_AUTO_DEPOSIT_DEFINITION_SHA256 = Object.freeze({
  sql38: 'b7989db70a0376b9ef7957fd8c6e6a47d8ac64155715eb662a300f91b5636e37',
  sql80: '97c5bddc1ada170530fc7da9fe2cd4e3998a037571dd71d0dbe1a89bf03ab9c5',
});
export const CHECKALT_AUTO_DEPOSIT_COMMENT_SHA256 = Object.freeze({
  sql38: 'fc9384c2a1152af8424d2b5f57dab894bcf74ef2466587779374fbb6ce83d47c',
  sql80: '05ad30345f0fb94b446bb6238e01c99fbecdcd3d53cf60fcfa36ba3fe45d9520',
});
/**
 * `state` is { exists, overload_count, definition_sha256, security_definer,
 * config: text[], owner_is_executor, comment_sha256, acl: [{grantee,
 * privilege_type, is_grantable}] } (acl without the owner's own entries).
 */
export function checkaltAutoDepositStateText(state = {}) {
  const fn = CHECKALT_AUTO_DEPOSIT_FUNCTION;
  if (state?.exists !== true) {
    return [`function ${fn}: absent`, `functions named ${CHECKALT_AUTO_DEPOSIT_FUNCTION_NAME}: ${Number(state?.overload_count) || 0}`].join('\n');
  }
  const lines = [
    `function ${fn}: present`,
    `functions named ${CHECKALT_AUTO_DEPOSIT_FUNCTION_NAME}: ${Number(state.overload_count) || 0}`,
    `${fn} definition sha256 ${SHA256_HEX_RE.test(String(state.definition_sha256 || '')) ? state.definition_sha256 : 'unreadable'}`,
    `${fn} security definer: ${state.security_definer === true ? 'on' : 'off'}`,
    `${fn} config: ${(state.config || []).join(',') || '-'}`,
    `${fn} owner: ${state.owner_is_executor === true ? 'executor role' : 'another role'}`,
    `${fn} comment sha256 ${SHA256_HEX_RE.test(String(state.comment_sha256 || '')) ? state.comment_sha256 : 'none'}`,
  ];
  const acl = (state.acl || []).map((entry) => `${fn} acl ${entry.grantee} ${entry.privilege_type}${entry.is_grantable === true ? ' with grant option' : ''}`);
  return [...lines, ...acl.sort()].join('\n');
}
const checkaltAutoDepositState = (version) => ({
  exists: true,
  overload_count: 1,
  definition_sha256: CHECKALT_AUTO_DEPOSIT_DEFINITION_SHA256[version],
  security_definer: true,
  config: [...CHECKALT_AUTO_DEPOSIT_CONFIG],
  owner_is_executor: true,
  comment_sha256: CHECKALT_AUTO_DEPOSIT_COMMENT_SHA256[version],
  acl: CHECKALT_AUTO_DEPOSIT_GRANTEES.map((grantee) => ({ grantee, privilege_type: 'EXECUTE', is_grantable: false })),
});
/** What SQL 38 leaves (EXECUTE for checksops and authenticated only, no PUBLIC). */
export const CHECKALT_AUTO_DEPOSIT_PRE_STATE = Object.freeze(checkaltAutoDepositState('sql38'));
/** What SQL 80 leaves: only the definition and the comment differ. */
export const CHECKALT_AUTO_DEPOSIT_APPLIED_STATE = Object.freeze(checkaltAutoDepositState('sql80'));
export const AUTHORIZED_SQL80_CHECKALT_MEMBER_AUTO_DEPOSIT = Object.freeze({
  filename: 'aws/workflows/sql/80_checkalt_member_auto_deposit.sql',
  migration_id: '80_checkalt_member_auto_deposit',
  // The commit that authored the current file bytes (merged in PR #957).
  commit: '4a7c1053f5f766eaf600e68427d72fbbdc701032',
  source_sha256: '3ca77bf4d3bfe0d09645bec2d8bf86517f60a0804935fe6aff68a61f92747352',
  // Code-derived: sha256(checkaltAutoDepositStateText(CHECKALT_AUTO_DEPOSIT_PRE_STATE)),
  // the state SQL 38 leaves. A staging read-live run should confirm it before apply.
  expected_live_definition_sha256: '3ef657f48750ee96813e7d718ffa10314a71f660560dbc20bc41687c79770847',
  // Code-derived: sha256(checkaltAutoDepositStateText(CHECKALT_AUTO_DEPOSIT_APPLIED_STATE)),
  // re-derived from the real catalog by aws/tests/sql80-checkalt-member-auto-deposit-executor.test.mjs.
  intended_replacement_sha256: '5ad9a81cfc01ba8affc165b42986c1a6e7ce87c5f61df6a5ebcac293e00fa0db',
  function_identity: CHECKALT_AUTO_DEPOSIT_FUNCTION,
  table: CHECKALT_AUTO_DEPOSIT_TABLE,
});

// SQL 81 creates the SECURITY DEFINER function
// public.aws_register_checkalt_tenant_account(uuid, jsonb), the platform-owner
// -only writer of a tenant's production Check Alt depositor identity, its
// comment, REVOKE ALL ... FROM PUBLIC and GRANT EXECUTE ... TO checksops,
// authenticated. The function does not exist before (pre-state: absent, no
// function of that name in any schema). The state text has the same shape as
// SQL 80's: present, how many functions carry its name (any schema), the
// sha256 of pg_get_functiondef, SECURITY DEFINER, proconfig, whether the
// executor role owns it, the sha256 of its comment and every non-owner ACL entry.
export const CHECKALT_REGISTER_FUNCTION = 'public.aws_register_checkalt_tenant_account(uuid, jsonb)';
export const CHECKALT_REGISTER_FUNCTION_NAME = 'aws_register_checkalt_tenant_account';
export const CHECKALT_REGISTER_TABLE = 'public.checkalt_tenant_accounts';
export const CHECKALT_REGISTER_CONFIG = Object.freeze(['search_path=public', 'row_security=off']);
export const CHECKALT_REGISTER_GRANTEES = Object.freeze(['authenticated', 'checksops']);
// Columns the function body writes or returns; ON CONFLICT (tenant_id) also needs a unique tenant_id.
export const CHECKALT_REGISTER_COLUMNS = Object.freeze([
  'tenant_id', 'sso_user_id', 'deposit_account_number', 'first_name', 'last_name', 'email',
  'enabled', 'registered_at', 'last_register_payload', 'updated_at',
]);
// sha256(pg_get_functiondef) and sha256(obj_description) on PostgreSQL 16 of the
// SQL 81 file, re-derived by aws/tests/sql81-checkalt-depositor-register-executor.test.mjs.
export const CHECKALT_REGISTER_DEFINITION_SHA256 = Object.freeze({
  sql81: 'd1f781edb9e8665748da96b28a8afca54279fa43cf603c526f4200524d104a78',
});
export const CHECKALT_REGISTER_COMMENT_SHA256 = Object.freeze({
  sql81: 'e48465b4e9badfe5435ffcfc7162770b95746954b95c71eb9a9e304570bc435b',
});
/** Same `state` shape as checkaltAutoDepositStateText. */
export function checkaltRegisterStateText(state = {}) {
  const fn = CHECKALT_REGISTER_FUNCTION;
  if (state?.exists !== true) {
    return [`function ${fn}: absent`, `functions named ${CHECKALT_REGISTER_FUNCTION_NAME}: ${Number(state?.overload_count) || 0}`].join('\n');
  }
  const lines = [
    `function ${fn}: present`,
    `functions named ${CHECKALT_REGISTER_FUNCTION_NAME}: ${Number(state.overload_count) || 0}`,
    `${fn} definition sha256 ${SHA256_HEX_RE.test(String(state.definition_sha256 || '')) ? state.definition_sha256 : 'unreadable'}`,
    `${fn} security definer: ${state.security_definer === true ? 'on' : 'off'}`,
    `${fn} config: ${(state.config || []).join(',') || '-'}`,
    `${fn} owner: ${state.owner_is_executor === true ? 'executor role' : 'another role'}`,
    `${fn} comment sha256 ${SHA256_HEX_RE.test(String(state.comment_sha256 || '')) ? state.comment_sha256 : 'none'}`,
  ];
  const acl = (state.acl || []).map((entry) => `${fn} acl ${entry.grantee} ${entry.privilege_type}${entry.is_grantable === true ? ' with grant option' : ''}`);
  return [...lines, ...acl.sort()].join('\n');
}
/** Before SQL 81: no function of that name in any schema. */
export const CHECKALT_REGISTER_PRE_STATE = Object.freeze({ exists: false, overload_count: 0 });
/** What SQL 81 leaves: the reviewed function, EXECUTE for checksops and authenticated only (no PUBLIC). */
export const CHECKALT_REGISTER_APPLIED_STATE = Object.freeze({
  exists: true,
  overload_count: 1,
  definition_sha256: CHECKALT_REGISTER_DEFINITION_SHA256.sql81,
  security_definer: true,
  config: [...CHECKALT_REGISTER_CONFIG],
  owner_is_executor: true,
  comment_sha256: CHECKALT_REGISTER_COMMENT_SHA256.sql81,
  acl: CHECKALT_REGISTER_GRANTEES.map((grantee) => ({ grantee, privilege_type: 'EXECUTE', is_grantable: false })),
});
export const AUTHORIZED_SQL81_CHECKALT_PRODUCTION_REGISTER = Object.freeze({
  filename: 'aws/workflows/sql/81_checkalt_production_register.sql',
  migration_id: '81_checkalt_production_register',
  // The commit that authored the current file bytes (PR #972).
  commit: 'e13efe6632753d3a50e4c37cd6162fb9a175a586',
  source_sha256: '88aafdacf83ea382e4b2f0c56da8d8c2048d36773ada18c49874e807cdbd8fbe',
  // Code-derived: sha256(checkaltRegisterStateText(CHECKALT_REGISTER_PRE_STATE)), the
  // function absent. A staging read-live run should confirm it before apply.
  expected_live_definition_sha256: 'e12fdf2fe609d474a9cc215c018cce922cc2a63edfd18f7b5988ce21d1903f37',
  // Code-derived: sha256(checkaltRegisterStateText(CHECKALT_REGISTER_APPLIED_STATE)),
  // re-derived from the real catalog by aws/tests/sql81-checkalt-depositor-register-executor.test.mjs.
  intended_replacement_sha256: '36623ccebd920a9c6316da7f787ad99126e474656877e01b5854e099ce661225',
  function_identity: CHECKALT_REGISTER_FUNCTION,
  table: CHECKALT_REGISTER_TABLE,
});

// SQL 82 (aws/workflows/sql/82_homeowner_ledger_view.sql) CREATE OR REPLACEs the
// SECURITY DEFINER public.aws_public_homeowner_ledger_by_token(text); SQL 83
// (aws/workflows/sql/83_homeowner_signing_capabilities.sql) CREATE OR REPLACEs three
// sibling SECURITY DEFINER doorways. Each REVOKEs ALL FROM PUBLIC and authenticated
// and GRANTs EXECUTE TO checksops only. SQL 83 does not depend on SQL 82; the
// reviewed order is 82 then 83 (not enforced: the SQL 81 template has none).
//
// Staging already carries the Cursor branch's SQL 73 ledger view (and possibly
// SQL 74 functions with the same names), production something else, so neither
// pre-state is code-derived: expected_live_definition_sha256 stays null until a
// read-live / --inspect has recorded it in a reviewed pin change, and apply refuses
// until then. The state text has, per function in the order below: present or
// absent, how many functions carry its name (any schema), and when present its
// arguments, result type, the sha256 of pg_get_functiondef, SECURITY DEFINER,
// proconfig, whether the executor role owns it and every non-owner ACL entry.
export const HOMEOWNER_EXECUTE_GRANTEES = Object.freeze(['checksops']);
// Non-owner function ACL entries the files' REVOKE ALL ... FROM PUBLIC / authenticated
// and GRANT ... TO checksops fully replace. Any other entry would survive the apply.
export const HOMEOWNER_REPLACEABLE_ACL_ENTRIES = Object.freeze(['PUBLIC EXECUTE', 'authenticated EXECUTE', 'checksops EXECUTE']);
// Tables whose RLS / FORCE RLS the inspect reports for either migration.
export const HOMEOWNER_RLS_TABLES = Object.freeze([
  'homeowner_ledger_tokens', 'check_endorsements', 'signature_requests', 'signature_signers', 'check_intake_items', 'claims',
]);
// Status CHECK constraints and aggregate status counts the inspect reports.
export const HOMEOWNER_STATUS_TABLES = Object.freeze(['check_endorsements', 'signature_signers', 'signature_requests']);
// Cursor's legacy re-mint doorway: reported only, never dropped by SQL 82 or 83.
export const HOMEOWNER_LEGACY_FUNCTION_NAME = 'aws_public_homeowner_ledger_remint_signer';
// The raw endorsement-link pattern of Cursor SQL 73's ledger view.
export const HOMEOWNER_RAW_ENDORSE_LINK_RE = /'\/endorse\?token='\s*\|\|/;

const homeownerFunction = (name, args, argNames, rowSecurityOff) => Object.freeze({
  name,
  identity: `public.${name}(${args.map((arg) => arg.split(' ')[1]).join(', ')})`,
  arguments: args.join(', '),
  arg_names: Object.freeze([...argNames]),
  config: Object.freeze(rowSecurityOff ? ['search_path=public', 'row_security=off'] : ['search_path=public']),
});

/**
 * The functions each file creates and the columns its bodies read or write
 * (table -> columns), so the inspect can show what a live schema lacks. PL/pgSQL
 * resolves columns only at call time, so CREATE OR REPLACE succeeds without them.
 */
export const HOMEOWNER_MIGRATIONS = Object.freeze({
  sql82: Object.freeze({
    key: 'sql82',
    label: 'SQL 82',
    row_security_off: false,
    functions: Object.freeze([
      homeownerFunction('aws_public_homeowner_ledger_by_token', ['p_token text'], ['p_token'], false),
    ]),
    columns: Object.freeze({
      homeowner_ledger_tokens: Object.freeze(['id', 'tenant_id', 'claim_id', 'token', 'homeowner_email', 'homeowner_name', 'revoked_at', 'expires_at', 'last_viewed_at']),
      claims: Object.freeze(['id', 'org_id', 'claim_number', 'policyholder_address', 'loss_type', 'status', 'created_at']),
      check_intake_items: Object.freeze(['id', 'tenant_id', 'claim_id', 'amount', 'check_stage', 'check_number']),
      homeowner_ledger_events: Object.freeze(['id', 'tenant_id', 'claim_id', 'check_id', 'event_type', 'occurred_at', 'amount', 'actor_label', 'payload_json']),
      homeowner_ledger_check_uploads: Object.freeze(['token_id']),
      check_endorsements: Object.freeze(['check_id', 'tenant_id', 'payee_name', 'payee_type', 'status', 'contact_email', 'signed_at', 'request_sent_at', 'created_at']),
      disbursement_batches: Object.freeze(['id', 'tenant_id', 'check_intake_item_id']),
      disbursement_splits: Object.freeze(['batch_id', 'tenant_id', 'amount', 'status']),
      claim_disbursements: Object.freeze(['claim_id', 'amount', 'status']),
    }),
  }),
  sql83: Object.freeze({
    key: 'sql83',
    label: 'SQL 83',
    row_security_off: true,
    functions: Object.freeze([
      homeownerFunction('aws_public_homeowner_ledger_endorse_capability', ['p_token text', 'p_endorsement_id uuid'], ['p_token', 'p_endorsement_id'], true),
      homeownerFunction('aws_public_homeowner_pending_signatures', ['p_token text'], ['p_token'], true),
      homeownerFunction('aws_public_homeowner_document_sign_capability', ['p_token text', 'p_signer_id uuid'], ['p_token', 'p_signer_id'], true),
    ]),
    columns: Object.freeze({
      homeowner_ledger_tokens: Object.freeze(['token', 'tenant_id', 'claim_id', 'homeowner_email', 'homeowner_name', 'revoked_at', 'expires_at']),
      claims: Object.freeze(['id', 'org_id']),
      check_intake_items: Object.freeze(['id', 'tenant_id', 'claim_id']),
      homeowner_ledger_events: Object.freeze(['tenant_id', 'claim_id']),
      check_endorsements: Object.freeze(['id', 'check_id', 'tenant_id', 'payee_name', 'payee_type', 'status', 'token', 'contact_email', 'signed_at', 'created_at']),
      signature_requests: Object.freeze(['id', 'claim_id', 'check_intake_item_id', 'document_name', 'status', 'sent_at', 'completed_at', 'created_at']),
      signature_signers: Object.freeze(['id', 'signature_request_id', 'signer_name', 'signer_email', 'signer_type', 'signing_order', 'status', 'signed_at', 'access_token', 'expires_at']),
    }),
  }),
});

// sha256(pg_get_functiondef) on PostgreSQL 16 of each function the files create,
// re-derived from the real catalog by aws/tests/sql82-sql83-homeowner-executor.test.mjs.
export const HOMEOWNER_DEFINITION_SHA256 = Object.freeze({
  'public.aws_public_homeowner_ledger_by_token(text)': '962de3a55ffccf39baf5ac5274e50df4f137dcef0b4b9f7bdd78bf72fe355ec3',
  'public.aws_public_homeowner_ledger_endorse_capability(text, uuid)': '066754e61334f2f988a9e5ac28fd06f840bc28cb3890a5d961c1a20d50cccbe7',
  'public.aws_public_homeowner_pending_signatures(text)': '3b632929f4b72e168ef4b42951d6845d5dbb751fa8ced92860697dda782fc5cb',
  'public.aws_public_homeowner_document_sign_capability(text, uuid)': 'a45f3bfcab4f6a8a686a2e1374b50dda5fcf28731ec18bbf935ef4839c221786',
});

/** `states[identity]` as readHomeownerState builds it; one block per function, in file order. */
export function homeownerStateText(key, states = {}) {
  const spec = HOMEOWNER_MIGRATIONS[key];
  if (!spec) return null;
  const lines = [`migration ${key}`];
  for (const fn of spec.functions) {
    const state = states[fn.identity] || {};
    const id = fn.identity;
    if (state.exists !== true) {
      lines.push(`function ${id}: absent`, `functions named ${fn.name}: ${Number(state.overload_count) || 0}`);
      continue;
    }
    lines.push(
      `function ${id}: present`,
      `functions named ${fn.name}: ${Number(state.overload_count) || 0}`,
      `${id} arguments: ${String(state.arguments ?? '')}`,
      `${id} result: ${String(state.result ?? '')}`,
      `${id} definition sha256 ${SHA256_HEX_RE.test(String(state.definition_sha256 || '')) ? state.definition_sha256 : 'unreadable'}`,
      `${id} security definer: ${state.security_definer === true ? 'on' : 'off'}`,
      `${id} config: ${(state.config || []).join(',') || '-'}`,
      `${id} owner: ${state.owner_is_executor === true ? 'executor role' : 'another role'}`,
      ...(state.acl || []).map((entry) => `${id} acl ${entry.grantee} ${entry.privilege_type}${entry.is_grantable === true ? ' with grant option' : ''}`).sort(),
    );
  }
  return lines.join('\n');
}

/** What each file leaves: the reviewed functions, owned by the executor role, EXECUTE for checksops only. */
export function homeownerAppliedStates(key) {
  const spec = HOMEOWNER_MIGRATIONS[key];
  return Object.fromEntries(spec.functions.map((fn) => [fn.identity, {
    exists: true,
    overload_count: 1,
    arguments: fn.arguments,
    result: 'jsonb',
    definition_sha256: HOMEOWNER_DEFINITION_SHA256[fn.identity],
    security_definer: true,
    config: [...fn.config],
    owner_is_executor: true,
    acl: HOMEOWNER_EXECUTE_GRANTEES.map((grantee) => ({ grantee, privilege_type: 'EXECUTE', is_grantable: false })),
  }]));
}

export const AUTHORIZED_SQL82_HOMEOWNER_LEDGER_VIEW = Object.freeze({
  filename: 'aws/workflows/sql/82_homeowner_ledger_view.sql',
  migration_id: '82_homeowner_ledger_view',
  migration: 'sql82',
  // The commit that authored the current file bytes (PR #989).
  commit: '4b1fe50d1f2654f7f4ea82366eff5bbd1a067621',
  source_sha256: '1db68ee9aee1c91c146e7f70c39bef7cc015eb38f6f436bfdfd0bc49f360a934',
  // Recorded, not code-derived: live_definition_sha256 from the guarded staging SQL
  // executor read-live of sql82-homeowner-ledger-view, run 48 (job 116757174929),
  // 2026-10-16. Staging carries Cursor SQL 73's ledger view (raw_endorse_token_link
  // true); precondition_failures [], row_security_off_supported true,
  // owner_is_executor true, non-owner ACL checksops EXECUTE only.
  expected_live_definition_sha256: '452f8f3d2411e0c3772fdf92c14e1b85785823dcb8d6567d01f1908dc9a8d783',
  // Code-derived: sha256(homeownerStateText('sql82', homeownerAppliedStates('sql82'))),
  // re-derived from the real catalog by aws/tests/sql82-sql83-homeowner-executor.test.mjs.
  intended_replacement_sha256: '04e41eedb372334169feb32bc65991a3ce99558b84e91b27e22a6501be641e37',
  function_identities: Object.freeze(HOMEOWNER_MIGRATIONS.sql82.functions.map((fn) => fn.identity)),
});
export const AUTHORIZED_SQL83_HOMEOWNER_SIGNING_CAPABILITIES = Object.freeze({
  filename: 'aws/workflows/sql/83_homeowner_signing_capabilities.sql',
  migration_id: '83_homeowner_signing_capabilities',
  migration: 'sql83',
  // The commit that authored the current file bytes (PR #989).
  commit: '4b1fe50d1f2654f7f4ea82366eff5bbd1a067621',
  source_sha256: '8443a3e7b2c1f7a61d621e2e5b7fb3dcd94beb769fb16c2d2b49f867aa5149af',
  // Recorded, not code-derived: live_definition_sha256 from the guarded staging SQL
  // executor read-live of sql83-homeowner-signing-capabilities, run 49
  // (job 116757504435), 2026-10-16. Staging carries the three functions from Cursor
  // SQL 74; precondition_failures [], row_security_off_supported true,
  // owner_is_executor true, non-owner ACL checksops EXECUTE only.
  expected_live_definition_sha256: 'e85f64fa17ff2146d1aa3a603c83580c8c369dd2b49d252dfc8fd45453f4a21f',
  // Code-derived: sha256(homeownerStateText('sql83', homeownerAppliedStates('sql83'))).
  intended_replacement_sha256: '78da421900f4e3d0af7110ee2b1a47f1498599a59a6dfa07953c59ad56b27163',
  function_identities: Object.freeze(HOMEOWNER_MIGRATIONS.sql83.functions.map((fn) => fn.identity)),
});

// SQL 84 (aws/workflows/sql/84_mortgage_return_to_queue.sql), SQL 85
// (aws/workflows/sql/85_mortgage_compensation_adjust.sql) and SQL 86
// (aws/workflows/sql/86_mortgage_compensation_owner_only.sql): Mortgage Ops Return
// to Queue, compensation Adjust and the platform-owner-only compensation helper, all
// forward migrations on top of the Cursor SQL 47 compensation ledger. Independent of
// each other (no predecessor check); the reviewed order is 84, 85, 86.
//
// Neither staging's nor production's pre-state is code-derived (staging may carry
// Cursor SQL 48 / SQL 49 bodies of the same names, production may lack SQL 47), so
// expected_live_definition_sha256 stays null until a read-live / --inspect has
// recorded it in a reviewed pin change, and apply refuses until then. The state text
// (mortgageStateText) is environment-independent: per function present or absent,
// how many functions carry its name, and when present its arguments, result,
// definition sha256, SECURITY DEFINER, proconfig, whether the executor role owns it
// and its non-owner ACL entries; plus each migration's own tables, columns, indexes
// and constraints (never owner names, never row data).
export const MORTGAGE_TARGET_CONFIG = Object.freeze(['search_path=public', 'row_security=off']);
// Non-owner function ACL entries a file's REVOKE ALL ... FROM PUBLIC (and, for SQL 86's
// earn function, FROM checksops / authenticated) fully replaces.
export const MORTGAGE_REPLACEABLE_ACL_ENTRIES = Object.freeze(['PUBLIC EXECUTE', 'authenticated EXECUTE', 'checksops EXECUTE']);
// SQL 84's GATE 0: an existing per-check unique index on check_billing_events counts
// only with exactly one of these predicates (PostgreSQL's normalized text).
export const MORTGAGE_PER_CHECK_PREDICATES = Object.freeze({
  staging: "((event_type = ANY (ARRAY['mortgage_ops_initial'::text, 'mortgage_ops_additional_check'::text])) AND (check_intake_item_id IS NOT NULL))",
  fallback: "((event_type = ANY (ARRAY['mortgage_ops_initial'::text, 'mortgage_ops_additional_check'::text])) AND (status IS DISTINCT FROM 'voided'::text) AND (check_intake_item_id IS NOT NULL))",
});
export const MORTGAGE_FALLBACK_INDEX = 'check_billing_events_one_mortgage_ops_per_check';
export const MORTGAGE_AUDIT_TABLE = 'mortgage_ops_request_audit';

const mortgageFunction = ({
  name, key = name, args, argNames = null, result, language = 'plpgsql', volatility = null, retset = false, config = MORTGAGE_TARGET_CONFIG,
  role = 'target', grantees = null,
}) => Object.freeze({
  name,
  // The report key (unique per migration; SQL 85's two signatures share a name).
  key,
  identity: `public.${name}(${args.map((arg) => arg.split(' ')[1]).join(', ')})`,
  arguments: args.join(', '),
  // proargnames: the parameters, then (RETURNS TABLE) the output columns.
  arg_names: Object.freeze(argNames || args.map((arg) => arg.split(' ')[0])),
  result,
  language,
  volatility,
  retset,
  config: Object.freeze([...config]),
  // target: CREATE OR REPLACEd by the file; dropped: DROPped by it; acl_only: only its
  // ACL is replaced; referenced: read (owner) only.
  role,
  // Non-owner EXECUTE grantees after the apply (null: the file does not set the ACL).
  grantees: grantees ? Object.freeze([...grantees]) : null,
});

const SQL47_REQUIRED = (extra = []) => Object.freeze([
  'public.mortgage_agent_compensation_entries',
  'public.mortgage_agent_compensation_exclusions',
  'public.mortgage_agent_compensation_audit',
  ...extra,
]);

/**
 * The objects each file needs (its own sql47_prerequisite_missing list, plus the
 * roles), the functions it touches and the columns its bodies read (table ->
 * columns), so the inspect can show what a live schema lacks.
 */
export const MORTGAGE_MIGRATIONS = Object.freeze({
  sql84: Object.freeze({
    key: 'sql84',
    label: 'SQL 84',
    prerequisites: Object.freeze([
      ...SQL47_REQUIRED(['public.mortgage_handling_requests', 'public.check_billing_events']),
      'public.is_platform_owner()',
      'auth.uid()',
      'role checksops',
      'role authenticated',
    ]),
    functions: Object.freeze([
      mortgageFunction({
        name: 'return_mortgage_handling_request_to_queue',
        args: ['p_request_id uuid', 'p_reason text'],
        result: 'public.mortgage_handling_requests',
        grantees: ['authenticated', 'checksops'],
      }),
    ]),
    columns: Object.freeze({
      mortgage_handling_requests: Object.freeze(['id', 'tenant_id', 'check_intake_item_id', 'claim_id', 'status', 'assigned_employee_id', 'accepted_at', 'completed_at', 'updated_at']),
      check_billing_events: Object.freeze(['id', 'tenant_id', 'check_intake_item_id', 'event_type', 'status', 'created_at']),
      mortgage_agent_compensation_exclusions: Object.freeze(['mortgage_request_id']),
      mortgage_agent_compensation_entries: Object.freeze(['mortgage_request_id', 'parent_entry_id', 'status']),
      mortgage_agent_compensation_audit: Object.freeze(['actor_id', 'action', 'payload']),
    }),
    // Relations the file creates (skipped by the unrelated-catalog snapshot).
    new_relations: Object.freeze([`public.${MORTGAGE_AUDIT_TABLE}`, `public.${MORTGAGE_FALLBACK_INDEX}`]),
    altered_tables: Object.freeze([]),
  }),
  sql85: Object.freeze({
    key: 'sql85',
    label: 'SQL 85',
    prerequisites: Object.freeze([
      ...SQL47_REQUIRED(['public.mortgage_agent_compensation_batches', 'public.user_roles']),
      'public.is_platform_owner()',
      'public.aws_is_active_mortgage_agent(uuid)',
      'auth.uid()',
      'role checksops',
      'role authenticated',
    ]),
    functions: Object.freeze([
      mortgageFunction({
        name: 'adjust_mortgage_agent_compensation',
        args: ['p_parent_entry_id uuid', 'p_amount_cents integer', 'p_reason text', 'p_counterparty_agent_id uuid DEFAULT NULL::uuid', 'p_pay_period text DEFAULT NULL::text', 'p_idempotency_key text DEFAULT NULL::text'],
        result: 'jsonb',
        grantees: ['authenticated', 'checksops'],
      }),
      // The Cursor SQL 49 (and first SQL 85) five-argument body, which the file drops.
      mortgageFunction({
        name: 'adjust_mortgage_agent_compensation',
        key: 'adjust_mortgage_agent_compensation_five_arg',
        args: ['p_parent_entry_id uuid', 'p_amount_cents integer', 'p_reason text', 'p_counterparty_agent_id uuid DEFAULT NULL::uuid', 'p_pay_period text DEFAULT NULL::text'],
        result: 'jsonb',
        role: 'dropped',
      }),
    ]),
    columns: Object.freeze({
      mortgage_agent_compensation_entries: Object.freeze(['id', 'agent_user_id', 'mortgage_request_id', 'check_intake_item_id', 'claim_id', 'tenant_id', 'classification', 'amount_cents', 'tenant_billing_event_id', 'tenant_billing_event_type', 'tenant_billing_amount_cents', 'accepted_at', 'completed_at', 'earned_at', 'pay_period', 'status', 'parent_entry_id']),
      mortgage_agent_compensation_batches: Object.freeze(['id', 'pay_period', 'agent_user_id', 'action', 'note', 'created_by']),
      mortgage_agent_compensation_audit: Object.freeze(['entry_id', 'batch_id', 'actor_id', 'action', 'from_status', 'to_status', 'payload']),
      mortgage_agent_compensation_exclusions: Object.freeze(['mortgage_request_id']),
    }),
    new_relations: Object.freeze([
      'public.mortgage_agent_compensation_entries_parent_idx',
      'public.mortgage_agent_compensation_batches_adjust_idem_uidx',
    ]),
    // Tables the file ALTERs: the unrelated snapshot skips them whole and re-reads
    // everything about them except the reviewed changes.
    altered_tables: Object.freeze(['public.mortgage_agent_compensation_entries', 'public.mortgage_agent_compensation_batches']),
    added_columns: Object.freeze({
      'public.mortgage_agent_compensation_entries': 'adjustment_reason',
      'public.mortgage_agent_compensation_batches': 'idempotency_key',
    }),
    replaced_constraints: Object.freeze(['public.mortgage_agent_compensation_batches.mortgage_agent_compensation_batches_action_check']),
  }),
  sql86: Object.freeze({
    key: 'sql86',
    label: 'SQL 86',
    prerequisites: Object.freeze([
      'public.mortgage_agent_compensation_entries',
      'public.aws_can_admin_mortgage_agent_compensation()',
      'public.earn_mortgage_agent_compensation(uuid)',
      'public.tg_earn_mortgage_agent_compensation()',
      'public.mortgage_agent_compensation_reconciliation(text)',
      'role checksops',
      'role authenticated',
      'public.is_platform_owner()',
    ]),
    functions: Object.freeze([
      mortgageFunction({
        name: 'aws_can_admin_mortgage_agent_compensation',
        args: [],
        result: 'boolean',
        language: 'sql',
        volatility: 'STABLE',
      }),
      mortgageFunction({
        name: 'mortgage_agent_compensation_reconciliation',
        args: ['p_pay_period text DEFAULT NULL::text'],
        argNames: ['p_pay_period', 'anomaly_type', 'mortgage_request_id', 'compensation_entry_id', 'tenant_billing_event_id', 'detail'],
        result: 'TABLE(anomaly_type text, mortgage_request_id uuid, compensation_entry_id uuid, tenant_billing_event_id uuid, detail jsonb)',
        volatility: 'STABLE',
        retset: true,
      }),
      mortgageFunction({
        name: 'earn_mortgage_agent_compensation',
        args: ['p_request_id uuid'],
        result: 'public.mortgage_agent_compensation_entries',
        role: 'acl_only',
        grantees: [],
      }),
      mortgageFunction({
        name: 'tg_earn_mortgage_agent_compensation',
        args: [],
        result: 'trigger',
        role: 'referenced',
      }),
    ]),
    columns: Object.freeze({
      mortgage_handling_requests: Object.freeze(['id', 'status', 'completed_at', 'assigned_employee_id', 'accepted_at', 'check_intake_item_id']),
      mortgage_agent_compensation_exclusions: Object.freeze(['mortgage_request_id']),
      mortgage_agent_compensation_entries: Object.freeze(['id', 'parent_entry_id', 'status', 'pay_period', 'mortgage_request_id', 'tenant_billing_event_id', 'amount_cents', 'classification', 'tenant_billing_event_type', 'tenant_billing_amount_cents']),
      check_billing_events: Object.freeze(['id', 'check_intake_item_id', 'mortgage_request_id', 'event_type', 'unit_price_cents', 'status']),
    }),
    new_relations: Object.freeze([]),
    altered_tables: Object.freeze([]),
  }),
  // SQL 87 (aws/workflows/sql/87_resolve_check_case_tenant_scope.sql) is not a Mortgage
  // Ops migration; it reuses this engine because it has SQL 86's shape: one function
  // CREATE OR REPLACEd with its ACL left to the owner, behind an owner guard over the
  // SECURITY DEFINER trigger functions that call it.
  sql87: Object.freeze({
    key: 'sql87',
    label: 'SQL 87',
    prerequisites: Object.freeze([
      'public.check_cases',
      'public.claims',
      'public.check_intake_items',
      'public.loss_draft_tracking',
      'public.resolve_check_case(uuid, uuid, uuid, text, text, text, text)',
      'public.tg_check_intake_assign_case()',
      'public.tg_loss_draft_assign_case()',
      'role checksops',
      'role authenticated',
    ]),
    functions: Object.freeze([
      mortgageFunction({
        name: 'resolve_check_case',
        args: [
          '_tenant_id uuid',
          '_claim_id uuid DEFAULT NULL::uuid',
          '_external_claim_id uuid DEFAULT NULL::uuid',
          '_claim_number text DEFAULT NULL::text',
          '_insured_name text DEFAULT NULL::text',
          '_property_address text DEFAULT NULL::text',
          '_carrier_name text DEFAULT NULL::text',
        ],
        result: 'uuid',
        config: ['search_path=public'],
        grantees: [],
      }),
      mortgageFunction({ name: 'tg_check_intake_assign_case', args: [], result: 'trigger', config: ['search_path=public'], role: 'referenced' }),
      mortgageFunction({ name: 'tg_loss_draft_assign_case', args: [], result: 'trigger', config: ['search_path=public'], role: 'referenced' }),
    ]),
    columns: Object.freeze({
      check_cases: Object.freeze(['id', 'tenant_id', 'external_system', 'external_claim_id', 'claim_number', 'insured_name', 'insured_email', 'insured_phone', 'property_address', 'carrier_name', 'policy_number', 'mortgage_company_id', 'loan_number', 'loss_date']),
      claims: Object.freeze(['id', 'org_id', 'claim_number', 'policyholder_name', 'policyholder_email', 'policyholder_phone', 'policyholder_address', 'insurance_company', 'policy_number', 'mortgage_company_id', 'loan_number', 'loss_date']),
      check_intake_items: Object.freeze(['id', 'tenant_id', 'claim_id', 'case_id', 'freedom_claim_id', 'freedom_claim_number', 'detected_claim_number', 'payee_line', 'property_address', 'carrier_name']),
      loss_draft_tracking: Object.freeze(['case_id', 'claim_id', 'check_intake_item_id']),
    }),
    new_relations: Object.freeze([]),
    altered_tables: Object.freeze([]),
    // The function the referenced trigger functions must share an owner with; their
    // SECURITY DEFINER flag is part of the fingerprint (the revoke relies on it).
    owner_anchor: 'resolve_check_case',
    referenced_security_definer: true,
    // Non-owner ACL entries the file's revokes fully replace (Supabase's anon and
    // service_role included, where they exist).
    replaceable_acl: Object.freeze(['PUBLIC EXECUTE', 'anon EXECUTE', 'authenticated EXECUTE', 'checksops EXECUTE', 'service_role EXECUTE']),
    // The API roles whose EXECUTE the file revokes, and that the owner must not be or belong to.
    api_roles: Object.freeze(['checksops', 'authenticated', 'anon', 'service_role']),
  }),
  // SQL 88 (aws/workflows/sql/88_claim_id_assign_case_tenant_scope.sql), on the same
  // engine as SQL 87: the trigger function tg_claim_id_assign_case() CREATE OR REPLACEd
  // (links only a case of the row's tenant for a claim of that tenant) with EXECUTE left
  // to its owner, behind an owner guard over the SQL 87 case helper and the two other
  // SECURITY DEFINER case trigger functions. The inspect also counts (never lists) the
  // existing cross-tenant links (cross_tenant_links; report only, never a precondition).
  sql88: Object.freeze({
    key: 'sql88',
    label: 'SQL 88',
    prerequisites: Object.freeze([
      'public.check_cases',
      'public.claims',
      'public.check_intake_items',
      'public.homeowner_ledger_events',
      'public.homeowner_ledger_tokens',
      'public.homeowner_ledger_check_uploads',
      'public.mortgage_releases',
      'public.claim_check_mortgage_draws',
      'public.signature_requests',
      'public.tg_claim_id_assign_case()',
      'public.resolve_check_case(uuid, uuid, uuid, text, text, text, text)',
      'public.tg_check_intake_assign_case()',
      'public.tg_loss_draft_assign_case()',
      'role checksops',
      'role authenticated',
    ]),
    functions: Object.freeze([
      mortgageFunction({ name: 'tg_claim_id_assign_case', args: [], result: 'trigger', config: ['search_path=public'], grantees: [] }),
      mortgageFunction({
        name: 'resolve_check_case',
        args: [
          '_tenant_id uuid',
          '_claim_id uuid DEFAULT NULL::uuid',
          '_external_claim_id uuid DEFAULT NULL::uuid',
          '_claim_number text DEFAULT NULL::text',
          '_insured_name text DEFAULT NULL::text',
          '_property_address text DEFAULT NULL::text',
          '_carrier_name text DEFAULT NULL::text',
        ],
        result: 'uuid',
        config: ['search_path=public'],
        role: 'referenced',
      }),
      mortgageFunction({ name: 'tg_check_intake_assign_case', args: [], result: 'trigger', config: ['search_path=public'], role: 'referenced' }),
      mortgageFunction({ name: 'tg_loss_draft_assign_case', args: [], result: 'trigger', config: ['search_path=public'], role: 'referenced' }),
    ]),
    columns: Object.freeze({
      check_cases: Object.freeze(['id', 'tenant_id', 'external_system', 'external_claim_id']),
      claims: Object.freeze(['id', 'org_id']),
      check_intake_items: Object.freeze(['id', 'tenant_id', 'claim_id', 'case_id']),
      loss_draft_tracking: Object.freeze(['case_id', 'claim_id', 'check_intake_item_id']),
      homeowner_ledger_events: Object.freeze(['tenant_id', 'claim_id', 'case_id']),
      homeowner_ledger_tokens: Object.freeze(['tenant_id', 'claim_id', 'case_id']),
      homeowner_ledger_check_uploads: Object.freeze(['tenant_id', 'claim_id', 'case_id']),
      mortgage_releases: Object.freeze(['claim_id', 'case_id']),
      claim_check_mortgage_draws: Object.freeze(['claim_id', 'case_id']),
      signature_requests: Object.freeze(['claim_id', 'case_id']),
    }),
    new_relations: Object.freeze([]),
    altered_tables: Object.freeze([]),
    owner_anchor: 'tg_claim_id_assign_case',
    referenced_security_definer: true,
    replaceable_acl: Object.freeze(['PUBLIC EXECUTE', 'anon EXECUTE', 'authenticated EXECUTE', 'checksops EXECUTE', 'service_role EXECUTE']),
    api_roles: Object.freeze(['checksops', 'authenticated', 'anon', 'service_role']),
  }),
});

// sha256(pg_get_functiondef) on PostgreSQL 16 of each function the files create,
// re-derived from the real catalog by aws/tests/sql84-sql86-mortgage-executor.test.mjs
// (SQL 87's by aws/tests/sql87-resolve-check-case-executor.test.mjs, SQL 88's by
// aws/tests/sql88-claim-id-assign-case-executor.test.mjs).
export const MORTGAGE_DEFINITION_SHA256 = Object.freeze({
  'public.tg_claim_id_assign_case()': '93bd9cfab9d33aa18aaed94d67d99622b179e5ffbc27fdc320e98ac47b81f9ee',
  'public.resolve_check_case(uuid, uuid, uuid, text, text, text, text)': '687fecf6daec13618c2c0f371e9c249ac6d9423891612ab1976c1cee1f3bcec1',
  'public.return_mortgage_handling_request_to_queue(uuid, text)': '51069c48dcf0511a58dc50dcda0e03c798b4c6f2ec689461ae5d4e047534899f',
  'public.adjust_mortgage_agent_compensation(uuid, integer, text, uuid, text, text)': 'a8fa66f06698b523e222f8c14543d251a90122cbeeb43feefe906cce3db5ae8b',
  'public.aws_can_admin_mortgage_agent_compensation()': 'b5bc3c548704351bdf502befd5cd7eaafbcf8566687ebc2164bee0c030e1884d',
  'public.mortgage_agent_compensation_reconciliation(text)': '427f707262e9f57b4ba864f6e9a1492cc363b890e642bdfa89d5e406c654a344',
});
// The same for the bodies the files replace or drop, so the inspect can label them:
// Cursor SQL 48 / SQL 49 ('cursor_original') and SQL 47 ('ledger_original'). Report only.
export const MORTGAGE_KNOWN_DEFINITION_SHA256 = Object.freeze({
  'public.return_mortgage_handling_request_to_queue(uuid, text)': Object.freeze({ cursor_original: '9f6811a71033b22acf2add10a000c6d6154d756f3e6a6dc785e6ed63c4e5a114' }),
  'public.adjust_mortgage_agent_compensation(uuid, integer, text, uuid, text)': Object.freeze({ cursor_original: 'e05bce276d9c6969fd69055b853467a7ec3fd970800d47604bf1ca4b7e541fd9' }),
  'public.aws_can_admin_mortgage_agent_compensation()': Object.freeze({ ledger_original: 'ea033ce8511dff0858ca5dce65e690025488ecb36524e4140f85d6808e92386a' }),
  'public.mortgage_agent_compensation_reconciliation(text)': Object.freeze({ ledger_original: 'edd48e8286d99a9a848917cde0a0e3ec3f92e53775127012aa7e390006721c3a' }),
  'public.earn_mortgage_agent_compensation(uuid)': Object.freeze({ ledger_original: 'ffdc445e4d88011890887ab9b2c386cad29f006ecff316efff4a7c3f9740b293' }),
  'public.tg_earn_mortgage_agent_compensation()': Object.freeze({ ledger_original: 'ca557bd5473fca4154bc4ae10af94e491ecb1891eb966d38755ac93a8a583c18' }),
  // Supabase migration 20260826125804's bodies ('case_original').
  // SQL 88 also labels SQL 87's helper body ('tenant_scoped').
  'public.resolve_check_case(uuid, uuid, uuid, text, text, text, text)': Object.freeze({ case_original: '461d583bd6a5c741ab3bec9b54caf181df644b7fd3198e664869e9cd3aec74fa', tenant_scoped: '687fecf6daec13618c2c0f371e9c249ac6d9423891612ab1976c1cee1f3bcec1' }),
  'public.tg_claim_id_assign_case()': Object.freeze({ case_original: 'b03ce50dd044b85b837fb0f003098b5d2c5deabddf710ca1bb885e3e1e3f69e3' }),
  'public.tg_check_intake_assign_case()': Object.freeze({ case_original: 'dbe18e99d41c8635404b720f1341c6247e03cfecb2a202e6d60a56eb38f9feb6' }),
  'public.tg_loss_draft_assign_case()': Object.freeze({ case_original: '90fe5f87b02159917ad4641c789bb007cea240ff842ea8f8dd84bb6b2da64f06' }),
});

/** 'absent' / 'intended' / 'cursor_original' / 'ledger_original' / 'other' for one function row. */
export function mortgageFunctionLabel(fn, state = {}) {
  if (state.exists !== true) return 'absent';
  const hash = String(state.definition_sha256 || '');
  if (fn.role === 'target' && hash === MORTGAGE_DEFINITION_SHA256[fn.identity]) return 'intended';
  const known = MORTGAGE_KNOWN_DEFINITION_SHA256[fn.identity] || {};
  return Object.keys(known).find((label) => known[label] === hash) || 'other';
}

const aclText = (entry) => `${entry.grantee} ${entry.privilege_type}${entry.is_grantable === true ? ' with grant option' : ''}`;
/** The function a migration's referenced functions must share an owner with (SQL 86's earn, SQL 87's helper). */
export function mortgageOwnerAnchor(spec = {}) {
  return (spec.functions || []).find((fn) => (spec.owner_anchor ? fn.key === spec.owner_anchor : fn.role === 'acl_only')) || null;
}
/** Non-owner function ACL entries the migration's REVOKEs fully replace. */
export const mortgageReplaceableAcl = (spec = {}) => spec.replaceable_acl || MORTGAGE_REPLACEABLE_ACL_ENTRIES;
const hashOrUnreadable = (value) => (SHA256_HEX_RE.test(String(value || '')) ? value : 'unreadable');

function mortgageFunctionLines(fn, state = {}, states = {}, spec = {}) {
  const id = fn.identity;
  if (state.exists !== true) {
    const lines = [`function ${id}: absent`];
    if (fn.role === 'target') lines.push(`functions named ${fn.name}: ${Number(state.overload_count) || 0}`);
    return lines;
  }
  const owner = `${id} owner: ${state.owner_is_executor === true ? 'executor role' : 'another role'}`;
  const acl = (state.acl || []).map((entry) => `${id} acl ${aclText(entry)}`).sort();
  if (fn.role === 'dropped') return [`function ${id}: present`, `${id} definition sha256 ${hashOrUnreadable(state.definition_sha256)}`, owner];
  if (fn.role === 'acl_only') return [`function ${id}: present`, owner, ...acl];
  if (fn.role === 'referenced') {
    const earn = mortgageOwnerAnchor(spec);
    const same = earn && states[earn.identity]?.exists === true && state.owner_oid != null && state.owner_oid === states[earn.identity].owner_oid;
    return [
      `function ${id}: present`,
      `${id} owner same as ${earn ? earn.name : 'none'}: ${same ? 'yes' : 'no'}`,
      // SQL 87: the revoke relies on the trigger functions running as their owner.
      ...(spec.referenced_security_definer ? [`${id} security definer: ${state.security_definer === true ? 'on' : 'off'}`] : []),
    ];
  }
  return [
    `function ${id}: present`,
    `functions named ${fn.name}: ${Number(state.overload_count) || 0}`,
    `${id} arguments: ${String(state.arguments ?? '')}`,
    `${id} result: ${String(state.result ?? '')}`,
    `${id} definition sha256 ${hashOrUnreadable(state.definition_sha256)}`,
    `${id} security definer: ${state.security_definer === true ? 'on' : 'off'}`,
    `${id} config: ${(state.config || []).join(',') || '-'}`,
    owner,
    // SQL 86 leaves its two replaced functions' ACLs alone; the apply compares them before and after.
    ...(fn.grantees ? acl : []),
  ];
}

const tableLines = (name, table) => {
  if (!table || table.present !== true) return [`table ${name}: absent`];
  return [
    `table ${name}: present`,
    ...(table.columns || []).map((col) => `${name} column ${col.name} ${col.type}${col.not_null ? ' not null' : ''}${col.default != null ? ` default ${col.default}` : ''}`),
    `${name} rls: ${table.rls_enabled ? 'enabled' : 'disabled'}${table.rls_forced ? ' forced' : ''}`,
    `${name} owner: ${table.owner_is_executor === true ? 'executor role' : 'another role'}`,
    ...(table.acl || []).map((entry) => `${name} acl ${aclText(entry)}`).sort(),
    ...(table.policies || []).map((pol) => `${name} policy ${pol.name} ${pol.cmd}${pol.permissive === false ? ' restrictive' : ''} to ${(pol.roles || []).join(',')} using ${pol.qual ?? '-'} check ${pol.with_check ?? '-'}`).sort(),
    ...(table.indexes || []).map((idx) => `${name} index ${idx.definition}${idx.valid === false ? ' invalid' : ''}`).sort(),
  ];
};
const objectLine = (kind, name, value) => `${kind} ${name}: ${value == null ? 'absent' : value}`;

/**
 * The fingerprint text: `state.functions[identity]` as readMortgageState builds it,
 * plus each migration's own objects (`state.objects`).
 */
export function mortgageStateText(key, state = {}) {
  const spec = MORTGAGE_MIGRATIONS[key];
  if (!spec) return null;
  const functions = state.functions || {};
  const objects = state.objects || {};
  const lines = [`migration ${key}`];
  for (const fn of spec.functions) lines.push(...mortgageFunctionLines(fn, functions[fn.identity] || {}, functions, spec));
  if (key === 'sql84') {
    lines.push(...tableLines(`public.${MORTGAGE_AUDIT_TABLE}`, objects.audit_table));
    lines.push(`check_billing_events per-check unique: ${objects.per_check_unique_present === true ? 'present' : 'absent'}`);
  }
  if (key === 'sql85') {
    for (const [table, column] of Object.entries(spec.added_columns)) lines.push(objectLine('column', `${table}.${column}`, objects.columns?.[`${table}.${column}`]));
    for (const index of spec.new_relations) {
      const row = objects.indexes?.[index];
      lines.push(objectLine('index', index, row ? `${row.definition}${row.valid === false ? ' invalid' : ''}` : null));
    }
    for (const constraint of spec.replaced_constraints) lines.push(objectLine('constraint', constraint, objects.constraints?.[constraint]));
  }
  return lines.join('\n');
}

const AUDIT_TABLE_COLUMNS = Object.freeze([
  ['id', 'uuid', true, 'gen_random_uuid()'],
  ['mortgage_request_id', 'uuid', true, null],
  ['actor_id', 'uuid', false, null],
  ['action', 'text', true, null],
  ['previous_agent_id', 'uuid', false, null],
  ['reason', 'text', true, null],
  ['from_status', 'text', false, null],
  ['to_status', 'text', false, null],
  ['accepted_at_preserved', 'timestamp with time zone', false, null],
  ['tenant_billing_event_id', 'uuid', false, null],
  ['payload', 'jsonb', true, "'{}'::jsonb"],
  ['created_at', 'timestamp with time zone', true, 'now()'],
].map(([name, type, notNull, def]) => Object.freeze({ name, type, not_null: notNull, default: def })));

/** The audit table exactly as SQL 84 leaves it (columns, RLS, grants, policy, indexes). */
export const MORTGAGE_AUDIT_TABLE_INTENDED = Object.freeze({
  present: true,
  columns: AUDIT_TABLE_COLUMNS,
  rls_enabled: true,
  rls_forced: false,
  owner_is_executor: true,
  acl: Object.freeze(['authenticated', 'checksops'].map((grantee) => Object.freeze({ grantee, privilege_type: 'SELECT', is_grantable: false }))),
  policies: Object.freeze([Object.freeze({
    name: 'aws_select_mortgage_ops_request_audit',
    cmd: 'r',
    permissive: true,
    roles: Object.freeze(['authenticated', 'checksops']),
    qual: 'COALESCE(public.is_platform_owner(), false)',
    with_check: null,
  })]),
  indexes: Object.freeze([
    Object.freeze({ name: 'mortgage_ops_request_audit_pkey', definition: 'CREATE UNIQUE INDEX mortgage_ops_request_audit_pkey ON public.mortgage_ops_request_audit USING btree (id)', valid: true }),
    Object.freeze({ name: 'mortgage_ops_request_audit_request_idx', definition: 'CREATE INDEX mortgage_ops_request_audit_request_idx ON public.mortgage_ops_request_audit USING btree (mortgage_request_id, created_at DESC)', valid: true }),
  ]),
});
/** SQL 85's own columns, indexes and constraint as the file leaves them. */
export const MORTGAGE_SQL85_OBJECTS_INTENDED = Object.freeze({
  columns: Object.freeze({
    'public.mortgage_agent_compensation_entries.adjustment_reason': 'text',
    'public.mortgage_agent_compensation_batches.idempotency_key': 'text',
  }),
  indexes: Object.freeze({
    'public.mortgage_agent_compensation_entries_parent_idx': Object.freeze({ definition: 'CREATE INDEX mortgage_agent_compensation_entries_parent_idx ON public.mortgage_agent_compensation_entries USING btree (parent_entry_id) WHERE (parent_entry_id IS NOT NULL)', valid: true }),
    'public.mortgage_agent_compensation_batches_adjust_idem_uidx': Object.freeze({ definition: "CREATE UNIQUE INDEX mortgage_agent_compensation_batches_adjust_idem_uidx ON public.mortgage_agent_compensation_batches USING btree (idempotency_key) WHERE ((action = 'adjust'::text) AND (idempotency_key IS NOT NULL))", valid: true }),
  }),
  constraints: Object.freeze({
    'public.mortgage_agent_compensation_batches.mortgage_agent_compensation_batches_action_check': "CHECK ((action = ANY (ARRAY['approve'::text, 'pay'::text, 'adjust'::text])))",
  }),
});

/** What each file leaves, in the shape mortgageStateText reads. */
export function mortgageAppliedStates(key) {
  const spec = MORTGAGE_MIGRATIONS[key];
  const functions = {};
  for (const fn of spec.functions) {
    if (fn.role === 'dropped') {
      functions[fn.identity] = { exists: false, overload_count: 0 };
    } else if (fn.role === 'acl_only') {
      functions[fn.identity] = { exists: true, owner_is_executor: true, acl: [] };
    } else if (fn.role === 'referenced') {
      functions[fn.identity] = { exists: true, owner_oid: 1, ...(spec.referenced_security_definer ? { security_definer: true } : {}) };
    } else {
      functions[fn.identity] = {
        exists: true,
        overload_count: 1,
        arguments: fn.arguments,
        result: fn.result,
        definition_sha256: MORTGAGE_DEFINITION_SHA256[fn.identity],
        security_definer: true,
        config: [...fn.config],
        owner_is_executor: true,
        acl: (fn.grantees || []).map((grantee) => ({ grantee, privilege_type: 'EXECUTE', is_grantable: false })),
      };
    }
  }
  // SQL 86: the earn function and its completion trigger function share the owner;
  // SQL 87: the case helper and both case trigger functions do.
  const anchor = mortgageOwnerAnchor(spec);
  if (anchor) functions[anchor.identity].owner_oid = 1;
  const objects = key === 'sql84'
    ? { audit_table: MORTGAGE_AUDIT_TABLE_INTENDED, per_check_unique_present: true }
    : key === 'sql85' ? MORTGAGE_SQL85_OBJECTS_INTENDED : {};
  return { functions, objects };
}

const mortgagePin = (key, filename, migrationId, sourceSha, preSha, intendedSha, commit = '6dd5acca3022dc9564a1c7e6b1a25702c15e24cf') => Object.freeze({
  filename,
  migration_id: migrationId,
  migration: key,
  // The commit that authored the current file bytes (PR #992 for SQL 84-86).
  commit,
  source_sha256: sourceSha,
  // Recorded, not code-derived: live_definition_sha256 from the guarded staging SQL
  // executor read-live of this migration (see each pin below).
  expected_live_definition_sha256: preSha,
  // Code-derived: sha256(mortgageStateText(key, mortgageAppliedStates(key))),
  // re-derived from the real catalog by aws/tests/sql84-sql86-mortgage-executor.test.mjs.
  intended_replacement_sha256: intendedSha,
  function_identities: Object.freeze(MORTGAGE_MIGRATIONS[key].functions.filter((fn) => fn.role !== 'referenced').map((fn) => fn.identity)),
});

export const AUTHORIZED_SQL84_MORTGAGE_RETURN_TO_QUEUE = mortgagePin(
  'sql84',
  'aws/workflows/sql/84_mortgage_return_to_queue.sql',
  '84_mortgage_return_to_queue',
  '0b6fe69b92e66f6e66a3a2438806e67cfa31d6c741802608881fb2fec5c9e806',
  // Read-live run 58 (run id 38892001098), 2026-10-16, main 2e500dad1 (executor deploy
  // run 57): Cursor SQL 48's return_mortgage_handling_request_to_queue (cursor_original),
  // staging's check_billing_events_mortgage_ops_check_uidx (per_check_unique_present),
  // billing_duplicates 0, the audit table present; precondition_failures [].
  '53a0fa9f2b9cb126b3852a8b0595504fb74947c46a5a8390d67b46d7d67ad496',
  'ff920f5453283e9ca550bb8a191905386832f44e2e35567522530b806cb0e983',
);
export const AUTHORIZED_SQL85_MORTGAGE_COMPENSATION_ADJUST = mortgagePin(
  'sql85',
  'aws/workflows/sql/85_mortgage_compensation_adjust.sql',
  '85_mortgage_compensation_adjust',
  '4cc77457554ed9c24407db61bc292c168db0794ed7b884180554d69989e52b3d',
  // Read-live run 59 (run id 38892111590), 2026-10-16: the six-argument function absent,
  // Cursor SQL 49's five-argument one (cursor_original), idempotency_key absent,
  // batch_actions_outside_check 0; precondition_failures [].
  '7d5e766cf30a46e2925af225e9c2c19ee3cdb9a84ccf2685c23393f7cc06ee2d',
  '051e82285f54c40b4af289956cf537e79123de5e5dad7e6b8d83dd528e778908',
);
export const AUTHORIZED_SQL86_MORTGAGE_COMPENSATION_OWNER_ONLY = mortgagePin(
  'sql86',
  'aws/workflows/sql/86_mortgage_compensation_owner_only.sql',
  '86_mortgage_compensation_owner_only',
  '1449df1f0c58aee2562e495d65e1327f4b6b4527005a55b5596b064de798df16',
  // Read-live run 60 (run id 38892218991), 2026-10-16: all four SQL 47 functions
  // ledger_original, earn_owner_safe true; precondition_failures [].
  'c982ece2661a85293c2122c3aaf8226050d3c6670c436c94e34b870292289d0b',
  'fb7e82291b146d0bf243dab1f607b2202b131c09cccac56e40de96c64542062f',
);
// SQL 87 (aws/workflows/sql/87_resolve_check_case_tenant_scope.sql): resolve_check_case
// scoped to its tenant, EXECUTE left to its owner (the two SECURITY DEFINER case
// trigger functions).
export const AUTHORIZED_SQL87_RESOLVE_CHECK_CASE_TENANT_SCOPE = mortgagePin(
  'sql87',
  'aws/workflows/sql/87_resolve_check_case_tenant_scope.sql',
  '87_resolve_check_case_tenant_scope',
  'f046c76cc731c08020171ec7e846818089df1bd66a7a07a42237f14fb8c4c22a',
  // Read-live run 74 (run id 38908546592), 2026-10-16, main 70021f724 (executor deploy
  // run 73): resolve_check_case and both trigger functions case_original (PUBLIC EXECUTE),
  // case_owner_safe true, other_callers total 0; precondition_failures [].
  '8817a4b0778237649e37a39791320edaaee570558f72171875cf550d7386b00a',
  '794dcd33b4cd61d8fc607f8e4f84df0daaf8a655afad2c7794ecf084c3a52a30',
  // The commit that authored the file bytes (this branch's first commit).
  'af84133e4e2cd6f3c2f2d8b63c59555d80646c22',
);
// SQL 88 (aws/workflows/sql/88_claim_id_assign_case_tenant_scope.sql): the trigger
// function tg_claim_id_assign_case() scoped to the row's tenant, EXECUTE left to its owner.
export const AUTHORIZED_SQL88_CLAIM_ID_ASSIGN_CASE_TENANT_SCOPE = mortgagePin(
  'sql88',
  'aws/workflows/sql/88_claim_id_assign_case_tenant_scope.sql',
  '88_claim_id_assign_case_tenant_scope',
  '57216e00aa0faba83a663d33531896b1782a5a56636d924b79ff06b1923cb316',
  // Read-live run 88 (run id 38923636741), 2026-10-16, main 117512ef1 (executor deploy
  // run 87): tg_claim_id_assign_case case_original (PUBLIC EXECUTE), resolve_check_case
  // tenant_scoped, case_owner_safe true, other_callers total 0; precondition_failures [].
  // cross_tenant_links total 5 (check_cases_claim 1, homeowner_ledger_events_case 4),
  // informational; the owner chose to continue the staging apply.
  '57ba25f2ea69adb1a6de030cb42034d4dd1e1c0741a48a96e79afe6d90aae387',
  '15fbe8f5f4598ee65b24599fa7396e4e03e75daa163f5cedcc8227aa560b1d2e',
  // The commit that authored the file bytes (this branch's first commit).
  '6e903be3bfefbad9ac7f28fc024ebc0875e38c06',
);

export const AUTHORIZED_SQL39 = Object.freeze({
  filename: 'aws/rls/sql/39_tmp_write_policy_reconcile.sql',
  migration_id: '39_tmp_write_policy_reconcile',
  commit: 'f2df6f9bed6ae3ddca9fce39668aa117de796de1',
  source_sha256: 'a3ec9922d33cf75fc554ac9bdd3e7c1b14429112f38ce23f517d64e06b9442a9',
  intended_replacement_sha256: 'a3ec9922d33cf75fc554ac9bdd3e7c1b14429112f38ce23f517d64e06b9442a9',
  table: 'public.tenant_maintenance_payments',
  policy_name: 'aws_write_tenant_maintenance_payments',
  job_policy_name: 'aws_write_tenant_maintenance_payments_job',
});

export const AUTHORIZED_SQL40 = Object.freeze({
  filename: 'aws/rls/sql/40_collection_v2_synthetic_uat_cleanup.sql',
  migration_id: '40_collection_v2_synthetic_uat_cleanup',
  commit: '5ae0a41db7ebe727527060139befb4ba31240144',
  source_sha256: '9f691e72da8e3490489854f685f470884441e61e2475b91e92fec55fd80b5de8',
  intended_replacement_sha256: '40a486ede83069b6b640ef4c4b06b88585be2b30102673bccde22238b185405d',
  expected_live_fixture_sha256: '48c32f695046582285a5dd97433a52da528ad8be0f6b33c2d46c3395a51e98f0',
  table: 'public.tenant_maintenance_payments',
});

// --- SQL 29 / SQL 30: Mortgage Ops library parity and the doc_type CHECK ---------
// Shared by the staging guarded executor and the production tools
// (scripts/deployment-guard/sql29-...-production-apply.mjs, sql30-...). The files are
// unchanged operator packages (aws/rls/sql/29_mortgage_ops_library_parity.sql,
// aws/rls/sql/30_tenant_documents_mortgage_doc_type.sql; release lock mortgage-ops).
//
// Fingerprints are code-derived state texts (like SQL 89's columnUpdateStateText), so
// the post-state hash is known before any run and holds in both environments (owner
// names are not part of it: an ACL entry of the object owner reads "owner").
//   SQL 29: each of the five functions (absent, or sha256(prosrc), SECURITY DEFINER,
//           proconfig, owner-normalized ACL), the two policies on
//           mortgage_request_library_documents (cmd, permissive, roles, whether the
//           expression calls the reviewed helpers), the names of any other policy on
//           that table, and SELECT/INSERT/UPDATE/DELETE of PUBLIC, authenticated and
//           checksops on it.
//   SQL 30: tenant_documents.doc_type (type, nullability) and the
//           tenant_documents_doc_type_check constraint (present, validated, IN-list or
//           not, its sorted literals).
// Inspect also reports aggregate COUNT(*)s of the library rows (by category prefix, by
// stored-path form, shared_with_homeowners, mortgage_request_library_documents): counts
// only, never ids, names or paths; informational, never hashed or a precondition (except
// SQL 30's: rows the new CHECK would refuse, which the file itself refuses on).

const libHash = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex');
const libFailed = (checks) => checks.filter(([, passed]) => !passed).map(([name]) => name);
const libSame = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export const SQL29_TABLE = 'public.mortgage_request_library_documents';
export const SQL29_POLICIES = Object.freeze([
  Object.freeze({
    name: 'aws_select_mortgage_request_library_documents',
    cmd: 'SELECT',
    roles: Object.freeze(['authenticated']),
    calls: Object.freeze(['aws_is_cross_tenant_reader', 'aws_can_access_tenant', 'aws_mortgage_agent_can_read_library_document']),
  }),
  Object.freeze({
    name: 'aws_write_mortgage_request_library_documents',
    cmd: 'INSERT',
    roles: Object.freeze(['authenticated']),
    calls: Object.freeze(['aws_can_insert_mortgage_library_document']),
  }),
]);
// Lovable / Supabase policies the file drops.
export const SQL29_DROPPED_POLICIES = Object.freeze(['read shared library docs', 'manage shared library docs', 'delete shared library docs']);
const SQL29_API_EXECUTE = Object.freeze(['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE']);
export const SQL29_FUNCTIONS = Object.freeze([
  Object.freeze({ name: 'aws_mortgage_agent_can_read_library_document', identity: 'public.aws_mortgage_agent_can_read_library_document(uuid)', result: 'boolean', config: Object.freeze(['row_security=off', 'search_path=public']), acl: SQL29_API_EXECUTE }),
  Object.freeze({ name: 'aws_mortgage_agent_can_read_library_path', identity: 'public.aws_mortgage_agent_can_read_library_path(text[], text, uuid)', result: 'boolean', config: Object.freeze(['row_security=off', 'search_path=public']), acl: SQL29_API_EXECUTE }),
  Object.freeze({ name: 'aws_can_manage_mortgage_library', identity: 'public.aws_can_manage_mortgage_library(uuid)', result: 'boolean', config: Object.freeze(['row_security=off', 'search_path=public']), acl: SQL29_API_EXECUTE }),
  Object.freeze({ name: 'aws_can_insert_mortgage_library_document', identity: 'public.aws_can_insert_mortgage_library_document(uuid, uuid, uuid, text)', result: 'boolean', config: Object.freeze(['row_security=off', 'search_path=public']), acl: SQL29_API_EXECUTE }),
  // The trigger function: REVOKE ALL FROM PUBLIC, no grant.
  Object.freeze({ name: 'share_library_docs_to_mortgage_request', identity: 'public.share_library_docs_to_mortgage_request()', result: 'trigger', config: Object.freeze(['search_path=public']), acl: Object.freeze(['owner EXECUTE']) }),
]);
export const SQL29_FUNCTION_IDENTITIES = Object.freeze(SQL29_FUNCTIONS.map((fn) => fn.identity));
const SQL29_DML = Object.freeze(['SELECT', 'INSERT', 'UPDATE', 'DELETE']);
const SQL29_GRANTEES = Object.freeze(['PUBLIC', 'authenticated', 'checksops']);
export const SQL29_INTENDED_TABLE_ACL = Object.freeze(['authenticated INSERT', 'authenticated SELECT', 'checksops INSERT', 'checksops SELECT']);
export const SQL29_PREREQUISITES = Object.freeze([
  'public.mortgage_request_library_documents',
  'public.mortgage_handling_requests',
  'public.tenant_documents',
  'public.tenant_users',
  'type public.app_role',
  'public.has_role(uuid, public.app_role)',
  'public.aws_is_authenticated()',
  'public.aws_is_cross_tenant_reader()',
  'public.aws_can_access_tenant(uuid)',
  'public.aws_can_write_tenant(uuid)',
  'auth.uid()',
  'role checksops',
  'role authenticated',
]);
// SQL 90 (users only) replaces aws_can_manage_mortgage_library with the membership rule;
// SQL 29 re-applied after it would bring back the owner/admin tier. aws_is_tenant_member
// is SQL 90's marker.
export const SQL29_SQL90_MARKER = 'public.aws_is_tenant_member(uuid)';

export const SQL30_TABLE = 'public.tenant_documents';
export const SQL30_CONSTRAINT = 'tenant_documents_doc_type_check';
export const SQL30_PREDECESSOR_3 = Object.freeze(['insurance', 'license', 'w9']);
export const SQL30_PREDECESSOR_6 = Object.freeze(['insurance', 'license', 'privacy_policy', 'saas_agreement', 'terms_of_service', 'w9']);
export const SQL30_TARGET_VALUES = Object.freeze([
  'insurance',
  'library:mortgage:adjuster-tpa-letter',
  'library:mortgage:certificate-of-insurance',
  'library:mortgage:contractor-license',
  'library:mortgage:general-liability-insurance',
  'library:mortgage:signed-contract',
  'library:mortgage:w-9',
  'library:mortgage:workers-comp-insurance',
  'license',
  'privacy_policy',
  'saas_agreement',
  'terms_of_service',
  'w9',
]);

/** Each CREATE OR REPLACE FUNCTION body ($$...$$) of SQL 29, by function name: what pg_proc.prosrc holds after the apply. */
export function sql29FunctionBodies(text) {
  const bodies = {};
  for (const match of String(text || '').matchAll(/CREATE OR REPLACE FUNCTION public\.([a-z0-9_]+)\([\s\S]*?\bAS \$\$([\s\S]*?)\$\$;/g)) {
    bodies[match[1]] = match[2];
  }
  return bodies;
}

const sql29FunctionLine = (fn, row) => (row?.exists
  ? `function ${fn.identity}: prosrc=${row.prosrc_sha256} secdef=${row.security_definer === true} config=${(row.config || []).join(',')} acl=${(row.acl || []).join(';')}`
  : `function ${fn.identity}: absent`);
const sql29PolicyLine = (policy, row) => (row
  ? `policy ${policy.name}: cmd=${row.cmd} permissive=${row.permissive === true} roles=${(row.roles || []).join(',')} calls_reviewed_helpers=${row.calls_reviewed_helpers === true}`
  : `policy ${policy.name}: absent`);

/** SQL 29's canonical state text (what the fingerprint hashes). */
export function sql29StateText(state = {}) {
  return [
    'sql29 mortgage ops library parity v1',
    ...SQL29_FUNCTIONS.map((fn) => sql29FunctionLine(fn, state.functions?.[fn.identity])),
    ...SQL29_POLICIES.map((policy) => sql29PolicyLine(policy, state.policies?.[policy.name])),
    `other_policies=${[...(state.other_policies || [])].sort().join(',')}`,
    `table_acl=${[...(state.table_acl || [])].sort().join(';')}`,
  ].join('\n');
}

/** The SQL 29 state the reviewed file leaves (code-derived from the file's bytes). */
export function sql29IntendedState(text) {
  const bodies = sql29FunctionBodies(text);
  const functions = {};
  for (const fn of SQL29_FUNCTIONS) {
    functions[fn.identity] = {
      exists: typeof bodies[fn.name] === 'string',
      prosrc_sha256: typeof bodies[fn.name] === 'string' ? libHash(bodies[fn.name]) : null,
      security_definer: true,
      config: [...fn.config],
      acl: [...fn.acl],
    };
  }
  const policies = Object.fromEntries(SQL29_POLICIES.map((policy) => [policy.name, {
    cmd: policy.cmd, permissive: true, roles: [...policy.roles], calls_reviewed_helpers: true,
  }]));
  return { functions, policies, other_policies: [], table_acl: [...SQL29_INTENDED_TABLE_ACL] };
}

/** SQL 30's canonical state text. */
export function sql30StateText(state = {}) {
  const check = state.check || {};
  return [
    'sql30 tenant_documents doc_type check v1',
    `table=${state.table_present === true ? 'present' : 'absent'} doc_type=${state.doc_type_udt ?? 'absent'}/${state.doc_type_nullable ?? 'absent'}`,
    check.present
      ? `check=present validated=${check.validated === true} form=${check.form} values=${[...(check.values || [])].join(',')}`
      : 'check=absent',
  ].join('\n');
}

export const SQL30_INTENDED_STATE = Object.freeze({
  table_present: true,
  doc_type_udt: 'text',
  doc_type_nullable: 'NO',
  check: Object.freeze({ present: true, validated: true, form: 'in_list', values: SQL30_TARGET_VALUES }),
});

/** The file's statements with comments removed and whitespace collapsed. */
const libStatementText = (text) => String(text || '').replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim();

/**
 * SQL 30 carries its own BEGIN; ... COMMIT;. The guarded tools run it inside their own
 * transaction (to verify before COMMIT and roll back otherwise), so they execute the
 * bytes between that BEGIN and COMMIT. Refuses anything but exactly one leading BEGIN;
 * and one trailing COMMIT; around the reviewed SET LOCALs and DO block.
 */
export function sql30ExecutableText(text) {
  const source = String(text || '');
  const flat = libStatementText(source);
  if (!/^BEGIN; SET LOCAL lock_timeout = '3s'; SET LOCAL statement_timeout = '15s'; DO \$apply\$ [\s\S]* \$apply\$; COMMIT;$/.test(flat)) return null;
  if ((source.match(/^BEGIN;$/gm) || []).length !== 1 || (source.match(/^COMMIT;$/gm) || []).length !== 1) return null;
  const begin = source.search(/^BEGIN;$/m);
  const commit = source.search(/^COMMIT;$/m);
  if (begin < 0 || commit < begin) return null;
  return source.slice(begin + 'BEGIN;'.length, commit);
}

export const AUTHORIZED_SQL29_MORTGAGE_OPS_LIBRARY_PARITY = Object.freeze({
  key: 'sql29',
  filename: 'aws/rls/sql/29_mortgage_ops_library_parity.sql',
  migration_id: '29_mortgage_ops_library_parity',
  // The commit that last authored the file bytes (release lock mortgage-ops records the same sha256).
  commit: '48c16079dbad30368bc916484144e370f3441f26',
  source_sha256: 'e8d416a58e1920cff27d5d744f0b1b4ff414a866a7eb483bb299bb794c0849be',
  // Pending: no staging read-live has been recorded; apply refuses until a reviewed pin change records it.
  expected_live_definition_sha256: null,
  // sha256(sql29StateText(sql29IntendedState(file bytes))); re-derived by the tests.
  intended_replacement_sha256: '1271ea9b61ec983f88e911b23c569403979fb5f560880021b58d3b1e57243c79',
  function_identities: SQL29_FUNCTION_IDENTITIES,
});

export const AUTHORIZED_SQL30_TENANT_DOCUMENTS_DOC_TYPE = Object.freeze({
  key: 'sql30',
  filename: 'aws/rls/sql/30_tenant_documents_mortgage_doc_type.sql',
  migration_id: '30_tenant_documents_mortgage_doc_type',
  commit: '0d2f1b021829f0a2f52856d59cbe95b0ff2674c1',
  source_sha256: 'd30c7cafb232387e174eb5a3938af9e0942a006fa8b775c2d6eac490d84c7d5a',
  // Staging read-live run 39075094721 (2026-10-17, executor at main ecb8647b0); owner approved the staging apply 2026-10-17.
  expected_live_definition_sha256: '37f22340383b1a5e1b1350fc602b2953c2bb72d32234456888616fd749cbf504',
  // sha256(sql30StateText(SQL30_INTENDED_STATE)); re-derived by the tests.
  intended_replacement_sha256: 'e573962eb3d7a427d6b4a2fe1fc48fa3c49f4ad22c6ae66372fb236017ca2556',
  constraint: `${SQL30_TABLE}.${SQL30_CONSTRAINT}`,
});

export const LIBRARY_SQL_PINS = Object.freeze({
  sql29: AUTHORIZED_SQL29_MORTGAGE_OPS_LIBRARY_PARITY,
  sql30: AUTHORIZED_SQL30_TENANT_DOCUMENTS_DOC_TYPE,
});

// Release 2026-10-17 staging pins: SQL 90-102 (aws/workflows/sql/9x_*.sql, 10x_*.sql). One engine
// (release-sql-state.mjs, specs in release-sql-specs.mjs) serves the staging guarded executor
// (handleReleaseSqlMigration) and the production tools (release-sql-production-apply.mjs).
// intended_replacement_sha256 is each file's code-derived intended-state fingerprint.
// expected_live_definition_sha256 stays null until a staging read-live is recorded in a reviewed
// pin change, so every staging apply refuses before connecting until then (read-live works).
export const AUTHORIZED_SQL90_USERS_ONLY_TENANT_ROLES = Object.freeze({
  key: 'sql90',
  filename: 'aws/workflows/sql/90_users_only_tenant_roles.sql',
  migration_id: '90_users_only_tenant_roles',
  // The commit that last authored the file bytes (claude/sql90-production-reconcile, reached from main through its merge commit).
  commit: '2a0863ac4e6d4a91a9a82637c2b33d81e84fa0a7',
  source_sha256: '488b2ec455fcfd11c9d1c4ea9b33f3f9323cea8e69934e98938994730b1e07bd',
  authorization: 'Owner approved 2026-10-17: staging apply (wave 1) from staging read-live run 39078340362',
  execute: true,
  // Staging read-live run 39078340362 (2026-10-17).
  expected_live_definition_sha256: '1af4b3ac3d933fa3e05e938853d93edc196d89c5e2f0b82bbd98a1843d65781c',
  // Code-derived: releaseIntendedHash('sql90', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '1351f1d5d7f802640a61b95198248f88561ed58b667192ebdf3f1b615b00105c',
  function_identities: Object.freeze(['public.aws_is_tenant_member(uuid)', 'public.aws_can_write_tenant(uuid)', 'public.aws_can_write_check(uuid)', 'public.aws_can_write_claim(uuid)', 'public.aws_tenant_has_no_members(uuid)', 'public.aws_is_platform_owner_user(uuid)', 'public.aws_has_any_tenant_membership()', 'public.aws_can_write_same_tenant_user(uuid)', 'public.aws_can_access_tax_profiles(uuid)', 'public.aws_first_invite_allowed(uuid)', 'public.aws_invite_create_user_identity(uuid, text, text, text)', 'public.aws_create_deposit_batch_for_item(uuid, text)', 'public.aws_is_tenant_manager_admin()', 'public.aws_can_manage_mortgage_library(uuid)', 'public.aws_save_checkalt_tenant_auto_deposit(uuid, jsonb)']),
});
export const AUTHORIZED_SQL91_MOOV_ONBOARDING = Object.freeze({
  key: 'sql91',
  filename: 'aws/workflows/sql/91_moov_onboarding.sql',
  migration_id: '91_moov_onboarding',
  // The commit that last authored the file bytes on the release branch.
  commit: 'b0f219a90a34d87b5fbf10e5632f408f364bf0b1',
  source_sha256: '199bfa1a528d219a8683b61ae6264d84dd5b08caa74564691374c8c6c42b71e3',
  authorization: 'Owner approved 2026-10-17: staging apply (wave 1) from staging read-live run 39075362413',
  execute: true,
  // Staging read-live run 39075362413 (2026-10-17).
  expected_live_definition_sha256: 'bdbc697f75e7a9c57c91c9ce12956800e92417a93acfbbaa0c2d1cf69542972e',
  // Code-derived: releaseIntendedHash('sql91', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'f8611dcca3397f684a247de454c8737074b3d2fb03c52e28fba665d0f297967d',
  function_identities: Object.freeze(['public.aws_moov_onboarding_active()', 'public.aws_can_submit_moov_onboarding(uuid)', 'public.aws_moov_onboarding_writer(uuid)', 'public.aws_moov_webhook_apply_active()']),
});
export const AUTHORIZED_SQL92_SIGNATURE_REQUEST_CHECK_FILES_LINK_GRANT = Object.freeze({
  key: 'sql92',
  filename: 'aws/workflows/sql/92_signature_request_check_files_link_grant.sql',
  migration_id: '92_signature_request_check_files_link_grant',
  // The commit that last authored the file bytes on the release branch.
  commit: '214621e7b57b201515dfad2ff32117390d6e33a1',
  source_sha256: 'ceef6482271f5572db20f5a6db3b4bbcf77e29ada2290f03f53af7fb6e725e17',
  authorization: 'pending',
  execute: false,
  expected_live_definition_sha256: null,
  // Code-derived: releaseIntendedHash('sql92', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '805deb65c877f9a2ff1ed9cd7f4b72b7643524dd7a94fbf5d1efc516b8b75762',
  function_identities: Object.freeze([]),
});
export const AUTHORIZED_SQL93_TENANT_COMPANY_INFO = Object.freeze({
  key: 'sql93',
  filename: 'aws/workflows/sql/93_tenant_company_info.sql',
  migration_id: '93_tenant_company_info',
  // The commit that last authored the file bytes on the release branch.
  commit: 'd1ed17dcf7c5e533a91b240580aa4464ad64627a',
  source_sha256: 'd90ec7f9ef14ca60b805e94337021259c8f9ce9ec80ed9781a47c64dbd6f8cfa',
  authorization: 'Owner approved 2026-10-17: staging apply (wave 1) from staging read-live run 39075623166',
  execute: true,
  // Staging read-live run 39075623166 (2026-10-17).
  expected_live_definition_sha256: 'ef2ce6baec304517f50b063a3d11048492ae69d34122e26020063f0c53413eb9',
  // Code-derived: releaseIntendedHash('sql93', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '1032695c682d08934f5d4213e866df30100bd7ad855fb84cd4a4fbb9dc7aae58',
  function_identities: Object.freeze(['public.aws_tenants_member_column_guard()']),
});
export const AUTHORIZED_SQL94_DOCUMENT_LIBRARY_RESTORE = Object.freeze({
  key: 'sql94',
  filename: 'aws/workflows/sql/94_document_library_restore.sql',
  migration_id: '94_document_library_restore',
  // The commit that last authored the file bytes on the release branch.
  commit: '0625354916088d999d8fd27e635dff2f78b72d21',
  source_sha256: 'ef865f65c8ccdfda51e1b6f65a828f9d6bed16bdbd1879a1a85cf4ba30a990a2',
  authorization: 'Owner approved 2026-10-17: staging apply (wave 2) from staging read-live run 39080904425',
  execute: true,
  // Staging read-live run 39080904425 (2026-10-17).
  expected_live_definition_sha256: '724115983687d882d8240e8d06e4670bc6e24dbb16540d3134cc1ccc47d66af1',
  // Code-derived: releaseIntendedHash('sql94', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '1cdc503275592900e9bf4ef49f7f5eadba573cab5f46dda3f4da9190dbe6ea57',
  function_identities: Object.freeze(['public.aws_tenant_document_doc_type_ok(text)', 'public.aws_homeowner_share_member(uuid)', 'public.aws_homeowner_shared_documents_guard()', 'public.aws_public_homeowner_shared_documents(text)', 'public.aws_public_homeowner_shared_document(text, uuid)']),
});
export const AUTHORIZED_SQL95_REMOVE_FREEDOM_CLAIMS_BRIDGE = Object.freeze({
  key: 'sql95',
  filename: 'aws/workflows/sql/95_remove_freedom_claims_bridge.sql',
  migration_id: '95_remove_freedom_claims_bridge',
  // The commit that last authored the file bytes on the release branch.
  commit: 'f50bf7d0d687b188b427263fbb79a8b8360acfc1',
  source_sha256: '0cf0dafdcd06afc5d6993d06668fb8d56b5812ad6c1aa0bfda437a1bcb8f4137',
  authorization: 'Owner approved 2026-10-18: staging apply (wave 4) from staging read-live run 39121392809',
  execute: true,
  expected_live_definition_sha256: '4e8f37453b8d6678ed067b8b24bf6b200c5000700742e62871941b2748ba1588',
  // Code-derived: releaseIntendedHash('sql95', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'a737e4ecdc114a456aa698b71f41cac7182218995c8e17517dd6162cafc1f9c2',
  function_identities: Object.freeze([]),
});
export const AUTHORIZED_SQL96_PLATFORM_OWNER_TENANT_PRICING = Object.freeze({
  key: 'sql96',
  filename: 'aws/workflows/sql/96_platform_owner_tenant_pricing.sql',
  migration_id: '96_platform_owner_tenant_pricing',
  // The commit that last authored the file bytes on the release branch.
  commit: 'c952d1ceb846dda394b460568e426d8b55f899ff',
  source_sha256: '18109fed72bf8446dbe0c9560507ae6ed1fed1eb49f972142e78112479e257b6',
  authorization: 'Owner approved 2026-10-17: staging apply (wave 2) from staging read-live run 39081015501',
  execute: true,
  // Staging read-live run 39081015501 (2026-10-17).
  expected_live_definition_sha256: '275400ff40caf1ff9d036e62f8bab687f82e9302622afef91f77a314c0f40f7f',
  // Code-derived: releaseIntendedHash('sql96', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'ea844355e6854ad56f7e4058b5967591ff6c49b79748babc217f0321a47e7767',
  function_identities: Object.freeze(['public.aws_tenant_pricing_columns()', 'public.aws_tenant_pricing_audit_row()', 'public.aws_tenants_member_column_guard()', 'public.aws_platform_owner_set_tenant_pricing(uuid, jsonb)']),
});
export const AUTHORIZED_SQL97_FINANCIAL_STEPUP_LOG_SERVER_WRITER = Object.freeze({
  key: 'sql97',
  filename: 'aws/workflows/sql/97_financial_stepup_log_server_writer.sql',
  migration_id: '97_financial_stepup_log_server_writer',
  // The commit that last authored the file bytes on the release branch.
  commit: 'b0f219a90a34d87b5fbf10e5632f408f364bf0b1',
  source_sha256: 'e3c8fd413f1d60030dd65192bb8696387229a4fd33fc2ae234cd61e52fbb79db',
  authorization: 'Owner approved 2026-10-18: staging apply (wave 4) from staging read-live run 39121540941',
  execute: true,
  expected_live_definition_sha256: '80bbcae1bea54fd57035fa802ecf6940314681f0ce73f2bfd9a5d8514f8986f5',
  // Code-derived: releaseIntendedHash('sql97', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '5d9b50f5c71da4ca06810c229a67ff1dfd3839ecba83ba4e1829da15eb28edef',
  function_identities: Object.freeze(['public.aws_financial_stepup_log_writer_guard()']),
});

// Fee collection 2026-10-17 staging pin: SQL 98 (manual tenant fee collection and the per-tenant
// deposits switch; needs SQL 96, whose column guard it replaces). On the release engine like SQL
// 90-97 (choice sql98-tenant-fee-collection). Wave 3: the pre-state is the staging read-live after
// SQL 96 was applied (run 39083278136, main 02fb97d5a; precondition_failures []).
export const AUTHORIZED_SQL98_TENANT_FEE_COLLECTION = Object.freeze({
  key: 'sql98',
  filename: 'aws/workflows/sql/98_tenant_fee_collection.sql',
  migration_id: '98_tenant_fee_collection',
  // The commit that last authored the file bytes (claude/sql98-keep-reviewed-destination, reached from main through its merge commit).
  commit: '567772a9034cae4ec4d7c56b07c983fb4e797103',
  source_sha256: '5a42e485c84f7c9976390d12c275cdf32612fbba7656b66f553110c0ae697c2a',
  authorization: 'Owner approved 2026-10-18: staging apply (wave 3) from staging read-live run 39083278136',
  execute: true,
  expected_live_definition_sha256: '296c3d6a274e10f66005fb9eaecf93fa17b81bd8db3607037ca07698fddd3275',
  // Code-derived: releaseIntendedHash('sql98', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'abcb8f21b5a3840e6aa1dfd6639302ae82927b6fa66cf7b13351fa39c63ab603',
  function_identities: Object.freeze(['public.aws_check_billing_default_price_cents()', 'public.aws_check_billing_charges_when_per_check_off()', 'public.record_check_billing_event()', 'public.aws_platform_owner_record_billing_audit(jsonb)', 'public.aws_platform_billing_destination_audit_row()', 'public.aws_tenant_deposits_enabled(uuid)', 'public.aws_tenant_deposits_enabled_audit_row()', 'public.aws_platform_owner_set_tenant_deposits_enabled(uuid, boolean)', 'public.aws_tenants_member_column_guard()']),
});
// Mortgage Desk 2026-10-17 staging pins: SQL 99 (completion messages posted by a DEFINER trigger;
// needs SQL 90) and SQL 100 (records production's live Desk access; needs SQL 90; a strict
// no-op on production, where the tool never runs it: release-sql-specs.mjs production_noop).
export const AUTHORIZED_SQL99_MORTGAGE_DESK_COMPLETION_MESSAGES = Object.freeze({
  key: 'sql99',
  filename: 'aws/workflows/sql/99_mortgage_desk_completion_messages.sql',
  migration_id: '99_mortgage_desk_completion_messages',
  // The commit that last authored the file bytes.
  commit: '600311866039adb0a85217be84d7dfb09f9eeec2',
  source_sha256: '0c079fe41c932f34f33262ba00a17f3201f99960c89a944750f5312bd97f8b15',
  authorization: 'Owner approved 2026-10-17: staging apply (wave 1) from staging read-live run 39076376639',
  execute: true,
  // Staging read-live run 39076376639 (2026-10-17).
  expected_live_definition_sha256: '4d174e86d8c9f0940a0d38da3e432676143dc34946e8d1619cfc36d8a9a834e9',
  // Code-derived: releaseIntendedHash('sql99', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '481ac0f1f368459d2695fba81bcb301d66dd82a420d8b7fcd956f2610e459fb4',
  function_identities: Object.freeze(['public.aws_mortgage_desk_appended_note(text, text)', 'public.aws_mortgage_desk_completion_messages()']),
});
export const AUTHORIZED_SQL100_MORTGAGE_DESK_LIVE_ACCESS = Object.freeze({
  key: 'sql100',
  filename: 'aws/workflows/sql/100_mortgage_desk_live_access.sql',
  migration_id: '100_mortgage_desk_live_access',
  // The commit that last authored the file bytes.
  commit: '7d6cdcb3fbc425a9905fa49291b4b164800884a9',
  source_sha256: '16cb8c9ae8ab63bfce4948c560ce6b97a2a53dae11ce502af606ed837a086724',
  authorization: 'Owner approved 2026-10-17: staging apply (wave 1) from staging read-live run 39076502355',
  execute: true,
  // Staging read-live run 39076502355 (2026-10-17).
  expected_live_definition_sha256: 'bdfc6b25d3f9f946e8261c3a8a1f873e7e00e84793f7c145f12eb1b9f78a6af3',
  // Code-derived: releaseIntendedHash('sql100', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '52c00e3a3fb401107fd6a0316685a7e7d40b4ebdd42b82899acf7a16831ef777',
  function_identities: Object.freeze(['public.aws_is_mortgage_ops_agent()', 'public.aws_mortgage_agent_queue_visible(text, uuid)', 'public.aws_is_active_mortgage_agent(uuid)']),
});
// Invite 2026-10-18 staging pin: SQL 101 (aws_invite_create_user_identity inserts identity_accounts
// before profiles, for profiles_id_identity_fkey; needs SQL 90, whose function it replaces:
// release-sql-specs.mjs supersedes). Pending like the release pins until a reviewed wave.
export const AUTHORIZED_SQL101_INVITE_IDENTITY_INSERT_ORDER = Object.freeze({
  key: 'sql101',
  filename: 'aws/workflows/sql/101_invite_identity_insert_order.sql',
  migration_id: '101_invite_identity_insert_order',
  // The commit that last authored the file bytes.
  commit: '22b58f165d434bef3c5cef7e7212dd3048de819a',
  source_sha256: '5a5e2617b8f4f6757758a34559e621a41cc65090b1127a9414eae51b94a5da87',
  authorization: 'Owner approved 2026-10-18: staging apply (wave 5) from staging read-live run 39142701783',
  execute: true,
  // Staging read-live run 39142701783 (2026-10-18, main 0d4a7b8a8; executor cEKeOR0s...).
  expected_live_definition_sha256: '1c7e1d52a88e4ddb93b751ec972eebfe17600a156d6e56968c9026aa41425c1a',
  // Code-derived: releaseIntendedHash('sql101', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '4383ef98de0b86d159ac7795b8cef1cc4d998d3540099dafed8078994d4c281b',
  // Code-derived: releaseSupersededIntendedHash('sql90', SQL 90 bytes, 'sql101', these bytes). After
  // SQL 101, SQL 90 counts as applied (for SQL 93/94/99/100) only when every SQL 90 object matches.
  superseded_intended_sha256: Object.freeze({ sql90: '8e19c4a2deb94e854e22d055884ea0beeedaf24eb633adbd51484f1b458b32e2' }),
  function_identities: Object.freeze(['public.aws_invite_create_user_identity(uuid, text, text, text)']),
});
// Tenant management 2026-10-18 staging pin: SQL 102 (the platform owner's tenant profile setter
// and member removal, the profile audit trigger, and SQL 98's aws_tenants_member_column_guard
// replaced to admit the profile fields for the platform owner; needs SQL 98, whose guard it
// replaces: release-sql-specs.mjs supersedes). Pending until a staging read-live is recorded.
export const AUTHORIZED_SQL102_PLATFORM_OWNER_TENANT_PROFILE = Object.freeze({
  key: 'sql102',
  filename: 'aws/workflows/sql/102_platform_owner_tenant_profile.sql',
  migration_id: '102_platform_owner_tenant_profile',
  // The commit that last authored the file bytes (the review's test-mode lock and pg_temp, b34470d9a).
  commit: 'b34470d9aec61a394d2214a5176ed0bc4fb9ffcd',
  source_sha256: '7ef8736baf2d610b36dbf93104f543eb7951e2228704f26f21366a3f1621f35a',
  authorization: 'Owner approved 2026-10-18: staging apply (wave 6) from staging read-live run 39161620576',
  execute: true,
  // Staging read-live run 39161620576 (2026-10-18, main 5c35bd09b; executor 1tH8Uemla...).
  expected_live_definition_sha256: 'd3b2cd30d9b06347c4a08febac3fce49732bd0babcacfeea0a2b49dbdc9cb752',
  // Code-derived: releaseIntendedHash('sql102', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '6e1346af3dee0bcdc0dc6269299de63e9e2804568e5bdecbd51ff062669700fd',
  // Code-derived: releaseSupersededIntendedHash('sql98', SQL 98 bytes, 'sql102', these bytes). After
  // SQL 102, SQL 98 counts as applied (and through it SQL 96 and SQL 93) only when every other
  // SQL 98 object matches.
  superseded_intended_sha256: Object.freeze({ sql98: 'd18f0e44a40e04ba058ab7908ff6c4802fc495e29de3dd14f64dffe155acdf15' }),
  function_identities: Object.freeze([
    'public.aws_tenant_profile_columns()',
    'public.aws_platform_owner_set_tenant_profile(uuid, jsonb)',
    'public.aws_platform_owner_remove_tenant_member(uuid, uuid)',
    'public.aws_tenant_profile_audit_row()',
    'public.aws_tenant_has_moov_account(uuid)',
    'public.aws_tenants_member_column_guard()',
  ]),
});
// Mortgage Ops library 2026-10-19 staging pin: SQL 103 (EXECUTE on SQL 29's trigger function
// share_library_docs_to_mortgage_request() for its owner only; PUBLIC, checksops and
// authenticated revoked). Runs before SQL 29 in production so SQL 29's guard passes; no
// predecessor. Pending until a reviewed pin change records a staging read-live.
export const AUTHORIZED_SQL103_SHARE_LIBRARY_TRIGGER_ACL = Object.freeze({
  key: 'sql103',
  filename: 'aws/workflows/sql/103_share_library_trigger_acl.sql',
  migration_id: '103_share_library_trigger_acl',
  // The commit that last authored the file bytes.
  commit: '0bc3d05556dde2bfb94a7bd216b2aa6aee07d56b',
  source_sha256: 'e018a9e7c8d0b00220bec8a5ebb5606232ff26d56c3012e3f1d64d5a25f0d43b',
  authorization: 'pending',
  execute: false,
  expected_live_definition_sha256: null,
  // Code-derived: releaseIntendedHash('sql103', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '4b909c5929f0357ef442a1b2ebcb6bf8312e93be257010ed8a32072accf02aae',
  // The function whose ACL the file sets (spec acl_functions); it creates or replaces none.
  function_identities: Object.freeze(['public.share_library_docs_to_mortgage_request()']),
});
// Moov onboarding 2026-10-19 staging pin: SQL 104 (SELECT, INSERT, UPDATE on
// payment_idempotency_keys for checksops and authenticated, the table grant SQL 91 omitted;
// #1062). After SQL 91. Pending until a reviewed pin change records a staging read-live.
export const AUTHORIZED_SQL104_PAYMENT_IDEMPOTENCY_KEYS_GRANT = Object.freeze({
  key: 'sql104',
  filename: 'aws/workflows/sql/104_payment_idempotency_keys_grant.sql',
  migration_id: '104_payment_idempotency_keys_grant',
  // The commit that last authored the file bytes.
  commit: '6a44600fd4fe05afbe749042a98edde56e5fa8c1',
  source_sha256: 'e8831083266b546deac5e2502e94f27ca353a13ed89ce5b8cca21ad18d523c8f',
  // Owner's words 2026-10-19: "do the SQL 104 staging pin".
  authorization: 'Owner approved 2026-10-19: staging apply (wave 7) from staging read-live run 39296513948',
  execute: true,
  // Staging read-live run 39296513948 (2026-10-19, main 4e7c78905, executor 22ZCkh6t...):
  // payment_idempotency_keys held only checksops SELECT (no hand grant), already_applied false.
  expected_live_definition_sha256: '22b2d47df43b9fc831143e018022d0e94790cbd1e0406f0ab03443cd14652577',
  // Code-derived: releaseIntendedHash('sql104', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'e5b35104ca9c3f68fd03298354c5d6e1e48218f0871a3f216539999931a291a6',
  // The file creates, replaces and sets the ACL of no function.
  function_identities: Object.freeze([]),
});
// Moov onboarding 2026-10-20 staging pin: SQL 105 (SELECT, INSERT, UPDATE on
// payment_provider_accounts, payment_provider_methods and payment_method_verifications, and
// SELECT, INSERT on payment_event_log, for checksops and authenticated: the table grants SQL 91
// omitted on the four tables its onboarding policies cover; staging 2026-10-20 12:18:20Z
// "permission denied for table payment_provider_accounts"). After SQL 91. Staging apply
// authorized (wave 8) from staging read-live run 39429083380.
export const AUTHORIZED_SQL105_ONBOARDING_PAYMENT_TABLE_GRANTS = Object.freeze({
  key: 'sql105',
  filename: 'aws/workflows/sql/105_onboarding_payment_table_grants.sql',
  migration_id: '105_onboarding_payment_table_grants',
  // The commit that last authored the file bytes.
  commit: '45ae21f2198acdc76724ac2ca5d441b553b114f9',
  source_sha256: '79c7bbfc0802836f165b12044cba949efbe1698f4f93906a98e7089de851f420',
  // Owner's words 2026-10-20: "approve SQL 105 staging".
  authorization: 'Owner approved 2026-10-20: staging apply (wave 8) from staging read-live run 39429083380',
  execute: true,
  // Staging read-live run 39429083380 (2026-10-20, main 4c13059bb, executor s7LStUnq...): checksops
  // held SELECT and UPDATE on payment_provider_accounts and payment_provider_methods, SELECT only on
  // payment_method_verifications; payment_event_log already held all four lines; authenticated held
  // nothing on the first three tables. already_applied false, predecessor sql91 true.
  expected_live_definition_sha256: 'fbbdae18762d3d8e2cbd43c070720cf5b04ef6344b5a956ee0fb1c3b4c1fc27a',
  // Code-derived: releaseIntendedHash('sql105', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'a67bc0a6faa4cf60500946c4a1a980180cec9ff44980a6cf9b5f05846e7e7127',
  // The file creates, replaces and sets the ACL of no function.
  function_identities: Object.freeze([]),
});
// Step-up log 2026-10-21 staging pin: SQL 106 (UPDATE, DELETE and TRUNCATE on
// financial_stepup_log revoked from PUBLIC, checksops, authenticated and anon: the table is
// append-only for every role but its owner; SQL 97's guard is BEFORE INSERT only, and the
// production inspect of SQL 97 reported other_write_grants ["checksops DELETE", "checksops
// UPDATE"]). No predecessor; before SQL 97 in production. Pending until a reviewed pin change
// records a staging read-live.
export const AUTHORIZED_SQL106_FINANCIAL_STEPUP_LOG_APPEND_ONLY = Object.freeze({
  key: 'sql106',
  filename: 'aws/workflows/sql/106_financial_stepup_log_append_only.sql',
  migration_id: '106_financial_stepup_log_append_only',
  // The commit that last authored the file bytes.
  commit: '950e76d87c70325647a58085030f561dfd48d076',
  source_sha256: 'b7b4f3f3cb0293a1c95f9ae87ad7e6b12375dd6336630f1d0c834b5e55f68f2c',
  authorization: 'pending',
  execute: false,
  expected_live_definition_sha256: null,
  // Code-derived: releaseIntendedHash('sql106', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '0a159961b80a1887b551d7bc9f187811f62614ef352c00b12bbfe621f109088f',
  // The file creates, replaces and sets the ACL of no function.
  function_identities: Object.freeze([]),
});
// Funds type 2026-10-21 staging pin: SQL 108 (check_intake_items_funds_type_check allows NULL
// or the nine funds_type values the SPA offers; the Supabase constraint allowed five, so saving
// deductible, other_structures, personal_property or additional_living_expenses failed,
// production /prep/data/write 2026-10-21 15:57-15:58 UTC). No predecessor. Staging apply
// authorized (wave 9) from staging read-live run 39657370816.
export const AUTHORIZED_SQL108_CHECK_INTAKE_ITEMS_FUNDS_TYPE_VALUES = Object.freeze({
  key: 'sql108',
  filename: 'aws/workflows/sql/108_check_intake_items_funds_type_values.sql',
  migration_id: '108_check_intake_items_funds_type_values',
  // The commit that last authored the file bytes.
  commit: '20b09344e531cf74f833abcf659c57423e2d7927',
  source_sha256: '89cea9c9bac16ebddbfb32aeff55e46a630b87bf28a011ba894b33d0d2412a49',
  // Owner's words 2026-10-21: "apply SQL 108 in production then DEPLOY WEBSITE TO PRODUCTION then
  // APPLY API CONFIGURATION TO PRODUCTION" (SQL 108 through the whole guarded path, staging first).
  authorization: 'Owner approved 2026-10-21: staging apply (wave 9) from staging read-live run 39657370816',
  execute: true,
  // Staging read-live run 39657370816 (2026-10-21, main 20059c9d3, executor KR/KUKLC...): the
  // constraint is the Supabase five-value definition, validated (c83dcc9b... is the release engine's
  // fingerprint of exactly that definition). already_applied false, precondition_failures [].
  expected_live_definition_sha256: 'c83dcc9b97b84d294a743063adb0c1f5231f5c37ade2f00d65dc134a1d55cf00',
  // Code-derived: releaseIntendedHash('sql108', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'a796a3966009ceb9db4bcc43c4a75cc1a15753954e4f469abe77174eaccceaa5',
  // The file creates, replaces and sets the ACL of no function.
  function_identities: Object.freeze([]),
});

// Moov transfer returns 2026-10-21 staging pin: SQL 109 (public.aws_moov_webhook_apply_transfer_status,
// the SECURITY DEFINER webhook writer of a funding or send leg's status, ACH return and NOC; EXECUTE
// checksops only; gated on SQL 91's aws_moov_webhook_apply_active()). After SQL 91. Staging apply
// authorized (wave 10) from staging read-live run 39663914111.
export const AUTHORIZED_SQL109_MOOV_TRANSFER_WEBHOOK_STATUS = Object.freeze({
  key: 'sql109',
  filename: 'aws/workflows/sql/109_moov_transfer_webhook_status.sql',
  migration_id: '109_moov_transfer_webhook_status',
  // The commit that last authored the file bytes.
  commit: 'f8695e8b16dd73753fa0600891e6eb99e842dd9e',
  source_sha256: '228725d8ebb81803e0fd172d92d677640eaefd51c62616c691bf3bb8775662ea',
  // Owner's words 2026-10-21: "apply SQL 109 in production" (SQL 109 through the whole guarded
  // path, staging first).
  authorization: 'Owner approved 2026-10-21: staging apply (wave 10) from staging read-live run 39663914111',
  execute: true,
  // Staging read-live run 39663914111 (2026-10-21, main c92fe457b, executor UMqsKj8X...): the
  // function is absent (e0f02501... is the release engine's fingerprint of exactly that state).
  // SQL 91 applied, definer_writes ok, already_applied false, precondition_failures [].
  expected_live_definition_sha256: 'e0f02501f167f4bee2bbb8bc32c1e19b23deb5425a650c63102030531aa9a077',
  // Code-derived: releaseIntendedHash('sql109', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '925e018f0262556b8c43f872dc13ace4eeb36b411773189dc68592a37efb1982',
  function_identities: Object.freeze(['public.aws_moov_webhook_apply_transfer_status(text, text, text, text, text, text, text, text, text, text, timestamp with time zone)']),
});

// Homeowner pre-claim links 2026-10-22 staging pin: SQL 110 (DELETE on homeowner_ledger_tokens
// for checksops, under aws_write_homeowner_ledger_tokens; and the SECURITY DEFINER public
// homeowner upload writer public.aws_public_homeowner_ledger_upload, EXECUTE checksops only).
// No predecessor. Pending until a reviewed pin change records a staging read-live.
export const AUTHORIZED_SQL110_HOMEOWNER_PRECLAIM_LINKS = Object.freeze({
  key: 'sql110',
  filename: 'aws/workflows/sql/110_homeowner_preclaim_links.sql',
  migration_id: '110_homeowner_preclaim_links',
  // The commit that last authored the file bytes.
  commit: '810dde9b754cc752922ce9169b4f0fa893036ba4',
  source_sha256: '17055748984218ae646ea0de138626318a6c4de4c1c575be1e23fc8dd0422db4',
  // Owner's words 2026-10-22: "Apply SQL 110 to staging" (staging only; production separately).
  authorization: 'Owner approved 2026-10-22: staging apply (wave 11) from staging read-live run 39836749684',
  execute: true,
  // Staging read-live run 39836749684 (2026-10-22, main 6cf4c2f6b, after executor deploy run
  // 39836443329): the writer function absent, homeowner_ledger_tokens with no DELETE grant (other
  // write grant checksops UPDATE), definer_writes ok for the three tables, already_applied false,
  // precondition_failures [].
  expected_live_definition_sha256: '3fdbb3d323c1c0edab0c2ee7e4a6c1b08aa30c1a021c7d81899e95a616f186fd',
  // Code-derived: releaseIntendedHash('sql110', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'ae039876920fde43cba6c3d01ed9443f2d129ad11d23825ec3c120256fc21ac3',
  function_identities: Object.freeze(['public.aws_public_homeowner_ledger_upload(text, text, text, text, numeric, text)']),
});

// Tenant referral codes 2026-10-22 staging pin: SQL 111 (five SECURITY DEFINER functions,
// EXECUTE checksops only, the active-count helper the owner only: redeem a code into one
// referral_events row, the $5.00-per-referral maintenance credit capped at $25.00 a month, the
// tenant's summary and the platform owner's overview). No predecessor. Pending until a reviewed
// pin change records a staging read-live.
export const AUTHORIZED_SQL111_TENANT_REFERRAL_CODES = Object.freeze({
  key: 'sql111',
  filename: 'aws/workflows/sql/111_tenant_referral_codes.sql',
  migration_id: '111_tenant_referral_codes',
  // The commit that last authored the file bytes.
  commit: '2aab04de3c2f4c5e05c1929e2f04e68cc9e8233a',
  source_sha256: '49144697145cb6f6e2495041c22967cfd44263f8abb7fad5ef0953f1abb8e829',
  // Owner's words 2026-10-22: "Owner approved the SQL 111 staging apply on 2026-10-22" (staging only; production separately).
  authorization: 'Owner approved 2026-10-22: staging apply (wave 12) from staging read-live run 39874593011',
  execute: true,
  // Staging read-live run 39874593011 (2026-10-22, main 323206af2, after executor deploy run
  // 39874360848): the five functions absent, definer_writes ok for referral_events and tenants,
  // already_applied false, precondition_failures [].
  expected_live_definition_sha256: 'b78704b4d46b3ca88146d8368e09c630ead8930d3717e89287bf07bb46b86978',
  // Code-derived: releaseIntendedHash('sql111', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '0ca629155cf58f4f4033aa792cc0a8d817cd8692a1337ba85eb33716cf1c98fb',
  function_identities: Object.freeze([
    'public.aws_tenant_referral_active_count(uuid)',
    'public.aws_tenant_referral_credit_cents(uuid)',
    'public.aws_apply_referral_code(uuid, text)',
    'public.aws_tenant_referral_summary(uuid)',
    'public.aws_platform_owner_referral_overview()',
  ]),
});

// Moov invoices 2026-10-23 staging pin: SQL 112 (SELECT, INSERT, UPDATE, DELETE on moov_invoices
// and SELECT, INSERT on moov_invoice_customers, for checksops and authenticated: the table grants
// the production invoice handler needs, which only the supabase migration 20260819015105 granted).
// No predecessor. Staging apply authorized (wave 13) from staging read-live run 39963348904.
export const AUTHORIZED_SQL112_MOOV_INVOICE_TABLE_GRANTS = Object.freeze({
  key: 'sql112',
  filename: 'aws/workflows/sql/112_moov_invoice_table_grants.sql',
  migration_id: '112_moov_invoice_table_grants',
  // The commit that last authored the file bytes.
  commit: 'fcb2ead39b4bf3c58185a96abfc7e2b7b220bed9',
  source_sha256: '497e23e9b158d7d8287244b315ee1135cafb6fc955af05c0e1c60d0c5c44c7e4',
  // Owner's words 2026-10-23: "applying SQL 112 for parity." (staging apply and, separately, the production pin and apply).
  authorization: 'Owner approved 2026-10-23: staging apply (wave 13) from staging read-live run 39963348904',
  execute: true,
  // Staging read-live run 39963348904 (2026-10-23, main c74e7264c, after executor deploy run
  // 39962977351): checksops held SELECT only on moov_invoices and moov_invoice_customers,
  // authenticated none of the pinned lines; already_applied false, precondition_failures [].
  expected_live_definition_sha256: 'c606d5eda318a2336d5885b3675339ee98aed761c3aa620a7ced759b3c5eeb89',
  // Code-derived: releaseIntendedHash('sql112', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '7caba5ba4a322d54a3c55ca712966da58cf4358c0db81f95c142dabfc916f315',
  // The file creates, replaces and sets the ACL of no function.
  function_identities: Object.freeze([]),
});

// Payee setup 2026-10-23 staging pin: SQL 113 (the payee state columns on
// external_payment_recipients, origin provider_recipient in stakeholder_accounts_origin_check,
// SELECT on external_payment_recipients for checksops and authenticated, and six SECURITY DEFINER
// payee functions, EXECUTE checksops only). No predecessor. Staging apply authorized (wave 14)
// from staging read-live run 40018316361.
export const AUTHORIZED_SQL113_PAYEE_SETUP = Object.freeze({
  key: 'sql113',
  filename: 'aws/workflows/sql/113_payee_setup.sql',
  migration_id: '113_payee_setup',
  // The commit that last authored the file bytes.
  commit: '700feee792e4075aa7189c69bf8a8dfdfc59a0e4',
  source_sha256: '871d953df9ebb066601993ea6c36ec8162bd9664b813f27eccbf972e07d9f3ad',
  // Owner's words 2026-10-23: "Apply SQL 113 to staging" (staging apply only; the production pin and apply are separate).
  authorization: 'Owner approved 2026-10-23: staging apply (wave 14) from staging read-live run 40018316361',
  execute: true,
  // Staging read-live run 40018316361 (2026-10-23, main ac2860a5a, after executor deploy run
  // 40018037771): the six functions and seven payee columns absent, the four supabase-era columns
  // already the file's, the origin check not yet the five-value one, checksops SELECT (and UPDATE)
  // on external_payment_recipients; already_applied false, precondition_failures [].
  expected_live_definition_sha256: '88787a89c85585f25c18ea31d60740a6526522377a1b0d7b02e7902fe18970c1',
  // Code-derived: releaseIntendedHash('sql113', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '5984d321197bd03552da656381ea47b67220d8f0accac10214aa392fd26f81d7',
  function_identities: Object.freeze([
    'public.aws_payee_create(uuid, uuid, text, text, text, text, text, text, text, timestamp with time zone, uuid, uuid)',
    'public.aws_payee_reissue_link(uuid, text, timestamp with time zone)',
    'public.aws_payee_disconnect(uuid)',
    'public.aws_public_payee_by_token(text)',
    'public.aws_public_payee_record(text, text, jsonb)',
    'public.aws_payee_apply_status(text, text, text)',
  ]),
});

// Stakeholder accounts 2026-10-25 staging pin: SQL 114 (UPDATE (is_active, is_primary, account_type,
// homeowner_name, homeowner_email, updated_at) on stakeholder_accounts for checksops and
// authenticated: the column grant Settings > Stakeholder Accounts needs to remove a non-payee
// stakeholder and change a stakeholder's type; the restored database gave checksops SELECT only).
// No predecessor. Staging apply authorized (wave 15) from staging read-live run 40152706123.
export const AUTHORIZED_SQL114_STAKEHOLDER_SETTINGS_UPDATE_GRANT = Object.freeze({
  key: 'sql114',
  filename: 'aws/workflows/sql/114_stakeholder_accounts_settings_update_grant.sql',
  migration_id: '114_stakeholder_accounts_settings_update_grant',
  // The commit that last authored the file bytes.
  commit: '35e118aa56628f1820baf4f4666c6da75a3fa888',
  source_sha256: '484a6c17d8dd8d25108a7de15c2181d20fca645838f37b5cfe3081cfa986d811',
  // Owner's words 2026-10-25: "approve SQL 114 staging apply" (staging apply only; the production pin and apply are separate).
  authorization: 'Owner approved 2026-10-25: staging apply (wave 15) from staging read-live run 40152706123',
  execute: true,
  // Staging read-live run 40152706123 (2026-10-25, main cfc0829e5, after executor deploy run
  // 40152534378): no column grant on any of the six columns; already_applied false,
  // precondition_failures [].
  expected_live_definition_sha256: '8b5d1d4d49188412317a60036a392c27727852b246a1d59a9c2807cb17186e00',
  // Code-derived: releaseIntendedHash('sql114', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '809eba9b7f5d40b984f4f37562dfe5419ec2de50de103fc2699048eea5bf6c46',
  // The file creates, replaces and sets the ACL of no function.
  function_identities: Object.freeze([]),
});

// Partner payout 2026-10-25 staging pin: SQL 115 (public.sync_provider_stakeholder_account(uuid)
// replaced so a tenant with a Moov account in two environments keeps one active partner payout;
// the second insert broke moov-sync on staging, 2026-10-25; EXECUTE owner only).
// No predecessor. Staging apply authorized (wave 16) from staging read-live run 40240434651.
export const AUTHORIZED_SQL115_PROVIDER_STAKEHOLDER_ONE_PARTNER_PAYOUT = Object.freeze({
  key: 'sql115',
  filename: 'aws/workflows/sql/115_provider_stakeholder_one_partner_payout.sql',
  migration_id: '115_provider_stakeholder_one_partner_payout',
  // The commit that last authored the file bytes.
  commit: '3807a0c356825dc3ccd9bf5b83a62310f4127f87',
  source_sha256: '5902638017eec4581a5f9241e93d9343b56ed39374beb671df8e8784e22f11ab',
  // Owner's words 2026-10-25: "Approve SQL 115 staging apply" (staging apply only; the production pin and apply are separate).
  authorization: 'Owner approved 2026-10-25: staging apply (wave 16) from staging read-live run 40240434651',
  execute: true,
  // Staging read-live run 40240434651 (2026-10-25, main f5cc9ec, after executor deploy run
  // 40240193453): the restored supabase body with EXECUTE to PUBLIC and the owner;
  // already_applied false, precondition_failures [].
  expected_live_definition_sha256: '6dbf58792a5eb0f9863ac0a6e88265de6ec9931a9e7a31bac21d7b71f643bba0',
  // Code-derived: releaseIntendedHash('sql115', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '8aed39a49d988a60bdedac07a3a97f424a9de5c1499e4f50738f749326a62452',
  function_identities: Object.freeze([
    'public.sync_provider_stakeholder_account(uuid)',
  ]),
});

// Moov onboarding 2026-10-26 staging pin: SQL 116 (public.moov_onboarding_profiles.industry text,
// nullable, no default: the Moov industry of the business profile; Moov's form for Freedom
// Adjustment's new sandbox account listed Industry as required, staging 2026-10-26).
// Predecessor SQL 91 (which it supersedes). Staging apply authorized (wave 17) from staging read-live run 40336144625.
export const AUTHORIZED_SQL116_MOOV_ONBOARDING_PROFILE_INDUSTRY = Object.freeze({
  key: 'sql116',
  filename: 'aws/workflows/sql/116_moov_onboarding_profile_industry.sql',
  migration_id: '116_moov_onboarding_profile_industry',
  // The commit that last authored the file bytes.
  commit: 'eb945142973b8c1e2f435d57c11dd4dca797e0ef',
  source_sha256: '31217651d76753c9f76232f0bd2c64ab3fd9a36754ccda081fda18169437b8b8',
  // Owner's words 2026-10-26: "Approve SQL 116 staging apply and merge when green" (staging apply only; the production pin and apply are separate).
  authorization: 'Owner approved 2026-10-26: staging apply (wave 17) from staging read-live run 40336144625',
  execute: true,
  // Staging read-live run 40336144625 (2026-10-26, main d8d4e3b, after executor deploy run
  // 40335727438): no industry column, SQL 91 in place; already_applied false, precondition_failures [].
  expected_live_definition_sha256: 'd145c18e29fb0e309222d250e270f5750be7f23a8cbe336190d5c9d7bfd7d9dd',
  // Code-derived: releaseIntendedHash('sql116', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'c99fc953f7ab14c2c68647ed3bcfa3e0b50a5aa4888bdc9f9c71163392314ee1',
  // The file creates, replaces and sets the ACL of no function.
  function_identities: Object.freeze([]),
});

// Tenant lifecycle 2026-10-26 staging pin: SQL 117 (public.tenant_deactivations and the
// platform-owner functions that deactivate, reactivate or delete an empty tenant; owner item 8).
// No predecessor (the file checks SQL 96's audit table and SQL 102's column guard itself).
// Retired 2026-10-27, never applied anywhere: the staging apply (run 40434533070) rolled back with
// UNRELATED_MUTATION intended_state (the new table kept default-privilege grants). SQL 118 replaces it.
export const AUTHORIZED_SQL117_PLATFORM_OWNER_TENANT_LIFECYCLE = Object.freeze({
  key: 'sql117',
  filename: 'aws/workflows/sql/117_platform_owner_tenant_lifecycle.sql',
  migration_id: '117_platform_owner_tenant_lifecycle',
  // The commit that last authored the file bytes.
  commit: '98b8602e0274a1c7faf124261764fa51b0cc3391',
  source_sha256: '44cdef389446e528cc9633e5c8f845ba18c122a90a5ff276afb670856a61f00d',
  // Was 'Owner approved 2026-10-27: staging apply (wave 18) from staging read-live run 40431777849'
  // (execute true); retired after the staging apply rolled back, so it can never execute.
  authorization: 'Retired 2026-10-27: superseded by SQL 118 after staging apply run 40434533070 rolled back; never applied',
  execute: false,
  // Staging read-live run 40431777849 (2026-10-27, main 9d6f164, after executor deploy run
  // 40431581944): tenant_deactivations and the six functions absent; already_applied false,
  // precondition_failures [].
  expected_live_definition_sha256: 'dcfcb810a7d016f63451a3cf6ec00982be2f555fae087871885e49cc4b501956',
  // Code-derived: releaseIntendedHash('sql117', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'aceed4572b39db76bc12258f1f707ec4b6d78ebcec730a5dbee2bb1999677e00',
  function_identities: Object.freeze([
    'public.aws_tenant_activity_tables()',
    'public.aws_platform_owner_tenant_activity(uuid)',
    'public.aws_platform_owner_deactivate_tenant(uuid, text)',
    'public.aws_platform_owner_reactivate_tenant(uuid)',
    'public.aws_platform_owner_delete_empty_tenant(uuid, text)',
    'public.aws_platform_owner_deactivated_tenants()',
  ]),
});

// Tenant lifecycle 2026-10-27 staging pin: SQL 118 (SQL 117 plus the revoke of every non-owner grant
// on public.tenant_deactivations; SQL 117 is retired). Owner item 8.
// No predecessor (the file checks SQL 96's audit table and SQL 102's column guard itself).
// Staging apply authorized (wave 19) from staging read-live run 40436888477.
export const AUTHORIZED_SQL118_PLATFORM_OWNER_TENANT_LIFECYCLE = Object.freeze({
  key: 'sql118',
  filename: 'aws/workflows/sql/118_platform_owner_tenant_lifecycle.sql',
  migration_id: '118_platform_owner_tenant_lifecycle',
  // The commit that last authored the file bytes.
  commit: 'f055ae5b00ddaf8d11a2a20aae50238a664554e2',
  source_sha256: 'f10655a8f105436b4a020be5564186e335f1f6bb06f840742c939879bdba45a5',
  // Owner's words 2026-10-27: "Start the SQL 118 tooling PR", "Merge 1281 when green", then "Go" to the
  // staging read-live and staging pin (staging apply only; the staging apply run, the production pin
  // and apply are separate).
  authorization: 'Owner approved 2026-10-27: staging apply (wave 19) from staging read-live run 40436888477',
  execute: true,
  // Staging read-live run 40436888477 (2026-10-27, main 7cd3272, after executor deploy run
  // 40436720850): tenant_deactivations and the six functions absent; already_applied false,
  // precondition_failures [].
  expected_live_definition_sha256: '1b5eec31635d869abbabc9d4584674ee5852a27689629d9c199627d7c8653cde',
  // Code-derived: releaseIntendedHash('sql118', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '6f9e2ef349c397ab4df81337139776287e2b6e8a85d4108ae090604717476925',
  function_identities: Object.freeze([
    'public.aws_tenant_activity_tables()',
    'public.aws_platform_owner_tenant_activity(uuid)',
    'public.aws_platform_owner_deactivate_tenant(uuid, text)',
    'public.aws_platform_owner_reactivate_tenant(uuid)',
    'public.aws_platform_owner_delete_empty_tenant(uuid, text)',
    'public.aws_platform_owner_deactivated_tenants()',
  ]),
});

// Payment-account stakeholder sync 2026-10-27 staging pin: SQL 119 (EXECUTE on SQL 115's function
// sync_provider_stakeholder_account(uuid) for its owner only; PUBLIC, checksops and, where they
// exist, anon, authenticated and service_role revoked). Runs before SQL 115 in production so SQL
// 115's guard passes; no predecessor. Pending until a reviewed pin change records a staging read-live.
export const AUTHORIZED_SQL119_PROVIDER_STAKEHOLDER_SYNC_ACL = Object.freeze({
  key: 'sql119',
  filename: 'aws/workflows/sql/119_provider_stakeholder_sync_acl.sql',
  migration_id: '119_provider_stakeholder_sync_acl',
  // The commit that last authored the file bytes.
  commit: '7873e9b0c42431e6b5f3f135b1000f0e7dc4dc9c',
  source_sha256: 'aed7a418e5776f1eeb00f3eb67287bb3177ec4898c14105e44d1eeea5868a30b',
  authorization: 'pending',
  execute: false,
  expected_live_definition_sha256: null,
  // Code-derived: releaseIntendedHash('sql119', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '3d62a511f479415b3a30ec532583527dc0f457ef3e6a2810bdccfab707dc0888',
  // The function whose ACL the file sets (spec acl_functions); it creates or replaces none.
  function_identities: Object.freeze(['public.sync_provider_stakeholder_account(uuid)']),
});

// Usage 2026-10-27 staging pin: SQL 120 (usage events at Check Alt approval and at send time: the
// check_processing event when a Check Alt deposit is approved or accepted, the next-day / same-day
// fee per recipient when a send is posted, voids when it did not go through, the one-fee-per-leg
// unique index, a backfill from 2026-10-01). No predecessor. Staging apply authorized (wave 20)
// from staging read-live run 40545376358.
export const AUTHORIZED_SQL120_USAGE_EVENTS_AT_APPROVAL_AND_SEND = Object.freeze({
  key: 'sql120',
  filename: 'aws/workflows/sql/120_usage_events_at_approval_and_send.sql',
  migration_id: '120_usage_events_at_approval_and_send',
  // The commit that last authored the file bytes.
  commit: 'c5f5bc1122e050470e5fc3cef8a8c2acbe3a8389',
  source_sha256: 'aa7d44c3b0de31cec012bc04ece0591553fafb1a9f97f46f0b4a9168b10d6fc2',
  authorization: 'Owner approved 2026-10-27: staging apply (wave 20) from staging read-live run 40545376358',
  execute: true,
  // Staging read-live run 40545376358 (main 6505198, executor Br/C/qPsG...).
  expected_live_definition_sha256: 'f3c1dd26888ac9fce91721cad698d39ee99cdca80c4a7888f9cfea9043171e9d',
  // Code-derived: releaseIntendedHash('sql120', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'fc9d0e340d0a469440a8bbfd3d546ededbe4f035c12c584334a2a610c55ffc56',
  function_identities: Object.freeze([
    'public.aws_check_processing_price_cents(uuid)',
    'public.aws_record_checkalt_billing_event()',
    'public.aws_send_speed_fee_type(text)',
    'public.aws_send_speed_fee_cents(uuid, text)',
    'public.aws_record_send_speed_fee()',
  ]),
});

// Cash Jobs 2026-10-27 staging pin: SQL 121 (SELECT, INSERT, UPDATE, DELETE on cash_jobs,
// cash_job_line_items and cash_job_attachments for checksops and authenticated;
// sync_cash_job_check_payment() SECURITY DEFINER with search_path public, pg_temp and EXECUTE for its
// owner only; the cash-job payment recorded when a Check Alt deposit is approved or accepted, removed
// when it is then rejected). No predecessor. Staging apply authorized (wave 21) from staging
// read-live run 40588277757.
export const AUTHORIZED_SQL121_CASH_JOBS_PRODUCTION_GRANTS = Object.freeze({
  key: 'sql121',
  filename: 'aws/workflows/sql/121_cash_jobs_production_grants.sql',
  migration_id: '121_cash_jobs_production_grants',
  // The commit that last authored the file bytes.
  commit: '95069b2987728aa48ff1518903be218386398ff7',
  source_sha256: '72f1c189c4f218c477cea5f9974c40cbe1ff05b5cd4caf6f390e66636fd59ae6',
  authorization: 'Owner approved 2026-10-27: staging apply (wave 21) from staging read-live run 40588277757',
  execute: true,
  // Staging read-live run 40588277757 (main d20d599, executor 3k6z4Pa4...).
  expected_live_definition_sha256: '084deae36bb533c91124d12698b1adb29e5fa7b9ff53932aa293537bc573e76e',
  // Code-derived: releaseIntendedHash('sql121', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '2dd2ead6974cec45f2b88fc76c81a3cd48befa25cc63fe03133f9fe24593165e',
  // The function the file creates (spec functions), then the existing one whose attributes and ACL it
  // sets (spec acl_functions).
  function_identities: Object.freeze([
    'public.aws_record_cash_job_checkalt_payment()',
    'public.sync_cash_job_check_payment()',
  ]),
});

// Mortgage Desk 2026-10-27 staging pin: SQL 122 (the Mortgage Desk returns its work to the tenant:
// mortgage_handling_requests.return_emailed_at and six SECURITY DEFINER functions, five with EXECUTE
// for checksops (a Desk message and a Desk document on the request's check, the shipping details, the
// homeowner timeline row, the once-per-request "work returned" email claim) and the internal
// working-request check for the owner only). No predecessor. Staging apply authorized (wave 21)
// from staging read-live run 40588288300.
export const AUTHORIZED_SQL122_MORTGAGE_DESK_RETURN_TO_TENANT = Object.freeze({
  key: 'sql122',
  filename: 'aws/workflows/sql/122_mortgage_desk_return_to_tenant.sql',
  migration_id: '122_mortgage_desk_return_to_tenant',
  // The commit that last authored the file bytes.
  commit: '5872556730bdb89e125cc5356ce4e99ee5b868dc',
  source_sha256: 'b6f16b1dc615a78dfff87e488c543be72d79a8d2431246b2b0db0d0dbfbc12a8',
  authorization: 'Owner approved 2026-10-27: staging apply (wave 21) from staging read-live run 40588288300',
  execute: true,
  // Staging read-live run 40588288300 (main d20d599, executor 3k6z4Pa4...).
  expected_live_definition_sha256: 'e13856d7a75483b5785b6e791fd83fbe9da9a1b09f6c819480cee54388a62609',
  // Code-derived: releaseIntendedHash('sql122', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'd026eb9b5974a381900f2ef22066b9e408ffef86233195e14e5cdbd7ea619fe9',
  function_identities: Object.freeze([
    'public.aws_mortgage_desk_working_request(uuid, text[])',
    'public.aws_mortgage_desk_post_message(uuid, text)',
    'public.aws_mortgage_desk_attach_file(uuid, text, text, text, bigint, text, text)',
    'public.aws_mortgage_desk_update_shipping(uuid, jsonb)',
    'public.aws_mortgage_desk_completion_timeline(uuid)',
    'public.aws_mortgage_desk_return_email_claim(uuid)',
  ]),
});

// Check Alt 2026-10-28 staging pin: SQL 123 (a Check Alt deposit approved or accepted moves its check
// forward to Deposited; rejected, error, duplicate or returned after approval moves it to Returned, as
// record_check_return records a return; a one-time move of checks already approved and billed). Two
// SECURITY DEFINER functions with EXECUTE for the owner only and one trigger on checkalt_deposits that
// fires before SQL 120's and SQL 121's. No predecessor. Staging apply authorized (wave 22) from
// staging read-live run 40717225525.
export const AUTHORIZED_SQL123_CHECKALT_DEPOSIT_CHECK_STATUS = Object.freeze({
  key: 'sql123',
  filename: 'aws/workflows/sql/123_checkalt_deposit_check_status.sql',
  migration_id: '123_checkalt_deposit_check_status',
  // The commit that last authored the file bytes.
  commit: '525ff1647068d2824cf45d8b271b0525a774be9f',
  source_sha256: '8f742d9d853373ab0674d46d733ccdf2a9ede0c299f662b5e3b00991f240758f',
  authorization: 'Owner approved 2026-10-28: staging apply (wave 22) from staging read-live run 40717225525',
  execute: true,
  // Staging read-live run 40717225525 (main 6a7270f, executor ucqjAOPX...).
  expected_live_definition_sha256: 'b584e1cd4352837eb5515cd07e76900e055637d11c29214db036f912e6b6f6b9',
  // Code-derived: releaseIntendedHash('sql123', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'e982bd786ca1b7bd107d4156359b32d5032fcb0b5e7962c5b2fd457387c230fc',
  function_identities: Object.freeze([
    'public.aws_checkalt_mark_check_deposited(uuid, timestamp with time zone)',
    'public.aws_apply_checkalt_check_status()',
  ]),
});

// Mortgage Desk 2026-10-28 staging pin: SQL 124 (the Mortgage Desk sends a check's document for
// signature, reads the check's thread, files and signature requests, and posts homeowner timeline
// updates). Eight SECURITY DEFINER functions: seven with EXECUTE for checksops (the check's messages,
// files and signature requests, the storage-read check of a path, the create of a draft signature
// request, the record of its email sends, a homeowner timeline row) and the internal readable-request
// check for the owner only. No predecessor. Staging apply authorized (wave 23) from staging read-live
// run 40754712957.
export const AUTHORIZED_SQL124_MORTGAGE_DESK_SIGNATURE_AND_READS = Object.freeze({
  key: 'sql124',
  filename: 'aws/workflows/sql/124_mortgage_desk_signature_and_reads.sql',
  migration_id: '124_mortgage_desk_signature_and_reads',
  // The commit that last authored the file bytes.
  commit: '51fdd33dccbda35993ed4e1a3f42297979a7aa2a',
  source_sha256: '0b597e65eec3bbcf96fd685b757015645a58bd224c942bef6c66c251de2be76f',
  authorization: 'Owner approved 2026-10-28: staging apply (wave 23) from staging read-live run 40754712957',
  execute: true,
  // Staging read-live run 40754712957 (main 3606348, executor OWClSgc4...): the eight functions absent.
  expected_live_definition_sha256: '59fe6907e23de341e97d4aec548203d0cd7f7cf320b009e0e440d247d82a4db2',
  // Code-derived: releaseIntendedHash('sql124', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'daeeff54652d04b45bd7cbfb3e47f56209b90ce14c7410c32285e3cf8b129ccb',
  function_identities: Object.freeze([
    'public.aws_mortgage_desk_readable_request(uuid)',
    'public.aws_mortgage_desk_messages(uuid)',
    'public.aws_mortgage_desk_check_files(uuid)',
    'public.aws_mortgage_desk_signature_requests(uuid)',
    'public.aws_mortgage_desk_can_read_path(text[], text)',
    'public.aws_mortgage_desk_create_signature_request(uuid, text, text, text, jsonb, jsonb, timestamp with time zone)',
    'public.aws_mortgage_desk_record_signature_delivery(uuid, uuid, jsonb)',
    'public.aws_mortgage_desk_post_timeline(uuid, text, text)',
  ]),
});

// Security audit 2026-10-29 staging pin: SQL 125 (security_invoker on the four Supabase-era deposit
// views deposit_queue_scored, deposit_owner_performance, deposit_reminder_queue and
// deposit_aging_dashboard, so a query through them reads deposit_items, deposit_exceptions and
// deposit_attachments under their RLS). No function, grant or definition change. No predecessor.
// Staging apply authorized (wave 24) from staging read-live run 40886747687.
export const AUTHORIZED_SQL125_DEPOSIT_VIEWS_SECURITY_INVOKER = Object.freeze({
  key: 'sql125',
  filename: 'aws/workflows/sql/125_deposit_views_security_invoker.sql',
  migration_id: '125_deposit_views_security_invoker',
  // The commit that last authored the file bytes.
  commit: 'c0e9d1ee6b69a0e807db3b31493241826852ea28',
  source_sha256: 'fc8096a3e7b4b71b05edfc80815aeca43d45bcacff9bc7486065aed34ba4d943',
  authorization: 'Owner approved 2026-10-29: staging apply (wave 24) from staging read-live run 40886747687',
  execute: true,
  // Staging read-live run 40886747687 (main a0c5c51, executor carrying main 8b231c3's package): the four
  // views present with the reviewed definitions and no options.
  expected_live_definition_sha256: '9b31cf5dad3f82bf69fcddd03e0c26c0dc0fdd5ff6bd40137d1af316f1fd6541',
  // Code-derived: releaseIntendedHash('sql125', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'a041efa5d6b8e564c860974d2427415ec3e031a8a63daf43005e893e2d55ddea',
  function_identities: Object.freeze([]),
});

// Security audit 2026-10-29 staging pin: SQL 126 (finding 4, database part: the thirteen Supabase-era
// SECURITY DEFINER reads PR #1379 gates in the API check their caller themselves, same signatures,
// results, language, volatility and search_path; EXECUTE for checksops and the owner). No predecessor.
// Staging apply authorized (wave 25) from staging read-live run 40917478177.
export const AUTHORIZED_SQL126_DEFINER_READS_CALLER_GATES = Object.freeze({
  key: 'sql126',
  filename: 'aws/workflows/sql/126_definer_reads_caller_gates.sql',
  migration_id: '126_definer_reads_caller_gates',
  // The commit that last authored the file bytes.
  commit: '747fc1e00b207633cf3667d5abd26ae606f91829',
  source_sha256: '398fe16cc3bfb0940e922a15233c56109a7b6f4f3990da4180f5e4cb58028933',
  authorization: 'Owner approved 2026-10-29: staging apply (wave 25) from staging read-live run 40917478177',
  execute: true,
  // Staging read-live run 40917478177 (main 7d33d5c, executor carrying main's package from deploy run
  // 40917101622): the thirteen functions with their supabase bodies, EXECUTE PUBLIC and the owner.
  expected_live_definition_sha256: '04106521263eeeb423ac2c0dfbf5e1f1af5a52c89501b63ac742d6b25c5e1612',
  // Code-derived: releaseIntendedHash('sql126', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '3aebf853a375d7a668acf62c8877a7b6a0d5f791b73121b591acd9046b0510b2',
  function_identities: Object.freeze([
    'public.get_all_checks_safety_net()',
    'public.get_stuck_checks()',
    'public.get_deposit_ops_kpis()',
    'public.get_deposit_exception_kpis()',
    'public.get_deposit_aging_summary()',
    'public.get_check_dashboard_counts_for_tenant(uuid)',
    'public.get_loss_draft_dashboard_counts_for_tenant(uuid)',
    'public.get_tenant_check_usage(uuid, timestamp with time zone, timestamp with time zone)',
    'public.get_tenant_users_with_profiles(uuid)',
    'public.is_checkalt_enabled_for_tenant(uuid)',
    'public.get_check_claim_settlement(uuid)',
    'public.has_permission(uuid, text)',
    'public.get_check_unread_counts()',
  ]),
});

// Homeowner portal signing staging pin: SQL 127 (owner decision 2026-10-29, "Portal link is enough":
// SQL 83's endorse capability opens 'pending' as well as 'sent' insured endorsements, pending_signatures
// lists an open homeowner signer whose emailed link expired, and the new document_portal_signer returns
// the signer's existing token_hash and renews its expiry; EXECUTE for checksops and the owner). No
// predecessor. Staging apply authorized (wave 26) from staging read-live run 40947834848.
export const AUTHORIZED_SQL127_HOMEOWNER_PORTAL_SIGNING = Object.freeze({
  key: 'sql127',
  filename: 'aws/workflows/sql/127_homeowner_portal_signing.sql',
  migration_id: '127_homeowner_portal_signing',
  // The commit that last authored the file bytes.
  commit: '94dde846df58f8244e537f194be879d81a5ad14e',
  source_sha256: '4d2d311bad221c2d0e33370a56c1ebf00b0887d7286892954cf76eef0e107c33',
  authorization: 'Owner approved 2026-10-29: staging apply (wave 26) from staging read-live run 40947834848',
  execute: true,
  // Staging read-live run 40947834848 (main f0264d9, executor wr7SyRLn...): SQL 83's two bodies, the portal signer absent.
  expected_live_definition_sha256: '4b4af399a73a25e191d2f914cc074a3744c84fffbc8ce3e55f2adec2cf93dfe0',
  // Code-derived: releaseIntendedHash('sql127', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'c4936010132f2d542db796e50fe2d56d1aa3bae5133cdb53e8172978a5b2e190',
  function_identities: Object.freeze([
    'public.aws_public_homeowner_ledger_endorse_capability(text, uuid)',
    'public.aws_public_homeowner_pending_signatures(text)',
    'public.aws_public_homeowner_document_portal_signer(text, uuid)',
  ]),
});

// Contractor verification staging pin: SQL 128 (owner decision 2026-10-30, "There are no admin so B":
// contractor_verification_status reads the W-9 and insurance the contractor's tenants uploaded on
// Compliance & Docs instead of the dropped contractor_documents; EXECUTE for checksops and the owner;
// the orphan _trg_recompute_contractor_tier_from_docs() dropped). No predecessor. Staging apply
// authorized (wave 27) from staging read-live run 41042517205.
export const AUTHORIZED_SQL128_CONTRACTOR_VERIFICATION_FROM_COMPLIANCE = Object.freeze({
  key: 'sql128',
  filename: 'aws/workflows/sql/128_contractor_verification_from_compliance.sql',
  migration_id: '128_contractor_verification_from_compliance',
  // The commit that last authored the file bytes.
  commit: '213396a87526560d35bc5ce02c76a2ba06a13726',
  source_sha256: '19d5ea14967dd604bcb2e9ae7d90822a404de5c52ec07907e01ff6e0cee5a9cc',
  authorization: 'Owner approved 2026-10-30: staging apply (wave 27) from staging read-live run 41042517205',
  execute: true,
  // Staging read-live run 41042517205 (main add2bbfc9, executor /U7wVHb5...): the restored supabase function and the orphan docs trigger function present.
  expected_live_definition_sha256: '8bd6b42d189ff05b77e19d178ddba0229a0d2b6bca0a2d1d98221774fa8fbc5f',
  // Code-derived: releaseIntendedHash('sql128', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'ba4dcb2e43c233adf6109e5a89e7d6319dc993babcf3dbdcdfee261e6a33fbd7',
  function_identities: Object.freeze([
    'public.contractor_verification_status(uuid)',
  ]),
});

// Financial TOTP rate-limit staging pin: SQL 129 (finding 7 follow-up, owner 2026-10-30 "build SQL 129":
// consume_financial_totp_rate_limit also accepts 'code_check', the action the API sends for every
// authenticator-code check since finding 7; same body otherwise; no grant change). No predecessor.
// Retired 2026-10-30, never applied anywhere: the staging read-live (run 41081764481, main f2bb55b1,
// already_applied false, precondition_failures []) read the function without PUBLIC EXECUTE, while the
// file keeps the ACL and its fingerprint names PUBLIC, so the staging apply would roll back. SQL 130
// replaces it (owner 2026-10-30, "New combined fix"). Its pre-state was never recorded here.
export const AUTHORIZED_SQL129_FINANCIAL_TOTP_RATE_LIMIT_CODE_CHECK = Object.freeze({
  key: 'sql129',
  filename: 'aws/workflows/sql/129_financial_totp_rate_limit_code_check.sql',
  migration_id: '129_financial_totp_rate_limit_code_check',
  // The commit that last authored the file bytes.
  commit: 'b48a41b8dfd8629a677599f838cbe9dd56827f17',
  source_sha256: '7c4c5f8be1baf6acbdabd27884952c34fac729aea50c95d3bfb5fb8ba693905a',
  // Was 'pending' (execute false); retired before any approval, so it can never execute.
  authorization: 'Retired 2026-10-30: superseded by SQL 130 after staging read-live run 41081764481 found no PUBLIC EXECUTE; never applied',
  execute: false,
  expected_live_definition_sha256: null,
  // Code-derived: releaseIntendedHash('sql129', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '8be5fa81be5451803fa2df179fd592862c69020ecdbe429a66834cec1e78b85e',
  function_identities: Object.freeze([
    'public.consume_financial_totp_rate_limit(uuid, text, integer, integer)',
  ]),
});

// Financial TOTP rate-limit staging pin: SQL 130 (owner 2026-10-30 "New combined fix": SQL 129's
// consume_financial_totp_rate_limit with 'code_check' in the action allow-list, plus EXECUTE revoked
// from PUBLIC and granted to checksops on that one function; SQL 129 is retired). No predecessor.
// Staging apply authorized (wave 28) from staging read-live run 41087643551.
export const AUTHORIZED_SQL130_FINANCIAL_TOTP_RATE_LIMIT_CODE_CHECK_NO_PUBLIC = Object.freeze({
  key: 'sql130',
  filename: 'aws/workflows/sql/130_financial_totp_rate_limit_code_check_no_public.sql',
  migration_id: '130_financial_totp_rate_limit_code_check_no_public',
  // The commit that last authored the file bytes.
  commit: 'e08e422ce4ebc2c8879d43bdccb0575a9701114b',
  source_sha256: 'da17dd5d4a74bcf9c5b59dc13bf3a557e3488c5f36ab0b8431a2b8b67fefc561',
  authorization: 'Owner approved 2026-10-30: staging apply (wave 28) from staging read-live run 41087643551',
  execute: true,
  // Staging read-live run 41087643551 (main 81b188b97, executor WhquviZ/...): the proposed file's body without PUBLIC EXECUTE.
  expected_live_definition_sha256: 'cb2fd65bb580f9338cab728c2507a32b7589aee5e702d117c31e1862f98a5a19',
  // Code-derived: releaseIntendedHash('sql130', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '013549faba6166280b03df404ca23c1973870efad9f7d499d6a695be0de7246b',
  function_identities: Object.freeze([
    'public.consume_financial_totp_rate_limit(uuid, text, integer, integer)',
  ]),
});

// Financial TOTP staging pin: SQL 131 (owner 2026-10-30 "restart SQL 131 and the lockout fix": EXECUTE
// revoked from PUBLIC on the four financial TOTP enrollment functions the API calls as checksops, and
// granted to checksops, a no-op; SQL 103 / SQL 119's ACL-only shape). Predecessor SQL 130. Pending
// until a reviewed pin change records a staging read-live. Expected there: already_applied true (the
// proposed-file load on staging revoked PUBLIC, as SQL 130's read-live run 41087643551 showed for the
// fifth function), in which case the read-live is the staging acceptance and this pin stays pending,
// as SQL 119's did.
export const AUTHORIZED_SQL131_FINANCIAL_TOTP_FUNCTIONS_NO_PUBLIC = Object.freeze({
  key: 'sql131',
  filename: 'aws/workflows/sql/131_financial_totp_functions_no_public.sql',
  migration_id: '131_financial_totp_functions_no_public',
  // The commit that last authored the file bytes.
  commit: 'a532b0d1f367c7528d9628b988881427a21e2eb2',
  source_sha256: 'e7b5a8dfb70fda9226356a463ff25acf373a7c891321f55a53d8a92051546217',
  authorization: 'pending',
  execute: false,
  expected_live_definition_sha256: null,
  // Code-derived: releaseIntendedHash('sql131', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'a661533320d9b391cc9b5c5f2fade5632801060693a5205c4bf8391702fe90c7',
  // The functions whose ACL the file sets (spec acl_functions); it creates or replaces none.
  function_identities: Object.freeze([
    'public.financial_totp_upsert_enrollment(uuid, bytea, bytea, text)',
    'public.financial_totp_get_enrollment(uuid)',
    'public.financial_totp_mark_verified(uuid, bigint)',
    'public.financial_totp_status(uuid)',
  ]),
});

// Financial TOTP lockout staging pin: SQL 132 (owner 2026-10-30 "restart SQL 131 and the lockout fix":
// the new SECURITY DEFINER financial_totp_count_code_check(uuid) counts a code check before the API
// compares the code, locks the enrollment for 15 minutes at the tenth consecutive check without a
// success and refuses while locked; EXECUTE for checksops and the owner). Predecessor SQL 130.
// Staging apply authorized (wave 29) from staging read-live run 41113777003.
export const AUTHORIZED_SQL132_FINANCIAL_TOTP_CODE_CHECK_LOCKOUT = Object.freeze({
  key: 'sql132',
  filename: 'aws/workflows/sql/132_financial_totp_code_check_lockout.sql',
  migration_id: '132_financial_totp_code_check_lockout',
  // The commit that last authored the file bytes.
  commit: 'c2b69ed13d22313a4959bc65b4516983e838a5bd',
  source_sha256: 'ca91ce9c04e09715fa01f54fe9dc81a88cb22a3e0ea1e3994b9ffc63b55566eb',
  authorization: 'Owner approved 2026-10-30: staging apply (wave 29) from staging read-live run 41113777003',
  execute: true,
  // Staging read-live run 41113777003 (main 546dd7cb8, executor J75AEogm...): the function absent, everything else in place.
  expected_live_definition_sha256: 'e1a1d4edb115e3fa0881112e6759c2d7ee1e9d8c6b3e24a7611b655dcf75741f',
  // Code-derived: releaseIntendedHash('sql132', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '88828cb48d8b847cf177d57314bdbc0c8a1f49051958be5adb264a0c418ebd72',
  function_identities: Object.freeze([
    'public.financial_totp_count_code_check(uuid)',
  ]),
});

// Financial TOTP teammate reset staging pin: SQL 133 (owner 2026-10-30 "ok build the reset after SQL 131
// and the lockout fix": the new SECURITY DEFINER financial_totp_admin_reset_enrollment(uuid, uuid) deletes a
// teammate's financial_totp_enrollments row under the API's own gate, re-checked in the database;
// EXECUTE for checksops and the owner). No predecessor. Staging apply authorized (wave 30) from staging
// read-live run 41129536538.
export const AUTHORIZED_SQL133_FINANCIAL_TOTP_ADMIN_RESET_ENROLLMENT = Object.freeze({
  key: 'sql133',
  filename: 'aws/workflows/sql/133_financial_totp_admin_reset_enrollment.sql',
  migration_id: '133_financial_totp_admin_reset_enrollment',
  // The commit that last authored the file bytes.
  commit: '9bf17aa23c66bdaf0688de6d56eff99ad143f6e5',
  source_sha256: '2184701c42869cef45839bb68aec7a8275f303612576d426225d172d54c8e9a2',
  authorization: 'Owner approved 2026-10-30: staging apply (wave 30) from staging read-live run 41129536538',
  execute: true,
  // Staging read-live run 41129536538 (main 564b7baee, executor 0RDcYqTS...): the function absent, everything else in place.
  expected_live_definition_sha256: 'f3b1671e8617df78a20600b43fcfc6636739d78f235ef78d1cc7d1d68f2f909d',
  // Code-derived: releaseIntendedHash('sql133', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'edfef132ffea2b00a1b22e452b35a4232a14c81fbba832325d22ce8656a45459',
  function_identities: Object.freeze([
    'public.financial_totp_admin_reset_enrollment(uuid, uuid)',
  ]),
});

// Loss Draft escrow and draw records staging pin: SQL 134 (owner 2026-10-30: a monitored loss draft
// stays in Loss Draft to document escrow and disbursements; UPDATE (total_escrowed,
// draw_amount_requested, draw_stage, draw_amount_released, holdback_amount) on loss_draft_tracking
// and INSERT (loss_draft_id, draw_number, amount_requested, amount_released, release_date,
// released_at, status, notes, created_by) on loss_draft_releases, for checksops and authenticated).
// No predecessor. Staging apply authorized (wave 30) from staging read-live run 41130749260.
export const AUTHORIZED_SQL134_LOSS_DRAFT_ESCROW_WRITE_GRANTS = Object.freeze({
  key: 'sql134',
  filename: 'aws/workflows/sql/134_loss_draft_escrow_write_grants.sql',
  migration_id: '134_loss_draft_escrow_write_grants',
  // The commit that last authored the file bytes.
  commit: '05faad793cd360736420859f1b686e5956bc39dc',
  source_sha256: 'a9082d1369587a702014e10e443ab965c1608e99d14a193da900f7d35c91e03a',
  authorization: 'Owner approved 2026-10-30: staging apply (wave 30) from staging read-live run 41130749260',
  execute: true,
  // Staging read-live run 41130749260 (main 564b7baee): none of the fourteen columns granted.
  expected_live_definition_sha256: '7827f4c87e5bc9e7bd0def01d5f201a0a1fc26365480921896aa452e1403466d',
  // Code-derived: releaseIntendedHash('sql134', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'c046d1c91cc79596c103f154b043b5421cb1dc6ceaef45d87f2f6ea1c0073c7c',
  // The file creates, replaces and sets the ACL of no function.
  function_identities: Object.freeze([]),
});

// Check create staging pin: SQL 135 (staging "Upload & Analyze" refused 2026-10-31, POST
// /staging/workflow/checks 403 "permission denied for table check_intake_items"; INSERT on the
// twenty-four columns handleCreateCheck names, to checksops, and the same columns' INSERT revoked
// from authenticated). No predecessor. Staging apply authorized (wave 31) from staging read-live
// run 41214330222.
export const AUTHORIZED_SQL135_CHECK_CREATE_INSERT_GRANT = Object.freeze({
  key: 'sql135',
  filename: 'aws/workflows/sql/135_check_create_insert_grant.sql',
  migration_id: '135_check_create_insert_grant',
  // The commit that last authored the file bytes.
  commit: '71cda1678ed2a0d4b2314815ad65e2a5f2cad03f',
  source_sha256: 'a71a5f7f9da8c5784d517ebe198a91c3bbf8591a5f4824705c075317a47967e8',
  authorization: 'Owner approved 2026-10-31: staging apply (wave 31) from staging read-live run 41214330222',
  execute: true,
  // Staging read-live run 41214330222 (main c92da0bc5, executor 5FlB5t...): SQL 50's authenticated and checksops
  // INSERT on its twenty columns and SQL 89's checksops UPDATE on seventeen (SQL 51 never run in staging).
  expected_live_definition_sha256: '4dac49398757060deee5d636f193059e30cbe1ffdb33890122f79f026d144f33',
  // Code-derived: releaseIntendedHash('sql135', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '946e84beb5a459f55bdc1fb90d839dcfeb292901573e3e5fb6ceb24a65213a6d',
  // The file creates, replaces and sets the ACL of no function.
  function_identities: Object.freeze([]),
});

// Money-write staging pin: SQL 136 (security audit 2026-10-29 finding 14, step 2 of 2; owner decision
// 2026-10-31 (a), API first; owner 2026-11-01, "Complete sql 138 and 136"): three RESTRICTIVE policies TO
// authenticated on each of the 24 money tables, through the new SECURITY INVOKER aws_money_write_allowed().
// No predecessor (SQL 91's two GUC helpers are prerequisites). Staging apply authorized (wave 34) from staging
// read-live run 41313668204, taken after #1498's API was live in staging (overlay runs 41309572005 to
// 41310178084 and rebuild run 41313204838; ops/production-sql-136-apply.md).
export const AUTHORIZED_SQL136_MONEY_WRITE_RESTRICTIVE_POLICIES = Object.freeze({
  key: 'sql136',
  filename: 'aws/workflows/sql/136_money_write_restrictive_policies.sql',
  migration_id: '136_money_write_restrictive_policies',
  // The commit that last authored the file bytes.
  commit: '49c98b84a6e1ed66ca895e7c23d590ee736fcbdc',
  source_sha256: 'b10a380812a2708886c04d7cc24b74a329b2d1f566105dcf9b1e9f8c595e82e2',
  authorization: 'Owner approved 2026-11-01: staging apply (wave 34) from staging read-live run 41313668204',
  execute: true,
  // Staging read-live run 41313668204 (main 0e7488263, executor deploy run 41313488374): aws_money_write_allowed()
  // and all 72 gate policies absent, every prerequisite present, the four catalog counts 0 (no forced RLS, no
  // DEFINER writer without bypass, no INVOKER trigger or function writer). Equal to the derived pre-state.
  expected_live_definition_sha256: '6b404964de5ee203e126bc3ce78395c9a9e2fbf3a1e41eb0b5ccd8fa3e3ea150',
  // Code-derived: releaseIntendedHash('sql136', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'f8269d3e1f788d50ad0cbbb4b95829b3ee83b05cda91798c5f57491c8e5d26a7',
  function_identities: Object.freeze(['public.aws_money_write_allowed()']),
});

// Platform owner identity staging pin: SQL 137 (security audit 2026-10-29, finding 15: is_platform_owner()
// decided by the identity_accounts row only, the profiles.email branch removed; UPDATE, DELETE and
// TRUNCATE on identity_accounts revoked from PUBLIC, anon, authenticated and checksops). No predecessor.
// Staging apply authorized (wave 32) from staging read-live run 41234275408.
export const AUTHORIZED_SQL137_PLATFORM_OWNER_IDENTITY = Object.freeze({
  key: 'sql137',
  filename: 'aws/workflows/sql/137_platform_owner_identity.sql',
  migration_id: '137_platform_owner_identity',
  // The commit that last authored the file bytes.
  commit: '556626cb5135cc5cd8787c42edec8a3c5b07bc91',
  source_sha256: 'f1308cbdcb58ddcca23be9139dc32ebb28bc912ce5541327777a8027b843d5bb',
  authorization: 'Owner approved 2026-10-31: staging apply (wave 32) from staging read-live run 41234275408',
  execute: true,
  // Staging read-live run 41234275408 (main 7d845915e, executor m30FadRm...): is_platform_owner() "different",
  // EXECUTE for PUBLIC, authenticated, checksops and the owner; checksops UPDATE on identity_accounts. Not the
  // derived staging prediction 7349393d... (aws/rls/sql/10's body with those grants): the grants match, the
  // live function definition does not (its body is not printed by the read-live; SQL 137 replaces it whole).
  expected_live_definition_sha256: 'a2c2d856a21c52d47544fad05e0f0275a24a093421c8a7a7fbeea0e4bb329dfc',
  // Code-derived: releaseIntendedHash('sql137', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '9a88fca29d21f5537052f475f4133f05e89e002bdf00b22cfc3cf2cf78c6d8da',
  function_identities: Object.freeze([
    'public.is_platform_owner()',
  ]),
});

// Payee setup link staging pin: SQL 138 (security audit 2026-10-29 finding 18; owner 2026-10-31, "Okay,
// let's do option A and fix it correctly for SQL 138"): SQL 113's aws_public_payee_record refuses every
// event once the payee is verified (already_verified), so a leaked link cannot swap a verified bank. Needs
// SQL 113, whose function it replaces (release-sql-specs.mjs supersedes). Staging apply authorized
// (wave 33) from staging read-live run 41239902526.
export const AUTHORIZED_SQL138_PAYEE_SETUP_LINK_CLOSED_AFTER_VERIFICATION = Object.freeze({
  key: 'sql138',
  filename: 'aws/workflows/sql/138_payee_setup_link_closed_after_verification.sql',
  migration_id: '138_payee_setup_link_closed_after_verification',
  // The commit that last authored the file bytes.
  commit: 'c7c960f856c949a74eae9781573525828bada010',
  source_sha256: 'b4b3da5a22c18d69c143cf7e9f2add93be197304c65b70e11213d45b24392ef9',
  authorization: 'Owner approved 2026-10-31: staging apply (wave 33) from staging read-live run 41239902526',
  execute: true,
  // Staging read-live run 41239902526 (main ca7de0ab9, executor deploy run 41239673718):
  // aws_public_payee_record(text, text, jsonb) "different", EXECUTE for checksops and the owner, SQL 113
  // present, no successor applied, every prerequisite present. Equal to the derived staging prediction.
  expected_live_definition_sha256: 'ec36c29e3472a9777b4a1d08ff7c3da5c00b1dc70cb4b754ef5b04ff0e73633c',
  // Code-derived: releaseIntendedHash('sql138', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '9acaf809824101d8ef62098e6440ca5d06cda1bec4117118c53931130efadf48',
  // Code-derived: releaseSupersededIntendedHash('sql113', SQL 113 bytes, 'sql138', these bytes). After
  // SQL 138, SQL 113 counts as applied only when every other SQL 113 object matches.
  superseded_intended_sha256: Object.freeze({ sql113: 'b4e3cf0c6dec304d3121a45b964537abdc364391e279486046b48fe9e88464fa' }),
  function_identities: Object.freeze(['public.aws_public_payee_record(text, text, jsonb)']),
});

// Billing write policy staging pin: SQL 139 (staging billing write diagnostic #1515, main 1e51f8d3: a tenant
// member could not lock or update its own tenant_billing_accounts row; the authenticated write policy did not
// call aws_can_write_tenant): aws_write_tenant_billing_accounts replaced with the repository's SQL 24 policy,
// refused unless the live-only aws_write_tenant_billing_accounts_job is intact (as SQL 39). No predecessor.
// Staging apply authorized (wave 35) from staging read-live run 41367825238: the pre-state is the live drifted
// policy, whose text is unknown, so it is recorded as read, never derived (ops/production-sql-139-apply.md).
export const AUTHORIZED_SQL139_TENANT_BILLING_ACCOUNTS_WRITE_POLICY_RECONCILE = Object.freeze({
  key: 'sql139',
  filename: 'aws/workflows/sql/139_tenant_billing_accounts_write_policy_reconcile.sql',
  migration_id: '139_tenant_billing_accounts_write_policy_reconcile',
  // The commit that last authored the file bytes.
  commit: '6f72d3e25ad63bab6b78551ec8932d4f42c32093',
  source_sha256: 'cfe8e15d93b0461d27f31d5c0652e08bb42a4c19ea53932e1ed7306ca1e5e776',
  authorization: 'Owner approved 2026-11-02: staging apply (wave 35) from staging read-live run 41367825238',
  execute: true,
  // Staging read-live run 41367825238 (main 383f8a89, executor deploy run 41367591449): already_applied false,
  // precondition_failures [], prerequisites_missing [], billing_table_rls_enabled, billing_write_policy_permissive_all
  // and billing_job_policy_intact 1. The live drifted policy as read; not derivable from any file.
  expected_live_definition_sha256: '8727ecb1f834f9623c1ea7f568621f64a4212dadf3d28a5a7741a6a542cdb22f',
  // Code-derived: releaseIntendedHash('sql139', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '17f07a31e274899a50f53877dc1df48839614ba6148047a4321000e474bd446d',
  function_identities: Object.freeze([]),
});

// Wallet funding settings staging pin: SQL 140 (staging WalletOps automatic funding save refused 2026-11-02,
// POST /staging/functions/v1/save-tenant-wallet-funding-settings 403 "permission denied for table
// tenant_wallet_funding_settings"; column INSERT on the twelve columns the save inserts and column UPDATE on
// the twelve it updates, to checksops). No predecessor. Staging apply authorized (wave 36) from staging
// read-live run 41452217978: no column grant on the thirteen columns, the derived pre-state
// (ops/production-sql-140-apply.md).
export const AUTHORIZED_SQL140_WALLET_FUNDING_SETTINGS_WRITE_GRANTS = Object.freeze({
  key: 'sql140',
  filename: 'aws/workflows/sql/140_wallet_funding_settings_write_grants.sql',
  migration_id: '140_wallet_funding_settings_write_grants',
  // The commit that last authored the file bytes.
  commit: 'c49746755be9f05015a8967790624d040276477d',
  source_sha256: '7961cf7c68d56555f7135eb290a29c2c4d71fc3accead6d77908306f600d24c3',
  authorization: 'Owner approved 2026-11-02: staging apply (wave 36) from staging read-live run 41452217978',
  execute: true,
  // Staging read-live run 41452217978 (main d2b7fb756, executor deploy run 41451778243): already_applied false,
  // precondition_failures [], prerequisites_missing [], all thirteen columns acl []. Equal to the derived pre-state.
  expected_live_definition_sha256: 'fa08a3db73806391d757885c9165d0f1bf56a4571a22b1a32e2e63c73578952d',
  // Code-derived: releaseIntendedHash('sql140', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '6157ad0d9a04d119c2f4c6b289470c302f16626de6b5d3e32ff25a93f161ea5b',
  // The file creates, replaces and sets the ACL of no function.
  function_identities: Object.freeze([]),
});

// Permanent vendor payees staging pin: SQL 141 (owner decision 2026-11-03: the platform owner marks permanent
// vendor organizations; a tenant adds a vendor as a payee by its Partner Code, with no partnership and no shared
// record; nothing moves money). Two new tables (vendor_tenants, tenant_vendor_payees; RLS on, one SELECT policy
// each, SELECT for checksops and authenticated) and three SECURITY DEFINER functions (EXECUTE checksops and the
// owner). No predecessor. Staging apply authorized (wave 56) from staging read-live run 43474483441: the pre-state, every
// object absent, equals the derived one (ops/production-sql-141-apply.md).
export const AUTHORIZED_SQL141_PERMANENT_VENDOR_PAYEES = Object.freeze({
  key: 'sql141',
  filename: 'aws/workflows/sql/141_permanent_vendor_payees.sql',
  migration_id: '141_permanent_vendor_payees',
  // The commit that last authored the file bytes.
  commit: '506b72e271622ba12cb56bb17326d8450d90141a',
  source_sha256: '547a1ffe3ec4d6ae9aaa00432486791e721c712c07733bd72a7ba9408708fa88',
  authorization: 'Owner approved 2026-11-13: staging apply (wave 56) from staging read-live run 43474483441',
  execute: true,
  // Staging read-live run 43474483441 (main a03684a89, executor current per inspect run 43473964416): already_applied false,
  // precondition_failures [], prerequisites_missing []. Equal to the derived pre-state (every object absent).
  expected_live_definition_sha256: '16522f0a99f22410a73e4a80e10e48a10a08162171345d72e0f72bc47338982f',
  // Code-derived: releaseIntendedHash('sql141', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '4d50013eb0b30808a2a13a97b4a1700b33a833a943bbad865627b77aaf836729',
  function_identities: Object.freeze([
    'public.aws_vendor_payee_add(uuid, text)',
    'public.aws_vendor_payee_remove(uuid, uuid)',
    'public.aws_platform_owner_set_tenant_vendor(uuid, boolean)',
  ]),
});

// Mortgage company tenant-admin write staging pin: SQL 142 (owner decision 2026-11-04, "Option 2": tenant admins
// may add and edit the shared mortgage company directory; deactivating, reactivating and deleting stay
// platform-owner only). Two PERMISSIVE policies TO authenticated on public.mortgage_companies
// (aws_insert_mortgage_companies_tenant_admin FOR INSERT, aws_update_mortgage_companies_tenant_admin FOR UPDATE),
// on public.aws_is_tenant_manager_admin() AND is_active; the platform-owner policy unchanged. No predecessor.
// Staging apply authorized (wave 37) from staging read-live run 41927312617: the pre-state, both policies absent,
// equals the derived one (ops/production-sql-142-apply.md).
export const AUTHORIZED_SQL142_MORTGAGE_COMPANIES_TENANT_ADMIN_WRITE = Object.freeze({
  key: 'sql142',
  filename: 'aws/workflows/sql/142_mortgage_companies_tenant_admin_write.sql',
  migration_id: '142_mortgage_companies_tenant_admin_write',
  // The commit that last authored the file bytes.
  commit: '10ef4ea130bf4f601132f61f1a00cfa1f08721f2',
  source_sha256: 'f140e75d67cdb67efa4c4ab21aa5d6bb04fb924a0b010c4496b48ab9fc4b156b',
  authorization: 'Owner approved 2026-11-04: staging apply (wave 37) from staging read-live run 41927312617',
  execute: true,
  // Staging read-live run 41927312617 (main 7e17ab760, executor deploy run 41926865597): already_applied false,
  // precondition_failures [], prerequisites_missing []. Equal to the derived pre-state (both policies absent).
  expected_live_definition_sha256: 'ae3be52e6cdd57b9ba779e573a0e1cdab53c793a63893044fb124efbe81238f3',
  // Code-derived: releaseIntendedHash('sql142', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '2cff3727e102a6dd7ed116b9ae6348a3725362b573c62fcc5050acec0bf10a69',
  function_identities: Object.freeze([]),
});

// Mortgage company member write and delete-when-unused staging pin: SQL 143 (owner decisions 2026-11-05: "Remove
// should delete it. It can always be added again later, anyone can do this, mortgage agents should be able to share
// and edit list", then "1" = delete only when unused). Any member of any tenant or an active mortgage desk agent may
// add, edit and delete active rows of public.mortgage_companies (public.aws_can_edit_mortgage_company_directory();
// three PERMISSIVE policies TO authenticated replace SQL 142's two), and the BEFORE DELETE OR UPDATE OF id trigger
// aws_mortgage_company_in_use_guard (public.aws_mortgage_company_in_use_guard(), SECURITY DEFINER, row_security off)
// refuses a delete while a claim, loss draft or check case uses the company (SQLSTATE MC143). Predecessor and
// supersedes SQL 142. Staging apply authorized (wave 38) from staging read-live run 42020037212: the pre-state, SQL 142's
// two policies and nothing of SQL 143, equals the derived one (ops/production-sql-143-apply.md).
export const AUTHORIZED_SQL143_MORTGAGE_COMPANIES_MEMBER_DELETE_UNUSED = Object.freeze({
  key: 'sql143',
  filename: 'aws/workflows/sql/143_mortgage_companies_member_delete_unused.sql',
  migration_id: '143_mortgage_companies_member_delete_unused',
  // The commit that last authored the file bytes.
  commit: '7abd8b6edf470525baf3fad8f5be05597364fe33',
  source_sha256: '77705dd93494f4353a70b99b0db956ce764aaca0f38e5916b0187f7eb7bbb76c',
  authorization: 'Owner approved 2026-11-05: staging apply (wave 38) from staging read-live run 42020037212',
  execute: true,
  // Staging read-live run 42020037212 (main 6498b1fb0, executor deploy run 42019363178): already_applied false,
  // precondition_failures []. Equal to the derived pre-state (SQL 142's two policies, nothing of SQL 143).
  expected_live_definition_sha256: 'c62a1b0b337cca713cd8551f1a1c70f507ef451e40731baa6e8479abae51038d',
  // Code-derived: releaseIntendedHash('sql143', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'd14d6ac55a8cc18c49d502cb508ddcb3a03969b7d196843224156d4ef0483029',
  function_identities: Object.freeze([
    'public.aws_can_edit_mortgage_company_directory()',
    'public.aws_mortgage_company_in_use_guard()',
  ]),
});

// Incoming transfers read staging pin: SQL 144 (owner 2026-11-06: "yes build it, include partner payments as income
// not tax"). The new SECURITY DEFINER public.get_tenant_incoming_transfers(uuid) lets an organization read the send
// legs another organization addressed to it (payment_transfers destination_tenant_id), under the API's tenant gate
// re-checked in the database (aws_can_access_tenant, 42501); narrow columns, check context only for a check the sender
// shares with it; EXECUTE for checksops and the owner. No predecessor. Staging apply authorized (wave 39) from staging
// read-live run 42304378701: the pre-state, the function absent and everything else in place, equals the derived one
// (ops/production-sql-144-apply.md).
export const AUTHORIZED_SQL144_TENANT_INCOMING_TRANSFERS = Object.freeze({
  key: 'sql144',
  filename: 'aws/workflows/sql/144_tenant_incoming_transfers.sql',
  migration_id: '144_tenant_incoming_transfers',
  // The commit that last authored the file bytes.
  commit: '87c3e193b8a962022df8ca2306e71b94721c3e6a',
  source_sha256: '9192e338ea4e54d2690e0ebde71754292394c52f1bac09c3af5fd3fb4b309865',
  authorization: 'Owner approved 2026-11-06: staging apply (wave 39) from staging read-live run 42304378701',
  execute: true,
  // Staging read-live run 42304378701 (main b5912204f, executor deploy run 42303787295): already_applied false,
  // precondition_failures []. Equal to the derived pre-state (the function absent).
  expected_live_definition_sha256: '428d394e88ce45840806f7a6c93ed63d40178c0376c8a70843197bf28dccb88e',
  // Code-derived: releaseIntendedHash('sql144', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'ac458869cda99ec85cb42e31f5ba80ced29cbf227a81058379e086b0ffb924c2',
  function_identities: Object.freeze([
    'public.get_tenant_incoming_transfers(uuid)',
  ]),
});

// Fee collection leg staging pin: SQL 145 (owner 2026-11-07: "build the fee leg fix"). The platform owner's fee
// collection could not save its payment_transfers leg since SQL 90 (no INSERT policy admits the platform owner for a
// tenant it is not a member of; production 2026-11-06T22:53:11Z, 42501 on collection_insert_leg). The new SECURITY
// DEFINER public.aws_platform_owner_insert_billing_collection_leg(...) inserts only a tenant-collection-v2 leg of an
// existing obligation, for the platform owner on a server write path; EXECUTE for checksops and the owner. No
// predecessor (SQL 136's aws_money_write_allowed() is a prerequisite). Staging apply authorized (wave 40) from staging
// read-live run 42331198486: the pre-state, the function absent and everything else in place, equals the derived one
// (ops/production-sql-145-apply.md).
export const AUTHORIZED_SQL145_PLATFORM_OWNER_BILLING_COLLECTION_LEG = Object.freeze({
  key: 'sql145',
  filename: 'aws/workflows/sql/145_platform_owner_billing_collection_leg.sql',
  migration_id: '145_platform_owner_billing_collection_leg',
  // The commit that last authored the file bytes.
  commit: 'e15aef7cc0f826240a1588eabc2a3822a3df94fa',
  source_sha256: 'ea57a69cf7f2000157898590c5bfbe5224ff1f135b599e82bb18018a8d22cc77',
  authorization: 'Owner approved 2026-11-07: staging apply (wave 40) from staging read-live run 42331198486',
  execute: true,
  // Staging read-live run 42331198486 (main ddb8b1d50, executor deploy run 42330773622): already_applied false,
  // precondition_failures []. Equal to the derived pre-state (the function absent).
  expected_live_definition_sha256: 'c622469dcfbfc0ad8f54c0bb038457b9eb3247a17ee0c855390ddc709ee1d594',
  // Code-derived: releaseIntendedHash('sql145', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'a44d93bddc3a90149ec2eaa9279d4695193db8f5eb190463f239d7cb130f435a',
  function_identities: Object.freeze([
    'public.aws_platform_owner_insert_billing_collection_leg(uuid, text, text, text, bigint, text, text, uuid, text, text, text, text, jsonb)',
  ]),
});

// Moov status catch-up writes staging pin: SQL 146 (owner 2026-11-07: "build the catch-up update fix"). The catch-up
// apply runs as the platform owner, who is not a member of the tenants; payment_transfers' UPDATE policies are
// membership-only since SQL 90 and apply to SELECT ... FOR UPDATE, so its lock found no row (production run
// 42395949680, catch_up_state_changed_since_plan) and a fee leg's UPDATE finds none either. The new SECURITY DEFINER
// public.aws_moov_catch_up_lock_rows(...) and public.aws_moov_apply_collection_leg_status(...) lock the rows and write
// one tenant-collection-v2 leg's Moov status, only for the platform owner (the leg writer also with no user) in the
// Moov webhook apply context; EXECUTE for checksops and the owner. No predecessor (SQL 91's
// aws_moov_webhook_apply_active() is a prerequisite). Staging apply authorized (wave 41) from staging read-live run
// 42403055167: the pre-state, both functions absent and everything else in place, equals the derived one
// (ops/production-sql-146-apply.md).
export const AUTHORIZED_SQL146_MOOV_STATUS_CATCH_UP_WRITES = Object.freeze({
  key: 'sql146',
  filename: 'aws/workflows/sql/146_moov_status_catch_up_writes.sql',
  migration_id: '146_moov_status_catch_up_writes',
  // The commit that last authored the file bytes.
  commit: '9229c8f9e1413d43114c5a6879e8f628d6f95c53',
  source_sha256: '327ee73d4ce01a4b2050c98accb439588fcddb20ed2d645ca62922e13431bc8c',
  authorization: 'Owner approved 2026-11-07: staging apply (wave 41) from staging read-live run 42403055167',
  execute: true,
  // Staging read-live run 42403055167 (main 73610863c, executor deploy run 42402669624): already_applied false,
  // precondition_failures []. Equal to the derived pre-state (both functions absent).
  expected_live_definition_sha256: '1ef789645da5ce865cbb095bea1eff6775a4bedc87251e8152f41a771e659c40',
  // Code-derived: releaseIntendedHash('sql146', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'ef55e1feace25188bff4890393be472deac6cdfe64e06951e53279f12641488b',
  function_identities: Object.freeze([
    'public.aws_moov_catch_up_lock_rows(text, text, uuid[])',
    'public.aws_moov_apply_collection_leg_status(text, text, bigint, text, text, text, timestamp with time zone)',
  ]),
});

// External disbursement record staging pin: SQL 147 (owner 2026-11-09: "apply SQL 147 in staging"). A payment made
// outside ChecksOps could not be recorded on AWS: both screens wrote public.disbursement_batches and
// public.disbursement_splits from the browser through /data/write, which refuses both tables (write-allowlist
// FINANCIAL_OR_PROVIDER_TABLES). The new SECURITY DEFINER public.aws_record_external_disbursement(uuid, uuid, jsonb,
// text) writes one completed batch and one settled external_check split per payee in one transaction, only for a
// member of the tenant (SQL 90's aws_can_write_tenant), the check locked FOR UPDATE, idempotent by key and never
// above the amount still available; EXECUTE for checksops and the owner. No predecessor (SQL 90's
// aws_can_write_tenant(uuid) is a prerequisite). Staging apply authorized (wave 42) from staging read-live run
// 42833250784: the pre-state, the function absent and everything else in place, equals the derived one
// (ops/production-sql-147-apply.md).
export const AUTHORIZED_SQL147_EXTERNAL_DISBURSEMENT_RECORD = Object.freeze({
  key: 'sql147',
  filename: 'aws/workflows/sql/147_external_disbursement_record.sql',
  migration_id: '147_external_disbursement_record',
  // The commit that last authored the file bytes.
  commit: '8898fa5c63516d125d1742528616893b1540c9c4',
  source_sha256: 'd503b5b6cc1e92b727dee5a6a47f754a4bda864e831d6b47b1d21f082f2f4c4f',
  authorization: 'Owner approved 2026-11-10: staging apply (wave 42) from staging read-live run 42833250784',
  execute: true,
  // Staging read-live run 42833250784 (main 3fe023b75, executor deploy run 42830157593): already_applied false,
  // precondition_failures []. Equal to the derived pre-state (the function absent).
  expected_live_definition_sha256: 'a60b06089007f083007ac7b24ae41cdd1cd33b0cbd04c63985c09faa9b666286',
  // Code-derived: releaseIntendedHash('sql147', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '8080fbd7c4c24ed07251584b47b6507b0ee07095645c73c3cded7f12f3acd499',
  function_identities: Object.freeze([
    'public.aws_record_external_disbursement(uuid, uuid, jsonb, text)',
  ]),
});

// Second mortgagee link staging pin: SQL 148 (owner 2026-11-10: "build the second-mortgagee fix"; tooling: "build the
// SQL 148 tooling and merge it when green"). Send to Mortgage Desk could not send a 2nd mortgagee while the 1st request
// was open: the unique index public.mortgage_handling_requests_one_open_per_check (Supabase migration 20260715110727)
// allows one open request per check, and no tenant may UPDATE endorsement_order / total_mortgagees. The file
// redefines that index in place, keyed on (check_intake_item_id, COALESCE(endorsement_order, 1)) for open requests
// (only from the Supabase definition or its own; anything else refuses), and adds the SECURITY DEFINER
// public.aws_link_second_mortgagee(uuid, uuid), which links the two requests 1 of 2 / 2 of 2 for a member of the tenant
// (SQL 90's aws_can_write_tenant), both rows locked FOR UPDATE; EXECUTE for checksops and the owner. No predecessor.
// Staging apply authorized (wave 43) from staging read-live run 42901109448: the pre-state, the function absent and the
// index at the Supabase definition, everything else in place, equals the derived one (ops/production-sql-148-apply.md).
export const AUTHORIZED_SQL148_SECOND_MORTGAGEE_LINK = Object.freeze({
  key: 'sql148',
  filename: 'aws/workflows/sql/148_second_mortgagee_link.sql',
  migration_id: '148_second_mortgagee_link',
  // The commit that last authored the file bytes.
  commit: 'ac6567f2aecb8af11e50b6d8a3dc1d8e0f302751',
  source_sha256: 'f87ea6d7b9284b86abf4fdd1aea8e219cdf51329b6a24ac73dc5cebcd64999c5',
  authorization: 'Owner approved 2026-11-10: staging apply (wave 43) from staging read-live run 42901109448',
  execute: true,
  // Staging read-live run 42901109448 (main 952c4139e, executor deploy run 42900220555): already_applied false,
  // precondition_failures []. Equal to the derived pre-state (the function absent, the index at the Supabase definition).
  expected_live_definition_sha256: '508588e6cd7d48ca74411aba8e0220842e0490bde69a881d362966f77e54d862',
  // Code-derived: releaseIntendedHash('sql148', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '0ea9b78f674241215a46bbcfd5452ade00d472416b51cefdcd423258b525127b',
  function_identities: Object.freeze([
    'public.aws_link_second_mortgagee(uuid, uuid)',
  ]),
});

// External disbursement up to the check amount staging pin: SQL 150 (owner 2026-11-10: "I want to be able to record up to
// the check amount"; tooling: "build the SQL 150 tooling and merge it when green"). Recording an outside payment on the
// check's Funds tab was refused above the check amount less the saved PA fee: SQL 147's
// public.aws_record_external_disbursement(uuid, uuid, jsonb, text) subtracts the PA fee from the amount available. The
// file replaces that function in place with one change, the PA fee no longer subtracted (available = the check amount
// less this tenant's live splits and Moov send legs); everything else is SQL 147's, EXECUTE for checksops and the owner.
// Predecessor and supersedes SQL 147 (release-sql-specs.mjs). Staging apply authorized (wave 44) from staging read-live
// run 42928033292: the pre-state, the function exactly as SQL 147 left it, equals the derived one
// (ops/production-sql-150-apply.md).
export const AUTHORIZED_SQL150_EXTERNAL_DISBURSEMENT_UP_TO_CHECK_AMOUNT = Object.freeze({
  key: 'sql150',
  filename: 'aws/workflows/sql/150_external_disbursement_up_to_check_amount.sql',
  migration_id: '150_external_disbursement_up_to_check_amount',
  // The commit that last authored the file bytes.
  commit: '07271dfa132474ff8536173fecf4ebde1c2f8245',
  source_sha256: 'b470f8ecb12d85f2a51d470d9a408d8e2012d720388eb1bcc4d3fbccfc8a31dc',
  authorization: 'Owner approved 2026-11-11: staging apply (wave 44) from staging read-live run 42928033292',
  execute: true,
  // Staging read-live run 42928033292 (main 1ecbe3452, executor deploy run 42927303051): already_applied false,
  // precondition_failures []. Equal to the derived pre-state (the function as SQL 147 left it).
  expected_live_definition_sha256: '650ad0d486b5eebdf647e4c25a56c8776ed7a412d8735cfc83aad1d449b959fa',
  // Code-derived: releaseIntendedHash('sql150', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '48d61bb31da60ca6f52d2691e3f3a95de9ce33347725a32e9b95b4939ff1bb13',
  function_identities: Object.freeze([
    'public.aws_record_external_disbursement(uuid, uuid, jsonb, text)',
  ]),
});

// Invoice fee and failed deposit fee staging pin: SQL 152 (owner 2026-11-10: "work on these fixes"; 2026-11-11: "Yes" to
// SQL 152 and its tooling). The SaaS Subscription Agreement charges $0.30 per invoice sent (3.6) and $2.00 per failed
// deposit (3.7), and nothing recorded either. The file records both as check_billing_events (triggers on moov_invoices and
// checkalt_deposits), adds the one-row public.tenant_usage_fee_launch (no grant to anyone: every non-owner grant revoked,
// default-privilege grants included, as SQL 118) and four breakdown columns on tenant_maintenance_payments. It replaces
// SQL 149, never applied (its table would have kept the default-privilege grants). No predecessor (release-sql-specs.mjs).
// Staging apply authorized (wave 45) from staging read-live run 42945948226: the pre-state, everything absent with SQL 120
// applied, equals the derived one (ops/production-sql-152-apply.md).
export const AUTHORIZED_SQL152_INVOICE_AND_FAILED_DEPOSIT_FEES = Object.freeze({
  key: 'sql152',
  filename: 'aws/workflows/sql/152_invoice_and_failed_deposit_fees.sql',
  migration_id: '152_invoice_and_failed_deposit_fees',
  // The commit that last authored the file bytes.
  commit: '3fea91f6f7a6bee0de623ebcc2f0b65de2ccb4f3',
  source_sha256: 'b646207d09771e5b06f28702d1e442591282a434c5f4a9cdebfbb755384feeb8',
  authorization: 'Owner approved 2026-11-11: staging apply (wave 45) from staging read-live run 42945948226',
  execute: true,
  // Staging read-live run 42945948226 (main 6d19dad33, executor deploy run 42945571224): already_applied false,
  // precondition_failures []. Equal to the derived pre-state (everything absent).
  expected_live_definition_sha256: '99c391367eaf941dae2a89cf78d72ae87fff5559d2fc3c26ad7acc691f1a4a5e',
  // Code-derived: releaseIntendedHash('sql152', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '6cf7d044d2db1e3e14f44815a573348b4180345d8fecc67079a95d480378ffce',
  function_identities: Object.freeze([
    'public.aws_usage_fee_launched_at()',
    'public.aws_invoice_fee_cents()',
    'public.aws_failed_deposit_fee_cents()',
    'public.aws_record_invoice_fee()',
    'public.aws_record_failed_deposit_fee()',
  ]),
});

// Second mortgage company fee staging pin: SQL 153 (owner 2026-11-10/11: "Flat $5", "it should be an additional $5 if 2
// mortgage companies are on check"; tooling "Option B"). The partial unique index
// check_billing_events_one_second_mortgagee_per_check and two integer columns on tenant_maintenance_payments. The file's
// step 1 (rewrite a live CHECK on check_billing_events.event_type from its live values) is not modelled: the tooling
// requires that no such CHECK exists (no_event_type_check, release-sql-specs.mjs), so step 1 is a no-op wherever it
// applies. Staging apply authorized (wave 49) from staging read-live run 43115484335: event_type_checks 0, the index and both
// columns absent, equal to the derived state (ops/production-sql-153-apply.md).
export const AUTHORIZED_SQL153_SECOND_MORTGAGEE_FEE = Object.freeze({
  key: 'sql153',
  filename: 'aws/workflows/sql/153_second_mortgagee_fee.sql',
  migration_id: '153_second_mortgagee_fee',
  // The commit that last authored the file bytes.
  commit: '5ab496456ff1869a2673c2387a1f9329065e41c8',
  source_sha256: '57a87e37c153ee27c445cc188752fb493c41e92e144a81043d50e317a9150aec',
  authorization: 'Owner approved 2026-11-11: staging apply (wave 49) from staging read-live run 43115484335',
  execute: true,
  // Staging read-live run 43115484335 (main 830cc142c, executor c6gk7wkT… current, deployed by run 43113284610): already_applied
  // false, precondition_failures [], event_type_checks 0. Equal to the derived state (the index and both columns absent).
  expected_live_definition_sha256: 'b2bf6d325a5a50683acc8ecdaef39ec763b591f8db9f10e7d6fe02f9525cb0c3',
  // Code-derived: releaseIntendedHash('sql153', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '376feae9f0a6405c54dcb65f65e4119a967da4a34506b75ba1e65d98cad699ac',
  // The file creates or replaces no function.
  function_identities: Object.freeze([]),
});

// Starter Package staging pin: SQL 154 (owner 2026-11-10: the optional Starter Package, "unused check can roll over", "a
// failed deposit uses one of the 250", "other fees are still charged", "a toggle switch or date start to date end";
// 2026-11-11: option A). SQL 151 (never applied, no spec or pin) plus EXECUTE on aws_starter_package_checks_used(uuid) for
// checksops, which the API's billing snapshot calls. Four package columns and a CHECK on tenants, package_included on
// check_billing_events, four functions, two triggers, and SQL 102's aws_tenants_member_column_guard() replaced in place
// (predecessor SQL 102; supersedes SQL 102 and SQL 98, release-sql-specs.mjs). Staging apply authorized (wave 46) from
// staging read-live run 43033279908: the pre-state, SQL 102's guard with everything else absent (SQL 120 and SQL 152
// applied), equals the derived one (ops/production-sql-154-apply.md).
export const AUTHORIZED_SQL154_TENANT_STARTER_PACKAGE = Object.freeze({
  key: 'sql154',
  filename: 'aws/workflows/sql/154_tenant_starter_package.sql',
  migration_id: '154_tenant_starter_package',
  // The commit that last authored the file bytes.
  commit: 'ce0b8dc950ca59c17119e1eb69edd627849e3d99',
  source_sha256: 'd550fb4aaa9a7569cb2ced49e5e8e335f115d147704062b5973ee5d7bdf614f9',
  authorization: 'Owner approved 2026-11-11: staging apply (wave 46) from staging read-live run 43033279908',
  execute: true,
  // Staging read-live run 43033279908 (main a21972a85, executor deploy run 43032760894): already_applied false,
  // precondition_failures []. Equal to the derived pre-state (SQL 102's guard, everything else absent).
  expected_live_definition_sha256: '05fb0b9959f677fb828ee1efaf7ffce3513ea83e6d5ed071417a7511be3231ca',
  // Code-derived: releaseIntendedHash('sql154', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'a50c631a5d185103fde4bff9be3aec08d78418f0c8524b535ca6ee794ca79fe2',
  // Code-derived: releaseSupersededIntendedHash(<key>, its bytes, 'sql154', these bytes). After SQL 154, SQL 102 and
  // SQL 98 each count as applied only when every other object of their own still matches.
  superseded_intended_sha256: Object.freeze({
    sql102: 'c7001f481b8a147ab4a623c9e724d34dd50eaaf11203a96da109b7e28c0fb529',
    sql98: '4f271a4834ac9fa7809e822e8c8c70c4e0d8903e6318b80d432d248fe341518a',
  }),
  function_identities: Object.freeze([
    'public.aws_starter_package_checks_used(uuid)',
    'public.aws_apply_starter_package_to_event()',
    'public.aws_platform_owner_set_tenant_starter_package(uuid, boolean, date, date, integer)',
    'public.aws_tenant_starter_package_audit_row()',
    'public.aws_tenants_member_column_guard()',
  ]),
});

// Claim owner stamp staging pin: SQL 155 (owner 2026-11-11: "Keep it, adopt it through the guarded path"). Adopts the
// claims.org_id stamp that production already runs (applied there directly on 2026-09-22 from the unmerged PR #429,
// aws/rls/sql/39_claim_owner_org.sql at 6a05191a3): aws_claim_owner_tenant_id(), aws_stamp_claim_org_id() and the
// trigger trg_aws_stamp_claim_org_id on claims, the file's text byte for byte after SQL 155's prerequisite check.
// Staging apply authorized (wave 47) from staging read-live run 43077253195: staging has none of SQL 155's objects
// (both functions and the trigger absent), equal to the derived state (ops/production-sql-155-apply.md).
export const AUTHORIZED_SQL155_CLAIM_OWNER_ORG_STAMP = Object.freeze({
  key: 'sql155',
  filename: 'aws/workflows/sql/155_claim_owner_org_stamp.sql',
  migration_id: '155_claim_owner_org_stamp',
  // The commit that last authored the file bytes.
  commit: '0c14fc5aedf3c16a7bbddaf3d25a8e4e6ef848d7',
  source_sha256: '847b2e6710050f2ce3ad35289d3ccd2ef72a36b2985881a5039a716d6c60c203',
  authorization: 'Owner approved 2026-11-11: staging apply (wave 47) from staging read-live run 43077253195',
  execute: true,
  // Staging read-live run 43077253195 (main d0548d4af, executor deploy run 43076433402): already_applied false,
  // precondition_failures []. Equal to the derived state (everything SQL 155 creates absent).
  expected_live_definition_sha256: 'd63969e2ef8e5c809f2e107c41b61d87b3bedba5fe7a059b2dabb66f65604f54',
  // Code-derived: releaseIntendedHash('sql155', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'd65fcff93a2b9da222dc0fc40118f312c6df3b92d80ab9b7bbec6ed19d448609',
  function_identities: Object.freeze([
    'public.aws_claim_owner_tenant_id()',
    'public.aws_stamp_claim_org_id()',
  ]),
});

// Mortgage Desk shared-check library staging pin: SQL 156 (owner 2026-11-11: "if a tenant uploads a check and shares the check with a partner, both the tenant and that partner's documents that are automatically shared with the mortgage team show up for the mortgage team", "It should be everybody
// shared on that check"). Two new SECURITY DEFINER read functions: the auto-shared library:mortgage:% documents of every
// tenant on a request's check (its own tenant and every unrevoked shared_checks partner), and the matching path check for
// opening one. Nothing existing replaced. Staging apply authorized (wave 48) from staging read-live run 43107339208:
// both functions absent, equal to the derived state (ops/production-sql-156-apply.md).
export const AUTHORIZED_SQL156_MORTGAGE_DESK_SHARED_CHECK_LIBRARY = Object.freeze({
  key: 'sql156',
  filename: 'aws/workflows/sql/156_mortgage_desk_shared_check_library_documents.sql',
  migration_id: '156_mortgage_desk_shared_check_library_documents',
  // The commit that last authored the file bytes.
  commit: 'c9bbd837960ccbbc43f0dc67c41ef8ddf3830d75',
  source_sha256: 'e30e20d5d65902403426dbaf11a9467818eeb0151b90a162199687de0d2a4557',
  authorization: 'Owner approved 2026-11-11: staging apply (wave 48) from staging read-live run 43107339208',
  execute: true,
  // Staging read-live run 43107339208 (main 79e55a79a, executor deploy run 43106587111): already_applied false,
  // precondition_failures []. Equal to the derived state (both functions absent).
  expected_live_definition_sha256: '44259316206f9f591ce8f3a6d63b8627add30153669f612acf539e3eec6cda12',
  // Code-derived: releaseIntendedHash('sql156', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '5f40695d3083262c2914d8330877dd6389d7c2c9263ab13f85762476e5dd55bc',
  function_identities: Object.freeze([
    'public.aws_mortgage_desk_shared_library_documents(uuid)',
    'public.aws_mortgage_agent_can_read_shared_library_path(text[], text, uuid)',
  ]),
});

// Mortgage Desk oversight and agent notes staging pin: SQL 158 (owner 2026-11-12: "Tenant Management desk view plus 'Message
// agent'", "Tenant management and the agent assigned can see the notes", "If no agent then tenant management can assign",
// "Note is only visible to agent"; then "go with SQL 158"). SQL 157 (never applied, no pin) plus the revoke of every non-owner
// grant on its new table: public.mortgage_desk_agent_notes (RLS on, no policy, no grant) and six SECURITY DEFINER functions
// for the platform owner (overview, assignable agents, assign, add a note, record its email) and the assigned agent (read the
// notes). Nothing existing replaced. Staging apply authorized (wave 50) from staging read-live run 43221906020: the table and
// all six functions absent, equal to the derived state (ops/production-sql-158-apply.md).
export const AUTHORIZED_SQL158_MORTGAGE_DESK_OVERSIGHT_AND_AGENT_NOTES = Object.freeze({
  key: 'sql158',
  filename: 'aws/workflows/sql/158_mortgage_desk_oversight_and_agent_notes.sql',
  migration_id: '158_mortgage_desk_oversight_and_agent_notes',
  // The commit that last authored the file bytes.
  commit: 'd5d104f23798d09b0d5479dea199511576ee7cf4',
  source_sha256: '282c6bdac33be8e09d5100854e861cf7d14003ff94eba334d1ffe65986319e05',
  authorization: 'Owner approved 2026-11-12: staging apply (wave 50) from staging read-live run 43221906020',
  execute: true,
  // Staging read-live run 43221906020 (main bfdb9126c, executor deploy run 43221459029): already_applied false,
  // precondition_failures []. Equal to the derived state (the table and all six functions absent).
  expected_live_definition_sha256: 'ed94cf62003c8ef29667a8b79dd081f8e0491bde28cf8ec1acee1154b877e233',
  // Code-derived: releaseIntendedHash('sql158', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '1c43cf6ca02fd3d4842b1d854b1ea559dba3cbd007a01c2739d625cfc14428ee',
  function_identities: Object.freeze([
    'public.aws_mortgage_desk_overview(uuid, text, integer, integer)',
    'public.aws_mortgage_desk_assignable_agents()',
    'public.aws_mortgage_desk_assign_agent(uuid, uuid)',
    'public.aws_mortgage_desk_add_agent_note(uuid, text)',
    'public.aws_mortgage_desk_record_agent_note_email(uuid, text)',
    'public.aws_mortgage_desk_agent_notes(uuid)',
  ]),
});

// SQL 76 through the release engine for production (owner 2026-11-11: "apply SQL 76 to production through the guarded
// path", then "Option 1"). The same file bytes and authoring commit as AUTHORIZED_SQL76_PARTNERSHIP_CONSENT, which took
// SQL 76 through staging (apply run 38553052449, 2026-10-14: before 7c5276d8…, after 2f195230… in that pin's own state
// text; read-live run 43024276076, 2026-11-11: already_applied true). The staging executor keeps routing the file to
// that pin (resolveAuthorizedMigration checks SQL 76 first), so this entry never authorizes a staging apply: execute
// false, no expected live definition. It carries the engine's fingerprint for the production tool.
export const AUTHORIZED_SQL76_RELEASE_TENANT_PARTNERSHIP_CONSENT = Object.freeze({
  key: 'sql76',
  filename: 'aws/workflows/sql/76_tenant_partnership_invitee_consent.sql',
  migration_id: '76_tenant_partnership_invitee_consent',
  // The commit that last authored the file bytes (as AUTHORIZED_SQL76_PARTNERSHIP_CONSENT).
  commit: 'efbd03b2d3d8187c1dbd15344f786ec81f05ae89',
  source_sha256: '47ef66fa3b66b07ad1c3fe6a3accc7dc1696efeb85a2d3ca3b3bb9a001f7f3c7',
  authorization: 'Staging applied 2026-10-14 through AUTHORIZED_SQL76_PARTNERSHIP_CONSENT (run 38553052449); no staging apply through this entry',
  execute: false,
  expected_live_definition_sha256: null,
  // Code-derived: releaseIntendedHash('sql76', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'a36222984953e0425dcf8fe2cfa9f261826ee3f1294ba00d56b680613c400645',
  function_identities: Object.freeze([
    'public.aws_tenant_partnership_consent_guard()',
  ]),
});

// Homeowner intro requests SELECT staging pin: SQL 159 (owner 2026-11-12, option (a), "A now"). The table SELECT
// production's checksops lacks on homeowner_intro_requests (a contractor's Leads list: production 2026-11-10 20:01Z,
// "permission denied for table homeowner_intro_requests"). Staging holds the grant already through its staging-only
// migrations, so its read-live is expected to report already_applied true. Pending until a reviewed pin change records
// a staging read-live.
export const AUTHORIZED_SQL159_HOMEOWNER_INTRO_REQUESTS_SELECT_GRANT = Object.freeze({
  key: 'sql159',
  filename: 'aws/workflows/sql/159_homeowner_intro_requests_select_grant.sql',
  migration_id: '159_homeowner_intro_requests_select_grant',
  // The commit that last authored the file bytes.
  commit: 'f81f9008e7a4fc2a394c0faee05adda1dd8d4514',
  source_sha256: '0e26c2e4d2efebf4e10b2332c5943ee530c554a686713ed031d767a6f95da3ab',
  authorization: 'pending',
  execute: false,
  expected_live_definition_sha256: null,
  // Code-derived: releaseIntendedHash('sql159', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'd1677f1cb3f8bf5878744111986af7c6d9d4895b0e5a88161372249cdaa3dc0c',
  // The file creates or replaces no function.
  function_identities: Object.freeze([]),
});

// No additional-check Mortgage Ops charge, agent pay or $5 handling event, and no $4 for a check deposited outside
// ChecksOps: SQL 160 (owner 2026-11-12: "we are removing the mortgage handling for an additional check if an additional
// check is on the same request. There will be no more $5 charge", agent pay "Stop paying it", "if a user deposits a check
// outside of checksops they should NOT be charged $4", "yes make that free too", "start SQL 160 yes"). CREATE OR REPLACE
// of four live functions (record_check_billing_event, accrue_mortgage_ops_billing, earn_mortgage_agent_compensation,
// tg_record_mortgage_handling_billing), each from the body production's billing trigger inspect read on 2026-11-12; owner,
// ACL, SECURITY DEFINER and SET options kept. Nothing else changes. Staging apply authorized (wave 51) from staging read-live
// run 43350223533, after SQL 161's staging apply (run 43349438014): equal to the production pre-state (ops/production-sql-160-apply.md).
export const AUTHORIZED_SQL160_NO_ADDITIONAL_CHECK_OR_MANUAL_DEPOSIT_FEE = Object.freeze({
  key: 'sql160',
  filename: 'aws/workflows/sql/160_no_additional_check_mortgage_charge_or_manual_deposit_fee.sql',
  migration_id: '160_no_additional_check_mortgage_charge_or_manual_deposit_fee',
  // The commit that last authored the file bytes.
  commit: '1835d34a3390025863d809a504ba9dcc716636fd',
  source_sha256: '8133121f731f3ff11c9877747685af666efb91a06c0cbae20612cb6ba690c334',
  authorization: 'Owner approved 2026-11-12: staging apply (wave 51) from staging read-live run 43350223533',
  execute: true,
  // Staging read-live run 43350223533 (main 4cd25dac, executor current): already_applied false, precondition_failures [].
  // Equal to the production pre-state (the inspected bodies with production's ACLs and SET options), after SQL 161.
  expected_live_definition_sha256: '3a8bb0b11d59688642c98ace91bb15c562c362eea00b2ae9c73a166fee365229',
  // Code-derived: releaseIntendedHash('sql160', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'fae1623bb898f879f738bcd639be0238f5e111ebe25a985534a51be2b2903a40',
  function_identities: Object.freeze([
    'public.record_check_billing_event()',
    'public.accrue_mortgage_ops_billing(uuid)',
    'public.earn_mortgage_agent_compensation(uuid)',
    'public.tg_record_mortgage_handling_billing()',
  ]),
});

// EXECUTE for checksops on the mortgage handling trigger function: SQL 161 (owner 2026-11-12: "A new SQL 161 that gives
// staging that one permission, then SQL 160"). The staging read-live of SQL 160 (run 43307779123) read
// tg_record_mortgage_handling_billing()'s ACL as PUBLIC and the owner, without the checksops EXECUTE production holds;
// SQL 160's CREATE OR REPLACE keeps the ACL. One GRANT, nothing else (SQL 131's ACL-only shape, revokes []). No
// predecessor. Staging apply authorized (wave 52, before SQL 160's) from staging read-live run 43315046187: PUBLIC and the owner,
// grantor the owner, equal to the derived staging pre-state (ops/production-sql-161-apply.md).
export const AUTHORIZED_SQL161_TG_MORTGAGE_HANDLING_BILLING_CHECKSOPS_EXECUTE = Object.freeze({
  key: 'sql161',
  filename: 'aws/workflows/sql/161_tg_mortgage_handling_billing_checksops_execute.sql',
  migration_id: '161_tg_mortgage_handling_billing_checksops_execute',
  // The commit that last authored the file bytes.
  commit: '17306ac9d0d960b94dde1c54cdf6eabd5953f1ee',
  source_sha256: '519d15b1c7bcfd0cc27b5b1c0d08916729b28c9f007fefb8b8e701b6f865c98d',
  authorization: 'Owner approved 2026-11-12: staging apply (wave 52) from staging read-live run 43315046187',
  execute: true,
  // Staging read-live run 43315046187 (main 1681b943, executor deploy run 43314468325): already_applied false,
  // precondition_failures []. Equal to the derived staging pre-state (PUBLIC and the owner EXECUTE, grantor the owner).
  expected_live_definition_sha256: '72031400264a910912cecd832ac0bf8486da7b67acfd036bc66aff6820258448',
  // Code-derived: releaseIntendedHash('sql161', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'b916bcb512896ba7a90ac4401ad1903b18482d27e3173e8ccef21112eb4506f8',
  // The function whose ACL the file sets (spec acl_functions); it creates or replaces none.
  function_identities: Object.freeze([
    'public.tg_record_mortgage_handling_billing()',
  ]),
});

// Shared check source sends read staging pin: SQL 162 (owner 2026-11-12: "Sends to someone other than the partner",
// "Yes for 1, 2, and run the inspect"). The new SECURITY DEFINER public.get_shared_check_source_sends(uuid) tells an
// organization which checks shared with it the sharing organization has paid from by a send to someone else (check id,
// sharing organization and the newest send's time only), under the API's tenant gate re-checked in the database
// (aws_can_access_tenant, 42501); EXECUTE for checksops and the owner. No predecessor. Staging apply authorized (wave 53)
// from staging read-live run 43334326464: the pre-state, the function absent and everything else in place, equals the
// derived one (ops/production-sql-162-apply.md).
export const AUTHORIZED_SQL162_SHARED_CHECK_SOURCE_SENDS = Object.freeze({
  key: 'sql162',
  filename: 'aws/workflows/sql/162_shared_check_source_sends.sql',
  migration_id: '162_shared_check_source_sends',
  // The commit that last authored the file bytes.
  commit: '9bb825a47be99df50520463a20b49e30ebe66cd2',
  source_sha256: '5bfbe41150ef652ade8405f9e8c0733ac32dae04776e489d188f7ae9c39d0179',
  authorization: 'Owner approved 2026-11-13: staging apply (wave 53) from staging read-live run 43334326464',
  execute: true,
  // Staging read-live run 43334326464 (main d555e2977, executor deploy run 43333551422): already_applied false,
  // precondition_failures []. Equal to the derived pre-state (the function absent).
  expected_live_definition_sha256: 'eb3a290173a156be3757f03c0217b4548bffe713f582cdc6f32b676e91317e4f',
  // Code-derived: releaseIntendedHash('sql162', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '77d36f6375b21c5e383896c88b5e9eccccb9f7bb9d06801921575e14a8ae41ca',
  function_identities: Object.freeze([
    'public.get_shared_check_source_sends(uuid)',
  ]),
});

// Mortgage Desk check, homeowner timeline and homeowner link staging pin: SQL 163 (owner 2026-11-12: the agent sees no
// check on a request, no logged contact, and the homeowner link fails with missing_cognito_token; 2026-11-13 "Start the
// desk fixes"). Three new SECURITY DEFINER functions behind SQL 124's aws_mortgage_desk_readable_request (the assigned
// mortgage agent or the platform owner): the request's check (display fields only), the claim's homeowner timeline of
// the request's tenant, and the homeowner tracking link for the homeowner on file; EXECUTE for checksops and the owner.
// No predecessor. Staging apply authorized (wave 54) from staging read-live run 43355976887: the pre-state, the three
// functions absent, equals the derived one (ops/production-sql-163-apply.md).
export const AUTHORIZED_SQL163_MORTGAGE_DESK_CHECK_TIMELINE_HOMEOWNER_LINK = Object.freeze({
  key: 'sql163',
  filename: 'aws/workflows/sql/163_mortgage_desk_check_timeline_homeowner_link.sql',
  migration_id: '163_mortgage_desk_check_timeline_homeowner_link',
  // The commit that last authored the file bytes.
  commit: '7a9df4765224a2071bc407c8e9bd890954cf99b1',
  source_sha256: '7075128ade468e88881dee2527280ef36e3e54b357b0595c3d00077428bb73ad',
  authorization: 'Owner approved 2026-11-13: staging apply (wave 54) from staging read-live run 43355976887',
  execute: true,
  // Staging read-live run 43355976887 (main 79ae218c6, executor deploy run 43355657339): already_applied false,
  // precondition_failures []. Equal to the derived pre-state (the three functions absent).
  expected_live_definition_sha256: '23d41c1086f3f15412a5d374e056eaaf1bef7f428d81b0ffbdda666a5250de87',
  // Code-derived: releaseIntendedHash('sql163', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'ef536373458b30dc16679e921af2a071e63a4cb755854612f2ff90eb79184c85',
  function_identities: Object.freeze([
    'public.aws_mortgage_desk_request_check(uuid)',
    'public.aws_mortgage_desk_homeowner_timeline(uuid)',
    'public.aws_mortgage_desk_homeowner_link(uuid, text)',
  ]),
});

// Transfer to bank staging pin: SQL 164 (owner 2026-11-13: "Build the transfer to bank"; design
// docs/WALLET_TO_BANK_TRANSFER_DESIGN.md, #1849). Replaces SQL 109's public.aws_moov_webhook_apply_transfer_status in
// place with one change, the wallet_withdrawal leg added to the legs it owns, and adds the tenant's own transfer-to-bank
// limits (two nullable positive bigint columns on public.tenant_wallet_funding_settings, column INSERT and UPDATE for
// checksops). Predecessor and supersedes SQL 109 (release-sql-specs.mjs). Staging apply authorized (wave 55) from staging
// read-live run 43439497274: the pre-state, SQL 109's function with the columns and checks absent, equals the derived one
// (ops/production-sql-164-apply.md).
export const AUTHORIZED_SQL164_WALLET_WITHDRAWAL_LEG_AND_LIMITS = Object.freeze({
  key: 'sql164',
  filename: 'aws/workflows/sql/164_wallet_withdrawal_leg_and_limits.sql',
  migration_id: '164_wallet_withdrawal_leg_and_limits',
  // The commit that last authored the file bytes.
  commit: '82a65d16135cc1d8dff3c0af82f19a8c60d9cef8',
  source_sha256: 'dcf259b4b91bf2ab133a7a433644aed56f7a389db88fa1042aba9875f6953897',
  authorization: 'Owner approved 2026-11-13: staging apply (wave 55) from staging read-live run 43439497274',
  execute: true,
  // Staging read-live run 43439497274 (main 6abf428bb, executor deploy run 43438851836): already_applied false,
  // precondition_failures []. Equal to the derived pre-state (SQL 109's function; the columns and checks absent).
  expected_live_definition_sha256: '51e721c14833afe91c1236bd618735b2adb75e7acc2f01b03c109c98ab9c19d7',
  // Code-derived: releaseIntendedHash('sql164', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '0659d3819ac167d8724bfc78d8e5dc7f6e86c82b48a07c0539891ac9714750ff',
  function_identities: Object.freeze([
    'public.aws_moov_webhook_apply_transfer_status(text, text, text, text, text, text, text, text, text, text, timestamp with time zone)',
  ]),
});

// Vendor payee lookup and vendor payroll runs staging pin: SQL 165 (owner 2026-11-13: pay a vendor from a check or from
// a payroll payment; "New migration" and "Record in payroll"). Creates public.aws_vendor_payees_for_tenant(uuid), a
// member-checked SECURITY DEFINER read of the tenant's live SQL 141 payee links (vendor name, is_vendor,
// subscription_status), and lets public.payroll_runs name a vendor (vendor_tenant_id, stakeholder_account_id nullable,
// exactly one payee). Predecessor SQL 141 (release-sql-specs.mjs). Staging apply authorized (wave 57) from staging
// read-live run 43506600170: the pre-state equals the derived one (ops/production-sql-165-apply.md).
export const AUTHORIZED_SQL165_VENDOR_PAYEE_LOOKUP_AND_PAYROLL_VENDOR = Object.freeze({
  key: 'sql165',
  filename: 'aws/workflows/sql/165_vendor_payee_lookup_and_payroll_vendor.sql',
  migration_id: '165_vendor_payee_lookup_and_payroll_vendor',
  // The commit that last authored the file bytes.
  commit: 'ffbff4fa9e5819564485bee96a6a2b7726b3557d',
  source_sha256: '18dfb11105daeb92d202fb8d1f3c0aba16e087c0933ed3352321e5e62e29bd84',
  authorization: 'Owner approved 2026-11-13: staging apply (wave 57) from staging read-live run 43506600170',
  execute: true,
  // Staging read-live run 43506600170 (main 31c0c874b, executor deploy run 43506159674): already_applied false,
  // precondition_failures [], prerequisites_missing []. Equal to the derived pre-state (the function, column, foreign key,
  // check and index absent; stakeholder_account_id uuid NOT NULL, no default).
  expected_live_definition_sha256: '3a6d086e37c04740397c0b6a99d558ed0a5e907c296f8a99a71ae323acdca248',
  // Code-derived: releaseIntendedHash('sql165', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '23c689b9ac0dad2ee1760214a37038a86142041c104867da8381cffb3d8202fa',
  function_identities: Object.freeze([
    'public.aws_vendor_payees_for_tenant(uuid)',
  ]),
});

// Mortgage Desk monitoring switch staging pin: SQL 166 (owner 2026-11-14: "Mortgage agent needs to be able to change the
// claim from monitor to not monitored, so the tenants see that type of update"). One new SECURITY DEFINER function behind
// SQL 122's aws_mortgage_desk_working_request (the assigned mortgage agent or the platform owner, request in progress):
// sets the request's loss draft monitoring_type, writes the audit row and one check-thread message for the tenant, and
// returns escrow_or_draws_recorded for the Desk warning; EXECUTE for checksops and the owner. No predecessor. Staging apply
// authorized (wave 58) from staging read-live run 43623201872: the function absent, equal to the derived pre-state
// (ops/production-sql-166-apply.md).
export const AUTHORIZED_SQL166_MORTGAGE_DESK_SET_MONITORING = Object.freeze({
  key: 'sql166',
  filename: 'aws/workflows/sql/166_mortgage_desk_set_monitoring.sql',
  migration_id: '166_mortgage_desk_set_monitoring',
  // The commit that last authored the file bytes.
  commit: '864d41dc646145a4af11e933e0a708c31dd07ad2',
  source_sha256: '632a258a90742fc6f30c206533624e72b295c5d0d87ad8d85d1a5a920d3e71d5',
  authorization: 'Owner approved 2026-11-14: staging apply (wave 58) from staging read-live run 43623201872',
  execute: true,
  // Staging read-live run 43623201872 (main 3239508c, executor deploy run 43622915623): already_applied false,
  // precondition_failures [], prerequisites_missing []. Equal to the derived pre-state (the function absent).
  expected_live_definition_sha256: '11a10b33e6a5a46ea98934487cd9e941ddfe6b232ca6c7d4debad8c2f033f608',
  // Code-derived: releaseIntendedHash('sql166', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '5c8e030f32fdfbaf892a7496a5b5c71c02aca0b6494cf04b9e62ab71e3534e9e',
  function_identities: Object.freeze([
    'public.aws_mortgage_desk_set_monitoring(uuid, text)',
  ]),
});

// Claim ledger relink staging pin: SQL 167 (owner 2026-11-14: "Need to be able to change/correct claim number once
// edited for ledger to link to existing claim"). Creates public.claim_ledger_relink_check(uuid, uuid, text, text, uuid),
// a SECURITY DEFINER inspect / relink that moves a not-yet-deposited check (SQL 43's lock rule), its loss draft and its
// signature requests to the existing same-tenant claim the corrected number names (SQL 44's match; never creates a
// claim), with one check_audit_log row. No predecessor (release-sql-specs.mjs). Staging apply authorized (wave 59) from
// staging read-live run 43623494491: the function absent, equal to the derived pre-state (ops/production-sql-167-apply.md).
export const AUTHORIZED_SQL167_CLAIM_LEDGER_RELINK_CHECK = Object.freeze({
  key: 'sql167',
  filename: 'aws/workflows/sql/167_claim_ledger_relink_check.sql',
  migration_id: '167_claim_ledger_relink_check',
  // The commit that last authored the file bytes.
  commit: '254932308e387e00214522f590cef5082eba3a02',
  source_sha256: '72bd9ae6a3d336b049d6e7d11ae28da061bf052a5516912ac690a2276b288c6d',
  authorization: 'Owner approved 2026-11-14: staging apply (wave 59) from staging read-live run 43623494491',
  execute: true,
  // Staging read-live run 43623494491 (main 3239508c, executor deploy run 43622915623): already_applied false,
  // precondition_failures [], prerequisites_missing []. Equal to the derived pre-state (the function absent).
  expected_live_definition_sha256: '45b7f3a90b7613a53af9e72b569d59f16cdb0de40119ecd6fbe6f2213ea19343',
  // Code-derived: releaseIntendedHash('sql167', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '3aebf66213d324256f0a93f91aadd829adca0e1b258c96f91ee68a2d1147635c',
  function_identities: Object.freeze([
    'public.claim_ledger_relink_check(uuid, uuid, text, text, uuid)',
  ]),
});

// Mortgage Desk same-agent staging pin: SQL 168 (owner 2026-11-16: "We need to make sure once a mortgage agent handles a
// check, if another check comes in they handle each one for that check file"). Creates
// public.aws_mortgage_desk_route_same_agent(uuid, text) and public.aws_mortgage_desk_route_same_agent_trigger() (SECURITY
// DEFINER, EXECUTE for the owner only) and the triggers aws_loss_draft_route_same_agent (loss_draft_tracking) and
// aws_check_claim_route_same_agent (check_intake_items): a new check with a claim and a loss draft, not deposited, voided or
// returned, and no request, gets one request accepted for the active agent of the claim's in-progress (else completed)
// request, its details copied, with one check_messages row on the check's thread and one mortgage_ops_request_audit row.
// No predecessor (release-sql-specs.mjs). Staging apply authorized (wave 60) from staging read-live run 43878936321: the
// functions and triggers absent, equal to the derived pre-state (ops/production-sql-168-apply.md).
export const AUTHORIZED_SQL168_MORTGAGE_DESK_SAME_AGENT_NEW_CHECK = Object.freeze({
  key: 'sql168',
  filename: 'aws/workflows/sql/168_mortgage_desk_same_agent_new_check.sql',
  migration_id: '168_mortgage_desk_same_agent_new_check',
  // The commit that last authored the file bytes.
  commit: '5bdff411789307ba38c6e72c532f3f0dedf455cf',
  source_sha256: '5d0d8e9de8df9b90089618d799cca835580c1aaf59f1140ee07ba5de1b577d15',
  authorization: 'Owner approved 2026-11-16: staging apply (wave 60) from staging read-live run 43878936321',
  execute: true,
  // Staging read-live run 43878936321 (main 5e2d6fe4e, executor deploy run 43872142937): already_applied false,
  // precondition_failures [], prerequisites_missing []. Equal to the derived pre-state (the functions and triggers absent).
  expected_live_definition_sha256: 'a364af9a300c5e617db353e67e3f37a18691a27f10d9349d506471067a31ef33',
  // Code-derived: releaseIntendedHash('sql168', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '6032655886f96d76f95434ded6d947284eb0bf6e7cfa7aab11c4b21d1fd41166',
  function_identities: Object.freeze([
    'public.aws_mortgage_desk_route_same_agent(uuid, text)',
    'public.aws_mortgage_desk_route_same_agent_trigger()',
  ]),
});

// Billing charge kept on check delete staging pin: SQL 169 (owner 2026-11-16, on deleting a check that has a ChecksOps
// charge: "Delete, keep charge (Recommended)"). Replaces check_billing_events_check_intake_item_id_fkey (ON DELETE
// CASCADE) with the same key ON DELETE SET NULL, so a deleted check's check_billing_events rows stay, unlinked. No
// function; no predecessor (release-sql-specs.mjs). Staging apply authorized (wave 61) from staging read-live run 43919046029:
// the CASCADE key, equal to the derived pre-state (ops/production-sql-169-apply.md).
export const AUTHORIZED_SQL169_CHECK_BILLING_EVENTS_KEEP_CHARGE_ON_CHECK_DELETE = Object.freeze({
  key: 'sql169',
  filename: 'aws/workflows/sql/169_check_billing_events_keep_charge_on_check_delete.sql',
  migration_id: '169_check_billing_events_keep_charge_on_check_delete',
  // The commit that last authored the file bytes.
  commit: '70af8044aa8c0d237335f3132d0a0ba6864965f7',
  source_sha256: 'df8f8e35b5a7df1ae30f7330d9b0665cc08036ef92895a771ca7d03929a8970f',
  authorization: 'Owner approved 2026-11-16: staging apply (wave 61) from staging read-live run 43919046029',
  execute: true,
  // Staging read-live run 43919046029 (main 294055a93, executor deploy run 43917926456): already_applied false,
  // precondition_failures [], prerequisites_missing []. Equal to the derived pre-state (the ON DELETE CASCADE key).
  expected_live_definition_sha256: 'f7530ea5e4b9ff3d8dc74911ffeadfe9b38dd6fd867ca3edacbc9ec65c8c4a40',
  // Code-derived: releaseIntendedHash('sql169', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '30fc8ed4927c599b9f320ec07a2e535eaa07f86b55b5180a937c1d405dc19969',
  // The file creates, replaces and sets the ACL of no function.
  function_identities: Object.freeze([]),
});

// Endorsement email status staging pin: SQL 170 (owner 2026-11-19, "Is there anyway for tenants to see if an email has
// been delivered and opened? For this to show up near the payee signature request", then "Yeah build 1 and 2"). Eight
// columns on public.check_endorsements (Resend message id, delivered, bounced and reason, marked as spam, link first and
// last opened, open count), the partial index check_endorsements_email_message_id_idx and three SECURITY DEFINER
// functions, EXECUTE checksops only; no predecessor (release-sql-specs.mjs). Staging apply authorized (wave 62) from
// staging read-live run 44569070362: every column, the index and the functions absent, equal to the derived pre-state
// (ops/production-sql-170-apply.md).
export const AUTHORIZED_SQL170_CHECK_ENDORSEMENT_EMAIL_STATUS = Object.freeze({
  key: 'sql170',
  filename: 'aws/workflows/sql/170_check_endorsement_email_status.sql',
  migration_id: '170_check_endorsement_email_status',
  // The commit that last authored the file bytes.
  commit: 'bb45ea43f305f5bb7a75a9ea47c345bc2a2442db',
  source_sha256: '44eb656742cc137bab736fb4ef54630a5c7a27df074428de918a0c7d9b942370',
  authorization: 'Owner approved 2026-11-19: staging apply (wave 62) from staging read-live run 44569070362',
  execute: true,
  // Staging read-live run 44569070362 (main 17632da1f, executor deploy run 44567896532): already_applied false,
  // precondition_failures [], prerequisites_missing []. Equal to the derived pre-state (everything absent).
  expected_live_definition_sha256: '747d10df6bd187e566fff75f14e2c2be43f14e350e70a7fabb8457931a3a7dc4',
  // Code-derived: releaseIntendedHash('sql170', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'e53dd2feaae35238f25a194cae9bc4d6356c21d4ad616051180c162eb59b0c81',
  // The file creates and sets the ACL of these functions.
  function_identities: Object.freeze([
    'public.aws_endorsement_email_event(text, text, timestamp with time zone, text)',
    'public.aws_endorsement_email_sent(uuid, text)',
    'public.aws_endorsement_link_opened(uuid)',
  ]),
});

// Device push tokens staging pin: SQL 171 (owner 2026-11-19: app notifications when signatures are received, funds are
// disbursed or received, the wallet changes, or a message arrives; the app side is PR 2016). One new table,
// public.device_push_tokens (RLS on, no policy, no grant but the owner's), and two new SECURITY DEFINER functions,
// aws_push_register_device(text, text) and aws_push_unregister_device(text), EXECUTE checksops and the owner. No
// predecessor (release-sql-specs.mjs). Renumbered from SQL 170 (main's SQL 170 is the endorsement email status). Staging
// apply authorized (wave 63) from staging read-live run 44610159066: the table and both functions absent, equal to the
// derived pre-state (ops/production-sql-171-apply.md).
export const AUTHORIZED_SQL171_DEVICE_PUSH_TOKENS = Object.freeze({
  key: 'sql171',
  filename: 'aws/workflows/sql/171_device_push_tokens.sql',
  migration_id: '171_device_push_tokens',
  // The commit that last authored the file bytes.
  commit: '8f9d568d0644b014a539cc42ced12c6fd319535a',
  source_sha256: '40d5fbfbbedf9a6787346f3d5e517857aa20cad37f328f7e0ab2db4dc1a64d59',
  authorization: 'Owner approved 2026-11-19: staging apply (wave 63) from staging read-live run 44610159066',
  execute: true,
  // Staging read-live run 44610159066 (main 5b1beac6f, executor deploy run 44609532435): already_applied false,
  // precondition_failures [], prerequisites_missing []. Equal to the derived pre-state (everything absent).
  expected_live_definition_sha256: 'fb6d8c05258dd4094a5b48c9ca3e703ce4cbc2884bcfa07e81f9c35968a8b555',
  // Code-derived: releaseIntendedHash('sql171', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '254a44e1fadb60b19715d8d281fbf704d4070e43fb92e9ba35fad95186b717ff',
  function_identities: Object.freeze([
    'public.aws_push_register_device(text, text)',
    'public.aws_push_unregister_device(text)',
  ]),
});

// Endorsement email engagement staging pin: SQL 172 (owner 2026-11-23, "Yes build opened and clicked": Resend's opened
// and clicked events for a payee's endorsement request email, next to Delivered). Six columns on
// public.check_endorsements (first and last opened time and open count, first and last clicked time and click count)
// and one SECURITY DEFINER function, aws_endorsement_email_engagement(text, text, timestamp with time zone), EXECUTE
// checksops and the owner. Predecessor SQL 170 (release-sql-specs.mjs). Staging apply authorized (wave 64) from
// staging read-live run 45267758829: the six columns and the function absent, SQL 170 applied, equal to the derived
// pre-state (ops/production-sql-172-apply.md).
export const AUTHORIZED_SQL172_CHECK_ENDORSEMENT_EMAIL_ENGAGEMENT = Object.freeze({
  key: 'sql172',
  filename: 'aws/workflows/sql/172_check_endorsement_email_engagement.sql',
  migration_id: '172_check_endorsement_email_engagement',
  // The commit that last authored the file bytes.
  commit: '1bfb02bbea4ab0b14b3fee4c88fadab91310d138',
  source_sha256: 'd0f860f034158d621ea6de9173fd53d4ec60467e229f16cfba4a42c7104435c3',
  authorization: 'Owner approved 2026-11-23: staging apply (wave 64) from staging read-live run 45267758829',
  execute: true,
  // Staging read-live run 45267758829 (main 6a5c0b746, executor deploy run 45267274234): already_applied false,
  // precondition_failures [], predecessors { sql170: true }. Equal to the derived pre-state (everything absent).
  expected_live_definition_sha256: 'dbf6a7240cfc5dd737cd47e7f0f765cf6349c0a3a8625a39e02f4901c2e29897',
  // Code-derived: releaseIntendedHash('sql172', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'fc4119aa53c9652fa4bd9774f2e0c3add752e70ce1aa8bb9fe302981a7b38dce',
  // The file creates and sets the ACL of this function.
  function_identities: Object.freeze([
    'public.aws_endorsement_email_engagement(text, text, timestamp with time zone)',
  ]),
});

// Job expenses staging pin: SQL 173 (owner 2026-11-23, "Proceed with the per job build. Make sure it is for insurance
// jobs and cash jobs": job costs paid outside ChecksOps recorded against an insurance job (a claim) or a cash job). One
// new table, public.job_expenses (RLS on, one tenant-scoped SELECT policy, SELECT for checksops and authenticated only),
// and two new SECURITY DEFINER functions, aws_job_expense_add and aws_job_expense_delete, EXECUTE checksops and the
// owner. No predecessor (release-sql-specs.mjs). Pending until a reviewed pin change records a staging read-live;
// staging wave 65 when approved (ops/production-sql-173-apply.md).
export const AUTHORIZED_SQL173_JOB_EXPENSES = Object.freeze({
  key: 'sql173',
  filename: 'aws/workflows/sql/173_job_expenses.sql',
  migration_id: '173_job_expenses',
  // The commit that last authored the file bytes.
  commit: 'b727c13a6e6bd7dc551c8d2925ba4954ed2791b6',
  source_sha256: '88e0ddff2b315b3e430350fc52dadaee9af1f6bab7d0981373b67bff768a3b45',
  authorization: 'pending',
  execute: false,
  expected_live_definition_sha256: null,
  // Code-derived: releaseIntendedHash('sql173', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'b593bc24cefeae9f174cf1e8ba23bca7db6387f96c9dcf777ffe6358b2a4522a',
  // The file creates and sets the ACL of these functions.
  function_identities: Object.freeze([
    'public.aws_job_expense_add(uuid, uuid, uuid, text, bigint, date, text, text, text, text, text, uuid)',
    'public.aws_job_expense_delete(uuid, uuid, uuid)',
  ]),
});

// Check Alt stranded attempt staging pin: SQL 174 (owner 2026-11-24, "start step 3": clear the one stranded CheckAlt
// deposit attempt). One new owner-only SECURITY DEFINER function, aws_checkalt_reset_stranded_attempt, which the file
// calls once for the minute 2026-11-24 19:58 UTC: the one attempt marked before the Check Alt sign-in answered 504 goes
// back to queued. No predecessor (release-sql-specs.mjs); staging must hold no stranded attempt in the window
// (checkalt_stranded_attempt_in_window), production exactly one. Staging apply authorized (wave 66) from staging
// read-live run 45496290311: the function absent, no stranded attempt in the window (counts 0 and 0), equal to the
// derived pre-state (ops/production-sql-174-apply.md).
export const AUTHORIZED_SQL174_CHECKALT_RESET_STRANDED_ATTEMPT = Object.freeze({
  key: 'sql174',
  filename: 'aws/workflows/sql/174_checkalt_reset_stranded_attempt.sql',
  migration_id: '174_checkalt_reset_stranded_attempt',
  // The commit that last authored the file bytes.
  commit: '1118ba3cd95551c535cd046ed9ec671b18e871ac',
  source_sha256: '7e69502ed9b7ced71feb95b7e7ed457518c33cfb43d9a7f40dde8f2c17edfc4b',
  authorization: 'Owner approved 2026-11-24: staging apply (wave 66) from staging read-live run 45496290311',
  execute: true,
  // Staging read-live run 45496290311 (main bc57c431f, executor deploy run 45495585761): already_applied false,
  // precondition_failures [], prerequisites_missing [], counts checkalt_stranded_attempts_in_window 0 and
  // checkalt_reset_attempts_in_window 0. Equal to the derived pre-state (the function absent).
  expected_live_definition_sha256: '51db2d269aed8dc824b02831671c6e945fde3cd2d772e167e6ea6bfe6824e83f',
  // Code-derived: releaseIntendedHash('sql174', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'ad7969b5de482398d396216a1232de1d5f1faad8a8e3df01b7631538a0f1b46c',
  // The file creates and sets the ACL of this function.
  function_identities: Object.freeze([
    'public.aws_checkalt_reset_stranded_attempt(timestamp with time zone, timestamp with time zone)',
  ]),
});

// Tenant company type staging pin: SQL 175 (owner 2026-12-01, "For deductible build option A company settings. Platform
// tenant sets it. There should be a drop down to select the type of company. If a company does both we will leave it as
// contractor so they see the deductible.": a company type on every tenant, contractor or public adjuster, set only by
// the platform owner; every existing and new tenant starts as contractor, the operator's stated default, not objected
// to by the owner). One new column,
// tenants.company_type, with the CHECK tenants_company_type_valid, and SQL 102's aws_tenant_profile_columns() and
// aws_platform_owner_set_tenant_profile(uuid, jsonb) replaced in place (the list gains company_type, the setter its
// branch), so the tenants column guard and the profile audit trigger pick the column up for the platform owner only.
// Predecessor SQL 102 (through SQL 154); supersedes SQL 102 (release-sql-specs.mjs). Staging apply authorized (wave 67)
// from staging read-live run 46794205691: SQL 102's two functions in place, the column and the CHECK absent, equal to
// the derived pre-state (ops/production-sql-175-apply.md).
export const AUTHORIZED_SQL175_TENANT_COMPANY_TYPE = Object.freeze({
  key: 'sql175',
  filename: 'aws/workflows/sql/175_tenant_company_type.sql',
  migration_id: '175_tenant_company_type',
  // The commit that last authored the file bytes.
  commit: '7606e671d6d575a947b3c8c4950d0665ee5b75c8',
  source_sha256: '8b1f99d79e191ed8b50d36baf8cf3660bd053f16248deac7313a0e977f1bd175',
  authorization: 'Owner approved 2026-12-02: staging apply (wave 67) from staging read-live run 46794205691',
  execute: true,
  // Staging read-live run 46794205691 (main 6b12827ef, executor deploy run 46793735290): already_applied false,
  // precondition_failures [], prerequisites_missing [], predecessors { sql102: true }. Equal to the derived pre-state
  // (SQL 102's two functions, the column and the CHECK absent).
  expected_live_definition_sha256: 'd62217e16aa227c910dbedff7870ba3e5c91bd3437e8dd36fe4153f657d26d5d',
  // Code-derived: releaseIntendedHash('sql175', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'd9ca9b37b4363ce5bc9a6820f45e4c59e799ed8b38c08cce8544ffe2b062ba01',
  // Code-derived: SQL 102's intended state (releaseIntendedState('sql102', its bytes)) with the guard as SQL 154 renders
  // it and the two functions below as these bytes render them, hashed by releaseStateHash('sql102', ...); re-derived by
  // the tests. After SQL 175, SQL 102 counts as applied only when every other object of its own still matches.
  superseded_intended_sha256: Object.freeze({ sql102: '766c6013b82948f86db55d06194cb562343e154da28f10e001c786e49e07bff9' }),
  // The file replaces these functions in place and sets their ACL.
  function_identities: Object.freeze([
    'public.aws_tenant_profile_columns()',
    'public.aws_platform_owner_set_tenant_profile(uuid, jsonb)',
  ]),
});

// Push notification outbox staging pin: SQL 176 (owner 2026-11-19, decisions 2026-12-03: phone notifications when a
// signature is received, funds are disbursed or received, the wallet changes, or a message arrives; to everyone in the
// company that owns the check or transfer except the person who did it; the text names the amount and the person or
// company; within about a minute). One new table, public.push_outbox (RLS on, no policy, no grant), eleven functions
// (the owner-only internal insert, two invoker helpers and five SECURITY DEFINER trigger functions; the sender's
// aws_push_outbox_claim, aws_push_outbox_finish and aws_push_remove_tokens, EXECUTE checksops and the owner) and five AFTER
// triggers on check_endorsements, signature_signers, payment_transfers, check_messages and shared_check_messages. Nothing
// is sent by the file (the sender Lambda is a later, separate step). Predecessor SQL 171 (device_push_tokens). Staging
// apply authorized (wave 68) from staging read-live run 47025002804: the table, the functions and the triggers absent,
// equal to the derived pre-state (ops/production-sql-176-apply.md).
export const AUTHORIZED_SQL176_PUSH_NOTIFICATION_OUTBOX = Object.freeze({
  key: 'sql176',
  filename: 'aws/workflows/sql/176_push_notification_outbox.sql',
  migration_id: '176_push_notification_outbox',
  // The commit that last authored the file bytes.
  commit: '413422ef7e155bc7fe1d1d158c4521e2e91fbec9',
  source_sha256: '16425f80efb4bc023c97a74ce3c29ccca9e1d96005b0d65ab12a16cbf54ac21d',
  authorization: 'Owner approved 2026-12-03: staging apply (wave 68) from staging read-live run 47025002804',
  execute: true,
  // Staging read-live run 47025002804 (main 51a76803e, executor deploy run 47024557448): already_applied false,
  // precondition_failures [], prerequisites_missing [], predecessors { sql171: true }. Equal to the derived pre-state
  // (the table, the eleven functions and the five triggers absent).
  expected_live_definition_sha256: 'dafeadedd32f6cf48d289aec3bc99a9b0455766fbe1c8fb206d3b9b60383756f',
  // Code-derived: releaseIntendedHash('sql176', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '79d2a4be31ee8afd23c99730dd612b2aa6d85966a037b46e4f760b970b67c75e',
  // The file creates these functions and sets their ACL.
  function_identities: Object.freeze([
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
  ]),
});

// Bank account and routing number ciphertext staging pin: SQL 177 (owner 2026-12-03: "I send a form directly to check
// alt which is why i need to see the EIN, account and routing number. I cant view it in Moov so i need to be able to see
// it from platform admin compliance and docs for the tenant"). public.payment_provider_methods gains
// account_number_ciphertext and routing_number_ciphertext (nullable text, KMS ciphertext only: CHECK NULL or
// 'kms:v1:%'). No function, policy, trigger, grant or row change. Predecessor SQL 91 (routing_last_four).
// Staging apply authorized (wave 69) from staging read-live run 47222044244: both columns and both CHECKs absent, equal
// to the derived pre-state (ops/production-sql-177-apply.md).
export const AUTHORIZED_SQL177_BANK_ACCOUNT_NUMBER_CIPHERTEXT = Object.freeze({
  key: 'sql177',
  filename: 'aws/workflows/sql/177_bank_account_number_ciphertext.sql',
  migration_id: '177_bank_account_number_ciphertext',
  // The commit that last authored the file bytes.
  commit: '50531bd322e655884d72ea0c4a9986d10bd55959',
  source_sha256: '3f32d5e96a5bb07ace28756c58fde0f30be3f5a8e8f6bf9a6de2e7f903a4cc8e',
  authorization: 'Owner approved 2026-12-03: staging apply (wave 69) from staging read-live run 47222044244',
  execute: true,
  // Staging read-live run 47222044244 (main 7084b289c, executor deploy run 47221422395): already_applied false,
  // precondition_failures [], prerequisites_missing [], predecessors { sql91: true }. Equal to the derived pre-state
  // (both columns and both CHECKs absent).
  expected_live_definition_sha256: '963ebfe6b561b010bdfb5d6c1cf1b7ed988740094f2f9f057b7e2f3bb8a4499f',
  // Code-derived: releaseIntendedHash('sql177', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '2943d90eb1ace50d216b91946ffa82da66a6b7c9cbd6c924ed07c654fea8c5dc',
  // The file creates, replaces and sets the ACL of no function.
  function_identities: Object.freeze([]),
});

// Partner shared-check messages staging pin: SQL 178 (owner 2026-12-04: "partners shared on a check cannot send a message
// . it says new row violates row-level security policy for table "shared_check_messages""). One PERMISSIVE policy on
// public.shared_check_messages, aws_partner_insert_shared_check_messages FOR INSERT TO authenticated: a member of a
// company on an unrevoked share of the check (source or target) adds its own message as that company. No function,
// table, column, grant, trigger or row change. No predecessor.
// Staging apply authorized (wave 70) from staging read-live run 47343411748: the policy absent, equal to the derived
// pre-state (ops/production-sql-178-apply.md).
export const AUTHORIZED_SQL178_PARTNER_SHARED_CHECK_MESSAGES = Object.freeze({
  key: 'sql178',
  filename: 'aws/workflows/sql/178_partner_shared_check_messages.sql',
  migration_id: '178_partner_shared_check_messages',
  // The commit that last authored the file bytes.
  commit: 'fe13b896f515dbfc438e992a847953348bff0495',
  source_sha256: '3e7137747504cdbe4278346fb16ff52d84e7ca29704abd14d4fac9884b9274c5',
  authorization: 'Owner approved 2026-12-04: staging apply (wave 70) from staging read-live run 47343411748',
  execute: true,
  // Staging read-live run 47343411748 (main 89ea3fc85, executor deploy run 47342720785): already_applied false,
  // precondition_failures [], prerequisites_missing [], predecessors {}, both counts 1. Equal to the derived pre-state
  // (the policy absent).
  expected_live_definition_sha256: '2b528319daa5001c6cd56f179bcce73590d72ef074f9f5c7510951d649c737bd',
  // Code-derived: releaseIntendedHash('sql178', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '5e8c5a267b0d6291a5efd38d47cb17803289f55dd6426425b59d39c3ffabe17f',
  // The file creates, replaces and sets the ACL of no function.
  function_identities: Object.freeze([]),
});

// Check Alt tenant business unit staging pin: SQL 179 (owner 2026-12-04: "Under each individual tenant go to integrations
// and add areas for FI Key, busUnitID, busUnitName."; Check Alt then had every tenant registered with the owner's own
// ssoKey and FI key, so only the business unit is per tenant). public.checkalt_tenant_accounts gains bus_unit_id and
// bus_unit_name (nullable text) with their CHECKs, and the platform-owner-only setter
// public.aws_platform_owner_set_checkalt_business_unit(uuid, jsonb). No policy, trigger, grant or row change. No
// predecessor.
// Staging apply authorized (wave 71) from staging read-live run 47418747771: the columns, CHECKs and setter absent, equal to
// the derived pre-state (ops/production-sql-179-apply.md).
export const AUTHORIZED_SQL179_CHECKALT_TENANT_BUSINESS_UNIT = Object.freeze({
  key: 'sql179',
  filename: 'aws/workflows/sql/179_checkalt_tenant_business_unit.sql',
  migration_id: '179_checkalt_tenant_business_unit',
  // The commit that last authored the file bytes.
  commit: 'b03986573a4170d7aaa5d82b02a881edea095e57',
  source_sha256: '908ee77f6d6a151242a502ee39f2249f5c7106c4cfd0f143d91932b548cda641',
  authorization: 'Owner approved 2026-12-04: staging apply (wave 71) from staging read-live run 47418747771',
  execute: true,
  // Staging read-live run 47418747771 (main 4eca97fa5, executor deploy run 47418259000): already_applied false,
  // precondition_failures [], prerequisites_missing [], predecessors {}, both counts 1. Equal to the derived pre-state
  // (both columns, both CHECKs and the setter absent).
  expected_live_definition_sha256: 'fafb5cb112977b74c027ef33d33a97f36720c1d16b7892054fd8c40d5569f0dc',
  // Code-derived: releaseIntendedHash('sql179', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '9d094dc0c672369ad9c81045e51900b235b652d1344336f9558b53eb6a4dd0b9',
  function_identities: Object.freeze([
    'public.aws_platform_owner_set_checkalt_business_unit(uuid, jsonb)',
  ]),
});

// Push notification names staging pin: SQL 180 (owner 2026-12-05: "Can you just have the customer name, Jon Smith? I
// don't want that subject line or any line to get dragged out longer than it needs to be."; the subject the customer on
// the check, the partner who sent money, the customer who paid an invoice). SQL 176's five trigger functions replaced in
// place (the title and body only), three invoker helpers (aws_push_short_name, aws_push_insured_from_payee_line,
// aws_push_check_customer) and the invoice paid notification (aws_push_on_invoice_paid() and its trigger
// aws_push_invoice_paid on public.moov_invoices). No table, column, policy or grant change. Predecessor SQL 176;
// supersedes SQL 176 (release-sql-specs.mjs).
// Staging apply authorized (wave 72) from staging read-live run 47524338492: SQL 176's five trigger functions as SQL 176 left
// them, the four new functions and the trigger absent, equal to the derived pre-state (ops/production-sql-180-apply.md).
export const AUTHORIZED_SQL180_PUSH_NOTIFICATION_NAMES = Object.freeze({
  key: 'sql180',
  filename: 'aws/workflows/sql/180_push_notification_names.sql',
  migration_id: '180_push_notification_names',
  // The commit that last authored the file bytes.
  commit: '94bb454432fcdbbdde4302c885a9475ddc018f15',
  source_sha256: '4de746802479c1f868ab329f8f11aeaad999f3d261cd29eabd5eec6065ec4d11',
  authorization: 'Owner approved 2026-12-05: staging apply (wave 72) from staging read-live run 47524338492',
  execute: true,
  // Staging read-live run 47524338492 (main 34f3d843f, executor deploy run 47524061104): already_applied false,
  // precondition_failures [], prerequisites_missing [], predecessors { sql176: true }. Equal to the derived pre-state
  // (SQL 176's five trigger functions as SQL 176 left them; the four new functions and the trigger absent).
  expected_live_definition_sha256: '9436ee7a5e6ac38de064cc7bc5ee40767d197b2d22986c46be602ffe50af33aa',
  // Code-derived: releaseIntendedHash('sql180', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '99228e805309ad1be0aed794d52d8b51f9847efe001cabcd60b248e948f1067e',
  // Code-derived: releaseSupersededIntendedHash('sql176', SQL 176's bytes, 'sql180', these bytes): SQL 176's intended
  // state with the five trigger functions as these bytes render them; re-derived by the tests. After SQL 180, SQL 176
  // counts as applied only when every other object of its own still matches.
  superseded_intended_sha256: Object.freeze({ sql176: '5749f338affeeeaf49d6d3779ed5b233e04861b2c6600f782d7fafa6a0dd0dfc' }),
  function_identities: Object.freeze([
    'public.aws_push_short_name(text)',
    'public.aws_push_insured_from_payee_line(text)',
    'public.aws_push_check_customer(uuid)',
    'public.aws_push_on_endorsement_signed()',
    'public.aws_push_on_signer_signed()',
    'public.aws_push_on_transfer_status()',
    'public.aws_push_on_check_message()',
    'public.aws_push_on_shared_check_message()',
    'public.aws_push_on_invoice_paid()',
  ]),
});

// Outstanding-funds reminders staging pin: SQL 181 (owner 2026-12-05: "I also want notifications for claim check files
// that are in outstanding. If there is a claim check file that has outstanding money for more than 30 days, a notification
// should be sent to all users and partners with the customer name and the subject line, advising there is outstanding
// funds for that claim"; 30 days from the last check, every 30 days, "Outstanding deductible is for contractors only to
// show"). One table (public.push_outstanding_runs: RLS on, no policy, no grant), three owner-only functions
// (aws_push_claim_customer, aws_push_outstanding_scan, aws_push_outstanding_daily) and SQL 176's aws_push_outbox_claim
// replaced in place (SQL 176's body after one call to the daily gate; same result and grant). Predecessors SQL 176 and
// SQL 180; supersedes SQL 176 (release-sql-specs.mjs).
// Staging apply authorized (wave 73) from staging read-live run 47546582009 (after SQL 182 was applied in staging): SQL
// 176's claim, the three new functions and push_outstanding_runs absent, equal to the derived pre-state
// (ops/production-sql-181-apply.md).
export const AUTHORIZED_SQL181_PUSH_OUTSTANDING_REMINDERS = Object.freeze({
  key: 'sql181',
  filename: 'aws/workflows/sql/181_push_outstanding_reminders.sql',
  migration_id: '181_push_outstanding_reminders',
  // The commit that last authored the file bytes.
  commit: '67b44dcedb75fd06dbbc1ea999cb55234cd7f803',
  source_sha256: 'f7af3baa709e768be276f2dff25c7cb33b3e4df974ab89c58a3c00bd88ab88e8',
  authorization: 'Owner approved 2026-12-05: staging apply (wave 73) from staging read-live run 47546582009',
  execute: true,
  // Staging read-live run 47546582009 (main 3858172d4, executor deploy run 47545603525, after SQL 182's staging apply run
  // 47545906639): already_applied false, precondition_failures [], prerequisites_missing [], predecessors
  // { sql176: true, sql180: true }. Equal to the derived pre-state.
  expected_live_definition_sha256: '576c19eeeb3f73fcbbd61da45c780d7250814c48392c40cab926e3aa0866d7ea',
  // Code-derived: releaseIntendedHash('sql181', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '8878de7d0425ccbee9ba0361eec79dd41d6cdaf7660100401bd5108a468d7a19',
  // Code-derived: SQL 176's intended state (releaseIntendedState('sql176', its bytes)) with its five trigger functions as
  // SQL 180 renders them and aws_push_outbox_claim as these bytes render it, hashed by releaseStateHash('sql176', ...);
  // re-derived by the tests. After SQL 181, SQL 176 counts as applied only when every other object of its own still
  // matches. SQL 180's own value for SQL 176 (its staging pin) is not changed.
  superseded_intended_sha256: Object.freeze({ sql176: '2cb3c799d8427c816b8f549f6d7baadd7d664ff52d761650927652c2057f34c0' }),
  function_identities: Object.freeze([
    'public.aws_push_claim_customer(uuid, uuid)',
    'public.aws_push_outstanding_scan(timestamp with time zone)',
    'public.aws_push_outstanding_daily()',
    'public.aws_push_outbox_claim(integer)',
  ]),
});

// Claim settlement supplement-expected staging pin: SQL 182 (owner 2026-12-05, "Option 1": add the column SQL 181 needs;
// SQL 181's staging read-live run 47529251184 reported prerequisites_missing column
// public.claim_settlements.supplement_expected). public.claim_settlements gains supplement_expected numeric(12,2) NOT
// NULL DEFAULT 0, as supabase/migrations/20260607000000_claim_check_tracking.sql defined it. No function, policy,
// trigger, grant or row change; no predecessor. Applied before SQL 181 in each environment.
// Staging apply authorized (wave 74) from staging read-live run 47540396057: the column absent, equal to the derived
// pre-state (ops/production-sql-182-apply.md).
export const AUTHORIZED_SQL182_CLAIM_SETTLEMENTS_SUPPLEMENT_EXPECTED = Object.freeze({
  key: 'sql182',
  filename: 'aws/workflows/sql/182_claim_settlements_supplement_expected.sql',
  migration_id: '182_claim_settlements_supplement_expected',
  // The commit that last authored the file bytes.
  commit: '4ab5e9cdfefc36bc7fc513b88d4f2cb03cdd9d16',
  source_sha256: 'c4b0ad97c3d39c1643b8cd4d1d57152b4334ea883cca9b15d0588e73899f4eab',
  authorization: 'Owner approved 2026-12-05: staging apply (wave 74) from staging read-live run 47540396057',
  execute: true,
  // Staging read-live run 47540396057 (main 0e08d8ac1, executor deploy run 47540046913): already_applied false,
  // precondition_failures [], prerequisites_missing [], predecessors {}, counts claim_settlements_column_only_select_roles 0.
  // Equal to the derived pre-state (claim_settlements.supplement_expected absent).
  expected_live_definition_sha256: 'd898ee1d7312938851a899e0b874ad99ff477727cff4321cf45eb5a49172a593',
  // Code-derived: releaseIntendedHash('sql182', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'a6be39ca1a4bb39857c65ca9f3a05c53b2edefb7d861d83039021774a8fe22fa',
  // The file creates, replaces and sets the ACL of no function.
  function_identities: Object.freeze([]),
});

// Loss draft inspection and progress staging pin: SQL 183 (owner 2026-12-06: Monitored Claims "Inspection set (date), %
// work complete", "The tenant well enter the % complete", "It should go back to the same agent who handled the original
// request."). public.loss_draft_tracking gains inspection_date, work_complete_pct (CHECK 0..100),
// work_complete_updated_at and work_complete_updated_by, with column UPDATE for checksops and authenticated; new
// SECURITY DEFINER public.aws_loss_draft_return_to_mortgage_agent(uuid, text), EXECUTE checksops only. No predecessor.
// Staging apply authorized (wave 75) from staging read-live run 47701295399: every object absent, equal to the derived
// pre-state (ops/production-sql-183-apply.md).
export const AUTHORIZED_SQL183_LOSS_DRAFT_INSPECTION_PROGRESS = Object.freeze({
  key: 'sql183',
  filename: 'aws/workflows/sql/183_loss_draft_inspection_progress.sql',
  migration_id: '183_loss_draft_inspection_progress',
  // The commit that last authored the file bytes.
  commit: '4be14216a3dd4734eea8e0d55c53150514dcddb0',
  source_sha256: 'ddc92e23b767c67412da967302ef1e2073fe8a653fb983f2098d45697ad627c4',
  authorization: 'Owner approved 2026-12-06: staging apply (wave 75) from staging read-live run 47701295399',
  execute: true,
  // Staging read-live run 47701295399 (main ddf7ce204, executor deploy run 47700965505): already_applied false,
  // precondition_failures [], prerequisites_missing [], predecessors {}, counts loss_draft_tracking_unexpected_grant_roles 0.
  // Equal to the derived pre-state (every object absent).
  expected_live_definition_sha256: '63cb6547e6d4b4bca155e9031c5c9bfcf8f1dc45d5e5ac492638ed46fbef93db',
  // Code-derived: releaseIntendedHash('sql183', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'd18e942fc9d44634a1f88f333ea7c7443fad7f1016485e185a167b6165b4e5de',
  // The one function the file creates.
  function_identities: Object.freeze([
    'public.aws_loss_draft_return_to_mortgage_agent(uuid, text)',
  ]),
});

// Cash job delete staging pin: SQL 184 (owner 2026-12-06: "Users should be able to delete any cash jobs." and "new
// database change (SQL 184), plus the server change and a Delete button with a confirm step"). New SECURITY DEFINER
// public.aws_delete_cash_job(uuid), EXECUTE checksops only: a member of the job's tenant deletes the job, its checks kept
// and unlinked, its payments, line items and attachments deleted and kept in one audit_logs row. No table changes. No
// predecessor. Staging apply authorized (wave 77) from staging read-live run 47830492389: the function absent, equal to
// the derived pre-state (ops/production-sql-184-apply.md).
export const AUTHORIZED_SQL184_CASH_JOB_DELETE = Object.freeze({
  key: 'sql184',
  filename: 'aws/workflows/sql/184_cash_job_delete.sql',
  migration_id: '184_cash_job_delete',
  // The commit that last authored the file bytes.
  commit: '55af5a5921bea3706e75cfaf289bfbbd5b5740ba',
  source_sha256: 'aa2b282a367817e1921c24965194a0027cc9c3bc65c382d90393a6f81a8e4645',
  authorization: 'Owner approved 2026-12-07: staging apply (wave 77) from staging read-live run 47830492389',
  execute: true,
  // Staging read-live run 47830492389 (main 328e3d77, executor current: inspect run 47829074332; deploy run 47829654891
  // refused STALE_PACKAGE, nothing to deploy): already_applied false, precondition_failures [], the function absent.
  // Equal to the derived pre-state, releaseStateHash('sql184', {}).
  expected_live_definition_sha256: '5703a0dee355f94224dbc1bac777124f0094466abda02940128da5026023a5bc',
  // Code-derived: releaseIntendedHash('sql184', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'df0c41ccd31503d8f8e120eb59b3ec9f08dcb4a10e91082ef1b9714f45b3ba6a',
  // The one function the file creates.
  function_identities: Object.freeze([
    'public.aws_delete_cash_job(uuid)',
  ]),
});

// Loss draft inspection progress staging pin: SQL 185 (owner 2026-12-07, "Option 1"): SQL 183's Monitored Claims change
// (inspection date, the tenant's % work complete, return a completed Mortgage Desk request to the same agent) for
// production's public.loss_draft_tracking grants (SSM ada6cbd9-340b-4303-8d2b-7ecc6d95e927): SQL 183's objects, with
// sql185_unexpected_grants requiring only that checksops reads the table and updates monitoring_type. No predecessor.
// Staging apply authorized (wave 76) from staging read-live run 47731238929: SQL 183's objects in place, equal to the
// derived staging pre-state; the apply replaces only the function (ops/production-sql-185-apply.md).
export const AUTHORIZED_SQL185_LOSS_DRAFT_INSPECTION_PROGRESS_GRANTS = Object.freeze({
  key: 'sql185',
  filename: 'aws/workflows/sql/185_loss_draft_inspection_progress_grants.sql',
  migration_id: '185_loss_draft_inspection_progress_grants',
  // The commit that last authored the file bytes.
  commit: '63b908f2c90a0573c155a48f4d8f0675b245a9bc',
  source_sha256: 'c1dc34aae03f2472eaaf4b53d56ccf85f288a6c68e0c3008821344ffdadada56',
  authorization: 'Owner approved 2026-12-07: staging apply (wave 76) from staging read-live run 47731238929',
  execute: true,
  // Staging read-live run 47731238929 (main ce27ac2a, executor deploy run 47730909174): already_applied false,
  // precondition_failures [], prerequisites_missing [], predecessors {}, counts loss_draft_tracking_checksops_missing_grants 0.
  // Equal to the derived staging pre-state (SQL 183's objects, applied in wave 75, read under sql185).
  expected_live_definition_sha256: '01831225443d908ff4f894941976df80d437e060a1fa2b29d865d4864d848a5c',
  // Code-derived: releaseIntendedHash('sql185', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '70cfeaac00b5121203c271b538347f6dfda3fd75987017d53cedebc95198679f',
  // The one function the file creates (SQL 183's).
  function_identities: Object.freeze([
    'public.aws_loss_draft_return_to_mortgage_agent(uuid, text)',
  ]),
});

// Second loss draft staging pin: SQL 186 (owner 2026-12-07: "Users need to be able to add another mortgage to be handled
// by the mortgage agent. ..."; "Start the SQL 186 setup PR"; "Start the SQL 186 tooling PR"). A check's 2nd mortgage
// company gets its own loss draft: idx_loss_draft_check_id redefined on (check, endorsement order), the new SECURITY
// DEFINER public.aws_add_second_loss_draft(uuid, text, text) for tenant members, and SQL 166's
// public.aws_mortgage_desk_set_monitoring(uuid, text) acting on the request's own mortgage company's loss draft.
// Predecessor and supersedes SQL 166. Staging apply authorized (wave 78) from staging read-live run 47860135138: SQL 166's
// function, the new function absent and the Supabase index, equal to the derived pre-state (ops/production-sql-186-apply.md).
export const AUTHORIZED_SQL186_SECOND_LOSS_DRAFT = Object.freeze({
  key: 'sql186',
  filename: 'aws/workflows/sql/186_second_loss_draft.sql',
  migration_id: '186_second_loss_draft',
  // The commit that last authored the file bytes.
  commit: '2b9c1b45c8518a5f1594d9b013b825adb3635de9',
  source_sha256: 'ac0508c0801da10aedf482bd93270b82b0b41a35abb83457cb035841289c1c91',
  authorization: 'Owner approved 2026-12-07: staging apply (wave 78) from staging read-live run 47860135138',
  execute: true,
  // Staging read-live run 47860135138 (main a0ce6be5, executor deploy run 47854217614 after inspect run 47853520551):
  // already_applied false, precondition_failures [], prerequisites_missing [], predecessors {"sql166": true},
  // index_definitions supabase_20260309012836, other_per_check_unique_indexes 0, every definer_writes relation ok.
  // Equal to the derived pre-state, releaseStateHash('sql186', releaseReplacedPreState('sql186') with SQL 166's function).
  expected_live_definition_sha256: '083a1ff78616a0c521393d80828a8a20da1b62259e9bd1d93e20d83490bb62cd',
  // Code-derived: releaseIntendedHash('sql186', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '29e941b90b25c22afca657702ca158d748587f6b6f88930edf8f797113138f48',
  // The new function and SQL 166's, which the file replaces.
  function_identities: Object.freeze([
    'public.aws_add_second_loss_draft(uuid, text, text)',
    'public.aws_mortgage_desk_set_monitoring(uuid, text)',
  ]),
});

// Partner API connections staging pin: SQL 187 (owner 2026-12-07: "I want a user to be able to upload a check in Claim
// Titan so that is captures everything as it would if it was uploaded in ChecksOps. I want the Check to also show in
// ChecksOps if uploaded through Claim Titan"; "go with the API upload and start building phase 1"; "For right now the
// platform tenant can create the API keys"; "keep the caps and start the SQL 187 tooling PR"). The database half of the
// partner API: four tables (partner_api_connections, partner_api_check_links, partner_api_events,
// partner_api_rate_windows; RLS on, no policy, no grant), sixteen functions (four internal, twelve EXECUTE checksops)
// and one AFTER UPDATE trigger on check_intake_items that queues the partner's events. No predecessor; supersedes
// nothing. Staging apply authorized (wave 79) from staging read-live run 47914382588: every object absent, equal to the
// derived absent state (ops/production-sql-187-apply.md).
export const AUTHORIZED_SQL187_PARTNER_API_CONNECTIONS = Object.freeze({
  key: 'sql187',
  filename: 'aws/workflows/sql/187_partner_api_connections.sql',
  migration_id: '187_partner_api_connections',
  // The commit that last authored the file bytes.
  commit: '333a66e9b3def29ad94b2d0b63ff8fdddf210109',
  source_sha256: '222429c44a50c1cbc9e758c39bfaf444dbd2f0bdbddee2c3d95e4c131ea9c6dd',
  authorization: 'Owner approved 2026-12-07: staging apply (wave 79) from staging read-live run 47914382588',
  execute: true,
  // Staging read-live run 47914382588 (main 30350f06, executor deploy run 47910060128 after inspect run 47909442228):
  // already_applied false, precondition_failures [], prerequisites_missing [], predecessors {}, all sixteen functions
  // absent, every definer_writes relation ok. Equal to the derived absent state, releaseStateHash('sql187', {}).
  expected_live_definition_sha256: '2148616af3371d6cea67bcfe0597cc26d768c0d62d1238e370624c809284256d',
  // Code-derived: releaseIntendedHash('sql187', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '501a8a7b86ad37d951dd54f2bc7b876cdb8c21b46f42cfd6b2fe4160fcf29fc0',
  // The sixteen functions the file creates, in file order.
  function_identities: Object.freeze([
    'public.aws_partner_api_check_snapshot(uuid, uuid)',
    'public.aws_partner_api_enqueue(uuid, text, text, jsonb)',
    'public.aws_partner_api_caller_connection(uuid)',
    'public.aws_partner_api_authenticate(text, text)',
    'public.aws_partner_api_create_connection(uuid, uuid, text, text, text, text, text)',
    'public.aws_partner_api_set_webhook(uuid, text)',
    'public.aws_partner_api_revoke_connection(uuid)',
    'public.aws_partner_api_list_connections(uuid)',
    'public.aws_partner_api_find_request(uuid, text)',
    'public.aws_partner_api_link_check(uuid, uuid, text, text, text, text)',
    'public.aws_partner_api_get_check(uuid, uuid)',
    'public.aws_partner_api_list_checks(uuid, text, integer)',
    'public.aws_partner_api_list_events(uuid, bigint, integer)',
    'public.aws_partner_api_on_check_change()',
    'public.aws_partner_api_events_claim(integer)',
    'public.aws_partner_api_event_finish(uuid, boolean, integer, text)',
  ]),
});

// Loss draft add document staging pin: SQL 188 (owner 2026-12-08: "I need to be able to add documents in the loss draft.
// Right now, if I click the tab docs and hit add document, I receive an error when clicking any document saying fail to
// add operation not allowed listed", then "Start PR 1" and "Yes start the tooling PR"). New SECURITY DEFINER
// public.aws_add_loss_draft_document(uuid, text, text), EXECUTE checksops only: a member of the loss draft's check
// tenant, or a mortgage agent on an open or assigned request for the check, adds one document with one
// loss_draft_audit_log row. No table changes. No predecessor. Staging apply authorized (wave 80) from staging read-live
// run 48139192593: the function absent, equal to the derived absent state (ops/production-sql-188-apply.md).
export const AUTHORIZED_SQL188_LOSS_DRAFT_ADD_DOCUMENT = Object.freeze({
  key: 'sql188',
  filename: 'aws/workflows/sql/188_loss_draft_add_document.sql',
  migration_id: '188_loss_draft_add_document',
  // The commit that last authored the file bytes.
  commit: 'fc4445f92ac41eb771bd991828ef1b7d4a189b39',
  source_sha256: 'c0c2766bfc2a2647c26dbbf7e1cbe0012e9a9d656111526950f209f59d3073c3',
  authorization: 'Owner approved 2026-12-08: staging apply (wave 80) from staging read-live run 48139192593',
  execute: true,
  // Staging read-live run 48139192593 (main baa29a31, executor deploy run 48138382444 after inspect run 48137017878):
  // already_applied false, precondition_failures [], the function absent, every definer_writes relation ok. Equal to
  // the derived absent state, releaseStateHash('sql188', {}).
  expected_live_definition_sha256: 'd1fb85338d014922ffcc8ea1def988f96bb704521ac5f6ac85138a17c5e37990',
  // Code-derived: releaseIntendedHash('sql188', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '871949105b12fa86924e5e6acad4dc6b243c246223c90a7d66d064c736a11826',
  // The one function the file creates.
  function_identities: Object.freeze([
    'public.aws_add_loss_draft_document(uuid, text, text)',
  ]),
});

// Internal check messages staging pin: SQL 189 (owner 2026-12-08: "property pros consulting should [not] see any other
// tenants messages. right now they can see Freedom Adjustments. Fix ASAP"). A check's internal messages are read by the
// check's own company, not by a partner the check is shared with: the SELECT policies aws_select_check_messages on
// public.check_messages and aws_select_check_message_reads on public.check_message_reads dropped and created again on
// public.aws_can_access_check_non_partner(check_id), each with its comment, and SQL 126's
// public.get_check_unread_counts() replaced in place with the one HAVING call changed (same attributes; no grant
// change). No table, column, grant or row change. Predecessor SQL 126; supersedes SQL 126 (release-sql-specs.mjs).
// Retired 2026-12-09, never applied anywhere: the owner withdrew it before the staging apply ("If the check is shared
// the partner company should be able to view those messages"). The staging apply had been authorized (wave 82) from
// staging read-live run 48218268874; no apply run was started (ops/production-sql-189-apply.md).
export const AUTHORIZED_SQL189_INTERNAL_CHECK_MESSAGES_OWNER_ONLY = Object.freeze({
  key: 'sql189',
  filename: 'aws/workflows/sql/189_internal_check_messages_owner_only.sql',
  migration_id: '189_internal_check_messages_owner_only',
  // The commit that last authored the file bytes.
  commit: 'dd659aaf9334343a6a429c5fa033b138b14344a7',
  source_sha256: 'd38e57ecc251436660ef1e1f69977a29a22aa0f18cda725c1da119ff46c87b15',
  // Was 'Owner approved 2026-12-09: staging apply (wave 82) from staging read-live run 48218268874'
  // (execute true); retired when the owner withdrew SQL 189 before any apply, so it can never execute.
  authorization: 'Retired 2026-12-09: withdrawn by the owner before any apply (a partner keeps reading the messages of a check shared with it); never applied',
  execute: false,
  // Staging read-live run 48218268874 (main a551f1d9; executor inspect run 48217784817 read the live executor
  // 1rfA/3snTFnVGbOqbdCcxBizTRBKuNipGHq+6YR2gt8= already carrying main's package): already_applied false,
  // precondition_failures [], prerequisites_missing [] (SQL 190 applied in staging by run 48211686473), predecessors
  // sql126 true, the five counts 1. The same value read-live run 48198708672 read before SQL 190, when the function was
  // still missing. Equal to the pre-state the tests derive (SQL 126's get_check_unread_counts() and the two aws/rls 12
  // policies).
  expected_live_definition_sha256: '39af818323f7231f979d3e8e9af6cd92efe75ca903cef54898052af46ffe7e2b',
  // Code-derived: releaseIntendedHash('sql189', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '24ffe1b03177bdfcda08a146f0b1394ebbc7ef94b7115a4f5cf9e7f0a0323c90',
  // Code-derived: releaseSupersededIntendedHash('sql126', SQL 126's bytes, 'sql189', these bytes): SQL 126's intended
  // state with get_check_unread_counts() as these bytes render it; re-derived by the tests. After SQL 189, SQL 126
  // counts as applied only when its other twelve functions still match.
  superseded_intended_sha256: Object.freeze({ sql126: 'ae7d032916a8f1c5c65615da52ef092de801b662f1d54c0301906e3eeee75b86' }),
  // The one function the file replaces (the two policies are in the spec).
  function_identities: Object.freeze([
    'public.get_check_unread_counts()',
  ]),
});

// Check access without the partner branch staging pin: SQL 190 (owner 2026-12-09: "Start SQL 190 (a new migration PR that
// adds public.aws_can_access_check_non_partner(uuid); nothing applied"). One new SECURITY DEFINER function,
// public.aws_can_access_check_non_partner(uuid): the ELSE branch of the live public.aws_can_access_check (aws/rls 34),
// word for word; EXECUTE checksops, authenticated and the owner. SQL 189 needs it (its staging read-live and production
// inspect of 2026-12-09 reported it missing), so SQL 190 goes before SQL 189. No table, policy, grant or row change; no
// predecessor, nothing superseded (release-sql-specs.mjs). Staging apply authorized (wave 81) from staging read-live
// run 48207281539: the function absent, equal to the derived absent state (ops/production-sql-190-apply.md).
export const AUTHORIZED_SQL190_CHECK_ACCESS_NON_PARTNER = Object.freeze({
  key: 'sql190',
  filename: 'aws/workflows/sql/190_check_access_non_partner.sql',
  migration_id: '190_check_access_non_partner',
  // The commit that last authored the file bytes.
  commit: 'd9ca11d45a0814eb3cce3bcd3b85ef3fd5deb74a',
  source_sha256: '8140d23c8017eed04d5dc5e3c4ec9835c05b568e4d8debb0040f152f3dc7a415',
  authorization: 'Owner approved 2026-12-09: staging apply (wave 81) from staging read-live run 48207281539',
  execute: true,
  // Staging read-live run 48207281539 (main c98b80da, executor deploy run 48206814286 after inspect run 48206073541):
  // already_applied false, precondition_failures [], the function absent, both counts 1 (the live
  // public.aws_can_access_check is aws/rls 34's), check_intake_items reachable. Equal to the derived absent state,
  // releaseStateHash('sql190', {}).
  expected_live_definition_sha256: '9b4e0b87a0e8c7b2d6af01135759ede81110b25c0c3275a03ed056276567fb7a',
  // Code-derived: releaseIntendedHash('sql190', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'f23842df6d5b4ccd72fb25ff8afbf307899e9f16de41e3390fa1b677a1229798',
  // The one function the file creates.
  function_identities: Object.freeze([
    'public.aws_can_access_check_non_partner(uuid)',
  ]),
});

// Outstanding reminders from the deposit staging pin: SQL 191 (owner 2026-12-13: "For the outstanding checks
// notifications for that 30 days of an outstanding check should not begin until after a check is deposited. that is when
// the 30 days starts, not the date of issuance"). SQL 181's aws_push_outstanding_scan(timestamptz) replaced in place
// (same signature, attributes, owner and owner-only grant): its clock is the claim's newest deposit
// (check_intake_items.deposited_at, else deposit_items.cleared_at), a claim with no deposited check is not reminded, and
// a claim reminded in the last 29 days is not reminded again. Predecessor SQL 181; supersedes SQL 181
// (release-sql-specs.mjs). Staging apply authorized (wave 83) from staging read-live run 49130866005: SQL 181's scan in
// place, equal to the derived pre-state (ops/production-sql-191-apply.md).
export const AUTHORIZED_SQL191_PUSH_OUTSTANDING_FROM_DEPOSIT = Object.freeze({
  key: 'sql191',
  filename: 'aws/workflows/sql/191_push_outstanding_from_deposit.sql',
  migration_id: '191_push_outstanding_from_deposit',
  // The commit that last authored the file bytes.
  commit: '286eba6e241a48196b08d6f60453cf0900013d74',
  source_sha256: '4ee3d7bf52097eb2ad4af7502518edbfbfaa00d752e6881f42d076aa9344a937',
  authorization: 'Owner approved 2026-12-13: staging apply (wave 83) from staging read-live run 49130866005',
  execute: true,
  // Staging read-live run 49130866005 (main df09b444, executor deploy run 49130511858 after inspect run 49129987464):
  // already_applied false, precondition_failures [], SQL 181's aws_push_outstanding_scan in place. Equal to the derived
  // pre-state, releaseStateHash('sql191', SQL 181's scan).
  expected_live_definition_sha256: '96e7c980ff255c508ba5e74c448ca392985510ec1abef0cdfaac4739b328bcc4',
  // Code-derived: releaseIntendedHash('sql191', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '2920924f7aba57c384705b5f91fbd401e80c42f2c2431d11f3510c1cd0ac9524',
  // Code-derived: releaseSupersededIntendedHash('sql181', SQL 181's bytes, 'sql191', these bytes): SQL 181's intended
  // state with aws_push_outstanding_scan as these bytes render it; re-derived by the tests. After SQL 191, SQL 181 counts
  // as applied only when every other object of its own still matches. SQL 181's own value for SQL 176 is not changed.
  superseded_intended_sha256: Object.freeze({ sql181: '55248ff193df53776920fd6fb0341a2ba4304ec7b0cafa7fbbfda5b1b1ce7057' }),
  // The one function the file replaces.
  function_identities: Object.freeze([
    'public.aws_push_outstanding_scan(timestamp with time zone)',
  ]),
});

// External disbursement past the check amount staging pin: SQL 192 (owner 2026-12-14: "Just allow tenants to disburse
// more than that check amount for every check"; "Yes start the SQL 192 on staging"). SQL 150's
// public.aws_record_external_disbursement(uuid, uuid, jsonb, text) replaced in place with two changes: a total above what
// is left on the check is recorded (no external_disbursement_exceeds_available), and remaining_cents is never below 0
// (fully_disbursed once the total reaches what was left); everything else is SQL 150's, EXECUTE for checksops and the
// owner. Predecessor and supersedes SQL 150 (release-sql-specs.mjs). Staging apply authorized (wave 84) from staging
// read-live run 49301973594: SQL 150's function in place, equal to the derived pre-state (ops/production-sql-192-apply.md).
export const AUTHORIZED_SQL192_EXTERNAL_DISBURSEMENT_PAST_CHECK_AMOUNT = Object.freeze({
  key: 'sql192',
  filename: 'aws/workflows/sql/192_external_disbursement_past_check_amount.sql',
  migration_id: '192_external_disbursement_past_check_amount',
  // The commit that last authored the file bytes.
  commit: '775d5de7a6ebb22731b9c0a5631e0974a3b94267',
  source_sha256: 'a86b43fb772b20e97e2d35d1efb46aaaf0be04da4b91df9be4982110ab4e69fb',
  authorization: 'Owner approved 2026-12-14: staging apply (wave 84) from staging read-live run 49301973594',
  execute: true,
  // Staging read-live run 49301973594 (main e16d05e0, executor deploy run 49301006274 after inspect run 49300140431):
  // already_applied false, precondition_failures [], SQL 150's aws_record_external_disbursement in place. Equal to the
  // derived pre-state, releaseStateHash('sql192', SQL 150's function).
  expected_live_definition_sha256: 'f0bb6cef232bc6ef87999950b58e2533ec78b42079200ef5b118f7d49a4aac33',
  // Code-derived: releaseIntendedHash('sql192', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'ecf280c33748e2e3fa14fd4b8fb1839c525749616aa5d33a7c2801d0e4fb672d',
  // The one function the file replaces.
  function_identities: Object.freeze([
    'public.aws_record_external_disbursement(uuid, uuid, jsonb, text)',
  ]),
});

// Endorsement daily reminders staging pin: SQL 193 (owner 2026-12-14: "Once a check is reviewed and started for
// endorsing, emails automatically go out and resend daily"; "yes start with daily reminder emails"; tooling: "start the
// SQL 193 tooling next"). Two new SECURITY DEFINER functions for the scheduled endorsement-reminders job:
// public.aws_endorsement_reminders_claim(timestamptz, integer) and public.aws_endorsement_reminder_finish(uuid, boolean,
// text), row security off, EXECUTE for checksops and the owner only. No predecessor; the expected pre-state is the
// derived absent state (release-sql-specs.mjs). Staging apply authorized (wave 85) from staging read-live run
// 49365082782: both functions absent, equal to the derived pre-state (ops/production-sql-193-apply.md).
export const AUTHORIZED_SQL193_ENDORSEMENT_DAILY_REMINDERS = Object.freeze({
  key: 'sql193',
  filename: 'aws/workflows/sql/193_endorsement_daily_reminders.sql',
  migration_id: '193_endorsement_daily_reminders',
  // The commit that last authored the file bytes.
  commit: 'ca96cc47c176f9387025fdc6edca06e40eba1e2d',
  source_sha256: 'a2515cccb87c3d5660bcfc050d42fbeb09f5f4c003a840da022de017f106aeaa',
  authorization: 'Owner approved 2026-12-14: staging apply (wave 85) from staging read-live run 49365082782',
  execute: true,
  // Staging read-live run 49365082782 (main 90f8a644, executor deploy run 49364166357 after inspect run 49363458031):
  // already_applied false, precondition_failures [], prerequisites_missing [], both functions absent. Equal to the
  // derived pre-state, releaseStateHash('sql193', {}).
  expected_live_definition_sha256: '37e05245fc0b8ce448ef3c732b274eff2106735bd12a6e1bb6ed2847a5cca644',
  // Code-derived: releaseIntendedHash('sql193', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '46aaf08f5e90371c385417a29601cad36386903522977252c5950789c84ddec0',
  // The two functions the file creates.
  function_identities: Object.freeze([
    'public.aws_endorsement_reminders_claim(timestamp with time zone, integer)',
    'public.aws_endorsement_reminder_finish(uuid, boolean, text)',
  ]),
});

// Review fees, link days and an edited endorsement email staging pin: SQL 194 (owner 2026-12-14: in review "Add the % or
// flat fee that stakeholder would received here", "Add email for payees", "Edit expiration days here"; while endorsing "IF
// an email needs to be edited, the users can edit them and resend sooner than 24 hours"; "I want all of these built").
// check_stakeholders fee_type, fee_percent and fee_amount, check_intake_items.endorsement_link_days and
// check_endorsements.email_message with their CHECKs and column UPDATE for checksops and authenticated; the member UPDATE
// policy aws_member_update_check_stakeholders; SQL 193's aws_endorsement_reminders_claim(timestamptz, integer) replaced in
// place (same signature, result, attributes and grant) and the new aws_endorsement_reminder_messages(uuid[]), EXECUTE
// checksops and the owner. Predecessor SQL 193; supersedes SQL 193 (release-sql-specs.mjs). Staging apply authorized
// (wave 86) from staging read-live run 49408982343: SQL 193's claim in place, equal to the derived pre-state
// (ops/production-sql-194-apply.md).
export const AUTHORIZED_SQL194_REVIEW_FEES_LINK_DAYS_EMAIL_MESSAGE = Object.freeze({
  key: 'sql194',
  filename: 'aws/workflows/sql/194_review_fees_link_days_email_message.sql',
  migration_id: '194_review_fees_link_days_email_message',
  // The commit that last authored the file bytes.
  commit: 'c928927d9e14279a563b0f99bbfecdb40f73ba72',
  source_sha256: '6feabd61d86921e21af407a1aeda2cbdbc237feb8fce957f12f4ba50a2051358',
  authorization: 'Owner approved 2026-12-14: staging apply (wave 86) from staging read-live run 49408982343',
  execute: true,
  // Staging read-live run 49408982343 (main a0a7227b, executor deploy run 49408208423 after inspect run 49407427429):
  // already_applied false, precondition_failures [], prerequisites_missing [], predecessors { sql193: true }. Equal to
  // the derived pre-state, releaseStateHash('sql194', SQL 193's claim as SQL 193's bytes render it).
  expected_live_definition_sha256: '5195b0cd56a24f3f6ab81f13a3022fbe9234cd1fba5ea4590f154efadc8e5e38',
  // Code-derived: releaseIntendedHash('sql194', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '116cf42a3d29e09c72d3eb6bd58a86b1e05122fdc7132fd2660812aaeeaa1e8f',
  // Code-derived: releaseSupersededIntendedHash('sql193', SQL 193's bytes, 'sql194', these bytes): SQL 193's intended
  // state with aws_endorsement_reminders_claim as these bytes render it; re-derived by the tests. After SQL 194, SQL 193
  // counts as applied only while its aws_endorsement_reminder_finish still matches.
  superseded_intended_sha256: Object.freeze({ sql193: '4b6275d56ec5afa115908405f8ca0508c25b52be3f96578b18027dba687c282b' }),
  // The function the file replaces and the one it creates.
  function_identities: Object.freeze([
    'public.aws_endorsement_reminders_claim(timestamp with time zone, integer)',
    'public.aws_endorsement_reminder_messages(uuid[])',
  ]),
});

// Automatic-deposit opt-in staging pin: SQL 195 (owner 2026-12-15: a scheduled job with no signed-in user submits check
// deposits for the companies that opted in; no dollar limit per check, a temporary rollout to two companies, every member
// of an opted-in company benefits, a kill switch must exist). Two new tables, public.tenant_auto_deposit_optins and the
// append-only public.tenant_auto_deposit_optin_audit (RLS on, one SELECT policy each, SELECT only for checksops and
// authenticated), the audit trigger on the first, and three new SECURITY DEFINER functions:
// aws_tenant_auto_deposit_optin_audit_row() (the owner only), aws_set_tenant_auto_deposit_optin(uuid, boolean) and
// aws_tenant_auto_deposit_optin(uuid) (EXECUTE checksops, authenticated and the owner). Predecessors SQL 97 and SQL 106;
// supersedes nothing; the expected pre-state is the derived absent state (release-sql-specs.mjs). Staging apply
// authorized (wave 87) from staging read-live run 49543936734: every object of the file absent, equal to the derived
// pre-state (ops/production-sql-195-apply.md).
export const AUTHORIZED_SQL195_TENANT_AUTO_DEPOSIT_OPTIN = Object.freeze({
  key: 'sql195',
  filename: 'aws/workflows/sql/195_tenant_auto_deposit_optin.sql',
  migration_id: '195_tenant_auto_deposit_optin',
  // The commit that last authored the file bytes.
  commit: '410cf4aac0303cf36453e5428796cdd62731567c',
  source_sha256: 'b3176e35415cb2c9fb1aa339d9895291769a15eed61b4c1d73814e340e82f655',
  authorization: 'Owner approved 2026-12-15: staging apply (wave 87) from staging read-live run 49543936734',
  execute: true,
  // Staging read-live run 49543936734 (main 9d601c6e, executor deploy run 49543066506 after inspect run 49542482499):
  // already_applied false, precondition_failures [], prerequisites_missing [], predecessors { sql97: true, sql106: true }.
  // Equal to the derived pre-state, releaseStateHash('sql195', {}) (every object of the file absent).
  expected_live_definition_sha256: '6d0b0b309d8ac8dcbc9dafd2acad0488e44cad7fe0c62907a6ffc10ba37971ce',
  // Code-derived: releaseIntendedHash('sql195', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '76c695535453494bf8136d8cf47ef475a415f064a5c4d62ededb0b2fa3fe237d',
  // The three functions the file creates.
  function_identities: Object.freeze([
    'public.aws_tenant_auto_deposit_optin_audit_row()',
    'public.aws_set_tenant_auto_deposit_optin(uuid, boolean)',
    'public.aws_tenant_auto_deposit_optin(uuid)',
  ]),
});

// Automatic check payouts staging pin: SQL 196 (2026-12-15: once a check's deposit has cleared, a scheduled job with no
// signed-in user sends each stakeholder the share set on the check; paid as soon as the deposit is cleared, no dollar
// limit, the companies come from the job's input, a check is paid at most once). One new table,
// public.check_auto_payouts (RLS on, one SELECT policy, SELECT only for checksops and authenticated), and five new
// SECURITY DEFINER functions: aws_check_auto_payout_shares(uuid) (the owner only),
// aws_set_check_auto_payout(uuid, boolean, uuid) and aws_check_auto_payout(uuid) (EXECUTE checksops, authenticated and
// the owner), aws_auto_payouts_claim(timestamptz, integer, uuid[]) and aws_auto_payout_finish(uuid, text, text) (EXECUTE
// checksops and the owner). Predecessors SQL 97 and SQL 106; supersedes nothing; the expected pre-state is the derived
// absent state (release-sql-specs.mjs). Staging apply authorized (wave 88) from staging read-live run 49578297310: every
// object of the file absent, equal to the derived pre-state (ops/production-sql-196-apply.md).
export const AUTHORIZED_SQL196_CHECK_AUTO_PAYOUTS = Object.freeze({
  key: 'sql196',
  filename: 'aws/workflows/sql/196_check_auto_payouts.sql',
  migration_id: '196_check_auto_payouts',
  // The commit that last authored the file bytes.
  commit: 'c1efa8863d5f67b9b50610cd8dec6cc5be014efc',
  source_sha256: '60307d0f8dbb9d56f989a418a55dc9423acfb276ffe3e3dfcf603da295f48224',
  authorization: 'Owner approved 2026-12-15: staging apply (wave 88) from staging read-live run 49578297310',
  execute: true,
  // Staging read-live run 49578297310 (main 543d6742, executor deploy run 49577387028 after inspect run 49576447649):
  // already_applied false, precondition_failures [], prerequisites_missing [], predecessors { sql97: true, sql106: true }.
  // Equal to the derived pre-state, releaseStateHash('sql196', {}) (every object of the file absent).
  expected_live_definition_sha256: '3736eaae2e22f623129e228d89d53d311106a3b282ccca133ae8a8027ae0d9f3',
  // Code-derived: releaseIntendedHash('sql196', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '7573f804a5d1e94e3544c593b0424ac57d7fc958febe559e41938cc7fef7abaa',
  // The five functions the file creates.
  function_identities: Object.freeze([
    'public.aws_check_auto_payout_shares(uuid)',
    'public.aws_set_check_auto_payout(uuid, boolean, uuid)',
    'public.aws_check_auto_payout(uuid)',
    'public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])',
    'public.aws_auto_payout_finish(uuid, text, text)',
  ]),
});

// Automatic payout deposit-age fallback staging pin: SQL 197 (2026-12-17: asked what the backup should be when a deposit
// never shows as cleared, the owner chose "Automatic after X days", with X "4 business days"). SQL 196's
// public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) replaced in place (same signature, result, attributes and
// grant): it also takes an armed check whose own company's deposit Check Alt accepted (submitted, with its reference) at
// least 4 business days (Monday to Friday, UTC dates, no holidays) before the run, when no deposit of the check came back
// returned or rejected, and records that claim as the 4-business-day fallback; everything else is SQL 196's, EXECUTE for
// checksops and the owner. Predecessor SQL 196; supersedes SQL 196 (release-sql-specs.mjs). Staging apply authorized
// (wave 89) from staging read-live run 50065737773: SQL 196's claim in place, equal to the derived pre-state
// (ops/production-sql-197-apply.md).
export const AUTHORIZED_SQL197_AUTO_PAYOUT_DEPOSIT_AGE_FALLBACK = Object.freeze({
  key: 'sql197',
  filename: 'aws/workflows/sql/197_auto_payout_deposit_age_fallback.sql',
  migration_id: '197_auto_payout_deposit_age_fallback',
  // The commit that last authored the file bytes.
  commit: 'cfaacebf4d65b950c9bd514f7db6c29aa5650691',
  source_sha256: '90bf6a99ba3983615a59d6096a6fa9cd01e7e3278510c8a5000d491234735e45',
  authorization: 'Owner approved 2026-12-17: staging apply (wave 89) from staging read-live run 50065737773',
  execute: true,
  // Staging read-live run 50065737773 (main f1571e4f, executor deploy run 50064872613 after inspect run 50064232149):
  // already_applied false, precondition_failures [], prerequisites_missing [], predecessors { sql196: true }.
  // Equal to the derived pre-state, releaseStateHash('sql197', { functions: { claim: SQL 196's intended claim } })
  // (SQL 196's aws_auto_payouts_claim in place, as applied).
  expected_live_definition_sha256: '115dea5ad8d62aa21d55f6895049e50960eb7fba167fe6c1132119fabdc03dfa',
  // Code-derived: releaseIntendedHash('sql197', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '03235521a18fa8820c929369d11c9a7747fe364ea38824b6350367fdf15a898b',
  // Code-derived: releaseSupersededIntendedHash('sql196', SQL 196's bytes, 'sql197', these bytes): SQL 196's intended
  // state with aws_auto_payouts_claim as these bytes render it; re-derived by the tests. After SQL 197, SQL 196 counts
  // as applied only while its table, policy and other four functions still match.
  superseded_intended_sha256: Object.freeze({ sql196: '5c61ee6e1d54629d11fff8ed46a7115dec68a370b057a6ed8e05104ae306b419' }),
  // The one function the file replaces.
  function_identities: Object.freeze([
    'public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])',
  ]),
});
// Standard send fee staging pin: SQL 198 (owner 2026-12-17: wallet-aware send speeds, "$1.00 / $0.75 / $0.50", and "Add
// the database change (Recommended)" for the $0.50). SQL 120's aws_send_speed_fee_type(text),
// aws_send_speed_fee_cents(uuid, text) and aws_record_send_speed_fee() replaced in place (same signatures, results,
// attributes and grant, EXECUTE for the owner only): 'standard' becomes moov_standard at a flat 50 cents, next-day and
// same-day unchanged, and a recipient's existing fee is found whatever its send fee type; two columns on
// tenant_maintenance_payments, standard_count and standard_usage_cents. Predecessor SQL 120; supersedes SQL 120
// (release-sql-specs.mjs). The API that writes 'next_day' for a Next Day send must be live first. Staging apply
// authorized (wave 90) from staging read-live run 50088234150: SQL 120's three send fee functions in place, the two
// columns absent, equal to the derived pre-state (ops/production-sql-198-apply.md).
export const AUTHORIZED_SQL198_STANDARD_SEND_FEE = Object.freeze({
  key: 'sql198',
  filename: 'aws/workflows/sql/198_standard_send_fee.sql',
  migration_id: '198_standard_send_fee',
  // The commit that last authored the file bytes.
  commit: '21afc67e76d422b35c0aa7b70fbddff53c45132a',
  source_sha256: 'ea96b4a958d05f46a720362bfa11e32aca5c0db6e8fbeb88f3004e34da5990d1',
  authorization: 'Owner approved 2026-12-17: staging apply (wave 90) from staging read-live run 50088234150',
  execute: true,
  // Staging read-live run 50088234150 (main 04270463, executor deploy run 50087074874 after inspect run 50086188708):
  // already_applied false, precondition_failures [], prerequisites_missing [], predecessors { sql120: true },
  // event_type_checks 0. Equal to the derived pre-state, releaseStateHash('sql198', { functions: SQL 120's three send
  // fee functions }) (SQL 120's functions in place, as applied; the two columns absent).
  expected_live_definition_sha256: '98be0dcc5c329964c575887f46071744c578514e45b8a3991d580ea48b3334ae',
  // Code-derived: releaseIntendedHash('sql198', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '69b1d4c05efb261338e2ae5d745b171567d173552e25c2893a592ae4f851702b',
  // Code-derived: releaseSupersededIntendedHash('sql120', SQL 120's bytes, 'sql198', these bytes): SQL 120's intended
  // state with the three send fee functions as these bytes render them; re-derived by the tests. After SQL 198, SQL 120
  // counts as applied only while its other functions, its triggers and its index still match.
  superseded_intended_sha256: Object.freeze({ sql120: '4c3991b8794004e3b1ec55c7f2453d74f358dac6f11ff41f5e4d3896208a8e90' }),
  // The three functions the file replaces.
  function_identities: Object.freeze([
    'public.aws_send_speed_fee_type(text)',
    'public.aws_send_speed_fee_cents(uuid, text)',
    'public.aws_record_send_speed_fee()',
  ]),
});
// Wallet top-up staging pin: SQL 199 (owner 2026-12-17: "keep money in your wallet", "we would want that $10,000 to be
// in the wallet by the time the check gets deposited", "add pull early to part 2", "Build Part 2"). Two new tables,
// tenant_wallet_topup (the company's daily and early robots) and wallet_topup_pulls (every pull the job started), RLS on
// with one SELECT policy each and SELECT only for checksops and authenticated; aws_set_wallet_topup(uuid, text, boolean,
// uuid) (a member turns a robot on with their own fresh wallet.topup_authorize step-up, or off with none; the platform
// owner only off), the job's aws_wallet_topup_claim(uuid, text, uuid, bigint, timestamptz),
// aws_wallet_topup_finish(uuid, text, text, text) and aws_wallet_topup_open_pulls(uuid[]) (checksops only); and SQL 197's
// aws_auto_payouts_claim(timestamptz, integer, uuid[]) replaced in place (same signature, result, attributes and grant)
// so that a check whose early pull has not landed waits. Predecessors SQL 97, SQL 106 and SQL 197; supersedes SQL 197
// and SQL 196 (release-sql-specs.mjs). Staging apply authorized (wave 91) from staging read-live run 50132009682: SQL
// 197's claim in place, everything else of SQL 199 absent, equal to the derived pre-state (ops/production-sql-199-apply.md).
export const AUTHORIZED_SQL199_WALLET_TOPUP = Object.freeze({
  key: 'sql199',
  filename: 'aws/workflows/sql/199_wallet_topup.sql',
  migration_id: '199_wallet_topup',
  // The commit that last authored the file bytes.
  commit: 'c5068a1d0d8b0c3761a62f0c258dc5a41586cad9',
  source_sha256: 'b0f3e1a90e98df3d67ef12e2031d22e00a470435929a0766b109563fba224a37',
  authorization: 'Owner approved 2026-12-17: staging apply (wave 91) from staging read-live run 50132009682',
  execute: true,
  // Staging read-live run 50132009682 (main 45c99315, executor deploy run 50130933876 after inspect run 50130056442):
  // already_applied false, precondition_failures [], prerequisites_missing [], predecessors { sql97: true, sql106: true,
  // sql197: true }, successors_applied []. Equal to the derived pre-state (SQL 197's aws_auto_payouts_claim in place,
  // the two tables, two policies and four new functions absent).
  expected_live_definition_sha256: '0b2d6b74cce0c400f7c361aa8b0496ce8d5c0839c242618b3f65bae6f3e45094',
  // Code-derived: releaseIntendedHash('sql199', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '79cbcb01f1d4d0e16ec3eaec49eaafb9bd6a5c4b76b481876aa43bc4ac3471c3',
  // Code-derived: releaseSupersededIntendedHash(<key>, its bytes, 'sql199', these bytes): SQL 197's and SQL 196's
  // intended states with aws_auto_payouts_claim as these bytes render it; re-derived by the tests. After SQL 199, SQL
  // 197 and SQL 196 each count as applied only when every other object of their own still matches.
  superseded_intended_sha256: Object.freeze({
    sql197: 'cea704dcdb0721b02ccfacae30e96df573786e8ce19f00f3aa4f3d1bb9ba57bd',
    sql196: '96ea5a60e0bf73aba5f717db5cf979a75a638fcefce8b581157f15c7cf938928',
  }),
  // The four functions the file creates and the one it replaces.
  function_identities: Object.freeze([
    'public.aws_set_wallet_topup(uuid, text, boolean, uuid)',
    'public.aws_wallet_topup_claim(uuid, text, uuid, bigint, timestamp with time zone)',
    'public.aws_wallet_topup_finish(uuid, text, text, text)',
    'public.aws_wallet_topup_open_pulls(uuid[])',
    'public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])',
  ]),
});

// Procore project links staging pin: SQL 200 (owner 2026-12-17: ChecksOps "inside Procore", "side panel next to
// projects", a Procore project matches "a job/claim", "yes start the database PR"). One new table,
// procore_project_links (which ChecksOps claim or cash job a Procore project goes with; RLS on, one SELECT policy, SELECT
// only for checksops and authenticated), and two new functions, aws_procore_project_link_set(uuid, bigint, bigint, uuid,
// uuid, uuid) and aws_procore_project_link_clear(uuid, bigint, bigint, uuid) (checksops only; the caller is the member
// and can write the tenant). No predecessor; supersedes nothing (release-sql-specs.mjs). Staging apply authorized
// (wave 92) from staging read-live run 50170581991: everything of SQL 200 absent, equal to the derived pre-state
// (ops/production-sql-200-apply.md).
export const AUTHORIZED_SQL200_PROCORE_PROJECT_LINKS = Object.freeze({
  key: 'sql200',
  filename: 'aws/workflows/sql/200_procore_project_links.sql',
  migration_id: '200_procore_project_links',
  // The commit that last authored the file bytes.
  commit: '5a9be1373b4b140ec8b7c76a3678018ee06e068f',
  source_sha256: 'aeeff444447fc282322be95093cdb76a66713ed22f273b2eac40ef991cfd8f19',
  authorization: 'Owner approved 2026-12-17: staging apply (wave 92) from staging read-live run 50170581991',
  execute: true,
  // Staging read-live run 50170581991 (main 4600d82f, executor deploy run 50169799650 after inspect run 50168702706):
  // already_applied false, precondition_failures [], prerequisites_missing [], predecessors {}, successors_applied [].
  // Equal to the derived pre-state (the table, its policy and both functions absent).
  expected_live_definition_sha256: '59c91b7a7e29a350f62064fc3269ae7fab23f69248bedb88fe1488ec50a9fea7',
  // Code-derived: releaseIntendedHash('sql200', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '8b13d4e43ed8ec0b180cfbc0e9d01daa2ea68416db86fe3c30760eb926b4b857',
  // The two functions the file creates.
  function_identities: Object.freeze([
    'public.aws_procore_project_link_set(uuid, bigint, bigint, uuid, uuid, uuid)',
    'public.aws_procore_project_link_clear(uuid, bigint, bigint, uuid)',
  ]),
});

// Check Alt error attempt staging pin: SQL 201 (owner 2026-12-18: "I spoke with Chec Alt and they advise that the
// account wasn't registered and asked that we re-register it and try the deposit again", then "I re-registered it,
// start SQL 201"). One new owner-only SECURITY DEFINER function, aws_checkalt_reset_error_attempt, which the file calls
// once for the minute 2026-12-18 14:25 UTC to put the one deposit attempt Check Alt answered not-ok (status error,
// failure_class provider_error) back to queued. No predecessor (release-sql-specs.mjs); staging must hold no such
// attempt in the window (checkalt_error_attempt_in_window), production exactly one. Staging apply authorized (wave 93)
// from staging read-live run 50361807566: the function absent, no error attempt in the window, equal to the derived
// pre-state (ops/production-sql-201-apply.md).
export const AUTHORIZED_SQL201_CHECKALT_RESET_ERROR_ATTEMPT = Object.freeze({
  key: 'sql201',
  filename: 'aws/workflows/sql/201_checkalt_reset_error_attempt.sql',
  migration_id: '201_checkalt_reset_error_attempt',
  // The commit that last authored the file bytes.
  commit: 'bea02400d40c638c9920e952a4785cae98de5a77',
  source_sha256: '9cdeb2069d11443a406b43bffa349e1fff414234310f6fb2970ea66fb5aa48a1',
  authorization: 'Owner approved 2026-12-18: staging apply (wave 93) from staging read-live run 50361807566',
  execute: true,
  // Staging read-live run 50361807566 (main 6be82dfd, executor deploy run 50360911034 after inspect run 50359894910):
  // already_applied false, precondition_failures [], prerequisites_missing [], predecessors {},
  // checkalt_error_attempts_in_window 0. Equal to the derived pre-state (the function absent).
  expected_live_definition_sha256: '4ca28f9f7efb87a8f501907fa3dee9f58a07446efd25b745e0ef79fbd0b1018f',
  // Code-derived: releaseIntendedHash('sql201', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '3cab858b27c5098d3990cde3799062819acada543d16427f027cc59059ef3aa9',
  // The file creates and sets the ACL of this function.
  function_identities: Object.freeze([
    'public.aws_checkalt_reset_error_attempt(timestamp with time zone, timestamp with time zone)',
  ]),
});

// ClaimTitan connections staging pin: SQL 202 (owner 2026-12-18/19: "Can we start looking at claim titan integration
// and ChecksOps with what we have", the design docs/CLAIMTITAN_INTEGRATION_DESIGN.md, "Start the migration PR", and
// "Yes if that makes the most sense" to keeping the ClaimTitan token in AWS Secrets Manager like Procore's). Two new
// tables, claimtitan_connections and claimtitan_claim_links (RLS on, one tenant SELECT policy each, SELECT for checksops
// and authenticated, no token column), and five checksops-only SECURITY DEFINER functions. No predecessor
// (release-sql-specs.mjs). Staging apply authorized (wave 94) from staging read-live run 50429472575: the tables and
// functions absent, claims_claim_number_unique 1, equal to the derived pre-state (ops/production-sql-202-apply.md).
export const AUTHORIZED_SQL202_CLAIMTITAN_CONNECTIONS = Object.freeze({
  key: 'sql202',
  filename: 'aws/workflows/sql/202_claimtitan_connections.sql',
  migration_id: '202_claimtitan_connections',
  // The commit that last authored the file bytes.
  commit: 'e0d515ca7e6f6f26b9dff196fbb80b7c0fc8adfe',
  source_sha256: 'b0e363325e51c05bcc498a07a3e91478527b66dd885aa77920830fa4a71e6e0a',
  authorization: 'Owner approved 2026-12-19: staging apply (wave 94) from staging read-live run 50429472575',
  execute: true,
  // Staging read-live run 50429472575 (main 198ab1d1, executor deploy run 50428962729 after inspect run 50428520464):
  // already_applied false, precondition_failures [], claims_claim_number_unique 1. Equal to the derived pre-state (the
  // tables and functions absent).
  expected_live_definition_sha256: '79bf0dd13ff307cd724cfb7addae348901d0ad9517fb5cbcc4ab17d82d548a7e',
  // Code-derived: releaseIntendedHash('sql202', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'ddcd9d598594e8525329f8bdecbc6fd21649b8dcc5b7f1144e9c4a281683bed5',
  // The file creates and sets the ACL of these functions.
  function_identities: Object.freeze([
    'public.aws_claimtitan_connection_save(uuid, bigint, text, bigint, text, uuid)',
    'public.aws_claimtitan_connection_disconnect(uuid, uuid, uuid)',
    'public.aws_claimtitan_connection_refresh_result(uuid, text, timestamp with time zone, text)',
    'public.aws_claimtitan_claim_link_record(uuid, bigint, uuid, text, timestamp with time zone, uuid)',
    'public.aws_claimtitan_claim_link_mark_stale(uuid, bigint)',
  ]),
});

// Partner payment account staging pin: SQL 203 (owner report 2026-12-19: Condition One could not pay its partner
// Freedom Adjustment LLC, "This partner hasn't finished payment setup"; the partner's Moov account was connected outside
// ChecksOps and carries no foreignID or checksops_tenant_id metadata). One new read-only checksops-only SECURITY DEFINER
// function: a member of the paying organization reads only the Moov account id the partner saved, while moov-send.mjs's
// partner rule holds. No predecessor (release-sql-specs.mjs). Staging apply authorized (wave 95) from staging read-live
// run 50485937945: the function absent, already_applied false, precondition_failures [], the derived absent pre-state
// (ops/production-sql-203-apply.md).
export const AUTHORIZED_SQL203_PARTNER_PAYMENT_ACCOUNT = Object.freeze({
  key: 'sql203',
  filename: 'aws/workflows/sql/203_partner_payment_account.sql',
  migration_id: '203_partner_payment_account',
  // The commit that last authored the file bytes.
  commit: '6af4848cc2c4c6bfad701c6d5fa78de49b08146d',
  source_sha256: 'a63985f7608555600022c41906cb5d93e434e43ab408da19abaf63562d098c1f',
  authorization: 'Owner approved 2026-12-19: staging apply (wave 95) from staging read-live run 50485937945',
  execute: true,
  expected_live_definition_sha256: 'ba4e559195883592a54acc21354fc1c36bc94a8d1fc38d752b5f96ebc25a093b',
  // Code-derived: releaseIntendedHash('sql203', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '19edc1ddfad4ae4157e06c0f797387bd025933b6dc7bc02059e817843d089d10',
  // The file creates and sets the ACL of this function.
  function_identities: Object.freeze([
    'public.aws_partner_payment_account(uuid, uuid, uuid, text)',
  ]),
});

// ClaimTitan note outbox staging pin: SQL 204 (owner 2026-12-20: "Start phase B", the design
// docs/CLAIMTITAN_PHASE_B_NOTES_DESIGN.md with B1-B6 accepted, then "Start the migration PR"). One new table
// claimtitan_note_outbox, one trigger on check_intake_items that queues a note when a check on a linked claim reaches a
// milestone (never failing the change), and three checksops-only SECURITY DEFINER functions (the member switch, the
// sender's claim and finish). No predecessor (release-sql-specs.mjs). Staging apply authorized (wave 96) from staging
// read-live run 50624404474: the table, trigger and functions absent, equal to the derived pre-state
// (ops/production-sql-204-apply.md).
export const AUTHORIZED_SQL204_CLAIMTITAN_NOTE_OUTBOX = Object.freeze({
  key: 'sql204',
  filename: 'aws/workflows/sql/204_claimtitan_note_outbox.sql',
  migration_id: '204_claimtitan_note_outbox',
  // The commit that last authored the file bytes.
  commit: '37919ca5d98acc0b2f6d35b935b6570090326e74',
  source_sha256: '54c8a0eb1002af29d85396f8cf3542a7425af5bcc4f6b4f1389c64588f5cbada',
  authorization: 'Owner approved 2026-12-20: staging apply (wave 96) from staging read-live run 50624404474',
  execute: true,
  // Staging read-live run 50624404474 (main eac6aff5, executor deploy run 50598746135 after inspect run 50597947202):
  // already_applied false, precondition_failures []. Equal to the derived pre-state (the table, trigger and functions
  // absent).
  expected_live_definition_sha256: '7e9937bd39570660f83d8d3178256f9a3f0f88e861d13188c417197baecb4cba',
  // Code-derived: releaseIntendedHash('sql204', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '18eeae91127e0d568a8ccf4c010e92eede3c80f3a5b2da59db8b707dbbc66e71',
  // The file creates and sets the ACL of these functions.
  function_identities: Object.freeze([
    'public.aws_claimtitan_connection_set_notes(uuid, uuid, boolean, uuid)',
    'public.aws_claimtitan_on_check_change()',
    'public.aws_claimtitan_notes_claim(integer)',
    'public.aws_claimtitan_note_finish(uuid, boolean, integer, text, bigint, integer)',
  ]),
});

// ClaimTitan claim refresh staging pin: SQL 205 (owner 2026-12-21: "Start claim refresh", the design
// docs/CLAIMTITAN_CLAIM_REFRESH_DESIGN.md with R1-R6 accepted ("Accept R1-R6 and merge"), then "Add SQL 205 first"). Two
// read-only checksops-only SECURITY DEFINER functions the scheduled claimtitan-sync job calls, since RLS hides claims and
// SQL 202's tables from it: the connections due for refresh, and one connection's links and candidate claims by claim
// number. No predecessor (release-sql-specs.mjs). Staging apply authorized (wave 97) from staging read-live run
// 50877575769: the two functions absent, equal to the derived pre-state (ops/production-sql-205-apply.md).
export const AUTHORIZED_SQL205_CLAIMTITAN_REFRESH_READS = Object.freeze({
  key: 'sql205',
  filename: 'aws/workflows/sql/205_claimtitan_refresh_reads.sql',
  migration_id: '205_claimtitan_refresh_reads',
  // The commit that last authored the file bytes.
  commit: 'db1ab058c5a82f64225b5c94f3317f2dddba4327',
  source_sha256: '6ba018edecbe0779141ad3bae945e24788c5c07783ed80295a1f6e27024d99b9',
  authorization: 'Owner approved 2026-12-21: staging apply (wave 97) from staging read-live run 50877575769',
  execute: true,
  // Staging read-live run 50877575769 (main fb7b336f, executor deploy run 50876686573 after inspect run 50874023808):
  // already_applied false, precondition_failures []. Equal to the derived pre-state (the two functions absent).
  expected_live_definition_sha256: '3580d0c47ae9a21f68ff655791d166968c93538dda08a17bf32159bb86eb470f',
  // Code-derived: releaseIntendedHash('sql205', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'a2a394d06012a265db9d86cea078eebd03662c3ad32b9e3c7e217e4b1642a6d5',
  // The file creates and sets the ACL of these functions.
  function_identities: Object.freeze([
    'public.aws_claimtitan_refresh_connections(integer)',
    'public.aws_claimtitan_refresh_candidates(uuid, text[])',
  ]),
});

// Fewer endorsement reminders staging pin: SQL 206 (owner 2026-12-21: "send fewer reminders", to an offer of days 1, 3, 7
// and 14). SQL 194's aws_endorsement_reminders_claim(timestamptz, integer) and SQL 193's
// aws_endorsement_reminder_finish(uuid, boolean, text) replaced in place (same signature, result, attributes and grant):
// waits of 1, 2, 4 and 7 days between emails, no automatic reminder after 5 emails, escalation_needed after the 5th.
// Predecessors and supersedes SQL 194 and SQL 193 (release-sql-specs.mjs). Pending until a reviewed pin change records a
// staging read-live (ops/production-sql-206-apply.md).
export const AUTHORIZED_SQL206_ENDORSEMENT_FEWER_REMINDERS = Object.freeze({
  key: 'sql206',
  filename: 'aws/workflows/sql/206_endorsement_fewer_reminders.sql',
  migration_id: '206_endorsement_fewer_reminders',
  // The commit that last authored the file bytes.
  commit: '3ea8dc8035042db6325bf7afe53ba9e79350cca3',
  source_sha256: '962e2c66b829d6da2a1dec965216548782d525fab981526c96681d4fdd030892',
  authorization: 'pending',
  execute: false,
  expected_live_definition_sha256: null,
  // Code-derived: releaseIntendedHash('sql206', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: 'c51739581e5b5af804adda1a94b6fedaca626257bc0d67499457cfc5d32271b4',
  // Code-derived: releaseSupersededIntendedHash(<key>, its bytes, 'sql206', these bytes): SQL 194's and SQL 193's intended
  // states with the functions these bytes replace as these bytes render them; re-derived by the tests.
  superseded_intended_sha256: Object.freeze({
    sql194: 'a374a519935283b91548854c054806caeeefcf06436ac495803eaa60b51d4e96',
    sql193: '31036854e4346998fcf5f90ca574b77232a0ef7977adb4a882728755660d8924',
  }),
  // The two functions the file replaces.
  function_identities: Object.freeze([
    'public.aws_endorsement_reminders_claim(timestamp with time zone, integer)',
    'public.aws_endorsement_reminder_finish(uuid, boolean, text)',
  ]),
});

// ClaimTitan claim refresh field updates staging pin: SQL 207 (owner 2026-12-22: "Start SQL 206 PR"; 206 was taken on
// main, so this is the next free number; docs/CLAIMTITAN_CLAIM_REFRESH_DESIGN.md §5, R4 and R5). One new audit table
// claimtitan_claim_field_changes and one checksops-only SECURITY DEFINER function that sets the listed claims fields of a
// linked claim from ClaimTitan's newer values, never clearing one and never touching status. No predecessor
// (release-sql-specs.mjs). Staging apply authorized (wave 98) from staging read-live run 51053452986: the table, policy
// and function absent, equal to the derived pre-state (ops/production-sql-207-apply.md).
export const AUTHORIZED_SQL207_CLAIMTITAN_REFRESH_FIELDS = Object.freeze({
  key: 'sql207',
  filename: 'aws/workflows/sql/207_claimtitan_claim_refresh_fields.sql',
  migration_id: '207_claimtitan_claim_refresh_fields',
  // The commit that last authored the file bytes.
  commit: 'e1fb50f8555eeb9b52b63396cdac870ed5ae8a26',
  source_sha256: '08c0b4f77a41a248179ea601361aaf4dee2390fed6f49e4a891f9b7be5a0a3e3',
  authorization: 'Owner approved 2026-12-22: staging apply (wave 98) from staging read-live run 51053452986',
  execute: true,
  // Staging read-live run 51053452986 (main 2069f6ff, executor deploy run 51023200981 at main 2965fc8c after inspect run
  // 51018991426): already_applied false, precondition_failures []. Equal to the derived pre-state (table, policy, function absent).
  expected_live_definition_sha256: 'e64f69a68c79871479e8c98798ed7950be6758a00a3eae951bfcfa8ee1a98c59',
  // Code-derived: releaseIntendedHash('sql207', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '59fdb29379b84acbc0536e781edf8c89c3ebb78cd602543e9aff5b75dbd7d7c2',
  // The file creates and sets the ACL of this function.
  function_identities: Object.freeze([
    'public.aws_claimtitan_claim_refresh_apply(uuid, bigint, timestamp with time zone, jsonb)',
  ]),
});

// Partner company keys and alert addresses staging pin: SQL 209 (the database side of the Zapier connection; owner
// 2026-12-22: "The company should always see everything"). Three new tables, twelve functions and three triggers beside
// SQL 187's partner API; nothing of SQL 187 is replaced. No predecessor (release-sql-specs.mjs). Staging apply
// authorized (wave 99) from staging read-live run 51220428220: everything SQL 209 creates absent, equal to the derived
// pre-state (ops/production-sql-209-apply.md).
export const AUTHORIZED_SQL209_PARTNER_COMPANY_HOOKS = Object.freeze({
  key: 'sql209',
  filename: 'aws/workflows/sql/209_partner_company_hooks.sql',
  migration_id: '209_partner_company_hooks',
  // The commit that last authored the file bytes.
  commit: '59901bf7cce0aac976b9fe1e728edc10680ef70e',
  source_sha256: '6e695182bb597dc001b8514f230e13213d6539a731d1ad0b1318339e5d2296cc',
  authorization: 'Owner approved 2026-12-22: staging apply (wave 99) from staging read-live run 51220428220',
  execute: true,
  // Staging read-live run 51220428220 (main e54d56b3, executor deploy run 51219778426 after inspect run 51219106828, both at
  // the same main): already_applied false, precondition_failures []. Equal to the derived pre-state (all absent).
  expected_live_definition_sha256: '52d5e0a188230fb22ae10d64ea9ef9910054df87601193723fbd5be6d6e77a0d',
  // Code-derived: releaseIntendedHash('sql209', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '26286cbac689c888cc2a3c9cd93fde29be36c2a076f196389ab29bb8af76e442',
  // The functions the file creates and sets the ACL of.
  function_identities: Object.freeze([
    'public.aws_partner_api_company_snapshot(uuid, uuid)',
    'public.aws_partner_api_company_enqueue(uuid, uuid, text, text, jsonb)',
    'public.aws_partner_api_enable_company_scope(uuid)',
    'public.aws_partner_api_has_company_scope(uuid)',
    'public.aws_partner_api_company_get_check(uuid, uuid)',
    'public.aws_partner_api_company_list_checks(uuid, text, integer)',
    'public.aws_partner_api_add_hook(uuid, text, text)',
    'public.aws_partner_api_remove_hook(uuid, uuid)',
    'public.aws_partner_api_on_company_check()',
    'public.aws_partner_api_on_event()',
    'public.aws_partner_api_hook_deliveries_claim(integer)',
    'public.aws_partner_api_hook_delivery_finish(uuid, boolean, integer, text)',
  ]),
});

// Check Alt refused attempt staging pin: SQL 211 (owner 2026-12-29: "The deposit still didn't go through", "There is
// nothing in check alt portal", then "yes, write the unlock and open it for review"). One new owner-only SECURITY DEFINER
// function, aws_checkalt_reset_refused_attempt, which the file calls once for the minute 2026-12-29 19:53 UTC to put the
// one deposit attempt Check Alt answered not-ok (status error, failure_class provider_error) back to queued. No
// predecessor (release-sql-specs.mjs); staging must hold no such attempt in the window
// (checkalt_refused_attempt_in_window), production exactly one. Staging apply authorized (wave 100) from staging
// read-live run 52626573491: the function absent, equal to the derived pre-state (ops/production-sql-211-apply.md).
export const AUTHORIZED_SQL211_CHECKALT_RESET_REFUSED_ATTEMPT = Object.freeze({
  key: 'sql211',
  filename: 'aws/workflows/sql/211_checkalt_reset_refused_attempt.sql',
  migration_id: '211_checkalt_reset_refused_attempt',
  // The commit that last authored the file bytes.
  commit: '646e65ada3d49d654f6dc50994d10b1aca6f848d',
  source_sha256: 'ca6f6ca3d0e468c50055f8ad4815cebdcc96a4d17d8a76cdd1df84bb9c060b97',
  authorization: 'Owner approved 2026-12-29: staging apply (wave 100) from staging read-live run 52626573491',
  execute: true,
  // Staging read-live run 52626573491 (main 97de947f, after executor inspect run 52624987534 and deploy run 52625808129 at the
  // same main): already_applied false, precondition_failures []. Equal to the derived pre-state (the function absent).
  expected_live_definition_sha256: '2fca4730055b2bbc58e89fa072018ef43736e72c50eb7516dc2acabe07848c7b',
  // Code-derived: releaseIntendedHash('sql211', file bytes) (release-sql-state.mjs); re-derived by the tests.
  intended_replacement_sha256: '3191cd90c0b47207676666194d70068603477c9fa6ee9e2d44018633304bf035',
  // The file creates and sets the ACL of this function.
  function_identities: Object.freeze([
    'public.aws_checkalt_reset_refused_attempt(timestamp with time zone, timestamp with time zone)',
  ]),
});

export const RELEASE_2026_10_17_PENDING_SQL_PINS = Object.freeze({
  sql90: AUTHORIZED_SQL90_USERS_ONLY_TENANT_ROLES,
  sql91: AUTHORIZED_SQL91_MOOV_ONBOARDING,
  sql92: AUTHORIZED_SQL92_SIGNATURE_REQUEST_CHECK_FILES_LINK_GRANT,
  sql93: AUTHORIZED_SQL93_TENANT_COMPANY_INFO,
  sql94: AUTHORIZED_SQL94_DOCUMENT_LIBRARY_RESTORE,
  sql95: AUTHORIZED_SQL95_REMOVE_FREEDOM_CLAIMS_BRIDGE,
  sql96: AUTHORIZED_SQL96_PLATFORM_OWNER_TENANT_PRICING,
  sql97: AUTHORIZED_SQL97_FINANCIAL_STEPUP_LOG_SERVER_WRITER,
  sql98: AUTHORIZED_SQL98_TENANT_FEE_COLLECTION,
  sql99: AUTHORIZED_SQL99_MORTGAGE_DESK_COMPLETION_MESSAGES,
  sql100: AUTHORIZED_SQL100_MORTGAGE_DESK_LIVE_ACCESS,
  sql101: AUTHORIZED_SQL101_INVITE_IDENTITY_INSERT_ORDER,
  sql102: AUTHORIZED_SQL102_PLATFORM_OWNER_TENANT_PROFILE,
  sql103: AUTHORIZED_SQL103_SHARE_LIBRARY_TRIGGER_ACL,
  sql104: AUTHORIZED_SQL104_PAYMENT_IDEMPOTENCY_KEYS_GRANT,
  sql105: AUTHORIZED_SQL105_ONBOARDING_PAYMENT_TABLE_GRANTS,
  sql106: AUTHORIZED_SQL106_FINANCIAL_STEPUP_LOG_APPEND_ONLY,
  sql108: AUTHORIZED_SQL108_CHECK_INTAKE_ITEMS_FUNDS_TYPE_VALUES,
  sql109: AUTHORIZED_SQL109_MOOV_TRANSFER_WEBHOOK_STATUS,
  sql110: AUTHORIZED_SQL110_HOMEOWNER_PRECLAIM_LINKS,
  sql111: AUTHORIZED_SQL111_TENANT_REFERRAL_CODES,
  sql112: AUTHORIZED_SQL112_MOOV_INVOICE_TABLE_GRANTS,
  sql113: AUTHORIZED_SQL113_PAYEE_SETUP,
  sql114: AUTHORIZED_SQL114_STAKEHOLDER_SETTINGS_UPDATE_GRANT,
  sql115: AUTHORIZED_SQL115_PROVIDER_STAKEHOLDER_ONE_PARTNER_PAYOUT,
  sql116: AUTHORIZED_SQL116_MOOV_ONBOARDING_PROFILE_INDUSTRY,
  sql117: AUTHORIZED_SQL117_PLATFORM_OWNER_TENANT_LIFECYCLE,
  sql118: AUTHORIZED_SQL118_PLATFORM_OWNER_TENANT_LIFECYCLE,
  sql119: AUTHORIZED_SQL119_PROVIDER_STAKEHOLDER_SYNC_ACL,
  sql120: AUTHORIZED_SQL120_USAGE_EVENTS_AT_APPROVAL_AND_SEND,
  sql121: AUTHORIZED_SQL121_CASH_JOBS_PRODUCTION_GRANTS,
  sql122: AUTHORIZED_SQL122_MORTGAGE_DESK_RETURN_TO_TENANT,
  sql123: AUTHORIZED_SQL123_CHECKALT_DEPOSIT_CHECK_STATUS,
  sql124: AUTHORIZED_SQL124_MORTGAGE_DESK_SIGNATURE_AND_READS,
  sql125: AUTHORIZED_SQL125_DEPOSIT_VIEWS_SECURITY_INVOKER,
  sql126: AUTHORIZED_SQL126_DEFINER_READS_CALLER_GATES,
  sql127: AUTHORIZED_SQL127_HOMEOWNER_PORTAL_SIGNING,
  sql128: AUTHORIZED_SQL128_CONTRACTOR_VERIFICATION_FROM_COMPLIANCE,
  sql129: AUTHORIZED_SQL129_FINANCIAL_TOTP_RATE_LIMIT_CODE_CHECK,
  sql130: AUTHORIZED_SQL130_FINANCIAL_TOTP_RATE_LIMIT_CODE_CHECK_NO_PUBLIC,
  sql131: AUTHORIZED_SQL131_FINANCIAL_TOTP_FUNCTIONS_NO_PUBLIC,
  sql132: AUTHORIZED_SQL132_FINANCIAL_TOTP_CODE_CHECK_LOCKOUT,
  sql133: AUTHORIZED_SQL133_FINANCIAL_TOTP_ADMIN_RESET_ENROLLMENT,
  sql134: AUTHORIZED_SQL134_LOSS_DRAFT_ESCROW_WRITE_GRANTS,
  sql135: AUTHORIZED_SQL135_CHECK_CREATE_INSERT_GRANT,
  sql136: AUTHORIZED_SQL136_MONEY_WRITE_RESTRICTIVE_POLICIES,
  sql137: AUTHORIZED_SQL137_PLATFORM_OWNER_IDENTITY,
  sql138: AUTHORIZED_SQL138_PAYEE_SETUP_LINK_CLOSED_AFTER_VERIFICATION,
  sql139: AUTHORIZED_SQL139_TENANT_BILLING_ACCOUNTS_WRITE_POLICY_RECONCILE,
  sql140: AUTHORIZED_SQL140_WALLET_FUNDING_SETTINGS_WRITE_GRANTS,
  sql141: AUTHORIZED_SQL141_PERMANENT_VENDOR_PAYEES,
  sql142: AUTHORIZED_SQL142_MORTGAGE_COMPANIES_TENANT_ADMIN_WRITE,
  sql143: AUTHORIZED_SQL143_MORTGAGE_COMPANIES_MEMBER_DELETE_UNUSED,
  sql144: AUTHORIZED_SQL144_TENANT_INCOMING_TRANSFERS,
  sql145: AUTHORIZED_SQL145_PLATFORM_OWNER_BILLING_COLLECTION_LEG,
  sql146: AUTHORIZED_SQL146_MOOV_STATUS_CATCH_UP_WRITES,
  sql147: AUTHORIZED_SQL147_EXTERNAL_DISBURSEMENT_RECORD,
  sql148: AUTHORIZED_SQL148_SECOND_MORTGAGEE_LINK,
  sql150: AUTHORIZED_SQL150_EXTERNAL_DISBURSEMENT_UP_TO_CHECK_AMOUNT,
  sql152: AUTHORIZED_SQL152_INVOICE_AND_FAILED_DEPOSIT_FEES,
  sql153: AUTHORIZED_SQL153_SECOND_MORTGAGEE_FEE,
  sql154: AUTHORIZED_SQL154_TENANT_STARTER_PACKAGE,
  sql155: AUTHORIZED_SQL155_CLAIM_OWNER_ORG_STAMP,
  sql156: AUTHORIZED_SQL156_MORTGAGE_DESK_SHARED_CHECK_LIBRARY,
  sql158: AUTHORIZED_SQL158_MORTGAGE_DESK_OVERSIGHT_AND_AGENT_NOTES,
  sql159: AUTHORIZED_SQL159_HOMEOWNER_INTRO_REQUESTS_SELECT_GRANT,
  sql160: AUTHORIZED_SQL160_NO_ADDITIONAL_CHECK_OR_MANUAL_DEPOSIT_FEE,
  sql161: AUTHORIZED_SQL161_TG_MORTGAGE_HANDLING_BILLING_CHECKSOPS_EXECUTE,
  sql162: AUTHORIZED_SQL162_SHARED_CHECK_SOURCE_SENDS,
  sql163: AUTHORIZED_SQL163_MORTGAGE_DESK_CHECK_TIMELINE_HOMEOWNER_LINK,
  sql164: AUTHORIZED_SQL164_WALLET_WITHDRAWAL_LEG_AND_LIMITS,
  sql165: AUTHORIZED_SQL165_VENDOR_PAYEE_LOOKUP_AND_PAYROLL_VENDOR,
  sql166: AUTHORIZED_SQL166_MORTGAGE_DESK_SET_MONITORING,
  sql167: AUTHORIZED_SQL167_CLAIM_LEDGER_RELINK_CHECK,
  sql168: AUTHORIZED_SQL168_MORTGAGE_DESK_SAME_AGENT_NEW_CHECK,
  sql169: AUTHORIZED_SQL169_CHECK_BILLING_EVENTS_KEEP_CHARGE_ON_CHECK_DELETE,
  sql170: AUTHORIZED_SQL170_CHECK_ENDORSEMENT_EMAIL_STATUS,
  sql171: AUTHORIZED_SQL171_DEVICE_PUSH_TOKENS,
  sql172: AUTHORIZED_SQL172_CHECK_ENDORSEMENT_EMAIL_ENGAGEMENT,
  sql173: AUTHORIZED_SQL173_JOB_EXPENSES,
  sql174: AUTHORIZED_SQL174_CHECKALT_RESET_STRANDED_ATTEMPT,
  sql175: AUTHORIZED_SQL175_TENANT_COMPANY_TYPE,
  sql176: AUTHORIZED_SQL176_PUSH_NOTIFICATION_OUTBOX,
  sql177: AUTHORIZED_SQL177_BANK_ACCOUNT_NUMBER_CIPHERTEXT,
  sql178: AUTHORIZED_SQL178_PARTNER_SHARED_CHECK_MESSAGES,
  sql179: AUTHORIZED_SQL179_CHECKALT_TENANT_BUSINESS_UNIT,
  sql180: AUTHORIZED_SQL180_PUSH_NOTIFICATION_NAMES,
  sql181: AUTHORIZED_SQL181_PUSH_OUTSTANDING_REMINDERS,
  sql182: AUTHORIZED_SQL182_CLAIM_SETTLEMENTS_SUPPLEMENT_EXPECTED,
  sql183: AUTHORIZED_SQL183_LOSS_DRAFT_INSPECTION_PROGRESS,
  sql184: AUTHORIZED_SQL184_CASH_JOB_DELETE,
  sql185: AUTHORIZED_SQL185_LOSS_DRAFT_INSPECTION_PROGRESS_GRANTS,
  sql186: AUTHORIZED_SQL186_SECOND_LOSS_DRAFT,
  sql187: AUTHORIZED_SQL187_PARTNER_API_CONNECTIONS,
  sql188: AUTHORIZED_SQL188_LOSS_DRAFT_ADD_DOCUMENT,
  sql189: AUTHORIZED_SQL189_INTERNAL_CHECK_MESSAGES_OWNER_ONLY,
  sql190: AUTHORIZED_SQL190_CHECK_ACCESS_NON_PARTNER,
  sql191: AUTHORIZED_SQL191_PUSH_OUTSTANDING_FROM_DEPOSIT,
  sql192: AUTHORIZED_SQL192_EXTERNAL_DISBURSEMENT_PAST_CHECK_AMOUNT,
  sql193: AUTHORIZED_SQL193_ENDORSEMENT_DAILY_REMINDERS,
  sql194: AUTHORIZED_SQL194_REVIEW_FEES_LINK_DAYS_EMAIL_MESSAGE,
  sql195: AUTHORIZED_SQL195_TENANT_AUTO_DEPOSIT_OPTIN,
  sql196: AUTHORIZED_SQL196_CHECK_AUTO_PAYOUTS,
  sql197: AUTHORIZED_SQL197_AUTO_PAYOUT_DEPOSIT_AGE_FALLBACK,
  sql198: AUTHORIZED_SQL198_STANDARD_SEND_FEE,
  sql199: AUTHORIZED_SQL199_WALLET_TOPUP,
  sql200: AUTHORIZED_SQL200_PROCORE_PROJECT_LINKS,
  sql201: AUTHORIZED_SQL201_CHECKALT_RESET_ERROR_ATTEMPT,
  sql202: AUTHORIZED_SQL202_CLAIMTITAN_CONNECTIONS,
  sql203: AUTHORIZED_SQL203_PARTNER_PAYMENT_ACCOUNT,
  sql204: AUTHORIZED_SQL204_CLAIMTITAN_NOTE_OUTBOX,
  sql205: AUTHORIZED_SQL205_CLAIMTITAN_REFRESH_READS,
  sql206: AUTHORIZED_SQL206_ENDORSEMENT_FEWER_REMINDERS,
  sql207: AUTHORIZED_SQL207_CLAIMTITAN_REFRESH_FIELDS,
  sql209: AUTHORIZED_SQL209_PARTNER_COMPANY_HOOKS,
  sql211: AUTHORIZED_SQL211_CHECKALT_RESET_REFUSED_ATTEMPT,
  sql76: AUTHORIZED_SQL76_RELEASE_TENANT_PARTNERSHIP_CONSENT,
});

// The fee collection pin under its earlier map name (the same object as the release map's sql98).
export const FEE_COLLECTION_PENDING_SQL_PINS = Object.freeze({
  sql98: AUTHORIZED_SQL98_TENANT_FEE_COLLECTION,
});

export function isSql29MortgageOpsLibraryParity(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_SQL29_MORTGAGE_OPS_LIBRARY_PARITY);
}

export function isSql30TenantDocumentsDocType(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_SQL30_TENANT_DOCUMENTS_DOC_TYPE);
}

/** The release 2026-10-17 migration key (sql90 ... sql106, sql108 ... sql148, sql150, sql152 ... sql156, sql158, sql159, sql160, sql161, sql162, sql163, sql164, sql165, sql166, sql167, sql168, sql169, sql170, sql171, sql172, sql173, sql174, sql175, sql176, sql177, sql178, sql179, sql180, sql181, sql182, sql183, sql184, sql185, sql186, sql187, sql188, sql189, sql190, sql191, sql192, sql193, sql194, sql195, sql196, sql197, sql198, sql199, sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211; sql76 for production) an input names, or null. */
export function releaseSqlMigrationKey(input = {}) {
  return Object.keys(RELEASE_2026_10_17_PENDING_SQL_PINS)
    .find((key) => pinIdentifiersMatch(input, RELEASE_2026_10_17_PENDING_SQL_PINS[key])) || null;
}

/** The reviewed bytes as the guarded tools execute them, or null. */
export function librarySqlExecutableText(key, text) {
  if (key === 'sql29') {
    // No transaction control of its own; every function body is present.
    const flat = libStatementText(text);
    if (/\b(BEGIN|COMMIT|ROLLBACK)\s*;/i.test(flat.replace(/\$\$[\s\S]*?\$\$/g, ''))) return null;
    const bodies = sql29FunctionBodies(text);
    return SQL29_FUNCTIONS.every((fn) => typeof bodies[fn.name] === 'string') ? String(text) : null;
  }
  if (key === 'sql30') return sql30ExecutableText(text);
  return null;
}

// Catalog reads. Names are qualified through pg_namespace / pg_catalog.
const LIB_ACL_SQL = (column, owner, kind) => `
SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' WHEN a.grantee = ${owner} THEN 'owner' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS grantee,
  a.privilege_type, a.is_grantable
FROM pg_catalog.aclexplode(COALESCE(${column}, pg_catalog.acldefault('${kind}', ${owner}))) a`;
const LIBRARY_READS = Object.freeze({
  login: 'SELECT current_user::text AS current_user, session_user::text AS session_user',
  relation: `SELECT c.oid, pg_catalog.pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls, c.relforcerowsecurity AS rls_forced
FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass($1)`,
  relationAcl: `SELECT x.grantee, x.privilege_type, x.is_grantable FROM pg_catalog.pg_class c
CROSS JOIN LATERAL (${LIB_ACL_SQL('c.relacl', 'c.relowner', 'r')}) x
WHERE c.oid = pg_catalog.to_regclass($1) ORDER BY 1, 2`,
  function: `SELECT p.oid, pg_catalog.pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS security_definer,
  pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc, 'UTF8')), 'hex') AS prosrc_sha256,
  COALESCE(p.proconfig, ARRAY[]::text[]) AS config, pg_catalog.pg_get_function_result(p.oid) AS result,
  pg_catalog.pg_get_function_arguments(p.oid) AS arguments
FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure($1)`,
  functionAcl: `SELECT x.grantee, x.privilege_type, x.is_grantable FROM pg_catalog.pg_proc p
CROSS JOIN LATERAL (${LIB_ACL_SQL('p.proacl', 'p.proowner', 'f')}) x
WHERE p.oid = pg_catalog.to_regprocedure($1) ORDER BY 1, 2`,
  policies: `SELECT pol.polname AS name,
  CASE pol.polcmd WHEN 'r' THEN 'SELECT' WHEN 'a' THEN 'INSERT' WHEN 'w' THEN 'UPDATE' WHEN 'd' THEN 'DELETE' ELSE 'ALL' END AS cmd,
  pol.polpermissive AS permissive,
  ARRAY(SELECT CASE WHEN r = 0 THEN 'public' ELSE pg_catalog.pg_get_userbyid(r)::text END FROM unnest(pol.polroles) r ORDER BY 1)::text[] AS roles,
  COALESCE(pg_catalog.pg_get_expr(pol.polqual, pol.polrelid), '') AS qual,
  COALESCE(pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid), '') AS with_check
FROM pg_catalog.pg_policy pol WHERE pol.polrelid = pg_catalog.to_regclass($1) ORDER BY 1`,
  shareTriggers: `SELECT t.tgname AS name, t.tgenabled::text AS enabled
FROM pg_catalog.pg_trigger t
WHERE t.tgrelid = pg_catalog.to_regclass('public.mortgage_handling_requests') AND NOT t.tgisinternal
  AND t.tgfoid = pg_catalog.to_regprocedure('public.share_library_docs_to_mortgage_request()')
ORDER BY 1`,
  regclass: 'SELECT pg_catalog.to_regclass($1) IS NOT NULL AS present',
  regprocedure: 'SELECT pg_catalog.to_regprocedure($1) IS NOT NULL AS present',
  regtype: 'SELECT pg_catalog.to_regtype($1) IS NOT NULL AS present',
  role: 'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1) AS present',
  docTypeColumn: `SELECT c.udt_name, c.is_nullable FROM information_schema.columns c
WHERE c.table_schema = 'public' AND c.table_name = 'tenant_documents' AND c.column_name = 'doc_type'`,
  checkConstraint: `SELECT pg_catalog.pg_get_constraintdef(con.oid) AS def, con.convalidated AS validated
FROM pg_catalog.pg_constraint con
WHERE con.conrelid = pg_catalog.to_regclass('public.tenant_documents') AND con.conname = '${SQL30_CONSTRAINT}' AND con.contype = 'c'`,
  columnPresent: `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
WHERE a.attrelid = pg_catalog.to_regclass($1) AND a.attname = $2 AND a.attnum > 0 AND NOT a.attisdropped) AS present`,
});

const libAclLine = (row) => `${row.grantee} ${row.privilege_type}${row.is_grantable === true ? ' with grant option' : ''}`;

const prerequisitePresent = async (q, name) => {
  if (name.startsWith('role ')) return (await q(LIBRARY_READS.role, [name.slice(5)]))[0]?.present === true;
  if (name.startsWith('type ')) return (await q(LIBRARY_READS.regtype, [name.slice(5)]))[0]?.present === true;
  if (name.includes('(')) return (await q(LIBRARY_READS.regprocedure, [name]))[0]?.present === true;
  return (await q(LIBRARY_READS.regclass, [name]))[0]?.present === true;
};

/** The SQL 30 CHECK's form and literals (the same parse SQL 30's DO block makes). */
export function sql30CheckShape(def) {
  if (typeof def !== 'string' || !def) return { form: 'absent', values: [], shape: 'absent' };
  const values = [...def.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
  const inList = /doc_type/i.test(def) && !/like/i.test(def) && !/~/.test(def) && (/IN\s*\(/i.test(def) || /= ANY/i.test(def));
  const form = inList ? 'in_list' : 'other';
  let shape = 'other';
  if (inList && libSame(values, [...SQL30_PREDECESSOR_3])) shape = 'predecessor_3';
  else if (inList && libSame(values, [...SQL30_PREDECESSOR_6])) shape = 'predecessor_6';
  else if (inList && libSame(values, [...SQL30_TARGET_VALUES])) shape = 'sql30';
  else if (/aws_tenant_document_doc_type_ok\(doc_type\)/.test(def)) shape = 'sql94';
  return { form, values, shape };
}

/** One aggregate COUNT(*) in its own savepoint; null (with a reason code) when unreadable. */
async function libraryGuardedRows(client, name, sql) {
  await client.query(`SAVEPOINT ${name}`);
  try {
    const rows = (await client.query(sql))?.rows || [];
    await client.query(`RELEASE SAVEPOINT ${name}`);
    return { readable: true, rows };
  } catch (error) {
    await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
    return { readable: false, reason: String(error?.code || 'unreadable').slice(0, 16) };
  }
}

const LIBRARY_CATEGORY_KEYS = Object.freeze(['legacy', 'mortgage', 'template', 'shingle', 'siding', 'catalog', 'letterhead', 'library_other', 'other']);
const PATH_FORM_KEYS = Object.freeze(['aws_library', 'url', 'bucket_prefixed', 'other_tenant_library', 'other']);
const fixedCounts = (rows, keys) => {
  const out = Object.fromEntries(keys.map((key) => [key, 0]));
  for (const row of rows) {
    const key = keys.includes(row.k) ? row.k : keys[keys.length - 1];
    out[key] += Number(row.n) || 0;
  }
  return out;
};

/** Library row counts for the inspect: aggregate COUNT(*) only (no ids, names or paths). */
export async function readLibraryRowCounts(client, tablePresent) {
  const legacy = `ARRAY[${SQL30_PREDECESSOR_6.map((v) => `'${v}'`).join(', ')}]::text[]`;
  const target = `ARRAY[${SQL30_TARGET_VALUES.map((v) => `'${v}'`).join(', ')}]::text[]`;
  const out = {};
  const unreadable = [];
  if (tablePresent.tenant_documents) {
    const byCategory = await libraryGuardedRows(client, 'lib_count_category', `
SELECT CASE
  WHEN doc_type = ANY (${legacy}) THEN 'legacy'
  WHEN doc_type LIKE 'library:%' THEN CASE WHEN split_part(doc_type, ':', 2) IN ('mortgage', 'template', 'shingle', 'siding', 'catalog', 'letterhead')
    THEN split_part(doc_type, ':', 2) ELSE 'library_other' END
  ELSE 'other' END AS k, count(*)::int AS n
FROM public.tenant_documents GROUP BY 1`);
    out.tenant_documents_by_category = byCategory.readable ? fixedCounts(byCategory.rows, LIBRARY_CATEGORY_KEYS) : null;
    if (!byCategory.readable) unreadable.push(`tenant_documents_by_category:${byCategory.reason}`);
    const byPath = await libraryGuardedRows(client, 'lib_count_path', `
SELECT CASE
  WHEN lower(COALESCE(file_path, '')) LIKE lower(tenant_id::text) || '/library/%' THEN 'aws_library'
  WHEN COALESCE(file_path, '') ~* '^https?://' THEN 'url'
  WHEN COALESCE(file_path, '') LIKE 'tenant-documents/%' THEN 'bucket_prefixed'
  WHEN COALESCE(file_path, '') LIKE '%/library/%' THEN 'other_tenant_library'
  ELSE 'other' END AS k, count(*)::int AS n
FROM public.tenant_documents GROUP BY 1`);
    out.tenant_documents_by_path_form = byPath.readable ? fixedCounts(byPath.rows, PATH_FORM_KEYS) : null;
    if (!byPath.readable) unreadable.push(`tenant_documents_by_path_form:${byPath.reason}`);
    const violating = await libraryGuardedRows(client, 'lib_count_sql30', `
SELECT count(*)::int AS n FROM public.tenant_documents WHERE doc_type IS NULL OR doc_type <> ALL (${target})`);
    out.rows_outside_sql30_values = violating.readable ? Number(violating.rows[0]?.n) || 0 : null;
    if (!violating.readable) unreadable.push(`rows_outside_sql30_values:${violating.reason}`);
    if (tablePresent.shared_with_homeowners) {
      const shared = await libraryGuardedRows(client, 'lib_count_shared', 'SELECT count(*)::int AS n FROM public.tenant_documents WHERE shared_with_homeowners IS TRUE');
      out.shared_with_homeowners_true = shared.readable ? Number(shared.rows[0]?.n) || 0 : null;
      if (!shared.readable) unreadable.push(`shared_with_homeowners_true:${shared.reason}`);
    } else {
      out.shared_with_homeowners_true = null;
      unreadable.push('shared_with_homeowners_true:column_missing');
    }
  } else {
    unreadable.push('tenant_documents:table_missing');
  }
  if (tablePresent.mortgage_request_library_documents) {
    const attached = await libraryGuardedRows(client, 'lib_count_attached', 'SELECT count(*)::int AS n FROM public.mortgage_request_library_documents');
    out.mortgage_request_library_documents = attached.readable ? Number(attached.rows[0]?.n) || 0 : null;
    if (!attached.readable) unreadable.push(`mortgage_request_library_documents:${attached.reason}`);
  } else {
    out.mortgage_request_library_documents = null;
    unreadable.push('mortgage_request_library_documents:table_missing');
  }
  return { ...out, readable: unreadable.length === 0, unreadable };
}

/**
 * The SQL 29 and SQL 30 state (catalog, plus the aggregate row counts when `counts`).
 * Read-only; both migrations' fingerprints come from the same read.
 */
export async function readLibrarySqlState(client, { counts = true } = {}) {
  const q = async (sql, params = []) => ((await client.query(sql, params))?.rows || []);
  const login = (await q(LIBRARY_READS.login))[0] || {};
  const prerequisites = {};
  for (const name of SQL29_PREREQUISITES) prerequisites[name] = await prerequisitePresent(q, name);
  const sql90Applied = (await q(LIBRARY_READS.regprocedure, [SQL29_SQL90_MARKER]))[0]?.present === true;

  // SQL 29
  const table = (await q(LIBRARY_READS.relation, [SQL29_TABLE]))[0] || null;
  const tableAclRows = table ? await q(LIBRARY_READS.relationAcl, [SQL29_TABLE]) : [];
  const tableAclAll = tableAclRows.map(libAclLine).sort();
  const tableAcl = tableAclRows
    .filter((row) => SQL29_GRANTEES.includes(row.grantee) && SQL29_DML.includes(row.privilege_type))
    .map(libAclLine).sort();
  const functions = {};
  for (const fn of SQL29_FUNCTIONS) {
    const row = (await q(LIBRARY_READS.function, [fn.identity]))[0];
    if (!row) {
      functions[fn.identity] = { exists: false };
      continue;
    }
    const acl = (await q(LIBRARY_READS.functionAcl, [fn.identity])).map(libAclLine).sort();
    functions[fn.identity] = {
      exists: true,
      owner: row.owner,
      owner_is_login: row.owner === login.current_user,
      security_definer: row.security_definer === true,
      prosrc_sha256: row.prosrc_sha256,
      config: [...(row.config || [])].map(String).sort(),
      result: row.result,
      acl,
    };
  }
  const policyRows = table ? await q(LIBRARY_READS.policies, [SQL29_TABLE]) : [];
  const policies = {};
  for (const policy of SQL29_POLICIES) {
    const row = policyRows.find((r) => r.name === policy.name);
    if (!row) continue;
    const expr = policy.cmd === 'INSERT' ? row.with_check : row.qual;
    policies[policy.name] = {
      cmd: row.cmd,
      permissive: row.permissive === true,
      roles: [...(row.roles || [])].map(String).sort(),
      calls_reviewed_helpers: policy.calls.every((name) => String(expr).includes(name)),
    };
  }
  const managed = new Set(SQL29_POLICIES.map((p) => p.name));
  const otherPolicies = policyRows.map((r) => r.name).filter((name) => !managed.has(name)).sort();
  const shareTriggers = (await q(LIBRARY_READS.shareTriggers)).map((r) => ({ name: r.name, enabled: r.enabled !== 'D' }));
  const sql29 = {
    table_present: Boolean(table),
    table_owner: table?.owner ?? null,
    table_owner_is_login: Boolean(table) && table.owner === login.current_user,
    rls_enabled: table?.rls === true,
    rls_forced: table?.rls_forced === true,
    table_acl: tableAcl,
    table_acl_entries: tableAclAll,
    functions,
    policies,
    other_policies: otherPolicies,
    share_triggers: shareTriggers,
  };
  sql29.live_definition_sha256 = libHash(sql29StateText(sql29));

  // SQL 30
  const tdTable = (await q(LIBRARY_READS.relation, [SQL30_TABLE]))[0] || null;
  const column = (await q(LIBRARY_READS.docTypeColumn))[0] || null;
  const check = tdTable ? (await q(LIBRARY_READS.checkConstraint))[0] || null : null;
  const shape = sql30CheckShape(check?.def);
  const sql30 = {
    table_present: Boolean(tdTable),
    table_owner: tdTable?.owner ?? null,
    table_owner_is_login: Boolean(tdTable) && tdTable.owner === login.current_user,
    doc_type_udt: column?.udt_name ?? null,
    doc_type_nullable: column?.is_nullable ?? null,
    check: check
      ? { present: true, validated: check.validated === true, form: shape.form, values: shape.values, shape: shape.shape, definition_sha256: libHash(check.def) }
      : { present: false, shape: 'absent', definition_sha256: null },
  };
  sql30.live_definition_sha256 = libHash(sql30StateText(sql30));

  const state = {
    current_user: login.current_user ?? null,
    session_user: login.session_user ?? null,
    prerequisites,
    prerequisites_missing: Object.entries(prerequisites).filter(([, v]) => !v).map(([k]) => k),
    sql90_applied: sql90Applied,
    sql29,
    sql30,
  };
  if (counts) {
    const sharedColumn = tdTable ? (await q(LIBRARY_READS.columnPresent, [SQL30_TABLE, 'shared_with_homeowners']))[0]?.present === true : false;
    state.counts = await readLibraryRowCounts(client, {
      tenant_documents: Boolean(tdTable),
      shared_with_homeowners: sharedColumn,
      mortgage_request_library_documents: Boolean(table),
    });
  }
  return ok(state);
}

/** The pin's live fingerprint in a library state. */
export const librarySqlLiveHash = (key, state) => state?.[key]?.live_definition_sha256 ?? null;

const SQL29_API_ACL_LINES = new Set(['owner EXECUTE', 'PUBLIC EXECUTE', 'authenticated EXECUTE', 'checksops EXECUTE']);
const SQL29_TRIGGER_ACL_LINES = new Set(['owner EXECUTE', 'PUBLIC EXECUTE']);

/** Rules both environments apply before SQL 29 / SQL 30 run. */
export function librarySharedPreconditionFailures(key, state) {
  if (key === 'sql29') {
    const s = state?.sql29 || {};
    const fnRows = SQL29_FUNCTIONS.map((fn) => [fn, s.functions?.[fn.identity] || { exists: false }]);
    return libFailed([
      ['prerequisites_present', Array.isArray(state?.prerequisites_missing) && state.prerequisites_missing.length === 0],
      // SQL 29 after SQL 90 would bring back the owner/admin tier on aws_can_manage_mortgage_library.
      ['sql90_not_applied', state?.sql90_applied === false],
      ['table_owned_by_login', s.table_owner_is_login === true],
      ['rls_enabled', s.rls_enabled === true],
      ['functions_owned_by_login', fnRows.every(([, row]) => !row.exists || row.owner_is_login === true)],
      ['function_results_match', fnRows.every(([fn, row]) => !row.exists || row.result === fn.result)],
      // Grants the file does not revoke would survive it.
      ['function_acl_replaceable', fnRows.every(([fn, row]) => !row.exists || (row.acl || []).every((line) => (
        fn.result === 'trigger' ? SQL29_TRIGGER_ACL_LINES : SQL29_API_ACL_LINES).has(line)))],
      ['table_acl_replaceable', (s.table_acl_entries || []).every((line) => {
        const grantee = line.split(' ')[0];
        return grantee === 'owner' || SQL29_GRANTEES.includes(grantee);
      }) && (s.table_acl_entries || []).every((line) => !/with grant option/.test(line) || line.startsWith('owner '))],
      // Only the reviewed policies and the three the file drops.
      ['no_unmanaged_policies', (s.other_policies || []).every((name) => SQL29_DROPPED_POLICIES.includes(name))],
    ]);
  }
  if (key === 'sql30') {
    const s = state?.sql30 || {};
    const shape = s.check?.shape;
    return libFailed([
      ['table_present', s.table_present === true],
      ['doc_type_text_not_null', s.doc_type_udt === 'text' && s.doc_type_nullable === 'NO'],
      ['table_owned_by_login', s.table_owner_is_login === true],
      ['check_is_supported_predecessor', shape === 'predecessor_3' || shape === 'predecessor_6'],
      // SQL 30's own sql30_abort for rows the new CHECK refuses.
      ['no_rows_outside_sql30_values', state?.counts?.rows_outside_sql30_values === 0],
    ]);
  }
  return ['unknown_migration'];
}

/** Rules both environments apply after SQL 29 / SQL 30 ran, inside the transaction. */
export function librarySharedPostconditionFailures(key, before, after, pin) {
  if (key === 'sql29') {
    const s = after?.sql29 || {};
    return libFailed([
      ['intended_state', s.live_definition_sha256 === pin?.intended_replacement_sha256],
      ['functions_owned_by_login', SQL29_FUNCTIONS.every((fn) => s.functions?.[fn.identity]?.owner_is_login === true)],
      ['table_owner_unchanged', after?.sql29?.table_owner === before?.sql29?.table_owner],
      ['rls_enabled', s.rls_enabled === true],
      // Privileges the file does not name (REFERENCES, TRIGGER, TRUNCATE, ...) are unchanged.
      ['other_table_privileges_unchanged', libSame(
        (s.table_acl_entries || []).filter((line) => !SQL29_DML.includes(line.split(' ')[1]) || !SQL29_GRANTEES.includes(line.split(' ')[0])),
        (before?.sql29?.table_acl_entries || []).filter((line) => !SQL29_DML.includes(line.split(' ')[1]) || !SQL29_GRANTEES.includes(line.split(' ')[0])),
      )],
      ['share_triggers_unchanged', libSame(s.share_triggers, before?.sql29?.share_triggers)],
      ['sql30_unchanged', after?.sql30?.live_definition_sha256 === before?.sql30?.live_definition_sha256],
    ]);
  }
  if (key === 'sql30') {
    return libFailed([
      ['intended_state', after?.sql30?.live_definition_sha256 === pin?.intended_replacement_sha256],
      ['table_owner_unchanged', after?.sql30?.table_owner === before?.sql30?.table_owner],
      ['sql29_unchanged', after?.sql29?.live_definition_sha256 === before?.sql29?.live_definition_sha256],
    ]);
  }
  return ['unknown_migration'];
}

/** Objects each migration may change (everything else in public and auth must not). */
export const LIBRARY_UNRELATED_SCOPE = Object.freeze({
  sql29: Object.freeze({
    functions: SQL29_FUNCTION_IDENTITIES,
    policy_relations: Object.freeze([SQL29_TABLE]),
    acl_relations: Object.freeze([SQL29_TABLE]),
    constraints: Object.freeze([]),
  }),
  sql30: Object.freeze({
    functions: Object.freeze([]),
    policy_relations: Object.freeze([]),
    acl_relations: Object.freeze([]),
    constraints: Object.freeze([`${SQL30_TABLE}.${SQL30_CONSTRAINT}`]),
  }),
});

const LIBRARY_UNRELATED_SQL = Object.freeze({
  relations: `SELECT c.oid::regclass::text || ' ' || c.relkind::text || ' ' || pg_catalog.pg_get_userbyid(c.relowner) || ' '
  || c.relrowsecurity::text || ' ' || c.relforcerowsecurity::text || ' '
  || CASE WHEN (n.nspname || '.' || c.relname) = ANY ($1::text[]) THEN '<acl ignored>' ELSE COALESCE(c.relacl::text, '') END AS d
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' ORDER BY 1`,
  columns: `SELECT a.attrelid::regclass::text || ' ' || a.attnum::text || ' ' || a.attname || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod)
  || ' ' || a.attnotnull::text || ' ' || COALESCE(a.attacl::text, '') || ' ' || COALESCE(pg_catalog.pg_get_expr(d.adbin, d.adrelid), '') AS d
FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND a.attnum > 0 AND NOT a.attisdropped ORDER BY 1`,
  constraints: `SELECT con.conrelid::regclass::text || ' ' || con.conname || ' ' || con.contype::text || ' ' || pg_catalog.pg_get_constraintdef(con.oid) AS d
FROM pg_catalog.pg_constraint con JOIN pg_catalog.pg_namespace n ON n.oid = con.connamespace
LEFT JOIN pg_catalog.pg_class r ON r.oid = con.conrelid
WHERE n.nspname = 'public' AND NOT ((n.nspname || '.' || COALESCE(r.relname, '') || '.' || con.conname) = ANY ($1::text[])) ORDER BY 1`,
  policies: `SELECT c.oid::regclass::text || ' ' || pol.polname || ' ' || pol.polcmd::text || ' ' || pol.polpermissive::text || ' ' || pol.polroles::text
  || ' ' || COALESCE(pg_catalog.pg_get_expr(pol.polqual, pol.polrelid), '') || ' ' || COALESCE(pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid), '') AS d
FROM pg_catalog.pg_policy pol JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND NOT ((n.nspname || '.' || c.relname) = ANY ($1::text[])) ORDER BY 1`,
  functions: `SELECT p.oid::regprocedure::text || ' ' || pg_catalog.pg_get_userbyid(p.proowner) || ' ' || md5(p.prosrc) || ' '
  || p.prosecdef::text || ' ' || COALESCE(p.proconfig::text, '') || ' ' || COALESCE(p.proacl::text, '') AS d
FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname IN ('public', 'auth') AND NOT EXISTS (SELECT 1 FROM unnest($1::text[]) x WHERE pg_catalog.to_regprocedure(x) = p.oid) ORDER BY 1`,
  triggers: `SELECT t.tgrelid::regclass::text || ' ' || t.tgname || ' ' || t.tgenabled::text || ' ' || pg_catalog.pg_get_triggerdef(t.oid) AS d
FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND NOT t.tgisinternal ORDER BY 1`,
  schema: `SELECT n.nspname || ' ' || pg_catalog.pg_get_userbyid(n.nspowner) || ' ' || COALESCE(n.nspacl::text, '') AS d
FROM pg_catalog.pg_namespace n WHERE n.nspname IN ('public', 'auth') ORDER BY 1`,
});

/** Hashes, by category, of everything SQL 29 / SQL 30 must not change. */
export async function readLibraryUnrelatedSnapshot(client, key) {
  const scope = LIBRARY_UNRELATED_SCOPE[key];
  const params = {
    relations: [[...scope.acl_relations]],
    constraints: [[...scope.constraints]],
    policies: [[...scope.policy_relations]],
    functions: [[...scope.functions]],
  };
  const categories = {};
  const counts = {};
  for (const [name, sql] of Object.entries(LIBRARY_UNRELATED_SQL)) {
    const rows = (await client.query(sql, params[name] || []))?.rows || [];
    categories[name] = libHash(rows.map((row) => row.d).join('\n'));
    counts[name] = rows.length;
  }
  return { categories, counts, sha256: libHash(JSON.stringify(categories)) };
}

export function libraryChangedCategories(before, after) {
  return Object.keys(before?.categories || {}).filter((name) => before.categories[name] !== after?.categories?.[name]);
}

/** Readable, non-sensitive report (no owner names, definitions or rows) for read-live and inspect. */
export function librarySqlReport(state) {
  const fn = (row) => (row?.exists
    ? { exists: true, owner_is_login: row.owner_is_login === true, security_definer: row.security_definer === true, result: row.result ?? null, config: [...(row.config || [])], acl: [...(row.acl || [])], prosrc_sha256: row.prosrc_sha256 ?? null }
    : { exists: false });
  return {
    prerequisites_missing: [...(state?.prerequisites_missing || [])],
    sql90_applied: state?.sql90_applied === true,
    sql29: {
      live_definition_sha256: state?.sql29?.live_definition_sha256 ?? null,
      table_present: state?.sql29?.table_present === true,
      table_owner_is_login: state?.sql29?.table_owner_is_login === true,
      rls_enabled: state?.sql29?.rls_enabled === true,
      table_acl: [...(state?.sql29?.table_acl || [])],
      // Keyed by function name (identities carry characters the read-live report drops).
      functions: Object.fromEntries(SQL29_FUNCTIONS.map((f) => [f.name, fn(state?.sql29?.functions?.[f.identity])])),
      functions_present: SQL29_FUNCTIONS.filter((f) => state?.sql29?.functions?.[f.identity]?.exists === true).length,
      policies_present: SQL29_POLICIES.filter((p) => state?.sql29?.policies?.[p.name]).map((p) => p.name),
      other_policies: [...(state?.sql29?.other_policies || [])],
      share_triggers: (state?.sql29?.share_triggers || []).map((t) => ({ name: t.name, enabled: t.enabled === true })),
    },
    sql30: {
      live_definition_sha256: state?.sql30?.live_definition_sha256 ?? null,
      table_present: state?.sql30?.table_present === true,
      doc_type: `${state?.sql30?.doc_type_udt ?? 'absent'}/${state?.sql30?.doc_type_nullable ?? 'absent'}`,
      check_shape: state?.sql30?.check?.shape ?? 'absent',
      check_validated: state?.sql30?.check?.validated === true,
      check_value_count: Array.isArray(state?.sql30?.check?.values) ? state.sql30.check.values.length : 0,
      check_definition_sha256: state?.sql30?.check?.definition_sha256 ?? null,
    },
    counts: state?.counts ?? null,
  };
}

export const AUTHORIZED_STAGING_SQL = Object.freeze([
  AUTHORIZED_SQL44,
  AUTHORIZED_TENANT_USERS_SAME_CHECK_PERMISSIONS,
  AUTHORIZED_SQL53,
  AUTHORIZED_SQL39,
  AUTHORIZED_SQL40,
  AUTHORIZED_LEDGER_20261007193200,
  AUTHORIZED_SQL71_AMOUNT_GRANT,
  AUTHORIZED_SQL72_MEMBER_PAYMENT_WRITES,
  AUTHORIZED_SQL76_PARTNERSHIP_CONSENT,
  AUTHORIZED_SQL77_CHECK_STAKEHOLDERS_GRANT,
  AUTHORIZED_SQL78_PARTNER_STAKEHOLDER_REMOVALS,
  AUTHORIZED_SQL79_MEMBER_STAKEHOLDER_WRITES,
  AUTHORIZED_SQL80_CHECKALT_MEMBER_AUTO_DEPOSIT,
  AUTHORIZED_SQL81_CHECKALT_PRODUCTION_REGISTER,
  AUTHORIZED_SQL82_HOMEOWNER_LEDGER_VIEW,
  AUTHORIZED_SQL83_HOMEOWNER_SIGNING_CAPABILITIES,
  AUTHORIZED_SQL84_MORTGAGE_RETURN_TO_QUEUE,
  AUTHORIZED_SQL85_MORTGAGE_COMPENSATION_ADJUST,
  AUTHORIZED_SQL86_MORTGAGE_COMPENSATION_OWNER_ONLY,
  AUTHORIZED_SQL87_RESOLVE_CHECK_CASE_TENANT_SCOPE,
  AUTHORIZED_SQL88_CLAIM_ID_ASSIGN_CASE_TENANT_SCOPE,
  AUTHORIZED_SQL89_CHECK_INTAKE_COLUMN_UPDATE,
  AUTHORIZED_SQL29_MORTGAGE_OPS_LIBRARY_PARITY,
  AUTHORIZED_SQL30_TENANT_DOCUMENTS_DOC_TYPE,
  // Every release pin the staging executor can apply. SQL 76's release entry is production-only: its staging pin is
  // AUTHORIZED_SQL76_PARTNERSHIP_CONSENT above (the same file), and this entry never authorizes a staging apply.
  ...Object.values(RELEASE_2026_10_17_PENDING_SQL_PINS).filter((pin) => pin !== AUTHORIZED_SQL76_RELEASE_TENANT_PARTNERSHIP_CONSENT),
]);

export function pinIdentifiersMatch(input = {}, pin = {}) {
  const hasFile = Boolean(input.filename);
  const hasMigration = Boolean(input.migration_id);
  const fileOk = input.filename === pin.filename;
  const migrationOk = input.migration_id === pin.migration_id;
  if (hasFile && hasMigration) return fileOk && migrationOk;
  if (hasFile) return fileOk;
  if (hasMigration) return migrationOk;
  return false;
}

export function isSql53AuthorizedMigration(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_SQL53);
}

export function isLedger20261007193200(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_LEDGER_20261007193200);
}

export function isSql71AmountGrant(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_SQL71_AMOUNT_GRANT);
}

export function isSql72MemberPaymentWrites(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_SQL72_MEMBER_PAYMENT_WRITES);
}

export function isSql76PartnershipConsent(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_SQL76_PARTNERSHIP_CONSENT);
}

export function isSql77CheckStakeholdersGrant(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_SQL77_CHECK_STAKEHOLDERS_GRANT);
}

export function isSql78PartnerStakeholderRemovals(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_SQL78_PARTNER_STAKEHOLDER_REMOVALS);
}

export function isSql79MemberStakeholderWrites(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_SQL79_MEMBER_STAKEHOLDER_WRITES);
}

export function isSql80CheckaltMemberAutoDeposit(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_SQL80_CHECKALT_MEMBER_AUTO_DEPOSIT);
}

export function isSql81CheckaltProductionRegister(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_SQL81_CHECKALT_PRODUCTION_REGISTER);
}

export function isSql82HomeownerLedgerView(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_SQL82_HOMEOWNER_LEDGER_VIEW);
}

export function isSql83HomeownerSigningCapabilities(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_SQL83_HOMEOWNER_SIGNING_CAPABILITIES);
}

export function isSql84MortgageReturnToQueue(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_SQL84_MORTGAGE_RETURN_TO_QUEUE);
}

export function isSql85MortgageCompensationAdjust(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_SQL85_MORTGAGE_COMPENSATION_ADJUST);
}

export function isSql86MortgageCompensationOwnerOnly(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_SQL86_MORTGAGE_COMPENSATION_OWNER_ONLY);
}

export function isSql87ResolveCheckCaseTenantScope(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_SQL87_RESOLVE_CHECK_CASE_TENANT_SCOPE);
}

export function isSql88ClaimIdAssignCaseTenantScope(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_SQL88_CLAIM_ID_ASSIGN_CASE_TENANT_SCOPE);
}

export function isSql89CheckIntakeColumnUpdate(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_SQL89_CHECK_INTAKE_COLUMN_UPDATE);
}

export function isSql39(input = {}) {
  return input.filename === AUTHORIZED_SQL39.filename
    || input.migration_id === AUTHORIZED_SQL39.migration_id;
}

export function isSql40(input = {}) {
  return input.filename === AUTHORIZED_SQL40.filename
    || input.migration_id === AUTHORIZED_SQL40.migration_id;
}

export function isTenantUsersSameCheckPermissions(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_TENANT_USERS_SAME_CHECK_PERMISSIONS);
}

export function isSql44AuthorizedMigration(input = {}) {
  return pinIdentifiersMatch(input, AUTHORIZED_SQL44);
}

export function resolveAuthorizedMigration(input = {}) {
  if (isSql53AuthorizedMigration(input)) return AUTHORIZED_SQL53;
  if (isLedger20261007193200(input)) return AUTHORIZED_LEDGER_20261007193200;
  if (isSql71AmountGrant(input)) return AUTHORIZED_SQL71_AMOUNT_GRANT;
  if (isSql72MemberPaymentWrites(input)) return AUTHORIZED_SQL72_MEMBER_PAYMENT_WRITES;
  if (isSql76PartnershipConsent(input)) return AUTHORIZED_SQL76_PARTNERSHIP_CONSENT;
  if (isSql77CheckStakeholdersGrant(input)) return AUTHORIZED_SQL77_CHECK_STAKEHOLDERS_GRANT;
  if (isSql78PartnerStakeholderRemovals(input)) return AUTHORIZED_SQL78_PARTNER_STAKEHOLDER_REMOVALS;
  if (isSql79MemberStakeholderWrites(input)) return AUTHORIZED_SQL79_MEMBER_STAKEHOLDER_WRITES;
  if (isSql80CheckaltMemberAutoDeposit(input)) return AUTHORIZED_SQL80_CHECKALT_MEMBER_AUTO_DEPOSIT;
  if (isSql81CheckaltProductionRegister(input)) return AUTHORIZED_SQL81_CHECKALT_PRODUCTION_REGISTER;
  if (isSql82HomeownerLedgerView(input)) return AUTHORIZED_SQL82_HOMEOWNER_LEDGER_VIEW;
  if (isSql83HomeownerSigningCapabilities(input)) return AUTHORIZED_SQL83_HOMEOWNER_SIGNING_CAPABILITIES;
  if (isSql84MortgageReturnToQueue(input)) return AUTHORIZED_SQL84_MORTGAGE_RETURN_TO_QUEUE;
  if (isSql85MortgageCompensationAdjust(input)) return AUTHORIZED_SQL85_MORTGAGE_COMPENSATION_ADJUST;
  if (isSql86MortgageCompensationOwnerOnly(input)) return AUTHORIZED_SQL86_MORTGAGE_COMPENSATION_OWNER_ONLY;
  if (isSql87ResolveCheckCaseTenantScope(input)) return AUTHORIZED_SQL87_RESOLVE_CHECK_CASE_TENANT_SCOPE;
  if (isSql88ClaimIdAssignCaseTenantScope(input)) return AUTHORIZED_SQL88_CLAIM_ID_ASSIGN_CASE_TENANT_SCOPE;
  if (isSql89CheckIntakeColumnUpdate(input)) return AUTHORIZED_SQL89_CHECK_INTAKE_COLUMN_UPDATE;
  if (isSql29MortgageOpsLibraryParity(input)) return AUTHORIZED_SQL29_MORTGAGE_OPS_LIBRARY_PARITY;
  if (isSql30TenantDocumentsDocType(input)) return AUTHORIZED_SQL30_TENANT_DOCUMENTS_DOC_TYPE;
  const releaseKey = releaseSqlMigrationKey(input);
  if (releaseKey) return RELEASE_2026_10_17_PENDING_SQL_PINS[releaseKey];
  if (isSql40(input)) return AUTHORIZED_SQL40;
  if (isSql39(input)) return AUTHORIZED_SQL39;
  if (isTenantUsersSameCheckPermissions(input)) return AUTHORIZED_TENANT_USERS_SAME_CHECK_PERMISSIONS;
  if (isSql44AuthorizedMigration(input)) return AUTHORIZED_SQL44;
  return null;
}

export function requireAuthorizedMigration(input = {}) {
  const authorized = resolveAuthorizedMigration(input);
  if (!authorized) {
    return fail(
      CODES.SQL_COLLISION,
      'authorization package is not bound to an allowlisted staging SQL file',
      {
        filename: input.filename || null,
        migration_id: input.migration_id || null,
      },
    );
  }
  return ok({ allowlist_entry: authorized });
}

export function classifySql53CreateLive(input = {}, pin = AUTHORIZED_SQL53) {
  const liveHash = SHA256_RE.test(String(input.live_definition_sha256 || ''))
    ? input.live_definition_sha256
    : null;
  const absentHash = pin.absent_live_definition_sha256;
  const provenPresent = input.exists === true || (Boolean(liveHash) && liveHash !== absentHash);

  if (provenPresent) {
    if (liveHash === pin.intended_replacement_sha256) {
      return fail(
        CODES.UNRELATED_MUTATION,
        'settlement function already matches the intended definition; refuse replace',
        {
          function_identity: pin.function_identity,
          live_definition_sha256: liveHash,
          intended_replacement_sha256: pin.intended_replacement_sha256,
        },
      );
    }
    return fail(
      CODES.SQL_COLLISION,
      'settlement function exists; refuse replace',
      {
        function_identity: pin.function_identity,
        live_definition_sha256: liveHash,
        intended_replacement_sha256: pin.intended_replacement_sha256,
      },
    );
  }

  if (input.exists === false && liveHash === absentHash) {
    return ok({
      state: 'absent',
      apply_allowed: true,
      live_definition_sha256: absentHash,
    });
  }

  return fail(
    CODES.SQL_COLLISION,
    'SQL 53 create requires exists: false and the absent-function live hash immediately before apply',
    {
      function_identity: pin.function_identity,
      exists: input.exists === true ? true : input.exists === false ? false : null,
      live_definition_sha256: liveHash,
      absent_live_definition_sha256: absentHash,
    },
  );
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const ONE_USE_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const ALLOWED_ACTIONS = new Set(['authorize', 'apply', 'inspect', 'verify_data']);
const FORBIDDEN_ACTIONS = new Set(['create_new', 'link_existing', 'restore', 'reclaim', 'reuse']);

export function authorizationFingerprint(input = {}) {
  return {
    sql: input.expected_live_definition_sha256 || null,
    filename: input.filename || null,
    migration_id: input.migration_id || null,
    source_sha256: input.source_sha256 || null,
    intended_replacement_sha256: input.intended_replacement_sha256 || null,
    one_use_id: input.one_use_id || null,
    commit: input.commit || null,
  };
}

function matchingAllowlistEntry(input, allowlist) {
  return allowlist.find((row) => (
    row.filename === input.filename
    && row.migration_id === input.migration_id
    && row.commit === input.commit
    && row.source_sha256 === input.source_sha256
    && row.intended_replacement_sha256 === input.intended_replacement_sha256
  )) || null;
}

export function evaluateSqlExecutorAuthorization(input = {}, opts = {}) {
  const allowlist = opts.allowlist || AUTHORIZED_STAGING_SQL;
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  const errors = [];

  if (input.sql_text != null || input.sql != null || input.statement != null || input.arbitrary_sql != null) {
    return failMany([errorEntry(
      CODES.UNRELATED_MUTATION,
      'arbitrary SQL text is forbidden; the executor may apply only the allowlisted source file',
    )], CODES.UNRELATED_MUTATION);
  }

  const environment = input.target_environment || input.environment;
  if (environment === 'production') {
    return failMany([errorEntry(
      CODES.PRODUCTION_APPROVAL_REQUIRED,
      'the VPC SQL executor is staging-only and must never target production',
      { target_environment: environment },
    )], CODES.PRODUCTION_APPROVAL_REQUIRED);
  }
  if (environment !== 'staging') {
    errors.push(errorEntry(CODES.INVALID_MANIFEST, 'SQL executor authorization requires target_environment=staging'));
  }

  const component = input.target_component || input.component;
  if (component !== SQL_EXECUTOR_COMPONENT) {
    errors.push(errorEntry(
      CODES.RECEIPT_MISMATCH,
      'SQL executor authorization requires component=staging-sql; a Lambda or SPA receipt cannot authorize SQL',
      { target_component: component || null },
    ));
  }

  if ((input.deployment_type || SQL_EXECUTOR_DEPLOYMENT_TYPE) !== SQL_EXECUTOR_DEPLOYMENT_TYPE) {
    errors.push(errorEntry(
      CODES.RECEIPT_MISMATCH,
      'SQL executor authorization requires deployment_type=sql-executor-invoke; sql-apply receipts are not an escape hatch',
      { deployment_type: input.deployment_type || null },
    ));
  }

  const functionName = input.function_name || input.executor_identity || SQL_EXECUTOR_FUNCTION;
  if (FORBIDDEN_EXECUTOR_FUNCTIONS.includes(functionName) || functionName !== SQL_EXECUTOR_FUNCTION) {
    errors.push(errorEntry(
      CODES.UNRELATED_MUTATION,
      'executor function identity is not the dedicated staging SQL executor',
      { function_name: functionName },
    ));
  }

  const action = String(input.action || 'authorize').trim();
  if (FORBIDDEN_ACTIONS.has(action)) {
    return failMany([errorEntry(
      CODES.UNRELATED_MUTATION,
      `executor action ${action} is forbidden`,
      { action },
    )], CODES.UNRELATED_MUTATION);
  }
  if (!ALLOWED_ACTIONS.has(action)) {
    errors.push(errorEntry(CODES.INVALID_MANIFEST, `executor action must be one of ${[...ALLOWED_ACTIONS].join(', ')}`));
  }

  if (!SHA256_RE.test(String(input.expected_live_definition_sha256 || ''))) {
    errors.push(errorEntry(CODES.INVALID_MANIFEST, 'authorization package requires expected_live_definition_sha256'));
  }
  if (!SHA256_RE.test(String(input.intended_replacement_sha256 || ''))) {
    errors.push(errorEntry(CODES.INVALID_MANIFEST, 'authorization package requires intended_replacement_sha256'));
  }
  if (!SHA256_RE.test(String(input.source_sha256 || ''))) {
    errors.push(errorEntry(CODES.INVALID_MANIFEST, 'authorization package requires source_sha256'));
  }
  if (!input.filename) errors.push(errorEntry(CODES.INVALID_MANIFEST, 'authorization package requires filename'));
  if (!input.migration_id) errors.push(errorEntry(CODES.INVALID_MANIFEST, 'authorization package requires migration_id'));
  if (!ONE_USE_RE.test(String(input.one_use_id || ''))) {
    errors.push(errorEntry(CODES.INVALID_MANIFEST, 'authorization package requires a one_use_id'));
  }
  if (!input.expiry || Number.isNaN(Date.parse(input.expiry))) {
    errors.push(errorEntry(CODES.RECEIPT_EXPIRED, 'authorization package requires an expiry timestamp'));
  } else if (Date.parse(input.expiry) <= now) {
    errors.push(errorEntry(CODES.RECEIPT_EXPIRED, 'authorization package has expired', { expiry: input.expiry }));
  }

  const allowed = matchingAllowlistEntry(input, allowlist);
  if (!allowed) {
    errors.push(errorEntry(
      CODES.SQL_COLLISION,
      'authorization package is not bound to an allowlisted staging SQL file/commit/hash tuple',
      {
        filename: input.filename || null,
        migration_id: input.migration_id || null,
        commit: input.commit || null,
        source_sha256: input.source_sha256 || null,
        intended_replacement_sha256: input.intended_replacement_sha256 || null,
      },
    ));
  } else if (
    input.expected_live_definition_sha256
    && input.intended_replacement_sha256
    && input.expected_live_definition_sha256 === input.intended_replacement_sha256
  ) {
    errors.push(errorEntry(
      CODES.INVALID_MANIFEST,
      'intended replacement hash must differ from the expected live definition hash',
    ));
  }

  const fingerprint = authorizationFingerprint(input);
  const provided = input.preflight_live_fingerprint;
  if (provided && typeof provided === 'object') {
    if (provided.sql && provided.sql !== fingerprint.sql) {
      errors.push(errorEntry(CODES.DEPLOYMENT_COLLISION, 'receipt fingerprint sql hash does not match expected live definition', {
        receipt_sql: provided.sql,
        expected_live_definition_sha256: fingerprint.sql,
      }));
    }
    if (provided.one_use_id && provided.one_use_id !== fingerprint.one_use_id) {
      errors.push(errorEntry(CODES.RECEIPT_MISMATCH, 'receipt one_use_id does not match the authorization package'));
    }
    if (provided.intended_replacement_sha256 && provided.intended_replacement_sha256 !== fingerprint.intended_replacement_sha256) {
      errors.push(errorEntry(CODES.RECEIPT_MISMATCH, 'receipt intended replacement hash does not match the authorization package'));
    }
    if (provided.source_sha256 && provided.source_sha256 !== fingerprint.source_sha256) {
      errors.push(errorEntry(CODES.RECEIPT_MISMATCH, 'receipt source hash does not match the authorization package'));
    }
    if (provided.filename && provided.filename !== fingerprint.filename) {
      errors.push(errorEntry(CODES.RECEIPT_MISMATCH, 'receipt filename does not match the authorization package'));
    }
    if (provided.commit && provided.commit !== fingerprint.commit) {
      errors.push(errorEntry(CODES.RECEIPT_MISMATCH, 'receipt commit does not match the authorization package'));
    }
  }

  const identity = validateWorkstreamIdentity({
    workstream_id: input.workstream_id,
    branch: input.branch,
    commit: input.commit,
    operator: input.operator,
    target_environment: environment,
    deployment_type: input.deployment_type || SQL_EXECUTOR_DEPLOYMENT_TYPE,
    owned_components: input.owned_components || (input.filename ? [input.filename] : []),
    preflight_live_fingerprint: provided || fingerprint,
    build_timestamp: input.build_timestamp,
  });
  if (!identity.ok) {
    errors.push(...identity.errors);
  }

  if (errors.length) {
    const code = errors.some((row) => row.code === CODES.SQL_COLLISION)
      ? CODES.SQL_COLLISION
      : errors.some((row) => row.code === CODES.DEPLOYMENT_COLLISION)
        ? CODES.DEPLOYMENT_COLLISION
        : errors.some((row) => row.code === CODES.RECEIPT_EXPIRED)
          ? CODES.RECEIPT_EXPIRED
          : errors[0].code;
    return failMany(errors, code);
  }

  return ok({
    sql_executor_allowed: true,
    vpc_executor: true,
    live_hash_deferred_to_executor: true,
    sql_apply_live_hash_not_skipped: true,
    action,
    function_name: SQL_EXECUTOR_FUNCTION,
    authorization_fingerprint: fingerprint,
    allowlist_entry: {
      filename: allowed.filename,
      migration_id: allowed.migration_id,
      commit: allowed.commit,
      function_identity: allowed.function_identity,
    },
  });
}
