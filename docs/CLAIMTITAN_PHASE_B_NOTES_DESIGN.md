# ClaimTitan Phase B: check updates as notes on the ClaimTitan claim (design)

Status: **design accepted 2026-12-20** (owner: "accept B1–B6 as recommended and merge PR 2646"; PR 2646). Step 2's
migration is SQL 204 (`aws/workflows/sql/204_claimtitan_note_outbox.sql`, runbook `ops/production-sql-204-apply.md`):
applied in staging and production (record PR 2657). Step 3, the API (`set_notes`, the status notes summary, the
`claimtitan-sync` job in `aws/functions/api/claimtitan-sync.mjs` and its `/scheduled/claimtitan-sync` path), is built,
off by default (`AWS_CLAIMTITAN_SYNC_ENABLED`), planning only: not deployed anywhere (PR 2658). Step 4, the card's
switch and §3's status lines (`src/components/settings/ClaimTitanConnectionCard.tsx`), is built, not deployed; the card
shows the switch only where the API reports notes. A note queued while the sender is not scheduled waits and is sent
once it runs (SQL 204 sets no age limit; each note states the day the check moved). Nothing else here is built,
applied or deployed. Each step in §10 is its own PR
and its own approval. Owner 2026-12-20: "Start phase B", after the outline in
`docs/CLAIMTITAN_INTEGRATION_DESIGN.md` §8 (Phase B, "own design note, migration and approval", §11 step 7).

## 1. What this is, and what it is not

When a check on a **linked** claim reaches a milestone in ChecksOps (received, signatures requested, approved for
deposit, deposited, funds released, or a problem such as a reissue request), ChecksOps writes one short **internal
note** on the matching ClaimTitan claim. A ClaimTitan user then sees where the money is without opening ChecksOps.

- **Off by default, switched on per company** (per ClaimTitan connection), by a member of that company.
- **Notes only.** Never comments (they run ClaimTitan workflows, mention teammates and can email the client portal),
  never a claim status change, never a delete.
- **ChecksOps stays the books.** The check, its signatures, deposit and audit trail live in ChecksOps as today.
  Recording the check as a **payment** in ClaimTitan's own ledger, or attaching the check image, is still not
  possible: ClaimTitan's API has no endpoint for either (requested 2026-12-18). This design does not depend on them.
- Works for every check on a linked claim, however it arrived: uploaded in ChecksOps, filed by the partner API, or
  imported.

## 2. What ClaimTitan's API gives us

`POST /claims/{id}/notes` with `{title, description, flags: "2"}` (2 = Billing), as the connected ClaimTitan user,
with the `X-ClaimTitan-Team-Id` header and the token already kept in Secrets Manager
(`checksops/<env>/claimtitan-tenant/<tenant_id>`, Phase A §4). Same limits as Phase A: 60 requests a minute per
ClaimTitan user (shared with that user's own use of ClaimTitan and with import), 429 with `Retry-After`, tokens do
not expire. The connected user needs note permission in ClaimTitan; the Phase A screen already recommends a
dedicated user with "note access only if Phase B is wanted".

No IAM change: the API role already has get on the secret prefix (#2628, #2630).

## 3. User flow

**Where:** the ClaimTitan card (Settings → Partners), under the connection.

1. A new switch: **Post check updates to ClaimTitan as notes**, off. Next to it, plain words: "ChecksOps adds an
   internal Billing note to the ClaimTitan claim when a check on a linked claim moves (received, signatures requested,
   approved, deposited). Notes are written as `<ClaimTitan user email>`. Turn this off if ClaimTitan already shows
   these updates."
2. A member turns it on. From then on, milestones are noted. **Nothing is back-filled** (B5): checks that moved
   before the switch was turned on get no notes for those earlier moves.
3. The card shows: notes sent in the last 7 days, the last note's time, and the last failure in plain words
   ("ClaimTitan did not allow the connected user to add notes: give that user note access, then turn notes off and on").
4. Turning it off stops new notes at once; notes already queued are dropped (closed as `switched_off`), not sent.
5. Disconnect, or `needs_reconnect` (a 401), stops sending the same way.

## 4. Which moves make a note (B1)

The trigger watches `check_intake_items` for checks whose `claim_id` has a link in an **active** connection with
**notes on**. One note per milestone per check:

| Milestone | When (column moves to) | Note title |
|---|---|---|
| Received | a check is created with a linked `claim_id`, or its `claim_id` becomes a linked claim | `ChecksOps: check <number> received` |
| Signatures requested | `status` → `endorsements_in_progress` | `ChecksOps: check <number> out for signatures` |
| Approved for deposit | `status` → `approved_for_deposit` | `ChecksOps: check <number> approved for deposit` |
| Branch deposit needed | `status` → `branch_deposit_required` | `ChecksOps: check <number> needs a branch deposit` |
| Loss draft | `status` → `loss_draft_required` | `ChecksOps: check <number> needs the mortgage company (loss draft)` |
| Reissue requested | `status` → `reissue_requested` | `ChecksOps: check <number> reissue requested` |
| Voided | `status` → `voided` | `ChecksOps: check <number> voided` |
| Deposited | `status` → `deposited`, or `check_stage` → `deposited` | `ChecksOps: check <number> deposited` |
| Funds released | `check_stage` → `funds_released` | `ChecksOps: check <number> funds released` |

Not noted: reading, `needs_review` and other in-office steps (they are noise to a ClaimTitan user and often flip back).
A move back and forth makes a note each time it reaches a milestone again, at most once per milestone per check per
transaction and link (dedupe key `<link id>:<check id>:<milestone>:<transaction id>`; SQL 204). When `<number>` is unknown (not read yet) the
title says `a check for $<amount>`, and when both are unknown, `a check`.

## 5. What a note says (B2)

```
title:       ChecksOps: check 10482 deposited
description: State Farm check 10482 for $12,450.00, dated 2026-12-02.
             Deposited 2026-12-20 in ChecksOps.
             (Automatic note from ChecksOps. Questions: ask your office's ChecksOps users.)
flags:       "2"   (Billing)
```

In: carrier (payer) name, check number, amount, check date, the milestone and its date. **Not in:** payee names,
mortgage loan numbers, bank or deposit account details, images, links, signer emails or anything about who signed.
The text is built from the check row at send time (so a check read after it was received still shows its number),
capped at 1,000 characters, and plain text only.

## 6. Data model (one new migration, through the guarded path)

The next free migration number when the PR opens (204 at the time of writing). It does not change SQL 202's or
SQL 187's objects except where stated.

`public.claimtitan_note_outbox`, one row per note to send:

| column | notes |
|---|---|
| `id` uuid PK | |
| `tenant_id`, `connection_id` → `claimtitan_connections` | |
| `link_id` → `claimtitan_claim_links`, `ct_claim_id` bigint | where the note goes |
| `check_id` → `check_intake_items` (ON DELETE CASCADE) | |
| `milestone` text | one of §4's, checked |
| `dedupe_key` text unique | §4 |
| `status` text | `pending`, `sending`, `sent`, `failed`, `switched_off`, `stale_link` |
| `attempts` int, `next_attempt_at`, `claimed_at`, `sent_at`, `finished_at` | |
| `last_status_code` int, `last_error` text (500 chars) | never a token or a response body |
| `ct_note_id` bigint | ClaimTitan's id for the note, when it answers with one |
| `created_at` | |

RLS on; tenant members may read their company's rows (for the card's counts); no write grant or policy.

Functions (all `checksops`-only, SECURITY DEFINER, `SET search_path = public`, `SET row_security = off`):

- `aws_claimtitan_connection_set_notes(p_tenant_id uuid, p_connection_id uuid, p_enabled boolean, p_user_id uuid)`
  (as built in SQL 204): a member of the company (`p_user_id` is `auth.uid()`, `aws_can_write_tenant`) turns notes on
  or off for a connection that is not disconnected; off closes the connection's `pending` rows as `switched_off`. SQL
  202 has no audit table, so the switch is recorded on the connection (`notes_enabled`, `updated_at`); as built, the API does
  not log who changed it (the ClaimTitan module writes no logs at all, a tested rule), so who turned notes on or off is
  not recorded anywhere yet; recording it needs an audit column or table, a later migration.
- `aws_claimtitan_on_check_change()`, a trigger function on `check_intake_items` AFTER INSERT OR UPDATE OF `status`,
  `check_stage`, `claim_id`: queues §4's milestones. Like SQL 187's trigger it **never fails the change it watches**
  (any error is a WARNING `sql204_claimtitan_note_failed` and nothing is queued). It reads the check, the link and the
  connection and writes only the outbox; its own EXECUTE is the owner's only.
- `aws_claimtitan_notes_claim(p_limit int)`: the sender takes due rows (`FOR UPDATE SKIP LOCKED`), at most 20 per
  connection per run; rows whose connection is no longer active with notes on are closed `switched_off`, rows whose
  link is `stale` are closed `stale_link`. Returns the row with the check fields §5 needs.
- `aws_claimtitan_note_finish(p_id uuid, p_sent boolean, p_status_code int, p_error text, p_ct_note_id bigint,
  p_retry_after_seconds int)`: records the outcome; 401 `switched_off`, 403 `failed`, 404 `stale_link`, 429 back to
  `pending` after Retry-After (60 to 3600 seconds, not counted); otherwise retries at 1, 5 and 30 minutes, then
  `failed`.

The migration grants nothing to tenants beyond the SELECT policy, and the trigger is the only new object on
`check_intake_items`.

## 7. Sending

- A scheduled job, **`claimtitan-sync`**, invoked by its own EventBridge schedule every 5 minutes (B4), through the
  same direct-invocation pattern as `partner-webhook-send` (`/scheduled/claimtitan-sync`; an HTTP request can never
  look like the invocation). Phase A's refresh job (§7 of the Phase A design, not built yet) will run in the same job
  later, so there is one ClaimTitan schedule, not two.
- Per run: claim due notes, group by connection, read that connection's secret once, `POST /claims/{id}/notes`,
  finish each row. HTTP timeout 8 s (as Phase A).
- **401** → the connection is marked `needs_reconnect` (SQL 202's `aws_claimtitan_connection_refresh_result`), its
  rows closed `switched_off`; the card shows "reconnect". No retry loop.
- **403** → `failed` at once with "the connected ClaimTitan user cannot add notes"; shown on the card.
- **404** → the link is marked stale (`aws_claimtitan_claim_link_mark_stale`), the row closed `stale_link`.
- **429** → stop this connection for this run; rows stay `pending` with `next_attempt_at` at `Retry-After`.
- **5xx, timeout** → retried at 1, 5, 30 minutes, then `failed`.
- Logs carry the row id, status code and error code only: never the token, the note text or ClaimTitan's response
  body.

## 8. Security and privacy

- The token is read only by the sender (and Phase A's routes); never returned, logged or stored outside Secrets
  Manager.
- Note text is limited to §5's fields; the content is visible to the ClaimTitan team's users, like any internal note.
- A company's notes go only to its own connection's team, and only to ClaimTitan claims linked to that company's
  claims (the link and the check must share the tenant; the trigger checks both).
- The switch is per connection (recorded on the connection, and in the API's log of who changed it); turning it off is
  immediate.

## 9. Owner decisions

- **B1. Which moves make a note:** §4's nine milestones. Alternative: every `status` change (noisier).
- **B2. What a note says:** §5 (carrier, number, amount, date, milestone; no payee names, loan numbers, bank details,
  images or links). Alternative: add payee names.
- **B3. Who can turn it on:** any member who can write the company (the same rule as connect), off by default.
  There is no admin-only tier to check.
- **B4. Schedule:** one `claimtitan-sync` job every 5 minutes, which Phase A's refresh will share. Alternative: every
  minute (notes sooner, more invocations).
- **B5. No back-fill** when notes are turned on. Alternative: one "current status" note per linked check at switch-on.
- **B6. Note type Billing (`flags: "2"`).** Alternative: another ClaimTitan note flag, if ClaimTitan prefers one.

Still open with ClaimTitan: **Q3** (will their own webhook receiver write notes from partner-API events?). The switch
being off by default and per company covers it: a company whose ClaimTitan already shows these updates leaves it off.

## 10. Delivery plan (one PR, one approval each)

1. **This design** (docs only).
2. **Migration** (§6) with tests (pg tests for the trigger's milestones, dedupe, tenant checks and that a failing
   enqueue never fails the check update); staging read-live and apply, production inspect, pin, apply, record
   (`/guarded-step`).
3. **API:** the `set_notes` action on the `claimtitan-connection` route, the `claimtitan-sync` job module and its
   `/scheduled/` path, note text builder; mocked ClaimTitan in tests, no real call in CI.
4. **Settings card:** the switch and §3's status lines.
5. **Rebuilds:** API package and site, staging then production, through the guarded path, each with its own approval.
6. **Schedule** `claimtitan-sync`, staging then production, like the partner webhook schedule (its own tooling PR if
   needed, the scheduler role's invoke permission checked first), each with its own approval.
7. **Staging test with the real ClaimTitan test team:** turn notes on, move a check on a linked claim through a
   milestone, see the note in ClaimTitan, turn notes off.

## 11. Not in this design

- Recording payments or attaching images in ClaimTitan (no endpoint).
- Phase A's refresh job (its own step; it will share §7's job).
- Comments, claim status changes, deletes, or any other write to ClaimTitan.
- Any change to the partner API, its events or its webhooks.
