# ClaimTitan integration: connect and claim import (design)

Status: **design, owner decisions D1–D5 accepted 2026-12-18 (§10)**. Nothing here is built, applied or deployed. Each later step is its own
reviewed PR and its own owner approval (CLAUDE.md, "How ChecksOps ships").

Owner request (2026-12-18): "Can we start looking at claim titan integration and ChecksOps with what we have",
then "Yes" to a design document starting with claim import and the connect form.

## 1. What this is, and what it is not

Two integrations with ClaimTitan exist or are planned. They are separate:

| | Partner API (built, live) | This design |
|---|---|---|
| Direction | ClaimTitan calls ChecksOps | ChecksOps calls ClaimTitan |
| Credential | a ChecksOps key ClaimTitan holds (`docs/PARTNER_API.md`) | a ClaimTitan token ChecksOps holds, one per firm |
| Data | checks filed into ChecksOps, events back | ClaimTitan claims read into ChecksOps; later, notes written back |

ClaimTitan's API (v1, `https://claimtitan.com/api/v1`) is built for each ClaimTitan customer to connect its own
account: a token acts as one ClaimTitan user, inside one team, with that user's role. So this integration is
**per firm** (per ChecksOps tenant), not one company-to-company link.

Phases:

- **Phase A (this design, first):** a firm connects its ClaimTitan account; ChecksOps imports its open claims
  and keeps them current. Read-only towards ClaimTitan.
- **Phase B (later, own approval):** ChecksOps writes an internal note on the ClaimTitan claim when a check on
  it changes status. Off by default, switched on per firm.
- **Not possible yet:** attaching the check image to the claim, recording the check as a payment, webhooks
  from ClaimTitan, connecting without a password. These are the endpoints requested from ClaimTitan on
  2026-12-18; this design does not depend on them and is revisited if they ship.

## 2. What ClaimTitan's API gives us today

Used by Phase A:

| Call | Use |
|---|---|
| `POST /login` `{email, password, device_name}` | exchange the firm's credentials for a token (no token needed) |
| `GET /me`, `GET /teams` | the connected user and the teams it can choose from |
| `GET /claims?filter[status]=…&sort=-updated_at&per_page=100&page=n` | list claims, newest change first |
| `GET /claims/{id}` | one claim |
| `GET /policyholders/{id}` | the policyholder's properties, with `mortgage_company` and `mortgage_loan_number` |
| `GET /claims/{id}/adjusters` | the firm's adjusters on the claim (optional, §6) |
| `POST /logout` | revoke the token on disconnect |

Used by Phase B: `POST /claims/{id}/notes` `{title, description, flags: "2"}` (2 = Billing).

Never used: comments (they run ClaimTitan workflows, mention teammates and can email the client portal),
agreements, deletes of any kind, claim status changes.

Constraints: every request runs as the connected user, with their permissions; most need the
`X-ClaimTitan-Team-Id` header; 60 requests a minute per user (429 with `Retry-After`); tokens do not expire;
there are no webhooks, so changes are found by polling (§7).

## 3. User flow

**Where:** Settings → Integrations → ClaimTitan. Members of the company who can write it (SQL 90's
`aws_can_write_tenant`: membership, as for the Procore connection; there is no admin-only tier to check).

**Connect:**

1. The screen recommends a dedicated ClaimTitan user (for example "ChecksOps integration") with read access to
   claims and policyholders, and note access only if Phase B is wanted. It warns that the integration sees and
   does what that user can.
2. The member enters that user's ClaimTitan email and password and presses **Connect**.
3. ChecksOps calls `POST /login` with `device_name: "ChecksOps"` (so the token is recognisable in ClaimTitan),
   keeps the token, and discards the password (§4).
4. If the user belongs to more than one team, the member picks the team. One connection = one team.
5. The member presses **Preview import** (§6): ChecksOps lists what it would match, create and skip. Nothing is
   written until the member presses **Import**.

**Status shown:** connected as `<ClaimTitan user email>`, team, last refresh, claims linked, last error in plain
words ("ClaimTitan no longer accepts the saved sign-in: reconnect").

**Disconnect:** calls `POST /logout`, clears the stored token (§4), stops refresh. Imported claims stay in ChecksOps as
ordinary claims; their links are kept (the connection marked disconnected) so a reconnect to the same team re-links instead of
duplicating.

## 4. Credentials

- **The password is never stored or logged.** It is held only in memory for the one `POST /login` call. The
  request body is excluded from every log line, error and audit record. A failed login answers "ClaimTitan
  did not accept that email and password" without echoing either.
- **The token** is kept in AWS Secrets Manager, one secret per company, never in the database (owner
  2026-12-19: "Yes if that makes the most sense"): the Procore connection's pattern (`aws/functions/api/procore.mjs`, `checksops/<env>/procore-tenant/<tenant_id>`). The
  ClaimTitan secret is `checksops/<env>/claimtitan-tenant/<tenant_id>`, a SecretString with the token, the team
  id and the ClaimTitan user id. The API role gets create, describe, get and put on that prefix only, no delete,
  in its own IAM step. No read route ever returns it; only the connect, import and refresh code reads it.
  Disconnect calls `POST /logout`, then overwrites the secret's value so no token is left (the role cannot
  delete secrets).
- **401 from ClaimTitan** (token revoked or user removed) marks the connection `needs_reconnect` and stops all
  calls for it. No retry loop.
- **403** (the user's role does not allow a read) is recorded per call and shown; nothing is retried.
- The ClaimTitan email is stored (to show "connected as"); the user's other profile fields are not.

## 5. Data model (one new migration, through the guarded path)

The next free migration number at the time the PR opens.

`public.claimtitan_connections`, one row per tenant and team:

| column | notes |
|---|---|
| `id` uuid PK | |
| `tenant_id` uuid → `tenants` | |
| `team_id` bigint, `team_name` text | ClaimTitan's team |
| `ct_user_id` bigint, `ct_user_email` text | the connected ClaimTitan user |
| `status` text | `active`, `needs_reconnect`, `disconnected` |
| `refresh_cursor` timestamptz | highest ClaimTitan `updated_at` fully processed (§7) |
| `last_refresh_at`, `last_error_code`, `last_error_at` | shown on the screen |
| `notes_enabled` boolean default false | Phase B switch; unused in Phase A |
| `connected_by`, `connected_at`, `disconnected_by`, `disconnected_at`, `created_at`, `updated_at` | |
| unique `(tenant_id, team_id)` | one connection per team; a reconnect reactivates it |

No token, password or other credential column: the token is in Secrets Manager (§4).

`public.claimtitan_claim_links`, one row per ClaimTitan claim the tenant has:

| column | notes |
|---|---|
| `id` uuid PK | |
| `tenant_id`, `connection_id` | |
| `ct_claim_id` bigint | ClaimTitan's claim id |
| `claim_id` uuid → `claims` | the ChecksOps claim |
| `match_method` text | `created`, `matched_claim_number`, `manual` |
| `ct_updated_at` timestamptz | the ClaimTitan `updated_at` last applied |
| `last_synced_at` timestamptz, `stale` boolean | `stale`: ClaimTitan answered 404 for the claim (§7) |
| `linked_by` uuid | the member, for a `manual` link only |
| unique `(connection_id, ct_claim_id)`, unique `(connection_id, claim_id)` | one-to-one |

RLS: tenant members may read both tables (one SELECT policy each, the tenant form of
`12_final_select_policies.sql`); no write grant or policy. All writes go through five `checksops`-only SECURITY
DEFINER functions, which SQL 202 (`aws/workflows/sql/202_claimtitan_connections.sql`,
`ops/production-sql-202-apply.md`) creates: `aws_claimtitan_connection_save` and `_disconnect` (a member of the
company), `aws_claimtitan_connection_refresh_result` (the refresh job), `aws_claimtitan_claim_link_record` (the
import, or a member for a manual link; the claim must be the company's by SQL 173's rule) and
`aws_claimtitan_claim_link_mark_stale` (the refresh job). Audit: every connect, disconnect, import and per-claim change writes a `claim_events` row (or the
connection's own audit rows for tenant-level actions), naming ClaimTitan as the source.

## 6. Import and matching

**Which claims:** `filter[status]=active` (open claims). Closed and cancelled claims are not imported; a linked
claim that ClaimTitan closes is updated (§7).

**Matching, in order, for each ClaimTitan claim:**

1. Already linked (`claimtitan_claim_links`) → update (§6, field rules).
2. A ChecksOps claim in the same tenant (`claims.org_id`) whose claim number equals ClaimTitan's
   `claim_number`, compared ignoring case, spaces and dashes, and **exactly one** such claim → link,
   `matched_claim_number`.
3. More than one candidate, or a ClaimTitan claim with no claim number → **needs review**: listed on the
   screen, a member links it by hand (`manual`) or creates it.
4. No candidate → create a new ChecksOps claim, `created`.

**Preview first:** the first import (and any import with more than 50 new claims) is shown as matched / new /
needs review before anything is written. Refreshes after that apply automatically (§7), and anything that
lands in "needs review" waits there.

**Field mapping (ClaimTitan → ChecksOps `claims`):**

| ClaimTitan | ChecksOps |
|---|---|
| `claim_number` | `claim_number` |
| `policyholder.first_name` + `last_name` | `policyholder_name` |
| `policyholder.email`, `.phone` | `policyholder_email`, `policyholder_phone` |
| `address.street, city, state, zip` | `policyholder_address`; `state` → `state_code` |
| `insurance_company` | `insurance_company`; `insurance_company_id` when exactly one `insurance_companies` row matches the name |
| `loss_date`, `loss_type`, `loss_description` | same names (`loss_type_id` when the name matches exactly one row) |
| `estimated_loss` | `claim_amount` |
| `status` (`active`/`closed`/`canceled`) | `is_closed` |
| property `mortgage_company` (from `GET /policyholders/{id}`) | `mortgage_company_id` when exactly one `mortgage_companies` row matches the name; otherwise shown as unmatched, not created |

**Which side wins:** for the mapped fields of a linked claim, ClaimTitan is the source. A refresh overwrites a
mapped field only when ClaimTitan's value changed since the last sync (`ct_updated_at`), and records the old
and new value in `claim_events`. Unmapped ChecksOps fields are never touched. Owner decision D3 (§10).

**Partner-API checks:** a check ClaimTitan files through the partner API carries `external_claim_id`. If that
is ClaimTitan's numeric claim id and a link exists for it in the same tenant, the check is attached to the
linked ChecksOps claim. Which id ClaimTitan sends is question Q1 (§10).

## 7. Refresh (polling)

- A new EventBridge schedule, every 5 minutes, built and applied through the guarded path like the partner
  webhook schedule (`aws/production/partner-webhook-send-schedule.yaml`). It invokes the API Lambda with its
  own job name; an HTTP request can never look like that invocation (the pattern of
  `isPartnerWebhookSendInvocation`).
- Per active connection: `GET /claims?sort=-updated_at&per_page=100`, page by page, until a claim's
  `updated_at` is at or before `refresh_cursor`. Each changed claim goes through §6 matching. `GET
  /policyholders/{id}` is called only for new claims and claims whose policyholder changed.
- **Budget:** at most 20 ClaimTitan requests per connection per run (well under 60 a minute, leaving the
  user's own use of ClaimTitan room). Unfinished work continues on the next run; the cursor only advances past
  claims fully processed.
- **429:** stop this connection for this run and skip runs until `Retry-After` has passed.
- **Closed or cancelled** in ClaimTitan → `is_closed = true` on the linked claim; never deleted.
- **Deleted or no longer visible** (404 on a linked claim) → the link is marked stale and shown; the
  ChecksOps claim is kept.

## 8. Phase B: notes on check status (outline, own approval later)

- When a check on a linked claim changes status (`uploaded`, read, in review, deposited, cleared, …) and the
  connection has `notes_enabled`, a row is queued in a `claimtitan_note_outbox` (same claim/finish pattern as
  `partner_api_events`, with a dedupe key per check and status).
- The sender posts `POST /claims/{ct_claim_id}/notes` with title "ChecksOps: check <number> <status>",
  description with amount and payer, `flags: "2"` (Billing). Notes only, never comments.
- Retries 1, 5 and 30 minutes, then stops and shows the failure. 401 → `needs_reconnect`.
- If ClaimTitan's own webhook receiver already writes notes from partner-API events, Phase B is not switched
  on for that firm (question Q3).

## 9. Security and privacy

- Policyholder names, emails, phones and addresses are imported. They are the same kind of data ChecksOps
  already holds on claims and fall under `docs/WISP.md` and `docs/DATA_RETENTION.md`; no new category.
- Logs carry connection id, ClaimTitan claim ids, counts and status codes, never the token, the password or
  policyholder fields.
- Network: the API Lambda must reach `claimtitan.com` over HTTPS. Checked read-only on 2026-12-18 (V2, §10):
  it can, and no network change is needed.
- The integration can only see what the connected ClaimTitan user can see. The screen says so.

## 10. Owner decisions and open questions

Decisions (accepted by the owner as written, 2026-12-18: "Yes"):

- **D1. Connect with email and password** (exchanged once, never stored), as in §3–4. The alternative, the
  admin pasting a token they obtained themselves, is supported by the same code path if preferred.
- **D2. Preview before the first import** (§6). Alternative: import straight away.
- **D3. ClaimTitan wins on mapped fields** when they change there (§6). Alternative: never overwrite after
  the first import, only fill empty fields.
- **D4. Refresh every 5 minutes.** Shorter costs more of the user's ClaimTitan request budget.
- **D5. On disconnect, keep imported claims** as ordinary ChecksOps claims (§3).

Questions for ClaimTitan:

- **Q1.** What does ClaimTitan send as `external_claim_id` in the partner API: its numeric claim id, its claim
  number, or its `job_number`? (Decides how partner-API checks attach to linked claims.)
- **Q2.** Is `updated_at` on a claim changed when its policyholder, address or insurer changes? (Decides
  whether refresh can rely on `sort=-updated_at` alone.)
- **Q3.** Will ClaimTitan's own webhook receiver write notes from partner-API events? (Decides whether Phase
  B is needed.)

To verify before building (read-only):

- **V1.** The 2025 migration declares `claims.claim_number` `UNIQUE` across all tenants. If that still holds
  live, a ClaimTitan claim number already used by another tenant cannot be created; such claims go to "needs
  review". Repository evidence: no later migration drops it, and the tests model it as production's shape. Read
  live by SQL 202's own inspect, as the reported count `claims_claim_number_unique` (expected 1; not a
  precondition of the migration).
- **V2.** Lambda egress to `claimtitan.com` (§9). **Verified 2026-12-18, read-only:** the production and
  staging API functions run in private subnets whose route table sends `0.0.0.0/0` to an available NAT gateway,
  with a security group that allows HTTPS out to anywhere; no Network Firewall is in the path.

## 11. Delivery plan (one PR, one approval each)

1. **This design** (docs only). D1–D5 accepted 2026-12-18.
2. **Migration** SQL 202 for `claimtitan_connections` and `claimtitan_claim_links`, with tests (step 0 opened
   2026-12-19); staging read-live and apply, production inspect, pin, apply, record (`/guarded-step`).
2a. **IAM** for the per-company secrets (`checksops/<env>/claimtitan-tenant/*`: create, describe, get, put; no
   delete), staging then production, each with its own approval.
3. **API routes:** connect (login, team pick), disconnect (logout), status, preview, import, manual link.
   Mocked ClaimTitan in tests; no real ClaimTitan call in CI.
4. **Settings screen** for §3, then the API package rebuild and site upload through the guarded path.
5. **Refresh job and its schedule**, staging first, then production. Design note: `docs/CLAIMTITAN_CLAIM_REFRESH_DESIGN.md` (owner
   2026-12-21 "Start claim refresh"): no claim is created from ClaimTitan, no mortgage company work.
6. **Staging test with a real ClaimTitan account**, using a dedicated test user and team. The owner enters
   the credentials in the staging screen; they never go in chat or in the repository.
7. **Phase B**, if wanted: its own design note, migration and approval. Design note: `docs/CLAIMTITAN_PHASE_B_NOTES_DESIGN.md` (owner
   2026-12-20 "Start phase B").

## 12. Not in this design

- Writing anything to ClaimTitan in Phase A.
- Leads, tasks, files, photos, agreements, calendar, weather.
- Attaching check images or recording payments in ClaimTitan (no endpoint exists).
- Any change to the partner API or its webhooks.
