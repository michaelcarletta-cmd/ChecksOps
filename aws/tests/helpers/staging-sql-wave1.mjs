/**
 * Staging apply wave 1 (owner approved 2026-10-17): the staging read-live pre-states recorded in
 * the staging pins. Every other release / library staging pin stays pending: SQL 29 and SQL 92 are
 * already applied in staging (read-live already_applied true), SQL 98 follows SQL 96 (shared
 * objects; wave 3), and SQL 95 / 97 follow their Lambdas (runbook steps 7-8; wave 4).
 */
export const STAGING_WAVE1 = Object.freeze({
  sql30: Object.freeze({ run: '39075094721', live: '37f22340383b1a5e1b1350fc602b2953c2bb72d32234456888616fd749cbf504', apply_run: '39080001060' }),
  sql90: Object.freeze({ run: '39078340362', live: '1af4b3ac3d933fa3e05e938853d93edc196d89c5e2f0b82bbd98a1843d65781c', apply_run: '39080157856' }),
  sql91: Object.freeze({ run: '39075362413', live: 'bdbc697f75e7a9c57c91c9ce12956800e92417a93acfbbaa0c2d1cf69542972e', apply_run: '39080306273' }),
  sql93: Object.freeze({ run: '39075623166', live: 'ef2ce6baec304517f50b063a3d11048492ae69d34122e26020063f0c53413eb9', apply_run: '39080438659' }),
  sql99: Object.freeze({ run: '39076376639', live: '4d174e86d8c9f0940a0d38da3e432676143dc34946e8d1619cfc36d8a9a834e9', apply_run: '39080577323' }),
  sql100: Object.freeze({ run: '39076502355', live: 'bdfc6b25d3f9f946e8261c3a8a1f873e7e00e84793f7c145f12eb1b9f78a6af3', apply_run: '39080713230' }),
  // Wave 2: re-read after all six wave-1 applies (main c8a79d554); applied 2026-10-18 at main 02fb97d5a.
  sql94: Object.freeze({ wave: 2, run: '39080904425', live: '724115983687d882d8240e8d06e4670bc6e24dbb16540d3134cc1ccc47d66af1', apply_run: '39082817752' }),
  sql96: Object.freeze({ wave: 2, run: '39081015501', live: '275400ff40caf1ff9d036e62f8bab687f82e9302622afef91f77a314c0f40f7f', apply_run: '39082957003' }),
  // Wave 3 (owner approved 2026-10-18): re-read after SQL 96 was applied (main 02fb97d5a); applied at main 2176f73ae.
  // Wave 4 (owner approved 2026-10-18): after their Lambdas went live on staging (auth-financial-totp /
  // admin-reset-totp for SQL 97; the ingest-shared-check 410 stub for SQL 95), re-read at main 23953055.
  sql97: Object.freeze({ wave: 4, approved: '2026-10-18', run: '39121540941', live: '80bbcae1bea54fd57035fa802ecf6940314681f0ce73f2bfd9a5d8514f8986f5' }),
  sql95: Object.freeze({ wave: 4, approved: '2026-10-18', run: '39121392809', live: '4e8f37453b8d6678ed067b8b24bf6b200c5000700742e62871941b2748ba1588' }),
  // Wave 5 (owner approved 2026-10-18): SQL 101 fixes SQL 90's invite insert order
  // (profiles_id_identity_fkey); re-read at main 0d4a7b8a8 after the executor carried it.
  sql101: Object.freeze({ wave: 5, approved: '2026-10-18', run: '39142701783', live: '1c7e1d52a88e4ddb93b751ec972eebfe17600a156d6e56968c9026aa41425c1a' }),
  // Wave 6 (owner approved 2026-10-18): SQL 102 replaces SQL 98's column guard (platform owner
  // tenant profile and member removal). No staging read-live yet (the executor must carry it
  // first): run and live stay null and the pin stays pending until a reviewed change records the
  // read-live run and pre-state here and in the pin (execute true), as wave 5 did for SQL 101.
  sql102: Object.freeze({ wave: 6, approved: '2026-10-18', run: '39161620576', live: 'd3b2cd30d9b06347c4a08febac3fce49732bd0babcacfeea0a2b49dbdc9cb752', apply_run: '39162625974' }),
  // Wave 7 (owner approved 2026-10-19, "do the SQL 104 staging pin"): SQL 104 grants
  // payment_idempotency_keys to checksops and authenticated (the grant SQL 91 omitted). Read at
  // main 4e7c78905 after the executor carried it: only checksops SELECT was held, so not applied.
  sql104: Object.freeze({ wave: 7, approved: '2026-10-19', run: '39296513948', live: '22b2d47df43b9fc831143e018022d0e94790cbd1e0406f0ab03443cd14652577' }),
  // Wave 8 (owner approved 2026-10-20, "approve SQL 105 staging"): SQL 105 grants the four
  // onboarding payment tables to checksops and authenticated (the grants SQL 91 omitted). Read at
  // main 4c13059bb after the executor carried it: checksops INSERT was missing on three tables.
  sql105: Object.freeze({ wave: 8, approved: '2026-10-20', run: '39429083380', live: 'fbbdae18762d3d8e2cbd43c070720cf5b04ef6344b5a956ee0fb1c3b4c1fc27a' }),
  // Wave 9 (owner approved 2026-10-21, "apply SQL 108 in production then ..."): SQL 108 lets
  // check_intake_items_funds_type_check accept the nine SPA funds_type values. Read at main
  // 20059c9d3 after the executor carried it: the Supabase five-value constraint, validated.
  sql108: Object.freeze({ wave: 9, approved: '2026-10-21', run: '39657370816', live: 'c83dcc9b97b84d294a743063adb0c1f5231f5c37ade2f00d65dc134a1d55cf00' }),
  // Wave 10 (owner approved 2026-10-21, "apply SQL 109 in production"): SQL 109 adds the Moov
  // transfer webhook writer. Read at main c92fe457b after the executor carried it: the function
  // absent, SQL 91 applied, the definer able to write both tables.
  sql109: Object.freeze({ wave: 10, approved: '2026-10-21', run: '39663914111', live: 'e0f02501f167f4bee2bbb8bc32c1e19b23deb5425a650c63102030531aa9a077' }),
  // Wave 11 (owner approved 2026-10-22, "Apply SQL 110 to staging"): SQL 110 adds the DELETE grant
  // on homeowner_ledger_tokens and the public homeowner upload writer. Read at main 6cf4c2f6b after
  // the executor carried it: the writer absent, no DELETE grant, the definer able to write all three tables.
  // Applied by the guarded staging executor run 39838878110 (receipt 3fdbb3d3… -> ae039876…).
  sql110: Object.freeze({ wave: 11, approved: '2026-10-22', run: '39836749684', live: '3fdbb3d323c1c0edab0c2ee7e4a6c1b08aa30c1a021c7d81899e95a616f186fd', apply_run: '39838878110' }),
  // Wave 12 (owner approved 2026-10-22, "Owner approved the SQL 111 staging apply on 2026-10-22"):
  // SQL 111 adds the five tenant referral functions. Read at main 323206af2 after the executor
  // carried it: the functions absent, the definer able to write referral_events and tenants.
  // Applied by the guarded staging executor run 39877945144 (receipt b78704b4… -> 0ca62915…).
  sql111: Object.freeze({ wave: 12, approved: '2026-10-22', run: '39874593011', live: 'b78704b4d46b3ca88146d8368e09c630ead8930d3717e89287bf07bb46b86978', apply_run: '39877945144' }),
  // Wave 13 (owner approved 2026-10-23, "applying SQL 112 for parity."): SQL 112 grants the Moov
  // invoice tables to checksops and authenticated. Read at main c74e7264c after the executor
  // carried it: checksops SELECT only on both tables, authenticated none of the pinned lines.
  // Applied by the guarded staging executor run 39967007467 (receipt c606d5ed… -> 7caba5ba…).
  sql112: Object.freeze({ wave: 13, approved: '2026-10-23', run: '39963348904', live: 'c606d5eda318a2336d5885b3675339ee98aed761c3aa620a7ced759b3c5eeb89', apply_run: '39967007467' }),
  // Wave 14 (owner approved 2026-10-23, "Apply SQL 113 to staging"): SQL 113 production payee
  // setup. Read at main ac2860a5a after the executor carried it: the six functions and seven payee
  // columns absent, checksops SELECT and UPDATE on external_payment_recipients.
  // Applied by the guarded staging executor run 40022413642 (receipt 88787a89… -> 5984d321…).
  sql113: Object.freeze({ wave: 14, approved: '2026-10-23', run: '40018316361', live: '88787a89c85585f25c18ea31d60740a6526522377a1b0d7b02e7902fe18970c1', apply_run: '40022413642' }),
  // Wave 15 (owner approved 2026-10-25, "approve SQL 114 staging apply"): SQL 114 grants UPDATE on
  // six stakeholder_accounts columns to checksops and authenticated. Read at main cfc0829e5 after the
  // executor carried it (deploy run 40152534378): no column grant on any of the six.
  // Applied by the guarded staging executor run 40154043207 (receipt 8b5d1d4d… -> 809eba9b…).
  sql114: Object.freeze({ wave: 15, approved: '2026-10-25', run: '40152706123', live: '8b5d1d4d49188412317a60036a392c27727852b246a1d59a9c2807cb17186e00', apply_run: '40154043207' }),
  // Wave 16 (owner approved 2026-10-25, "Approve SQL 115 staging apply"): SQL 115 replaces
  // sync_provider_stakeholder_account(uuid) so a tenant keeps one active partner payout. Read at
  // main f5cc9ec after the executor carried it (deploy run 40240193453): the restored supabase
  // body, EXECUTE to PUBLIC and the owner.
  sql115: Object.freeze({ wave: 16, approved: '2026-10-25', run: '40240434651', live: '6dbf58792a5eb0f9863ac0a6e88265de6ec9931a9e7a31bac21d7b71f643bba0' }),
  // Wave 17 (owner approved 2026-10-26, "Approve SQL 116 staging apply and merge when green"): SQL 116
  // adds moov_onboarding_profiles.industry. Read at main d8d4e3b after the executor carried it
  // (deploy run 40335727438): no industry column, SQL 91 in place.
  // Applied by the guarded staging executor run 40339373370 (receipt d145c18e… -> c99fc953…).
  sql116: Object.freeze({ wave: 17, approved: '2026-10-26', run: '40336144625', live: 'd145c18e29fb0e309222d250e270f5750be7f23a8cbe336190d5c9d7bfd7d9dd', apply_run: '40339373370' }),
  // Wave 18 (owner approved 2026-10-27, "SQL 117 to production" and "Go"): SQL 117 adds
  // tenant_deactivations and the platform-owner tenant lifecycle functions. Read at main 9d6f164
  // after the executor carried it (deploy run 40431581944): the table and the six functions absent.
  // Retired 2026-10-27: the staging apply (run 40434533070) rolled back (UNRELATED_MUTATION
  // intended_state: the new table kept default-privilege grants); SQL 118 replaces it.
  sql117: Object.freeze({ wave: 18, approved: '2026-10-27', run: '40431777849', live: 'dcfcb810a7d016f63451a3cf6ec00982be2f555fae087871885e49cc4b501956', retired: 'Retired 2026-10-27: superseded by SQL 118 after staging apply run 40434533070 rolled back; never applied' }),
  // Wave 19 (owner approved 2026-10-27, "Start the SQL 118 tooling PR" and "Go"): SQL 118 replaces
  // the retired SQL 117 (tenant_deactivations with every non-owner grant revoked, and the
  // platform-owner tenant lifecycle functions). Read at main 7cd3272 after the executor carried it
  // (deploy run 40436720850): the table and the six functions absent.
  // Applied by the guarded staging executor run 40438147297 (receipt 1b5eec31… -> 6f9e2ef3…).
  sql118: Object.freeze({ wave: 19, approved: '2026-10-27', run: '40436888477', live: '1b5eec31635d869abbabc9d4584674ee5852a27689629d9c199627d7c8653cde', apply_run: '40438147297' }),
  // Wave 20 (owner approved 2026-10-27, "Deploy SQL 120 to staging"): SQL 120, usage events at
  // Check Alt approval and at send time. Read at main 6505198 after the executor carried it (deploy
  // run 40544852676): the five functions and two triggers absent, a unique index already covering
  // check_billing_events (payment_transfer_id, event_type).
  sql120: Object.freeze({ wave: 20, approved: '2026-10-27', run: '40545376358', live: 'f3c1dd26888ac9fce91721cad698d39ee99cdca80c4a7888f9cfea9043171e9d', apply_run: '40547527832' }),
  // Wave 21 (owner approved 2026-10-27, "start the SQL 121 and 122 staging applies"): SQL 121, the
  // cash-job grants and the Check Alt cash-job payment trigger, and SQL 122, the Mortgage Desk return
  // to the tenant. Read at main d20d599 after the executor carried both (deploy run 40587866121).
  // SQL 121: the new function and its trigger absent, checksops already holding SELECT / INSERT /
  // UPDATE / DELETE on the three cash-job tables, sync_cash_job_check_payment() with the reviewed body
  // but not SECURITY DEFINER and EXECUTE to PUBLIC. SQL 122: the six functions and
  // mortgage_handling_requests.return_emailed_at absent.
  sql121: Object.freeze({ wave: 21, approved: '2026-10-27', run: '40588277757', live: '084deae36bb533c91124d12698b1adb29e5fa7b9ff53932aa293537bc573e76e', apply_run: '40591140684' }),
  sql122: Object.freeze({ wave: 21, approved: '2026-10-27', run: '40588288300', live: 'e13856d7a75483b5785b6e791fd83fbe9da9a1b09f6c819480cee54388a62609', apply_run: '40591701699' }),
  // Wave 22 (owner approved 2026-10-28, "Yes open both PRs"): SQL 123, a Check Alt deposit moves its
  // check to Deposited (Returned when rejected after approval). Read at main 6a7270f after the
  // executor carried it (deploy run 40714754418): the two functions and the trigger absent, no
  // approved check left to move.
  sql123: Object.freeze({ wave: 22, approved: '2026-10-28', run: '40717225525', live: 'b584e1cd4352837eb5515cd07e76900e055637d11c29214db036f912e6b6f6b9' }),
  // Wave 23 (owner approved 2026-10-28, "start the SQL 124 staging apply"): SQL 124, Mortgage Desk
  // send-for-signature, reads and timeline. Read at main 3606348 after the executor carried it (deploy
  // run 40754334967): the eight functions absent, every prerequisite present, the definer writes possible.
  sql124: Object.freeze({ wave: 23, approved: '2026-10-28', run: '40754712957', live: '59fe6907e23de341e97d4aec548203d0cd7f7cf320b009e0e440d247d82a4db2' }),
  // Wave 24 (owner approved 2026-10-29, "open the SQL 125 staging pin PR"): SQL 125, security_invoker
  // on the four deposit views (security audit). Read at main a0c5c51 after the executor carried it
  // (deploy run 40885862573): the four views present with the reviewed definitions and no options.
  // Applied by run 40892707444 (main 4f26c14, executor deploy run 40892051066): receipt 9b31cf5d ->
  // a041efa5 (intended); read-live run 40893116553 at the intended fingerprint.
  sql125: Object.freeze({ wave: 24, approved: '2026-10-29', run: '40886747687', live: '9b31cf5dad3f82bf69fcddd03e0c26c0dc0fdd5ff6bd40137d1af316f1fd6541', apply_run: '40892707444' }),
  // Wave 25 (owner approved 2026-10-29, "start SQL 126 on staging"): SQL 126, the thirteen Supabase-era
  // SECURITY DEFINER reads check their caller (security audit finding 4). Read at main 7d33d5c after the
  // executor carried it (deploy run 40917101622): the supabase bodies, EXECUTE PUBLIC and the owner.
  // Applied by run 40921170890 (main 7422c69, executor deploy run 40920738142): receipt 04106521 ->
  // 3aebf853 (intended); read-live run 40921576727 at the intended fingerprint.
  sql126: Object.freeze({ wave: 25, approved: '2026-10-29', run: '40917478177', live: '04106521263eeeb423ac2c0dfbf5e1f1af5a52c89501b63ac742d6b25c5e1612', apply_run: '40921170890' }),
  // Wave 26 (owner approved 2026-10-29, "start the SQL 127 staging apply"): SQL 127, homeowners sign
  // their checks and documents from the claim portal. Read at main f0264d9 after the executor carried it
  // (deploy run 40947474906): SQL 83's endorse capability and pending_signatures bodies, the portal
  // signer absent, every prerequisite present, the definer writes possible.
  sql127: Object.freeze({ wave: 26, approved: '2026-10-29', run: '40947834848', live: '4b4af399a73a25e191d2f914cc074a3744c84fffbc8ce3e55f2adec2cf93dfe0' }),
  // Wave 27 (owner approved 2026-10-30, "start SQL 128 staging"): SQL 128, contractor verification reads
  // the Compliance & Docs uploads. Read at main add2bbfc9 after the executor carried it (deploy run
  // 41041668169): the restored supabase contractor_verification_status (state different) and the orphan
  // _trg_recompute_contractor_tier_from_docs() present, every prerequisite present.
  sql128: Object.freeze({ wave: 27, approved: '2026-10-30', run: '41042517205', live: '8bd6b42d189ff05b77e19d178ddba0229a0d2b6bca0a2d1d98221774fa8fbc5f' }),
  // SQL 129: retired before any approval (owner 2026-10-30, "New combined fix"). Its read-live (run
  // 41081764481, main f2bb55b1) read the function without PUBLIC EXECUTE, which the file keeps and its
  // fingerprint names, so the apply would roll back; SQL 130 replaces it. No pre-state was recorded.
  sql129: Object.freeze({ run: null, retired: 'Retired 2026-10-30: superseded by SQL 130 after staging read-live run 41081764481 found no PUBLIC EXECUTE; never applied' }),
  // Wave 28 (owner approved 2026-10-30, "continue with SQL 130 staging"): SQL 130, the financial TOTP
  // rate limit accepts code_check and PUBLIC EXECUTE is revoked. Read at main 81b188b97 after the
  // executor carried it (deploy run 41087238803): the proposed file's body with EXECUTE for checksops
  // and the owner only (state different), the same state SQL 129's read-live run 41081764481 read.
  sql130: Object.freeze({ wave: 28, approved: '2026-10-30', run: '41087643551', live: 'cb2fd65bb580f9338cab728c2507a32b7589aee5e702d117c31e1862f98a5a19' }),
  // SQL 131: no wave; its staging read-live (run 41107844336) found the intended state already (already_applied
  // true), so no staging apply was authorized and its staging pin stays pending.
  // Wave 29 (owner approved 2026-10-30, "continue with SQL 132 staging"): SQL 132, the financial TOTP
  // code-check lockout counter. Read at main 546dd7cb8 after the executor carried it (deploy run
  // 41113385981): financial_totp_count_code_check(uuid) absent, every prerequisite present,
  // predecessors.sql130 true, the definer write ok (the pre-state the executor test derives).
  sql132: Object.freeze({ wave: 29, approved: '2026-10-30', run: '41113777003', live: 'e1a1d4edb115e3fa0881112e6759c2d7ee1e9d8c6b3e24a7611b655dcf75741f' }),
  // Wave 30 (owner approved 2026-10-30, "continue with SQL 133 staging"): SQL 133, the financial TOTP
  // teammate reset. Read at main 564b7baee after the executor carried it (deploy run 41129102846):
  // financial_totp_admin_reset_enrollment(uuid, uuid) absent, every prerequisite present, no predecessor,
  sql133: Object.freeze({ wave: 30, approved: '2026-10-30', run: '41129536538', live: 'f3b1671e8617df78a20600b43fcfc6636739d78f235ef78d1cc7d1d68f2f909d' }),
  // Wave 30 (owner approved 2026-10-30, "start the SQL 134 staging apply"): SQL 134, the Loss Draft
  // escrow and draw column grants. Read at main 564b7baee with the executor current (inspect run 41130389562):
  // none of the fourteen columns granted, every prerequisite present (the pre-state the executor test derives).
  sql134: Object.freeze({ wave: 30, approved: '2026-10-30', run: '41130749260', live: '7827f4c87e5bc9e7bd0def01d5f201a0a1fc26365480921896aa452e1403466d' }),
  // Wave 31 (owner approved 2026-10-31, "the SQL 135 staging pin", then "apply SQL 135 in staging"): SQL 135,
  // the check create INSERT grant. Read at main c92da0bc5 after the executor carried it (deploy run
  // 41214086396): SQL 50's authenticated and checksops INSERT on its twenty columns, SQL 89's checksops
  // UPDATE on seventeen, claim_id and the cash-job columns ungranted (SQL 51 never run in staging; the
  // pre-state the executor test derives), every prerequisite present, no predecessor.
  sql135: Object.freeze({ wave: 31, approved: '2026-10-31', run: '41214330222', live: '4dac49398757060deee5d636f193059e30cbe1ffdb33890122f79f026d144f33' }),
  // Wave 32 (owner approved 2026-10-31, "record the SQL 137 staging pin"): SQL 137, the platform owner from
  // the identity account only. Read at main 7d845915e after the executor carried it (deploy run 41234041020):
  // is_platform_owner() with EXECUTE for PUBLIC, authenticated, checksops and the owner, checksops UPDATE on
  // identity_accounts, every prerequisite present, no predecessor. NOT the pre-state the executor test derives
  // (7349393d..., aws/rls/sql/10's body with those grants): the grants match, the live function definition does not.
  sql137: Object.freeze({ wave: 32, approved: '2026-10-31', run: '41234275408', live: 'a2c2d856a21c52d47544fad05e0f0275a24a093421c8a7a7fbeea0e4bb329dfc' }),
  // Wave 33 (owner approved 2026-10-31, "record the SQL 138 staging pin"): SQL 138, the payee setup link
  // closed once the payee is verified. Read at main ca7de0ab9 after the executor carried it (deploy run
  // 41239673718): aws_public_payee_record(text, text, jsonb) with EXECUTE for checksops and the owner,
  // predecessors.sql113 true, no successor applied, every prerequisite present, both definer writes ok
  // (the pre-state the executor test derives).
  sql138: Object.freeze({ wave: 33, approved: '2026-10-31', run: '41239902526', live: 'ec36c29e3472a9777b4a1d08ff7c3da5c00b1dc70cb4b754ef5b04ff0e73633c' }),
  // Wave 34 (owner approved 2026-11-01, "record the SQL 136 staging pin"): SQL 136, the money-table RESTRICTIVE
  // write gate. Read at main 0e7488263 after #1498's API was live in staging (rebuild run 41313204838) and the
  // executor carried it (deploy run 41313488374): the gate function and 72 policies absent, every prerequisite
  // present, the four catalog counts 0 (the pre-state the executor test derives).
  sql136: Object.freeze({ wave: 34, approved: '2026-11-01', run: '41313668204', live: '6b404964de5ee203e126bc3ce78395c9a9e2fbf3a1e41eb0b5ccd8fa3e3ea150' }),
  // Wave 35 (owner approved 2026-11-02, "record the SQL 139 staging pin"): SQL 139, the billing account write
  // policy back to SQL 24's tenant-write contract. Read at main 383f8a89 after the executor carried it (deploy run
  // 41367591449): already_applied false, every prerequisite present, the three catalog counts 1. The live drifted
  // policy, whose text is unknown: NOT derivable, recorded as the read-live reported it.
  sql139: Object.freeze({ wave: 35, approved: '2026-11-02', run: '41367825238', live: '8727ecb1f834f9623c1ea7f568621f64a4212dadf3d28a5a7741a6a542cdb22f' }),
  // Wave 36 (owner approved 2026-11-02, "record the SQL 140 staging pin"): SQL 140, the automatic funding settings
  // write grants. Read at main d2b7fb756 after the executor carried it (deploy run 41451778243): already_applied
  // false, every prerequisite present, all thirteen columns without a column grant. Equal to the derived pre-state.
  sql140: Object.freeze({ wave: 36, approved: '2026-11-02', run: '41452217978', live: 'fa08a3db73806391d757885c9165d0f1bf56a4571a22b1a32e2e63c73578952d' }),
  // Wave 37 (owner approved 2026-11-04, "record the SQL 142 staging pin"): SQL 142, tenant admins may add and edit
  // the shared mortgage company directory. Read at main 7e17ab760 after the executor carried it (deploy run
  // 41926865597): already_applied false, every prerequisite present, both policies absent. Equal to the derived
  // pre-state.
  sql142: Object.freeze({ wave: 37, approved: '2026-11-04', run: '41927312617', live: 'ae3be52e6cdd57b9ba779e573a0e1cdab53c793a63893044fb124efbe81238f3' }),
  // Wave 38 (owner approved 2026-11-05, "record the SQL 143 staging pin"): SQL 143, any member or active mortgage
  // desk agent may add, edit and delete unused mortgage companies. Read at main 6498b1fb0 after the executor carried
  // it (deploy run 42019363178): already_applied false, precondition_failures [], SQL 142's two policies present.
  // Equal to the derived pre-state.
  sql143: Object.freeze({ wave: 38, approved: '2026-11-05', run: '42020037212', live: 'c62a1b0b337cca713cd8551f1a1c70f507ef451e40731baa6e8479abae51038d', apply_run: '42023495275' }),
  // Wave 39 (owner approved 2026-11-06, "record the SQL 144 staging pin"): SQL 144, an organization reads the send legs
  // another organization addressed to it (get_tenant_incoming_transfers). Read at main b5912204f after the executor
  // carried it (deploy run 42303787295): already_applied false, precondition_failures [], the function absent.
  // Equal to the derived pre-state.
  sql144: Object.freeze({ wave: 39, approved: '2026-11-06', run: '42304378701', live: '428d394e88ce45840806f7a6c93ed63d40178c0376c8a70843197bf28dccb88e' }),
  // Wave 40 (owner approved 2026-11-07, "record the SQL 145 staging pin"): SQL 145, the platform owner's fee
  // collection saves its payment_transfers leg (aws_platform_owner_insert_billing_collection_leg). Read at main
  // ddb8b1d50 after the executor carried it (deploy run 42330773622): already_applied false, precondition_failures [],
  // the function absent. Equal to the derived pre-state.
  sql145: Object.freeze({ wave: 40, approved: '2026-11-07', run: '42331198486', live: 'c622469dcfbfc0ad8f54c0bb038457b9eb3247a17ee0c855390ddc709ee1d594' }),
  // Wave 41 (owner approved 2026-11-07, "record the SQL 146 staging pin"): SQL 146, the Moov status catch-up locks its
  // rows and writes a fee leg's status (aws_moov_catch_up_lock_rows, aws_moov_apply_collection_leg_status). Read at
  // main 73610863c after the executor carried it (deploy run 42402669624): already_applied false,
  // precondition_failures [], both functions absent. Equal to the derived pre-state.
  sql146: Object.freeze({ wave: 41, approved: '2026-11-07', run: '42403055167', live: '1ef789645da5ce865cbb095bea1eff6775a4bedc87251e8152f41a771e659c40' }),
  // Wave 42 (owner approved 2026-11-10, "record the SQL 147 staging pin"): SQL 147, a payment made outside ChecksOps is
  // recorded as a completed batch and settled external_check splits (aws_record_external_disbursement). Read at main
  // 3fe023b75 after the executor carried it (deploy run 42830157593): already_applied false,
  // precondition_failures [], the function absent. Equal to the derived pre-state.
  sql147: Object.freeze({ wave: 42, approved: '2026-11-10', run: '42833250784', live: 'a60b06089007f083007ac7b24ae41cdd1cd33b0cbd04c63985c09faa9b666286' }),
  // Wave 43 (owner approved 2026-11-10, "record the SQL 148 staging pin and merge it when green"): SQL 148, a 2nd
  // mortgagee can be sent to the Mortgage Desk while the 1st request is open (the per-check open-request index re-keyed
  // on the endorsement order; aws_link_second_mortgagee). Read at main 952c4139e after the executor carried it (deploy
  // run 42900220555): already_applied false, precondition_failures [], the function absent and the index at the
  // Supabase definition (supabase_20260715110727). Equal to the derived pre-state.
  sql148: Object.freeze({ wave: 43, approved: '2026-11-10', run: '42901109448', live: '508588e6cd7d48ca74411aba8e0220842e0490bde69a881d362966f77e54d862' }),
  // Wave 44 (owner approved 2026-11-11, "record the SQL 150 staging pin and merge it when green"): SQL 150, a payment
  // made outside ChecksOps can be recorded up to the check amount (aws_record_external_disbursement without the PA fee).
  // Read at main 1ecbe3452 after the executor carried it (deploy run 42927303051): already_applied false,
  // precondition_failures [], the function exactly as SQL 147 left it. Equal to the derived pre-state.
  sql150: Object.freeze({ wave: 44, approved: '2026-11-11', run: '42928033292', live: '650ad0d486b5eebdf647e4c25a56c8776ed7a412d8735cfc83aad1d449b959fa' }),
  // Wave 45 (owner approved 2026-11-11, "record the SQL 152 staging pin and merge it when green"): SQL 152, the $0.30
  // invoice fee and $2.00 failed deposit fee recorded as usage events (SQL 149 plus the revoke of every non-owner grant
  // on its new table). Read at main 6d19dad33 after the executor carried it (deploy run 42945571224): already_applied
  // false, precondition_failures [], everything absent. Equal to the derived pre-state.
  sql152: Object.freeze({ wave: 45, approved: '2026-11-11', run: '42945948226', live: '99c391367eaf941dae2a89cf78d72ae87fff5559d2fc3c26ad7acc691f1a4a5e' }),
  // Wave 46 (owner approved 2026-11-11, "Record the SQL 154 staging pin and merge it when green"): SQL 154, the optional
  // Starter Package (SQL 151, never applied, plus EXECUTE on aws_starter_package_checks_used for checksops). Read at main
  // a21972a85 after the executor carried it (deploy run 43032760894): already_applied false, precondition_failures [],
  // prerequisites_missing [], SQL 102's guard and everything else absent. Equal to the derived pre-state.
  sql154: Object.freeze({ wave: 46, approved: '2026-11-11', run: '43033279908', live: '05fb0b9959f677fb828ee1efaf7ffce3513ea83e6d5ed071417a7511be3231ca' }),
  // Wave 47 (owner approved 2026-11-11, "Record the SQL 155 staging pin and merge it when green"): SQL 155, the claim
  // owner stamp production already runs (adopted from the unmerged PR #429). Read at main d0548d4af after the executor
  // carried it (deploy run 43076433402): already_applied false, precondition_failures [], prerequisites_missing [], both
  // functions and the trigger absent. Equal to the derived everything-absent state.
  sql155: Object.freeze({ wave: 47, approved: '2026-11-11', run: '43077253195', live: 'd63969e2ef8e5c809f2e107c41b61d87b3bedba5fe7a059b2dabb66f65604f54' }),
  // Wave 48 (owner approved 2026-11-11, "Record the SQL 156 staging pin and merge it when green, then apply SQL 156 in
  // staging"): SQL 156, the Mortgage Desk's shared-check library reads. Read at main 79e55a79a after the executor carried it
  // (deploy run 43106587111): already_applied false, precondition_failures [], prerequisites_missing [], both functions
  // absent. Equal to the derived everything-absent state.
  sql156: Object.freeze({ wave: 48, approved: '2026-11-11', run: '43107339208', live: '44259316206f9f591ce8f3a6d63b8627add30153669f612acf539e3eec6cda12' }),
  // Wave 49 (owner approved 2026-11-11, "record the SQL 153 staging pin" and "merge it when green"): SQL 153, the 2nd
  // mortgage company fee's index and invoice columns. Read at main 830cc142c with the executor current (deploy run
  // 43113284610): already_applied false, precondition_failures [], prerequisites_missing [], event_type_checks 0, the index
  // and both columns absent. Equal to the derived state.
  sql153: Object.freeze({ wave: 49, approved: '2026-11-11', run: '43115484335', live: 'b2bf6d325a5a50683acc8ecdaef39ec763b591f8db9f10e7d6fe02f9525cb0c3' }),
  // Wave 50 (owner approved 2026-11-12, "approve SQL 158", then the staging pin merge and apply): SQL 158, Tenant Management's
  // Mortgage Desk oversight and private agent notes. Read at main bfdb9126c after the executor carried it (deploy run
  // 43221459029): already_applied false, precondition_failures [], prerequisites_missing [], the table and all six functions
  // absent. Equal to the derived everything-absent state.
  sql158: Object.freeze({ wave: 50, approved: '2026-11-12', run: '43221906020', live: 'ed94cf62003c8ef29667a8b79dd081f8e0491bde28cf8ec1acee1154b877e233' }),
  // Wave 52 (owner approved 2026-11-12, "A new SQL 161 that gives staging that one permission, then SQL 160" and "Merging the
  // SQL 161 PR"): SQL 161, EXECUTE for checksops on tg_record_mortgage_handling_billing(), applied before SQL 160's wave 51.
  // Read at main 1681b943 with the executor current (deploy run 43314468325): already_applied false, precondition_failures [],
  // prerequisites_missing [], the ACL PUBLIC and the owner (grantor the owner). Equal to the derived staging pre-state.
  // Wave 51 (owner approved 2026-11-12, "start SQL 160 yes", "apply SQL 160 in staging"): SQL 160, no additional-check
  // Mortgage Desk charge or pay and no $4 fee for a check deposited outside ChecksOps. Read at main 4cd25dac with the executor
  // current, after SQL 161's staging apply (run 43349438014): already_applied false, precondition_failures [],
  // prerequisites_missing []; the four functions' ACLs as production's. Equal to the production pre-state.
  sql160: Object.freeze({ wave: 51, approved: '2026-11-12', run: '43350223533', live: '3a8bb0b11d59688642c98ace91bb15c562c362eea00b2ae9c73a166fee365229' }),
  sql161: Object.freeze({ wave: 52, approved: '2026-11-12', run: '43315046187', live: '72031400264a910912cecd832ac0bf8486da7b67acfd036bc66aff6820258448' }),
  // Wave 53 (owner approved 2026-11-13, "run the SQL 162 staging read" and "open the SQL 162 staging pin PR"): SQL 162, the
  // partner's read of which shared checks the sharing organization paid from by a send to someone else. Read at main
  // d555e2977 with the executor current (deploy run 43333551422): already_applied false, precondition_failures [],
  // prerequisites_missing [], the function absent, payment_transfers and shared_checks reachable. Equal to the derived pre-state.
  sql162: Object.freeze({ wave: 53, approved: '2026-11-13', run: '43334326464', live: 'eb3a290173a156be3757f03c0217b4548bffe713f582cdc6f32b676e91317e4f' }),
  // Wave 54 (owner approved 2026-11-13, "Start the SQL 163 staging refresh and read-live" and "Do the SQL 163 staging pin and
  // apply"): SQL 163, the Mortgage Desk agent's read of the request's check and homeowner timeline and the homeowner link.
  // Read at main 79ae218c6 with the executor current (deploy run 43355657339): already_applied false, precondition_failures
  // [], the three functions absent. Equal to the derived pre-state.
  sql163: Object.freeze({ wave: 54, approved: '2026-11-13', run: '43355976887', live: '23d41c1086f3f15412a5d374e056eaaf1bef7f428d81b0ffbdda666a5250de87' }),
  // Wave 55 (owner approved 2026-11-13, "Start the SQL 164 staging refresh and read-live" and "Do the SQL 164 staging pin and
  // apply"): SQL 164, the transfer-to-bank wallet_withdrawal leg and the tenant's limits. Read at main 6abf428bb with the
  // executor current (deploy run 43438851836): already_applied false, precondition_failures [], SQL 109's function, the
  // columns and checks absent. Equal to the derived pre-state.
  sql164: Object.freeze({ wave: 55, approved: '2026-11-13', run: '43439497274', live: '51e721c14833afe91c1236bd618735b2adb75e7acc2f01b03c109c98ab9c19d7' }),
  // Wave 56 (owner approved 2026-11-13, "Start SQL 141 vendor payees" and "Do the SQL 141 staging pin and apply"): SQL 141,
  // permanent vendors and vendor payees by Partner Code. Read at main a03684a89 with the executor current (inspect run
  // 43473964416, CodeSha256 72R3n5ta...): already_applied false, precondition_failures [], prerequisites_missing [], both
  // tables, both policies and the three functions absent. Equal to the derived pre-state.
  sql141: Object.freeze({ wave: 56, approved: '2026-11-13', run: '43474483441', live: '16522f0a99f22410a73e4a80e10e48a10a08162171345d72e0f72bc47338982f' }),
  // Wave 57 (owner approved 2026-11-13, "Start the SQL 165 staging refresh and read-live" and "Do the SQL 165 staging pin and
  // apply"): SQL 165, the vendor payee lookup and vendor payroll runs. Read at main 31c0c874b with the executor current
  // (deploy run 43506159674, CodeSha256 cE42JmZv...): already_applied false, precondition_failures [], prerequisites_missing [].
  // Equal to the derived pre-state.
  sql165: Object.freeze({ wave: 57, approved: '2026-11-13', run: '43506600170', live: '3a6d086e37c04740397c0b6a99d558ed0a5e907c296f8a99a71ae323acdca248' }),
  // Wave 58 (owner approved 2026-11-14, "apply SQL 166 and SQL 167 in staging"): SQL 166, the Mortgage Desk agent switches
  // the loss draft between Monitored and Not Monitored. Read at main 3239508c with the executor current (inspect run
  // 43622613027, deploy run 43622915623, CodeSha256 BGu9krtX... -> 4gH9sgaz...): already_applied false, precondition_failures
  // [], prerequisites_missing [], the function absent. Equal to the derived pre-state. Applied by run 43627727453 (main
  // 84dd7e549; receipt before 11a10b33..., after 5c8e030f... = intended; the production pin's staging_acceptance, #1909).
  sql166: Object.freeze({ wave: 58, approved: '2026-11-14', run: '43623201872', live: '11a10b33e6a5a46ea98934487cd9e941ddfe6b232ca6c7d4debad8c2f033f608', apply_run: '43627727453' }),
  // Wave 59 (owner approved 2026-11-14, "apply SQL 166 and SQL 167 in staging"): SQL 167, claim_ledger_relink_check moves a
  // not-yet-deposited check to the existing claim its corrected number names. Read at main 3239508c with the executor
  // current (deploy run 43622915623): already_applied false, precondition_failures [], prerequisites_missing [], the
  // function absent. Equal to the derived pre-state.
  // Applied in staging by run 43628481801 (receipt 45b7f3a9... -> 3aebf662... = intended; read-live 43628751159 already_applied
  // true; recorded as staging_acceptance in ops/deployment-guard/sql167-claim-ledger-relink-check-production-apply.json).
  sql167: Object.freeze({ wave: 59, approved: '2026-11-14', run: '43623494491', live: '45b7f3a90b7613a53af9e72b569d59f16cdb0de40119ecd6fbe6f2213ea19343', apply_run: '43628481801' }),
  // Wave 60 (owner approved 2026-11-16, "apply SQL 168 in staging"): SQL 168, a new check on a claim the Mortgage Desk
  // handles is routed to the same active agent. Read at main 5e2d6fe4e with the executor current (inspect run 43871619672,
  // deploy run 43872142937, CodeSha256 0KNPXGrb... -> Ul6WPHdS...): already_applied false, precondition_failures [],
  // prerequisites_missing [], the functions and triggers absent. Equal to the derived pre-state.
  // Applied in staging by run 43882991880 (receipt a364af9a... -> 60326558... = intended; read-live 43883462531 already_applied
  // true; recorded as staging_acceptance in ops/deployment-guard/sql168-mortgage-desk-same-agent-new-check-production-apply.json).
  sql168: Object.freeze({ wave: 60, approved: '2026-11-16', run: '43878936321', live: 'a364af9a300c5e617db353e67e3f37a18691a27f10d9349d506471067a31ef33', apply_run: '43882991880' }),
  // Wave 61 (owner approved 2026-11-16, "apply SQL 169 in staging"): SQL 169, deleting a check keeps its charges
  // (check_billing_events_check_intake_item_id_fkey ON DELETE SET NULL). Read at main 294055a93 with the executor current
  // (inspect run 43917310640, deploy run 43917926456, CodeSha256 aU0HiKBL... -> DA2QdHRx...): already_applied false,
  // precondition_failures [], prerequisites_missing [], the ON DELETE CASCADE key. Equal to the derived pre-state.
  sql169: Object.freeze({ wave: 61, approved: '2026-11-16', run: '43919046029', live: 'f7530ea5e4b9ff3d8dc74911ffeadfe9b38dd6fd867ca3edacbc9ec65c8c4a40' }),
  // Wave 62 (owner approved 2026-11-19, "approve the SQL 170 staging apply"): SQL 170, endorsement email status and link
  // opened on check_endorsements. Read at main 17632da1f with the executor current (inspect run 44562828532, deploy run
  // 44567896532, CodeSha256 8i2ZsahmH... -> 50KumbQJ...): already_applied false, precondition_failures [],
  // prerequisites_missing [], the columns, index and functions absent. Equal to the derived pre-state.
  sql170: Object.freeze({ wave: 62, approved: '2026-11-19', run: '44569070362', live: '747d10df6bd187e566fff75f14e2c2be43f14e350e70a7fabb8457931a3a7dc4' }),
  // Wave 63 (owner approved 2026-11-19, "approve the SQL 171 staging apply"): SQL 171, device push tokens. Read at main
  // 5b1beac6f with the executor current (inspect run 44608135543, deploy run 44609532435, CodeSha256 0MpkBqG5... ->
  // w7QtT7Tb...): already_applied false, precondition_failures [], prerequisites_missing [], the table and both
  // functions absent. Equal to the derived pre-state.
  sql171: Object.freeze({ wave: 63, approved: '2026-11-19', run: '44610159066', live: 'fb6d8c05258dd4094a5b48c9ca3e703ce4cbc2884bcfa07e81f9c35968a8b555' }),
  // Wave 64 (owner approved 2026-11-23, "approve the SQL 172 staging apply"): SQL 172, endorsement email opened and
  // clicked on check_endorsements. Read at main 6a5c0b746 with the executor current (inspect run 45266777439, deploy run
  // 45267274234, CodeSha256 gGHt9f/X... -> seM6qqQs...): already_applied false, precondition_failures [], predecessors
  // { sql170: true }, the six columns and the function absent. Equal to the derived pre-state.
  sql172: Object.freeze({ wave: 64, approved: '2026-11-23', run: '45267758829', live: 'dbf6a7240cfc5dd737cd47e7f0f765cf6349c0a3a8625a39e02f4901c2e29897' }),
  // Wave 66 (owner approved 2026-11-24, "run the SQL 174 staging apply"; wave 65 stays SQL 173's, still pending): SQL
  // 174, the one Check Alt attempt stranded before the provider sign-in back to queued. Read at main bc57c431f with the
  // executor current (inspect run 45495103813, deploy run 45495585761, CodeSha256 qJPry/Ig... -> xQkGHnWN...):
  // already_applied false, precondition_failures [], prerequisites_missing [], counts checkalt_stranded_attempts_in_window
  // 0 and checkalt_reset_attempts_in_window 0, the function absent. Equal to the derived pre-state.
  sql174: Object.freeze({ wave: 66, approved: '2026-11-24', run: '45496290311', live: '51db2d269aed8dc824b02831671c6e945fde3cd2d772e167e6ea6bfe6824e83f' }),
  // Wave 67 (owner approved 2026-12-02, "approve the SQL 175 staging apply"; wave 65 stays SQL 173's, still pending): SQL 175, a company
  // type on every tenant. Read at main 6b12827ef with the executor current (inspect run 46793037370, deploy run
  // 46793735290, CodeSha256 1DN3Mzgq... -> zCK4x2zr...): already_applied false, precondition_failures [],
  // prerequisites_missing [], predecessors { sql102: true }, SQL 102's two functions in place, the column and the CHECK
  // absent. Equal to the derived pre-state.
  sql175: Object.freeze({ wave: 67, approved: '2026-12-02', run: '46794205691', live: 'd62217e16aa227c910dbedff7870ba3e5c91bd3437e8dd36fe4153f657d26d5d' }),
  // Wave 68 (owner approved 2026-12-03, "run the SQL 176 staging apply"; wave 65 stays SQL 173's, still pending): SQL 176, the
  // push notification queue and its triggers. Read at main 51a76803e with the executor current (inspect run 47024105088,
  // deploy run 47024557448, CodeSha256 xKi2IQne... -> 17aV2jcf...): already_applied false, precondition_failures [],
  // prerequisites_missing [], predecessors { sql171: true }, the table, the functions and the triggers absent. Equal to
  // the derived pre-state.
  sql176: Object.freeze({ wave: 68, approved: '2026-12-03', run: '47025002804', live: 'dafeadedd32f6cf48d289aec3bc99a9b0455766fbe1c8fb206d3b9b60383756f' }),
  // Wave 69 (owner approved 2026-12-03, "SQL 177 staging work"; wave 65 stays SQL 173's, still pending): SQL 177, the
  // bank account and routing number ciphertext columns. Read at main 7084b289c with the executor current (inspect run
  // 47220764416, deploy run 47221422395, CodeSha256 zuGz6MqP... -> rFsZgXzR...): already_applied false,
  // precondition_failures [], prerequisites_missing [], predecessors { sql91: true }, both columns and both CHECKs absent.
  // Equal to the derived pre-state.
  sql177: Object.freeze({ wave: 69, approved: '2026-12-03', run: '47222044244', live: '963ebfe6b561b010bdfb5d6c1cf1b7ed988740094f2f9f057b7e2f3bb8a4499f' }),
  // Wave 70 (owner approved 2026-12-04, "SQL 178 staging work"; wave 65 stays SQL 173's, still pending): SQL 178, the
  // partner INSERT policy on shared_check_messages. Read at main 89ea3fc85 with the executor current (inspect run
  // 47342178677, deploy run 47342720785, CodeSha256 ICPbbOLF... -> Zb0LyoT7...): already_applied false,
  // precondition_failures [], prerequisites_missing [], predecessors {}, both counts 1, the policy absent. Equal to the
  // derived pre-state.
  sql178: Object.freeze({ wave: 70, approved: '2026-12-04', run: '47343411748', live: '2b528319daa5001c6cd56f179bcce73590d72ef074f9f5c7510951d649c737bd' }),
  // Wave 71 (owner approved 2026-12-04, "open the SQL 179 staging pin PR"; wave 65 stays SQL 173's, still pending): SQL
  // 179, the tenant's Check Alt business unit. Read at main 4eca97fa5 with the executor current (inspect run 47417737940,
  // deploy run 47418259000, CodeSha256 nkfQTYpL... -> 4xkiD0pS...): already_applied false, precondition_failures [],
  // prerequisites_missing [], predecessors {}, both counts 1, both columns, both CHECKs and the setter absent. Equal to
  // the derived pre-state.
  sql179: Object.freeze({ wave: 71, approved: '2026-12-04', run: '47418747771', live: 'fafb5cb112977b74c027ef33d33a97f36720c1d16b7892054fd8c40d5569f0dc' }),
  // Wave 72 (owner approved 2026-12-05, "Proceed with the SQL 180 staging steps"; wave 65 stays SQL 173's, still pending):
  // SQL 180, phone notifications lead with the name and the invoice paid notification. Read at main 34f3d843f with the
  // executor current (inspect run 47523765735, deploy run 47524061104, CodeSha256 c0L2Jgtz... -> Bzz+/atU...):
  // already_applied false, precondition_failures [], prerequisites_missing [], predecessors { sql176: true }, SQL 176's
  // five trigger functions as SQL 176 left them, the four new functions and the trigger absent. Equal to the derived
  // pre-state.
  sql180: Object.freeze({ wave: 72, approved: '2026-12-05', run: '47524338492', live: '9436ee7a5e6ac38de064cc7bc5ee40767d197b2d22986c46be602ffe50af33aa' }),
  // Wave 74 (owner approved 2026-12-05, "Proceed with the SQL 182 staging steps"; wave 73 stays SQL 181's, still pending, and
  // SQL 182 is applied before it): SQL 182, claim_settlements.supplement_expected (SQL 181's missing prerequisite). Read at
  // main 0e08d8ac1 with the executor current (inspect run 47539684479, deploy run 47540046913, CodeSha256 8wZ/h/al... ->
  // 1VBjheSw...): already_applied false, precondition_failures [], prerequisites_missing [], predecessors {}, the column
  // absent, claim_settlements_column_only_select_roles 0. Equal to the derived pre-state.
  // Wave 73 (owner approved 2026-12-05, "Proceed with the SQL 181 staging steps"): SQL 181, the outstanding-funds reminder.
  // Read at main 3858172d4 after SQL 182 (wave 74) was applied in staging (apply run 47545906639), with the executor current
  // (deploy run 47545603525, CodeSha256 1VBjheSw... -> ogg7EWaR...): already_applied false, precondition_failures [],
  // prerequisites_missing [], predecessors { sql176: true, sql180: true }, SQL 176's claim as SQL 176 left it, the three
  // new functions and push_outstanding_runs absent. Equal to the derived pre-state. (Its first read-live, run 47529251184,
  // stopped on the missing claim_settlements.supplement_expected column that SQL 182 adds.)
  sql181: Object.freeze({ wave: 73, approved: '2026-12-05', run: '47546582009', live: '576c19eeeb3f73fcbbd61da45c780d7250814c48392c40cab926e3aa0866d7ea' }),
  sql182: Object.freeze({ wave: 74, approved: '2026-12-05', run: '47540396057', live: 'd898ee1d7312938851a899e0b874ad99ff477727cff4321cf45eb5a49172a593' }),
  // Wave 75 (owner approved 2026-12-06, "Proceed with the SQL 183 staging steps"): SQL 183, loss draft inspection date, tenant
  // % work complete and the return to the same Mortgage Desk agent. Read at main ddf7ce204 with the executor current
  // (inspect run 47700689226, deploy run 47700965505, CodeSha256 p07pE99s... -> 2htMs1xf...): already_applied false,
  // precondition_failures [], prerequisites_missing [], predecessors {}, the four columns, the constraint and the function
  // absent, loss_draft_tracking_unexpected_grant_roles 0. Equal to the derived pre-state.
  sql183: Object.freeze({ wave: 75, approved: '2026-12-06', run: '47701295399', live: '63cb6547e6d4b4bca155e9031c5c9bfcf8f1dc45d5e5ac492638ed46fbef93db' }),
  // Wave 76 (owner approved 2026-12-07, "Proceed with the SQL 185 staging steps"): SQL 185, SQL 183's change for
  // production's loss_draft_tracking grants. Read at main ce27ac2a with the executor current (inspect run 47730556802,
  // deploy run 47730909174, CodeSha256 Q0140Yqq... -> UTRpdz7B...): already_applied false, precondition_failures [],
  // prerequisites_missing [], predecessors {}, SQL 183's columns, constraint and function in place (wave 75),
  // loss_draft_tracking_checksops_missing_grants 0. Equal to the derived staging pre-state.
  // Applied by run 47733993178 (main 7225c34d; receipt before 01831225..., after 70cfeaac... = intended; the production pin's
  // staging_acceptance).
  sql185: Object.freeze({ wave: 76, approved: '2026-12-07', run: '47731238929', live: '01831225443d908ff4f894941976df80d437e060a1fa2b29d865d4864d848a5c', apply_run: '47733993178' }),
  // Wave 77 (owner approved 2026-12-07, "Proceed with SQL 184 staging steps"): SQL 184, delete any cash job. Read at main
  // 328e3d77 with the executor current (inspect run 47829074332; deploy run 47829654891 refused STALE_PACKAGE, the live
  // executor already carrying main's package and runtime, nothing deployed): already_applied false, precondition_failures [],
  // the function absent. Equal to the derived pre-state.
  // Applied by run 47835261974 (main 0585f69b, executor deploy run 47834618593; receipt before 5703a0de..., after
  // df0c41cc... = intended; read-live run 47835956261 already_applied true).
  sql184: Object.freeze({ wave: 77, approved: '2026-12-07', run: '47830492389', live: '5703a0dee355f94224dbc1bac777124f0094466abda02940128da5026023a5bc', apply_run: '47835261974' }),
  // Wave 78 (owner approved 2026-12-07: "SQL 186 staging executor deploy", "Run the SQL 186 staging read-live", "Open the
  // pin PR"): SQL 186, a 2nd loss draft per check. Read at main a0ce6be5 after executor inspect run 47853520551 and deploy
  // run 47854217614: already_applied false, precondition_failures [], predecessors {"sql166": true}, the Supabase index,
  // other_per_check_unique_indexes 0. Equal to the derived pre-state.
  // Applied by run 47957183511 (main c43bb0ab, executor current per inspect run 47956162102, no deploy; read-live run
  // 47956725152 before it read 083a1ff7...; receipt before 083a1ff7..., after 29e941b9... = intended; read-live run
  // 47957653446 already_applied true).
  sql186: Object.freeze({ wave: 78, approved: '2026-12-07', run: '47860135138', live: '083a1ff78616a0c521393d80828a8a20da1b62259e9bd1d93e20d83490bb62cd', apply_run: '47957183511' }),
  // Wave 79 (owner approved 2026-12-07: "start the staging executor deploy for SQL 187 once it merges", "I approve the
  // staging read-live for SQL 187", "open the staging pin PR for SQL 187"): SQL 187, partner API connections. Read at main
  // 30350f06 after executor inspect run 47909442228 and deploy run 47910060128: already_applied false,
  // precondition_failures [], prerequisites_missing [], all sixteen functions absent. Equal to the derived absent state.
  // Applied by run 47923346574 (pin commit 333a66e9b, executor deploy run 47921913874; read-live run 47922715303 before it
  // read 2148616a..., already_applied false; receipt before 2148616a..., after 501a8a7b... = intended; read-live run
  // 47981916955 already_applied true). Recorded with the SQL 187 validator plan (2026-12-08), which needs SQL 187's staging record.
  sql187: Object.freeze({ wave: 79, approved: '2026-12-07', run: '47914382588', live: '2148616af3371d6cea67bcfe0597cc26d768c0d62d1238e370624c809284256d', apply_run: '47923346574' }),
  // Wave 80 (owner approved 2026-12-08: "Yes" to the staging executor inspect and deploy for SQL 188, "Run the staging
  // read-live when it finishes", and "Yes" to "Open the staging pin PR for SQL 188"): SQL 188, loss draft add document.
  // Read at main baa29a31 after executor inspect run 48137017878 and deploy run 48138382444: already_applied false,
  // precondition_failures [], the function absent. Equal to the derived absent state.
  // Applied by run 48148194716 (pin commit fc4445f9, executor deploy run 48146595091 at main dfc22d67; read-live run 48147428498
  // before it read d1fb8533..., already_applied false; receipt before d1fb8533..., after 87194910... = intended; read-live run
  // 48148962838 already_applied true).
  sql188: Object.freeze({ wave: 80, approved: '2026-12-08', run: '48139192593', live: 'd1fb85338d014922ffcc8ea1def988f96bb704521ac5f6ac85138a17c5e37990', apply_run: '48148194716' }),
  // Wave 81 (owner approved 2026-12-09: "Run the staging executor deploy of main commit c98b80d (expected live code
  // 54KWQ71rp14iXFZNlzs6W74gZC2fcywN3R5dVAOMTOs=), then the staging read-live for SQL 190", and "Open the SQL 190 staging pin
  // PR (branch claude/sql190-staging-pin, records live 9b4e0b87..., sets staging execute: true"): SQL 190, the check read
  // rule without the partner branch. Read at main c98b80da after executor inspect run 48206073541 and deploy run
  // 48206814286: already_applied false, precondition_failures [], the function absent, check_access_rule_is_rls34 1,
  // check_access_non_partner_absent_or_replaceable 1, check_intake_items reachable. Equal to the derived absent state.
  // Applied by run 48211686473 (pin commit d9ca11d4, executor deploy run 48210618827 at main 4d9b4e0a; read-live run 48211269787
  // before it read 9b4e0b87..., already_applied false; receipt before 9b4e0b87..., after f23842df... = intended; read-live run
  // 48212210005 already_applied true).
  sql190: Object.freeze({ wave: 81, approved: '2026-12-09', run: '48207281539', live: '9b4e0b87a0e8c7b2d6af01135759ede81110b25c0c3275a03ed056276567fb7a', apply_run: '48211686473' }),
  // Wave 82 (owner approved 2026-12-09: "Start the staging read-live for SQL 189" and "Open the SQL 189 staging pin PR"):
  // SQL 189, a check's internal messages read by its own company only. Read at main a551f1d9 after executor inspect run
  // 48217784817 (the live executor already carried main's package): already_applied false, precondition_failures [],
  // prerequisites_missing [] (SQL 190 in place since staging apply run 48211686473), predecessors sql126 true, the five
  // counts 1. Equal to the derived pre-state; the same value read-live run 48198708672 read before SQL 190.
  sql189: Object.freeze({ wave: 82, approved: '2026-12-09', run: '48218268874', live: '39af818323f7231f979d3e8e9af6cd92efe75ca903cef54898052af46ffe7e2b', retired: 'Retired 2026-12-09: withdrawn by the owner before any apply (a partner keeps reading the messages of a check shared with it); never applied' }),
  // Wave 83 (owner approved 2026-12-13: "Yes" to "Should I start the staging steps for SQL 191 (refresh, then a read-only
  // check)?" and "Yes" to "Should I open the staging pin PR (execute: true) for SQL 191?"): SQL 191, outstanding reminders
  // counted from the deposit. Read at main df09b444 after executor inspect run 49129987464 and deploy run 49130511858:
  // already_applied false, precondition_failures [], SQL 181's scan in place. Equal to the derived pre-state.
  // Applied by run 49135880412 (pin commit 286eba6e, executor deploy run 49135142697 at main ce5f8d6e; read-live run 49135489630
  // before it read 96e7c980..., already_applied false; receipt before 96e7c980..., after 2920924f... = intended; read-live run
  // 49136201223 already_applied true).
  sql191: Object.freeze({ wave: 83, approved: '2026-12-13', run: '49130866005', live: '96e7c980ff255c508ba5e74c448ca392985510ec1abef0cdfaac4739b328bcc4', apply_run: '49135880412' }),
  // Wave 84 (owner approved 2026-12-14: "Yes" to "Do you want me to start the read-only staging check of SQL 192?", "Yes,
  // run the deploy then the read-live" and "Yes open the staging pin PR"): SQL 192, an outside payment recorded past the
  // check amount. Read at main e16d05e0 after executor inspect run 49300140431 and deploy run 49301006274: already_applied
  // false, precondition_failures [], prerequisites_missing [], predecessors sql150 true, SQL 150's function in place, the
  // six definer relations writable. Equal to the derived pre-state.
  // Applied by run 49307922747 (pin commit ee0cab44, executor deploy run 49306409266 at main ee0cab44; read-live run 49307272492
  // before it read f0bb6cef..., already_applied false; receipt before f0bb6cef..., after ecf280c3... = intended; read-live run
  // 49308565941 already_applied true).
  sql192: Object.freeze({ wave: 84, approved: '2026-12-14', run: '49301973594', live: 'f0bb6cef232bc6ef87999950b58e2533ec78b42079200ef5b118f7d49a4aac33', apply_run: '49307922747' }),
  // Wave 85 (owner approved 2026-12-14: "run the SQL 193 staging read-live after merging", "run the staging deploy for
  // SQL 193 too" and "apply SQL 193 to staging after the read-live"): SQL 193, daily endorsement reminder emails. Read at
  // main 90f8a644 after executor inspect run 49363458031 and deploy run 49364166357: already_applied false,
  // precondition_failures [], prerequisites_missing [], both functions absent, the six definer relations writable. Equal to
  // the derived pre-state.
  // Applied by run 49377779471 (pin commit faa4db6a, executor deploy run 49376438789 at main faa4db6a; read-live run 49377111183
  // before it read 37e05245..., already_applied false; receipt before 37e05245..., after 46aaf08f... = intended; read-live run
  // 49378576363 already_applied true).
  sql193: Object.freeze({ wave: 85, approved: '2026-12-14', run: '49365082782', live: '37e05245fc0b8ce448ef3c732b274eff2106735bd12a6e1bb6ed2847a5cca644', apply_run: '49377779471' }),
  // Wave 86 (owner approved 2026-12-14: "Start the SQL 194 staging read-live", "Merge 2391 first, then run the staging
  // deploy" and "Yes" to opening this pin with execute true and the staging apply after it merges): SQL 194, stakeholder
  // fees, per-check link days and the edited endorsement email. Read at main a0a7227b after executor inspect run 49407427429
  // and deploy run 49408208423: already_applied false, precondition_failures [], prerequisites_missing [], predecessors
  // { sql193: true }. Equal to the derived pre-state (SQL 193's claim, every other object absent).
  // Applied by run 49415249428 (pin commit 8d910a10, executor deploy run 49414372860 at main 8d910a10 after inspect run 49413635251;
  // receipt before 5195b0cd..., after 116cf42a... = intended; read-live run 49415833574 already_applied true).
  sql194: Object.freeze({ wave: 86, approved: '2026-12-14', run: '49408982343', live: '5195b0cd56a24f3f6ab81f13a3022fbe9234cd1fba5ea4590f154efadc8e5e38', apply_run: '49415249428' }),
  // Wave 87 (owner approved 2026-12-15: "Yes deploy runner for SQL 195" and "I approve the SQL 195 staging pin and staging
  // apply"): SQL 195, the per-company auto-deposit opt-in. Read at main 9d601c6e after executor inspect run 49542482499 and
  // deploy run 49543066506: already_applied false, precondition_failures [], prerequisites_missing [], predecessors
  // { sql97: true, sql106: true }. Equal to the derived pre-state (every object of the file absent).
  // Applied by run 49550379507 (job 152562735683, pin commit 410cf4aa, at main c3346c43; receipt before 6d0b0b30...,
  // after 76c69553... = intended, release_sql_inspect prerequisites_missing [], the trigger intended; no post-apply
  // read-live run). Recorded with the SQL 195 validator plan (2026-12-15), which needs SQL 195's staging record.
  sql195: Object.freeze({ wave: 87, approved: '2026-12-15', run: '49543936734', live: '6d0b0b309d8ac8dcbc9dafd2acad0488e44cad7fe0c62907a6ffc10ba37971ce', apply_run: '49550379507' }),
  // Wave 88 (owner approved 2026-12-15: "Then apply SQL 196 to staging", and "yes" to merging the SQL 196 staging pin PR when
  // it is green): SQL 196, automatic stakeholder payouts for one check. Read at main 543d6742 after executor inspect run
  // 49576447649 and deploy run 49577387028: already_applied false, precondition_failures [], prerequisites_missing [],
  // predecessors { sql97: true, sql106: true }. Equal to the derived pre-state (every object of the file absent).
  // Applied by run 49583948109 (pin commit e621877d, executor deploy run 49583126862 at main e621877d after inspect run 49582381907;
  // receipt before 3736eaae..., after 7573f804... = intended; read-live run 49584705754 already_applied true).
  sql196: Object.freeze({ wave: 88, approved: '2026-12-15', run: '49578297310', live: '3736eaae2e22f623129e228d89d53d311106a3b282ccca133ae8a8027ae0d9f3', apply_run: '49583948109' }),
  // Wave 89 (owner approved 2026-12-17: "Merge both when green and deploy to staging", covering SQL 197's PR and its
  // staging apply): SQL 197, the automatic payout 4-business-day deposit-age fallback. Read at main f1571e4f after executor
  // inspect run 50064232149 and deploy run 50064872613: already_applied false, precondition_failures [],
  // prerequisites_missing [], predecessors { sql196: true }. Equal to the derived pre-state (SQL 196's claim in place).
  // Applied by run 50075611160 (pin commit 7134ece4, executor deploy run 50074438234 at main 7134ece4 after inspect run 50073585900;
  // receipt before 115dea5a..., after 03235521... = intended; read-live run 50076509644 already_applied true).
  sql197: Object.freeze({ wave: 89, approved: '2026-12-17', run: '50065737773', live: '115dea5ad8d62aa21d55f6895049e50960eb7fba167fe6c1132119fabdc03dfa', apply_run: '50075611160' }),
  // Wave 90 (owner approved 2026-12-17: "Merge both when green and deploy to staging", then "Yes" to merging SQL 198's PR
  // #2525 when green and putting it on staging after the buttons are live there; staging rebuild run 50078838519
  // VERIFIED): SQL 198, the $0.50 Standard send fee. Read at main 04270463 after executor inspect run 50086188708 and
  // deploy run 50087074874: already_applied false, precondition_failures [], prerequisites_missing [],
  // predecessors { sql120: true }, event_type_checks 0. Equal to the derived pre-state (SQL 120's three send fee
  // functions in place, the two columns absent).
  // Applied by run 50095621430 (pin commit 21afc67e, executor deploy run 50094372482 at main 3dbc90b1 after inspect run 50093554047;
  // receipt before 98be0dcc..., after 69b1d4c0... = intended; read-live run 50096211104 already_applied true).
  sql198: Object.freeze({ wave: 90, approved: '2026-12-17', run: '50088234150', live: '98be0dcc5c329964c575887f46071744c578514e45b8a3991d580ea48b3334ae', apply_run: '50095621430' }),
  // Wave 91 (owner approved 2026-12-17: "Build Part 2", "Start SQL 199 staging read-live", "Merge 2545 and read-live",
  // then "Yes" to the staging pin PR): SQL 199, the wallet top-up robots and the payout hold. Read at main 45c99315 after
  // executor inspect run 50130056442 and deploy run 50130933876: already_applied false, precondition_failures [],
  // prerequisites_missing [], predecessors { sql97: true, sql106: true, sql197: true }. Equal to the derived pre-state
  // (SQL 197's claim in place, everything else of SQL 199 absent).
  // Applied by run 50149355942 (pin commit 6b4b57ee, executor deploy run 50148667202 at main 4d8f28a6 after inspect run 50147809661;
  // receipt before 0b2d6b74..., after 79cbcb01... = intended; read-live run 50150158324 already_applied true).
  sql199: Object.freeze({ wave: 91, approved: '2026-12-17', run: '50132009682', live: '0b2d6b74cce0c400f7c361aa8b0496ce8d5c0839c242618b3f65bae6f3e45094', apply_run: '50149355942' }),
  // Wave 92 (owner approved 2026-12-17: "start SQL 200 staging", "Yes" to merging PR 2550, "Yes approved" to the executor
  // deploy, then the staging pin PR): SQL 200, the Procore project links. Read at main 4600d82f after executor inspect run
  // 50168702706 and deploy run 50169799650: already_applied false, precondition_failures [], prerequisites_missing [],
  // predecessors {}. Equal to the derived absent pre-state (releaseStateHash('sql200', {})).
  // Applied by run 50197889133 (pin commit 380a5621, executor deploy run 50182605087 at main 0923fc2b after inspect run 50174793750;
  // receipt before 59c91b7a..., after 8b13d4e4... = intended; read-live run 50198404135 already_applied true).
  sql200: Object.freeze({ wave: 92, approved: '2026-12-17', run: '50170581991', live: '59c91b7a7e29a350f62064fc3269ae7fab23f69248bedb88fe1488ec50a9fea7', apply_run: '50197889133' }),
  // Wave 93 (owner approved 2026-12-18: "I re-registered it, start SQL 201", "Yes" to merging PR 2582, "yes, run the
  // staging deploy then the read-live", then "yes, open the staging pin PR"): SQL 201, the Check Alt error-attempt reset.
  // Read at main 6be82dfd after executor inspect run 50359894910 and deploy run 50360911034: already_applied false,
  // precondition_failures [], prerequisites_missing [], predecessors {}, checkalt_error_attempts_in_window 0. Equal to
  // the derived absent pre-state (releaseStateHash('sql201', {})).
  // Applied by run 50369228292 (pin commit c0f4f44f, executor deploy run 50367968427 at main 04e67758 after inspect run 50367394045;
  // read-live run 50368586310 live 4ca28f9f...; result applied, after 3cab858b... = intended, zero-row path; read-live run 50369852464 already_applied true).
  sql201: Object.freeze({ wave: 93, approved: '2026-12-18', run: '50361807566', live: '4ca28f9f7efb87a8f501907fa3dee9f58a07446efd25b745e0ef79fbd0b1018f', apply_run: '50369228292' }),
  // Wave 94 (owner approved 2026-12-19: "Start the migration PR", "Merge 2600", "Yes" to the two staging runs, then
  // "Yes" to opening the staging pin PR): SQL 202, the ClaimTitan connections and claim links. Read at main 198ab1d1
  // after executor inspect run 50428520464 and deploy run 50428962729: already_applied false, precondition_failures [],
  // claims_claim_number_unique 1. Equal to the derived absent pre-state (releaseStateHash('sql202', {})).
  // Applied by run 50435533670 (pin commit 07cf2039, executor deploy run 50434682800 at main 1c07993d after inspect run 50434244624;
  // read-live run 50435087861 live 79bf0dd1...; result applied, after ddcd9d59... = intended; read-live run 50506516377 already_applied true).
  sql202: Object.freeze({ wave: 94, approved: '2026-12-19', run: '50429472575', live: '79bf0dd13ff307cd724cfb7addae348901d0ad9517fb5cbcc4ab17d82d548a7e', apply_run: '50435533670' }),
  // Wave 95 (owner approved 2026-12-19: "Create the fix", "Yes" to starting the SQL 203 steps, the merge of #2605, "Yes" to
  // the executor deploy, then "Yes" to the staging pin PR): SQL 203, the partner payment account read. Read at main
  // 0d30fe23 after executor inspect run 50482307521 and deploy run 50482773714: already_applied false,
  // precondition_failures []. Equal to the derived absent pre-state (releaseStateHash('sql203', {})).
  // Applied by run 50494297771 (pin commit 6af4848c, executor deploy run 50493965730 at main 10ea376c; before ba4e5591...,
  // result applied, after 19edc1dd... = intended; read-live run 50494781744 already_applied true).
  sql203: Object.freeze({ wave: 95, approved: '2026-12-19', run: '50485937945', live: 'ba4e559195883592a54acc21354fc1c36bc94a8d1fc38d752b5f96ebc25a093b', apply_run: '50494297771' }),
  // Wave 96 (owner approved 2026-12-20: "Start the migration PR", the merge of #2647, "Yes" to the executor deploy and
  // read-live, "Yes" to the read-live once staging was back on, then "Yes" to the staging pin PR): SQL 204, the ClaimTitan
  // note outbox. Read at main eac6aff5 after executor inspect run 50597947202 and deploy run 50598746135: already_applied
  // false, precondition_failures []. Equal to the derived absent pre-state (releaseStateHash('sql204', {})). (Read-live
  // run 50601457426 was refused before reading: the staging database was stopped for the night.)
  // Applied by run 50633411233 (pin commit 6894f659, executor deploy run 50632524220 at main bbe6a74e after inspect run 50632146978;
  // read-live run 50632998857 live 7e9937bd...; result applied, after 18eeae91... = intended; read-live run 50633751437 already_applied true).
  sql204: Object.freeze({ wave: 96, approved: '2026-12-20', run: '50624404474', live: '7e9937bd39570660f83d8d3178256f9a3f0f88e861d13188c417197baecb4cba', apply_run: '50633411233' }),
  // Wave 97 (owner approved 2026-12-21: "Add SQL 205 first", "Merge 2684 when green", "Deploy and read live", then
  // "Open staging pin PR"): SQL 205, the ClaimTitan claim refresh reads. Read at main fb7b336f after executor inspect run
  // 50874023808 and deploy run 50876686573: already_applied false, precondition_failures []. Equal to the derived absent
  // pre-state (releaseStateHash('sql205', {})).
  // Applied by run 50885773000 (pin commit 0f71eb6f, executor deploy run 50884478430 at main 1d72606b;
  // read-live run 50885122139 live 3580d0c4...; result applied, after a2a394d0... = intended; read-live run 50887475280 already_applied true).
  sql205: Object.freeze({ wave: 97, approved: '2026-12-21', run: '50877575769', live: '3580d0c47ae9a21f68ff655791d166968c93538dda08a17bf32159bb86eb470f', apply_run: '50885773000' }),
  // Wave 98 (owner approved 2026-12-22: "Start SQL 206 PR", "Yes merge" (PR 2707), "Yes" to the staging read, "Yes, rerun
  // the staging read", then "Yes" to the staging pin PR): SQL 207, the ClaimTitan claim refresh field updates. Read at main
  // 2069f6ff after executor inspect run 51018991426 and deploy run 51023200981 (read-live run 51024110706 earlier failed to
  // connect: the staging database was stopped 06:07-12:03 UTC): already_applied false, precondition_failures []. Equal to
  // the derived absent pre-state (releaseStateHash('sql207', {})).
  // Applied by run 51062406408 (pin commit 01e85aff, executor deploy run 51060408387 at main dd8d2e02;
  // read-live run 51061507806 live e64f69a6...; result applied, after 59fdb293... = intended; read-live run 51063143970 already_applied true).
  sql207: Object.freeze({ wave: 98, approved: '2026-12-22', run: '51053452986', live: 'e64f69a68c79871479e8c98798ed7950be6758a00a3eae951bfcfa8ee1a98c59', apply_run: '51062406408' }),
  // Wave 99 (owner approved 2026-12-22: "The company should always see everything", then "Yes" to merging PR 2735 and PR 2737
  // and to the three staging runs (executor inspect, executor deploy, read-live); the owner's merge of the pin PR approves
  // the pin): SQL 209, partner company keys and alert addresses. Read at main e54d56b3 (2026-12-23 01:43 UTC) after executor
  // inspect run 51219106828 and deploy run 51219778426: already_applied false, precondition_failures []. Equal to the derived
  // absent pre-state (releaseStateHash('sql209', {})).
  // Applied by run 51227498027 (pin commit 59901bf7, executor deploy run 51225948472 at main 13c669ac after inspect run
  // 51225401722; read-live run 51226742006 live 52d5e0a1...; result applied, after 26286cba... = intended; read-live run
  // 51228249631 already_applied true).
  sql209: Object.freeze({ wave: 99, approved: '2026-12-22', run: '51220428220', live: '52d5e0a188230fb22ae10d64ea9ef9910054df87601193723fbd5be6d6e77a0d', apply_run: '51227498027' }),
  // Wave 100 (owner approved 2026-12-29: "yes, write the unlock and open it for review", "Yes" to merging PR 2776, "Yes" to
  // the executor deploy and the read-live, and "Yes" to writing this pin for staging only; the owner's merge of the pin PR
  // approves the pin): SQL 211, the refused Check Alt attempt reset. Read at main 97de947f (2026-12-29 22:26 UTC) after
  // executor inspect run 52624987534 and deploy run 52625808129: already_applied false, precondition_failures [], no refused
  // attempt in the window. Equal to the derived absent pre-state (releaseStateHash('sql211', {})).
  // Applied by run 52634978920 (pin commit 646e65ad, executor deploy run 52633566609 at main 0df97ab1; read-live run 52634316320
  // live 2fca4730...; result applied, after 3191cd90... = intended, zero-row path; read-live run 52635534377 already_applied true).
  sql211: Object.freeze({ wave: 100, approved: '2026-12-29', run: '52626573491', live: '2fca4730055b2bbc58e89fa072018ef43736e72c50eb7516dc2acabe07848c7b', apply_run: '52634978920' }),
  sql98: Object.freeze({ wave: 3, approved: '2026-10-18', run: '39083278136', live: '296c3d6a274e10f66005fb9eaecf93fa17b81bd8db3607037ca07698fddd3275', apply_run: '39085677318' }),
});

/** A pending copy of a staging pin (no recorded pre-state, not executable), for refusal tests. */
export const pendingPin = (pin) => Object.freeze({
  ...pin,
  ...(Object.hasOwn(pin, 'execute') ? { authorization: 'pending', execute: false } : {}),
  expected_live_definition_sha256: null,
});

/**
 * The committed staging pin's apply state: waves 1-64 and 66-100 recorded and approved (wave 65, SQL 173, pending), wave 6 approved with
 * its read-live still to record (pending until then), wave 18 (SQL 117) retired, SQL 129 retired
 * before any read-live was recorded, wave 82 (SQL 189) retired (withdrawn by the owner before any apply), the rest pending.
 */
export function assertStagingPinState(assert, key, pin) {
  const wave = STAGING_WAVE1[key];
  if (!wave || wave.run == null) {
    assert.equal(pin.expected_live_definition_sha256, null, key);
    if (Object.hasOwn(pin, 'execute')) {
      assert.equal(pin.execute, false, key);
      // Pending, or retired before a pre-state was ever recorded (SQL 129).
      assert.equal(pin.authorization, wave?.retired || 'pending', key);
    }
    return;
  }
  assert.equal(pin.expected_live_definition_sha256, wave.live, key);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256, `${key}: recorded pre-state is not the post-state`);
  if (wave.retired) {
    assert.equal(pin.execute, false, key);
    assert.equal(pin.authorization, wave.retired, key);
    return;
  }
  if (Object.hasOwn(pin, 'execute')) {
    assert.equal(pin.execute, true, key);
    assert.equal(pin.authorization, `Owner approved ${wave.approved || '2026-10-17'}: staging apply (wave ${wave.wave || 1}) from staging read-live run ${wave.run}`, key);
  }
}
