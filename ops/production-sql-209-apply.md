# Production SQL 209 (partner company keys and alert addresses)

| key | file | what it does |
|---|---|---|
| `sql209` | `aws/workflows/sql/209_partner_company_hooks.sql` (sha256 `6e695182bb597dc001b8514f230e13213d6539a731d1ad0b1318339e5d2296cc`) | Refuses without SQL 187's tables, functions and trigger or another object it uses (`55000 sql209_prerequisite_missing`), or when one of its tables exists with other columns (`sql209_unexpected_table`). Then creates three tables, twelve functions and three triggers. |

**Why.** Owner 2026-12-22, asked whether a customer's key may see all of their company's checks: "The company should
always see everything". This is the database side of the Zapier connection. With SQL 187 alone a partner key sees only the
checks it filed, so a check a person uploads in ChecksOps never reaches it, and a connection has one webhook address that
only the platform owner sets. Zapier needs one address per automation, added and removed by its own calls.

**What it changes.**

- Tables, each with RLS on, no policy and no grant to anyone but the owner:
  - `partner_api_company_scopes`: a row means that connection sees every check of its own company. Every connection that
    exists today has no row and keeps seeing only the checks it filed.
  - `partner_api_hooks`: an alert address of a connection for one event type (`check.created`, `check.read`,
    `check.read_failed`, `check.status_changed`), active or removed.
  - `partner_api_hook_deliveries`: one row per address and event, with its delivery state.
- Functions for the platform owner, the partner's calls and the sender, SECURITY DEFINER, EXECUTE `checksops` and the
  owner only:

  | function | what it does |
  |---|---|
  | `aws_partner_api_enable_company_scope` | platform owner only; one way, undone by revoking the key |
  | `aws_partner_api_has_company_scope` | whether the calling connection has it |
  | `aws_partner_api_company_get_check`, `aws_partner_api_company_list_checks` | checks of the connection's own company; `42501 company_scope_required` without a scope row |
  | `aws_partner_api_add_hook`, `aws_partner_api_remove_hook` | at most 50 active addresses per connection; removing one cancels its undelivered alerts |
  | `aws_partner_api_hook_deliveries_claim`, `aws_partner_api_hook_delivery_finish` | the sender's; 8 attempts, and a 410 answer removes the address |

  Four more have EXECUTE for the owner only: `aws_partner_api_company_snapshot`, `aws_partner_api_company_enqueue` and
  the trigger functions `aws_partner_api_on_company_check` and `aws_partner_api_on_event`.
- Triggers, each turning any error into a warning so it cannot fail the change it watches:
  `aws_partner_api_company_check_added` (after INSERT, at commit) and `aws_partner_api_company_check_change` (after UPDATE
  of `status` or `ocr_status`) on `check_intake_items`, and `aws_partner_api_event_hooks` (after INSERT) on SQL 187's
  `partner_api_events`. Until a scope row or an address exists they queue nothing.

Not changed: any existing column, policy, RLS setting, grant, function or row; SQL 187's functions and trigger are not
replaced. Nothing calls the new functions until later, separate Lambda steps. No money movement, bank details or check
images.

**Predecessors.** None. SQL 187's tables and functions are prerequisites. The engine has no prerequisite kind for a
trigger, so a missing `aws_partner_api_check_change` is not in the inspect: the file itself refuses.

**SQL 187 after this apply.** SQL 187 is applied and its pin is retired. Its fingerprint lists the triggers of
`partner_api_events`, so once SQL 209 is applied an inspect of `sql187` reports that table as different. That is expected:
do not re-apply SQL 187.

**The constraint trigger.** `aws_partner_api_company_check_added` is a CONSTRAINT TRIGGER, so PostgreSQL also keeps a
`pg_constraint` row of that name on `check_intake_items`. The spec names it in `added_constraints`; without that the tools
would report it as a change outside the migration and roll back.

**The read-only DB validator.** `aws/functions/api/db-readonly-validate.mjs` expected exactly 201 public triggers, and SQL
209 adds three. It now accepts SQL 209's three all or none (`PENDING_PUBLIC_TRIGGERS`): 201 without them, 204 with all of
them, an error for one or two of them or for any other extra trigger. So the same bytes are right before and after SQL 209.
Until a site runs these bytes, `/db-readonly-validate` there is expected to answer 503 once SQL 209 is applied, and the
public smoke at the end of a Lambda rebuild fails on that. **Production must run these bytes before SQL 209 is applied
there.** After the production apply, a later change moves the three to `POST_RESTORE_PUBLIC_TRIGGERS`.

**Status:** applied in staging (wave 99, 2026-12-23, apply run 51227498027); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `564cba33-d1ce-4b46-997e-6521c40fc0cd`, 2026-12-27) by the owner-approved pin change; applied to production (2026-12-27); the production pin is retired (`execute: false`).

**Staging apply (2026-12-23 02:27 UTC).** Run 51227498027, on the owner's "Yes" to the five-run plan from main `13c669ac`:
executor inspect run 51225401722 (the live executor `/Ig03Gi7mGxsPZpAk8wn1MUduQdPaIdYhkNYON04J+g=`; main supersedes only
`lib/sql-executor-auth.mjs`), executor deploy run 51225948472 (now `ctPrKcd37VAWQuABiWQDJR6aa8H8hvcjv4DuUUWoVIw=`) and
read-live run 51226742006 (live `52d5e0a1…`, `pin_executable` true, `apply_preconditions_met` true). Result `applied`, before
`52d5e0a1…`, after `26286cba…` = intended. Read-live run 51228249631 then reported `already_applied` true with the twelve
functions, three tables and three triggers `intended`. No alert has been sent on staging: nothing calls the functions yet.

**Staging read-live (2026-12-23 01:43 UTC).** Run 51220428220, after executor inspect run 51219106828, which read the live
executor `eJaoYd6uGpLjz3LD3GeMKm6R0B+su9WIfD5WIroT4Vc=` without main's package (it adds only
`sql/209_partner_company_hooks.sql` and supersedes the three release-engine modules), and executor deploy run
51219778426, which left it at `/Ig03Gi7mGxsPZpAk8wn1MUduQdPaIdYhkNYON04J+g=`; all three at main `e54d56b3`:
`already_applied` false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, `predecessors` `{}`, the three
tables, twelve functions and three triggers absent, and the definer can reach all four existing tables. Live
`52d5e0a188230fb22ae10d64ea9ef9910054df87601193723fbd5be6d6e77a0d`, equal to the derived absent pre-state (below). Recorded in the
staging pin (`expected_live_definition_sha256`, `execute: true`, wave 99, with the owner's words in
`aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run, after this pin is merged and the executor
is redeployed carrying it. The production pin stays pending; production has not been read for SQL 209.

**Production inspect (2026-12-27).** Read-only `--inspect`
(`node scripts/deployment-guard/sql209-partner-company-hooks-production-apply.mjs --inspect`) through SSM
`564cba33-d1ce-4b46-997e-6521c40fc0cd` (AWS-RunShellScript, 17:34:50Z-17:34:54Z, Success) on `i-0c35557c4e5385406` (under the
owner's "Yes" to running the read-only check of the live database for SQL 209; the runner read as stopped, was started for
the command, SSM Online by 17:34:48Z, stopped again at 17:42:03Z and then read as stopped), main `a60a152e` (tarball sha256
`896d3f0aeb4356d73fee78d9ad1222a539c50e6fa85ee7bfcb093fda24a07dde`, checked by `sha256sum -c` on the runner,
`SOURCE_COMMIT` matched, staged by transfer run 52145703586): exit 0, `ok` true, `read_only` true, `source_ok` true,
`pin_execute` false, connected as `checksops_admin`, `already_applied` false, `missing_dependencies` `[]`,
`prerequisites_missing` `[]`, `predecessors` `{}`, `precondition_failures` `[]`; the three tables, twelve functions and
three triggers absent; `check_intake_items`, `partner_api_connections`, `partner_api_check_links` and `partner_api_events`
writable by the definer. Live `52d5e0a188230fb22ae10d64ea9ef9910054df87601193723fbd5be6d6e77a0d`, the derived absent pre-state and
staging's pre-state. Recorded in the production pin (`production_inspect`, `expected_live_definition_sha256`,
`staging_acceptance`, `execute: true`) by the owner-approved pin change. The validator bytes that accept SQL 209's triggers
went live in production before it (overlay run 52136693555, #2760).

**Production apply (2026-12-27).** After the pin change (#2761, merged to main as `3474b66a`), transfer run 52151313900
staged main `3474b66a` (tarball sha256 `83f4405c6cc2dbbc61ff3e5e77280d8554810ed86c48bf6601c8cc85c92deac1`,
checked by `sha256sum -c` on the runner; `SOURCE_COMMIT` matched). The owner's words for the run:
"Yes and what else can we build for Zapier", the reply to "Want me to run the SQL 209 update on the live ChecksOps database now?"
(passed verbatim as the approval statement, `--approval-scope sql209`); the read-only inspect before it ran on the owner's
"Yes" to merging #2761 and running that last read-only check. Runner `i-0c35557c4e5385406`: started from stopped for each
command, stopped after each (stop requested 18:21:12Z and 18:28:33Z, then read as stopped).

One-shot `--phase inspect` (SSM `1f8887e0-63bd-4b69-bd05-fcc9b9f2df97`, 18:20:49Z to 18:21:03Z, read-only, EXIT=0): steps
pin, source, inspect and contracts ok; live `52d5e0a1…` (`live_matches_expected` true, `already_applied` false,
`apply_preconditions_met` true, `precondition_failures` `[]`).

One-shot `--phase apply` (SSM `59fe192c-3335-405e-bfaf-9c0c667e60d6`, 18:27:56Z to 18:28:18Z, Success, EXIT=0,
run `7a3a465e-86c4-44a0-9e2f-9c4d5c9186b0`, one_use_id `sql209-prod-77718928-1cfc-4430-9dda-c0800d26dcfa`): all 11 steps ok;
contracts claim-ledger (4/4), tenant-isolation (6/6) and financial-write-protections (45/45) ok; receipt `52d5e0a1…` →
`26286cba…` (intended), result `applied`; post-apply inspect `already_applied` true, `precondition_failures` `[]`, the
three tables (RLS on), twelve functions and three triggers intended. The SSM output's 24,000-character limit cut the end
of the output; the pin's `applied.operator_note` says what was not seen and how the record was assembled.

After it `/db-readonly-validate` answered status ok, and `/health` and `/db-health` 200 (run 52152566815). `execute` is
false again. The apply wrote no row. Not verified: the owner had not reported a production acceptance when this was
recorded, and no call of the functions or row in the tables since the apply was read.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql209` in
`release-sql-specs.mjs`). Intended `26286cbac689c888cc2a3c9cd93fde29be36c2a076f196389ab29bb8af76e442`:

```
release sql209 v1
function public.aws_partner_api_company_snapshot(uuid, uuid): lang=sql vol=s parallel=u secdef=false result=jsonb config=search_path=public prosrc=7f1f3e01a54ac55603fcf4881af7425f9293b97a9f5c160a4eee57899cb18c77 acl=owner EXECUTE
function public.aws_partner_api_company_enqueue(uuid, uuid, text, text, jsonb): lang=plpgsql vol=v parallel=u secdef=true result=void config=row_security=off;search_path=public prosrc=d7920cc1191d477f07182790bc3357d767cba54fbfd72631837e646b01a66862 acl=owner EXECUTE
function public.aws_partner_api_enable_company_scope(uuid): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=0c858ee98db6d516fd9b034041fcc6fc211321775d55b42b546683be40dd282c acl=checksops EXECUTE;owner EXECUTE
function public.aws_partner_api_has_company_scope(uuid): lang=plpgsql vol=s parallel=u secdef=true result=boolean config=row_security=off;search_path=public prosrc=520e24c84f41bd34ba2195028db54c8ebdfb5a366f615d7390e635ce70045423 acl=checksops EXECUTE;owner EXECUTE
function public.aws_partner_api_company_get_check(uuid, uuid): lang=plpgsql vol=s parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=7bd688d72702c5ccff8010a5eb94c3903789536b6c15997e2daef327091378da acl=checksops EXECUTE;owner EXECUTE
function public.aws_partner_api_company_list_checks(uuid, text, integer): lang=plpgsql vol=s parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=d93de7c458651f921acf3dee5f4db70801b2eb30cfa3a72a558b9563acad930a acl=checksops EXECUTE;owner EXECUTE
function public.aws_partner_api_add_hook(uuid, text, text): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=5e7503748e36feddeb8c16daceae34b2aa0b404f37ef3800bd62a5055c64fd72 acl=checksops EXECUTE;owner EXECUTE
function public.aws_partner_api_remove_hook(uuid, uuid): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=5c6015fc3d8a2c1df54c27279985f9bc1d05d06ef2fa4e1f6568e31a338e30e3 acl=checksops EXECUTE;owner EXECUTE
function public.aws_partner_api_on_company_check(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=fccc32b40a5fc02a339bfdeb9bfec6f97f8b2816918fb18e900c93410a84385f acl=owner EXECUTE
function public.aws_partner_api_on_event(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=f08cf392674e6080d18a1d545f3675762870b02dc6d530117d95e527778ef90d acl=owner EXECUTE
function public.aws_partner_api_hook_deliveries_claim(integer): lang=plpgsql vol=v parallel=u secdef=true result=TABLE(delivery_id uuid, event_id uuid, sequence bigint, connection_id uuid, event_type text, payload jsonb, created_at timestamp with time zone, webhook_url text, webhook_secret_version integer, attempt integer) config=row_security=off;search_path=public prosrc=be0d1ad02896b15ca4fe6435fc103548399e9fa48a54611911b429d62a3741d8 acl=checksops EXECUTE;owner EXECUTE
function public.aws_partner_api_hook_delivery_finish(uuid, boolean, integer, text): lang=plpgsql vol=v parallel=u secdef=true result=text config=row_security=off;search_path=public prosrc=b016ff3b884de0093bf9268d51131227e966a8cc7c24a074ffa6300626ec8373 acl=checksops EXECUTE;owner EXECUTE
table public.partner_api_company_scopes: kind=r rls=true forced=false
table public.partner_api_company_scopes column connection_id: uuid notnull=true default=- acl=
table public.partner_api_company_scopes column tenant_id: uuid notnull=true default=- acl=
table public.partner_api_company_scopes column created_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.partner_api_company_scopes column created_by: uuid notnull=true default=- acl=
table public.partner_api_company_scopes constraint partner_api_company_scopes_connection_id_fkey: bded43dc96cd9f3c501fee238f8433108894d1bb88512a3a3a94ba8acad2a5fe validated=true
table public.partner_api_company_scopes constraint partner_api_company_scopes_pkey: be513f03b60beee05fc6f288ab8840303a34314900874bc9d712967104e991af validated=true
table public.partner_api_company_scopes index partner_api_company_scopes_pkey: cccc2320fbb199393fef35953b3496e3db303de92d777368a6a74e6e9cc1673b
table public.partner_api_company_scopes index partner_api_company_scopes_tenant_idx: 0460df36409c8bfdf9dcb50d3fc18a6084669f85ca4f363ed22fa976527f1657
table public.partner_api_company_scopes policies: 
table public.partner_api_company_scopes triggers: 
table public.partner_api_company_scopes acl: 
table public.partner_api_hooks: kind=r rls=true forced=false
table public.partner_api_hooks column id: uuid notnull=true default=eea9a3e7c2abe43835e2a6fdf92a7d1e6f145ad6dfbfd243fc5d395e5b390a33 acl=
table public.partner_api_hooks column connection_id: uuid notnull=true default=- acl=
table public.partner_api_hooks column tenant_id: uuid notnull=true default=- acl=
table public.partner_api_hooks column url: text notnull=true default=- acl=
table public.partner_api_hooks column event_type: text notnull=true default=- acl=
table public.partner_api_hooks column status: text notnull=true default=bc587d16fe04f2dc435392330ab3f1d862259110e3f739541615410e35793930 acl=
table public.partner_api_hooks column created_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.partner_api_hooks column removed_at: timestamp with time zone notnull=false default=- acl=
table public.partner_api_hooks column removed_reason: text notnull=false default=- acl=
table public.partner_api_hooks constraint partner_api_hooks_connection_id_fkey: bded43dc96cd9f3c501fee238f8433108894d1bb88512a3a3a94ba8acad2a5fe validated=true
table public.partner_api_hooks constraint partner_api_hooks_event_type: 0aae216019343dcfd960c91effff32fe1e3df7e4d646c9e41d2dd8b161a4d4f6 validated=true
table public.partner_api_hooks constraint partner_api_hooks_pkey: 8c8464f42472e42ee190fc91ca8db79b5351d3a4609040516578d229c56f6fa5 validated=true
table public.partner_api_hooks constraint partner_api_hooks_removed_reason: 283aaae42550d519229dc2e998466948962ab940c8a8bbfbe1a65e3f58e02d1c validated=true
table public.partner_api_hooks constraint partner_api_hooks_status: 47e5afce6661cc9887550db8700c883c7ec28980a1fc3eb19bb7e43d7419f393 validated=true
table public.partner_api_hooks constraint partner_api_hooks_url: 01387c2088a44fe88bd003689d7c27917720ed2c99a2a13c017823367f9dfcdd validated=true
table public.partner_api_hooks index partner_api_hooks_active_idx: 10170eacc7da11acff77884b2654bda8ad2902b63bee78c060e677775ba7756a
table public.partner_api_hooks index partner_api_hooks_pkey: ff64b8b2c0273c4afa2bb32615600bacdf58ba373202d7a923aa432d50d33bf3
table public.partner_api_hooks policies: 
table public.partner_api_hooks triggers: 
table public.partner_api_hooks acl: 
table public.partner_api_hook_deliveries: kind=r rls=true forced=false
table public.partner_api_hook_deliveries column id: uuid notnull=true default=eea9a3e7c2abe43835e2a6fdf92a7d1e6f145ad6dfbfd243fc5d395e5b390a33 acl=
table public.partner_api_hook_deliveries column hook_id: uuid notnull=true default=- acl=
table public.partner_api_hook_deliveries column event_id: uuid notnull=true default=- acl=
table public.partner_api_hook_deliveries column status: text notnull=true default=a89df8d14a00b7bd2ead7e86414dcd5232bff306786856171b38584e153bb73f acl=
table public.partner_api_hook_deliveries column attempts: integer notnull=true default=5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9 acl=
table public.partner_api_hook_deliveries column next_attempt_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.partner_api_hook_deliveries column claimed_at: timestamp with time zone notnull=false default=- acl=
table public.partner_api_hook_deliveries column last_status_code: integer notnull=false default=- acl=
table public.partner_api_hook_deliveries column last_error: text notnull=false default=- acl=
table public.partner_api_hook_deliveries column created_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.partner_api_hook_deliveries column finished_at: timestamp with time zone notnull=false default=- acl=
table public.partner_api_hook_deliveries constraint partner_api_hook_deliveries_event_id_fkey: 14f58e995c249658e14e81de680814c16b7b0797bac6f772259992b1487b5594 validated=true
table public.partner_api_hook_deliveries constraint partner_api_hook_deliveries_hook_id_fkey: 256512fb353f0a8ad50ce4185fb4fff3c28b12ef749e078253561e23fb2b1c9e validated=true
table public.partner_api_hook_deliveries constraint partner_api_hook_deliveries_once: 24ab1bd9317f9bf58c20683c11b9b22031b2d9e9840c57c93e07cc3fab6566e3 validated=true
table public.partner_api_hook_deliveries constraint partner_api_hook_deliveries_pkey: 8c8464f42472e42ee190fc91ca8db79b5351d3a4609040516578d229c56f6fa5 validated=true
table public.partner_api_hook_deliveries constraint partner_api_hook_deliveries_status: ca953107d901241606fa103e98f37b8cad4f4598189ca5c53b02afa65e52a088 validated=true
table public.partner_api_hook_deliveries index partner_api_hook_deliveries_due_idx: e42a30ede607ffe59f820a750eb88ff569311322bc44a9b0c555975fe82a51d0
table public.partner_api_hook_deliveries index partner_api_hook_deliveries_event_idx: 3bbad42a9e7643ebcba743951e699a1e1e439fbc5dd572b05130361e513ab2b8
table public.partner_api_hook_deliveries index partner_api_hook_deliveries_once: 21f968d9ab602b3ff3cec32553727ac6a94f72684de3a37cb05070bd8360d647
table public.partner_api_hook_deliveries index partner_api_hook_deliveries_pkey: 177b68f5ac2868029d535745fa57b9a408f576e3fa05b5aebe3ecb10bdf7f103
table public.partner_api_hook_deliveries policies: 
table public.partner_api_hook_deliveries triggers: 
table public.partner_api_hook_deliveries acl: 
trigger public.check_intake_items aws_partner_api_company_check_added: enabled=O def=ea75afb0fd1751a0fde6d4dd96c1103e365bb63153ee65494713fbf72fac4eda
trigger public.check_intake_items aws_partner_api_company_check_change: enabled=O def=60733cdbae4154293a19e820144fa477e41a15c5e6a1811d6f23169583bf0ede
trigger public.partner_api_events aws_partner_api_event_hooks: enabled=O def=842bfec627d6f1f29f2c78ba25e96a3b29cd837a6fff4daefc002f8447419964
```

**Expected pre-state (both environments), to be confirmed by each environment's own read.** Everything SQL 209 creates
absent:

```
release sql209 v1
function public.aws_partner_api_company_snapshot(uuid, uuid): absent
function public.aws_partner_api_company_enqueue(uuid, uuid, text, text, jsonb): absent
function public.aws_partner_api_enable_company_scope(uuid): absent
function public.aws_partner_api_has_company_scope(uuid): absent
function public.aws_partner_api_company_get_check(uuid, uuid): absent
function public.aws_partner_api_company_list_checks(uuid, text, integer): absent
function public.aws_partner_api_add_hook(uuid, text, text): absent
function public.aws_partner_api_remove_hook(uuid, uuid): absent
function public.aws_partner_api_on_company_check(): absent
function public.aws_partner_api_on_event(): absent
function public.aws_partner_api_hook_deliveries_claim(integer): absent
function public.aws_partner_api_hook_delivery_finish(uuid, boolean, integer, text): absent
table public.partner_api_company_scopes: absent
table public.partner_api_hooks: absent
table public.partner_api_hook_deliveries: absent
trigger public.check_intake_items aws_partner_api_company_check_added: absent
trigger public.check_intake_items aws_partner_api_company_check_change: absent
trigger public.partner_api_events aws_partner_api_event_hooks: absent
```

That is `52d5e0a188230fb22ae10d64ea9ef9910054df87601193723fbd5be6d6e77a0d` (`releaseStateHash('sql209', {})`). Each pin
records its own environment's read; neither value is written into a pin before a run reads it. A pre-state other than
this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present`; `altered_relations_owned_by_login` on `check_intake_items` and `partner_api_events`;
`definer_can_write_relations` on those two, `partner_api_connections` and `partner_api_check_links`.

Post-conditions: the intended fingerprint; the tables and functions owned by the login; everything else in schema
`public` unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 209 (executor package refresh through the guarded staging executor
   `deploy` mode, its own reviewed run). Then `read-live` for `sql209-partner-company-hooks`. Expected `already_applied`
   false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, live `52d5e0a1…`. Otherwise stop. Record
   `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved `authorization`,
   `execute: true`) in a reviewed change, `apply`, then `read-live` again.
2. Production: the read-only inspect on the runner (`node
   scripts/deployment-guard/sql209-partner-company-hooks-production-apply.mjs --inspect`). Expected `precondition_failures`
   `[]`, live `52d5e0a1…`; otherwise stop. Record `production_inspect`, copy `live_definition_sha256` into
   `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`, set an owner-approved
   `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql209
   --approval-scope sql209 … --phase apply` with the owner's words (authorization phrase `ADD_PARTNER_COMPANY_HOOKS`).
4. Record the apply and retire the pin (`execute: false`).

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that drops the three
triggers (alerts to added addresses then stop; SQL 187's own webhook is unaffected) and, if wanted, the functions and
tables.
