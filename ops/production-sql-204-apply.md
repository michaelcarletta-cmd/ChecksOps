# Production SQL 204 (ClaimTitan note outbox)

| key | file | what it does |
|---|---|---|
| `sql204` | `aws/workflows/sql/204_claimtitan_note_outbox.sql` (sha256 `54c8a0eb1002af29d85396f8cf3542a7425af5bcc4f6b4f1389c64588f5cbada`, authored by `37919ca5d`) | Refuses without its prerequisites (`55000 sql204_prerequisite_missing`), unless the applying login can read `check_intake_items`, `claimtitan_connections` and `claimtitan_claim_links` past row security (`55000 sql204_definer_cannot_read`), or when a `claimtitan_note_outbox` table with other columns exists (`55000 sql204_unexpected_table`); then creates the table with one tenant SELECT policy, one trigger on `check_intake_items`, and four SECURITY DEFINER functions, three with EXECUTE for `checksops` only and the trigger function for the owner only. |

**Why.** Owner 2026-12-20: "Start phase B", the design `docs/CLAIMTITAN_PHASE_B_NOTES_DESIGN.md` (PR 2646, "accept
B1–B6 as recommended and merge PR 2646"), then "Start the migration PR". Step 2 of that design's delivery plan: when a
check on a ClaimTitan-linked claim reaches a milestone, ChecksOps posts a short note on the ClaimTitan claim. The API
needs a place where each note waits to be sent and its outcome, the per-connection switch, and the trigger that queues
the note. Nothing records that today.

**What it does.**
- A new table `public.claimtitan_note_outbox`, one row per note to send: `tenant_id`; `connection_id` (foreign key to
  `claimtitan_connections(id)`); `link_id` (foreign key to `claimtitan_claim_links(id)` ON DELETE CASCADE);
  `ct_claim_id` (bigint > 0); `check_id` (foreign key to `check_intake_items(id)` ON DELETE CASCADE); `milestone`
  (decision B1: `received`, `signatures_requested`, `approved_for_deposit`, `branch_deposit_required`, `loss_draft`,
  `reissue_requested`, `voided`, `deposited`, `funds_released`); `dedupe_key`
  (`<link id>:<check id>:<milestone>:<transaction id>`, unique); `status` (`pending`, `sending`, `sent`, `failed`,
  `switched_off`, `stale_link`); `attempts` (0-4); `next_attempt_at`; `claimed_at`, `sent_at`, `finished_at`;
  `last_status_code` (100-599); `last_error` (1-500 characters, never a token or a response body); `ct_note_id`
  (ClaimTitan's id for the note); `created_at`. A partial index of due rows for the sender and an index on
  `(connection_id, created_at)`. **No token, note text or response body is stored.**
- RLS on (not forced). One SELECT policy TO `authenticated`, exactly the tenant-scoped form of
  `aws/rls/sql/12_final_select_policies.sql`: `aws_is_cross_tenant_reader() OR aws_can_access_tenant(tenant_id)`. No
  INSERT, UPDATE or DELETE policy. Every non-owner grant revoked (default privileges included), then SELECT for
  `checksops` and `authenticated` only.
- Four functions (plpgsql, VOLATILE, SECURITY DEFINER, `search_path = public`, `row_security = off`, owned by the
  applying login; EXECUTE revoked from PUBLIC, `anon`, `authenticated` and `service_role`):
  - `aws_claimtitan_connection_set_notes(p_tenant_id uuid, p_connection_id uuid, p_enabled boolean, p_user_id uuid)`
    returns boolean (EXECUTE `checksops`): a member (`p_user_id` is `auth.uid()` and a member of the company by SQL
    90's `aws_can_write_tenant`, else `42501 claimtitan_forbidden`; `p_enabled` NULL is `22023 claimtitan_invalid`)
    turns notes on or off for one of the company's connections that is not disconnected (decision B3; off by default,
    SQL 202's `notes_enabled false`). Off closes that connection's pending notes as `switched_off`. Returns whether such
    a connection was found.
  - `aws_claimtitan_on_check_change()` returns trigger (EXECUTE the owner only), run by the new trigger
    `aws_claimtitan_note_check_change AFTER INSERT OR UPDATE OF status, check_stage, claim_id ON
    public.check_intake_items FOR EACH ROW`. For a check whose `claim_id` has a link (not stale) in an active
    connection of the check's own company with notes on, it queues one row per link, check, milestone and transaction
    (ON CONFLICT DO NOTHING): `received` when the check is created with that claim or moved to it; `status` to
    `endorsements_in_progress` (`signatures_requested`), `approved_for_deposit`, `branch_deposit_required`,
    `loss_draft_required` (`loss_draft`), `reissue_requested`, `voided` or `deposited`; `check_stage` to `deposited`
    or `funds_released`. It never fails the change it watches: any error is a WARNING `sql204_claimtitan_note_failed`
    and nothing is queued (the pattern of SQL 187's `aws_partner_api_on_check_change`). Nothing is back-filled
    (decision B5).
  - `aws_claimtitan_notes_claim(p_limit integer)` returns a table (EXECUTE `checksops`): the sender takes up to
    `p_limit` (1-100) due notes, at most 20 per connection (FOR UPDATE SKIP LOCKED), with `carrier_name`,
    `check_number`, `amount`, `issue_date` and the connection's `team_id`. First it closes pending notes of a connection
    no longer active with notes on (`switched_off`) or of a stale link (`stale_link`), and notes left `sending` after
    their fourth attempt (`failed`).
  - `aws_claimtitan_note_finish(p_id uuid, p_sent boolean, p_status_code integer, p_error text, p_ct_note_id bigint,
    p_retry_after_seconds integer)` returns the status (EXECUTE `checksops`): `sent`; 401 `switched_off`; 403
    `failed`; 404 `stale_link`; 429 back to `pending` after Retry-After (60-3600 seconds), the attempt not counted;
    anything else retried at 1, 5 and 30 minutes, then `failed`.
- Idempotent: `CREATE TABLE` / `INDEX IF NOT EXISTS`, `DROP POLICY IF EXISTS` before `CREATE POLICY`, the ACL reset,
  `CREATE OR REPLACE FUNCTION`, `DROP TRIGGER IF EXISTS` before `CREATE TRIGGER`; when everything is already in place it
  notices `sql204_already_current`.

**Not changed:** no existing table, column, constraint, index, policy, grant, function or row. The only change to an
existing table is the new trigger on `check_intake_items` (and the foreign keys' internal referential triggers on
`check_intake_items`, `claimtitan_connections` and `claimtitan_claim_links`). SQL 187's trigger
`aws_partner_api_check_change` and SQL 202's tables and functions are not touched. Nothing sends a note until the
sender exists: the `claimtitan-sync` job and its schedule (decision B4), the API action behind the switch and the
settings switch are later, separate changes, each after this pin is applied. Until a member turns notes on, the trigger
queues nothing. No API, Lambda or SPA change is part of this pin.

**Status:** applied in staging (wave 96, 2026-12-20, apply run 50633411233); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `a8395d2b-9f17-4d2a-8b2d-d98b0889fbe0`, 2026-12-20) by the owner-approved pin change; applied to production (2026-12-20); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-20).** Run 50624404474 (main `eac6aff5`, after executor inspect run 50597947202, which read
the live executor `Z0kdFlzpeabPnTXI7ZJ7pwv5U32a+fGYPg8TS4fyTqM=` without main's package (it adds only
`sql/204_claimtitan_note_outbox.sql` and supersedes the three release-engine modules, no collisions), and executor deploy
run 50598746135 (main `e118d549`), which left it at `GSDBM0/LnXdBRSQ8vPuw4bGaXwKKfHtU3bYxh0EOrJg=`, under the owner's
"Yes" to the executor deploy and read-live; deploy run 50598670049 was refused before any change for a missing input):
`already_applied` false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, `predecessors` `{}`. Live
`7e9937bd39570660f83d8d3178256f9a3f0f88e861d13188c417197baecb4cba`, equal to the derived absent pre-state (below); intended
`18eeae91127e0d568a8ccf4c010e92eede3c80f3a5b2da59db8b707dbbc66e71`. Read-live run 50601457426 was refused before reading
(`UNRELATED_MUTATION`: the staging database was stopped for the night); the owner's "Yes" to running it again once
staging was back on covered run 50624404474. Recorded in the staging pin (`expected_live_definition_sha256`,
`execute: true`, wave 96) on the owner's approval of this pin PR ("Yes" to opening the staging pin PR; recorded with
wave 96 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run after this pin is merged and
the executor is redeployed carrying it. The production pin stays pending; production has not been read for SQL 204.

**Staging apply (2026-12-20).** After the staging pin change (#2650, merged to main as `bbe6a74e`), inspect run
50632146978 and deploy run 50632524220 (main `bbe6a74e`) redeployed the executor carrying it (CodeSha256
`GSDBM0/LnXdBRSQ8vPuw4bGaXwKKfHtU3bYxh0EOrJg=` before, `DjnLpq9vLmNIyloBJlU6vHhYk8FtLUn8CBjtRvgY8dc=` after), and read-live
run 50632998857 (main `994e7f54`) read `7e9937bd…` again (`apply_preconditions_met` true). Apply run 50633411233 applied
SQL 204 in staging (wave 96, pin commit `6894f659`, expected `7e9937bd…`, under the owner's "Yes" to "update the staging
executor, apply SQL 204 to staging and then read it again"): result `applied`, before `7e9937bd…`, after `18eeae91…` (the
pin's intended; the table, its policy, the trigger and the four functions intended). Read-live run 50633751437 then read
the intended `18eeae91…` (`already_applied` true, `precondition_failures` `[]`). This is the production pin's staging
acceptance; production's pre-state is read by the production inspect.

**Production inspect (2026-12-20).** Read-only `--inspect`
(`node scripts/deployment-guard/sql204-claimtitan-note-outbox-production-apply.mjs --inspect`) through SSM
`a8395d2b-9f17-4d2a-8b2d-d98b0889fbe0` (AWS-RunShellScript, 14:17:43Z-14:17:48Z, Success) on `i-0c35557c4e5385406`
(under the owner's "Yes" to "Should I run the read-only SQL 204 production inspect?"; the runner was started from
stopped for it, SSM Online by 14:17:25Z, and read as stopped again at 14:18:24Z), main `994e7f54` (tarball sha256
`9f3d3de8bf0b355d9470c2a49f5d1860c129aaabc79ab68124f1bf65a1da63de`, checked by `sha256sum -c` on the runner,
`SOURCE_COMMIT` matched, staged by transfer run 50636113162): exit 0, `ok` true, `read_only` true, `source_ok` true,
`pin_execute` false, connected as `checksops_admin`, `already_applied` false, `missing_dependencies` `[]`,
`prerequisites_missing` `[]`, `predecessors` `{}`, `precondition_failures` `[]`; the table, its policy, the trigger and
the four functions absent (`acl` `[]`), `check_intake_items`, `claimtitan_connections` and `claimtitan_claim_links`
writable by the definer. Live `7e9937bd39570660f83d8d3178256f9a3f0f88e861d13188c417197baecb4cba`, the derived absent
pre-state and staging's pre-state. The one-shot's `--phase inspect` reads only an execute-authorized pin, so the pre-pin
read is the tool's own `--inspect`, as for SQL 193 to SQL 203. Recorded in the production pin (`production_inspect`,
`expected_live_definition_sha256`, `staging_acceptance`, `execute: true`) by the owner-approved pin change.

**Production apply (2026-12-20).** After the pin change (#2653, merged to main as `1ba534d9`), transfer run 50647105600
(`sql53-temporary-transfer.yml`) staged main `1ba534d9` (tarball sha256
`658f67f6a0223e548639e37b0c55d51af1b40861e5a7b212ff9510b1bd007ebd`, checked by `sha256sum -c` on the runner;
`SOURCE_COMMIT` matched). The owner's words for the run: "Yes", the reply to "Should I run the SQL 204 production apply:
copy the code to the runner, run the read-only inspect, then apply it using your exact words as the approval?" (passed
verbatim as the approval statement, `--approval-scope sql204`, workstream `prod-sql204-claimtitan-note-outbox-20261220`).
Runner `i-0c35557c4e5385406`: started from stopped for the run (SSM Online 16:00:22Z), stopped afterwards (read as stopped
at 16:06:40Z).

One-shot `--phase inspect` (SSM `7e186565-189b-4e07-a3b4-858440086c1d`, 16:01:18Z to 16:01:29Z, read-only, EXIT=0): steps
pin, source, inspect and contracts ok; live `7e9937bd…` (`live_matches_expected` true, `already_applied` false,
`precondition_failures` `[]`); its output, 6065 bytes, sha256
`a5b2cce15cec0d71877a3a579bdeb5d97498341959a6758d4b80f5e439d395ed`, was returned in the command's stdout.

One-shot `--phase apply` (SSM `844d1678-f54b-43c0-b341-4f1bce15b29d`, 2026-12-20T16:05:09Z to 16:05:22Z, Success, EXIT=0,
run `5c920a30-4ea9-4fef-bfca-4ba3d2af5d56`, one_use_id `sql204-prod-5b3fb833-5200-41c0-9309-06fcfa5a093b`): all 11 steps ok;
its inspect step read live `7e9937bd…` (`live_matches_expected` true, `precondition_failures` `[]`); contracts
claim-ledger (4/4), tenant-isolation (6/6) and financial-write-protections (45/45) ok; receipt `7e9937bd…` →
`18eeae91127e0d568a8ccf4c010e92eede3c80f3a5b2da59db8b707dbbc66e71` (intended), result `applied`; post-apply inspect
`already_applied` true, `precondition_failures` `[]`, `claimtitan_note_outbox` (RLS on, one policy), the trigger
`aws_claimtitan_note_check_change` and the four functions intended (`aws_claimtitan_on_check_change()` owner-only; the
other three EXECUTE `checksops` and the owner); `manifest_sha256` `7de56048…`, `manifest_deleted` true.

The apply printed `sha256sum -c` OK and `EXIT=0`, then the one-shot's output gzip-compressed and base64-encoded, so the
SSM output's 24,000-character limit could not cut it. Decoded, it is 28488 bytes of JSON, sha256
`a8ed4b0c5f086f9344a3614b5268b01807361ae540a093a3066e52b2c9b37c49` (top-level `ok` true, `errors` `[]`). The pin's
`applied` is `details.applied` unchanged (sha256 `0a755e7f9ae84db4070300a61f61262b59fff97010ff1d7cdf3f7fbf12853084` of its
compact JSON), with `source_staged_by`, the SSM command ids (inspect `7e186565`, apply `844d1678`), `steps`,
`manifest_sha256`, `manifest_deleted`, `migration_source_sha256` and an `operator_note` added. `execute` is false again.
The apply wrote no row. Notes stay off for every connection until the switch is turned on, and nothing sends a note yet:
the sender and the member switch route are later, separate changes. Not verified: the owner had not reported a
production acceptance when this was recorded, and no outbox row or trigger firing since the apply was read.

## Order

No predecessor in the release engine. The file needs SQL 202's `claimtitan_connections` and `claimtitan_claim_links`
(applied in both environments on 2026-12-19), SQL 90's `aws_can_write_tenant(uuid)` and the AWS RLS helpers
`aws_can_access_tenant(uuid)` and `aws_is_cross_tenant_reader()` as prerequisites, and refuses with
`sql204_prerequisite_missing` without them.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql204` in
`release-sql-specs.mjs`). Intended `18eeae91127e0d568a8ccf4c010e92eede3c80f3a5b2da59db8b707dbbc66e71`:

```
release sql204 v1
function public.aws_claimtitan_connection_set_notes(uuid, uuid, boolean, uuid): lang=plpgsql vol=v parallel=u secdef=true result=boolean config=row_security=off;search_path=public prosrc=fef8c368d411611cb15b274c489aa243768f31533f699105848351255c19ae97 acl=checksops EXECUTE;owner EXECUTE
function public.aws_claimtitan_on_check_change(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=bc9f1d19990e6d1a0b87b65eaa42f8e3fd63aaba52474c8228e081a439941421 acl=owner EXECUTE
function public.aws_claimtitan_notes_claim(integer): lang=plpgsql vol=v parallel=u secdef=true result=TABLE(note_id uuid, tenant_id uuid, connection_id uuid, team_id bigint, ct_claim_id bigint, check_id uuid, milestone text, attempt integer, queued_at timestamp with time zone, carrier_name text, check_number text, amount numeric, issue_date date) config=row_security=off;search_path=public prosrc=fbc41ea8a349afbce0c3054b05cee6cb0e9086f763b2da99c295688caaeb5b23 acl=checksops EXECUTE;owner EXECUTE
function public.aws_claimtitan_note_finish(uuid, boolean, integer, text, bigint, integer): lang=plpgsql vol=v parallel=u secdef=true result=text config=row_security=off;search_path=public prosrc=b1847bb670ce42275979d5d993979e74ba3da8ed7799ab53b8ef829877004b0c acl=checksops EXECUTE;owner EXECUTE
policy public.claimtitan_note_outbox aws_select_claimtitan_note_outbox: cmd=SELECT permissive=true roles=authenticated qual=c59d102e8d4c01d657b473808a93f48932923975af10092a79d92ee85e88565c with_check=-
table public.claimtitan_note_outbox: kind=r rls=true forced=false
table public.claimtitan_note_outbox column id: uuid notnull=true default=eea9a3e7c2abe43835e2a6fdf92a7d1e6f145ad6dfbfd243fc5d395e5b390a33 acl=
table public.claimtitan_note_outbox column tenant_id: uuid notnull=true default=- acl=
table public.claimtitan_note_outbox column connection_id: uuid notnull=true default=- acl=
table public.claimtitan_note_outbox column link_id: uuid notnull=true default=- acl=
table public.claimtitan_note_outbox column ct_claim_id: bigint notnull=true default=- acl=
table public.claimtitan_note_outbox column check_id: uuid notnull=true default=- acl=
table public.claimtitan_note_outbox column milestone: text notnull=true default=- acl=
table public.claimtitan_note_outbox column dedupe_key: text notnull=true default=- acl=
table public.claimtitan_note_outbox column status: text notnull=true default=a89df8d14a00b7bd2ead7e86414dcd5232bff306786856171b38584e153bb73f acl=
table public.claimtitan_note_outbox column attempts: integer notnull=true default=5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9 acl=
table public.claimtitan_note_outbox column next_attempt_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.claimtitan_note_outbox column claimed_at: timestamp with time zone notnull=false default=- acl=
table public.claimtitan_note_outbox column sent_at: timestamp with time zone notnull=false default=- acl=
table public.claimtitan_note_outbox column finished_at: timestamp with time zone notnull=false default=- acl=
table public.claimtitan_note_outbox column last_status_code: integer notnull=false default=- acl=
table public.claimtitan_note_outbox column last_error: text notnull=false default=- acl=
table public.claimtitan_note_outbox column ct_note_id: bigint notnull=false default=- acl=
table public.claimtitan_note_outbox column created_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.claimtitan_note_outbox constraint claimtitan_note_outbox_attempts: 35e608045a53f7e0cbcf6b22143735f993adaa5ab758dabf2ff2af764895ea10 validated=true
table public.claimtitan_note_outbox constraint claimtitan_note_outbox_check_id_fkey: f303cf0a8a9f262c923beb16208f8c84f62c969d283f582f0e045ba82d6767ae validated=true
table public.claimtitan_note_outbox constraint claimtitan_note_outbox_connection_id_fkey: c54714b64f9931106cd48d71f3abb86ad4fb4a38c45ec0bcde4dc8041f757b9e validated=true
table public.claimtitan_note_outbox constraint claimtitan_note_outbox_ct_claim: ed5c432fef145bc385dcd65a63faf081aae7937d4235176f92b953fc83e00cd3 validated=true
table public.claimtitan_note_outbox constraint claimtitan_note_outbox_dedupe_key: 9fc6508a6b351da8415ec443d3038dc54f01694fb8b1126106e5bad21c91a5a9 validated=true
table public.claimtitan_note_outbox constraint claimtitan_note_outbox_error: a6a76ee1553e3450e0398f684ae0c651dffa1a518d912ea644b9b0b1bcfdce58 validated=true
table public.claimtitan_note_outbox constraint claimtitan_note_outbox_link_id_fkey: 2fa20686c4b139b37f5108d4018ca06b61e35c483fb35ca38c9e877260fc9018 validated=true
table public.claimtitan_note_outbox constraint claimtitan_note_outbox_milestone: 8aa352ed4047f575d31cbcd9a1f0da745953b1ee7bff6f72e7efac752d23ff09 validated=true
table public.claimtitan_note_outbox constraint claimtitan_note_outbox_note_id: 4189dab872ba55dc4162bacd6808cf7391843c8bd259821721f3427e52f8270b validated=true
table public.claimtitan_note_outbox constraint claimtitan_note_outbox_pkey: 8c8464f42472e42ee190fc91ca8db79b5351d3a4609040516578d229c56f6fa5 validated=true
table public.claimtitan_note_outbox constraint claimtitan_note_outbox_status: b3eb5bb722624d188f557133dd76b215b648c19b48ed7d339a8f161be7dc202f validated=true
table public.claimtitan_note_outbox constraint claimtitan_note_outbox_status_code: 846b35e1e84986c4a4a0fc5a3b9768d9fe0a478769737674b399b9b99979ef01 validated=true
table public.claimtitan_note_outbox index claimtitan_note_outbox_connection_idx: f61521ac2caadcd6449b2ed2b9912cdb3df99b141cbb6d7106aae5278d15b4d3
table public.claimtitan_note_outbox index claimtitan_note_outbox_dedupe: c5fa39ad5ea8df9b40ea55dbb7c5f525ac068d3c4ee895394e6f7860be03e472
table public.claimtitan_note_outbox index claimtitan_note_outbox_due_idx: 51530a2ddebae004a3eb1ebb1617ba19dedb5687d79ab7287cf05ea631b7fdbd
table public.claimtitan_note_outbox index claimtitan_note_outbox_pkey: d455ef6889fc1170b69b7c124bb965feb7884ffbbefdfeb8dac10ac495b8a6fc
table public.claimtitan_note_outbox policies: aws_select_claimtitan_note_outbox
table public.claimtitan_note_outbox triggers: 
table public.claimtitan_note_outbox acl: authenticated SELECT;checksops SELECT
trigger public.check_intake_items aws_claimtitan_note_check_change: enabled=O def=cea8d495d46006cf02c3f4feceab777511508be74a0b77d020d4eb50f4ad2340
```

**Expected pre-state (both environments).** Everything absent:

```
release sql204 v1
function public.aws_claimtitan_connection_set_notes(uuid, uuid, boolean, uuid): absent
function public.aws_claimtitan_on_check_change(): absent
function public.aws_claimtitan_notes_claim(integer): absent
function public.aws_claimtitan_note_finish(uuid, boolean, integer, text, bigint, integer): absent
policy public.claimtitan_note_outbox aws_select_claimtitan_note_outbox: absent
table public.claimtitan_note_outbox: absent
trigger public.check_intake_items aws_claimtitan_note_check_change: absent
```

That is `7e9937bd39570660f83d8d3178256f9a3f0f88e861d13188c417197baecb4cba` (`releaseStateHash('sql204', {})`). Each pin
records its own environment's read; neither value is written into a pin before a run reads it. A pre-state other than
this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present` (`check_intake_items`, `claimtitan_connections`, `claimtitan_claim_links` and the columns the
functions read, `aws_can_write_tenant(uuid)`, `aws_can_access_tenant(uuid)`, `aws_is_cross_tenant_reader()`,
`auth.uid()`, `gen_random_uuid()`, `pg_current_xact_id()`, the roles `checksops` and `authenticated`);
`definer_can_write_relations` on `check_intake_items`, `claimtitan_connections` and `claimtitan_claim_links` (the
trigger and the functions read and write them past row security); `created_tables_absent_or_intended`;
`functions_owned_by_login`, `function_results_match` and `function_acl_replaceable` (each function absent, or owned by
the login with the same result type and only the ACL entries the file sets); the trigger absent or as intended.

Post-conditions: the intended fingerprint; the new table and functions owned by the login; everything else in schema
`public` unchanged apart from the new trigger on `check_intake_items`. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 204 first (executor package refresh through the guarded staging executor
   `deploy` mode, its own reviewed run). Then `read-live` for `sql204-claimtitan-note-outbox`. Expected
   `already_applied` false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, `predecessors` `{}`, live
   `7e9937bd…`. Otherwise stop. Record `LIVE_DEFINITION_SHA256` in the staging pin
   (`expected_live_definition_sha256`, owner-approved `authorization`, `execute: true`) in a reviewed change, `apply`,
   then `read-live` again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/sql204-claimtitan-note-outbox-production-apply.mjs --inspect`); record
   `production_inspect`, copy `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs
   in `staging_acceptance`, set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql204
   --approval-scope sql204 … --phase apply` with the owner's words (authorization phrase `QUEUE_CLAIMTITAN_NOTES`).
4. Record the apply and retire the pin (`execute: false`).
5. Then the sender (`claimtitan-sync`, every 5 minutes, decision B4), the API action behind the switch and the settings
   switch, each its own PRs and runs with the owner's words.

Rollback (not part of this pin; a reviewed step of its own if ever needed): drop the trigger, the four functions and the
table. Queued and sent notes' records are lost; notes already posted on ClaimTitan stay there, and SQL 202's
`notes_enabled` values are not touched.
