# ClaimTitan claim refresh: link claims by number, keep linked claims current (design)

Status: **R1–R6 accepted** (owner 2026-12-21: "Accept R1-R6 and merge", PR 2683). **Correction:** slice 1 needs a
migration after all, SQL 205 (§4, §9), owner: "Add SQL 205 first". Its file and tooling are in review; nothing is applied
or deployed. Each step in §9 is its own PR and its own approval. Owner 2026-12-21: "1 then 2" (production notes first, then claim
refresh), with "A claim file won't be loaded into ChecksOps from claim titan until someone uploads a check, then the
file will be created using the claim number. Hold off on mortgage company work. I do want the claim ledger in
ChecksOps to update directly from the financials inputted into claim titan will they be possible?", then "Start claim
refresh". This note refines §6–§7 of `docs/CLAIMTITAN_INTEGRATION_DESIGN.md` (the refresh job, delivery step 5) with
those three answers.

## 1. What this is, and what it is not

Today a ChecksOps claim is linked to its ClaimTitan claim only when a member presses **Import** or links it by hand
on the ClaimTitan card. Claim refresh does that on its own, and keeps a linked claim's details current:

- **Link by claim number, automatically.** When a check upload creates a claim in ChecksOps, the next refresh finds
  the ClaimTitan claim with the same claim number and links the two, so check-update notes (Phase B) start flowing
  without anyone opening the card.
- **Update mapped fields of linked claims** from ClaimTitan when they change there (owner decision D3, already
  accepted 2026-12-18): policyholder, address, insurer, loss details, closed.

It is not:

- **No claim is ever created from ClaimTitan.** A ChecksOps claim exists only once a check is uploaded for it (owner,
  2026-12-21). A ClaimTitan claim with no ChecksOps claim is listed on the card as "in ClaimTitan only" and nothing
  more. This replaces step 4 of §6 of the integration design ("No candidate → create a new ChecksOps claim").
- **No mortgage company work.** `mortgage_company_id` is not read or written, and `GET /policyholders/{id}` (the only
  call that carries the mortgage company) is not called (owner, 2026-12-21: "Hold off on mortgage company work").
- **No ledger sync, because ClaimTitan's API has no financials.** See §6.
- Nothing is written to ClaimTitan by this feature. Notes stay Phase B's job.

## 2. What ClaimTitan's API gives us

The calls Phase A already uses (`docs/CLAIMTITAN_INTEGRATION_DESIGN.md` §2), and no others:

| Call | Use here |
|---|---|
| `GET /claims?sort=-updated_at&per_page=100&page=n` (optionally `filter[status]=active`) | find what changed since the last run, and find the ClaimTitan claim for a new ChecksOps claim |
| `GET /claims/{id}` | re-read one linked claim (404 → the link is marked stale) |

Limits that shape the design: 60 requests a minute per connected user (429 with `Retry-After`), no webhooks, no
search by claim number in the documented API (question Q4, §8). Every request runs as the connected user.

## 3. The job

The refresh runs **inside the existing `claimtitan-sync` job**: the same EventBridge schedule (every 5 minutes, live
in staging and production), the same IAM-only invocation, the same Lambda. No new stack, role or policy. It has its
**own switch**, `AWS_CLAIMTITAN_REFRESH_ENABLED`, separate from the notes switch, so either can be turned off alone
(R1). Each run, notes are sent first (they are what users see), then refresh runs for each active connection.

Per active connection, at most **20 ClaimTitan requests per run** (the integration design's budget, shared with that
connection's notes):

1. **Change scan.** `GET /claims?sort=-updated_at`, page by page, until a claim's `updated_at` is at or before the
   connection's `refresh_cursor` (SQL 202). Each claim seen goes through matching (§4). The cursor moves forward only
   past claims fully processed (`aws_claimtitan_connection_refresh_result`, SQL 202).
2. **New-claim catch-up.** A claim created by a check upload may match a ClaimTitan claim that has not changed for
   months, which the change scan never reaches. So when the company has a claim with a claim number that is not
   linked and was created since the connection's last full scan, the run reads the open claims (`filter[status]=
   active`, newest first, at most 5 pages, the Import button's own read) and matches them. Otherwise this step is
   skipped, so a quiet company costs one request per run (R3).
3. **429:** stop this connection for this run; the next run starts where it left off. **401:** the connection goes to
   `needs_reconnect` (as today) and refresh stops for it until a member reconnects.

As built in slice 1 (`runClaimTitanRefresh` in `aws/functions/api/claimtitan-sync.mjs`): a connection never refreshed
reads one change page to start its cursor and then the open claims. If more than 5 pages changed since the cursor (the
refresh was off for a long time), the cursor moves to the newest claim read and the open claims are read in the same
run, rather than stalling on the same newest pages every run. `refresh_result` records `ok` (with the cursor) only when
the run did everything it set out to; a run cut short by 429, the request budget or the deadline records nothing, so
the connection comes first again and SQL 205 still asks for the catch-up. 403, other statuses and an unreachable
ClaimTitan are recorded as `error` and shown on the card.

## 4. Matching (unchanged rules, automatic)

The rules the Import button already applies (`classifyClaimTitanClaims` in `aws/functions/api/claimtitan.mjs`):

| ClaimTitan claim | Result |
|---|---|
| already linked | fields updated (§5) |
| exactly one of the company's claims has the same claim number (ignoring case, spaces, dashes), and nothing else wants it | **linked automatically**, `matched_claim_number` |
| no claim number, several matches, or the match is already linked | **needs review**: listed on the card; a member links it by hand |
| no ChecksOps claim with that number | **in ClaimTitan only**: listed, nothing created |

Auto-linking uses SQL 202's `aws_claimtitan_claim_link_record` exactly as Import does. A link made by a member
(`manual`) is never replaced by refresh.

**Correction (2026-12-21): the reads need a migration, SQL 205.** This note first said slice 1 needs none. But the
`claimtitan-sync` job runs as `checksops` with no app identity, and `checksops` is neither BYPASSRLS nor the owner of
`claims`, `claimtitan_connections` or `claimtitan_claim_links`: their RLS policies (TO `authenticated`) hide every row
from it, so the job could not list the connections, their links or the company's claims. The Import button reads them as
a signed-in member. `aws/workflows/sql/205_claimtitan_refresh_reads.sql` adds two read-only SECURITY DEFINER functions,
EXECUTE for `checksops` only, and nothing else:

- `aws_claimtitan_refresh_connections(p_limit)`: the active connections, never refreshed first, with `catch_up` true
  when the connection was never refreshed or the company has an unlinked numbered claim created since 10 minutes
  before its last refresh (step 2 of §3);
- `aws_claimtitan_refresh_candidates(p_connection_id, p_numbers)`: that connection's links and the company's claims
  whose normalized claim number is one of `p_numbers` (at most 500), the Import button's ownership rule and
  normalization.

Writing the link and the refresh outcome stay SQL 202's functions, which `checksops` can already call.

## 5. Field updates (needs a migration)

For a linked claim, when ClaimTitan's `updated_at` is later than the link's `ct_updated_at`, the mapped fields whose
value differs are overwritten and each change is written to `claim_events` (event type `claimtitan_refresh`, the
old and new value in `metadata_json`). Unmapped fields are never touched. The claim number itself never changes after linking.

Recommended fields (R4):

| ClaimTitan | ChecksOps `claims` |
|---|---|
| `policyholder.first_name` + `last_name` | `policyholder_name` |
| `address.street, city, state, zip` | `policyholder_address`; `state` → `state_code` |
| `insurance_company` | `insurance_company` (text only) |
| `loss_date`, `loss_type`, `loss_description` | same names |
| `status` closed or canceled | `is_closed = true` (never deleted) |

Left out unless the owner chooses otherwise: `estimated_loss` → `claim_amount` (it is an estimate, and `claim_amount` feeds
the outstanding totals on the dashboard; R5), policyholder email and phone (contact details used for endorsement
emails; R4), mortgage company (on hold).

The write goes through a new SECURITY DEFINER function (the next free SQL number, taken through the guarded staging
and production path), which checks that the link belongs to the connection's company, applies only the listed
fields, and writes the audit rows in the same transaction. A linked claim that answers 404 is marked stale with
SQL 202's `aws_claimtitan_claim_link_mark_stale`; the ChecksOps claim is kept.

**Correction (2026-12-22): SQL 207, with its own audit table.** Owner: "Start SQL 206 PR". 206 was already taken on
main (`206_endorsement_fewer_reminders.sql`), so the migration is SQL 207. And `claim_events` does not exist in the AWS
database: it is not among the 166 public tables copied from Supabase, and no AWS migration creates it. So
`aws/workflows/sql/207_claimtitan_claim_refresh_fields.sql` adds its own audit table,
`claimtitan_claim_field_changes` (one row per changed field: claim, connection, ClaimTitan claim id, field, old and new
value, ClaimTitan's `updated_at`, time; members read their company's rows, nobody but the owner writes them), and
`aws_claimtitan_claim_refresh_apply(connection, ClaimTitan claim id, ClaimTitan updated_at, fields)`, EXECUTE for
`checksops` only. The fields are the table above (R4, R5): `policyholder_name`, `policyholder_address`, `state_code`,
`insurance_company`, `loss_date`, `loss_type`, `loss_description`, and `is_closed` set to true only. In addition to the
rules above: an empty value never clears one, and `status` is never written, so the claims status triggers (retention,
activity, claim ops) do not act. The function answers `updated`, `unchanged`, `not_newer`, `stale`, `not_found` or
`not_owned`; the job (step 6) maps ClaimTitan's fields to these names and decides 404s as before.

## 6. The ledger from ClaimTitan financials

Not possible today. ClaimTitan's API documents no financial fields or endpoints: no payments, invoices, ledger
lines or received funds (§2; the same gap that stops recording a check as a payment in ClaimTitan, asked of
ClaimTitan on 2026-12-18). Until they add one, the ChecksOps ledger stays built from ChecksOps's own checks. If
ClaimTitan adds a read endpoint, a ledger import is its own design note: which ClaimTitan amounts map to which
ledger lines, how duplicates with uploaded checks are avoided, and who approves a difference. Question Q5 (§8).

## 7. Security and privacy

- The token is read from Secrets Manager as today; it is never logged, stored in the database or returned.
- Refresh writes only claims of the connection's own company, through the SQL 202 functions and the new one.
- No new IAM: the schedule and Lambda permissions are the ones the notes sender already has.
- The card shows the last refresh time, counts (linked, needs review, in ClaimTitan only) and the last error in
  plain words, as the integration design's §3 already describes.

## 8. Owner decisions and questions

Decisions (recommended first):

- **R1. Run refresh inside the existing `claimtitan-sync` job and schedule, with its own switch**
  `AWS_CLAIMTITAN_REFRESH_ENABLED`. Alternative: a separate job and schedule (a new stack and IAM step in each
  environment).
- **R2. Auto-link only on an exact, unique claim-number match**; everything else waits in "needs review".
  Alternative: also link when the policyholder name matches (more links, more wrong links).
- **R3. New-claim catch-up only when an unlinked claim appeared since the last full scan** (§3 step 2).
  Alternative: read all open claims every run (simpler, up to 5 more requests per run per company).
- **R4. The field list in §5** (no email, phone or claim amount). Alternative: add policyholder email and phone.
- **R5. `claim_amount` is not updated from ClaimTitan's `estimated_loss`.** Alternative: update it (D3's original
  mapping).
- **R6. Ship in two slices:** auto-linking first, field updates second (migration). Alternative: one release after the
  migration. (Slice 1 turned out to need its own read-only migration, SQL 205; see §4.)

Questions for ClaimTitan:

- **Q4.** Can `GET /claims` filter by claim number (for example `filter[claim_number]=`)? If yes, §3 step 2 becomes
  one request per new claim.
- **Q5.** Will the API expose claim financials (payments received, invoices, amounts owed)? Needed for a ledger
  import (§6).
- **Q2** (from the integration design) still applies: does `updated_at` change when the policyholder, address or
  insurer changes?

## 9. Delivery plan (one PR, one approval each)

Slice 1, auto-linking:

1. **This design** (docs only), merged as PR 2683 with R1–R6 accepted.
1a. **SQL 205** (the job's reads, §4): the file and its guarded tooling, then staging read-live and apply, production
   inspect, pin, apply with the owner's words, and the record, through `/guarded-step` (`ops/production-sql-205-apply.md`).
2. **API** (after SQL 205 is applied in that environment): the refresh step in the `claimtitan-sync` job behind `AWS_CLAIMTITAN_REFRESH_ENABLED` (off), matching
   through the existing functions, the 20-request budget, 429 and 401 handling, and the card's last-refresh line.
   Mocked ClaimTitan in tests.
3. **Staging:** API rebuild through the guarded path, the flag on, and a test: upload a check whose claim number is
   in the ClaimTitan test team, and see it linked within 5 minutes.
4. **Production:** rebuild, flag on, record.

Slice 2, field updates:

5. **Migration** (the next free SQL number after 205; SQL 207, see the §5 correction): the field-update function with its
   audit rows; staging, then production, through `/guarded-step` (`ops/production-sql-207-apply.md`).
6. **API** for §5, then staging and production as in steps 3–4.
   As built (`claimTitanRefreshFields` and the field-update step of `runClaimTitanRefresh` in
   `aws/functions/api/claimtitan-sync.mjs`): its own switch, `AWS_CLAIMTITAN_FIELD_UPDATES_ENABLED` (off unless exactly
   `true`, read only when the refresh is on). Each linked claim the change scan reads (not a stale link, not one linked
   in the same run) goes through SQL 207 with ClaimTitan's `updated_at`; the catch-up's reads only link. A value
   ClaimTitan leaves out or sends in a shape SQL 207 would refuse is left out, so the ChecksOps value stays. At most 100
   claims per connection per run, no extra ClaimTitan request; the run's summary counts SQL 207's answers, never a
   value. A claim linked in the same run keeps its fields until ClaimTitan changes it again (its link already carries
   that `updated_at`). Whether ClaimTitan's list rows carry the address, insurer and loss fields is checked in the
   staging step (question Q2).
   Staging, 2026-12-23: with the field updates switch on (configuration apply 51113500210), the owner changed a linked
   claim's address in ClaimTitan and the ChecksOps claim did not change. Nothing showed why: EventBridge Scheduler
   discards what the job returns. So each run now writes one log line, `claimTitanSyncLogLine`, an allow-list of counts
   and outcome codes: the claims the change scan read (`scanned`), SQL 207's answers (`field_updates`) and, per mapped
   field name, how many linked claims' list rows carried it (`field_keys`); never a value, claim number, id or token.
   Reading it after the next test answers Q2: `field_keys` without `policyholder_address` means the list rows do not
   carry the address; no SQL 207 answer for the claim means its `updated_at` did not move when the address changed.

## 10. Not in this design

- Creating claims from ClaimTitan; mortgage companies; ledger import; anything written to ClaimTitan.
- Partner-API checks attaching by `external_claim_id` (question Q1 of the integration design).
