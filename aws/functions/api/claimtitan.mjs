/**
 * ClaimTitan connection (claimtitan-connection): a company connects one ClaimTitan team to ChecksOps with a
 * ClaimTitan user's email and password, previews how ClaimTitan's open claims line up with its ChecksOps claims,
 * and links the ones that match. Design: docs/CLAIMTITAN_INTEGRATION_DESIGN.md (step 3 of §11; D1-D5 accepted).
 *
 * Owner 2026-12-19: "start the ClaimTitan API routes PR", after SQL 202 (claimtitan_connections,
 * claimtitan_claim_links and their functions) was applied in staging and production and the API roles were given
 * ClaimTitanTenantSecrets (ops/claimtitan-tenant-iam.md).
 *
 * Where things live:
 *   the token        checksops/<env>/claimtitan-tenant/<tenant_id>   SecretString {"token", "team_id", "team_name",
 *                                                                       "ct_user_id", "ct_user_email", "connected_at",
 *                                                                       "connected_by"}
 *                    or, between login and the team pick, {"pending": true, "token", "teams", "ct_user_id",
 *                    "ct_user_email", "created_at", "created_by"}; after a disconnect {"disconnected_at",
 *                    "disconnected_by"} (the role cannot delete a secret, so the value is overwritten).
 *   the connection   public.claimtitan_connections (SQL 202): team, ClaimTitan user email, status. No token.
 *   the links        public.claimtitan_claim_links (SQL 202): one ClaimTitan claim id to one ChecksOps claim.
 * The password is held only in memory for the one POST /login call: it is never stored, logged or echoed. The
 * token is never written to the database, a log, an audit row or a reply.
 *
 * Actions (POST /functions/v1/claimtitan-connection, body { tenant_id, action, ... }); every action is for a member
 * of the company only (the platform owner is not a member and is refused like anyone else):
 *   status                      { available, connected, connection, links }: the company's connection (no token)
 *   connect { email, password, team_id? }
 *                               POST /login, then GET /teams. One team (or a team_id from the list): connected.
 *                               Several: { team_pick_required, teams } and the token waits in the secret for
 *                               select_team (CLAIMTITAN_PENDING_TTL_SECONDS, same user only).
 *   select_team { team_id }     finishes a pending connect with one of the teams ClaimTitan listed
 *   disconnect                  POST /logout (best effort), overwrites the secret, marks the connection
 *                               disconnected. Links and claims are kept.
 *   preview                     read-only: ClaimTitan's open claims (newest first, at most CLAIMTITAN_PAGE_BUDGET
 *                               pages) sorted into linked / match / needs_review / new by design §6
 *   import                      links every "match" (matched_claim_number). "new" claims are listed, not created:
 *                               creating claims and syncing their fields needs a later reviewed migration.
 *   link { ct_claim_id, claim_id }
 *                               a member links one ClaimTitan claim to one of the company's claims by hand (manual),
 *                               after ClaimTitan confirms the claim is visible to the connection
 *   set_notes { enabled, connection_id? }
 *                               a member turns Phase B's check-update notes on or off for the company's connection
 *                               (SQL 204's aws_claimtitan_connection_set_notes; off closes queued notes). Nothing is
 *                               sent here: the claimtitan-sync job (claimtitan-sync.mjs) sends the notes.
 * status also answers notes { enabled, sent_7d, last_sent_at, last_failure } from SQL 204's outbox (null where
 * SQL 204 is not applied). Design: docs/CLAIMTITAN_PHASE_B_NOTES_DESIGN.md §3 and §10 step 3.
 * Writes go only through SQL 202's and SQL 204's functions (withIdentity runs read-write and commits for connect,
 * select_team, disconnect, import, link and set_notes); status and preview run read-only. Where SQL 202 is not applied (42883 / 42P01)
 * the actions answer 503 claimtitan_not_ready and write nothing.
 *
 * ClaimTitan answers 401 (the token was revoked or the user removed): import and link mark the connection
 * needs_reconnect (aws_claimtitan_connection_refresh_result 'unauthorized') and stop; nothing is retried. 429:
 * the answer carries retry_after and nothing is retried.
 */
import {
  CreateSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { parseBody, withIdentity } from './data.mjs';
import { resolveTenantAccess } from './tenant-email-domain.mjs';

/** The app-services function name of this route. */
export const CLAIMTITAN_FUNCTION = 'claimtitan-connection';
export const CLAIMTITAN_ACTIONS = Object.freeze([
  'status', 'connect', 'select_team', 'disconnect', 'preview', 'import', 'link', 'set_notes',
]);
/** The actions that write (through SQL 202's functions and the company's secret only). */
export const CLAIMTITAN_WRITE_ACTIONS = Object.freeze(['connect', 'select_team', 'disconnect', 'import', 'link', 'set_notes']);
export const CLAIMTITAN_HTTP_TIMEOUT_MS = 8_000;
/** A login waiting for its team pick is good for this long, for the user who started it. */
export const CLAIMTITAN_PENDING_TTL_SECONDS = 900;
/** Preview and import read at most this many pages of 100 claims (ClaimTitan allows 60 requests a minute). */
export const CLAIMTITAN_PAGE_BUDGET = 5;
export const CLAIMTITAN_PER_PAGE = 100;
export const CLAIMTITAN_DEVICE_NAME = 'ChecksOps';
/** A needs_review item lists at most this many candidate claims. */
export const CLAIMTITAN_MAX_CANDIDATES = 5;

const CLAIMTITAN_API_BASE = 'https://claimtitan.com/api/v1';

/**
 * Per environment (CHECKSOPS_ENV). Both use ClaimTitan's one API; only the secret path differs. The production API runs
 * with CHECKSOPS_ENV production-prep, which, as everywhere else in this API, is production (claimTitanConfig).
 */
export const CLAIMTITAN_ENVIRONMENTS = Object.freeze({
  staging: Object.freeze({
    environment: 'staging',
    apiBase: CLAIMTITAN_API_BASE,
    tenantSecretPrefix: 'checksops/staging/claimtitan-tenant/',
  }),
  production: Object.freeze({
    environment: 'production',
    apiBase: CLAIMTITAN_API_BASE,
    tenantSecretPrefix: 'checksops/production/claimtitan-tenant/',
  }),
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value) => UUID_RE.test(String(value || ''));
const EMAIL_RE = /^[^\s@]{1,256}@[^\s@]{1,255}$/;
const MAX_PASSWORD_LENGTH = 1024;

export const CLAIMTITAN_MESSAGES = Object.freeze({
  not_configured: 'ClaimTitan is not set up on this server yet. Nothing was changed.',
  not_member: 'Only a member of this company can manage its ClaimTitan connection.',
  invalid_credentials: 'Enter the ClaimTitan user\'s email and password.',
  login_rejected: 'ClaimTitan did not accept that email and password.',
  already_connected: 'This company is already connected to ClaimTitan. Disconnect first to connect a different team.',
  no_teams: 'That ClaimTitan user is not on any team. Nothing was saved.',
  team_not_available: 'That team is not one of the ClaimTitan user\'s teams.',
  team_pick_expired: 'The ClaimTitan sign-in waiting for a team has expired. Connect again.',
  not_connected: 'This company is not connected to ClaimTitan yet.',
  reconnect_required: 'ClaimTitan no longer accepts the saved sign-in. Connect ClaimTitan again.',
  claimtitan_no_permission: 'The ClaimTitan user does not have permission to read that. Nothing was changed.',
  rate_limited: 'ClaimTitan asked us to slow down. Try again in a minute.',
  claimtitan_unreachable: 'We could not reach ClaimTitan. Try again in a minute.',
  secret_unreadable: 'We could not read this company\'s ClaimTitan connection. Nothing was changed.',
  secret_write_failed: 'We could not save the ClaimTitan connection. Nothing was saved.',
  invalid_request: 'The request is missing a value or has one that is not valid.',
  invalid_link: 'A ClaimTitan claim and one of this company\'s claims are required.',
  ct_claim_not_found: 'ClaimTitan does not show that claim to this connection.',
  claim_not_found: 'That claim is not one of this company\'s claims.',
  link_conflict: 'That ClaimTitan claim is already linked to a different claim.',
  claim_already_linked: 'That claim is already linked to a different ClaimTitan claim.',
  claimtitan_not_ready: 'The ClaimTitan connection is not ready yet. Nothing was changed.',
  invalid_notes_switch: 'Say whether check-update notes should be on or off.',
});

export const claimTitanConfig = (env = process.env.CHECKSOPS_ENV) => {
  const key = String(env || '').trim().toLowerCase();
  return CLAIMTITAN_ENVIRONMENTS[key === 'production-prep' ? 'production' : key] || null;
};

export const claimTitanTenantSecretName = (config, tenantId) => {
  if (!config || !isUuid(tenantId)) return null;
  return `${config.tenantSecretPrefix}${String(tenantId).toLowerCase()}`;
};

const refuse = (spoof, statusCode, error, extra = {}) => ({
  ok: false,
  statusCode,
  error,
  message: CLAIMTITAN_MESSAGES[error] || undefined,
  spoofFieldsIgnored: spoof,
  ...extra,
});

export class ClaimTitanError extends Error {
  constructor(code, statusCode, detail = {}) {
    super(code);
    this.code = code;
    this.statusCode = statusCode;
    this.detail = detail;
  }
}

/** Claim numbers compare ignoring case, spaces and dashes (design §6). The SQL below normalizes the same way. */
export const normalizeClaimNumber = (value) => (typeof value === 'string' || typeof value === 'number'
  ? String(value).toLowerCase().replace(/[ \t\n\v\f\r-]/g, '')
  : '');
const NORMALIZED_CLAIM_NUMBER_SQL = `lower(regexp_replace(coalesce(to_jsonb(c)->>'claim_number', ''), '[[:space:]-]', '', 'g'))`;

export const positiveId = (value) => {
  const text = typeof value === 'number' ? String(value) : (typeof value === 'string' ? value.trim() : '');
  if (!/^[1-9][0-9]{0,17}$/.test(text)) return null;
  return Number(text) <= Number.MAX_SAFE_INTEGER ? Number(text) : null;
};
const textOrNull = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
const isoOrNull = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

// ---------------------------------------------------------------- Secrets Manager

let defaultSm = null;
const sm = (deps) => {
  if (deps.secretsManager) return deps.secretsManager;
  if (!defaultSm) defaultSm = new SecretsManagerClient({ region: process.env.AWS_REGION || 'us-east-1' });
  return defaultSm;
};
const isNotFound = (error) => error?.name === 'ResourceNotFoundException'
  || error?.__type === 'ResourceNotFoundException';
const isExists = (error) => error?.name === 'ResourceExistsException';

/** The company's secret value (parsed), or null when it has none. */
export const readTenantSecret = async (config, tenantId, deps) => {
  const name = claimTitanTenantSecretName(config, tenantId);
  try {
    const out = await sm(deps).send(new GetSecretValueCommand({ SecretId: name }));
    let parsed;
    try { parsed = JSON.parse(out?.SecretString || '{}'); } catch { throw new ClaimTitanError('secret_unreadable', 503); }
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (error) {
    if (error instanceof ClaimTitanError) throw error;
    if (isNotFound(error)) return null;
    throw new ClaimTitanError('secret_unreadable', 503);
  }
};

const writeTenantSecret = async (config, tenantId, value, deps) => {
  const name = claimTitanTenantSecretName(config, tenantId);
  const SecretString = JSON.stringify(value);
  try {
    try {
      await sm(deps).send(new PutSecretValueCommand({ SecretId: name, SecretString }));
    } catch (error) {
      if (!isNotFound(error)) throw error;
      try {
        await sm(deps).send(new CreateSecretCommand({
          Name: name,
          SecretString,
          Description: 'ChecksOps: one company\'s ClaimTitan connection (claimtitan-connection). Token only, never the password.',
        }));
      } catch (createError) {
        if (!isExists(createError)) throw createError;
        await sm(deps).send(new PutSecretValueCommand({ SecretId: name, SecretString }));
      }
    }
  } catch {
    throw new ClaimTitanError('secret_write_failed', 503);
  }
};

export const hasToken = (secret) => Boolean(secret && typeof secret.token === 'string' && secret.token);

// ---------------------------------------------------------------- ClaimTitan HTTP

const httpFetch = (deps) => deps.fetch || globalThis.fetch;

/** One ClaimTitan request. The token goes only into the Authorization header; nothing here logs. */
export const ctRequest = async (config, deps, path, { method = 'GET', token = null, teamId = null, body } = {}) => {
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  if (teamId) headers['x-claimtitan-team-id'] = String(teamId);
  let response;
  try {
    response = await httpFetch(deps)(`${config.apiBase}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(CLAIMTITAN_HTTP_TIMEOUT_MS),
    });
  } catch {
    throw new ClaimTitanError('claimtitan_unreachable', 502);
  }
  let json = null;
  try { json = await response.json(); } catch { json = null; }
  let retryAfter = null;
  try { retryAfter = response.headers?.get?.('retry-after') ?? null; } catch { retryAfter = null; }
  return { status: response.status, ok: response.ok, body: json, retryAfter };
};

/** The error for a ClaimTitan answer that is not a success (design §4: 401 reconnect, 403 shown, 429 wait). */
const ctFailure = (res) => {
  if (res.status === 401) return new ClaimTitanError('reconnect_required', 409, { unauthorized: true });
  if (res.status === 403) return new ClaimTitanError('claimtitan_no_permission', 409, { status: 403 });
  if (res.status === 429) {
    const seconds = positiveId(res.retryAfter);
    return new ClaimTitanError('rate_limited', 429, { status: 429, retryAfter: seconds || 60 });
  }
  return new ClaimTitanError('claimtitan_unreachable', 502, { status: res.status });
};

const ctLogout = async (config, deps, token) => {
  if (!token) return;
  try {
    await ctRequest(config, deps, '/logout', { method: 'POST', token });
  } catch { /* logout is best effort: the secret is overwritten whatever ClaimTitan answers */ }
};

const pickTeam = (team) => {
  const id = positiveId(team?.id);
  if (!id) return null;
  return { id, name: textOrNull(team?.name) || `Team ${id}` };
};

/** The fields ChecksOps keeps from one ClaimTitan claim (the import's preview and the refresh job). */
export const pickCtClaim = (claim) => {
  const id = positiveId(claim?.id);
  if (!id) return null;
  const holder = claim?.policyholder || {};
  const holderName = [textOrNull(holder.first_name), textOrNull(holder.last_name)].filter(Boolean).join(' ') || null;
  return {
    ct_claim_id: id,
    claim_number: textOrNull(claim?.claim_number),
    job_number: textOrNull(claim?.job_number),
    job_name: textOrNull(claim?.job_name),
    status: textOrNull(claim?.status),
    policyholder_name: holderName,
    city: textOrNull(claim?.address?.city),
    state: textOrNull(claim?.address?.state),
    updated_at: isoOrNull(claim?.updated_at),
  };
};

/** ClaimTitan's open claims, newest first, at most CLAIMTITAN_PAGE_BUDGET pages. */
const listOpenClaims = async (config, deps, token, teamId) => {
  const claims = [];
  let lastPage = 1;
  let page = 1;
  for (; page <= CLAIMTITAN_PAGE_BUDGET; page += 1) {
    const query = new URLSearchParams({
      'filter[status]': 'active', sort: '-updated_at', per_page: String(CLAIMTITAN_PER_PAGE), page: String(page),
    });
    const res = await ctRequest(config, deps, `/claims?${query.toString()}`, { token, teamId });
    if (!res.ok) throw ctFailure(res);
    const rows = Array.isArray(res.body?.data) ? res.body.data : [];
    for (const row of rows) {
      const claim = pickCtClaim(row);
      if (claim) claims.push(claim);
    }
    lastPage = positiveId(res.body?.meta?.last_page) || page;
    if (page >= lastPage || rows.length === 0) break;
  }
  return { claims, pagesRead: Math.min(page, CLAIMTITAN_PAGE_BUDGET), more: lastPage > CLAIMTITAN_PAGE_BUDGET };
};

// ---------------------------------------------------------------- SQL

export const CLAIMTITAN_CONNECTION_SQL = `SELECT to_jsonb(c) AS row FROM public.claimtitan_connections c
 WHERE c.tenant_id = $1::uuid
 ORDER BY (c.status <> 'disconnected') DESC, c.connected_at DESC, c.id
 LIMIT 1`;
export const CLAIMTITAN_OPEN_CONNECTIONS_SQL = `SELECT c.id FROM public.claimtitan_connections c
 WHERE c.tenant_id = $1::uuid AND c.status <> 'disconnected'
 ORDER BY c.connected_at DESC, c.id`;
export const CLAIMTITAN_LINK_COUNTS_SQL = `SELECT count(*)::int AS linked, (count(*) FILTER (WHERE l.stale))::int AS stale
 FROM public.claimtitan_claim_links l WHERE l.connection_id = $1::uuid`;
export const CLAIMTITAN_LINKS_SQL = `SELECT l.ct_claim_id::text AS ct_claim_id, l.claim_id::text AS claim_id, l.match_method, l.stale
 FROM public.claimtitan_claim_links l WHERE l.connection_id = $1::uuid`;
// SQL 173's rule: the company's claims are those with its org_id, or no org_id and one of its checks carrying them.
export const CLAIMTITAN_CANDIDATES_SQL = `SELECT c.id::text AS id, to_jsonb(c)->>'claim_number' AS claim_number,
       ${NORMALIZED_CLAIM_NUMBER_SQL} AS normalized
  FROM public.claims c
 WHERE (c.org_id = $1::uuid
        OR (c.org_id IS NULL AND EXISTS (
              SELECT 1 FROM public.check_intake_items i WHERE i.claim_id = c.id AND i.tenant_id = $1::uuid)))
   AND ${NORMALIZED_CLAIM_NUMBER_SQL} = ANY($2::text[])`;
export const CLAIMTITAN_SAVE_SQL = 'SELECT public.aws_claimtitan_connection_save($1::uuid, $2::bigint, $3::text, $4::bigint, $5::text, $6::uuid) AS result';
export const CLAIMTITAN_DISCONNECT_SQL = 'SELECT public.aws_claimtitan_connection_disconnect($1::uuid, $2::uuid, $3::uuid) AS disconnected';
export const CLAIMTITAN_REFRESH_RESULT_SQL = 'SELECT public.aws_claimtitan_connection_refresh_result($1::uuid, $2::text, $3::timestamptz, $4::text) AS status';
export const CLAIMTITAN_LINK_RECORD_SQL = 'SELECT public.aws_claimtitan_claim_link_record($1::uuid, $2::bigint, $3::uuid, $4::text, $5::timestamptz, $6::uuid) AS result';
// SQL 204 (Phase B notes).
export const CLAIMTITAN_SET_NOTES_SQL = 'SELECT public.aws_claimtitan_connection_set_notes($1::uuid, $2::uuid, $3::boolean, $4::uuid) AS found';
export const CLAIMTITAN_NOTES_STATUS_SQL = `SELECT (count(*) FILTER (WHERE o.status = 'sent' AND o.sent_at > now() - interval '7 days'))::int AS sent_7d,
       max(o.sent_at) AS last_sent_at,
       (SELECT jsonb_build_object('at', f.finished_at, 'status_code', f.last_status_code, 'error', f.last_error, 'milestone', f.milestone)
          FROM public.claimtitan_note_outbox f
         WHERE f.connection_id = $1::uuid AND f.status IN ('failed', 'stale_link') AND f.finished_at IS NOT NULL
         ORDER BY f.finished_at DESC, f.id LIMIT 1) AS last_failure
  FROM public.claimtitan_note_outbox o WHERE o.connection_id = $1::uuid`;

const isNotReady = (error) => error?.code === '42883' || error?.code === '42P01';
// SQL 202's own refusals, by the exact text it raises.
const SQL_REFUSALS = Object.freeze([
  ['claimtitan_forbidden', 403, 'not_member'],
  ['claimtitan_connection_not_active', 409, 'not_connected'],
  ['claimtitan_claim_not_found', 404, 'claim_not_found'],
  ['claimtitan_link_conflict', 409, 'link_conflict'],
  ['claimtitan_link_claim_taken', 409, 'claim_already_linked'],
  ...['team_id', 'team_name', 'ct_user_id', 'ct_user_email', 'outcome', 'error_code', 'match_method', 'ct_claim_id',
    'claim_id', 'user_id', 'enabled'].map((field) => [`claimtitan_invalid: ${field}`, 400, 'invalid_request']),
]);
/** The API answer for an error SQL 202 raised, or null when it is not one of its own. */
export const mapClaimTitanSqlError = (error) => {
  const message = String(error?.message || '');
  for (const [raised, statusCode, code] of SQL_REFUSALS) {
    if (message === raised) return { statusCode, error: code };
  }
  if (isNotReady(error)) return { statusCode: 503, error: 'claimtitan_not_ready' };
  return null;
};

async function inSavepoint(client, name, fn) {
  await client.query(`SAVEPOINT ${name}`);
  try {
    const result = await fn();
    await client.query(`RELEASE SAVEPOINT ${name}`);
    return result;
  } catch (error) {
    await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
    throw error;
  }
}

const publicConnection = (row) => (row ? {
  id: row.id ?? null,
  team_id: row.team_id ?? null,
  team_name: row.team_name ?? null,
  ct_user_email: row.ct_user_email ?? null,
  status: row.status ?? null,
  connected_at: isoOrNull(row.connected_at),
  last_refresh_at: isoOrNull(row.last_refresh_at),
  last_error_code: row.last_error_code ?? null,
  last_error_at: isoOrNull(row.last_error_at),
  disconnected_at: isoOrNull(row.disconnected_at),
  notes_enabled: row.notes_enabled === true,
} : null);

const readConnectionRow = async (client, tenantId) => inSavepoint(
  client,
  'claimtitan_connection_read',
  async () => (await client.query(CLAIMTITAN_CONNECTION_SQL, [tenantId])).rows[0]?.row || null,
);

/** A failure the card can say in plain words (design §3), from what SQL 204 recorded. Never ClaimTitan's body. */
export const describeNoteFailure = (failure) => {
  if (!failure || typeof failure !== 'object') return null;
  const code = Number(failure.status_code) || null;
  let message = 'A note could not be sent to ClaimTitan after several tries.';
  if (code === 403) message = 'ClaimTitan did not allow the connected user to add notes: give that user note access, then turn notes off and on.';
  else if (code === 404) message = 'ClaimTitan no longer shows a linked claim to this connection, so its notes stopped.';
  return { at: isoOrNull(failure.at), status_code: code, milestone: typeof failure.milestone === 'string' ? failure.milestone : null, message };
};

/** Phase B's notes summary for the card (SQL 204's outbox), or null where SQL 204 is not applied. */
const readNotesStatus = async (client, row) => {
  let counts;
  try {
    counts = await inSavepoint(client, 'claimtitan_notes_status',
      async () => (await client.query(CLAIMTITAN_NOTES_STATUS_SQL, [row.id])).rows[0] || null);
  } catch (error) {
    if (isNotReady(error)) return null;
    throw error;
  }
  return {
    enabled: row.notes_enabled === true,
    sent_7d: Number(counts?.sent_7d || 0),
    last_sent_at: isoOrNull(counts?.last_sent_at),
    last_failure: describeNoteFailure(counts?.last_failure),
  };
};

/** What status answers: the company's latest connection (no token), its link counts and its notes summary. */
const readStatus = async (client, tenantId) => {
  const row = await readConnectionRow(client, tenantId);
  let links = { linked: 0, stale: 0 };
  if (row?.id) {
    const counts = await inSavepoint(
      client,
      'claimtitan_link_counts',
      async () => (await client.query(CLAIMTITAN_LINK_COUNTS_SQL, [row.id])).rows[0] || null,
    );
    links = { linked: Number(counts?.linked || 0), stale: Number(counts?.stale || 0) };
  }
  return {
    available: true,
    connected: row?.status === 'active',
    connection: publicConnection(row),
    links,
    notes: row?.id ? await readNotesStatus(client, row) : null,
  };
};

// ---------------------------------------------------------------- matching (design §6)

/**
 * Sorts ClaimTitan claims against the connection's links and the company's claims:
 *   linked        a link exists for the ClaimTitan claim (field sync is a later step)
 *   match         exactly one of the company's claims has the same claim number, and nothing else claims it
 *   needs_review  no claim number, several claims match, or the one match is already taken
 *   new           no claim matches (creating it needs a later migration; listed only)
 */
export const classifyClaimTitanClaims = (ctClaims, links, candidates) => {
  const linkByCt = new Map(links.map((l) => [String(l.ct_claim_id), l]));
  const ctByLinkedClaim = new Map(links.map((l) => [String(l.claim_id), String(l.ct_claim_id)]));
  const byNumber = new Map();
  for (const candidate of candidates) {
    const key = String(candidate.normalized || '');
    if (!key) continue;
    if (!byNumber.has(key)) byNumber.set(key, []);
    byNumber.get(key).push({ claim_id: String(candidate.id), claim_number: candidate.claim_number ?? null });
  }
  // A ChecksOps claim that two unlinked ClaimTitan claims would both match goes to review for both.
  const wanted = new Map();
  for (const claim of ctClaims) {
    if (linkByCt.has(String(claim.ct_claim_id))) continue;
    const matches = byNumber.get(normalizeClaimNumber(claim.claim_number)) || [];
    if (matches.length === 1) wanted.set(matches[0].claim_id, (wanted.get(matches[0].claim_id) || 0) + 1);
  }
  return ctClaims.map((claim) => {
    const link = linkByCt.get(String(claim.ct_claim_id));
    if (link) {
      return { ...claim, category: 'linked', claim_id: String(link.claim_id), match_method: link.match_method, stale: link.stale === true };
    }
    const key = normalizeClaimNumber(claim.claim_number);
    if (!key) return { ...claim, category: 'needs_review', reason: 'no_claim_number', candidates: [] };
    const matches = byNumber.get(key) || [];
    if (matches.length === 0) return { ...claim, category: 'new' };
    if (matches.length > 1) {
      return { ...claim, category: 'needs_review', reason: 'several_claims_match', candidates: matches.slice(0, CLAIMTITAN_MAX_CANDIDATES) };
    }
    const only = matches[0];
    const takenBy = ctByLinkedClaim.get(only.claim_id);
    if (takenBy && takenBy !== String(claim.ct_claim_id)) {
      return { ...claim, category: 'needs_review', reason: 'claim_already_linked', candidates: [only] };
    }
    if ((wanted.get(only.claim_id) || 0) > 1) {
      return { ...claim, category: 'needs_review', reason: 'claim_number_repeated_in_claimtitan', candidates: [only] };
    }
    return { ...claim, category: 'match', claim_id: only.claim_id };
  });
};

const summarize = (items) => {
  const summary = { linked: 0, match: 0, needs_review: 0, new: 0 };
  for (const item of items) summary[item.category] += 1;
  return summary;
};

/** The active connection, its token and team, or a ClaimTitanError. Never calls ClaimTitan for a needs_reconnect. */
const activeConnection = async (client, config, tenantId, deps) => {
  const row = await readConnectionRow(client, tenantId);
  if (!row || row.status === 'disconnected') throw new ClaimTitanError('not_connected', 409);
  if (row.status !== 'active') throw new ClaimTitanError('reconnect_required', 409);
  const secret = await readTenantSecret(config, tenantId, deps);
  if (!hasToken(secret) || secret.pending === true || positiveId(secret.team_id) !== positiveId(row.team_id)) {
    throw new ClaimTitanError('reconnect_required', 409);
  }
  return { row, token: secret.token, teamId: positiveId(row.team_id) };
};

const previewFor = async (client, config, tenantId, deps, connection) => {
  const listed = await listOpenClaims(config, deps, connection.token, connection.teamId);
  const links = await inSavepoint(client, 'claimtitan_links_read',
    async () => (await client.query(CLAIMTITAN_LINKS_SQL, [connection.row.id])).rows);
  const numbers = [...new Set(listed.claims.map((c) => normalizeClaimNumber(c.claim_number)).filter(Boolean))];
  const candidates = numbers.length === 0 ? [] : await inSavepoint(client, 'claimtitan_candidates_read',
    async () => (await client.query(CLAIMTITAN_CANDIDATES_SQL, [tenantId, numbers])).rows);
  const items = classifyClaimTitanClaims(listed.claims, links, candidates);
  return { items, pagesRead: listed.pagesRead, more: listed.more };
};

/** Records ClaimTitan's 401 on the connection (needs_reconnect), in its own savepoint. */
const markUnauthorized = async (client, connectionId) => {
  await inSavepoint(client, 'claimtitan_mark_unauthorized',
    () => client.query(CLAIMTITAN_REFRESH_RESULT_SQL, [connectionId, 'unauthorized', null, 'claimtitan_unauthorized']));
};

// ---------------------------------------------------------------- connect

/** Saves the connection row (SQL 202), then the token. A failed secret write refuses, so the row rolls back. */
const finishConnect = async ({ client, config, tenantId, userId, deps, nowMs }, login, team, previous) => {
  // One connection per company: an earlier team's connection that needs a reconnect is closed first.
  const open = await inSavepoint(client, 'claimtitan_open_read',
    async () => (await client.query(CLAIMTITAN_OPEN_CONNECTIONS_SQL, [tenantId])).rows);
  const saved = await inSavepoint(client, 'claimtitan_connection_save', async () => (await client.query(
    CLAIMTITAN_SAVE_SQL,
    [tenantId, team.id, team.name, login.ct_user_id, login.ct_user_email, userId],
  )).rows[0]?.result || null);
  const savedId = saved?.connection?.id ?? null;
  for (const row of open) {
    if (row.id === savedId) continue;
    await inSavepoint(client, 'claimtitan_connection_close', () => client.query(CLAIMTITAN_DISCONNECT_SQL, [tenantId, row.id, userId]));
  }
  await writeTenantSecret(config, tenantId, {
    token: login.token,
    team_id: team.id,
    team_name: team.name,
    ct_user_id: login.ct_user_id,
    ct_user_email: login.ct_user_email,
    connected_at: new Date(nowMs).toISOString(),
    connected_by: userId,
  }, deps);
  // A different token held before (an expired team pick, a revoked sign-in) is signed out, best effort.
  if (hasToken(previous) && previous.token !== login.token) await ctLogout(config, deps, previous.token);
  return saved?.reconnected === true;
};

const runConnect = async (ctx, spoof) => {
  const { client, config, tenantId, deps, nowMs, userId, body } = ctx;
  // The password is read here, sent once to POST /login and never stored, logged or returned.
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!EMAIL_RE.test(email) || email.length > 320 || !password || password.length > MAX_PASSWORD_LENGTH) {
    return refuse(spoof, 400, 'invalid_credentials');
  }
  const wantedTeam = body.team_id === undefined || body.team_id === null || body.team_id === ''
    ? null : positiveId(body.team_id);
  if (body.team_id !== undefined && body.team_id !== null && body.team_id !== '' && !wantedTeam) {
    return refuse(spoof, 400, 'team_not_available');
  }

  const current = await readConnectionRow(client, tenantId);
  if (current?.status === 'active') return refuse(spoof, 409, 'already_connected');

  const res = await ctRequest(config, deps, '/login', {
    method: 'POST',
    body: { email, password, device_name: CLAIMTITAN_DEVICE_NAME },
  });
  if (res.status === 401 || res.status === 422) return refuse(spoof, 400, 'login_rejected');
  if (!res.ok) throw ctFailure(res);
  const data = res.body?.data || {};
  const token = typeof data.token === 'string' && data.token ? data.token : null;
  const ctUserId = positiveId(data.user?.id);
  if (!token || !ctUserId) throw new ClaimTitanError('claimtitan_unreachable', 502, { status: res.status });
  const login = {
    token,
    ct_user_id: ctUserId,
    ct_user_email: (textOrNull(data.user?.email) || email).toLowerCase(),
  };

  let teams;
  try {
    const teamsRes = await ctRequest(config, deps, '/teams', { token });
    if (!teamsRes.ok) throw ctFailure(teamsRes);
    teams = (Array.isArray(teamsRes.body?.data) ? teamsRes.body.data : []).map(pickTeam).filter(Boolean);
  } catch (error) {
    await ctLogout(config, deps, token);
    throw error;
  }
  if (teams.length === 0) {
    await ctLogout(config, deps, token);
    return refuse(spoof, 409, 'no_teams');
  }

  const previous = await readTenantSecret(config, tenantId, deps);
  let team = null;
  if (wantedTeam) {
    team = teams.find((t) => t.id === wantedTeam) || null;
    if (!team) {
      await ctLogout(config, deps, token);
      return refuse(spoof, 400, 'team_not_available', { teams });
    }
  } else if (teams.length === 1) {
    [team] = teams;
  }

  if (!team) {
    await writeTenantSecret(config, tenantId, {
      pending: true,
      token,
      teams,
      ct_user_id: login.ct_user_id,
      ct_user_email: login.ct_user_email,
      created_at: new Date(nowMs).toISOString(),
      created_by: userId,
    }, deps);
    if (hasToken(previous) && previous.token !== token) await ctLogout(config, deps, previous.token);
    return {
      ok: true, statusCode: 200, team_pick_required: true, teams, ct_user_email: login.ct_user_email,
      expires_in_seconds: CLAIMTITAN_PENDING_TTL_SECONDS, spoofFieldsIgnored: spoof,
    };
  }

  let reconnected;
  try {
    reconnected = await finishConnect(ctx, login, team, previous);
  } catch (error) {
    // Nothing was saved (the transaction rolls back): the new token is signed out, best effort, so none is left behind.
    await ctLogout(config, deps, token);
    throw error;
  }
  return { ok: true, statusCode: 200, reconnected, ...(await readStatus(client, tenantId)), spoofFieldsIgnored: spoof };
};

const runSelectTeam = async (ctx, spoof) => {
  const { client, config, tenantId, deps, nowMs, userId, body } = ctx;
  const teamId = positiveId(body.team_id);
  if (!teamId) return refuse(spoof, 400, 'team_not_available');
  const pending = await readTenantSecret(config, tenantId, deps);
  const created = Date.parse(pending?.created_at || '');
  if (!pending || pending.pending !== true || !hasToken(pending) || pending.created_by !== userId
    || !Number.isFinite(created) || nowMs - created > CLAIMTITAN_PENDING_TTL_SECONDS * 1000) {
    return refuse(spoof, 409, 'team_pick_expired');
  }
  const teams = (Array.isArray(pending.teams) ? pending.teams : []).map(pickTeam).filter(Boolean);
  const team = teams.find((t) => t.id === teamId);
  if (!team) return refuse(spoof, 400, 'team_not_available', { teams });
  const current = await readConnectionRow(client, tenantId);
  if (current?.status === 'active') return refuse(spoof, 409, 'already_connected');
  const login = {
    token: pending.token,
    ct_user_id: positiveId(pending.ct_user_id),
    ct_user_email: textOrNull(pending.ct_user_email),
  };
  const reconnected = await finishConnect(ctx, login, team, null);
  return { ok: true, statusCode: 200, reconnected, ...(await readStatus(client, tenantId)), spoofFieldsIgnored: spoof };
};

const runDisconnect = async (ctx, spoof) => {
  const { client, config, tenantId, deps, nowMs, userId } = ctx;
  const open = await inSavepoint(client, 'claimtitan_open_read',
    async () => (await client.query(CLAIMTITAN_OPEN_CONNECTIONS_SQL, [tenantId])).rows);
  const secret = await readTenantSecret(config, tenantId, deps);
  // Sign the token out first (best effort); the secret is overwritten and the connection closed either way.
  if (hasToken(secret)) await ctLogout(config, deps, secret.token);
  for (const row of open) {
    await inSavepoint(client, 'claimtitan_connection_close', () => client.query(CLAIMTITAN_DISCONNECT_SQL, [tenantId, row.id, userId]));
  }
  if (secret && (hasToken(secret) || secret.pending === true)) {
    await writeTenantSecret(config, tenantId, { disconnected_at: new Date(nowMs).toISOString(), disconnected_by: userId }, deps);
  }
  return { ok: true, statusCode: 200, ...(await readStatus(client, tenantId)), spoofFieldsIgnored: spoof };
};

// ---------------------------------------------------------------- preview, import, link

const unauthorizedOutcome = async (client, connectionId, spoof) => {
  await markUnauthorized(client, connectionId);
  // ok: the needs_reconnect mark is the answer and is committed; nothing else was written.
  return {
    ok: true, statusCode: 200, outcome: 'reconnect_required', connection_status: 'needs_reconnect',
    message: CLAIMTITAN_MESSAGES.reconnect_required, spoofFieldsIgnored: spoof,
  };
};

const runPreview = async (ctx, spoof) => {
  const { client, config, tenantId, deps } = ctx;
  const connection = await activeConnection(client, config, tenantId, deps);
  const preview = await previewFor(client, config, tenantId, deps, connection);
  return {
    ok: true, statusCode: 200, connection: publicConnection(connection.row),
    summary: summarize(preview.items), claims: preview.items, pages_read: preview.pagesRead, more: preview.more,
    spoofFieldsIgnored: spoof,
  };
};

const runImport = async (ctx, spoof) => {
  const { client, config, tenantId, deps } = ctx;
  const connection = await activeConnection(client, config, tenantId, deps);
  let preview;
  try {
    preview = await previewFor(client, config, tenantId, deps, connection);
  } catch (error) {
    if (error instanceof ClaimTitanError && error.detail?.unauthorized) return unauthorizedOutcome(client, connection.row.id, spoof);
    throw error;
  }
  const linked = [];
  const skipped = [];
  for (const item of preview.items.filter((i) => i.category === 'match')) {
    try {
      const result = (await inSavepoint(client, 'claimtitan_link_record', () => client.query(
        CLAIMTITAN_LINK_RECORD_SQL,
        [connection.row.id, item.ct_claim_id, item.claim_id, 'matched_claim_number', item.updated_at, null],
      ))).rows[0]?.result || null;
      linked.push({ ct_claim_id: item.ct_claim_id, claim_id: item.claim_id, created: result?.created === true });
    } catch (error) {
      const mapped = mapClaimTitanSqlError(error);
      // A claim that moved or was taken since the preview is skipped; a closed connection or a missing SQL 202 stops.
      if (mapped && ['link_conflict', 'claim_already_linked', 'claim_not_found'].includes(mapped.error)) {
        skipped.push({ ct_claim_id: item.ct_claim_id, claim_id: item.claim_id, reason: mapped.error });
        continue;
      }
      throw error;
    }
  }
  const summary = summarize(preview.items);
  return {
    ok: true, statusCode: 200, connection: publicConnection(connection.row),
    summary: { ...summary, linked_now: linked.length, skipped: skipped.length, not_created: summary.new },
    linked, skipped,
    needs_review: preview.items.filter((i) => i.category === 'needs_review'),
    not_created: preview.items.filter((i) => i.category === 'new'),
    pages_read: preview.pagesRead, more: preview.more, spoofFieldsIgnored: spoof,
  };
};

const runLink = async (ctx, spoof) => {
  const { client, config, tenantId, deps, userId, body } = ctx;
  const ctClaimId = positiveId(body.ct_claim_id);
  const claimId = typeof body.claim_id === 'string' ? body.claim_id.trim().toLowerCase() : '';
  if (!ctClaimId || !isUuid(claimId)) return refuse(spoof, 400, 'invalid_link');
  const connection = await activeConnection(client, config, tenantId, deps);
  let res;
  try {
    res = await ctRequest(config, deps, `/claims/${ctClaimId}`, { token: connection.token, teamId: connection.teamId });
    if (res.status === 404) return refuse(spoof, 404, 'ct_claim_not_found');
    if (!res.ok) throw ctFailure(res);
  } catch (error) {
    if (error instanceof ClaimTitanError && error.detail?.unauthorized) return unauthorizedOutcome(client, connection.row.id, spoof);
    throw error;
  }
  const ctClaim = pickCtClaim(res.body?.data);
  if (!ctClaim || ctClaim.ct_claim_id !== ctClaimId) return refuse(spoof, 404, 'ct_claim_not_found');
  const result = (await inSavepoint(client, 'claimtitan_link_manual', () => client.query(
    CLAIMTITAN_LINK_RECORD_SQL,
    [connection.row.id, ctClaimId, claimId, 'manual', ctClaim.updated_at, userId],
  ))).rows[0]?.result || null;
  return {
    ok: true, statusCode: 200,
    link: { ct_claim_id: ctClaimId, claim_id: claimId, match_method: 'manual', created: result?.created === true },
    ct_claim: ctClaim, spoofFieldsIgnored: spoof,
  };
};

// ---------------------------------------------------------------- set_notes (Phase B, SQL 204)

const runSetNotes = async (ctx, spoof) => {
  const { client, tenantId, userId, body } = ctx;
  if (typeof body.enabled !== 'boolean') return refuse(spoof, 400, 'invalid_notes_switch');
  let connectionId = typeof body.connection_id === 'string' ? body.connection_id.trim().toLowerCase() : '';
  if (connectionId && !isUuid(connectionId)) return refuse(spoof, 400, 'invalid_request');
  if (!connectionId) {
    const row = await readConnectionRow(client, tenantId);
    if (!row || row.status === 'disconnected') return refuse(spoof, 409, 'not_connected');
    connectionId = String(row.id).toLowerCase();
  }
  const found = (await inSavepoint(client, 'claimtitan_set_notes', () => client.query(
    CLAIMTITAN_SET_NOTES_SQL, [tenantId, connectionId, body.enabled, userId],
  ))).rows[0]?.found === true;
  if (!found) return refuse(spoof, 409, 'not_connected');
  // This module never logs (claimtitan-connection.test.mjs): the switch is recorded on the connection (notes_enabled,
  // updated_at, SQL 204), not who turned it; recording who needs an audit column, a later reviewed migration.
  return { ok: true, statusCode: 200, ...(await readStatus(client, tenantId)), spoofFieldsIgnored: spoof };
};

// ---------------------------------------------------------------- route

const RUNNERS = Object.freeze({
  connect: runConnect,
  select_team: runSelectTeam,
  disconnect: runDisconnect,
  preview: runPreview,
  import: runImport,
  link: runLink,
  set_notes: runSetNotes,
});

export const runClaimTitanConnection = async ({ client, mapping, body, spoof }, deps = {}) => {
  const tenantId = String(body.tenantId || body.tenant_id || '').trim().toLowerCase();
  if (!isUuid(tenantId)) return refuse(spoof, 400, 'missing_tenant');
  const action = String(body.action || 'status').toLowerCase();
  if (!CLAIMTITAN_ACTIONS.includes(action)) {
    return refuse(spoof, 400, 'invalid_action', { message: `action must be one of ${CLAIMTITAN_ACTIONS.join(', ')}` });
  }

  const access = await resolveTenantAccess(client, mapping, tenantId);
  if (access?.member !== true) return refuse(spoof, 403, 'not_member');

  const config = claimTitanConfig(deps.env);
  if (!config) {
    if (action === 'status') {
      return { ok: true, statusCode: 200, available: false, connected: false, connection: null, links: { linked: 0, stale: 0 }, notes: null, spoofFieldsIgnored: spoof };
    }
    return refuse(spoof, 503, 'not_configured');
  }

  const userId = String(mapping.application_user_id || '').toLowerCase();
  if (action !== 'status' && action !== 'preview' && !isUuid(userId)) return refuse(spoof, 401, 'not_authorized');
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();

  try {
    if (action === 'status') return { ok: true, statusCode: 200, ...(await readStatus(client, tenantId)), spoofFieldsIgnored: spoof };
    return await RUNNERS[action]({ client, config, tenantId, deps, nowMs, userId, body }, spoof);
  } catch (error) {
    if (error instanceof ClaimTitanError) {
      const extra = {};
      if (error.detail?.status) extra.claimtitan_status = error.detail.status;
      if (error.detail?.retryAfter) extra.retry_after = error.detail.retryAfter;
      return refuse(spoof, error.statusCode, error.code, extra);
    }
    const mapped = mapClaimTitanSqlError(error);
    if (mapped) return refuse(spoof, mapped.statusCode, mapped.error);
    throw error;
  }
};

/** Whether a request's action writes: those run read-write and commit; status and preview run read-only. */
export const claimTitanActionWrites = (event) => {
  let body;
  try { body = parseBody(event) || {}; } catch { body = {}; }
  return CLAIMTITAN_WRITE_ACTIONS.includes(String(body.action || '').toLowerCase());
};

export const handleClaimTitanConnection = (event, deps = {}) => withIdentity(
  event,
  (ctx) => runClaimTitanConnection(ctx, deps),
  claimTitanActionWrites(event) ? { ...deps, write: true, commit: true } : deps,
);
