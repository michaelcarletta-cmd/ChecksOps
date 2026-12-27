# JobNimbus two-way connection, on a shared CRM layer (design)

Status: **J1–J8 accepted as recommended** (owner 2026-12-27, #2763). Step 2's tester is `scripts/jobnimbus-check.mjs`; nothing
else here is built, applied or deployed. Each step in §11 is
its own reviewed PR and its own approval (CLAUDE.md, "How ChecksOps ships").

Owner request (2026-12-27): "I was hoping to Have a two way system that spoke toCRMs thru ChecksOps and vice versa",
then "Ok then let's start with JobNimbus first I can get access to it."

## 1. What this is, and what it is not

A company connects its JobNimbus account. From then on:

- **JobNimbus to ChecksOps:** a job is linked to its ChecksOps claim, the claim's details stay current, and a check
  photo on the job can be filed for review.
- **ChecksOps to JobNimbus:** the job gets a note when a check moves, and later the paperwork and the deposit details.

The connection has two parts, so the next CRM costs less:

| Part | Built | Holds |
|---|---|---|
| Shared CRM layer | once | connections, claim links, the outbox, matching, field ownership, retries |
| JobNimbus adapter | per CRM | sign-in, how to read a job, how to write a note or file |

It is not:

- **No money movement.** Nothing in a CRM can approve, deposit, release, void or pay, or change bank details or payees.
- **No change to the ClaimTitan connection.** It works on its own tables (SQL 202, 204, 205, 207) and stays there (J1).
- **Not the Zapier app.** That stays the general connection for every other app.

## 2. What JobNimbus gives us

Read 2026-12-27 from public pages. **No call has been made to JobNimbus**: every row is to be confirmed with a real account
(§9). "Reference" is JobNimbus's public API reference (documenter.getpostman.com/view/3919598/S11PpG4x).

| Need | What exists | Source |
|---|---|---|
| Sign-in | an API key the customer creates in Settings, sent as a Bearer token, shown once, limited by its access profile | developer.jobnimbus.com |
| Refusals | 401 with no header; 403 for a bad, expired or revoked key **and** for a missing permission | developer.jobnimbus.com |
| Being told of changes | an automation the customer sets up, whose Webhook action posts to one fixed address | support.jobnimbus.com |
| What that message holds | standard job and contact fields, including the JobNimbus id, status and external id; **no custom fields** | support.jobnimbus.com |
| Jobs | list with a filter, read one; create and update | reference |
| Notes | "activities", created on a parent record, read one | reference |
| Files | list, read, upload through a presigned address (15 minutes) | reference |
| Payments, invoices | create and list | third-party pages only |

Limits that shape the design:

- The webhook page describes no signature. A message is therefore **a hint, never proof** (§5).
- No published rate limit and no public sandbox were found.
- Two base addresses are in use: `https://api.jobnimbus.com` and `https://app.jobnimbus.com/api1/`.

## 3. What is already in the code

The app had a JobNimbus sync before the AWS move (`supabase/migrations/20251202172252…` to `20260416201326…`):
`profiles.jobnimbus_api_key`, `claims.jobnimbus_job_id`, a `jobnimbus_sync_queue` table, and triggers that queued claims,
notes, files and inspections.

- No code in `aws/functions` or `src` sends to JobNimbus today. `jobnimbus_api_key` appears there only on the list of
  secret columns that must never be returned.
- **Do not reuse it.** It keeps the key in the database, one per person instead of one per company, and has no
  protection against loops or duplicates.
- Whether its table and triggers exist in the AWS databases, and whether any row holds a key, is not known (V6).
  Removing what is left is its own later change.

## 4. Connecting (one per company)

**Where:** Settings → Partners, a JobNimbus card beside ClaimTitan. A member who can write the company
(`aws_can_write_tenant`, SQL 90) can connect.

1. The card recommends a dedicated access profile: read jobs, contacts and files; create activities and files. Nothing
   else.
2. The member pastes the key. ChecksOps makes one read to test it and shows the account name if JobNimbus returns one.
3. The key goes to AWS Secrets Manager, one secret per company, never the database, a log or an answer. This is the
   ClaimTitan and Procore pattern; the prefix is `checksops/<env>/crm-tenant/<tenant_id>/jobnimbus`.
4. The card shows a private webhook address and the steps to paste it into a JobNimbus automation. Without it the
   connection still works, only slower (§5).
5. **Disconnect** overwrites the stored key, stops both directions and keeps the links. The card tells the member to
   delete the key in JobNimbus too, because ChecksOps cannot.

**403 needs care.** It can mean a dead key or a missing permission. On a 403 the job repeats the connect-time read: if
that also fails, the connection becomes `needs_reconnect`; if it works, only that action is marked "not allowed" and the
card names the permission to add.

## 5. JobNimbus to ChecksOps

**A message only wakes us up.** The address holds a long random token, stored hashed. A message is accepted only for its
JobNimbus id; ChecksOps then reads that job itself with the company's key and uses only what it read. A forged message can
cause one extra read and nothing else. Messages are capped in size and rate-limited per connection, and their body is
never logged or stored.

**A slow check as a backstop.** The scheduled job also re-reads recently changed jobs, or, if JobNimbus cannot list by
change date (V3), the linked jobs of open claims in turn. A missed message is then late, not lost.

**Matching a job to a claim**, in order, always inside one company:

1. Already linked: use the link.
2. The job's claim number equals exactly one claim's number, ignoring case, spaces and dashes: link it. The member picks
   which JobNimbus field holds the insurance claim number when connecting, because it is often a custom field (J3).
3. Anything else (no number, several matches, already taken): **needs review**, listed on the card, linked by hand.

A name or address is shown to help a person choose. It never links on its own.

**Who wins (J4).** Each field has one owner, so the two systems cannot overwrite each other:

| JobNimbus owns | ChecksOps owns |
|---|---|
| customer name, property address, loss date, insurer, claim number before linking | check status, amounts, payees, signatures, deposits, fees, balances |

A refresh changes a claim only when JobNimbus's value changed since the last read. An empty value never clears one, and
every change is recorded with its old and new value, as SQL 207 does for ClaimTitan.

**Check photos (J5).** A file on a linked job is filed as a check only when a person marked it as one. How a file can be
marked (its type, its name or a folder) depends on V4. It enters the normal review like any upload. Each JobNimbus file id
is filed at most once.

## 6. ChecksOps to JobNimbus

**Notes, first.** One activity on the job per milestone per check, using the nine milestones and the wording rules
accepted for ClaimTitan (`docs/CLAIMTITAN_PHASE_B_NOTES_DESIGN.md` §4–§5): carrier, check number, amount, date, milestone.
No payee names, loan numbers, bank details, images or links. Off until a member turns it on. Nothing is back-filled.

**Paperwork, second (J6).** The deposit confirmation is attached to the job. The check image is a separate switch, off by
default, because everyone who can open the job could then see it, including the bank numbers printed on the check.

**Money details, third (J7).** Deposited, paid out, fees and remaining, as a note. Not as a JobNimbus **payment** record at
first: many companies sync JobNimbus to their bookkeeping, and a payment written by ChecksOps could be counted twice.

**Job status (J8).** Changing the job's status can set off the customer's own automations, such as texts to homeowners. Not
in the first version.

**Sending.** An outbox, as in SQL 204: the trigger queues, never sends, and never fails the check change it watches. A
scheduled job sends, retries after 1, 5 and 30 minutes, then stops and shows the failure on the card.

## 7. No loops, no duplicates

- ChecksOps never treats its own writes as news: notes and files it created are remembered by JobNimbus id and ignored on
  the way back in.
- One note per link, check, milestone and database transaction.
- If a send times out, JobNimbus may have accepted it. ChecksOps looks for its own marker on the job before it retries.

## 8. Data model (new migrations, guarded path)

Shared by every later CRM; `provider` is `jobnimbus` for now. Names and columns are settled in the migration PR.

| Table | One row per | Notable columns |
|---|---|---|
| `crm_connections` | company and CRM account | provider, status, webhook token hash, claim number field, switches, cursor, last error |
| `crm_claim_links` | linked job | connection, external id (text), claim, how it was matched, last value read, stale |
| `crm_outbox` | item to send | link, check, kind, milestone, dedupe key, status, attempts, external id once sent |
| `crm_claim_field_changes` | changed field | claim, field, old value, new value, time |

Row level security on; members read only their company's rows; all writes go through `checksops`-only functions; no
credential column anywhere. A connection, link, claim and check must all belong to the same company, checked in the
database.

## 9. To confirm with a real JobNimbus account

All of these use one pretend job in the owner's test account, and no customer data.

- **V1.** The key works, and which base address each call needs.
- **V2.** Creating and listing activities and files with the narrow access profile.
- **V3.** Whether jobs can be listed by last change.
- **V4.** How a file's type or name is stored, and whether it can be downloaded with the key.
- **V5.** What an automation's webhook message looks like, and whether it is retried.
- **V6.** (ours, read-only) Whether the old JobNimbus table, triggers and keys exist on staging and production.
- **V7.** How a custom claim number field appears when a job is read.
- **V8.** Rate limits, and whether our key counts toward the plan's limit on integrations.

V1 to V4 and V7 are answered by the GitHub workflow **JobNimbus check (one practice job)**
(`.github/workflows/jobnimbus-check.yml`). It touches only a job whose name starts with "ChecksOps Test" and prints
answers, not data. Its key is a test key kept as the repository secret `JOBNIMBUS_TEST_API_KEY`, deleted in both places once
the checks are done. Later the owner enters a key in the staging screen. A key never goes in chat, a PR or a file.

## 10. Decisions for the owner

| | Question | Recommended |
|---|---|---|
| **J1** | One shared CRM layer, or JobNimbus only? | Shared, with ClaimTitan left as it is |
| **J2** | Create a ChecksOps claim for every job? | No. Link when a check arrives, as decided for ClaimTitan |
| **J3** | Link automatically on an exact claim number? | Yes. Everything else is linked by hand |
| **J4** | Who wins on claim details? | JobNimbus on customer details, ChecksOps on checks and money |
| **J5** | File check photos from JobNimbus? | Yes, only files a person marked as a check |
| **J6** | Attach paperwork to the job? | Deposit confirmation yes; check image off by default |
| **J7** | Write deposits as JobNimbus payments? | Not at first. A note |
| **J8** | Change the job's status? | Not at first |

## 11. Delivery plan (one PR, one approval each)

1. **This design** (docs only).
2. **Test account check:** V1–V4 and V7 with the workflow in §9, V8 as far as JobNimbus's answers state it, V5 with a test
   automation, and V6 read-only. Correct this design with what is found.
3. **Migration:** `crm_connections` and `crm_claim_links`, with tests; staging, then production.
4. **IAM** for the secret prefix (create, describe, get, put; no delete); staging, then production.
5. **API and card:** connect, disconnect, status, link by hand.
6. **Notes to JobNimbus:** outbox migration, sender, schedule, switch. *First version a customer can use.*
7. **Job changes to ChecksOps:** webhook address, refresh job, field changes.
8. **Check photos in.**
9. **Paperwork and money details out.**

Steps 3 to 6 are the smallest useful version. Production waits for a staging test on the real test account.

## 12. Not in this design

- ClaimWizard. Its Zapier app offers client and contact events and lead creation, not claim updates; it needs access from
  ClaimWizard and would be a second adapter on this layer.
- Moving ClaimTitan onto the shared layer.
- Creating jobs or contacts in JobNimbus, estimates, work orders, material orders, tasks and calendar.
- Any change to the partner API, its events or the Zapier app.
