# Production SQL 187 (partner API: connections, filed checks and the event queue)

| key | file | what it does |
|---|---|---|
| `sql187` | `aws/workflows/sql/187_partner_api_connections.sql` (sha256 `222429c44a50c1cbc9e758c39bfaf444dbd2f0bdbddee2c3d95e4c131ea9c6dd`) | Refuses (`55000`) without the relations, columns, functions and roles it uses (`sql187_prerequisite_missing`) and when one of its four tables already exists with other columns (`sql187_unexpected_table`). Then creates four tables (RLS on, no policy, no grant), sixteen functions and one `AFTER UPDATE` trigger on `public.check_intake_items`. |

**Why.** Owner 2026-12-07: "ClaimTitan is interested in integrating with ChecksOps", "I want a user to be able to
upload a check in Claim Titan so that is captures everything as it would if it was uploaded in ChecksOps. I want the
Check to also show in ChecksOps if uploaded through Claim Titan", then "go with the API upload and start building phase
1" and "For right now the platform tenant can create the API keys". Today every API route needs a signed-in person, and
nothing tells another system that a check changed (the Freedom Claims bridge was removed by SQL 95). SQL 187 is the
storage of the general replacement; it names no partner. The file was reviewed and merged in #2254 (`333a66e9`), and
the owner asked for this tooling in the words "keep the caps and start the SQL 187 tooling PR".

**Order.** No predecessor. SQL 187 replaces, supersedes and refuses after nothing, and nothing names it. It reads SQL
90's `public.aws_is_platform_owner_user(uuid)` (a prerequisite, applied in both environments).

**What it creates.**
- `public.partner_api_connections`: one row per company and API key (partner, label, acting user, key id, the SHA-256 of
  the key's secret, webhook address, signing secret version, requests per minute, `active` or `revoked`). The key's
  secret is never stored.
- `public.partner_api_check_links`: the checks a connection filed, with the partner's claim id and reference and the
  request's idempotency key and hash. One link per connection and check, one per connection and idempotency key;
  removed with its check.
- `public.partner_api_events`: one row per event and connection, numbered by `sequence` (`GENERATED ALWAYS AS
  IDENTITY`) so a partner can page through them in order, with the payload and the delivery state. Unique per
  connection and dedupe key.
- `public.partner_api_rate_windows`: requests counted per connection and minute.
  Each table: RLS on, not forced, no policy, no trigger, no grant to anyone but the owner, whatever the database's
  default privileges give (the file's revoke block, as SQL 118, SQL 158, SQL 171 and SQL 176).
- Four functions with `EXECUTE` for the owner only: `aws_partner_api_check_snapshot(uuid, uuid)` (the check as a
  partner sees it; invoker), `aws_partner_api_enqueue(uuid, text, text, jsonb)` (the one insert into the queue),
  `aws_partner_api_caller_connection(uuid)` (the active connection whose acting user is `auth.uid()` and still a
  member of its company, else `42501 not_authorized`) and the trigger function `aws_partner_api_on_check_change()`.
- Twelve `SECURITY DEFINER` functions with `EXECUTE` for `checksops` and the owner:
  `aws_partner_api_authenticate(text, text)` (`invalid_key`, `connection_suspended`, `rate_limited`); for the platform
  owner only (SQL 90's `aws_is_platform_owner_user`; anyone else, a member of the company included, reads `42501
  not_authorized`): `aws_partner_api_create_connection(uuid, uuid, text, text, text, text, text)`,
  `aws_partner_api_set_webhook(uuid, text)`, `aws_partner_api_revoke_connection(uuid)` and
  `aws_partner_api_list_connections(uuid)`; for a partner call made as the connection's acting user:
  `aws_partner_api_find_request(uuid, text)`, `aws_partner_api_link_check(uuid, uuid, text, text, text, text)`,
  `aws_partner_api_get_check(uuid, uuid)`, `aws_partner_api_list_checks(uuid, text, integer)` and
  `aws_partner_api_list_events(uuid, bigint, integer)`; for the sender: `aws_partner_api_events_claim(integer)` and
  `aws_partner_api_event_finish(uuid, boolean, integer, text)`. `PUBLIC`, `anon`, `authenticated` and `service_role`
  are revoked on all sixteen.
- The trigger `aws_partner_api_check_change` on `public.check_intake_items` (`AFTER UPDATE`, `FOR EACH ROW`, only when
  `status` or `ocr_status` changes): for each active connection that filed the check it queues `check.read`,
  `check.read_failed` or `check.status_changed`. Any error is a WARNING (`sql187_partner_event_failed`); the change it
  watches never fails. A check no connection filed costs one index lookup and queues nothing.

Caps (owner 2026-12-07, "keep the caps"): at most 10 active connections per company, and 120 requests per minute per
key by default (`rate_limit_per_minute`, 1 to 6000).

Not changed: no existing table, column, constraint, policy, RLS setting or grant; no row written by the apply. Nothing
in the file is reachable or sent until the later, separate steps: the API routes (create a connection, upload a check,
read checks and events) and the webhook sender (a Lambda on a schedule). No API, Lambda or SPA change is part of this
pin.

**Status:** applied in staging (wave 79, 2026-12-07, apply run 47923346574); staging acceptance: the staging apply under the owner's run approval ("Run the fresh staging read-live and then the staging apply for SQL 187"); production pin execute-authorized on production's own pre-state (read-only inspect SSM `d670653f-558e-4208-86d3-3090bf125f9c`, 2026-12-08) by the owner-reviewed pin change; applied to production (2026-12-08); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-07).** Run 47914382588 (main `30350f06`, after executor inspect run 47909442228 and executor
deploy run 47910060128 at main `c21feb4a`, which added `sql/187_partner_api_connections.sql` and superseded the three
release libraries, no collision), under the owner's words "start the staging executor deploy for SQL 187 once it merges"
and "I approve the staging read-live for SQL 187": `already_applied` false, `precondition_failures` `[]`,
`prerequisites_missing` `[]`, predecessors `{}`, all sixteen functions absent, every `definer_writes` relation ok.
Live `2148616af3371d6cea67bcfe0597cc26d768c0d62d1238e370624c809284256d`, equal to the derived absent state; intended `501a8a7b…`.
Recorded in the staging pin (`expected_live_definition_sha256`, `execute: true`, wave 79) under the owner's "open the
staging pin PR for SQL 187" (recorded with wave 79 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a
separate run after this pin is merged and the executor is redeployed carrying it. The production pin stays pending. The
staging pin's `commit` and the production pin's `staging_pin_commit` name the commit that last authored the file
(`333a66e9`).

**Staging apply (2026-12-07).** After the staging pin change (#2257, merged to main as `1e1f018e`, "Merge 2257"), executor
inspect run 47921333798 read one superseded member (`lib/sql-executor-auth.mjs`, no collision) and deploy run 47921913874
deployed main `1e1f018e` (CodeSha256 `tGsR1LhO…`, RevisionId `5854f6b8…`; "run the staging executor redeploy for SQL
187"). Read-live run 47922715303 read the pre-state again (`2148616a…`, `already_applied` false,
`precondition_failures` `[]`). Apply run 47923346574 applied SQL 187 in staging (wave 79): receipt before `2148616a…`,
after `501a8a7b…` (the pin's intended); the identity sequence was not read as a change outside the migration. Under the
owner's words "Run the fresh staging read-live and then the staging apply for SQL 187". Read-live run 47981916955 (2026-12-08, main
`db17f96e`, "Run the post-apply staging read-live for SQL 187") then read the intended `501a8a7b…` (`already_applied`
true, `precondition_failures` `[]`). This is the production pin's staging acceptance; production's pre-state is read by
the production inspect.

**Production inspect (2026-12-08).** Read-only `--inspect`
(`node scripts/deployment-guard/sql187-partner-api-connections-production-apply.mjs --inspect`) through SSM
`d670653f-558e-4208-86d3-3090bf125f9c` (AWS-RunShellScript, 03:58:22Z-03:58:27Z) on `i-0c35557c4e5385406` (under the owner's
words "Run the read-only production inspect for SQL 187"; the runner was started from stopped for it at 03:57:46Z and
was stopped again at 03:58:57Z), main `41834d33` (tarball sha256
`bec26a16809f47a7e2393ff30e2d9beed065ecad87a9e572a1361b311aa9b47c`, checked by `sha256sum -c` on the runner,
`SOURCE_COMMIT` matched, staged by transfer run 47982588575): `ok` true, `read_only` true, `source_ok` true,
`pin_execute` false, connected as `checksops_admin`, `already_applied` false, `missing_dependencies` `[]`,
`prerequisites_missing` `[]`, predecessors `{}`, `precondition_failures` `[]`; the sixteen functions, the four tables
and the trigger absent, every `definer_writes` relation ok. Live
`2148616af3371d6cea67bcfe0597cc26d768c0d62d1238e370624c809284256d`, the derived absent state and staging's pre-state.
Recorded in the production pin (`production_inspect`, `expected_live_definition_sha256`, `staging_acceptance`,
owner-approved `authorization`, `execute: true`) in the reviewed change the owner asked for with "Open the production pin
PR for SQL 187". The apply is a separate run after that change is merged, with the owner's words for that run
(authorization phrase `ADD_PARTNER_API_CONNECTIONS`).

**Production apply (2026-12-08).** After the pin change (#2267, merged to main as `9376da67` on the owner's "Merge 2267
when green"), transfer run 48093209686 (`sql53-temporary-transfer.yml`) staged main `9376da67` (tarball sha256
`bc283fdba463d06514fed4aa695b3d3342992503b3d64d1f6e78f9c27b27da27`, checked by `sha256sum -c` on the runner before each
command; `SOURCE_COMMIT` matched). The owner's words for the run: "Run the SQL 187 production apply" (passed verbatim as
the approval statement, `--approval-scope sql187`, workstream `prod-sql187-partner-api-connections-20261208`). Runner:
found stopped with no command in progress, started at 15:26:09Z for the commands, then stopped (confirmed 15:29:01Z).

One-shot `--phase inspect` (SSM `8f142fb4-893c-437b-a72a-220d9cecf4b8`, Success, 15:26:40Z to 15:26:51Z, run
`de0ba532-dbbf-42c8-8f37-d492c88b787f`): steps pin, source, inspect and contracts ok, live `2148616a…`
(`live_matches_expected` true, `already_applied` false, `apply_preconditions_met` true, `precondition_failures` `[]`);
nothing written. One-shot `--phase apply` (SSM `5c3d07ea-0973-4057-b751-5dba1dbea099`, AWS-RunShellScript,
2026-12-08T15:27:14Z to 15:27:27Z, Success, run `c19da6d2-92d9-4aa5-946f-8c40c0b0bcb8`, one_use_id
`sql187-prod-8a874ebe-2193-4b9b-8bf0-408a5f74d1c3`): all 11 steps ok; its inspect step read live `2148616a…`; contracts
claim-ledger (4/4), tenant-isolation (6/6) and financial-write-protections (43/43) ok; receipt `2148616a…` →
`501a8a7b86ad37d951dd54f2bc7b876cdb8c21b46f42cfd6b2fe4160fcf29fc0` (intended), result `applied`; post-apply inspect
`already_applied` true, `precondition_failures` `[]`, the four tables intended (RLS on, no policy), the sixteen
functions intended (EXECUTE `checksops` and the owner on twelve, the owner only on four), the trigger intended.

SSM returned the apply command's output truncated at 24000 characters. The apply command piped the one-shot's output
through `tee` to a file on the runner (52232 bytes, sha256
`429dd302a306676a4bf0c535393b08d070af78632866a5fa5253bf27e7933ec2`); the rest of that file was read back by SSM
`93660872-b95d-44fa-9854-23731710a6e7`, `77f24050-811b-412a-9c05-6d047338b389` and
`8dc2c5a1-b49c-49b8-a1af-6f4f4131d49b` (stat, sha256sum, tail and head only), and the joined output matches that size
and sha256. The pin's `applied` is `details.applied` unchanged, with `source_staged_by`, the two SSM command ids,
`steps`, `manifest_sha256`, `migration_source_sha256` and an `operator_note` added. `execute` is false again. Not
verified: no row of the four tables was read or written after the apply, and nothing calls the new functions yet; the
owner had not reported a production acceptance when this was recorded. Next: the API routes and the webhook sender,
each its own guarded Lambda step.

## Engine change in this tooling

`partner_api_events.sequence` is the first identity column a release file creates. PostgreSQL creates a sequence for it
(`public.partner_api_events_sequence_seq`), a relation of schema `public` that is neither the table nor one of its
indexes, so the unrelated snapshot would have read it as a change outside the migration and rolled the apply back. The
spec states it (`tables[].identity`: column, kind `a`, sequence), and the engine
(`scripts/deployment-guard/lib/release-sql-state.mjs`) fingerprints the three with the table and leaves that one
sequence out of the unrelated snapshot. No other spec has the field, so no other migration's state text, fingerprint or
snapshot scope changes (`aws/tests/release-sql187-executor.test.mjs` checks every other key). The staging executor
package must be refreshed before the read-live, as for every new migration.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql187` in
`release-sql-specs.mjs`). Intended `501a8a7b86ad37d951dd54f2bc7b876cdb8c21b46f42cfd6b2fe4160fcf29fc0`
(`releaseIntendedHash('sql187', file bytes)`):

```
release sql187 v1
function public.aws_partner_api_check_snapshot(uuid, uuid): lang=sql vol=s parallel=u secdef=false result=jsonb config=search_path=public prosrc=0ec1eda33e589468005dfd2facaf19d9582f4fdc85e2b250952f99a222581b57 acl=owner EXECUTE
function public.aws_partner_api_enqueue(uuid, text, text, jsonb): lang=plpgsql vol=v parallel=u secdef=true result=void config=row_security=off;search_path=public prosrc=c66ded1b045e0175fb48a677b6b034584add5b86ca8939dc179bdd037b251c87 acl=owner EXECUTE
function public.aws_partner_api_caller_connection(uuid): lang=plpgsql vol=s parallel=u secdef=true result=public.partner_api_connections config=row_security=off;search_path=public prosrc=26202aaf5123820309e8da788ae3f30c83ea2fea518c307d88b486847cf744d0 acl=owner EXECUTE
function public.aws_partner_api_authenticate(text, text): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=76042fa5b91456903aac437434e2eb8a22d6c4717958ba032b088934ebf57f50 acl=checksops EXECUTE;owner EXECUTE
function public.aws_partner_api_create_connection(uuid, uuid, text, text, text, text, text): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=88fb18ae3071802bbcfaa475c029868c7357ad5486291445a79ceb79d6240641 acl=checksops EXECUTE;owner EXECUTE
function public.aws_partner_api_set_webhook(uuid, text): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=19d50b72774bae343d974f0b8f57056c83f5715038b87a3979820b76d17c8309 acl=checksops EXECUTE;owner EXECUTE
function public.aws_partner_api_revoke_connection(uuid): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=9bae317312df1d1485fc23d8251f96bc4a90e6e2a941124d15853e38ba8a8577 acl=checksops EXECUTE;owner EXECUTE
function public.aws_partner_api_list_connections(uuid): lang=plpgsql vol=s parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=1a2a08633294ddae40fb623ec88407c6adea792f236f4a28d825aa087355d2cc acl=checksops EXECUTE;owner EXECUTE
function public.aws_partner_api_find_request(uuid, text): lang=plpgsql vol=s parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=dfd1e031473d06ac42156e2ac343d96d15970c4667fd8896776cb71a085435ee acl=checksops EXECUTE;owner EXECUTE
function public.aws_partner_api_link_check(uuid, uuid, text, text, text, text): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=467c22557b997b302091a957550a4ebd181be0c7bfac06ca293edd34d45d4e1a acl=checksops EXECUTE;owner EXECUTE
function public.aws_partner_api_get_check(uuid, uuid): lang=plpgsql vol=s parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=97bdd189ec691ceadcded6d52ea1fa6509ec2d4045e3f30e78af1240a5164753 acl=checksops EXECUTE;owner EXECUTE
function public.aws_partner_api_list_checks(uuid, text, integer): lang=plpgsql vol=s parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=056552ef91d7d8d4149e17bf3bd9a71367a51983b904ac4a2fbb4669151ee95d acl=checksops EXECUTE;owner EXECUTE
function public.aws_partner_api_list_events(uuid, bigint, integer): lang=plpgsql vol=s parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=728830a6efcfb6bf2b72a1ca36d09adccdebfe68f025e2af51a24bc7e1979bcb acl=checksops EXECUTE;owner EXECUTE
function public.aws_partner_api_on_check_change(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=c927bcf31dfa695276e1a58929f5b33333aebfa9693392d251410e2ff0557fc9 acl=owner EXECUTE
function public.aws_partner_api_events_claim(integer): lang=plpgsql vol=v parallel=u secdef=true result=TABLE(event_id uuid, sequence bigint, connection_id uuid, event_type text, payload jsonb, created_at timestamp with time zone, webhook_url text, webhook_secret_version integer, attempt integer) config=row_security=off;search_path=public prosrc=60beef5da061f403433563cbd8e988db00ea8e80bd5b5853ae5e3804149e2cf4 acl=checksops EXECUTE;owner EXECUTE
function public.aws_partner_api_event_finish(uuid, boolean, integer, text): lang=plpgsql vol=v parallel=u secdef=true result=text config=row_security=off;search_path=public prosrc=6a5687a608219bfbbdaaf661e6ecda24701431e008f2b1289019a01d81630579 acl=checksops EXECUTE;owner EXECUTE
table public.partner_api_connections: kind=r rls=true forced=false
table public.partner_api_connections column id: uuid notnull=true default=eea9a3e7c2abe43835e2a6fdf92a7d1e6f145ad6dfbfd243fc5d395e5b390a33 acl=
table public.partner_api_connections column tenant_id: uuid notnull=true default=- acl=
table public.partner_api_connections column partner: text notnull=true default=- acl=
table public.partner_api_connections column label: text notnull=true default=- acl=
table public.partner_api_connections column acting_user_id: uuid notnull=true default=- acl=
table public.partner_api_connections column key_id: text notnull=true default=- acl=
table public.partner_api_connections column key_hash: text notnull=true default=- acl=
table public.partner_api_connections column webhook_url: text notnull=false default=- acl=
table public.partner_api_connections column webhook_secret_version: integer notnull=true default=6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b acl=
table public.partner_api_connections column rate_limit_per_minute: integer notnull=true default=2abaca4911e68fa9bfbf3482ee797fd5b9045b841fdff7253557c5fe15de6477 acl=
table public.partner_api_connections column status: text notnull=true default=bc587d16fe04f2dc435392330ab3f1d862259110e3f739541615410e35793930 acl=
table public.partner_api_connections column created_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.partner_api_connections column created_by: uuid notnull=true default=- acl=
table public.partner_api_connections column revoked_at: timestamp with time zone notnull=false default=- acl=
table public.partner_api_connections column revoked_by: uuid notnull=false default=- acl=
table public.partner_api_connections column last_used_at: timestamp with time zone notnull=false default=- acl=
table public.partner_api_connections constraint partner_api_connections_key_hash: 550ac4099cc3779ab4626b4734d5c42e6400f9ba10eddec2f4c3eabfb5365a96 validated=true
table public.partner_api_connections constraint partner_api_connections_key_id: 19a9fbae56c84dd09cc969845a977adbb7ff5d91a41611d062fff42188866e80 validated=true
table public.partner_api_connections constraint partner_api_connections_key_id_key: abf7aa5e335c57ebbbd536bb4e41d82384ef52b66c4245280445abae60ca825c validated=true
table public.partner_api_connections constraint partner_api_connections_label_len: 0de493f863888f8c42cd2d7a5e7f29333e4df148012c702878554b9d36eb7cf8 validated=true
table public.partner_api_connections constraint partner_api_connections_partner: c36f414b3497ef8a7875ce3faa49cde736217d065e8b2509a1dcc028b06805ab validated=true
table public.partner_api_connections constraint partner_api_connections_pkey: 8c8464f42472e42ee190fc91ca8db79b5351d3a4609040516578d229c56f6fa5 validated=true
table public.partner_api_connections constraint partner_api_connections_rate_limit: e5d13cf1c9818b278fb304daaa34fc1fcfd3b1ed404e52d88d152b82b66e16e0 validated=true
table public.partner_api_connections constraint partner_api_connections_secret_version: 4d5eb0800980af7eba51f6d66b68c18f9a37a78b4b3a502b2c2218304067e2e8 validated=true
table public.partner_api_connections constraint partner_api_connections_status: 4bcbe85b8cf150d502ef38b426208f6bfe27a060a752872aa408a816b451c4c4 validated=true
table public.partner_api_connections constraint partner_api_connections_tenant_id_fkey: 453eab48b06a714658e9be356e7d3d8f295ecf161adf2e6fe397c5cc166d10f8 validated=true
table public.partner_api_connections constraint partner_api_connections_webhook_url: 2220a071307efeaed2550bdf552ead9cf0fac3c9573538dbaef1a39184e2bf75 validated=true
table public.partner_api_connections index partner_api_connections_key_id_key: a0574d9ed5adcfba4b8ac8c008e3eb599656e176b21013b636e614973a403884
table public.partner_api_connections index partner_api_connections_pkey: 9db5aa6ce093016d083c7e3396e1adff3cbc02c64e03e7c2660369d2018bf992
table public.partner_api_connections index partner_api_connections_tenant_idx: 61b15e474d55bc86d8ff8e996fb07d5a01caea7bfff7dd32752303d47a65383d
table public.partner_api_connections policies: 
table public.partner_api_connections triggers: 
table public.partner_api_connections acl: 
table public.partner_api_check_links: kind=r rls=true forced=false
table public.partner_api_check_links column id: uuid notnull=true default=eea9a3e7c2abe43835e2a6fdf92a7d1e6f145ad6dfbfd243fc5d395e5b390a33 acl=
table public.partner_api_check_links column connection_id: uuid notnull=true default=- acl=
table public.partner_api_check_links column tenant_id: uuid notnull=true default=- acl=
table public.partner_api_check_links column check_id: uuid notnull=true default=- acl=
table public.partner_api_check_links column external_claim_id: text notnull=true default=- acl=
table public.partner_api_check_links column external_reference: text notnull=false default=- acl=
table public.partner_api_check_links column idempotency_key: text notnull=true default=- acl=
table public.partner_api_check_links column request_hash: text notnull=true default=- acl=
table public.partner_api_check_links column created_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.partner_api_check_links constraint partner_api_check_links_check_id_fkey: f303cf0a8a9f262c923beb16208f8c84f62c969d283f582f0e045ba82d6767ae validated=true
table public.partner_api_check_links constraint partner_api_check_links_check_key: 905a5237c86fb5f6ff94ac291363762cbde3c0f01bef405389cdd7b7013f40ba validated=true
table public.partner_api_check_links constraint partner_api_check_links_claim_len: 60c31b7047538a5171368b29276164eab77a41d6898d5e8361b7714486bcf156 validated=true
table public.partner_api_check_links constraint partner_api_check_links_connection_id_fkey: bded43dc96cd9f3c501fee238f8433108894d1bb88512a3a3a94ba8acad2a5fe validated=true
table public.partner_api_check_links constraint partner_api_check_links_idempotency_key: 9a1bd9ed4281e9ed6b1de7aae4400cd3306bbadb29fc3b0a63c3210a37d67e22 validated=true
table public.partner_api_check_links constraint partner_api_check_links_idempotency_len: 5c5de976840f0ec3a29103a2fb39c8c46d509c4d145bbfde179e61d33aa298b0 validated=true
table public.partner_api_check_links constraint partner_api_check_links_pkey: 8c8464f42472e42ee190fc91ca8db79b5351d3a4609040516578d229c56f6fa5 validated=true
table public.partner_api_check_links constraint partner_api_check_links_reference_len: da9cd8de4f9162ca5d11966f4376d825abef0c5e88e3a649e006eb62f52366d7 validated=true
table public.partner_api_check_links constraint partner_api_check_links_request_hash: 9f9105062dd0882776fb8793ce8006ad3ef59e4c4a3e090b8ae4833af10125b8 validated=true
table public.partner_api_check_links index partner_api_check_links_check_idx: 372a65d6f1d89e955ef9ff5cf844cf905e256f4bee90cff2fb0cbf0dbd7d79ca
table public.partner_api_check_links index partner_api_check_links_check_key: 648caacb2ebefbea59b08d6e0aa7d468896ef0371c6d9f61986ca04bd7d950ee
table public.partner_api_check_links index partner_api_check_links_claim_idx: fb062fd3df29154f6d334eab21646d186fabf26688bb0ddee532a3e1870c9e48
table public.partner_api_check_links index partner_api_check_links_idempotency_key: 220899ca19859c08fc4b37381495be26d4785a0b0d1e0b146adcf25a8c93474c
table public.partner_api_check_links index partner_api_check_links_pkey: a4d9873412cc1ad7d07201423d0a94580b9011ab6f53844a2e9bcf548bd15939
table public.partner_api_check_links policies: 
table public.partner_api_check_links triggers: 
table public.partner_api_check_links acl: 
table public.partner_api_events: kind=r rls=true forced=false
table public.partner_api_events column id: uuid notnull=true default=eea9a3e7c2abe43835e2a6fdf92a7d1e6f145ad6dfbfd243fc5d395e5b390a33 acl=
table public.partner_api_events column sequence: bigint notnull=true default=- acl=
table public.partner_api_events column connection_id: uuid notnull=true default=- acl=
table public.partner_api_events column tenant_id: uuid notnull=true default=- acl=
table public.partner_api_events column check_id: uuid notnull=false default=- acl=
table public.partner_api_events column event_type: text notnull=true default=- acl=
table public.partner_api_events column dedupe_key: text notnull=true default=- acl=
table public.partner_api_events column payload: jsonb notnull=true default=- acl=
table public.partner_api_events column status: text notnull=true default=a89df8d14a00b7bd2ead7e86414dcd5232bff306786856171b38584e153bb73f acl=
table public.partner_api_events column attempts: integer notnull=true default=5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9 acl=
table public.partner_api_events column next_attempt_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.partner_api_events column claimed_at: timestamp with time zone notnull=false default=- acl=
table public.partner_api_events column last_status_code: integer notnull=false default=- acl=
table public.partner_api_events column last_error: text notnull=false default=- acl=
table public.partner_api_events column created_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.partner_api_events column delivered_at: timestamp with time zone notnull=false default=- acl=
table public.partner_api_events column finished_at: timestamp with time zone notnull=false default=- acl=
table public.partner_api_events identity sequence: kind=a sequence=public.partner_api_events_sequence_seq
table public.partner_api_events constraint partner_api_events_connection_id_fkey: bded43dc96cd9f3c501fee238f8433108894d1bb88512a3a3a94ba8acad2a5fe validated=true
table public.partner_api_events constraint partner_api_events_dedupe_key: 165194743cb65fc92ae90821011b5df8406f7998f79c88b3d2a23c0fc9d33d49 validated=true
table public.partner_api_events constraint partner_api_events_dedupe_len: 9fc6508a6b351da8415ec443d3038dc54f01694fb8b1126106e5bad21c91a5a9 validated=true
table public.partner_api_events constraint partner_api_events_pkey: 8c8464f42472e42ee190fc91ca8db79b5351d3a4609040516578d229c56f6fa5 validated=true
table public.partner_api_events constraint partner_api_events_sequence_key: 9f5190c350631a400dc17437f768d632a524c802802d16bf79abb4c9f5f0266d validated=true
table public.partner_api_events constraint partner_api_events_status: b79a89ece98595fbd95bc359b4ccbc312a89e78c812140ac29da9427dae9759c validated=true
table public.partner_api_events constraint partner_api_events_type: 7361ffa6540256a96900572dc9c92745dd2422e8f41f4fccd4ecbb0e1ecc3a8a validated=true
table public.partner_api_events index partner_api_events_connection_idx: 65fd107b75f248bf8101a9980ddcacfc739175080b49a851294bdd74bec3f055
table public.partner_api_events index partner_api_events_dedupe_key: 910a7c44e993e2d2c837d529fd2b86b5f93dbbcbd1c3d23cf07aea34d4d4fab4
table public.partner_api_events index partner_api_events_due_idx: 5e5e064bcf3672314444f20d8685882f8a7ee2b06f91214a3f4bc7bedcc097b5
table public.partner_api_events index partner_api_events_pkey: 9697ad21dc8135d099d54506b6bb073ab29add9802a89c5c6b14673486a03fdf
table public.partner_api_events index partner_api_events_sequence_key: 6712e2c9eb156be2c3169dc34813332d1755e25c334e1318b6bb9222747ec7a3
table public.partner_api_events policies: 
table public.partner_api_events triggers: 
table public.partner_api_events acl: 
table public.partner_api_rate_windows: kind=r rls=true forced=false
table public.partner_api_rate_windows column connection_id: uuid notnull=true default=- acl=
table public.partner_api_rate_windows column window_start: timestamp with time zone notnull=true default=- acl=
table public.partner_api_rate_windows column requests: integer notnull=true default=5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9 acl=
table public.partner_api_rate_windows constraint partner_api_rate_windows_connection_id_fkey: bded43dc96cd9f3c501fee238f8433108894d1bb88512a3a3a94ba8acad2a5fe validated=true
table public.partner_api_rate_windows constraint partner_api_rate_windows_pkey: 628bd4c7c56a25d0dfa280fdfd0035437cf44ed0df9ba835ccfb6f6deb5f77ed validated=true
table public.partner_api_rate_windows index partner_api_rate_windows_pkey: b24ed100c44c49881e39799a60418fc66924d4d9c1f4d191317fddaf1d5b0968
table public.partner_api_rate_windows policies: 
table public.partner_api_rate_windows triggers: 
table public.partner_api_rate_windows acl: 
trigger public.check_intake_items aws_partner_api_check_change: enabled=O def=b4fc87de8630fbafe9046aeeb2042086d87b7cbefb9ce08a90aac471d58dcf89
```

**Expected pre-state (both environments).** Everything SQL 187 creates absent:

```
release sql187 v1
function public.aws_partner_api_check_snapshot(uuid, uuid): absent
function public.aws_partner_api_enqueue(uuid, text, text, jsonb): absent
function public.aws_partner_api_caller_connection(uuid): absent
function public.aws_partner_api_authenticate(text, text): absent
function public.aws_partner_api_create_connection(uuid, uuid, text, text, text, text, text): absent
function public.aws_partner_api_set_webhook(uuid, text): absent
function public.aws_partner_api_revoke_connection(uuid): absent
function public.aws_partner_api_list_connections(uuid): absent
function public.aws_partner_api_find_request(uuid, text): absent
function public.aws_partner_api_link_check(uuid, uuid, text, text, text, text): absent
function public.aws_partner_api_get_check(uuid, uuid): absent
function public.aws_partner_api_list_checks(uuid, text, integer): absent
function public.aws_partner_api_list_events(uuid, bigint, integer): absent
function public.aws_partner_api_on_check_change(): absent
function public.aws_partner_api_events_claim(integer): absent
function public.aws_partner_api_event_finish(uuid, boolean, integer, text): absent
table public.partner_api_connections: absent
table public.partner_api_check_links: absent
table public.partner_api_events: absent
table public.partner_api_rate_windows: absent
trigger public.check_intake_items aws_partner_api_check_change: absent
```

That is `2148616af3371d6cea67bcfe0597cc26d768c0d62d1238e370624c809284256d` (`releaseStateHash('sql187', {})`), read back on PostgreSQL 16 by
`aws/tests/release-sql187-executor.test.mjs`. Each pin records its own environment's read; neither value is written
into a pin before a run reads it. Any other pre-state is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present`; `functions_owned_by_login` and `function_acl_replaceable` (each function absent, or owned by
the login with only the grants the file keeps or revokes); `function_results_match`;
`created_tables_absent_or_intended` (each of the four tables absent, or exactly as the file leaves it);
`altered_relations_owned_by_login` (`check_intake_items`: `DROP TRIGGER IF EXISTS` and `CREATE TRIGGER` need its
owner); `definer_can_write_relations` (`tenants`, `tenant_users`, `check_intake_items`: the login is a superuser or
BYPASSRLS, or owns them without FORCE ROW LEVEL SECURITY).

Post-conditions: the intended fingerprint; the functions and the four tables owned by the login; everything else in
schema `public` unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 187 and this engine first (executor package refresh through the guarded
   staging executor `deploy` mode, its own reviewed run; the package carries the file, the spec and the engine). Then
   `read-live` for `sql187-partner-api-connections`. Expected `already_applied` false, `precondition_failures` `[]`,
   `prerequisites_missing` `[]`, `predecessors` `{}`, live `2148616a…`. Otherwise stop. Record
   `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved `authorization`,
   `execute: true`, next free wave) in a reviewed change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/sql187-partner-api-connections-production-apply.mjs --inspect`; the one-shot's
   `--phase inspect` refuses at its pin step while the pin is `execute: false`). Expected `precondition_failures` `[]`,
   live `2148616a…`; otherwise stop. Record `production_inspect`, copy `live_definition_sha256` into
   `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`, set an owner-approved
   `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql187
   --approval-scope sql187 … --phase apply` with the owner's words (authorization phrase
   `ADD_PARTNER_API_CONNECTIONS`).
4. Record the apply and retire the pin (`execute: false`). Then the API routes and the webhook sender, each its own
   guarded Lambda step.

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that drops the
trigger, the sixteen functions and the four tables, after the API stops calling them. Until the API routes exist the
tables stay empty and the trigger queues nothing.
