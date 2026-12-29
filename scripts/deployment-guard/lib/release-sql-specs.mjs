/**
 * Specs of the release 2026-10-17 SQL (SQL 90 to SQL 106, SQL 108 to SQL 139) for the shared engine in
 * release-sql-state.mjs: what each pinned file creates, replaces or drops, the reviewed
 * EXECUTE ACLs, the prerequisites and predecessors, and the PostgreSQL renderings the file
 * leaves (policy expressions, view, column, constraint, index and trigger definitions as
 * pg_get_expr / pg_get_viewdef / pg_get_constraintdef / pg_get_indexdef / pg_get_triggerdef
 * print them with search_path pg_catalog, whitespace collapsed).
 *
 * Function bodies, languages, volatility, SECURITY DEFINER, result types and proconfig are
 * not repeated here: the engine derives them from the pinned file's bytes. Everything below
 * is re-derived on PostgreSQL 16 by aws/tests/release-sql90-97-executor.test.mjs and
 * release-sql98-100-executor.test.mjs, release-sql101-executor.test.mjs and release-sql102-executor.test.mjs (the real files applied in order, as a non-superuser
 * owner): a change to a file or a rendering fails those tests and the pins'
 * intended_replacement_sha256.
 *
 * Field reference:
 *   prerequisites      objects that must exist (the file's own prerequisite checks plus every
 *                      object it changes only when present, so the post-state is fixed)
 *   predecessors       migrations that must be in place (pin "predecessors")
 *   refuse_after       a later migration whose marker makes this one refuse (SQL 93 after SQL 96,
 *                      SQL 96 after SQL 98, SQL 98 after SQL 102)
 *   supersedes         migrations whose objects this one replaces (SQL 96 replaces SQL 93's guard;
 *                      SQL 101 replaces SQL 90's aws_invite_create_user_identity; SQL 102 replaces
 *                      SQL 98's aws_tenants_member_column_guard)
 *   functions          created or replaced: identity, final EXECUTE ACL (owner read as 'owner'),
 *                      revokes = ACL lines the file removes (default: PUBLIC EXECUTE)
 *   tables             created by the file: columns [name, type, not null, default, column ACL],
 *                      constraints and indexes [name, definition], non-owner table ACL
 *   tables[].identity  identity columns of a table the file creates (SQL 187): [column, kind ('a' GENERATED
 *                      ALWAYS, 'd' BY DEFAULT), sequence]; fingerprinted with the table, and the sequence
 *                      is left out of the unrelated snapshot
 *   added_columns      added to an existing table; column_acl: column grants on an existing column
 *   altered_columns    existing columns whose NOT NULL the file changes (SQL 165): type, default,
 *                      from_notnull (before the file) and notnull (after); fingerprinted by type,
 *                      NOT NULL and default only (altered_columns_before_or_intended)
 *   table_privileges   pinned grantees' pinned privileges on an existing table, after the file
 *   altered_relations  existing relations the file changes (must be owned by the login)
 *   tables[].may_preexist / revokes_from
 *                      CREATE TABLE IF NOT EXISTS of a table that may already exist (SQL 98's
 *                      platform_billing_destination): taken over only with the reviewed
 *                      columns, constraints and indexes, no trigger but the file's and
 *                      privileges only of the roles the file revokes from
 *   column_acl[].revokes
 *                      column grants the file revokes (SQL 100)
 *   policies[].comment the COMMENT ON POLICY text the file sets (SQL 100; with render.policy_comments
 *                      the intended state carries its sha256)
 *   whole_tables       tables whose whole access surface is fingerprinted (SQL 100): RLS flags,
 *                      every policy, every non-owner table grant and every unlisted column grant
 *   indexes            created on an existing table: name and pg_get_indexdef (SQL 98)
 *   indexes[].replaces an index the file redefines in place under the same name (SQL 148):
 *                      [{ label, def }], the only live definitions it accepts besides its own
 *                      (replaced_indexes_replaceable: the index must be live as one of them or
 *                      as the file's own; absent or any other definition refuses); the inspect
 *                      reports which one is live by label (index_definitions)
 *   unique_covers      a unique index covering columns (contains, none outside within) that the
 *                      file adds only when none exists; duplicates_count names the count that
 *                      must be 0 otherwise (SQL 98)
 *   added_constraints  constraint names the unrelated snapshot skips (SQL 209: the pg_constraint row
 *                      PostgreSQL keeps for a CONSTRAINT TRIGGER, fingerprinted under triggers)
 *   added_indexes      index names the unrelated snapshot skips (created only conditionally)
 *   definer_writes     tables a DEFINER function of the file writes under RLS (SQL 99)
 *   render             { grantors, policy_comments }: ACL grantors and policy comment hashes
 *                      in the fingerprint (SQL 100)
 *   production_noop    on production the state must already be the intended one (SQL 100);
 *                      the production tool never runs the file
 *   acl_functions      existing functions the file neither creates nor replaces, only sets the
 *                      EXECUTE ACL of (SQL 103): identity, final ACL, revokes (the entries it
 *                      removes); fingerprinted by presence and ACL only. With `attributes`
 *                      (SQL 121: ALTER FUNCTION ... SECURITY DEFINER, SET search_path) also by
 *                      { security_definer, config } as the file leaves them and prosrc_sha256,
 *                      the reviewed body (sha256 of the body the function's own migration
 *                      defines, re-derived from that file by the tests), which must already be
 *                      live (acl_functions_body_reviewed) and stays unchanged
 *   runs_before        informational production order (SQL 103 before SQL 29, which is not on
 *                      this engine; SQL 106 before SQL 97): the production one-shot and the
 *                      runbook
 *
 * SQL 112 and later (SQL 107 is unused): add a spec here, its staging pin in sql-executor-auth.mjs
 * (RELEASE_2026_10_17_PENDING_SQL_PINS or a successor map) and its production pin; the
 * engine, the executor handler and the production tool are generic.
 */

const deepFreeze = (value) => {
  if (value && typeof value === 'object') {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
};

export const RELEASE_SQL_SPECS = deepFreeze({
  sql90: {
    "key": "sql90",
    "label": "SQL 90",
    "choice": "sql90-users-only-tenant-roles",
    "production_pin_rel": "ops/deployment-guard/sql90-users-only-tenant-roles-production-apply.json",
    "script": "sql90-users-only-tenant-roles-production-apply",
    "prerequisites": [
      "public.tenant_users",
      "public.tenants",
      "public.user_roles",
      "public.recipient_tax_profiles",
      "public.aws_is_authenticated()",
      "public.aws_is_cross_tenant_reader()",
      "public.is_platform_owner()",
      "public.aws_can_access_tenant(uuid)",
      "public.aws_can_write_tenant(uuid)",
      "public.aws_can_write_check(uuid)",
      "public.aws_can_write_claim(uuid)",
      "public.check_intake_items",
      "public.claims",
      "public.identity_accounts",
      "public.profiles",
      "public.aws_can_write_same_tenant_user(uuid)",
      "role checksops",
      "role authenticated",
      "auth.uid()",
      "public.aws_is_tenant_manager_admin()",
      "public.deposit_provider_config",
      "public.deposit_provider_config_public",
      "public.aws_can_manage_mortgage_library(uuid)",
      "public.aws_save_checkalt_tenant_auto_deposit(uuid, jsonb)",
      "public.tenant_email_settings",
      "public.checkalt_tenant_accounts",
      "public.contractor_profiles",
      "public.deposit_items",
      "public.deposit_batches",
      "public.homeowner_check_uploads",
      "public.referral_events",
      "public.tenant_partnerships"
    ],
    "predecessors": [
      "sql29",
      "sql30"
    ],
    "functions": [
      {
        "identity": "public.aws_is_tenant_member(uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_can_write_tenant(uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_can_write_check(uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_can_write_claim(uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_tenant_has_no_members(uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_is_platform_owner_user(uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_has_any_tenant_membership()",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_can_write_same_tenant_user(uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_can_access_tax_profiles(uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_first_invite_allowed(uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_invite_create_user_identity(uuid, text, text, text)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_create_deposit_batch_for_item(uuid, text)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_is_tenant_manager_admin()",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "authenticated EXECUTE",
          "checksops EXECUTE"
        ]
      },
      {
        "identity": "public.aws_can_manage_mortgage_library(uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "authenticated EXECUTE",
          "checksops EXECUTE"
        ]
      },
      {
        "identity": "public.aws_save_checkalt_tenant_auto_deposit(uuid, jsonb)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "policies": [
      {
        "table": "public.tenant_users",
        "name": "aws_insert_tenant_users",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": null,
        "with_check": "(public.aws_is_authenticated() AND (NOT public.aws_is_platform_owner_user(user_id)) AND (public.aws_is_tenant_member(tenant_id) OR (COALESCE(public.is_platform_owner(), false) AND public.aws_first_invite_allowed(tenant_id))))"
      },
      {
        "table": "public.tenant_users",
        "name": "aws_delete_tenant_users",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_is_authenticated() AND public.aws_is_tenant_member(tenant_id))",
        "with_check": null
      },
      {
        "table": "public.tenants",
        "name": "aws_write_tenants",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_is_authenticated() AND public.aws_is_tenant_member(id))",
        "with_check": "(public.aws_is_authenticated() AND public.aws_is_tenant_member(id))"
      },
      {
        "table": "public.tenants",
        "name": "aws_insert_tenants",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": null,
        "with_check": "(public.aws_is_authenticated() AND COALESCE(public.is_platform_owner(), false))"
      },
      {
        "table": "public.tenant_email_settings",
        "name": "aws_write_tenant_email_settings",
        "cmd": "ALL",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_is_authenticated() AND public.aws_is_tenant_member(tenant_id))",
        "with_check": "(public.aws_is_authenticated() AND public.aws_is_tenant_member(tenant_id))"
      },
      {
        "table": "public.checkalt_tenant_accounts",
        "name": "aws_write_checkalt_tenant_accounts",
        "cmd": "ALL",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_is_authenticated() AND COALESCE(public.is_platform_owner(), false))",
        "with_check": "(public.aws_is_authenticated() AND COALESCE(public.is_platform_owner(), false))"
      },
      {
        "table": "public.profiles",
        "name": "aws_platform_owner_insert_profiles",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": null,
        "with_check": "(public.aws_is_authenticated() AND COALESCE(public.is_platform_owner(), false))"
      },
      {
        "table": "public.contractor_profiles",
        "name": "aws_platform_owner_update_contractor_profiles",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_is_authenticated() AND COALESCE(public.is_platform_owner(), false))",
        "with_check": "(public.aws_is_authenticated() AND COALESCE(public.is_platform_owner(), false))"
      },
      {
        "table": "public.deposit_batches",
        "name": "aws_write_deposit_batches",
        "cmd": "ALL",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(EXISTS ( SELECT 1 FROM (public.deposit_items di JOIN public.check_intake_items ci ON ((ci.id = di.check_id))) WHERE ((di.batch_id = deposit_batches.id) AND public.aws_can_write_tenant(ci.tenant_id))))",
        "with_check": "(EXISTS ( SELECT 1 FROM (public.deposit_items di JOIN public.check_intake_items ci ON ((ci.id = di.check_id))) WHERE ((di.batch_id = deposit_batches.id) AND public.aws_can_write_tenant(ci.tenant_id))))"
      },
      {
        "table": "public.homeowner_check_uploads",
        "name": "aws_write_homeowner_check_uploads",
        "cmd": "ALL",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_is_authenticated() AND ((contractor_user_id = auth.uid()) OR public.aws_can_write_check(converted_check_id)))",
        "with_check": "(public.aws_is_authenticated() AND ((contractor_user_id = auth.uid()) OR public.aws_can_write_check(converted_check_id)))"
      },
      {
        "table": "public.referral_events",
        "name": "aws_write_referral_events",
        "cmd": "ALL",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_can_write_tenant(referrer_tenant_id) OR public.aws_can_write_tenant(referred_tenant_id))",
        "with_check": "(public.aws_can_write_tenant(referrer_tenant_id) OR public.aws_can_write_tenant(referred_tenant_id))"
      },
      {
        "table": "public.tenant_partnerships",
        "name": "aws_write_tenant_partnerships",
        "cmd": "ALL",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_can_write_tenant(inviter_tenant_id) OR public.aws_can_write_tenant(invitee_tenant_id))",
        "with_check": "(public.aws_can_write_tenant(inviter_tenant_id) OR public.aws_can_write_tenant(invitee_tenant_id))"
      },
      {
        "table": "public.user_roles",
        "name": "aws_write_user_roles",
        "cmd": "ALL",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_is_authenticated() AND COALESCE(public.is_platform_owner(), false))",
        "with_check": "(public.aws_is_authenticated() AND COALESCE(public.is_platform_owner(), false))"
      }
    ],
    "dropped_policies": [
      {
        "table": "public.tenant_users",
        "name": "aws_write_tenant_users"
      }
    ],
    "views": [
      {
        "name": "public.deposit_provider_config_public",
        "definition": "SELECT id, provider, display_name, is_active, is_stubbed, CASE WHEN public.aws_is_tenant_manager_admin() THEN capabilities ELSE NULL::jsonb END AS capabilities, created_at, updated_at FROM public.deposit_provider_config WHERE (public.aws_is_tenant_manager_admin() OR public.aws_has_any_tenant_membership());",
        "options": [
          "security_barrier=true",
          "security_invoker=false"
        ]
      }
    ],
    "altered_relations": [
      "public.tenant_users",
      "public.tenants",
      "public.user_roles",
      "public.tenant_email_settings",
      "public.checkalt_tenant_accounts",
      "public.profiles",
      "public.contractor_profiles",
      "public.deposit_batches",
      "public.homeowner_check_uploads",
      "public.referral_events",
      "public.tenant_partnerships",
      "public.deposit_provider_config_public"
    ]
  },
  sql91: {
    "key": "sql91",
    "label": "SQL 91",
    "choice": "sql91-moov-onboarding",
    "production_pin_rel": "ops/deployment-guard/sql91-moov-onboarding-production-apply.json",
    "script": "sql91-moov-onboarding-production-apply",
    "prerequisites": [
      "public.tenants",
      "public.identity_accounts",
      "public.tenant_users",
      "public.payment_provider_accounts",
      "public.payment_provider_methods",
      "public.payment_method_verifications",
      "public.payment_event_log",
      "public.payment_idempotency_keys",
      "public.aws_is_authenticated()",
      "public.is_platform_owner()",
      "public.aws_can_access_tenant(uuid)",
      "auth.uid()",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_moov_onboarding_active()",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_can_submit_moov_onboarding(uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_moov_onboarding_writer(uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_moov_webhook_apply_active()",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "policies": [
      {
        "table": "public.moov_onboarding_profiles",
        "name": "aws_select_moov_onboarding_profiles",
        "cmd": "SELECT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_can_access_tenant(tenant_id)",
        "with_check": null
      },
      {
        "table": "public.moov_onboarding_profiles",
        "name": "aws_insert_moov_onboarding_profiles",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": null,
        "with_check": "public.aws_moov_onboarding_writer(tenant_id)"
      },
      {
        "table": "public.moov_onboarding_profiles",
        "name": "aws_update_moov_onboarding_profiles",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_moov_onboarding_writer(tenant_id)",
        "with_check": "public.aws_moov_onboarding_writer(tenant_id)"
      },
      {
        "table": "public.moov_onboarding_profiles",
        "name": "aws_webhook_select_moov_onboarding_profiles",
        "cmd": "SELECT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_moov_webhook_apply_active()",
        "with_check": null
      },
      {
        "table": "public.moov_onboarding_profiles",
        "name": "aws_webhook_update_moov_onboarding_profiles",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_moov_webhook_apply_active()",
        "with_check": "public.aws_moov_webhook_apply_active()"
      },
      {
        "table": "public.moov_onboarding_representatives",
        "name": "aws_select_moov_onboarding_representatives",
        "cmd": "SELECT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_can_access_tenant(tenant_id)",
        "with_check": null
      },
      {
        "table": "public.moov_onboarding_representatives",
        "name": "aws_insert_moov_onboarding_representatives",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": null,
        "with_check": "public.aws_moov_onboarding_writer(tenant_id)"
      },
      {
        "table": "public.moov_onboarding_representatives",
        "name": "aws_update_moov_onboarding_representatives",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_moov_onboarding_writer(tenant_id)",
        "with_check": "public.aws_moov_onboarding_writer(tenant_id)"
      },
      {
        "table": "public.moov_compliance_documents",
        "name": "aws_select_moov_compliance_documents",
        "cmd": "SELECT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_can_access_tenant(tenant_id)",
        "with_check": null
      },
      {
        "table": "public.moov_compliance_documents",
        "name": "aws_insert_moov_compliance_documents",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": null,
        "with_check": "public.aws_moov_onboarding_writer(tenant_id)"
      },
      {
        "table": "public.moov_compliance_documents",
        "name": "aws_update_moov_compliance_documents",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_moov_onboarding_writer(tenant_id)",
        "with_check": "public.aws_moov_onboarding_writer(tenant_id)"
      },
      {
        "table": "public.moov_onboarding_outbox",
        "name": "aws_select_moov_onboarding_outbox",
        "cmd": "SELECT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_can_access_tenant(tenant_id)",
        "with_check": null
      },
      {
        "table": "public.moov_onboarding_outbox",
        "name": "aws_insert_moov_onboarding_outbox",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": null,
        "with_check": "public.aws_moov_onboarding_writer(tenant_id)"
      },
      {
        "table": "public.moov_onboarding_outbox",
        "name": "aws_update_moov_onboarding_outbox",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_moov_onboarding_writer(tenant_id)",
        "with_check": "public.aws_moov_onboarding_writer(tenant_id)"
      },
      {
        "table": "public.payment_provider_accounts",
        "name": "aws_onboarding_insert_payment_provider_accounts",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": null,
        "with_check": "public.aws_moov_onboarding_writer(tenant_id)"
      },
      {
        "table": "public.payment_provider_accounts",
        "name": "aws_onboarding_update_payment_provider_accounts",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_moov_onboarding_writer(tenant_id)",
        "with_check": "public.aws_moov_onboarding_writer(tenant_id)"
      },
      {
        "table": "public.payment_provider_accounts",
        "name": "aws_webhook_select_payment_provider_accounts",
        "cmd": "SELECT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_moov_webhook_apply_active()",
        "with_check": null
      },
      {
        "table": "public.payment_provider_accounts",
        "name": "aws_webhook_update_payment_provider_accounts",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_moov_webhook_apply_active()",
        "with_check": "public.aws_moov_webhook_apply_active()"
      },
      {
        "table": "public.payment_provider_methods",
        "name": "aws_onboarding_insert_payment_provider_methods",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": null,
        "with_check": "public.aws_moov_onboarding_writer(tenant_id)"
      },
      {
        "table": "public.payment_provider_methods",
        "name": "aws_onboarding_update_payment_provider_methods",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_moov_onboarding_writer(tenant_id)",
        "with_check": "public.aws_moov_onboarding_writer(tenant_id)"
      },
      {
        "table": "public.payment_method_verifications",
        "name": "aws_onboarding_insert_payment_method_verifications",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": null,
        "with_check": "public.aws_moov_onboarding_writer(tenant_id)"
      },
      {
        "table": "public.payment_method_verifications",
        "name": "aws_onboarding_update_payment_method_verifications",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_moov_onboarding_writer(tenant_id)",
        "with_check": "public.aws_moov_onboarding_writer(tenant_id)"
      },
      {
        "table": "public.payment_event_log",
        "name": "aws_onboarding_insert_payment_event_log",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": null,
        "with_check": "public.aws_moov_onboarding_writer(tenant_id)"
      },
      {
        "table": "public.payment_event_log",
        "name": "aws_webhook_insert_payment_event_log",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": null,
        "with_check": "public.aws_moov_webhook_apply_active()"
      },
      {
        "table": "public.payment_idempotency_keys",
        "name": "aws_onboarding_insert_payment_idempotency_keys",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": null,
        "with_check": "public.aws_moov_onboarding_writer(tenant_id)"
      },
      {
        "table": "public.payment_idempotency_keys",
        "name": "aws_onboarding_update_payment_idempotency_keys",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_moov_onboarding_writer(tenant_id)",
        "with_check": "public.aws_moov_onboarding_writer(tenant_id)"
      }
    ],
    "tables": [
      {
        "name": "public.moov_onboarding_profiles",
        "rls": true,
        "forced": false,
        "columns": [
          [
            "id",
            "uuid",
            true,
            "gen_random_uuid()"
          ],
          [
            "tenant_id",
            "uuid",
            true,
            null
          ],
          [
            "environment",
            "text",
            true,
            null
          ],
          [
            "legal_name",
            "text",
            false,
            null
          ],
          [
            "dba",
            "text",
            false,
            null
          ],
          [
            "business_type",
            "text",
            false,
            null
          ],
          [
            "email",
            "text",
            false,
            null
          ],
          [
            "phone",
            "text",
            false,
            null
          ],
          [
            "website",
            "text",
            false,
            null
          ],
          [
            "description",
            "text",
            false,
            null
          ],
          [
            "address",
            "jsonb",
            true,
            "'{}'::jsonb"
          ],
          [
            "ein_ciphertext",
            "text",
            false,
            null
          ],
          [
            "ein_last4",
            "text",
            false,
            null
          ],
          [
            "ein_key_arn",
            "text",
            false,
            null
          ],
          [
            "moov_account_id",
            "text",
            false,
            null
          ],
          [
            "moov_profile_synced_at",
            "timestamp with time zone",
            false,
            null
          ],
          [
            "sync_pending",
            "boolean",
            true,
            "false"
          ],
          [
            "last_error_code",
            "text",
            false,
            null
          ],
          [
            "last_webhook_event_type",
            "text",
            false,
            null
          ],
          [
            "last_webhook_event_at",
            "timestamp with time zone",
            false,
            null
          ],
          [
            "submitted_by",
            "uuid",
            false,
            null
          ],
          [
            "created_at",
            "timestamp with time zone",
            true,
            "now()"
          ],
          [
            "updated_at",
            "timestamp with time zone",
            true,
            "now()"
          ]
        ],
        "constraints": [
          [
            "moov_onboarding_profiles_ein_ciphertext_check",
            "CHECK (((ein_ciphertext IS NULL) OR (ein_ciphertext ~~ 'kms:v1:%'::text)))"
          ],
          [
            "moov_onboarding_profiles_ein_last4_check",
            "CHECK (((ein_last4 IS NULL) OR (ein_last4 ~ '^[0-9]{4}$'::text)))"
          ],
          [
            "moov_onboarding_profiles_ein_pair_check",
            "CHECK (((ein_ciphertext IS NULL) = (ein_last4 IS NULL)))"
          ],
          [
            "moov_onboarding_profiles_environment_check",
            "CHECK ((environment = ANY (ARRAY['sandbox'::text, 'production'::text])))"
          ],
          [
            "moov_onboarding_profiles_pkey",
            "PRIMARY KEY (id)"
          ],
          [
            "moov_onboarding_profiles_submitted_by_fkey",
            "FOREIGN KEY (submitted_by) REFERENCES public.identity_accounts(application_user_id) ON DELETE SET NULL"
          ],
          [
            "moov_onboarding_profiles_tenant_env_unique",
            "UNIQUE (tenant_id, environment)"
          ],
          [
            "moov_onboarding_profiles_tenant_id_fkey",
            "FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE"
          ]
        ],
        "indexes": [
          [
            "moov_onboarding_profiles_moov_account_idx",
            "CREATE INDEX moov_onboarding_profiles_moov_account_idx ON public.moov_onboarding_profiles USING btree (environment, moov_account_id) WHERE (moov_account_id IS NOT NULL)"
          ],
          [
            "moov_onboarding_profiles_pkey",
            "CREATE UNIQUE INDEX moov_onboarding_profiles_pkey ON public.moov_onboarding_profiles USING btree (id)"
          ],
          [
            "moov_onboarding_profiles_tenant_env_unique",
            "CREATE UNIQUE INDEX moov_onboarding_profiles_tenant_env_unique ON public.moov_onboarding_profiles USING btree (tenant_id, environment)"
          ]
        ],
        "acl": [
          "authenticated INSERT",
          "authenticated SELECT",
          "authenticated UPDATE",
          "checksops INSERT",
          "checksops SELECT",
          "checksops UPDATE"
        ]
      },
      {
        "name": "public.moov_onboarding_representatives",
        "rls": true,
        "forced": false,
        "columns": [
          [
            "id",
            "uuid",
            true,
            "gen_random_uuid()"
          ],
          [
            "tenant_id",
            "uuid",
            true,
            null
          ],
          [
            "environment",
            "text",
            true,
            null
          ],
          [
            "first_name",
            "text",
            true,
            null
          ],
          [
            "last_name",
            "text",
            true,
            null
          ],
          [
            "email",
            "text",
            false,
            null
          ],
          [
            "phone",
            "text",
            false,
            null
          ],
          [
            "title",
            "text",
            false,
            null
          ],
          [
            "address",
            "jsonb",
            true,
            "'{}'::jsonb"
          ],
          [
            "is_controller",
            "boolean",
            true,
            "false"
          ],
          [
            "is_owner",
            "boolean",
            true,
            "false"
          ],
          [
            "ownership_pct",
            "numeric(5,2)",
            false,
            null
          ],
          [
            "dob_ciphertext",
            "text",
            false,
            null
          ],
          [
            "dob_year",
            "smallint",
            false,
            null
          ],
          [
            "ssn_last4",
            "text",
            false,
            null
          ],
          [
            "ssn_resubmit_required",
            "boolean",
            true,
            "false"
          ],
          [
            "moov_representative_id",
            "text",
            false,
            null
          ],
          [
            "moov_synced_at",
            "timestamp with time zone",
            false,
            null
          ],
          [
            "last_error_code",
            "text",
            false,
            null
          ],
          [
            "removed_at",
            "timestamp with time zone",
            false,
            null
          ],
          [
            "created_by",
            "uuid",
            false,
            null
          ],
          [
            "created_at",
            "timestamp with time zone",
            true,
            "now()"
          ],
          [
            "updated_at",
            "timestamp with time zone",
            true,
            "now()"
          ]
        ],
        "constraints": [
          [
            "moov_onboarding_representatives_created_by_fkey",
            "FOREIGN KEY (created_by) REFERENCES public.identity_accounts(application_user_id) ON DELETE SET NULL"
          ],
          [
            "moov_onboarding_representatives_dob_ciphertext_check",
            "CHECK (((dob_ciphertext IS NULL) OR (dob_ciphertext ~~ 'kms:v1:%'::text)))"
          ],
          [
            "moov_onboarding_representatives_environment_check",
            "CHECK ((environment = ANY (ARRAY['sandbox'::text, 'production'::text])))"
          ],
          [
            "moov_onboarding_representatives_ownership_check",
            "CHECK (((ownership_pct IS NULL) OR ((ownership_pct >= (0)::numeric) AND (ownership_pct <= (100)::numeric))))"
          ],
          [
            "moov_onboarding_representatives_pkey",
            "PRIMARY KEY (id)"
          ],
          [
            "moov_onboarding_representatives_profile_fkey",
            "FOREIGN KEY (tenant_id, environment) REFERENCES public.moov_onboarding_profiles(tenant_id, environment) ON DELETE CASCADE"
          ],
          [
            "moov_onboarding_representatives_ssn_last4_check",
            "CHECK (((ssn_last4 IS NULL) OR (ssn_last4 ~ '^[0-9]{4}$'::text)))"
          ]
        ],
        "indexes": [
          [
            "moov_onboarding_representatives_moov_id_unique",
            "CREATE UNIQUE INDEX moov_onboarding_representatives_moov_id_unique ON public.moov_onboarding_representatives USING btree (environment, moov_representative_id) WHERE (moov_representative_id IS NOT NULL)"
          ],
          [
            "moov_onboarding_representatives_pkey",
            "CREATE UNIQUE INDEX moov_onboarding_representatives_pkey ON public.moov_onboarding_representatives USING btree (id)"
          ],
          [
            "moov_onboarding_representatives_tenant_idx",
            "CREATE INDEX moov_onboarding_representatives_tenant_idx ON public.moov_onboarding_representatives USING btree (tenant_id, environment)"
          ]
        ],
        "acl": [
          "authenticated INSERT",
          "authenticated SELECT",
          "authenticated UPDATE",
          "checksops INSERT",
          "checksops SELECT",
          "checksops UPDATE"
        ]
      },
      {
        "name": "public.moov_compliance_documents",
        "rls": true,
        "forced": false,
        "columns": [
          [
            "id",
            "uuid",
            true,
            "gen_random_uuid()"
          ],
          [
            "tenant_id",
            "uuid",
            true,
            null
          ],
          [
            "environment",
            "text",
            true,
            null
          ],
          [
            "purpose",
            "text",
            true,
            null
          ],
          [
            "representative_id",
            "uuid",
            false,
            null
          ],
          [
            "file_name",
            "text",
            true,
            null
          ],
          [
            "content_type",
            "text",
            true,
            null
          ],
          [
            "size_bytes",
            "bigint",
            true,
            null
          ],
          [
            "storage_key",
            "text",
            true,
            null
          ],
          [
            "kms_key_arn",
            "text",
            true,
            null
          ],
          [
            "final_storage_key",
            "text",
            false,
            null
          ],
          [
            "s3_version_id",
            "text",
            false,
            null
          ],
          [
            "status",
            "text",
            true,
            "'pending_upload'::text"
          ],
          [
            "sha256",
            "text",
            false,
            null
          ],
          [
            "moov_account_id",
            "text",
            false,
            null
          ],
          [
            "moov_file_id",
            "text",
            false,
            null
          ],
          [
            "moov_status",
            "text",
            false,
            null
          ],
          [
            "last_error_code",
            "text",
            false,
            null
          ],
          [
            "uploaded_by",
            "uuid",
            false,
            null
          ],
          [
            "upload_url_issued_at",
            "timestamp with time zone",
            false,
            null
          ],
          [
            "uploaded_at",
            "timestamp with time zone",
            false,
            null
          ],
          [
            "sent_at",
            "timestamp with time zone",
            false,
            null
          ],
          [
            "created_at",
            "timestamp with time zone",
            true,
            "now()"
          ],
          [
            "updated_at",
            "timestamp with time zone",
            true,
            "now()"
          ]
        ],
        "constraints": [
          [
            "moov_compliance_documents_content_type_check",
            "CHECK ((content_type = ANY (ARRAY['application/pdf'::text, 'image/jpeg'::text, 'image/png'::text, 'text/csv'::text])))"
          ],
          [
            "moov_compliance_documents_environment_check",
            "CHECK ((environment = ANY (ARRAY['sandbox'::text, 'production'::text])))"
          ],
          [
            "moov_compliance_documents_final_key_check",
            "CHECK (((final_storage_key IS NULL) OR (final_storage_key = ((('files/verification-docs/final/'::text || (tenant_id)::text) || '/'::text) || (id)::text))))"
          ],
          [
            "moov_compliance_documents_pkey",
            "PRIMARY KEY (id)"
          ],
          [
            "moov_compliance_documents_purpose_check",
            "CHECK ((purpose = ANY (ARRAY['business_verification'::text, 'identity_verification'::text, 'individual_verification'::text, 'representative_verification'::text, 'w9'::text, 'bank_statement'::text, 'license'::text, 'insurance'::text, 'saas_agreement'::text, 'terms_of_service'::text, 'privacy_policy'::text])))"
          ],
          [
            "moov_compliance_documents_representative_id_fkey",
            "FOREIGN KEY (representative_id) REFERENCES public.moov_onboarding_representatives(id) ON DELETE SET NULL"
          ],
          [
            "moov_compliance_documents_size_check",
            "CHECK (((size_bytes >= 1) AND (size_bytes <= 20971520)))"
          ],
          [
            "moov_compliance_documents_status_check",
            "CHECK ((status = ANY (ARRAY['pending_upload'::text, 'stored'::text, 'sent'::text, 'rejected'::text])))"
          ],
          [
            "moov_compliance_documents_storage_key_check",
            "CHECK ((storage_key = ((('files/verification-docs/uploads/'::text || (tenant_id)::text) || '/'::text) || (id)::text)))"
          ],
          [
            "moov_compliance_documents_tenant_id_fkey",
            "FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE"
          ],
          [
            "moov_compliance_documents_uploaded_by_fkey",
            "FOREIGN KEY (uploaded_by) REFERENCES public.identity_accounts(application_user_id) ON DELETE SET NULL"
          ],
          [
            "moov_compliance_documents_version_check",
            "CHECK (((status <> ALL (ARRAY['stored'::text, 'sent'::text])) OR ((s3_version_id IS NOT NULL) AND (final_storage_key IS NOT NULL))))"
          ]
        ],
        "indexes": [
          [
            "moov_compliance_documents_moov_file_unique",
            "CREATE UNIQUE INDEX moov_compliance_documents_moov_file_unique ON public.moov_compliance_documents USING btree (environment, moov_file_id) WHERE (moov_file_id IS NOT NULL)"
          ],
          [
            "moov_compliance_documents_pkey",
            "CREATE UNIQUE INDEX moov_compliance_documents_pkey ON public.moov_compliance_documents USING btree (id)"
          ],
          [
            "moov_compliance_documents_tenant_idx",
            "CREATE INDEX moov_compliance_documents_tenant_idx ON public.moov_compliance_documents USING btree (tenant_id, environment, created_at DESC)"
          ]
        ],
        "acl": [
          "authenticated INSERT",
          "authenticated SELECT",
          "authenticated UPDATE",
          "checksops INSERT",
          "checksops SELECT",
          "checksops UPDATE"
        ]
      },
      {
        "name": "public.moov_onboarding_outbox",
        "rls": true,
        "forced": false,
        "columns": [
          [
            "id",
            "uuid",
            true,
            "gen_random_uuid()"
          ],
          [
            "tenant_id",
            "uuid",
            true,
            null
          ],
          [
            "environment",
            "text",
            true,
            null
          ],
          [
            "kind",
            "text",
            true,
            null
          ],
          [
            "subject_id",
            "uuid",
            true,
            null
          ],
          [
            "payload",
            "jsonb",
            true,
            "'{}'::jsonb"
          ],
          [
            "status",
            "text",
            true,
            "'pending'::text"
          ],
          [
            "attempts",
            "integer",
            true,
            "0"
          ],
          [
            "next_attempt_at",
            "timestamp with time zone",
            false,
            null
          ],
          [
            "last_error_code",
            "text",
            false,
            null
          ],
          [
            "created_by",
            "uuid",
            false,
            null
          ],
          [
            "created_at",
            "timestamp with time zone",
            true,
            "now()"
          ],
          [
            "updated_at",
            "timestamp with time zone",
            true,
            "now()"
          ],
          [
            "completed_at",
            "timestamp with time zone",
            false,
            null
          ]
        ],
        "constraints": [
          [
            "moov_onboarding_outbox_attempts_check",
            "CHECK (((attempts >= 0) AND (attempts <= 10)))"
          ],
          [
            "moov_onboarding_outbox_created_by_fkey",
            "FOREIGN KEY (created_by) REFERENCES public.identity_accounts(application_user_id) ON DELETE SET NULL"
          ],
          [
            "moov_onboarding_outbox_environment_check",
            "CHECK ((environment = ANY (ARRAY['sandbox'::text, 'production'::text])))"
          ],
          [
            "moov_onboarding_outbox_kind_check",
            "CHECK ((kind = ANY (ARRAY['onboarding_sync'::text, 'document_upload'::text])))"
          ],
          [
            "moov_onboarding_outbox_payload_no_pii",
            "CHECK ((((payload)::text !~* '\"(ssn|ssn_full|ein|tax_?id|government_?id|dob|birth_?date|account_?number|routing_?number|file_?base64)\"\\s*:'::text) AND ((payload)::text !~ '\"[0-9]{3}-?[0-9]{2}-?[0-9]{4}\"'::text)))"
          ],
          [
            "moov_onboarding_outbox_pkey",
            "PRIMARY KEY (id)"
          ],
          [
            "moov_onboarding_outbox_status_check",
            "CHECK ((status = ANY (ARRAY['pending'::text, 'completed'::text, 'abandoned'::text, 'failed'::text])))"
          ],
          [
            "moov_onboarding_outbox_tenant_id_fkey",
            "FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE"
          ]
        ],
        "indexes": [
          [
            "moov_onboarding_outbox_one_pending",
            "CREATE UNIQUE INDEX moov_onboarding_outbox_one_pending ON public.moov_onboarding_outbox USING btree (tenant_id, environment, kind, subject_id) WHERE (status = 'pending'::text)"
          ],
          [
            "moov_onboarding_outbox_pkey",
            "CREATE UNIQUE INDEX moov_onboarding_outbox_pkey ON public.moov_onboarding_outbox USING btree (id)"
          ],
          [
            "moov_onboarding_outbox_tenant_idx",
            "CREATE INDEX moov_onboarding_outbox_tenant_idx ON public.moov_onboarding_outbox USING btree (tenant_id, environment, status)"
          ]
        ],
        "acl": [
          "authenticated INSERT",
          "authenticated SELECT",
          "authenticated UPDATE",
          "checksops INSERT",
          "checksops SELECT",
          "checksops UPDATE"
        ]
      }
    ],
    "added_columns": [
      {
        "table": "public.payment_provider_methods",
        "column": "routing_last_four",
        "type": "text",
        "notnull": false,
        "default": null,
        "acl": []
      }
    ],
    "constraints": [
      {
        "table": "public.payment_provider_methods",
        "name": "payment_provider_methods_routing_last_four_check",
        "def": "CHECK (((routing_last_four IS NULL) OR (routing_last_four ~ '^[0-9]{4}$'::text)))"
      }
    ],
    "altered_relations": [
      "public.payment_provider_accounts",
      "public.payment_provider_methods",
      "public.payment_method_verifications",
      "public.payment_event_log",
      "public.payment_idempotency_keys"
    ]
  },
  sql92: {
    "key": "sql92",
    "label": "SQL 92",
    "choice": "sql92-signature-request-check-files-link-grant",
    "production_pin_rel": "ops/deployment-guard/sql92-signature-request-check-files-link-grant-production-apply.json",
    "script": "sql92-signature-request-check-files-link-grant-production-apply",
    "prerequisites": [
      "public.check_files",
      "column public.check_files.signature_request_id",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [],
    "functions": [],
    "column_acl": [
      {
        "table": "public.check_files",
        "column": "signature_request_id",
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      }
    ],
    "altered_relations": [
      "public.check_files"
    ]
  },
  sql93: {
    "key": "sql93",
    "label": "SQL 93",
    "choice": "sql93-tenant-company-info",
    "production_pin_rel": "ops/deployment-guard/sql93-tenant-company-info-production-apply.json",
    "script": "sql93-tenant-company-info-production-apply",
    "prerequisites": [
      "public.tenants",
      "public.aws_is_tenant_member(uuid)",
      "public.aws_is_authenticated()"
    ],
    "predecessors": [
      "sql90"
    ],
    "refuse_after": [
      {
        "key": "sql96",
        "object": "public.aws_platform_owner_set_tenant_pricing(uuid, jsonb)"
      }
    ],
    "functions": [
      {
        "identity": "public.aws_tenants_member_column_guard()",
        "acl": [
          "PUBLIC EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": []
      }
    ],
    "dropped_policies": [
      {
        "table": "public.tenants",
        "name": "aws_member_update_tenant_branding"
      }
    ],
    "added_columns": [
      {
        "table": "public.tenants",
        "column": "company_address",
        "type": "text",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.tenants",
        "column": "company_phone",
        "type": "text",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.tenants",
        "column": "company_email",
        "type": "text",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.tenants",
        "column": "letterhead_url",
        "type": "text",
        "notnull": false,
        "default": null,
        "acl": []
      }
    ],
    "triggers": [
      {
        "table": "public.tenants",
        "name": "aws_tenants_member_column_guard",
        "def": "CREATE TRIGGER aws_tenants_member_column_guard BEFORE UPDATE ON public.tenants FOR EACH ROW EXECUTE FUNCTION public.aws_tenants_member_column_guard()"
      }
    ],
    "altered_relations": [
      "public.tenants"
    ]
  },
  sql94: {
    "key": "sql94",
    "label": "SQL 94",
    "choice": "sql94-document-library-restore",
    "production_pin_rel": "ops/deployment-guard/sql94-document-library-restore-production-apply.json",
    "script": "sql94-document-library-restore-production-apply",
    "prerequisites": [
      "public.tenant_documents",
      "public.tenant_users",
      "public.claims",
      "public.check_intake_items",
      "public.homeowner_ledger_tokens",
      "public.homeowner_ledger_events",
      "auth.uid()",
      "role checksops",
      "role authenticated",
      "column public.tenant_documents.doc_type"
    ],
    "predecessors": [
      "sql29",
      "sql90"
    ],
    "reads_library": true,
    "extra_preconditions": [
      "doc_type_check_supported",
      "no_rows_outside_sql94_rule"
    ],
    "counts": {
      "rows_outside_sql94_rule": {
        "requires": [
          "public.tenant_documents"
        ],
        "sql": "SELECT count(*)::int AS n FROM public.tenant_documents\nWHERE NOT (doc_type IS NOT NULL AND (\n  doc_type = ANY (ARRAY['w9', 'license', 'insurance', 'saas_agreement', 'terms_of_service', 'privacy_policy',\n    'library:mortgage:w-9', 'library:mortgage:contractor-license', 'library:mortgage:general-liability-insurance',\n    'library:mortgage:workers-comp-insurance', 'library:mortgage:certificate-of-insurance', 'library:mortgage:signed-contract',\n    'library:mortgage:adjuster-tpa-letter']::text[])\n  OR (doc_type ~ '^library:(template|shingle|siding|catalog|letterhead):[a-z0-9]+(-[a-z0-9]+)*$'\n      AND char_length(regexp_replace(doc_type, '^library:[a-z]+:', '')) <= 60)))"
      }
    },
    "functions": [
      {
        "identity": "public.aws_tenant_document_doc_type_ok(text)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_homeowner_share_member(uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_homeowner_shared_documents_guard()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_public_homeowner_shared_documents(text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "authenticated EXECUTE"
        ]
      },
      {
        "identity": "public.aws_public_homeowner_shared_document(text, uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "authenticated EXECUTE"
        ]
      }
    ],
    "policies": [
      {
        "table": "public.homeowner_shared_documents",
        "name": "aws_select_homeowner_shared_documents",
        "cmd": "SELECT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_homeowner_share_member(tenant_id)",
        "with_check": null
      },
      {
        "table": "public.homeowner_shared_documents",
        "name": "aws_insert_homeowner_shared_documents",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": null,
        "with_check": "(public.aws_homeowner_share_member(tenant_id) AND (shared_by = auth.uid()))"
      },
      {
        "table": "public.homeowner_shared_documents",
        "name": "aws_update_homeowner_shared_documents",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_homeowner_share_member(tenant_id)",
        "with_check": "public.aws_homeowner_share_member(tenant_id)"
      }
    ],
    "tables": [
      {
        "name": "public.homeowner_shared_documents",
        "rls": true,
        "forced": false,
        "columns": [
          [
            "id",
            "uuid",
            true,
            "gen_random_uuid()"
          ],
          [
            "tenant_id",
            "uuid",
            true,
            null
          ],
          [
            "claim_id",
            "uuid",
            true,
            null
          ],
          [
            "tenant_document_id",
            "uuid",
            true,
            null
          ],
          [
            "shared_by",
            "uuid",
            false,
            null
          ],
          [
            "shared_at",
            "timestamp with time zone",
            true,
            "now()"
          ],
          [
            "revoked_at",
            "timestamp with time zone",
            false,
            null,
            [
              "authenticated UPDATE",
              "checksops UPDATE"
            ]
          ],
          [
            "revoked_by",
            "uuid",
            false,
            null,
            [
              "authenticated UPDATE",
              "checksops UPDATE"
            ]
          ]
        ],
        "constraints": [
          [
            "homeowner_shared_documents_claim_id_fkey",
            "FOREIGN KEY (claim_id) REFERENCES public.claims(id) ON DELETE CASCADE"
          ],
          [
            "homeowner_shared_documents_pkey",
            "PRIMARY KEY (id)"
          ],
          [
            "homeowner_shared_documents_revoked_by_check",
            "CHECK (((revoked_at IS NOT NULL) OR (revoked_by IS NULL)))"
          ],
          [
            "homeowner_shared_documents_tenant_document_id_fkey",
            "FOREIGN KEY (tenant_document_id) REFERENCES public.tenant_documents(id) ON DELETE CASCADE"
          ]
        ],
        "indexes": [
          [
            "homeowner_shared_documents_active_uniq",
            "CREATE UNIQUE INDEX homeowner_shared_documents_active_uniq ON public.homeowner_shared_documents USING btree (claim_id, tenant_document_id) WHERE (revoked_at IS NULL)"
          ],
          [
            "homeowner_shared_documents_pkey",
            "CREATE UNIQUE INDEX homeowner_shared_documents_pkey ON public.homeowner_shared_documents USING btree (id)"
          ],
          [
            "homeowner_shared_documents_tenant_claim_idx",
            "CREATE INDEX homeowner_shared_documents_tenant_claim_idx ON public.homeowner_shared_documents USING btree (tenant_id, claim_id)"
          ]
        ],
        "acl": [
          "authenticated INSERT",
          "authenticated SELECT",
          "checksops INSERT",
          "checksops SELECT"
        ]
      }
    ],
    "constraints": [
      {
        "table": "public.tenant_documents",
        "name": "tenant_documents_doc_type_check",
        "def": "CHECK (public.aws_tenant_document_doc_type_ok(doc_type))"
      }
    ],
    "triggers": [
      {
        "table": "public.homeowner_shared_documents",
        "name": "homeowner_shared_documents_guard",
        "def": "CREATE TRIGGER homeowner_shared_documents_guard BEFORE INSERT OR UPDATE ON public.homeowner_shared_documents FOR EACH ROW EXECUTE FUNCTION public.aws_homeowner_shared_documents_guard()"
      }
    ],
    "altered_relations": [
      "public.tenant_documents"
    ]
  },
  sql95: {
    "key": "sql95",
    "label": "SQL 95",
    "choice": "sql95-remove-freedom-claims-bridge",
    "production_pin_rel": "ops/deployment-guard/sql95-remove-freedom-claims-bridge-production-apply.json",
    "script": "sql95-remove-freedom-claims-bridge-production-apply",
    "prerequisites": [
      "public.check_intake_items"
    ],
    "predecessors": [],
    "functions": [],
    "dropped_functions": [
      "public.notify_freedom_status_change()",
      "public.list_checks_by_freedom_claim(text, uuid)",
      "public.aws_ingest_shared_check(jsonb)",
      "public.vault_create_bridge_secret(text)",
      "public.vault_update_bridge_secret(text)"
    ],
    "dropped_triggers": [
      {
        "table": "public.check_intake_items",
        "name": "trg_notify_freedom_status_change"
      }
    ],
    "altered_relations": [
      "public.check_intake_items"
    ]
  },
  sql96: {
    "key": "sql96",
    "label": "SQL 96",
    "choice": "sql96-platform-owner-tenant-pricing",
    "production_pin_rel": "ops/deployment-guard/sql96-platform-owner-tenant-pricing-production-apply.json",
    "script": "sql96-platform-owner-tenant-pricing-production-apply",
    "prerequisites": [
      "public.tenants",
      "auth.uid()",
      "public.is_platform_owner()",
      "public.aws_is_authenticated()",
      "public.aws_is_tenant_member(uuid)",
      "public.aws_tenants_member_column_guard()",
      "public.platform_fee_schedules",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [
      "sql93"
    ],
    "refuse_after": [
      {
        "key": "sql98",
        "object": "public.aws_platform_owner_set_tenant_deposits_enabled(uuid, boolean)"
      }
    ],
    "supersedes": [
      "sql93"
    ],
    "functions": [
      {
        "identity": "public.aws_tenant_pricing_columns()",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_tenant_pricing_audit_row()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_tenants_member_column_guard()",
        "acl": [
          "PUBLIC EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": []
      },
      {
        "identity": "public.aws_platform_owner_set_tenant_pricing(uuid, jsonb)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "policies": [
      {
        "table": "public.tenant_pricing_audit",
        "name": "aws_select_tenant_pricing_audit",
        "cmd": "SELECT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_is_authenticated() AND COALESCE(public.is_platform_owner(), false))",
        "with_check": null
      },
      {
        "table": "public.platform_fee_schedules",
        "name": "aws_write_platform_fee_schedules",
        "cmd": "ALL",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_is_authenticated() AND COALESCE(public.is_platform_owner(), false))",
        "with_check": "(public.aws_is_authenticated() AND COALESCE(public.is_platform_owner(), false))"
      }
    ],
    "tables": [
      {
        "name": "public.tenant_pricing_audit",
        "rls": true,
        "forced": false,
        "columns": [
          [
            "id",
            "uuid",
            true,
            "gen_random_uuid()"
          ],
          [
            "tenant_id",
            "uuid",
            true,
            null
          ],
          [
            "actor_id",
            "uuid",
            false,
            null
          ],
          [
            "field",
            "text",
            true,
            null
          ],
          [
            "old_value",
            "jsonb",
            false,
            null
          ],
          [
            "new_value",
            "jsonb",
            false,
            null
          ],
          [
            "created_at",
            "timestamp with time zone",
            true,
            "now()"
          ]
        ],
        "constraints": [
          [
            "tenant_pricing_audit_pkey",
            "PRIMARY KEY (id)"
          ]
        ],
        "indexes": [
          [
            "tenant_pricing_audit_pkey",
            "CREATE UNIQUE INDEX tenant_pricing_audit_pkey ON public.tenant_pricing_audit USING btree (id)"
          ],
          [
            "tenant_pricing_audit_tenant_idx",
            "CREATE INDEX tenant_pricing_audit_tenant_idx ON public.tenant_pricing_audit USING btree (tenant_id, created_at DESC)"
          ]
        ],
        "acl": [
          "authenticated SELECT",
          "checksops SELECT"
        ]
      }
    ],
    "triggers": [
      {
        "table": "public.tenants",
        "name": "aws_tenant_pricing_audit",
        "def": "CREATE TRIGGER aws_tenant_pricing_audit AFTER UPDATE ON public.tenants FOR EACH ROW EXECUTE FUNCTION public.aws_tenant_pricing_audit_row()"
      }
    ],
    "altered_relations": [
      "public.tenants",
      "public.platform_fee_schedules"
    ]
  },
  sql97: {
    "key": "sql97",
    "label": "SQL 97",
    "choice": "sql97-financial-stepup-log-server-writer",
    "production_pin_rel": "ops/deployment-guard/sql97-financial-stepup-log-server-writer-production-apply.json",
    "script": "sql97-financial-stepup-log-server-writer-production-apply",
    "prerequisites": [
      "public.financial_stepup_log",
      "column public.financial_stepup_log.metadata",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_financial_stepup_log_writer_guard()",
        "acl": [
          "owner EXECUTE"
        ]
      }
    ],
    "triggers": [
      {
        "table": "public.financial_stepup_log",
        "name": "aws_financial_stepup_log_writer_guard",
        "def": "CREATE TRIGGER aws_financial_stepup_log_writer_guard BEFORE INSERT ON public.financial_stepup_log FOR EACH ROW EXECUTE FUNCTION public.aws_financial_stepup_log_writer_guard()"
      }
    ],
    "table_privileges": [
      {
        "table": "public.financial_stepup_log",
        "grantees": [
          "PUBLIC",
          "authenticated",
          "checksops"
        ],
        "privileges": [
          "INSERT"
        ],
        "intended": [
          "checksops INSERT"
        ]
      }
    ],
    "altered_relations": [
      "public.financial_stepup_log"
    ]
  },
  sql98: {
    "key": "sql98",
    "label": "SQL 98",
    "choice": "sql98-tenant-fee-collection",
    "production_pin_rel": "ops/deployment-guard/sql98-tenant-fee-collection-production-apply.json",
    "script": "sql98-tenant-fee-collection-production-apply",
    "prerequisites": [
      "public.tenants",
      "public.check_intake_items",
      "public.check_billing_events",
      "public.check_billing_config",
      "public.tenant_maintenance_payments",
      "auth.uid()",
      "public.is_platform_owner()",
      "public.aws_is_authenticated()",
      "public.aws_platform_owner_set_tenant_pricing(uuid, jsonb)",
      "public.aws_tenant_pricing_columns()",
      "public.aws_is_tenant_member(uuid)",
      "public.tenant_pricing_audit",
      "column public.tenant_maintenance_payments.billing_period",
      "column public.tenant_maintenance_payments.tenant_id",
      "column public.check_billing_events.event_type",
      "column public.check_billing_events.check_intake_item_id",
      "column public.check_billing_events.tenant_id",
      "column public.check_billing_events.unit_price_cents",
      "column public.check_billing_events.currency",
      "column public.check_billing_events.status",
      "column public.check_billing_config.price_per_check_cents",
      "column public.check_billing_config.currency",
      "column public.check_billing_config.active",
      "column public.check_billing_config.created_at",
      "column public.check_intake_items.status",
      "column public.check_intake_items.tenant_id",
      "column public.tenants.per_check_billing_enabled",
      "column public.tenants.per_check_rate_cents",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [
      "sql96"
    ],
    "refuse_after": [
      {
        "key": "sql102",
        "object": "public.aws_platform_owner_set_tenant_profile(uuid, jsonb)"
      }
    ],
    "supersedes": [
      "sql96"
    ],
    "extra_preconditions": [
      "no_duplicate_billing_periods",
      "check_billing_config_active_or_empty",
      "platform_billing_destination_absent_empty_or_reviewed"
    ],
    "counts": {
      "platform_billing_destination_rows": {
        "requires": [
          "public.platform_billing_destination"
        ],
        "sql": "SELECT count(*)::int AS n FROM public.platform_billing_destination"
      },
      "platform_billing_destination_production_rows": {
        "requires": [
          "public.platform_billing_destination",
          "column public.platform_billing_destination.environment"
        ],
        "sql": "SELECT count(*)::int AS n FROM public.platform_billing_destination WHERE environment = 'production'"
      },
      "platform_billing_destination_sandbox_rows": {
        "requires": [
          "public.platform_billing_destination",
          "column public.platform_billing_destination.environment"
        ],
        "sql": "SELECT count(*)::int AS n FROM public.platform_billing_destination WHERE environment = 'sandbox'"
      },
      "platform_billing_destination_reviewed_account_rows": {
        "requires": [
          "public.platform_billing_destination",
          "column public.platform_billing_destination.moov_account_id"
        ],
        "sql": "SELECT count(*)::int AS n FROM public.platform_billing_destination WHERE moov_account_id = '41cb5d67-4911-4bef-aad5-d8ee9c582208'"
      },
      "platform_billing_destination_production_reviewed_account_rows": {
        "requires": [
          "public.platform_billing_destination",
          "column public.platform_billing_destination.environment",
          "column public.platform_billing_destination.moov_account_id"
        ],
        "sql": "SELECT count(*)::int AS n FROM public.platform_billing_destination WHERE environment = 'production' AND moov_account_id = '41cb5d67-4911-4bef-aad5-d8ee9c582208'"
      },
      "platform_billing_destination_payment_method_rows": {
        "requires": [
          "public.platform_billing_destination",
          "column public.platform_billing_destination.moov_payment_method_id"
        ],
        "sql": "SELECT count(*)::int AS n FROM public.platform_billing_destination WHERE COALESCE(moov_payment_method_id, '') <> ''"
      },
      "platform_billing_destination_verified_rows": {
        "requires": [
          "public.platform_billing_destination",
          "column public.platform_billing_destination.verified_at"
        ],
        "sql": "SELECT count(*)::int AS n FROM public.platform_billing_destination WHERE verified_at IS NOT NULL"
      },
      "duplicate_billing_periods": {
        "requires": [
          "public.tenant_maintenance_payments",
          "column public.tenant_maintenance_payments.billing_period"
        ],
        "sql": "SELECT count(*)::int AS n FROM (SELECT 1 FROM public.tenant_maintenance_payments\nWHERE billing_period IS NOT NULL GROUP BY tenant_id, billing_period HAVING count(*) > 1) d"
      },
      "check_billing_event_duplicates": {
        "requires": [
          "public.check_billing_events",
          "column public.check_billing_events.check_intake_item_id",
          "column public.check_billing_events.event_type"
        ],
        "sql": "SELECT count(*)::int AS n FROM (SELECT 1 FROM public.check_billing_events\nWHERE check_intake_item_id IS NOT NULL GROUP BY check_intake_item_id, event_type HAVING count(*) > 1) d"
      },
      "check_billing_config_rows": {
        "requires": [
          "public.check_billing_config"
        ],
        "sql": "SELECT count(*)::int AS n FROM public.check_billing_config"
      },
      "check_billing_config_active_rows": {
        "requires": [
          "public.check_billing_config",
          "column public.check_billing_config.active"
        ],
        "sql": "SELECT count(*)::int AS n FROM public.check_billing_config WHERE active = true"
      }
    },
    "functions": [
      {
        "identity": "public.aws_check_billing_default_price_cents()",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_check_billing_charges_when_per_check_off()",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.record_check_billing_event()",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_platform_owner_record_billing_audit(jsonb)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_platform_billing_destination_audit_row()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_tenant_deposits_enabled(uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_tenant_deposits_enabled_audit_row()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_platform_owner_set_tenant_deposits_enabled(uuid, boolean)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_tenants_member_column_guard()",
        "acl": [
          "PUBLIC EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": []
      }
    ],
    "policies": [
      {
        "table": "public.platform_billing_audit",
        "name": "aws_select_platform_billing_audit",
        "cmd": "SELECT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_is_authenticated() AND COALESCE(public.is_platform_owner(), false))",
        "with_check": null
      },
      {
        "table": "public.tenant_fee_invoice_outbox",
        "name": "aws_platform_owner_tenant_fee_invoice_outbox",
        "cmd": "ALL",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_is_authenticated() AND COALESCE(public.is_platform_owner(), false))",
        "with_check": "(public.aws_is_authenticated() AND COALESCE(public.is_platform_owner(), false))"
      },
      {
        "table": "public.platform_billing_destination",
        "name": "aws_select_platform_billing_destination",
        "cmd": "SELECT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_is_authenticated() AND COALESCE(public.is_platform_owner(), false))",
        "with_check": null
      },
      {
        "table": "public.platform_billing_destination",
        "name": "aws_write_platform_billing_destination",
        "cmd": "ALL",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_is_authenticated() AND COALESCE(public.is_platform_owner(), false))",
        "with_check": "(public.aws_is_authenticated() AND COALESCE(public.is_platform_owner(), false))"
      }
    ],
    "tables": [
      {
        "name": "public.platform_billing_audit",
        "rls": true,
        "forced": false,
        "columns": [
          [
            "id",
            "uuid",
            true,
            "gen_random_uuid()"
          ],
          [
            "event",
            "text",
            true,
            null
          ],
          [
            "actor_id",
            "uuid",
            false,
            null
          ],
          [
            "tenant_id",
            "uuid",
            false,
            null
          ],
          [
            "billing_period",
            "text",
            false,
            null
          ],
          [
            "amount_cents",
            "bigint",
            false,
            null
          ],
          [
            "occurrence_id",
            "uuid",
            false,
            null
          ],
          [
            "provider_transfer_ids",
            "text[]",
            true,
            "ARRAY[]::text[]"
          ],
          [
            "outcome",
            "text",
            true,
            null
          ],
          [
            "preview_hash",
            "text",
            false,
            null
          ],
          [
            "details",
            "jsonb",
            true,
            "'{}'::jsonb"
          ],
          [
            "created_at",
            "timestamp with time zone",
            true,
            "now()"
          ]
        ],
        "constraints": [
          [
            "platform_billing_audit_event_check",
            "CHECK ((event = ANY (ARRAY['pull'::text, 'verify_debit'::text, 'destination_set'::text, 'invoice_email'::text])))"
          ],
          [
            "platform_billing_audit_pkey",
            "PRIMARY KEY (id)"
          ]
        ],
        "indexes": [
          [
            "platform_billing_audit_invoice_email_once_uidx",
            "CREATE UNIQUE INDEX platform_billing_audit_invoice_email_once_uidx ON public.platform_billing_audit USING btree (occurrence_id) WHERE ((event = 'invoice_email'::text) AND (outcome = ANY (ARRAY['sent'::text, 'sunk'::text])))"
          ],
          [
            "platform_billing_audit_pkey",
            "CREATE UNIQUE INDEX platform_billing_audit_pkey ON public.platform_billing_audit USING btree (id)"
          ],
          [
            "platform_billing_audit_tenant_idx",
            "CREATE INDEX platform_billing_audit_tenant_idx ON public.platform_billing_audit USING btree (tenant_id, created_at DESC)"
          ]
        ],
        "acl": [
          "authenticated SELECT",
          "checksops SELECT"
        ]
      },
      {
        "name": "public.tenant_fee_invoice_outbox",
        "rls": true,
        "forced": false,
        "columns": [
          [
            "occurrence_id",
            "uuid",
            true,
            null
          ],
          [
            "tenant_id",
            "uuid",
            true,
            null
          ],
          [
            "billing_period",
            "text",
            true,
            null
          ],
          [
            "status",
            "text",
            true,
            "'pending'::text"
          ],
          [
            "attempts",
            "integer",
            true,
            "0"
          ],
          [
            "last_error",
            "text",
            false,
            null
          ],
          [
            "message_id",
            "text",
            false,
            null
          ],
          [
            "created_at",
            "timestamp with time zone",
            true,
            "now()"
          ],
          [
            "updated_at",
            "timestamp with time zone",
            true,
            "now()"
          ]
        ],
        "constraints": [
          [
            "tenant_fee_invoice_outbox_pkey",
            "PRIMARY KEY (occurrence_id)"
          ],
          [
            "tenant_fee_invoice_outbox_status_check",
            "CHECK ((status = ANY (ARRAY['pending'::text, 'sending'::text, 'sent'::text, 'sunk'::text, 'failed'::text, 'no_recipient'::text])))"
          ]
        ],
        "indexes": [
          [
            "tenant_fee_invoice_outbox_pkey",
            "CREATE UNIQUE INDEX tenant_fee_invoice_outbox_pkey ON public.tenant_fee_invoice_outbox USING btree (occurrence_id)"
          ]
        ],
        "acl": [
          "authenticated SELECT",
          "checksops INSERT",
          "checksops SELECT",
          "checksops UPDATE"
        ]
      },
      {
        "name": "public.platform_billing_destination",
        "may_preexist": true,
        "revokes_from": [
          "PUBLIC",
          "authenticated",
          "checksops"
        ],
        "rls": true,
        "forced": false,
        "columns": [
          [
            "environment",
            "text",
            true,
            null
          ],
          [
            "moov_account_id",
            "text",
            true,
            null
          ],
          [
            "moov_payment_method_id",
            "text",
            true,
            null
          ],
          [
            "label",
            "text",
            true,
            "'ChecksOps merchant'::text"
          ],
          [
            "verified_at",
            "timestamp with time zone",
            false,
            null
          ],
          [
            "created_at",
            "timestamp with time zone",
            true,
            "now()"
          ],
          [
            "updated_at",
            "timestamp with time zone",
            true,
            "now()"
          ]
        ],
        "constraints": [
          [
            "platform_billing_destination_environment_check",
            "CHECK ((environment = ANY (ARRAY['sandbox'::text, 'production'::text])))"
          ],
          [
            "platform_billing_destination_pkey",
            "PRIMARY KEY (environment)"
          ]
        ],
        "indexes": [
          [
            "platform_billing_destination_pkey",
            "CREATE UNIQUE INDEX platform_billing_destination_pkey ON public.platform_billing_destination USING btree (environment)"
          ]
        ],
        "acl": [
          "authenticated SELECT",
          "checksops INSERT",
          "checksops SELECT",
          "checksops UPDATE"
        ]
      }
    ],
    "added_columns": [
      {
        "table": "public.tenants",
        "column": "deposits_enabled",
        "type": "boolean",
        "notnull": true,
        "default": "true",
        "acl": []
      }
    ],
    "indexes": [
      {
        "table": "public.tenant_maintenance_payments",
        "name": "tenant_maintenance_payments_tenant_period_uidx",
        "def": "CREATE UNIQUE INDEX tenant_maintenance_payments_tenant_period_uidx ON public.tenant_maintenance_payments USING btree (tenant_id, billing_period) WHERE (billing_period IS NOT NULL)"
      }
    ],
    "unique_covers": [
      {
        "table": "public.check_billing_events",
        "name": "check_event",
        "contains": [
          "check_intake_item_id",
          "event_type"
        ],
        "within": [
          "check_intake_item_id",
          "event_type",
          "tenant_id"
        ],
        "duplicates_count": "check_billing_event_duplicates"
      }
    ],
    "added_indexes": [
      "public.check_billing_events_check_event_uidx"
    ],
    "triggers": [
      {
        "table": "public.check_intake_items",
        "name": "trg_record_check_billing_event",
        "def": "CREATE TRIGGER trg_record_check_billing_event AFTER UPDATE OF status ON public.check_intake_items FOR EACH ROW EXECUTE FUNCTION public.record_check_billing_event()"
      },
      {
        "table": "public.platform_billing_destination",
        "name": "aws_platform_billing_destination_audit",
        "def": "CREATE TRIGGER aws_platform_billing_destination_audit AFTER INSERT OR DELETE OR UPDATE ON public.platform_billing_destination FOR EACH ROW EXECUTE FUNCTION public.aws_platform_billing_destination_audit_row()"
      },
      {
        "table": "public.tenants",
        "name": "aws_tenant_deposits_enabled_audit",
        "def": "CREATE TRIGGER aws_tenant_deposits_enabled_audit AFTER UPDATE OF deposits_enabled ON public.tenants FOR EACH ROW EXECUTE FUNCTION public.aws_tenant_deposits_enabled_audit_row()"
      }
    ],
    "altered_relations": [
      "public.tenants",
      "public.check_intake_items",
      "public.check_billing_events",
      "public.tenant_maintenance_payments"
    ]
  },
  sql99: {
    "key": "sql99",
    "label": "SQL 99",
    "choice": "sql99-mortgage-desk-completion-messages",
    "production_pin_rel": "ops/deployment-guard/sql99-mortgage-desk-completion-messages-production-apply.json",
    "script": "sql99-mortgage-desk-completion-messages-production-apply",
    "prerequisites": [
      "public.aws_is_tenant_member(uuid)",
      "auth.uid()",
      "public.check_messages",
      "public.mortgage_handling_requests",
      "column public.check_messages.check_id",
      "column public.check_messages.sender_id",
      "column public.check_messages.body",
      "column public.check_messages.is_deleted",
      "column public.check_messages.created_at",
      "column public.mortgage_handling_requests.id",
      "column public.mortgage_handling_requests.status",
      "column public.mortgage_handling_requests.check_intake_item_id",
      "column public.mortgage_handling_requests.assigned_employee_id",
      "column public.mortgage_handling_requests.mortgage_company",
      "column public.mortgage_handling_requests.mortgage_servicer",
      "column public.mortgage_handling_requests.work_notes"
    ],
    "predecessors": [
      "sql90"
    ],
    "functions": [
      {
        "identity": "public.aws_mortgage_desk_appended_note(text, text)",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_mortgage_desk_completion_messages()",
        "acl": [
          "owner EXECUTE"
        ]
      }
    ],
    "triggers": [
      {
        "table": "public.mortgage_handling_requests",
        "name": "tr_mortgage_desk_completion_messages",
        "def": "CREATE TRIGGER tr_mortgage_desk_completion_messages AFTER UPDATE ON public.mortgage_handling_requests FOR EACH ROW WHEN (((old.status IS DISTINCT FROM 'completed'::text) AND (new.status = 'completed'::text) AND (new.check_intake_item_id IS NOT NULL) AND (new.assigned_employee_id IS NOT NULL))) EXECUTE FUNCTION public.aws_mortgage_desk_completion_messages()"
      }
    ],
    "definer_writes": [
      "public.check_messages"
    ],
    "altered_relations": [
      "public.mortgage_handling_requests"
    ]
  },
  sql100: {
    "key": "sql100",
    "label": "SQL 100",
    "choice": "sql100-mortgage-desk-live-access",
    "production_pin_rel": "ops/deployment-guard/sql100-mortgage-desk-live-access-production-apply.json",
    "script": "sql100-mortgage-desk-live-access-production-apply",
    "production_noop": true,
    "render": {
      "grantors": true,
      "policy_comments": true
    },
    "prerequisites": [
      "public.mortgage_handling_requests",
      "type public.app_role",
      "public.has_role(uuid, public.app_role)",
      "public.aws_is_authenticated()",
      "public.aws_is_cross_tenant_reader()",
      "public.aws_can_access_tenant(uuid)",
      "public.aws_can_write_tenant(uuid)",
      "auth.uid()",
      "public.mortgage_agent_accounts",
      "column public.mortgage_agent_accounts.application_user_id",
      "column public.mortgage_agent_accounts.status",
      "column public.mortgage_handling_requests.tenant_id",
      "column public.mortgage_handling_requests.status",
      "column public.mortgage_handling_requests.assigned_employee_id",
      "column public.mortgage_handling_requests.accepted_at",
      "column public.mortgage_handling_requests.cancelled_at",
      "column public.mortgage_handling_requests.claim_number",
      "column public.mortgage_handling_requests.completed_at",
      "column public.mortgage_handling_requests.homeowner_email",
      "column public.mortgage_handling_requests.homeowner_name",
      "column public.mortgage_handling_requests.homeowner_phone",
      "column public.mortgage_handling_requests.insurance_company",
      "column public.mortgage_handling_requests.loan_number",
      "column public.mortgage_handling_requests.mortgage_company",
      "column public.mortgage_handling_requests.mortgage_servicer",
      "column public.mortgage_handling_requests.note",
      "column public.mortgage_handling_requests.property_address",
      "column public.mortgage_handling_requests.updated_at",
      "column public.mortgage_handling_requests.work_notes",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [
      "sql90"
    ],
    "functions": [
      {
        "identity": "public.aws_is_mortgage_ops_agent()",
        "acl": [
          "authenticated EXECUTE grantor=owner",
          "checksops EXECUTE grantor=owner",
          "owner EXECUTE grantor=owner"
        ],
        "revokes": [
          "PUBLIC EXECUTE grantor=owner",
          "authenticated EXECUTE grantor=owner",
          "checksops EXECUTE grantor=owner"
        ]
      },
      {
        "identity": "public.aws_mortgage_agent_queue_visible(text, uuid)",
        "acl": [
          "PUBLIC EXECUTE grantor=owner",
          "checksops EXECUTE grantor=owner",
          "owner EXECUTE grantor=owner"
        ],
        "revokes": [
          "PUBLIC EXECUTE grantor=owner",
          "authenticated EXECUTE grantor=owner",
          "checksops EXECUTE grantor=owner"
        ]
      },
      {
        "identity": "public.aws_is_active_mortgage_agent(uuid)",
        "acl": [
          "PUBLIC EXECUTE grantor=owner",
          "authenticated EXECUTE grantor=owner",
          "checksops EXECUTE grantor=owner",
          "owner EXECUTE grantor=owner"
        ],
        "revokes": [
          "PUBLIC EXECUTE grantor=owner",
          "authenticated EXECUTE grantor=owner",
          "checksops EXECUTE grantor=owner"
        ]
      }
    ],
    "policies": [
      {
        "table": "public.mortgage_handling_requests",
        "name": "aws_select_mortgage_handling_requests",
        "cmd": "SELECT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id) OR public.aws_mortgage_agent_queue_visible(status, assigned_employee_id))",
        "with_check": null
      },
      {
        "table": "public.mortgage_handling_requests",
        "name": "aws_select_mortgage_ops_agent_queue",
        "cmd": "SELECT",
        "roles": [
          "authenticated",
          "checksops"
        ],
        "permissive": true,
        "qual": "public.aws_is_mortgage_ops_agent()",
        "with_check": null
      },
      {
        "table": "public.mortgage_handling_requests",
        "name": "aws_update_mortgage_ops_accept_complete",
        "comment": "Mortgage agent Accept (requested+unassigned → self+in_progress+accepted_at) and Complete/Cancel only when assigned to the caller. Not a table-wide UPDATE grant.",
        "cmd": "UPDATE",
        "roles": [
          "authenticated",
          "checksops"
        ],
        "permissive": true,
        "qual": "(public.aws_is_mortgage_ops_agent() AND (((status = 'requested'::text) AND (assigned_employee_id IS NULL)) OR (assigned_employee_id = auth.uid())))",
        "with_check": "(public.aws_is_mortgage_ops_agent() AND (assigned_employee_id = auth.uid()) AND (status = ANY (ARRAY['in_progress'::text, 'completed'::text, 'cancelled'::text])) AND (((status = 'in_progress'::text) AND (accepted_at IS NOT NULL)) OR (status = ANY (ARRAY['completed'::text, 'cancelled'::text]))))"
      },
      {
        "table": "public.mortgage_handling_requests",
        "name": "aws_insert_mortgage_handling_requests",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": null,
        "with_check": "(public.aws_is_cross_tenant_reader() OR (public.aws_can_write_tenant(tenant_id) AND (status = 'requested'::text) AND (assigned_employee_id IS NULL)))"
      },
      {
        "table": "public.mortgage_handling_requests",
        "name": "aws_delete_mortgage_handling_requests",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_is_cross_tenant_reader() OR public.aws_can_write_tenant(tenant_id))",
        "with_check": null
      }
    ],
    "dropped_policies": [
      {
        "table": "public.mortgage_handling_requests",
        "name": "aws_write_mortgage_handling_requests"
      }
    ],
    "column_acl": [
      {
        "table": "public.mortgage_handling_requests",
        "column": "accepted_at",
        "acl": [
          "authenticated UPDATE grantor=owner",
          "checksops UPDATE grantor=owner"
        ]
      },
      {
        "table": "public.mortgage_handling_requests",
        "column": "assigned_employee_id",
        "acl": [
          "authenticated UPDATE grantor=owner",
          "checksops UPDATE grantor=owner"
        ]
      },
      {
        "table": "public.mortgage_handling_requests",
        "column": "cancelled_at",
        "acl": [
          "checksops UPDATE grantor=owner"
        ],
        "revokes": [
          "authenticated UPDATE grantor=owner"
        ]
      },
      {
        "table": "public.mortgage_handling_requests",
        "column": "claim_number",
        "acl": [
          "checksops UPDATE grantor=owner"
        ],
        "revokes": [
          "authenticated UPDATE grantor=owner"
        ]
      },
      {
        "table": "public.mortgage_handling_requests",
        "column": "completed_at",
        "acl": [
          "authenticated UPDATE grantor=owner",
          "checksops UPDATE grantor=owner"
        ]
      },
      {
        "table": "public.mortgage_handling_requests",
        "column": "homeowner_email",
        "acl": [
          "checksops UPDATE grantor=owner"
        ],
        "revokes": [
          "authenticated UPDATE grantor=owner"
        ]
      },
      {
        "table": "public.mortgage_handling_requests",
        "column": "homeowner_name",
        "acl": [
          "checksops UPDATE grantor=owner"
        ],
        "revokes": [
          "authenticated UPDATE grantor=owner"
        ]
      },
      {
        "table": "public.mortgage_handling_requests",
        "column": "homeowner_phone",
        "acl": [
          "checksops UPDATE grantor=owner"
        ],
        "revokes": [
          "authenticated UPDATE grantor=owner"
        ]
      },
      {
        "table": "public.mortgage_handling_requests",
        "column": "insurance_company",
        "acl": [
          "checksops UPDATE grantor=owner"
        ],
        "revokes": [
          "authenticated UPDATE grantor=owner"
        ]
      },
      {
        "table": "public.mortgage_handling_requests",
        "column": "loan_number",
        "acl": [
          "checksops UPDATE grantor=owner"
        ],
        "revokes": [
          "authenticated UPDATE grantor=owner"
        ]
      },
      {
        "table": "public.mortgage_handling_requests",
        "column": "mortgage_company",
        "acl": [
          "checksops UPDATE grantor=owner"
        ],
        "revokes": [
          "authenticated UPDATE grantor=owner"
        ]
      },
      {
        "table": "public.mortgage_handling_requests",
        "column": "mortgage_servicer",
        "acl": [
          "checksops UPDATE grantor=owner"
        ],
        "revokes": [
          "authenticated UPDATE grantor=owner"
        ]
      },
      {
        "table": "public.mortgage_handling_requests",
        "column": "note",
        "acl": [
          "checksops UPDATE grantor=owner"
        ],
        "revokes": [
          "authenticated UPDATE grantor=owner"
        ]
      },
      {
        "table": "public.mortgage_handling_requests",
        "column": "property_address",
        "acl": [
          "checksops UPDATE grantor=owner"
        ],
        "revokes": [
          "authenticated UPDATE grantor=owner"
        ]
      },
      {
        "table": "public.mortgage_handling_requests",
        "column": "status",
        "acl": [
          "checksops UPDATE grantor=owner"
        ],
        "revokes": [
          "authenticated UPDATE grantor=owner"
        ]
      },
      {
        "table": "public.mortgage_handling_requests",
        "column": "updated_at",
        "acl": [
          "checksops UPDATE grantor=owner"
        ],
        "revokes": [
          "authenticated UPDATE grantor=owner"
        ]
      },
      {
        "table": "public.mortgage_handling_requests",
        "column": "work_notes",
        "acl": [
          "checksops UPDATE grantor=owner"
        ],
        "revokes": [
          "authenticated UPDATE grantor=owner"
        ]
      }
    ],
    "table_privileges": [
      {
        "table": "public.mortgage_handling_requests",
        "grantees": [
          "authenticated",
          "checksops"
        ],
        "privileges": [
          "SELECT",
          "INSERT",
          "UPDATE",
          "DELETE",
          "TRUNCATE",
          "REFERENCES",
          "TRIGGER"
        ],
        "intended": [
          "checksops DELETE grantor=owner",
          "checksops INSERT grantor=owner",
          "checksops SELECT grantor=owner"
        ]
      }
    ],
    "altered_relations": [
      "public.mortgage_handling_requests"
    ],
    "whole_tables": [
      {
        "table": "public.mortgage_handling_requests",
        "rls": true,
        "forced": false
      }
    ]
  },
  sql101: {
    "key": "sql101",
    "label": "SQL 101",
    "choice": "sql101-invite-identity-insert-order",
    "production_pin_rel": "ops/deployment-guard/sql101-invite-identity-insert-order-production-apply.json",
    "script": "sql101-invite-identity-insert-order-production-apply",
    "prerequisites": [
      "public.aws_invite_create_user_identity(uuid, text, text, text)",
      "public.aws_is_tenant_member(uuid)",
      "public.aws_first_invite_allowed(uuid)",
      "public.aws_is_platform_owner_user(uuid)",
      "auth.uid()",
      "public.identity_accounts",
      "public.profiles",
      "role checksops",
      "role authenticated",
      "column public.identity_accounts.application_user_id",
      "column public.identity_accounts.cognito_sub",
      "column public.identity_accounts.email",
      "column public.identity_accounts.status",
      "column public.identity_accounts.linked_at",
      "column public.identity_accounts.created_at",
      "column public.profiles.id",
      "column public.profiles.email",
      "column public.profiles.full_name"
    ],
    "predecessors": [
      "sql90"
    ],
    "supersedes": [
      "sql90"
    ],
    "functions": [
      {
        "identity": "public.aws_invite_create_user_identity(uuid, text, text, text)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ]
  },
  sql102: {
    "key": "sql102",
    "label": "SQL 102",
    "choice": "sql102-platform-owner-tenant-profile",
    "production_pin_rel": "ops/deployment-guard/sql102-platform-owner-tenant-profile-production-apply.json",
    "script": "sql102-platform-owner-tenant-profile-production-apply",
    "prerequisites": [
      "public.aws_platform_owner_set_tenant_deposits_enabled(uuid, boolean)",
      "public.aws_tenant_pricing_columns()",
      "public.aws_tenants_member_column_guard()",
      "public.is_platform_owner()",
      "public.aws_is_authenticated()",
      "public.aws_is_tenant_member(uuid)",
      "auth.uid()",
      "public.tenants",
      "public.tenant_users",
      "public.tenant_pricing_audit",
      "role checksops",
      "role authenticated",
      "column public.tenants.id",
      "column public.tenant_users.tenant_id",
      "column public.tenant_users.user_id"
    ],
    "predecessors": [
      "sql98"
    ],
    "supersedes": [
      "sql98"
    ],
    "functions": [
      {
        "identity": "public.aws_tenant_profile_columns()",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_platform_owner_set_tenant_profile(uuid, jsonb)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_platform_owner_remove_tenant_member(uuid, uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_tenant_profile_audit_row()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_tenant_has_moov_account(uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_tenants_member_column_guard()",
        "acl": [
          "PUBLIC EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": []
      }
    ],
    "triggers": [
      {
        "table": "public.tenants",
        "name": "aws_tenant_profile_audit",
        "def": "CREATE TRIGGER aws_tenant_profile_audit AFTER UPDATE ON public.tenants FOR EACH ROW EXECUTE FUNCTION public.aws_tenant_profile_audit_row()"
      }
    ],
    "definer_writes": [
      "public.tenants",
      "public.tenant_users",
      "public.tenant_pricing_audit"
    ],
    "altered_relations": [
      "public.tenants"
    ]
  },
  // SQL 103: only the EXECUTE ACL of SQL 29's trigger function (owner only), so SQL 29's guard
  // (function_acl_replaceable) passes in production. No predecessor: it runs before SQL 29 in
  // production (pin order_note, ops/production-sql-103-apply.md) and is a no-op after it.
  // render.grantors: only the owner's own entries are revocable by the owner.
  sql103: {
    "key": "sql103",
    "label": "SQL 103",
    "choice": "sql103-share-library-trigger-acl",
    "production_pin_rel": "ops/deployment-guard/sql103-share-library-trigger-acl-production-apply.json",
    "script": "sql103-share-library-trigger-acl-production-apply",
    "prerequisites": [
      "public.share_library_docs_to_mortgage_request()",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [],
    "functions": [],
    "acl_functions": [
      {
        "identity": "public.share_library_docs_to_mortgage_request()",
        "acl": [
          "owner EXECUTE grantor=owner"
        ],
        "revokes": [
          "PUBLIC EXECUTE grantor=owner",
          "authenticated EXECUTE grantor=owner",
          "checksops EXECUTE grantor=owner"
        ]
      }
    ],
    "render": {
      "grantors": true
    },
    "runs_before": [
      "sql29"
    ]
  },
  // SQL 104: the table grant SQL 91 omitted (#1062). Its fingerprint is the SELECT / INSERT /
  // UPDATE lines of checksops and authenticated only; every other grant on the table must stay
  // as it was (other_table_privileges_unchanged). GRANT of a held privilege is a no-op, so a
  // table that already holds them (staging, granted by hand) reads as already applied.
  sql104: {
    "key": "sql104",
    "label": "SQL 104",
    "choice": "sql104-payment-idempotency-keys-grant",
    "production_pin_rel": "ops/deployment-guard/sql104-payment-idempotency-keys-grant-production-apply.json",
    "script": "sql104-payment-idempotency-keys-grant-production-apply",
    "prerequisites": [
      "public.payment_idempotency_keys",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [
      "sql91"
    ],
    "functions": [],
    "table_privileges": [
      {
        "table": "public.payment_idempotency_keys",
        "grantees": [
          "authenticated",
          "checksops"
        ],
        "privileges": [
          "SELECT",
          "INSERT",
          "UPDATE"
        ],
        "intended": [
          "authenticated INSERT",
          "authenticated SELECT",
          "authenticated UPDATE",
          "checksops INSERT",
          "checksops SELECT",
          "checksops UPDATE"
        ]
      }
    ],
    "altered_relations": [
      "public.payment_idempotency_keys"
    ]
  },
  // SQL 105: the table grants SQL 91 omitted on the four onboarding payment tables its policies
  // cover (staging 2026-10-20 12:18:20Z: moov-onboarding-save, "permission denied for table
  // payment_provider_accounts"; SQL 104 fixed the same gap for payment_idempotency_keys). Its
  // fingerprint is the pinned lines of checksops and authenticated on each table only (SELECT /
  // INSERT / UPDATE, and SELECT / INSERT on payment_event_log); every other grant on each table
  // must stay as it was (other_table_privileges_unchanged). GRANT of a held privilege is a no-op,
  // so a table that already holds some of them passes the pre-conditions.
  sql105: {
    "key": "sql105",
    "label": "SQL 105",
    "choice": "sql105-onboarding-payment-table-grants",
    "production_pin_rel": "ops/deployment-guard/sql105-onboarding-payment-table-grants-production-apply.json",
    "script": "sql105-onboarding-payment-table-grants-production-apply",
    "prerequisites": [
      "public.payment_provider_accounts",
      "public.payment_provider_methods",
      "public.payment_method_verifications",
      "public.payment_event_log",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [
      "sql91"
    ],
    "functions": [],
    "table_privileges": [
      {
        "table": "public.payment_provider_accounts",
        "grantees": [
          "authenticated",
          "checksops"
        ],
        "privileges": [
          "SELECT",
          "INSERT",
          "UPDATE"
        ],
        "intended": [
          "authenticated INSERT",
          "authenticated SELECT",
          "authenticated UPDATE",
          "checksops INSERT",
          "checksops SELECT",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.payment_provider_methods",
        "grantees": [
          "authenticated",
          "checksops"
        ],
        "privileges": [
          "SELECT",
          "INSERT",
          "UPDATE"
        ],
        "intended": [
          "authenticated INSERT",
          "authenticated SELECT",
          "authenticated UPDATE",
          "checksops INSERT",
          "checksops SELECT",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.payment_method_verifications",
        "grantees": [
          "authenticated",
          "checksops"
        ],
        "privileges": [
          "SELECT",
          "INSERT",
          "UPDATE"
        ],
        "intended": [
          "authenticated INSERT",
          "authenticated SELECT",
          "authenticated UPDATE",
          "checksops INSERT",
          "checksops SELECT",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.payment_event_log",
        "grantees": [
          "authenticated",
          "checksops"
        ],
        "privileges": [
          "SELECT",
          "INSERT"
        ],
        "intended": [
          "authenticated INSERT",
          "authenticated SELECT",
          "checksops INSERT",
          "checksops SELECT"
        ]
      }
    ],
    "altered_relations": [
      "public.payment_provider_accounts",
      "public.payment_provider_methods",
      "public.payment_method_verifications",
      "public.payment_event_log"
    ]
  },
  // SQL 106: financial_stepup_log append-only for every role but its owner (UPDATE, DELETE and
  // TRUNCATE revoked from PUBLIC, checksops, authenticated and anon). SQL 97's guard is BEFORE
  // INSERT only; the production inspect of SQL 97 (2026-10-21, SSM 16bcba87) reported
  // other_write_grants ["checksops DELETE", "checksops UPDATE"]. Its fingerprint is those roles'
  // UPDATE / DELETE / TRUNCATE lines on the table, which must be none; every other grant on the
  // table (SELECT, INSERT, service_role's, the owner's) must stay as it was
  // (other_table_privileges_unchanged). No predecessor: it runs before SQL 97 in production and
  // after it in staging (runs_before, informational; SQL 97's fingerprint covers only INSERT,
  // its function and its trigger, so SQL 106 leaves it unchanged either way).
  sql106: {
    "key": "sql106",
    "label": "SQL 106",
    "choice": "sql106-financial-stepup-log-append-only",
    "production_pin_rel": "ops/deployment-guard/sql106-financial-stepup-log-append-only-production-apply.json",
    "script": "sql106-financial-stepup-log-append-only-production-apply",
    "prerequisites": [
      "public.financial_stepup_log",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [],
    "functions": [],
    "table_privileges": [
      {
        "table": "public.financial_stepup_log",
        "grantees": [
          "PUBLIC",
          "anon",
          "authenticated",
          "checksops"
        ],
        "privileges": [
          "UPDATE",
          "DELETE",
          "TRUNCATE"
        ],
        "intended": []
      }
    ],
    "altered_relations": [
      "public.financial_stepup_log"
    ],
    "runs_before": [
      "sql97"
    ]
  },
  // SQL 108: check_intake_items_funds_type_check allows NULL or the nine funds_type values the
  // SPA offers (the Supabase five plus deductible, other_structures, personal_property and
  // additional_living_expenses). The file replaces the constraint only from the exact five-value
  // predecessor and refuses rows that would violate the new one. Its fingerprint is the
  // constraint's definition and validated flag; nothing else on the table changes. No predecessor.
  sql108: {
    "key": "sql108",
    "label": "SQL 108",
    "choice": "sql108-check-intake-items-funds-type-values",
    "production_pin_rel": "ops/deployment-guard/sql108-check-intake-items-funds-type-values-production-apply.json",
    "script": "sql108-check-intake-items-funds-type-values-production-apply",
    "prerequisites": [
      "public.check_intake_items"
    ],
    "predecessors": [],
    "functions": [],
    "constraints": [
      {
        "table": "public.check_intake_items",
        "name": "check_intake_items_funds_type_check",
        "def": "CHECK (((funds_type IS NULL) OR (funds_type = ANY (ARRAY['acv'::text, 'rcv'::text, 'recoverable_depreciation'::text, 'supplement'::text, 'overhead_and_profit'::text, 'deductible'::text, 'other_structures'::text, 'personal_property'::text, 'additional_living_expenses'::text]))))"
      }
    ],
    "altered_relations": [
      "public.check_intake_items"
    ]
  },
  // SQL 109: the Moov transfer webhook writer (status, ACH return, NOC of a funding or send leg),
  // one SECURITY DEFINER function gated on SQL 91's aws_moov_webhook_apply_active(). EXECUTE:
  // checksops and the owner only. It writes payment_transfers and payment_event_log under RLS
  // (definer_writes); no table, column, policy or grant changes.
  sql109: {
    "key": "sql109",
    "label": "SQL 109",
    "choice": "sql109-moov-transfer-webhook-status",
    "production_pin_rel": "ops/deployment-guard/sql109-moov-transfer-webhook-status-production-apply.json",
    "script": "sql109-moov-transfer-webhook-status-production-apply",
    "prerequisites": [
      "public.aws_moov_webhook_apply_active()",
      "public.payment_transfers",
      "public.payment_event_log",
      "role checksops",
      "column public.payment_transfers.id",
      "column public.payment_transfers.tenant_id",
      "column public.payment_transfers.provider",
      "column public.payment_transfers.environment",
      "column public.payment_transfers.provider_transfer_id",
      "column public.payment_transfers.provider_status",
      "column public.payment_transfers.status",
      "column public.payment_transfers.leg_role",
      "column public.payment_transfers.failure_reason",
      "column public.payment_transfers.provider_metadata",
      "column public.payment_transfers.completed_at",
      "column public.payment_transfers.updated_at",
      "column public.payment_event_log.provider",
      "column public.payment_event_log.environment",
      "column public.payment_event_log.tenant_id",
      "column public.payment_event_log.transfer_id",
      "column public.payment_event_log.provider_transfer_id",
      "column public.payment_event_log.event_type",
      "column public.payment_event_log.previous_status",
      "column public.payment_event_log.new_status",
      "column public.payment_event_log.provider_metadata"
    ],
    "predecessors": [
      "sql91"
    ],
    "functions": [
      {
        "identity": "public.aws_moov_webhook_apply_transfer_status(text, text, text, text, text, text, text, text, text, text, timestamp with time zone)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.payment_transfers",
      "public.payment_event_log"
    ]
  },
  // SQL 110: homeowner pre-claim links. DELETE on homeowner_ledger_tokens for checksops (the
  // fingerprint is that one grant line; every other grant on the table must stay as it was;
  // aws_write_homeowner_ledger_tokens stays the authorization boundary), and the SECURITY
  // DEFINER public homeowner upload writer (EXECUTE: checksops and the owner only), which locks
  // the token row and writes homeowner_ledger_check_uploads and homeowner_ledger_events under
  // RLS (definer_writes). No policy, table or column change.
  sql110: {
    "key": "sql110",
    "label": "SQL 110",
    "choice": "sql110-homeowner-preclaim-links",
    "production_pin_rel": "ops/deployment-guard/sql110-homeowner-preclaim-links-production-apply.json",
    "script": "sql110-homeowner-preclaim-links-production-apply",
    "prerequisites": [
      "public.homeowner_ledger_tokens",
      "public.homeowner_ledger_check_uploads",
      "public.homeowner_ledger_events",
      "role checksops",
      "column public.homeowner_ledger_tokens.id",
      "column public.homeowner_ledger_tokens.token",
      "column public.homeowner_ledger_tokens.tenant_id",
      "column public.homeowner_ledger_tokens.claim_id",
      "column public.homeowner_ledger_tokens.revoked_at",
      "column public.homeowner_ledger_tokens.expires_at",
      "column public.homeowner_ledger_tokens.partner_code",
      "column public.homeowner_ledger_tokens.sent_by_user_id",
      "column public.homeowner_ledger_tokens.created_by",
      "column public.homeowner_ledger_check_uploads.id",
      "column public.homeowner_ledger_check_uploads.tenant_id",
      "column public.homeowner_ledger_check_uploads.claim_id",
      "column public.homeowner_ledger_check_uploads.token_id",
      "column public.homeowner_ledger_check_uploads.front_path",
      "column public.homeowner_ledger_check_uploads.back_path",
      "column public.homeowner_ledger_check_uploads.amount_estimate",
      "column public.homeowner_ledger_check_uploads.homeowner_note",
      "column public.homeowner_ledger_check_uploads.partner_code",
      "column public.homeowner_ledger_check_uploads.assigned_to_user_id",
      "column public.homeowner_ledger_check_uploads.status",
      "column public.homeowner_ledger_check_uploads.created_at",
      "column public.homeowner_ledger_events.tenant_id",
      "column public.homeowner_ledger_events.claim_id",
      "column public.homeowner_ledger_events.event_type",
      "column public.homeowner_ledger_events.amount",
      "column public.homeowner_ledger_events.actor_label",
      "column public.homeowner_ledger_events.payload_json"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_public_homeowner_ledger_upload(text, text, text, text, numeric, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "table_privileges": [
      {
        "table": "public.homeowner_ledger_tokens",
        "grantees": [
          "checksops"
        ],
        "privileges": [
          "DELETE"
        ],
        "intended": [
          "checksops DELETE"
        ]
      }
    ],
    "altered_relations": [
      "public.homeowner_ledger_tokens"
    ],
    "definer_writes": [
      "public.homeowner_ledger_tokens",
      "public.homeowner_ledger_check_uploads",
      "public.homeowner_ledger_events"
    ]
  },
  // SQL 111: tenant referral codes. Five new SECURITY DEFINER functions (EXECUTE: checksops and
  // the owner; the active-count helper the owner only): redeem a code (one referral_events row
  // under a FOR UPDATE lock on the redeeming tenant, definer_writes), the $5.00-per-referral
  // credit capped at $25.00 a month, the tenant's summary and the platform owner's overview. No
  // table, column, policy or table grant change.
  sql111: {
    "key": "sql111",
    "label": "SQL 111",
    "choice": "sql111-tenant-referral-codes",
    "production_pin_rel": "ops/deployment-guard/sql111-tenant-referral-codes-production-apply.json",
    "script": "sql111-tenant-referral-codes-production-apply",
    "prerequisites": [
      "public.tenants",
      "public.referral_events",
      "public.tenant_users",
      "auth.uid()",
      "public.aws_is_authenticated()",
      "public.aws_can_access_tenant(uuid)",
      "public.is_platform_owner()",
      "role checksops",
      "column public.tenants.id",
      "column public.tenants.name",
      "column public.tenants.slug",
      "column public.tenants.created_at",
      "column public.tenants.referral_code",
      "column public.tenants.referred_by_tenant_id",
      "column public.tenants.referral_discount_cents",
      "column public.tenants.monthly_rate_cents",
      "column public.referral_events.id",
      "column public.referral_events.referrer_tenant_id",
      "column public.referral_events.referred_tenant_id",
      "column public.referral_events.referred_user_id",
      "column public.referral_events.referral_code_used",
      "column public.referral_events.discount_applied_cents",
      "column public.referral_events.status",
      "column public.referral_events.created_at",
      "column public.tenant_users.tenant_id",
      "column public.tenant_users.user_id",
      "column public.tenant_users.role"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_tenant_referral_active_count(uuid)",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_tenant_referral_credit_cents(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_apply_referral_code(uuid, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_tenant_referral_summary(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_platform_owner_referral_overview()",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.referral_events",
      "public.tenants"
    ]
  },
  // SQL 112: the table grants on the two Moov invoice tables the production invoice handler
  // (providers/production/moov-invoice.mjs, live 2026-10-23) reads and writes, which only the
  // supabase migration 20260819015105 granted (to authenticated and service_role; nothing to
  // checksops in this repository). Its fingerprint is the pinned lines of checksops and
  // authenticated on each table only (SELECT / INSERT / UPDATE / DELETE on moov_invoices, SELECT /
  // INSERT on moov_invoice_customers); every other grant on each table must stay as it was
  // (other_table_privileges_unchanged). GRANT of a held privilege is a no-op, so a table that
  // already holds some or all of them passes the pre-conditions; all held is already_applied.
  sql112: {
    "key": "sql112",
    "label": "SQL 112",
    "choice": "sql112-moov-invoice-table-grants",
    "production_pin_rel": "ops/deployment-guard/sql112-moov-invoice-table-grants-production-apply.json",
    "script": "sql112-moov-invoice-table-grants-production-apply",
    "prerequisites": [
      "public.moov_invoices",
      "public.moov_invoice_customers",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [],
    "functions": [],
    "table_privileges": [
      {
        "table": "public.moov_invoices",
        "grantees": [
          "authenticated",
          "checksops"
        ],
        "privileges": [
          "SELECT",
          "INSERT",
          "UPDATE",
          "DELETE"
        ],
        "intended": [
          "authenticated DELETE",
          "authenticated INSERT",
          "authenticated SELECT",
          "authenticated UPDATE",
          "checksops DELETE",
          "checksops INSERT",
          "checksops SELECT",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.moov_invoice_customers",
        "grantees": [
          "authenticated",
          "checksops"
        ],
        "privileges": [
          "SELECT",
          "INSERT"
        ],
        "intended": [
          "authenticated INSERT",
          "authenticated SELECT",
          "checksops INSERT",
          "checksops SELECT"
        ]
      }
    ],
    "altered_relations": [
      "public.moov_invoices",
      "public.moov_invoice_customers"
    ]
  },
  // SQL 113: production payee setup (a homeowner or Settings stakeholder set up as a Moov payee
  // through a secure link, payable only once Moov verifies it). Adds the payee state columns to
  // external_payment_recipients (added_columns; no PII), allows origin provider_recipient in
  // stakeholder_accounts_origin_check (the file replaces it only from the exact four-value
  // definition of supabase 20260728110453 and refuses any other), grants SELECT on
  // external_payment_recipients to checksops and authenticated (table_privileges; every other
  // grant on the table must stay as it was), and creates six SECURITY DEFINER functions (EXECUTE:
  // checksops and the owner only) that write the three payee tables under RLS (definer_writes).
  // No policy, RLS flag or other table changes. No predecessor.
  sql113: {
    "key": "sql113",
    "label": "SQL 113",
    "choice": "sql113-payee-setup",
    "production_pin_rel": "ops/deployment-guard/sql113-payee-setup-production-apply.json",
    "script": "sql113-payee-setup-production-apply",
    "prerequisites": [
      "public.external_payment_recipients",
      "public.stakeholder_accounts",
      "public.payment_provider_methods",
      "public.tenants",
      "public.tenant_users",
      "public.aws_user_tenant_ids()",
      "auth.uid()",
      "role checksops",
      "role authenticated",
      "column public.external_payment_recipients.id",
      "column public.external_payment_recipients.tenant_id",
      "column public.external_payment_recipients.provider",
      "column public.external_payment_recipients.environment",
      "column public.external_payment_recipients.display_name",
      "column public.external_payment_recipients.email",
      "column public.external_payment_recipients.recipient_type",
      "column public.external_payment_recipients.relationship",
      "column public.external_payment_recipients.provider_account_id",
      "column public.external_payment_recipients.onboarding_status",
      "column public.external_payment_recipients.secure_token",
      "column public.external_payment_recipients.token_expires_at",
      "column public.external_payment_recipients.token_used_at",
      "column public.external_payment_recipients.claim_id",
      "column public.external_payment_recipients.check_id",
      "column public.external_payment_recipients.created_by",
      "column public.external_payment_recipients.updated_at",
      "column public.stakeholder_accounts.id",
      "column public.stakeholder_accounts.tenant_id",
      "column public.stakeholder_accounts.created_by",
      "column public.stakeholder_accounts.nickname",
      "column public.stakeholder_accounts.custname",
      "column public.stakeholder_accounts.account_type",
      "column public.stakeholder_accounts.origin",
      "column public.stakeholder_accounts.is_active",
      "column public.stakeholder_accounts.is_primary",
      "column public.stakeholder_accounts.is_partner_payout",
      "column public.stakeholder_accounts.verification_status",
      "column public.stakeholder_accounts.verification_source",
      "column public.stakeholder_accounts.verification_recipient_email",
      "column public.stakeholder_accounts.verified_at",
      "column public.stakeholder_accounts.verification_completed_at",
      "column public.stakeholder_accounts.homeowner_email",
      "column public.stakeholder_accounts.homeowner_name",
      "column public.stakeholder_accounts.provider",
      "column public.stakeholder_accounts.provider_environment",
      "column public.stakeholder_accounts.provider_account_id",
      "column public.stakeholder_accounts.provider_bank_account_id",
      "column public.stakeholder_accounts.provider_bank_name",
      "column public.stakeholder_accounts.provider_last_four",
      "column public.stakeholder_accounts.updated_at",
      "column public.payment_provider_methods.id",
      "column public.payment_provider_methods.tenant_id",
      "column public.payment_provider_methods.external_recipient_id",
      "column public.payment_provider_methods.provider",
      "column public.payment_provider_methods.environment",
      "column public.payment_provider_methods.provider_account_id",
      "column public.payment_provider_methods.provider_bank_account_id",
      "column public.payment_provider_methods.bank_name",
      "column public.payment_provider_methods.account_type",
      "column public.payment_provider_methods.last_four",
      "column public.payment_provider_methods.holder_name",
      "column public.payment_provider_methods.verification_status",
      "column public.payment_provider_methods.connection_status",
      "column public.payment_provider_methods.can_receive",
      "column public.payment_provider_methods.can_send",
      "column public.payment_provider_methods.connected_at",
      "column public.payment_provider_methods.disconnected_at",
      "column public.payment_provider_methods.updated_at",
      "column public.tenants.id",
      "column public.tenants.name",
      "column public.tenant_users.tenant_id",
      "column public.tenant_users.user_id"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_payee_create(uuid, uuid, text, text, text, text, text, text, text, timestamp with time zone, uuid, uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_payee_reissue_link(uuid, text, timestamp with time zone)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_payee_disconnect(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_public_payee_by_token(text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_public_payee_record(text, text, jsonb)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_payee_apply_status(text, text, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "added_columns": [
      {
        "table": "public.external_payment_recipients",
        "column": "stakeholder_account_id",
        "type": "uuid",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.external_payment_recipients",
        "column": "provider_bank_name",
        "type": "text",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.external_payment_recipients",
        "column": "provider_last_four",
        "type": "text",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.external_payment_recipients",
        "column": "bank_linked_at",
        "type": "timestamp with time zone",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.external_payment_recipients",
        "column": "provider_bank_account_id",
        "type": "text",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.external_payment_recipients",
        "column": "tos_accepted_at",
        "type": "timestamp with time zone",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.external_payment_recipients",
        "column": "identity_submitted_at",
        "type": "timestamp with time zone",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.external_payment_recipients",
        "column": "bank_verified_at",
        "type": "timestamp with time zone",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.external_payment_recipients",
        "column": "verified_at",
        "type": "timestamp with time zone",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.external_payment_recipients",
        "column": "disconnected_at",
        "type": "timestamp with time zone",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.external_payment_recipients",
        "column": "setup_attempts",
        "type": "integer",
        "notnull": true,
        "default": "0",
        "acl": []
      }
    ],
    "constraints": [
      {
        "table": "public.stakeholder_accounts",
        "name": "stakeholder_accounts_origin_check",
        "def": "CHECK ((origin = ANY (ARRAY['tenant_owned'::text, 'partner_shared'::text, 'homeowner_link'::text, 'provider_connected'::text, 'provider_recipient'::text])))"
      }
    ],
    "table_privileges": [
      {
        "table": "public.external_payment_recipients",
        "grantees": [
          "authenticated",
          "checksops"
        ],
        "privileges": [
          "SELECT"
        ],
        "intended": [
          "authenticated SELECT",
          "checksops SELECT"
        ]
      }
    ],
    "altered_relations": [
      "public.external_payment_recipients",
      "public.stakeholder_accounts"
    ],
    "definer_writes": [
      "public.external_payment_recipients",
      "public.stakeholder_accounts",
      "public.payment_provider_methods"
    ]
  },
  // SQL 114: the column-scoped UPDATE grant on public.stakeholder_accounts (is_active,
  // is_primary, account_type, homeowner_name, homeowner_email, updated_at) for checksops and
  // authenticated, so Settings > Stakeholder Accounts can remove a non-payee stakeholder
  // (is_active = false, is_primary = false) and change a stakeholder's type (account_type,
  // clearing homeowner_name / homeowner_email) through a later /data/write route; the restored
  // database gave checksops SELECT only. Like SQL 92 its fingerprint is each named column's ACL
  // (column_acl: pg_attribute.attacl, every grantee); any other live grant on those columns
  // refuses the pre-conditions (column_acl_replaceable), and the table ACL, every other column
  // and the policies are in the unrelated snapshot. GRANT of a held privilege is a no-op, so a
  // column that already holds one or both lines passes; all held is already_applied.
  sql114: {
    "key": "sql114",
    "label": "SQL 114",
    "choice": "sql114-stakeholder-settings-update-grant",
    "production_pin_rel": "ops/deployment-guard/sql114-stakeholder-settings-update-grant-production-apply.json",
    "script": "sql114-stakeholder-settings-update-grant-production-apply",
    "prerequisites": [
      "public.stakeholder_accounts",
      "column public.stakeholder_accounts.is_active",
      "column public.stakeholder_accounts.is_primary",
      "column public.stakeholder_accounts.account_type",
      "column public.stakeholder_accounts.homeowner_name",
      "column public.stakeholder_accounts.homeowner_email",
      "column public.stakeholder_accounts.updated_at",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [],
    "functions": [],
    "column_acl": [
      {
        "table": "public.stakeholder_accounts",
        "column": "is_active",
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.stakeholder_accounts",
        "column": "is_primary",
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.stakeholder_accounts",
        "column": "account_type",
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.stakeholder_accounts",
        "column": "homeowner_name",
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.stakeholder_accounts",
        "column": "homeowner_email",
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.stakeholder_accounts",
        "column": "updated_at",
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      }
    ],
    "altered_relations": [
      "public.stakeholder_accounts"
    ]
  },
  // SQL 115: public.sync_provider_stakeholder_account(uuid), restored from supabase migration
  // 20260728110453 and fired by trg_sync_provider_stakeholder_acct / _bank after every payment
  // account or method change, replaced so a tenant with a Moov account in two environments never
  // gets a second active partner payout (stakeholder_accounts_one_partner_payout refused it and
  // the trigger rolled back moov-sync on staging, 2026-10-25). Same signature and attributes;
  // EXECUTE revoked from PUBLIC, anon, authenticated and service_role (its callers are SECURITY
  // DEFINER), so the final ACL is the owner's only. A live grant outside those lines refuses the
  // pre-conditions (function_acl_replaceable). It writes stakeholder_accounts as a definer.
  sql115: {
    "key": "sql115",
    "label": "SQL 115",
    "choice": "sql115-provider-stakeholder-one-partner-payout",
    "production_pin_rel": "ops/deployment-guard/sql115-provider-stakeholder-one-partner-payout-production-apply.json",
    "script": "sql115-provider-stakeholder-one-partner-payout-production-apply",
    "prerequisites": [
      "public.sync_provider_stakeholder_account(uuid)",
      "public.payment_provider_accounts",
      "public.payment_provider_methods",
      "public.stakeholder_accounts",
      "public.tenants",
      "public.tenant_users",
      "column public.payment_provider_accounts.tenant_id",
      "column public.payment_provider_accounts.provider",
      "column public.payment_provider_accounts.environment",
      "column public.payment_provider_accounts.provider_account_id",
      "column public.payment_provider_accounts.display_name",
      "column public.payment_provider_accounts.can_receive_payments",
      "column public.payment_provider_accounts.disabled",
      "column public.payment_provider_accounts.updated_at",
      "column public.payment_provider_methods.tenant_id",
      "column public.payment_provider_methods.provider",
      "column public.payment_provider_methods.environment",
      "column public.payment_provider_methods.external_recipient_id",
      "column public.payment_provider_methods.can_receive",
      "column public.payment_provider_methods.is_default",
      "column public.payment_provider_methods.connected_at",
      "column public.payment_provider_methods.provider_bank_account_id",
      "column public.payment_provider_methods.bank_name",
      "column public.payment_provider_methods.last_four",
      "column public.stakeholder_accounts.id",
      "column public.stakeholder_accounts.tenant_id",
      "column public.stakeholder_accounts.created_by",
      "column public.stakeholder_accounts.nickname",
      "column public.stakeholder_accounts.account_type",
      "column public.stakeholder_accounts.custname",
      "column public.stakeholder_accounts.origin",
      "column public.stakeholder_accounts.is_partner_payout",
      "column public.stakeholder_accounts.is_active",
      "column public.stakeholder_accounts.verification_status",
      "column public.stakeholder_accounts.verification_source",
      "column public.stakeholder_accounts.verified_at",
      "column public.stakeholder_accounts.provider",
      "column public.stakeholder_accounts.provider_environment",
      "column public.stakeholder_accounts.provider_account_id",
      "column public.stakeholder_accounts.provider_bank_account_id",
      "column public.stakeholder_accounts.provider_bank_name",
      "column public.stakeholder_accounts.provider_last_four",
      "column public.stakeholder_accounts.updated_at",
      "column public.tenants.id",
      "column public.tenants.name",
      "column public.tenant_users.tenant_id",
      "column public.tenant_users.user_id",
      "column public.tenant_users.created_at"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.sync_provider_stakeholder_account(uuid)",
        "acl": [
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.stakeholder_accounts"
    ]
  },
  // SQL 116: public.moov_onboarding_profiles.industry text (nullable, no default, no column grant),
  // the Moov industry of the business profile (staging 2026-10-26: Moov's form for Freedom
  // Adjustment's new sandbox account listed Industry as required). SQL 91 creates the table and
  // fingerprints its full column list, so SQL 116 supersedes SQL 91: once SQL 116 is in place
  // SQL 91 counts as applied by SQL 116's fingerprint (as SQL 93 by SQL 96's), and SQL 104, 105
  // and 109 keep their SQL 91 predecessor.
  sql116: {
    "key": "sql116",
    "label": "SQL 116",
    "choice": "sql116-moov-onboarding-profile-industry",
    "production_pin_rel": "ops/deployment-guard/sql116-moov-onboarding-profile-industry-production-apply.json",
    "script": "sql116-moov-onboarding-profile-industry-production-apply",
    "prerequisites": [
      "public.moov_onboarding_profiles"
    ],
    "predecessors": [
      "sql91"
    ],
    "supersedes": [
      "sql91"
    ],
    "functions": [],
    "added_columns": [
      {
        "table": "public.moov_onboarding_profiles",
        "column": "industry",
        "type": "text",
        "notnull": false,
        "default": null,
        "acl": []
      }
    ],
    "altered_relations": [
      "public.moov_onboarding_profiles"
    ]
  },
  // SQL 117: the platform owner deactivates (members suspended into tenant_deactivations,
  // reversible), reactivates or permanently deletes an empty tenant (owner item 8, 2026-10-26).
  // Creates public.tenant_deactivations (RLS on, no policy, no grant) and six functions (EXECUTE:
  // checksops, authenticated and the owner, as SQL 102): five SECURITY DEFINER platform-owner
  // functions and the IMMUTABLE list of activity tables. They write the table they create and the
  // existing tenant_users, tenants and tenant_pricing_audit (definer_writes). The deactivated list returns
  // TABLE (...), stated here as pg_get_function_result renders it. No existing object changes. No
  // predecessor: the file checks SQL 96's audit table and SQL 102's column guard itself
  // (prerequisites).
  sql117: {
    "key": "sql117",
    "label": "SQL 117",
    "choice": "sql117-platform-owner-tenant-lifecycle",
    "production_pin_rel": "ops/deployment-guard/sql117-platform-owner-tenant-lifecycle-production-apply.json",
    "script": "sql117-platform-owner-tenant-lifecycle-production-apply",
    "prerequisites": [
      "public.tenants",
      "public.tenant_users",
      "public.tenant_pricing_audit",
      "public.is_platform_owner()",
      "public.aws_tenants_member_column_guard()",
      "auth.uid()",
      "role checksops",
      "role authenticated",
      "column public.tenants.id",
      "column public.tenants.name",
      "column public.tenants.slug",
      "column public.tenants.subscription_status",
      "column public.tenants.is_system_tenant",
      "column public.tenants.created_at",
      "column public.tenant_users.tenant_id",
      "column public.tenant_users.created_at",
      "column public.tenant_pricing_audit.tenant_id",
      "column public.tenant_pricing_audit.actor_id",
      "column public.tenant_pricing_audit.field",
      "column public.tenant_pricing_audit.old_value",
      "column public.tenant_pricing_audit.new_value"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_tenant_activity_tables()",
        "acl": ["authenticated EXECUTE", "checksops EXECUTE", "owner EXECUTE"]
      },
      {
        "identity": "public.aws_platform_owner_tenant_activity(uuid)",
        "acl": ["authenticated EXECUTE", "checksops EXECUTE", "owner EXECUTE"]
      },
      {
        "identity": "public.aws_platform_owner_deactivate_tenant(uuid, text)",
        "acl": ["authenticated EXECUTE", "checksops EXECUTE", "owner EXECUTE"]
      },
      {
        "identity": "public.aws_platform_owner_reactivate_tenant(uuid)",
        "acl": ["authenticated EXECUTE", "checksops EXECUTE", "owner EXECUTE"]
      },
      {
        "identity": "public.aws_platform_owner_delete_empty_tenant(uuid, text)",
        "acl": ["authenticated EXECUTE", "checksops EXECUTE", "owner EXECUTE"]
      },
      {
        "identity": "public.aws_platform_owner_deactivated_tenants()",
        "acl": ["authenticated EXECUTE", "checksops EXECUTE", "owner EXECUTE"],
        "result": "TABLE(tenant_id uuid, deactivated_at timestamp with time zone, deactivated_by uuid, reason text, previous_subscription_status text, suspended_memberships integer)"
      }
    ],
    "tables": [
      {
        "name": "public.tenant_deactivations",
        "rls": true,
        "forced": false,
        "columns": [
          ["tenant_id", "uuid", true, null],
          ["deactivated_at", "timestamp with time zone", true, "now()"],
          ["deactivated_by", "uuid", false, null],
          ["reason", "text", false, null],
          ["previous_subscription_status", "text", false, null],
          ["memberships", "jsonb", true, "'[]'::jsonb"]
        ],
        "constraints": [
          ["tenant_deactivations_pkey", "PRIMARY KEY (tenant_id)"],
          ["tenant_deactivations_tenant_id_fkey", "FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE"]
        ],
        "indexes": [
          ["tenant_deactivations_pkey", "CREATE UNIQUE INDEX tenant_deactivations_pkey ON public.tenant_deactivations USING btree (tenant_id)"]
        ],
        "acl": []
      }
    ],
    "definer_writes": [
      "public.tenant_users",
      "public.tenants",
      "public.tenant_pricing_audit"
    ]
  },
  // SQL 118: SQL 117 (never applied: its staging apply, run 40434533070, rolled back because the
  // new table kept the grants the database's default privileges give a new table) plus the revoke
  // of every non-owner grant on public.tenant_deactivations. The same table, functions, grants and
  // definer writes as SQL 117, so the spec is SQL 117's; it supersedes SQL 117, whose pins are
  // retired.
  sql118: {
    "key": "sql118",
    "label": "SQL 118",
    "choice": "sql118-platform-owner-tenant-lifecycle",
    "production_pin_rel": "ops/deployment-guard/sql118-platform-owner-tenant-lifecycle-production-apply.json",
    "script": "sql118-platform-owner-tenant-lifecycle-production-apply",
    "prerequisites": [
      "public.tenants",
      "public.tenant_users",
      "public.tenant_pricing_audit",
      "public.is_platform_owner()",
      "public.aws_tenants_member_column_guard()",
      "auth.uid()",
      "role checksops",
      "role authenticated",
      "column public.tenants.id",
      "column public.tenants.name",
      "column public.tenants.slug",
      "column public.tenants.subscription_status",
      "column public.tenants.is_system_tenant",
      "column public.tenants.created_at",
      "column public.tenant_users.tenant_id",
      "column public.tenant_users.created_at",
      "column public.tenant_pricing_audit.tenant_id",
      "column public.tenant_pricing_audit.actor_id",
      "column public.tenant_pricing_audit.field",
      "column public.tenant_pricing_audit.old_value",
      "column public.tenant_pricing_audit.new_value"
    ],
    "predecessors": [],
    "supersedes": [
      "sql117"
    ],
    "functions": [
      {
        "identity": "public.aws_tenant_activity_tables()",
        "acl": ["authenticated EXECUTE", "checksops EXECUTE", "owner EXECUTE"]
      },
      {
        "identity": "public.aws_platform_owner_tenant_activity(uuid)",
        "acl": ["authenticated EXECUTE", "checksops EXECUTE", "owner EXECUTE"]
      },
      {
        "identity": "public.aws_platform_owner_deactivate_tenant(uuid, text)",
        "acl": ["authenticated EXECUTE", "checksops EXECUTE", "owner EXECUTE"]
      },
      {
        "identity": "public.aws_platform_owner_reactivate_tenant(uuid)",
        "acl": ["authenticated EXECUTE", "checksops EXECUTE", "owner EXECUTE"]
      },
      {
        "identity": "public.aws_platform_owner_delete_empty_tenant(uuid, text)",
        "acl": ["authenticated EXECUTE", "checksops EXECUTE", "owner EXECUTE"]
      },
      {
        "identity": "public.aws_platform_owner_deactivated_tenants()",
        "acl": ["authenticated EXECUTE", "checksops EXECUTE", "owner EXECUTE"],
        "result": "TABLE(tenant_id uuid, deactivated_at timestamp with time zone, deactivated_by uuid, reason text, previous_subscription_status text, suspended_memberships integer)"
      }
    ],
    "tables": [
      {
        "name": "public.tenant_deactivations",
        "rls": true,
        "forced": false,
        "columns": [
          ["tenant_id", "uuid", true, null],
          ["deactivated_at", "timestamp with time zone", true, "now()"],
          ["deactivated_by", "uuid", false, null],
          ["reason", "text", false, null],
          ["previous_subscription_status", "text", false, null],
          ["memberships", "jsonb", true, "'[]'::jsonb"]
        ],
        "constraints": [
          ["tenant_deactivations_pkey", "PRIMARY KEY (tenant_id)"],
          ["tenant_deactivations_tenant_id_fkey", "FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE"]
        ],
        "indexes": [
          ["tenant_deactivations_pkey", "CREATE UNIQUE INDEX tenant_deactivations_pkey ON public.tenant_deactivations USING btree (tenant_id)"]
        ],
        "acl": []
      }
    ],
    "definer_writes": [
      "public.tenant_users",
      "public.tenants",
      "public.tenant_pricing_audit"
    ]
  },
  // SQL 119: only the EXECUTE ACL of SQL 115's function (owner only), so SQL 115's guard
  // (function_acl_replaceable) passes in production, as SQL 103 does for SQL 29. No predecessor:
  // it runs before SQL 115 in production (pin order_note, ops/production-sql-119-apply.md) and is
  // a no-op after it. render.grantors: only the owner's own entries are revocable by the owner.
  sql119: {
    "key": "sql119",
    "label": "SQL 119",
    "choice": "sql119-provider-stakeholder-sync-acl",
    "production_pin_rel": "ops/deployment-guard/sql119-provider-stakeholder-sync-acl-production-apply.json",
    "script": "sql119-provider-stakeholder-sync-acl-production-apply",
    "prerequisites": [
      "public.sync_provider_stakeholder_account(uuid)",
      "role checksops"
    ],
    "predecessors": [],
    "functions": [],
    "acl_functions": [
      {
        "identity": "public.sync_provider_stakeholder_account(uuid)",
        "acl": [
          "owner EXECUTE grantor=owner"
        ],
        "revokes": [
          "PUBLIC EXECUTE grantor=owner",
          "anon EXECUTE grantor=owner",
          "authenticated EXECUTE grantor=owner",
          "checksops EXECUTE grantor=owner",
          "service_role EXECUTE grantor=owner"
        ]
      }
    ],
    "render": {
      "grantors": true
    },
    "runs_before": [
      "sql115"
    ]
  },
  // SQL 120: usage events at Check Alt approval and at send time. Five new functions (EXECUTE for
  // the owner only), two triggers (checkalt_deposits, payment_transfers), the one-fee-per-leg unique
  // index on check_billing_events (added only when none covers it, as SQL 98's check index) and a
  // backfill from 2026-10-01 (rows only). No predecessor: it needs SQL 98's price functions and SQL
  // 96's tenant rate columns, which are prerequisites. definer_writes: the trigger functions write
  // check_billing_events under RLS.
  sql120: {
    "key": "sql120",
    "label": "SQL 120",
    "choice": "sql120-usage-events-at-approval-and-send",
    "production_pin_rel": "ops/deployment-guard/sql120-usage-events-at-approval-and-send-production-apply.json",
    "script": "sql120-usage-events-at-approval-and-send-production-apply",
    "prerequisites": [
      "public.tenants",
      "public.check_intake_items",
      "public.check_billing_events",
      "public.checkalt_deposits",
      "public.payment_transfers",
      "public.aws_check_billing_default_price_cents()",
      "public.aws_check_billing_charges_when_per_check_off()",
      "column public.tenants.per_check_billing_enabled",
      "column public.tenants.per_check_rate_cents",
      "column public.tenants.next_day_rate_cents",
      "column public.tenants.same_day_rate_cents",
      "column public.check_intake_items.tenant_id",
      "column public.check_intake_items.status",
      "column public.check_intake_items.claim_id",
      "column public.check_billing_events.tenant_id",
      "column public.check_billing_events.check_intake_item_id",
      "column public.check_billing_events.payment_transfer_id",
      "column public.check_billing_events.event_type",
      "column public.check_billing_events.unit_price_cents",
      "column public.check_billing_events.currency",
      "column public.check_billing_events.status",
      "column public.check_billing_events.billed_at",
      "column public.check_billing_events.invoice_id",
      "column public.check_billing_events.claim_id",
      "column public.check_billing_events.source_kind",
      "column public.check_billing_events.source_id",
      "column public.check_billing_events.created_at",
      "column public.check_billing_events.updated_at",
      "column public.checkalt_deposits.id",
      "column public.checkalt_deposits.check_intake_item_id",
      "column public.checkalt_deposits.tenant_id",
      "column public.checkalt_deposits.status",
      "column public.checkalt_deposits.submitted_at",
      "column public.checkalt_deposits.created_at",
      "column public.payment_transfers.id",
      "column public.payment_transfers.tenant_id",
      "column public.payment_transfers.status",
      "column public.payment_transfers.speed",
      "column public.payment_transfers.requested_speed",
      "column public.payment_transfers.leg_role",
      "column public.payment_transfers.check_id",
      "column public.payment_transfers.provider_metadata",
      "column public.payment_transfers.submitted_at",
      "column public.payment_transfers.created_at"
    ],
    "predecessors": [],
    "counts": {
      "check_billing_event_transfer_duplicates": {
        "requires": [
          "public.check_billing_events",
          "column public.check_billing_events.payment_transfer_id",
          "column public.check_billing_events.event_type"
        ],
        "sql": "SELECT count(*)::int AS n FROM (SELECT 1 FROM public.check_billing_events\nWHERE payment_transfer_id IS NOT NULL GROUP BY payment_transfer_id, event_type HAVING count(*) > 1) d"
      }
    },
    "functions": [
      {
        "identity": "public.aws_check_processing_price_cents(uuid)",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_record_checkalt_billing_event()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_send_speed_fee_type(text)",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_send_speed_fee_cents(uuid, text)",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_record_send_speed_fee()",
        "acl": [
          "owner EXECUTE"
        ]
      }
    ],
    "unique_covers": [
      {
        "table": "public.check_billing_events",
        "name": "transfer_event",
        "contains": [
          "payment_transfer_id",
          "event_type"
        ],
        "within": [
          "event_type",
          "payment_transfer_id",
          "tenant_id"
        ],
        "duplicates_count": "check_billing_event_transfer_duplicates"
      }
    ],
    "added_indexes": [
      "public.check_billing_events_transfer_event_uidx"
    ],
    "triggers": [
      {
        "table": "public.checkalt_deposits",
        "name": "aws_checkalt_deposit_billing_event",
        "def": "CREATE TRIGGER aws_checkalt_deposit_billing_event AFTER INSERT OR UPDATE OF status ON public.checkalt_deposits FOR EACH ROW EXECUTE FUNCTION public.aws_record_checkalt_billing_event()"
      },
      {
        "table": "public.payment_transfers",
        "name": "aws_payment_transfer_send_speed_fee",
        "def": "CREATE TRIGGER aws_payment_transfer_send_speed_fee AFTER INSERT OR UPDATE OF status ON public.payment_transfers FOR EACH ROW EXECUTE FUNCTION public.aws_record_send_speed_fee()"
      }
    ],
    "definer_writes": [
      "public.check_billing_events"
    ],
    "altered_relations": [
      "public.checkalt_deposits",
      "public.payment_transfers",
      "public.check_billing_events"
    ]
  },
  // SQL 121: Cash Jobs on AWS. SELECT / INSERT / UPDATE / DELETE on cash_jobs, cash_job_line_items
  // and cash_job_attachments for checksops and authenticated (table_privileges; every other grant on
  // each table must stay as it was), sync_cash_job_check_payment() made SECURITY DEFINER with
  // search_path public, pg_temp and EXECUTE for the owner only (acl_functions with attributes: its
  // body must be the reviewed one from supabase/migrations/20260522142101_*.sql and stays unchanged),
  // and the new aws_record_cash_job_checkalt_payment() (EXECUTE for the owner only) with its trigger
  // on checkalt_deposits. No predecessor. definer_writes: both definer functions write
  // cash_job_payments, whose trigger updates cash_jobs. render.grantors: only the owner's own
  // entries are revocable by the owner (as SQL 103 and SQL 119).
  sql121: {
    "key": "sql121",
    "label": "SQL 121",
    "choice": "sql121-cash-jobs-grants",
    "production_pin_rel": "ops/deployment-guard/sql121-cash-jobs-grants-production-apply.json",
    "script": "sql121-cash-jobs-grants-production-apply",
    "prerequisites": [
      "public.cash_jobs",
      "public.cash_job_line_items",
      "public.cash_job_attachments",
      "public.cash_job_payments",
      "public.check_intake_items",
      "public.checkalt_deposits",
      "public.sync_cash_job_check_payment()",
      "role checksops",
      "role authenticated",
      "column public.check_intake_items.id",
      "column public.check_intake_items.tenant_id",
      "column public.check_intake_items.cash_job_id",
      "column public.check_intake_items.check_source",
      "column public.check_intake_items.cash_job_payment_class",
      "column public.check_intake_items.amount",
      "column public.check_intake_items.uploaded_by",
      "column public.check_intake_items.status",
      "column public.checkalt_deposits.id",
      "column public.checkalt_deposits.check_intake_item_id",
      "column public.checkalt_deposits.status",
      "column public.cash_job_payments.tenant_id",
      "column public.cash_job_payments.cash_job_id",
      "column public.cash_job_payments.created_by",
      "column public.cash_job_payments.amount",
      "column public.cash_job_payments.payment_method",
      "column public.cash_job_payments.payment_date",
      "column public.cash_job_payments.reference_number",
      "column public.cash_job_payments.notes"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_record_cash_job_checkalt_payment()",
        "acl": [
          "owner EXECUTE grantor=owner"
        ],
        "revokes": [
          "PUBLIC EXECUTE grantor=owner",
          "authenticated EXECUTE grantor=owner",
          "checksops EXECUTE grantor=owner"
        ]
      }
    ],
    "acl_functions": [
      {
        "identity": "public.sync_cash_job_check_payment()",
        "acl": [
          "owner EXECUTE grantor=owner"
        ],
        "revokes": [
          "PUBLIC EXECUTE grantor=owner",
          "authenticated EXECUTE grantor=owner",
          "checksops EXECUTE grantor=owner"
        ],
        "attributes": {
          "security_definer": true,
          "config": [
            "search_path=public, pg_temp"
          ],
          "prosrc_sha256": "032154c6f7c53d0e2f1e293280ba6379003c4c21d96c029eee8028775aac66de"
        }
      }
    ],
    "table_privileges": [
      {
        "table": "public.cash_jobs",
        "grantees": [
          "authenticated",
          "checksops"
        ],
        "privileges": [
          "SELECT",
          "INSERT",
          "UPDATE",
          "DELETE"
        ],
        "intended": [
          "authenticated DELETE grantor=owner",
          "authenticated INSERT grantor=owner",
          "authenticated SELECT grantor=owner",
          "authenticated UPDATE grantor=owner",
          "checksops DELETE grantor=owner",
          "checksops INSERT grantor=owner",
          "checksops SELECT grantor=owner",
          "checksops UPDATE grantor=owner"
        ]
      },
      {
        "table": "public.cash_job_line_items",
        "grantees": [
          "authenticated",
          "checksops"
        ],
        "privileges": [
          "SELECT",
          "INSERT",
          "UPDATE",
          "DELETE"
        ],
        "intended": [
          "authenticated DELETE grantor=owner",
          "authenticated INSERT grantor=owner",
          "authenticated SELECT grantor=owner",
          "authenticated UPDATE grantor=owner",
          "checksops DELETE grantor=owner",
          "checksops INSERT grantor=owner",
          "checksops SELECT grantor=owner",
          "checksops UPDATE grantor=owner"
        ]
      },
      {
        "table": "public.cash_job_attachments",
        "grantees": [
          "authenticated",
          "checksops"
        ],
        "privileges": [
          "SELECT",
          "INSERT",
          "UPDATE",
          "DELETE"
        ],
        "intended": [
          "authenticated DELETE grantor=owner",
          "authenticated INSERT grantor=owner",
          "authenticated SELECT grantor=owner",
          "authenticated UPDATE grantor=owner",
          "checksops DELETE grantor=owner",
          "checksops INSERT grantor=owner",
          "checksops SELECT grantor=owner",
          "checksops UPDATE grantor=owner"
        ]
      }
    ],
    "triggers": [
      {
        "table": "public.checkalt_deposits",
        "name": "aws_checkalt_deposit_cash_job_payment",
        "def": "CREATE TRIGGER aws_checkalt_deposit_cash_job_payment AFTER INSERT OR UPDATE OF status ON public.checkalt_deposits FOR EACH ROW EXECUTE FUNCTION public.aws_record_cash_job_checkalt_payment()"
      }
    ],
    "definer_writes": [
      "public.cash_job_payments",
      "public.cash_jobs"
    ],
    "altered_relations": [
      "public.cash_jobs",
      "public.cash_job_line_items",
      "public.cash_job_attachments",
      "public.checkalt_deposits"
    ],
    "render": {
      "grantors": true
    }
  },
  // SQL 122: the Mortgage Desk returns its work to the tenant (owner, 2026-10-27). The column
  // mortgage_handling_requests.return_emailed_at (nullable, no default, no grant) and six SECURITY
  // DEFINER functions: the internal working-request check (EXECUTE for the owner only) and five the
  // API calls as the signed-in agent (EXECUTE: checksops and the owner): a Desk message and a Desk
  // document on the request's check, the shipping / mail-to / dates of the request, the homeowner
  // timeline row of a completed request and the once-per-request "work returned" email claim. No
  // policy, table grant or trigger. No predecessor: the file checks SQL 100's
  // aws_is_mortgage_ops_agent() and every table and column it uses itself (prerequisites).
  // definer_writes: the functions write check_messages, check_files, mortgage_handling_requests and
  // homeowner_ledger_events under RLS. Four functions return a table row type, stated here (result)
  // as pg_get_function_result renders it with search_path pg_catalog (public.<table>).
  sql122: {
    "key": "sql122",
    "label": "SQL 122",
    "choice": "sql122-mortgage-desk-return-to-tenant",
    "production_pin_rel": "ops/deployment-guard/sql122-mortgage-desk-return-to-tenant-production-apply.json",
    "script": "sql122-mortgage-desk-return-to-tenant-production-apply",
    "prerequisites": [
      "auth.uid()",
      "public.aws_is_mortgage_ops_agent()",
      "public.is_platform_owner()",
      "public.check_messages",
      "public.check_files",
      "public.check_intake_items",
      "public.mortgage_handling_requests",
      "public.homeowner_ledger_events",
      "public.tenants",
      "public.tenant_users",
      "public.identity_accounts",
      "role checksops",
      "column public.check_messages.id",
      "column public.check_messages.check_id",
      "column public.check_messages.sender_id",
      "column public.check_messages.body",
      "column public.check_messages.is_deleted",
      "column public.check_messages.created_at",
      "column public.check_files.id",
      "column public.check_files.check_intake_item_id",
      "column public.check_files.file_name",
      "column public.check_files.file_path",
      "column public.check_files.file_type",
      "column public.check_files.file_size",
      "column public.check_files.category",
      "column public.check_files.source",
      "column public.check_files.uploaded_by",
      "column public.check_files.description",
      "column public.check_files.created_at",
      "column public.check_intake_items.id",
      "column public.check_intake_items.claim_id",
      "column public.check_intake_items.check_number",
      "column public.mortgage_handling_requests.id",
      "column public.mortgage_handling_requests.tenant_id",
      "column public.mortgage_handling_requests.claim_id",
      "column public.mortgage_handling_requests.status",
      "column public.mortgage_handling_requests.check_intake_item_id",
      "column public.mortgage_handling_requests.assigned_employee_id",
      "column public.mortgage_handling_requests.requested_by",
      "column public.mortgage_handling_requests.mortgage_company",
      "column public.mortgage_handling_requests.completed_at",
      "column public.mortgage_handling_requests.updated_at",
      "column public.mortgage_handling_requests.mail_to_name",
      "column public.mortgage_handling_requests.mail_to_address",
      "column public.mortgage_handling_requests.shipping_label_path",
      "column public.mortgage_handling_requests.shipping_label_name",
      "column public.mortgage_handling_requests.shipping_label_carrier",
      "column public.mortgage_handling_requests.shipping_label_tracking",
      "column public.mortgage_handling_requests.shipping_label_uploaded_at",
      "column public.mortgage_handling_requests.shipping_label_uploaded_by",
      "column public.mortgage_handling_requests.check_sent_date",
      "column public.mortgage_handling_requests.check_received_back_date",
      "column public.homeowner_ledger_events.tenant_id",
      "column public.homeowner_ledger_events.claim_id",
      "column public.homeowner_ledger_events.check_id",
      "column public.homeowner_ledger_events.event_type",
      "column public.homeowner_ledger_events.occurred_at",
      "column public.homeowner_ledger_events.actor_label",
      "column public.homeowner_ledger_events.payload_json",
      "column public.homeowner_ledger_events.created_by",
      "column public.tenants.id",
      "column public.tenants.name",
      "column public.tenants.slug",
      "column public.tenant_users.tenant_id",
      "column public.tenant_users.user_id",
      "column public.identity_accounts.application_user_id",
      "column public.identity_accounts.email"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_mortgage_desk_working_request(uuid, text[])",
        "acl": [
          "owner EXECUTE"
        ],
        "result": "public.mortgage_handling_requests"
      },
      {
        "identity": "public.aws_mortgage_desk_post_message(uuid, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "public.check_messages"
      },
      {
        "identity": "public.aws_mortgage_desk_attach_file(uuid, text, text, text, bigint, text, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "public.check_files"
      },
      {
        "identity": "public.aws_mortgage_desk_update_shipping(uuid, jsonb)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "public.mortgage_handling_requests"
      },
      {
        "identity": "public.aws_mortgage_desk_completion_timeline(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_mortgage_desk_return_email_claim(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "added_columns": [
      {
        "table": "public.mortgage_handling_requests",
        "column": "return_emailed_at",
        "type": "timestamp with time zone",
        "notnull": false,
        "default": null,
        "acl": []
      }
    ],
    "definer_writes": [
      "public.check_messages",
      "public.check_files",
      "public.mortgage_handling_requests",
      "public.homeowner_ledger_events"
    ],
    "altered_relations": [
      "public.mortgage_handling_requests"
    ]
  },
  // SQL 123: a Check Alt deposit moves its check (owner, 2026-10-28). Two owner-only SECURITY
  // DEFINER functions: aws_checkalt_mark_check_deposited(uuid, timestamptz) moves a check forward to
  // Deposited, and the trigger function aws_apply_checkalt_check_status() with its trigger on
  // checkalt_deposits (approved or accepted: Deposited; rejected, error, duplicate or returned after
  // approval: Returned as record_check_return records it). The trigger's name sorts before SQL 120's
  // and SQL 121's on the same table, so it fires first. A one-time move of checks already approved
  // and billed. No predecessor: the file checks every table, column and the check_stage labels it
  // uses (prerequisites; the labels in the file). definer_writes: the functions update
  // check_intake_items and insert check_audit_log. counts: the checks the one-time move takes and
  // the approved checks it leaves (no usage event), for the inspect.
  sql123: {
    "key": "sql123",
    "label": "SQL 123",
    "choice": "sql123-checkalt-deposit-check-status",
    "production_pin_rel": "ops/deployment-guard/sql123-checkalt-deposit-check-status-production-apply.json",
    "script": "sql123-checkalt-deposit-check-status-production-apply",
    "prerequisites": [
      "public.check_intake_items",
      "public.checkalt_deposits",
      "public.check_audit_log",
      "public.check_billing_events",
      "type public.check_stage",
      "column public.check_intake_items.id",
      "column public.check_intake_items.tenant_id",
      "column public.check_intake_items.status",
      "column public.check_intake_items.check_stage",
      "column public.check_intake_items.deposited_at",
      "column public.check_intake_items.pre_return_stage",
      "column public.check_intake_items.returned_at",
      "column public.check_intake_items.return_code",
      "column public.check_intake_items.return_reason",
      "column public.check_intake_items.return_notes",
      "column public.check_intake_items.return_recorded_by",
      "column public.check_intake_items.return_source",
      "column public.check_intake_items.return_resolved_at",
      "column public.check_intake_items.return_resolution",
      "column public.check_intake_items.updated_at",
      "column public.checkalt_deposits.id",
      "column public.checkalt_deposits.check_intake_item_id",
      "column public.checkalt_deposits.status",
      "column public.checkalt_deposits.submitted_at",
      "column public.checkalt_deposits.returned_at",
      "column public.checkalt_deposits.return_reason",
      "column public.check_audit_log.check_id",
      "column public.check_audit_log.tenant_id",
      "column public.check_audit_log.actor_id",
      "column public.check_audit_log.event_type",
      "column public.check_audit_log.event_description",
      "column public.check_audit_log.event_data",
      "column public.check_billing_events.check_intake_item_id",
      "column public.check_billing_events.event_type",
      "column public.check_billing_events.status"
    ],
    "predecessors": [],
    "counts": {
      "checkalt_approved_checks_to_move": {
        "requires": [
          "public.checkalt_deposits",
          "public.check_intake_items",
          "public.check_billing_events"
        ],
        "sql": "SELECT count(DISTINCT c.id)::int AS n FROM public.checkalt_deposits d\nJOIN public.check_intake_items c ON c.id = d.check_intake_item_id\nWHERE lower(COALESCE(d.status, '')) IN ('submitted', 'cleared')\nAND (c.check_stage IS NULL OR c.check_stage::text IN ('review', 'loss_draft', 'endorsing', 'ready_for_deposit'))\nAND EXISTS (SELECT 1 FROM public.check_billing_events e WHERE e.check_intake_item_id = c.id\nAND e.event_type = 'check_processing' AND e.status <> 'voided')"
      },
      "checkalt_approved_checks_left_unbilled": {
        "requires": [
          "public.checkalt_deposits",
          "public.check_intake_items",
          "public.check_billing_events"
        ],
        "sql": "SELECT count(DISTINCT c.id)::int AS n FROM public.checkalt_deposits d\nJOIN public.check_intake_items c ON c.id = d.check_intake_item_id\nWHERE lower(COALESCE(d.status, '')) IN ('submitted', 'cleared')\nAND (c.check_stage IS NULL OR c.check_stage::text IN ('review', 'loss_draft', 'endorsing', 'ready_for_deposit'))\nAND NOT EXISTS (SELECT 1 FROM public.check_billing_events e WHERE e.check_intake_item_id = c.id\nAND e.event_type = 'check_processing' AND e.status <> 'voided')"
      }
    },
    "functions": [
      {
        "identity": "public.aws_checkalt_mark_check_deposited(uuid, timestamp with time zone)",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_apply_checkalt_check_status()",
        "acl": [
          "owner EXECUTE"
        ]
      }
    ],
    "triggers": [
      {
        "table": "public.checkalt_deposits",
        "name": "aws_checkalt_deposit_apply_check_status",
        "def": "CREATE TRIGGER aws_checkalt_deposit_apply_check_status AFTER INSERT OR UPDATE OF status ON public.checkalt_deposits FOR EACH ROW EXECUTE FUNCTION public.aws_apply_checkalt_check_status()"
      }
    ],
    "definer_writes": [
      "public.check_intake_items",
      "public.check_audit_log"
    ],
    "altered_relations": [
      "public.checkalt_deposits"
    ]
  },
  // SQL 124: the Mortgage Desk sends a check's document for signature, reads the check's thread,
  // files and signature requests, and posts homeowner timeline updates (owner, 2026-10-28). Eight
  // SECURITY DEFINER functions (search_path public): the internal readable-request check (EXECUTE
  // for the owner only) and seven the API calls as the signed-in agent (EXECUTE: checksops and the
  // owner): the check's messages, files and signature requests, the storage-read check of a path,
  // the create of a draft signature request on a .pdf / .docx of the check, the record of its email
  // sends and a homeowner timeline row. No table, column, policy, table grant or trigger. No
  // predecessor: the file checks SQL 122's aws_mortgage_desk_working_request(uuid, text[]), SQL
  // 100's aws_is_mortgage_ops_agent(), SQL 90's aws_is_platform_owner_user(uuid) and every table
  // and column it uses itself (prerequisites). definer_writes: the eight tables the file's own
  // ownership rule names (the functions read check_messages and mortgage_handling_requests and
  // write check_files, homeowner_ledger_events, signature_requests, signature_signers,
  // signature_fields and esign_event_logs, all under RLS); the inspect confirms the login can for
  // each. Two functions return TABLE (...), stated here (result) as pg_get_function_result renders
  // it; the readable-request check returns the request's row type (public.<table>).
  sql124: {
    "key": "sql124",
    "label": "SQL 124",
    "choice": "sql124-mortgage-desk-signature-and-reads",
    "production_pin_rel": "ops/deployment-guard/sql124-mortgage-desk-signature-and-reads-production-apply.json",
    "script": "sql124-mortgage-desk-signature-and-reads-production-apply",
    "prerequisites": [
      "auth.uid()",
      "public.aws_mortgage_desk_working_request(uuid, text[])",
      "public.aws_is_mortgage_ops_agent()",
      "public.aws_is_platform_owner_user(uuid)",
      "public.is_platform_owner()",
      "type public.app_role",
      "public.has_role(uuid, public.app_role)",
      "pg_catalog.sha256(bytea)",
      "public.check_messages",
      "public.check_files",
      "public.check_intake_items",
      "public.mortgage_handling_requests",
      "public.homeowner_ledger_events",
      "public.signature_requests",
      "public.signature_signers",
      "public.signature_fields",
      "public.esign_event_logs",
      "role checksops",
      "column public.check_messages.id",
      "column public.check_messages.check_id",
      "column public.check_messages.sender_id",
      "column public.check_messages.body",
      "column public.check_messages.is_deleted",
      "column public.check_messages.created_at",
      "column public.check_files.id",
      "column public.check_files.check_intake_item_id",
      "column public.check_files.file_name",
      "column public.check_files.file_path",
      "column public.check_files.file_type",
      "column public.check_files.file_size",
      "column public.check_files.category",
      "column public.check_files.description",
      "column public.check_files.source",
      "column public.check_files.created_at",
      "column public.check_files.signature_request_id",
      "column public.check_intake_items.id",
      "column public.check_intake_items.claim_id",
      "column public.mortgage_handling_requests.id",
      "column public.mortgage_handling_requests.tenant_id",
      "column public.mortgage_handling_requests.claim_id",
      "column public.mortgage_handling_requests.status",
      "column public.mortgage_handling_requests.check_intake_item_id",
      "column public.mortgage_handling_requests.assigned_employee_id",
      "column public.mortgage_handling_requests.mortgage_company",
      "column public.homeowner_ledger_events.id",
      "column public.homeowner_ledger_events.tenant_id",
      "column public.homeowner_ledger_events.claim_id",
      "column public.homeowner_ledger_events.check_id",
      "column public.homeowner_ledger_events.event_type",
      "column public.homeowner_ledger_events.occurred_at",
      "column public.homeowner_ledger_events.actor_label",
      "column public.homeowner_ledger_events.payload_json",
      "column public.homeowner_ledger_events.created_by",
      "column public.signature_requests.id",
      "column public.signature_requests.claim_id",
      "column public.signature_requests.check_intake_item_id",
      "column public.signature_requests.document_name",
      "column public.signature_requests.document_path",
      "column public.signature_requests.document_type",
      "column public.signature_requests.field_data",
      "column public.signature_requests.status",
      "column public.signature_requests.created_at",
      "column public.signature_requests.created_by",
      "column public.signature_requests.sent_at",
      "column public.signature_requests.final_pdf_path",
      "column public.signature_requests.delivery_mode",
      "column public.signature_requests.provider_status",
      "column public.signature_requests.last_error",
      "column public.signature_requests.last_attempted_at",
      "column public.signature_signers.id",
      "column public.signature_signers.signature_request_id",
      "column public.signature_signers.signer_name",
      "column public.signature_signers.signer_email",
      "column public.signature_signers.signer_type",
      "column public.signature_signers.signing_order",
      "column public.signature_signers.status",
      "column public.signature_signers.signed_at",
      "column public.signature_signers.viewed_at",
      "column public.signature_signers.access_token",
      "column public.signature_signers.token_hash",
      "column public.signature_signers.expires_at",
      "column public.signature_signers.delivery_status",
      "column public.signature_signers.delivery_error",
      "column public.signature_signers.email_sent_at",
      "column public.signature_signers.email_provider_message_id",
      "column public.signature_signers.created_at",
      "column public.signature_fields.id",
      "column public.signature_fields.signature_request_id",
      "column public.signature_fields.signer_index",
      "column public.signature_fields.field_type",
      "column public.signature_fields.label",
      "column public.signature_fields.page",
      "column public.signature_fields.x",
      "column public.signature_fields.y",
      "column public.signature_fields.width",
      "column public.signature_fields.height",
      "column public.signature_fields.required",
      "column public.signature_fields.placeholder",
      "column public.signature_fields.checkbox_label",
      "column public.esign_event_logs.request_id",
      "column public.esign_event_logs.signer_id",
      "column public.esign_event_logs.claim_id",
      "column public.esign_event_logs.stage",
      "column public.esign_event_logs.status",
      "column public.esign_event_logs.message",
      "column public.esign_event_logs.payload"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_mortgage_desk_readable_request(uuid)",
        "acl": [
          "owner EXECUTE"
        ],
        "result": "public.mortgage_handling_requests"
      },
      {
        "identity": "public.aws_mortgage_desk_messages(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "TABLE(id uuid, sender_id uuid, body text, created_at timestamp with time zone, from_desk boolean)"
      },
      {
        "identity": "public.aws_mortgage_desk_check_files(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "TABLE(id uuid, file_name text, file_path text, file_type text, file_size bigint, category text, description text, source text, created_at timestamp with time zone, signature_request_id uuid)"
      },
      {
        "identity": "public.aws_mortgage_desk_signature_requests(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_mortgage_desk_can_read_path(text[], text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_mortgage_desk_create_signature_request(uuid, text, text, text, jsonb, jsonb, timestamp with time zone)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_mortgage_desk_record_signature_delivery(uuid, uuid, jsonb)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_mortgage_desk_post_timeline(uuid, text, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.check_messages",
      "public.check_files",
      "public.mortgage_handling_requests",
      "public.homeowner_ledger_events",
      "public.signature_requests",
      "public.signature_signers",
      "public.signature_fields",
      "public.esign_event_logs"
    ]
  },
  sql125: {
    "key": "sql125",
    "label": "SQL 125",
    "choice": "sql125-deposit-views-security-invoker",
    "production_pin_rel": "ops/deployment-guard/sql125-deposit-views-security-invoker-production-apply.json",
    "script": "sql125-deposit-views-security-invoker-production-apply",
    "prerequisites": [
      "public.deposit_queue_scored",
      "public.deposit_owner_performance",
      "public.deposit_reminder_queue",
      "public.deposit_aging_dashboard"
    ],
    "predecessors": [],
    "functions": [],
    "views": [
      {
        "name": "public.deposit_queue_scored",
        "definition": "SELECT id, check_number, carrier_name, amount, status, provider, owner_id, next_action, next_action_reason, created_at, cleared_at, bank_confirmed_at, reconciled_at, accounting_synced_at, closeout_complete, nsf_flag, variance_amount, claim_id, (((((LEAST((20)::numeric, round((ln(GREATEST(amount, (1)::numeric)) * (3)::numeric))) + (LEAST(30, (EXTRACT(day FROM (now() - created_at)))::integer))::numeric) + (COALESCE(( SELECT sum( CASE WHEN (de.severity = 'critical'::text) THEN 20 ELSE 10 END) AS sum FROM public.deposit_exceptions de WHERE ((de.deposit_item_id = di.id) AND (de.resolved_at IS NULL))), (0)::bigint))::numeric) + ( CASE WHEN ((status = ANY (ARRAY['succeeded'::public.deposit_item_status, 'provider_assigned'::public.deposit_item_status, 'pending_assignment'::public.deposit_item_status])) AND (cleared_at < (now() - '2 days'::interval))) THEN 15 ELSE 0 END)::numeric) + ( CASE WHEN ((status = 'succeeded'::public.deposit_item_status) AND (bank_confirmed_at IS NULL) AND (cleared_at < (now() - '3 days'::interval))) THEN 15 ELSE 0 END)::numeric))::integer AS priority_score, ( SELECT count(*) AS count FROM public.deposit_exceptions de2 WHERE ((de2.deposit_item_id = di.id) AND (de2.resolved_at IS NULL))) AS open_exception_count FROM public.deposit_items di WHERE ((NOT closeout_complete) AND (status <> ALL (ARRAY['failed'::public.deposit_item_status, 'returned'::public.deposit_item_status])));",
        "options": [
          "security_invoker=true"
        ]
      },
      {
        "name": "public.deposit_owner_performance",
        "definition": "SELECT owner_id, count(*) AS total_assigned, count(*) FILTER (WHERE closeout_complete) AS total_closed, count(*) FILTER (WHERE ((NOT closeout_complete) AND (status <> ALL (ARRAY['failed'::public.deposit_item_status, 'returned'::public.deposit_item_status])))) AS open_items, COALESCE(sum(amount) FILTER (WHERE (NOT closeout_complete)), (0)::numeric) AS open_amount, COALESCE(sum(amount) FILTER (WHERE closeout_complete), (0)::numeric) AS closed_amount, round(avg((EXTRACT(epoch FROM (closeout_at - created_at)) / (86400)::numeric)) FILTER (WHERE closeout_complete), 1) AS avg_days_to_closeout, round(avg((EXTRACT(epoch FROM (bank_confirmed_at - cleared_at)) / (86400)::numeric)) FILTER (WHERE (bank_confirmed_at IS NOT NULL)), 1) AS avg_days_to_confirm, round(avg((EXTRACT(epoch FROM (reconciled_at - cleared_at)) / (86400)::numeric)) FILTER (WHERE (reconciled_at IS NOT NULL)), 1) AS avg_days_to_reconcile, count(*) FILTER (WHERE (nsf_flag = true)) AS nsf_count, count(*) FILTER (WHERE ((variance_amount IS NOT NULL) AND (variance_amount <> (0)::numeric))) AS variance_count, count(*) FILTER (WHERE ((NOT closeout_complete) AND (status = 'succeeded'::public.deposit_item_status) AND (cleared_at < (now() - '2 days'::interval)))) AS sla_breaches FROM public.deposit_items di WHERE (owner_id IS NOT NULL) GROUP BY owner_id;",
        "options": [
          "security_invoker=true"
        ]
      },
      {
        "name": "public.deposit_reminder_queue",
        "definition": "SELECT id AS deposit_item_id, check_number, carrier_name, amount, status, provider, owner_id, created_at, CASE WHEN ((status = ANY (ARRAY['pending_assignment'::public.deposit_item_status, 'provider_assigned'::public.deposit_item_status])) AND (created_at < (now() - '2 days'::interval))) THEN 'sla_deposit_breach'::text WHEN ((status = 'succeeded'::public.deposit_item_status) AND (bank_confirmed_at IS NULL) AND (cleared_at < (now() - '3 days'::interval))) THEN 'sla_confirm_breach'::text WHEN ((status = 'succeeded'::public.deposit_item_status) AND (NOT (EXISTS ( SELECT 1 FROM public.deposit_attachments da WHERE ((da.deposit_item_id = di.id) AND (da.attachment_type = 'deposit_slip'::text)))))) THEN 'missing_deposit_slip'::text WHEN ((status = 'reconciled'::public.deposit_item_status) AND (accounting_synced_at IS NULL) AND (reconciled_at < (now() - '2 days'::interval))) THEN 'unsynced_reconciled'::text WHEN ((status = 'succeeded'::public.deposit_item_status) AND (reconciled_at IS NULL) AND (cleared_at < (now() - '5 days'::interval))) THEN 'stale_unreconciled'::text WHEN (EXISTS ( SELECT 1 FROM public.deposit_exceptions de WHERE ((de.deposit_item_id = di.id) AND (de.resolved_at IS NULL) AND (de.created_at < (now() - '3 days'::interval))))) THEN 'stale_open_exception'::text ELSE NULL::text END AS reminder_type, ( SELECT count(*) AS count FROM public.deposit_exceptions de WHERE ((de.deposit_item_id = di.id) AND (de.resolved_at IS NULL))) AS open_exception_count FROM public.deposit_items di WHERE ((NOT closeout_complete) AND (status <> ALL (ARRAY['failed'::public.deposit_item_status, 'returned'::public.deposit_item_status])));",
        "options": [
          "security_invoker=true"
        ]
      },
      {
        "name": "public.deposit_aging_dashboard",
        "definition": "SELECT id, check_number, carrier_name, amount, status, provider, created_at, cleared_at, bank_confirmed_at, reconciled_at, accounting_synced_at, closeout_complete, CASE WHEN (status = ANY (ARRAY['pending_assignment'::public.deposit_item_status, 'provider_assigned'::public.deposit_item_status])) THEN 'awaiting_deposit'::text WHEN ((status = 'succeeded'::public.deposit_item_status) AND (bank_confirmed_at IS NULL)) THEN 'awaiting_bank_confirm'::text WHEN ((status = 'succeeded'::public.deposit_item_status) AND (bank_confirmed_at IS NOT NULL) AND (reconciled_at IS NULL)) THEN 'awaiting_reconciliation'::text WHEN ((status = 'reconciled'::public.deposit_item_status) AND (accounting_synced_at IS NULL)) THEN 'awaiting_accounting_sync'::text WHEN (status = ANY (ARRAY['failed'::public.deposit_item_status, 'returned'::public.deposit_item_status])) THEN 'exception'::text WHEN closeout_complete THEN 'complete'::text ELSE 'in_progress'::text END AS aging_bucket, (EXTRACT(day FROM (now() - COALESCE( CASE WHEN (status = ANY (ARRAY['pending_assignment'::public.deposit_item_status, 'provider_assigned'::public.deposit_item_status])) THEN created_at WHEN ((status = 'succeeded'::public.deposit_item_status) AND (bank_confirmed_at IS NULL)) THEN cleared_at WHEN ((status = 'succeeded'::public.deposit_item_status) AND (bank_confirmed_at IS NOT NULL)) THEN bank_confirmed_at WHEN (status = 'reconciled'::public.deposit_item_status) THEN reconciled_at ELSE created_at END, created_at))))::integer AS days_in_state, CASE WHEN ((status = ANY (ARRAY['pending_assignment'::public.deposit_item_status, 'provider_assigned'::public.deposit_item_status])) AND (created_at < (now() - '2 days'::interval))) THEN true ELSE false END AS sla_deposit_breach, CASE WHEN ((status = 'succeeded'::public.deposit_item_status) AND (bank_confirmed_at IS NULL) AND (cleared_at < (now() - '3 days'::interval))) THEN true ELSE false END AS sla_confirm_breach, CASE WHEN ((status = ANY (ARRAY['succeeded'::public.deposit_item_status, 'reconciled'::public.deposit_item_status])) AND (accounting_synced_at IS NULL) AND (cleared_at < (now() - '5 days'::interval))) THEN true ELSE false END AS sla_sync_breach, ( SELECT count(*) AS count FROM public.deposit_attachments da WHERE ((da.deposit_item_id = di.id) AND (da.attachment_type = 'deposit_slip'::text))) AS deposit_slip_count, ( SELECT count(*) AS count FROM public.deposit_attachments da WHERE ((da.deposit_item_id = di.id) AND (da.attachment_type = 'stamped_receipt'::text))) AS stamped_receipt_count, ( SELECT count(*) AS count FROM public.deposit_attachments da WHERE ((da.deposit_item_id = di.id) AND (da.attachment_type = 'bank_confirmation'::text))) AS bank_confirmation_count, ( SELECT count(*) AS count FROM public.deposit_exceptions de WHERE ((de.deposit_item_id = di.id) AND (de.resolved_at IS NULL))) AS open_exception_count FROM public.deposit_items di;",
        "options": [
          "security_invoker=true"
        ]
      }
    ],
    "altered_relations": [
      "public.deposit_queue_scored",
      "public.deposit_owner_performance",
      "public.deposit_reminder_queue",
      "public.deposit_aging_dashboard"
    ]
  },
  // SQL 126 (security audit 2026-10-29, finding 4, database part): the thirteen Supabase-era SECURITY
  // DEFINER reads PR #1379 gates in the API check their caller themselves: owner-only (the safety net,
  // the deposit KPIs), tenant (aws_can_access_tenant: the dashboard counts, usage, users, Check Alt
  // status), the claim settlement (owner tenant, active share target, platform owner), has_permission
  // (self or platform owner), get_stuck_checks and get_check_unread_counts scoped to the caller. Same
  // signatures, results, language, volatility, SECURITY DEFINER and search_path; EXECUTE for checksops
  // and the owner (PUBLIC, anon, authenticated and service_role revoked). No predecessor.
  sql126: {
    "key": "sql126",
    "label": "SQL 126",
    "choice": "sql126-definer-reads-caller-gates",
    "production_pin_rel": "ops/deployment-guard/sql126-definer-reads-caller-gates-production-apply.json",
    "script": "sql126-definer-reads-caller-gates-production-apply",
    "prerequisites": [
      "public.get_all_checks_safety_net()",
      "public.get_stuck_checks()",
      "public.get_deposit_ops_kpis()",
      "public.get_deposit_exception_kpis()",
      "public.get_deposit_aging_summary()",
      "public.get_check_dashboard_counts_for_tenant(uuid)",
      "public.get_loss_draft_dashboard_counts_for_tenant(uuid)",
      "public.get_tenant_check_usage(uuid, timestamp with time zone, timestamp with time zone)",
      "public.get_tenant_users_with_profiles(uuid)",
      "public.is_checkalt_enabled_for_tenant(uuid)",
      "public.get_check_claim_settlement(uuid)",
      "public.has_permission(uuid, text)",
      "public.get_check_unread_counts()",
      "auth.uid()",
      "public.is_platform_owner()",
      "public.aws_can_access_tenant(uuid)",
      "public.aws_can_access_check(uuid)",
      "public.aws_user_tenant_ids()",
      "public.has_role(uuid, public.app_role)",
      "public.user_belongs_to_tenant(uuid, uuid)",
      "public.check_intake_items",
      "public.check_status_audit",
      "public.loss_draft_tracking",
      "public.loss_draft_documents",
      "public.shared_checks",
      "public.tenants",
      "public.tenant_users",
      "public.profiles",
      "public.user_roles",
      "public.check_billing_events",
      "public.mortgage_handling_requests",
      "public.checkalt_config",
      "public.checkalt_tenant_accounts",
      "public.claims",
      "public.claim_settlements",
      "public.check_messages",
      "public.check_message_reads",
      "public.deposit_ops_kpis",
      "public.deposit_exception_kpis",
      "public.deposit_aging_summary",
      "role checksops"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.get_all_checks_safety_net()",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ],
        "result": "TABLE(id uuid, claim_id uuid, status text, amount numeric, check_number text, carrier_name text, payee_line text, front_image_path text, back_image_path text, created_at timestamp with time zone, updated_at timestamp with time zone, has_loss_draft boolean)"
      },
      {
        "identity": "public.get_stuck_checks()",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ],
        "result": "TABLE(id uuid, claim_id uuid, status text, amount numeric, carrier_name text, payee_line text, created_at timestamp with time zone, updated_at timestamp with time zone, hours_in_status numeric, sla_hours integer, is_overdue boolean)"
      },
      {
        "identity": "public.get_deposit_ops_kpis()",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.get_deposit_exception_kpis()",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.get_deposit_aging_summary()",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.get_check_dashboard_counts_for_tenant(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.get_loss_draft_dashboard_counts_for_tenant(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.get_tenant_check_usage(uuid, timestamp with time zone, timestamp with time zone)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.get_tenant_users_with_profiles(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ],
        "result": "TABLE(id uuid, user_id uuid, role text, created_at timestamp with time zone, full_name text, email text)"
      },
      {
        "identity": "public.is_checkalt_enabled_for_tenant(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.get_check_claim_settlement(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.has_permission(uuid, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.get_check_unread_counts()",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ],
        "result": "TABLE(check_id uuid, unread_count bigint, last_message_at timestamp with time zone)"
      }
    ]
  },
  // SQL 127 (owner decision 2026-10-29, "Portal link is enough"): homeowners sign their checks and
  // documents from the claim portal. Replaces SQL 83's aws_public_homeowner_ledger_endorse_capability
  // (status allow-list 'pending' and 'sent') and aws_public_homeowner_pending_signatures (an open
  // homeowner signer is listed after its emailed link expired), and adds
  // aws_public_homeowner_document_portal_signer (SQL 83's document gates; returns the signer's existing
  // token_hash and renews an expired expires_at). Same signatures and results; SECURITY DEFINER,
  // search_path public, row_security off; EXECUTE for checksops and the owner (PUBLIC and
  // authenticated revoked). The file has no prerequisite block: the prerequisites are the SQL 82 / SQL
  // 83 objects and columns its header and bodies name, and role checksops. SQL 83 is on the homeowner
  // engine (applied and retired), not a release key, so no predecessor. definer_writes: the tables
  // the functions write (check_endorsements.token, signature_signers.expires_at).
  sql127: {
    "key": "sql127",
    "label": "SQL 127",
    "choice": "sql127-homeowner-portal-signing",
    "production_pin_rel": "ops/deployment-guard/sql127-homeowner-portal-signing-production-apply.json",
    "script": "sql127-homeowner-portal-signing-production-apply",
    "prerequisites": [
      "public.aws_public_homeowner_ledger_endorse_capability(text, uuid)",
      "public.aws_public_homeowner_pending_signatures(text)",
      "public.aws_public_homeowner_document_sign_capability(text, uuid)",
      "public.aws_public_homeowner_ledger_by_token(text)",
      "pg_catalog.gen_random_uuid()",
      "public.homeowner_ledger_tokens",
      "public.claims",
      "public.check_intake_items",
      "public.homeowner_ledger_events",
      "public.check_endorsements",
      "public.signature_requests",
      "public.signature_signers",
      "role checksops",
      "column public.homeowner_ledger_tokens.token",
      "column public.homeowner_ledger_tokens.tenant_id",
      "column public.homeowner_ledger_tokens.claim_id",
      "column public.homeowner_ledger_tokens.homeowner_email",
      "column public.homeowner_ledger_tokens.homeowner_name",
      "column public.homeowner_ledger_tokens.revoked_at",
      "column public.homeowner_ledger_tokens.expires_at",
      "column public.claims.id",
      "column public.claims.org_id",
      "column public.check_intake_items.id",
      "column public.check_intake_items.tenant_id",
      "column public.check_intake_items.claim_id",
      "column public.homeowner_ledger_events.tenant_id",
      "column public.homeowner_ledger_events.claim_id",
      "column public.check_endorsements.id",
      "column public.check_endorsements.check_id",
      "column public.check_endorsements.tenant_id",
      "column public.check_endorsements.payee_name",
      "column public.check_endorsements.payee_type",
      "column public.check_endorsements.status",
      "column public.check_endorsements.token",
      "column public.check_endorsements.contact_email",
      "column public.check_endorsements.signed_at",
      "column public.signature_requests.id",
      "column public.signature_requests.claim_id",
      "column public.signature_requests.check_intake_item_id",
      "column public.signature_requests.document_name",
      "column public.signature_requests.status",
      "column public.signature_requests.sent_at",
      "column public.signature_requests.created_at",
      "column public.signature_requests.completed_at",
      "column public.signature_signers.id",
      "column public.signature_signers.signature_request_id",
      "column public.signature_signers.signer_name",
      "column public.signature_signers.signer_email",
      "column public.signature_signers.signer_type",
      "column public.signature_signers.signing_order",
      "column public.signature_signers.status",
      "column public.signature_signers.signed_at",
      "column public.signature_signers.token_hash",
      "column public.signature_signers.expires_at"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_public_homeowner_ledger_endorse_capability(text, uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "authenticated EXECUTE"
        ]
      },
      {
        "identity": "public.aws_public_homeowner_pending_signatures(text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "authenticated EXECUTE"
        ]
      },
      {
        "identity": "public.aws_public_homeowner_document_portal_signer(text, uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "authenticated EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.check_endorsements",
      "public.signature_signers"
    ]
  },
  // SQL 128 (owner decision 2026-10-30, "There are no admin so B"): contractor verification reads the
  // Compliance & Docs uploads. contractor_verification_status(uuid), restored from supabase
  // 20260709105400, read public.contractor_documents (dropped by supabase 20260826140740), so it and
  // every caller failed (the Find-a-Pro card, the OPS Badge dialog and approve/revoke, the review and
  // profile tier triggers). Replaced with the same signature, jsonb result, language, volatility (STABLE),
  // SECURITY DEFINER and search_path; only the W-9 and insurance checks change (the contractor's tenants'
  // stored or sent moov_compliance_documents, or their tenant_documents; library insurance not expired).
  // EXECUTE for checksops and the owner (PUBLIC, anon, authenticated and service_role revoked). The
  // orphan _trg_recompute_contractor_tier_from_docs() is dropped. No predecessor: the function is
  // Supabase-era, on no release key.
  sql128: {
    "key": "sql128",
    "label": "SQL 128",
    "choice": "sql128-contractor-verification-from-compliance",
    "production_pin_rel": "ops/deployment-guard/sql128-contractor-verification-from-compliance-production-apply.json",
    "script": "sql128-contractor-verification-from-compliance-production-apply",
    "prerequisites": [
      "public.contractor_verification_status(uuid)",
      "public.contractor_profiles",
      "public.contractor_reviews",
      "public.tenant_users",
      "public.moov_compliance_documents",
      "public.tenant_documents",
      "role checksops",
      "column public.contractor_profiles.id",
      "column public.contractor_profiles.user_id",
      "column public.contractor_profiles.tier",
      "column public.contractor_profiles.license_number",
      "column public.contractor_profiles.admin_disbursed_verified",
      "column public.contractor_profiles.has_open_disputes",
      "column public.contractor_profiles.created_at",
      "column public.contractor_profiles.verified_at",
      "column public.contractor_profiles.pro_approved_at",
      "column public.contractor_reviews.contractor_id",
      "column public.contractor_reviews.rating",
      "column public.tenant_users.user_id",
      "column public.tenant_users.tenant_id",
      "column public.moov_compliance_documents.tenant_id",
      "column public.moov_compliance_documents.purpose",
      "column public.moov_compliance_documents.status",
      "column public.tenant_documents.tenant_id",
      "column public.tenant_documents.doc_type",
      "column public.tenant_documents.expires_at"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.contractor_verification_status(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "dropped_functions": [
      "public._trg_recompute_contractor_tier_from_docs()"
    ]
  },
  // SQL 129 (finding 7 follow-up, owner 2026-10-30 "build SQL 129"): since the finding 7 deploy the API
  // rate-limits every authenticator-code check under the action 'code_check'; the live
  // consume_financial_totp_rate_limit (the NOT_APPLIED_20260911 proposed file's, read-only production
  // inspect SSM cfee4512) allows only enroll_start, enroll_confirm and step_up, so every check fails.
  // Replaced with the same signature, TABLE result, plpgsql, VOLATILE, SECURITY DEFINER and search_path;
  // only the allow-list gains 'code_check'. No grant change: the file grants and revokes nothing, so the
  // reviewed ACL is the live one (PUBLIC, checksops and the owner); revoking PUBLIC is a separate finding.
  // No predecessor: the function is from no release key.
  sql129: {
    "key": "sql129",
    "label": "SQL 129",
    "choice": "sql129-financial-totp-rate-limit-code-check",
    "production_pin_rel": "ops/deployment-guard/sql129-financial-totp-rate-limit-code-check-production-apply.json",
    "script": "sql129-financial-totp-rate-limit-code-check-production-apply",
    "prerequisites": [
      "public.consume_financial_totp_rate_limit(uuid, text, integer, integer)",
      "public.financial_totp_rate_limits",
      "role checksops",
      "column public.financial_totp_rate_limits.user_id",
      "column public.financial_totp_rate_limits.action",
      "column public.financial_totp_rate_limits.window_started_at",
      "column public.financial_totp_rate_limits.request_count"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.consume_financial_totp_rate_limit(uuid, text, integer, integer)",
        "result": "TABLE(allowed boolean, count integer, retry_after_seconds integer)",
        "acl": [
          "PUBLIC EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": []
      }
    ]
  },
  // SQL 130 (owner 2026-10-30, "New combined fix"): SQL 129's consume_financial_totp_rate_limit (the
  // allow-list gains 'code_check', the body otherwise the live one) plus REVOKE EXECUTE FROM PUBLIC and
  // GRANT EXECUTE TO checksops on that one function. SQL 129 kept the ACL and names PUBLIC; the staging
  // read-live of SQL 129 (run 41081764481, main f2bb55b1) read the same body without PUBLIC, so SQL 129
  // would roll back on staging. Production (read-only inspect SSM cfee4512) has PUBLIC, checksops and
  // the owner; staging has checksops and the owner: both are pre-states this file accepts
  // (function_acl_replaceable: PUBLIC is revoked) and both reach the same intended fingerprint. It
  // supersedes SQL 129, whose pins are retired, never applied. No predecessor.
  sql130: {
    "key": "sql130",
    "label": "SQL 130",
    "choice": "sql130-financial-totp-rate-limit-code-check-no-public",
    "production_pin_rel": "ops/deployment-guard/sql130-financial-totp-rate-limit-code-check-no-public-production-apply.json",
    "script": "sql130-financial-totp-rate-limit-code-check-no-public-production-apply",
    "prerequisites": [
      "public.consume_financial_totp_rate_limit(uuid, text, integer, integer)",
      "public.financial_totp_rate_limits",
      "role checksops",
      "column public.financial_totp_rate_limits.user_id",
      "column public.financial_totp_rate_limits.action",
      "column public.financial_totp_rate_limits.window_started_at",
      "column public.financial_totp_rate_limits.request_count"
    ],
    "predecessors": [],
    "supersedes": [
      "sql129"
    ],
    "functions": [
      {
        "identity": "public.consume_financial_totp_rate_limit(uuid, text, integer, integer)",
        "result": "TABLE(allowed boolean, count integer, retry_after_seconds integer)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE"
        ]
      }
    ]
  },
  // SQL 131 (owner 2026-10-30, "restart SQL 131 and the lockout fix"): EXECUTE revoked from PUBLIC on
  // the four financial TOTP enrollment functions the API calls as checksops
  // (financial_totp_upsert_enrollment, _get_enrollment, _mark_verified, _status), and granted to
  // checksops (a no-op in both databases); nothing else. An ACL-only migration in SQL 103's and SQL 119's
  // shape: acl_functions with grantors, no attributes (the bodies are not asserted; the post-condition
  // acl_functions_otherwise_unchanged requires everything but the ACL unchanged). Production (read-only
  // inspect SSM cfee4512) holds PUBLIC, checksops and the owner on each; staging's proposed-file load
  // already revoked PUBLIC, so staging is expected to read as already in the intended state. Predecessor
  // SQL 130 (the same PUBLIC revoke on consume_financial_totp_rate_limit, applied to both databases
  // 2026-10-30): SQL 131 runs after it. SQL 130 is not touched.
  sql131: {
    "key": "sql131",
    "label": "SQL 131",
    "choice": "sql131-financial-totp-functions-no-public",
    "production_pin_rel": "ops/deployment-guard/sql131-financial-totp-functions-no-public-production-apply.json",
    "script": "sql131-financial-totp-functions-no-public-production-apply",
    "prerequisites": [
      "public.financial_totp_upsert_enrollment(uuid, bytea, bytea, text)",
      "public.financial_totp_get_enrollment(uuid)",
      "public.financial_totp_mark_verified(uuid, bigint)",
      "public.financial_totp_status(uuid)",
      "role checksops"
    ],
    "predecessors": [
      "sql130"
    ],
    "functions": [],
    "acl_functions": [
      {
        "identity": "public.financial_totp_upsert_enrollment(uuid, bytea, bytea, text)",
        "acl": [
          "checksops EXECUTE grantor=owner",
          "owner EXECUTE grantor=owner"
        ],
        "revokes": [
          "PUBLIC EXECUTE grantor=owner"
        ]
      },
      {
        "identity": "public.financial_totp_get_enrollment(uuid)",
        "acl": [
          "checksops EXECUTE grantor=owner",
          "owner EXECUTE grantor=owner"
        ],
        "revokes": [
          "PUBLIC EXECUTE grantor=owner"
        ]
      },
      {
        "identity": "public.financial_totp_mark_verified(uuid, bigint)",
        "acl": [
          "checksops EXECUTE grantor=owner",
          "owner EXECUTE grantor=owner"
        ],
        "revokes": [
          "PUBLIC EXECUTE grantor=owner"
        ]
      },
      {
        "identity": "public.financial_totp_status(uuid)",
        "acl": [
          "checksops EXECUTE grantor=owner",
          "owner EXECUTE grantor=owner"
        ],
        "revokes": [
          "PUBLIC EXECUTE grantor=owner"
        ]
      }
    ],
    "render": {
      "grantors": true
    }
  },
  // SQL 132 (owner 2026-10-30, "restart SQL 131 and the lockout fix"): the financial TOTP lockout.
  // One new SECURITY DEFINER function, financial_totp_count_code_check(uuid), counts a code check
  // against financial_totp_enrollments.failed_attempts before the API compares the code, locks the
  // row (locked_until, 15 minutes) at the tenth consecutive check without a success and refuses while
  // locked; financial_totp_mark_verified (unchanged) clears both on a correct code. EXECUTE: checksops
  // and the owner (PUBLIC revoked). It writes the enrollment table under RLS as its owner
  // (definer_writes). Predecessor SQL 130: the API counts every code check next to SQL 130's
  // code_check rate limit, so the limit must be live first. No table, column, policy or grant change.
  sql132: {
    "key": "sql132",
    "label": "SQL 132",
    "choice": "sql132-financial-totp-code-check-lockout",
    "production_pin_rel": "ops/deployment-guard/sql132-financial-totp-code-check-lockout-production-apply.json",
    "script": "sql132-financial-totp-code-check-lockout-production-apply",
    "prerequisites": [
      "public.financial_totp_enrollments",
      "public.financial_totp_mark_verified(uuid, bigint)",
      "auth.uid()",
      "role checksops",
      "column public.financial_totp_enrollments.application_user_id",
      "column public.financial_totp_enrollments.failed_attempts",
      "column public.financial_totp_enrollments.locked_until"
    ],
    "predecessors": [
      "sql130"
    ],
    "functions": [
      {
        "identity": "public.financial_totp_count_code_check(uuid)",
        "result": "TABLE(allowed boolean, failed_attempts integer, retry_after_seconds integer)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.financial_totp_enrollments"
    ]
  },
  // SQL 133 (owner 2026-10-30, "ok build the reset after SQL 131 and the lockout fix"): the teammate
  // reset of a financial TOTP enrollment. One new SECURITY DEFINER function,
  // financial_totp_admin_reset_enrollment(uuid, uuid), enforces the API's reset rules again (the caller is
  // auth.uid(), not the target, shares a tenant with the target through tenant_users, the target is not the
  // platform owner by identity_accounts / profiles email) and deletes the target's
  // financial_totp_enrollments row; cleared false when there is none. EXECUTE: checksops and the owner
  // (PUBLIC revoked). definer_writes lists the four relations the DEFINER function must reach past RLS as
  // their owner: the enrollment table it deletes from and the three it reads for the gate (a gate filtered
  // by RLS would refuse every reset or let one through on a partial view). No predecessor: it calls none of
  // SQL 130, 131 or 132's functions; it follows them by the order of work. No table, column, policy or
  // grant change.
  sql133: {
    "key": "sql133",
    "label": "SQL 133",
    "choice": "sql133-financial-totp-admin-reset-enrollment",
    "production_pin_rel": "ops/deployment-guard/sql133-financial-totp-admin-reset-enrollment-production-apply.json",
    "script": "sql133-financial-totp-admin-reset-enrollment-production-apply",
    "prerequisites": [
      "public.financial_totp_enrollments",
      "public.tenant_users",
      "public.identity_accounts",
      "public.profiles",
      "auth.uid()",
      "role checksops",
      "column public.financial_totp_enrollments.application_user_id",
      "column public.tenant_users.tenant_id",
      "column public.tenant_users.user_id",
      "column public.identity_accounts.application_user_id",
      "column public.identity_accounts.email",
      "column public.profiles.id",
      "column public.profiles.email"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.financial_totp_admin_reset_enrollment(uuid, uuid)",
        "result": "TABLE(cleared boolean)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.financial_totp_enrollments",
      "public.tenant_users",
      "public.identity_accounts",
      "public.profiles"
    ]
  },
  // SQL 134 (owner 2026-10-30: a monitored loss draft stays in Loss Draft to document escrow and
  // disbursements): the column grants the Loss Draft escrow and draw records need. UPDATE
  // (total_escrowed, draw_amount_requested, draw_stage, draw_amount_released, holdback_amount) on
  // public.loss_draft_tracking and INSERT (loss_draft_id, draw_number, amount_requested,
  // amount_released, release_date, released_at, status, notes, created_by) on
  // public.loss_draft_releases, for checksops and authenticated (SQL 50's roles for
  // loss_draft_tracking). Like SQL 92 and SQL 114 its fingerprint is each named column's ACL
  // (column_acl: pg_attribute.attacl, every grantee); any other live grant on those columns refuses
  // the pre-conditions (column_acl_replaceable), and the table ACLs, every other column (SQL 50's
  // escrow_status, check_received_date and updated_at grants among them) and the policies are in
  // the unrelated snapshot. GRANT of a held privilege is a no-op; all held is already_applied. No
  // predecessor, policy, function or trigger.
  sql134: {
    "key": "sql134",
    "label": "SQL 134",
    "choice": "sql134-loss-draft-escrow-write-grants",
    "production_pin_rel": "ops/deployment-guard/sql134-loss-draft-escrow-write-grants-production-apply.json",
    "script": "sql134-loss-draft-escrow-write-grants-production-apply",
    "prerequisites": [
      "public.loss_draft_tracking",
      "public.loss_draft_releases",
      "column public.loss_draft_tracking.total_escrowed",
      "column public.loss_draft_tracking.draw_amount_requested",
      "column public.loss_draft_tracking.draw_stage",
      "column public.loss_draft_tracking.draw_amount_released",
      "column public.loss_draft_tracking.holdback_amount",
      "column public.loss_draft_releases.loss_draft_id",
      "column public.loss_draft_releases.draw_number",
      "column public.loss_draft_releases.amount_requested",
      "column public.loss_draft_releases.amount_released",
      "column public.loss_draft_releases.release_date",
      "column public.loss_draft_releases.released_at",
      "column public.loss_draft_releases.status",
      "column public.loss_draft_releases.notes",
      "column public.loss_draft_releases.created_by",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [],
    "functions": [],
    "column_acl": [
      {
        "table": "public.loss_draft_tracking",
        "column": "total_escrowed",
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.loss_draft_tracking",
        "column": "draw_amount_requested",
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.loss_draft_tracking",
        "column": "draw_stage",
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.loss_draft_tracking",
        "column": "draw_amount_released",
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.loss_draft_tracking",
        "column": "holdback_amount",
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.loss_draft_releases",
        "column": "loss_draft_id",
        "acl": [
          "authenticated INSERT",
          "checksops INSERT"
        ]
      },
      {
        "table": "public.loss_draft_releases",
        "column": "draw_number",
        "acl": [
          "authenticated INSERT",
          "checksops INSERT"
        ]
      },
      {
        "table": "public.loss_draft_releases",
        "column": "amount_requested",
        "acl": [
          "authenticated INSERT",
          "checksops INSERT"
        ]
      },
      {
        "table": "public.loss_draft_releases",
        "column": "amount_released",
        "acl": [
          "authenticated INSERT",
          "checksops INSERT"
        ]
      },
      {
        "table": "public.loss_draft_releases",
        "column": "release_date",
        "acl": [
          "authenticated INSERT",
          "checksops INSERT"
        ]
      },
      {
        "table": "public.loss_draft_releases",
        "column": "released_at",
        "acl": [
          "authenticated INSERT",
          "checksops INSERT"
        ]
      },
      {
        "table": "public.loss_draft_releases",
        "column": "status",
        "acl": [
          "authenticated INSERT",
          "checksops INSERT"
        ]
      },
      {
        "table": "public.loss_draft_releases",
        "column": "notes",
        "acl": [
          "authenticated INSERT",
          "checksops INSERT"
        ]
      },
      {
        "table": "public.loss_draft_releases",
        "column": "created_by",
        "acl": [
          "authenticated INSERT",
          "checksops INSERT"
        ]
      }
    ],
    "altered_relations": [
      "public.loss_draft_tracking",
      "public.loss_draft_releases"
    ]
  },
  // SQL 135 (staging "Upload & Analyze" refused: /aws/lambda/checksops-staging-api 2026-10-31,
  // POST /staging/workflow/checks 403 "permission denied for table check_intake_items"): the column
  // INSERT the check create needs. handleCreateCheck (aws/functions/api/workflow.mjs) names id,
  // tenant_id, uploaded_by, status, check_stage, ocr_status, front_image_path, back_image_path,
  // ocr_needs_verification, carrier_name, check_number, payee_line, property_address, funds_type,
  // review_notes, payee_address, expiration_days, is_multi_payee, issue_date, amount and claim_id, and
  // for a cash-job check cash_job_id, check_source and cash_job_payment_class. The file grants INSERT on
  // those twenty-four columns to checksops and revokes their INSERT from authenticated (SQL 50 granted
  // twenty of them to both; SQL 51 revokes both where it is run), so both environments reach one state.
  // Like SQL 92, SQL 114 and SQL 134 its fingerprint is each named column's ACL (column_acl:
  // pg_attribute.attacl, every grantee): checksops INSERT on all twenty-four, plus SQL 89's checksops
  // UPDATE on the seventeen of them SQL 89 grants (the file does not touch UPDATE); authenticated INSERT
  // is the line the file revokes (as SQL 100 revokes SQL 50's authenticated UPDATE); any other live
  // grant on those columns refuses the pre-conditions (column_acl_replaceable). The table ACL
  // (production: checksops table-level INSERT), every other column and the policies are in the
  // unrelated snapshot. No predecessor, policy, function or trigger.
  sql135: {
    "key": "sql135",
    "label": "SQL 135",
    "choice": "sql135-check-create-insert-grant",
    "production_pin_rel": "ops/deployment-guard/sql135-check-create-insert-grant-production-apply.json",
    "script": "sql135-check-create-insert-grant-production-apply",
    "prerequisites": [
      "public.check_intake_items",
      "column public.check_intake_items.id",
      "column public.check_intake_items.tenant_id",
      "column public.check_intake_items.uploaded_by",
      "column public.check_intake_items.status",
      "column public.check_intake_items.check_stage",
      "column public.check_intake_items.ocr_status",
      "column public.check_intake_items.front_image_path",
      "column public.check_intake_items.back_image_path",
      "column public.check_intake_items.ocr_needs_verification",
      "column public.check_intake_items.carrier_name",
      "column public.check_intake_items.check_number",
      "column public.check_intake_items.payee_line",
      "column public.check_intake_items.property_address",
      "column public.check_intake_items.funds_type",
      "column public.check_intake_items.review_notes",
      "column public.check_intake_items.payee_address",
      "column public.check_intake_items.expiration_days",
      "column public.check_intake_items.is_multi_payee",
      "column public.check_intake_items.issue_date",
      "column public.check_intake_items.amount",
      "column public.check_intake_items.claim_id",
      "column public.check_intake_items.cash_job_id",
      "column public.check_intake_items.check_source",
      "column public.check_intake_items.cash_job_payment_class",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [],
    "functions": [],
    "column_acl": [
      {
        "table": "public.check_intake_items",
        "column": "id",
        "acl": [
          "checksops INSERT"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "tenant_id",
        "acl": [
          "checksops INSERT"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "uploaded_by",
        "acl": [
          "checksops INSERT"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "status",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "check_stage",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "ocr_status",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "front_image_path",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "back_image_path",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "ocr_needs_verification",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "carrier_name",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "check_number",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "payee_line",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "property_address",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "funds_type",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "review_notes",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "payee_address",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "expiration_days",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "is_multi_payee",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "issue_date",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "amount",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "claim_id",
        "acl": [
          "checksops INSERT"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "cash_job_id",
        "acl": [
          "checksops INSERT"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "check_source",
        "acl": [
          "checksops INSERT"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "cash_job_payment_class",
        "acl": [
          "checksops INSERT"
        ],
        "revokes": [
          "authenticated INSERT"
        ]
      }
    ],
    "altered_relations": [
      "public.check_intake_items"
    ]
  },
  // SQL 136 (security audit 2026-10-29 finding 14, step 2 of 2; owner decision 2026-10-31 (a), API first; owner
  // 2026-11-01, "Complete sql 138 and 136"): the 24 SQL 24 FOR ALL money tables get three RESTRICTIVE policies TO
  // authenticated each (INSERT WITH CHECK; UPDATE USING and WITH CHECK; DELETE USING), all calling the new
  // SECURITY INVOKER public.aws_money_write_allowed() (request.money_write, request.financial_execution, SQL 91's
  // onboarding and webhook GUCs). The permissive policies stay; SELECT is unchanged. No predecessor: SQL 91's two
  // GUC helpers are prerequisites. altered_relations: CREATE POLICY needs the table owner. extra_preconditions /
  // counts (read-only catalog counts, never rows): no money table FORCE RLS, every DEFINER writer of a money table
  // owned by a role that bypasses its RLS, no SECURITY INVOKER trigger function writing a money table (the
  // live-only tg_accrue_mortgage_ops_billing); money_invoker_function_writers is reported, not a stop. Must not be
  // applied anywhere before #1498's API is live there (ops/production-sql-136-apply.md).
  sql136: {
    "key": "sql136",
    "label": "SQL 136",
    "choice": "sql136-money-write-restrictive-policies",
    "production_pin_rel": "ops/deployment-guard/sql136-money-write-restrictive-policies-production-apply.json",
    "script": "sql136-money-write-restrictive-policies-production-apply",
    "prerequisites": [
      "public.ach_authorizations",
      "public.actum_transactions",
      "public.check_billing_events",
      "public.claim_check_payments",
      "public.disbursement_splits",
      "public.external_payment_recipients",
      "public.micro_deposit_verifications",
      "public.moov_invoice_customers",
      "public.moov_invoices",
      "public.payment_method_verifications",
      "public.payment_provider_methods",
      "public.payment_sweep_configs",
      "public.payment_transfer_groups",
      "public.payment_transfers",
      "public.payment_wallet_sub_ledgers",
      "public.payment_wallets",
      "public.payroll_runs",
      "public.stakeholder_limit_requests",
      "public.tenant_bank_accounts",
      "public.tenant_billing_accounts",
      "public.tenant_credit_balances",
      "public.tenant_credit_transactions",
      "public.tenant_maintenance_payments",
      "public.tenant_wallet_funding_settings",
      "public.aws_moov_onboarding_active()",
      "public.aws_moov_webhook_apply_active()",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [],
    "extra_preconditions": [
      "money_tables_not_forced_rls",
      "money_definer_writers_bypass_rls",
      "no_invoker_trigger_money_writers"
    ],
    "counts": {
      "money_tables_forced_rls": {
        "sql": "SELECT count(*)::int AS n FROM (SELECT c.oid, c.relname, c.relowner, c.relforcerowsecurity FROM pg_catalog.pg_class c WHERE c.oid = ANY (SELECT pg_catalog.to_regclass(t) FROM pg_catalog.unnest(ARRAY['public.ach_authorizations', 'public.actum_transactions', 'public.check_billing_events', 'public.claim_check_payments', 'public.disbursement_splits', 'public.external_payment_recipients', 'public.micro_deposit_verifications', 'public.moov_invoice_customers', 'public.moov_invoices', 'public.payment_method_verifications', 'public.payment_provider_methods', 'public.payment_sweep_configs', 'public.payment_transfer_groups', 'public.payment_transfers', 'public.payment_wallet_sub_ledgers', 'public.payment_wallets', 'public.payroll_runs', 'public.stakeholder_limit_requests', 'public.tenant_bank_accounts', 'public.tenant_billing_accounts', 'public.tenant_credit_balances', 'public.tenant_credit_transactions', 'public.tenant_maintenance_payments', 'public.tenant_wallet_funding_settings']::text[]) AS t)) m WHERE m.relforcerowsecurity"
      },
      "money_definer_writers_without_bypass": {
        "sql": "SELECT count(DISTINCT p.oid)::int AS n FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace ns ON ns.oid = p.pronamespace AND ns.nspname = 'public' JOIN pg_catalog.pg_roles o ON o.oid = p.proowner JOIN (SELECT c.oid, c.relname, c.relowner, c.relforcerowsecurity FROM pg_catalog.pg_class c WHERE c.oid = ANY (SELECT pg_catalog.to_regclass(t) FROM pg_catalog.unnest(ARRAY['public.ach_authorizations', 'public.actum_transactions', 'public.check_billing_events', 'public.claim_check_payments', 'public.disbursement_splits', 'public.external_payment_recipients', 'public.micro_deposit_verifications', 'public.moov_invoice_customers', 'public.moov_invoices', 'public.payment_method_verifications', 'public.payment_provider_methods', 'public.payment_sweep_configs', 'public.payment_transfer_groups', 'public.payment_transfers', 'public.payment_wallet_sub_ledgers', 'public.payment_wallets', 'public.payroll_runs', 'public.stakeholder_limit_requests', 'public.tenant_bank_accounts', 'public.tenant_billing_accounts', 'public.tenant_credit_balances', 'public.tenant_credit_transactions', 'public.tenant_maintenance_payments', 'public.tenant_wallet_funding_settings']::text[]) AS t)) m ON true WHERE p.prosecdef AND p.prosrc OPERATOR(pg_catalog.~*) ('\\m(insert\\s+into|update|delete\\s+from)\\s+(public\\.)?' || m.relname || '\\M') AND NOT (o.rolsuper OR o.rolbypassrls OR pg_catalog.pg_has_role(p.proowner, m.relowner, 'USAGE'))"
      },
      "money_invoker_trigger_writers": {
        "sql": "SELECT count(DISTINCT p.oid)::int AS n FROM pg_catalog.pg_proc p JOIN (SELECT c.oid, c.relname, c.relowner, c.relforcerowsecurity FROM pg_catalog.pg_class c WHERE c.oid = ANY (SELECT pg_catalog.to_regclass(t) FROM pg_catalog.unnest(ARRAY['public.ach_authorizations', 'public.actum_transactions', 'public.check_billing_events', 'public.claim_check_payments', 'public.disbursement_splits', 'public.external_payment_recipients', 'public.micro_deposit_verifications', 'public.moov_invoice_customers', 'public.moov_invoices', 'public.payment_method_verifications', 'public.payment_provider_methods', 'public.payment_sweep_configs', 'public.payment_transfer_groups', 'public.payment_transfers', 'public.payment_wallet_sub_ledgers', 'public.payment_wallets', 'public.payroll_runs', 'public.stakeholder_limit_requests', 'public.tenant_bank_accounts', 'public.tenant_billing_accounts', 'public.tenant_credit_balances', 'public.tenant_credit_transactions', 'public.tenant_maintenance_payments', 'public.tenant_wallet_funding_settings']::text[]) AS t)) m ON true WHERE NOT p.prosecdef AND p.prorettype = 'pg_catalog.trigger'::pg_catalog.regtype AND EXISTS (SELECT 1 FROM pg_catalog.pg_trigger tg WHERE tg.tgfoid = p.oid AND NOT tg.tgisinternal) AND p.prosrc OPERATOR(pg_catalog.~*) ('\\m(insert\\s+into|update|delete\\s+from)\\s+(public\\.)?' || m.relname || '\\M')"
      },
      "money_invoker_function_writers": {
        "sql": "SELECT count(DISTINCT p.oid)::int AS n FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace ns ON ns.oid = p.pronamespace AND ns.nspname = 'public' JOIN (SELECT c.oid, c.relname, c.relowner, c.relforcerowsecurity FROM pg_catalog.pg_class c WHERE c.oid = ANY (SELECT pg_catalog.to_regclass(t) FROM pg_catalog.unnest(ARRAY['public.ach_authorizations', 'public.actum_transactions', 'public.check_billing_events', 'public.claim_check_payments', 'public.disbursement_splits', 'public.external_payment_recipients', 'public.micro_deposit_verifications', 'public.moov_invoice_customers', 'public.moov_invoices', 'public.payment_method_verifications', 'public.payment_provider_methods', 'public.payment_sweep_configs', 'public.payment_transfer_groups', 'public.payment_transfers', 'public.payment_wallet_sub_ledgers', 'public.payment_wallets', 'public.payroll_runs', 'public.stakeholder_limit_requests', 'public.tenant_bank_accounts', 'public.tenant_billing_accounts', 'public.tenant_credit_balances', 'public.tenant_credit_transactions', 'public.tenant_maintenance_payments', 'public.tenant_wallet_funding_settings']::text[]) AS t)) m ON true WHERE NOT p.prosecdef AND p.prorettype <> 'pg_catalog.trigger'::pg_catalog.regtype AND p.prosrc OPERATOR(pg_catalog.~*) ('\\m(insert\\s+into|update|delete\\s+from)\\s+(public\\.)?' || m.relname || '\\M')"
      }
    },
    "functions": [
      {
        "identity": "public.aws_money_write_allowed()",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "policies": [
      {
        "table": "public.ach_authorizations",
        "name": "aws_money_write_gate_insert_ach_authorizations",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.ach_authorizations",
        "name": "aws_money_write_gate_update_ach_authorizations",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.ach_authorizations",
        "name": "aws_money_write_gate_delete_ach_authorizations",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.actum_transactions",
        "name": "aws_money_write_gate_insert_actum_transactions",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.actum_transactions",
        "name": "aws_money_write_gate_update_actum_transactions",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.actum_transactions",
        "name": "aws_money_write_gate_delete_actum_transactions",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.check_billing_events",
        "name": "aws_money_write_gate_insert_check_billing_events",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.check_billing_events",
        "name": "aws_money_write_gate_update_check_billing_events",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.check_billing_events",
        "name": "aws_money_write_gate_delete_check_billing_events",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.claim_check_payments",
        "name": "aws_money_write_gate_insert_claim_check_payments",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.claim_check_payments",
        "name": "aws_money_write_gate_update_claim_check_payments",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.claim_check_payments",
        "name": "aws_money_write_gate_delete_claim_check_payments",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.disbursement_splits",
        "name": "aws_money_write_gate_insert_disbursement_splits",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.disbursement_splits",
        "name": "aws_money_write_gate_update_disbursement_splits",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.disbursement_splits",
        "name": "aws_money_write_gate_delete_disbursement_splits",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.external_payment_recipients",
        "name": "aws_money_write_gate_insert_external_payment_recipients",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.external_payment_recipients",
        "name": "aws_money_write_gate_update_external_payment_recipients",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.external_payment_recipients",
        "name": "aws_money_write_gate_delete_external_payment_recipients",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.micro_deposit_verifications",
        "name": "aws_money_write_gate_insert_micro_deposit_verifications",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.micro_deposit_verifications",
        "name": "aws_money_write_gate_update_micro_deposit_verifications",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.micro_deposit_verifications",
        "name": "aws_money_write_gate_delete_micro_deposit_verifications",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.moov_invoice_customers",
        "name": "aws_money_write_gate_insert_moov_invoice_customers",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.moov_invoice_customers",
        "name": "aws_money_write_gate_update_moov_invoice_customers",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.moov_invoice_customers",
        "name": "aws_money_write_gate_delete_moov_invoice_customers",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.moov_invoices",
        "name": "aws_money_write_gate_insert_moov_invoices",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.moov_invoices",
        "name": "aws_money_write_gate_update_moov_invoices",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.moov_invoices",
        "name": "aws_money_write_gate_delete_moov_invoices",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.payment_method_verifications",
        "name": "aws_money_write_gate_insert_payment_method_verifications",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.payment_method_verifications",
        "name": "aws_money_write_gate_update_payment_method_verifications",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.payment_method_verifications",
        "name": "aws_money_write_gate_delete_payment_method_verifications",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.payment_provider_methods",
        "name": "aws_money_write_gate_insert_payment_provider_methods",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.payment_provider_methods",
        "name": "aws_money_write_gate_update_payment_provider_methods",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.payment_provider_methods",
        "name": "aws_money_write_gate_delete_payment_provider_methods",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.payment_sweep_configs",
        "name": "aws_money_write_gate_insert_payment_sweep_configs",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.payment_sweep_configs",
        "name": "aws_money_write_gate_update_payment_sweep_configs",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.payment_sweep_configs",
        "name": "aws_money_write_gate_delete_payment_sweep_configs",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.payment_transfer_groups",
        "name": "aws_money_write_gate_insert_payment_transfer_groups",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.payment_transfer_groups",
        "name": "aws_money_write_gate_update_payment_transfer_groups",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.payment_transfer_groups",
        "name": "aws_money_write_gate_delete_payment_transfer_groups",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.payment_transfers",
        "name": "aws_money_write_gate_insert_payment_transfers",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.payment_transfers",
        "name": "aws_money_write_gate_update_payment_transfers",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.payment_transfers",
        "name": "aws_money_write_gate_delete_payment_transfers",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.payment_wallet_sub_ledgers",
        "name": "aws_money_write_gate_insert_payment_wallet_sub_ledgers",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.payment_wallet_sub_ledgers",
        "name": "aws_money_write_gate_update_payment_wallet_sub_ledgers",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.payment_wallet_sub_ledgers",
        "name": "aws_money_write_gate_delete_payment_wallet_sub_ledgers",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.payment_wallets",
        "name": "aws_money_write_gate_insert_payment_wallets",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.payment_wallets",
        "name": "aws_money_write_gate_update_payment_wallets",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.payment_wallets",
        "name": "aws_money_write_gate_delete_payment_wallets",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.payroll_runs",
        "name": "aws_money_write_gate_insert_payroll_runs",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.payroll_runs",
        "name": "aws_money_write_gate_update_payroll_runs",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.payroll_runs",
        "name": "aws_money_write_gate_delete_payroll_runs",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.stakeholder_limit_requests",
        "name": "aws_money_write_gate_insert_stakeholder_limit_requests",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.stakeholder_limit_requests",
        "name": "aws_money_write_gate_update_stakeholder_limit_requests",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.stakeholder_limit_requests",
        "name": "aws_money_write_gate_delete_stakeholder_limit_requests",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.tenant_bank_accounts",
        "name": "aws_money_write_gate_insert_tenant_bank_accounts",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.tenant_bank_accounts",
        "name": "aws_money_write_gate_update_tenant_bank_accounts",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.tenant_bank_accounts",
        "name": "aws_money_write_gate_delete_tenant_bank_accounts",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.tenant_billing_accounts",
        "name": "aws_money_write_gate_insert_tenant_billing_accounts",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.tenant_billing_accounts",
        "name": "aws_money_write_gate_update_tenant_billing_accounts",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.tenant_billing_accounts",
        "name": "aws_money_write_gate_delete_tenant_billing_accounts",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.tenant_credit_balances",
        "name": "aws_money_write_gate_insert_tenant_credit_balances",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.tenant_credit_balances",
        "name": "aws_money_write_gate_update_tenant_credit_balances",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.tenant_credit_balances",
        "name": "aws_money_write_gate_delete_tenant_credit_balances",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.tenant_credit_transactions",
        "name": "aws_money_write_gate_insert_tenant_credit_transactions",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.tenant_credit_transactions",
        "name": "aws_money_write_gate_update_tenant_credit_transactions",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.tenant_credit_transactions",
        "name": "aws_money_write_gate_delete_tenant_credit_transactions",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.tenant_maintenance_payments",
        "name": "aws_money_write_gate_insert_tenant_maintenance_payments",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.tenant_maintenance_payments",
        "name": "aws_money_write_gate_update_tenant_maintenance_payments",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.tenant_maintenance_payments",
        "name": "aws_money_write_gate_delete_tenant_maintenance_payments",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      },
      {
        "table": "public.tenant_wallet_funding_settings",
        "name": "aws_money_write_gate_insert_tenant_wallet_funding_settings",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": null,
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.tenant_wallet_funding_settings",
        "name": "aws_money_write_gate_update_tenant_wallet_funding_settings",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": "public.aws_money_write_allowed()"
      },
      {
        "table": "public.tenant_wallet_funding_settings",
        "name": "aws_money_write_gate_delete_tenant_wallet_funding_settings",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": false,
        "qual": "public.aws_money_write_allowed()",
        "with_check": null
      }
    ],
    "altered_relations": [
      "public.ach_authorizations",
      "public.actum_transactions",
      "public.check_billing_events",
      "public.claim_check_payments",
      "public.disbursement_splits",
      "public.external_payment_recipients",
      "public.micro_deposit_verifications",
      "public.moov_invoice_customers",
      "public.moov_invoices",
      "public.payment_method_verifications",
      "public.payment_provider_methods",
      "public.payment_sweep_configs",
      "public.payment_transfer_groups",
      "public.payment_transfers",
      "public.payment_wallet_sub_ledgers",
      "public.payment_wallets",
      "public.payroll_runs",
      "public.stakeholder_limit_requests",
      "public.tenant_bank_accounts",
      "public.tenant_billing_accounts",
      "public.tenant_credit_balances",
      "public.tenant_credit_transactions",
      "public.tenant_maintenance_payments",
      "public.tenant_wallet_funding_settings"
    ]
  },
  // SQL 137 (security audit 2026-10-29, finding 15, database access only): is_platform_owner() decided
  // by the identity account only (the profiles.email branch removed; the same mailbox on the same
  // identity_accounts row, so today's owner is recognized as before), and UPDATE, DELETE and TRUNCATE
  // on public.identity_accounts revoked from PUBLIC, anon, authenticated and checksops (no API path
  // writes an email column; checksops only reads and inserts identity_accounts). The function keeps
  // its signature, result, language, volatility, SECURITY DEFINER and proconfig; EXECUTE for
  // checksops, authenticated and the owner (PUBLIC, anon and service_role revoked). The table's
  // fingerprint is those roles' UPDATE / DELETE / TRUNCATE lines, which must be none; every other
  // grant on it (SELECT, INSERT, the owner's) must stay as it was (other_table_privileges_unchanged),
  // as SQL 106. The file's own preconditions also require the unique lower(email) index and exactly
  // one active owner identity row with no owner-mailbox profile outside it. No predecessor.
  sql137: {
    "key": "sql137",
    "label": "SQL 137",
    "choice": "sql137-platform-owner-identity",
    "production_pin_rel": "ops/deployment-guard/sql137-platform-owner-identity-production-apply.json",
    "script": "sql137-platform-owner-identity-production-apply",
    "prerequisites": [
      "public.identity_accounts",
      "public.profiles",
      "public.identity_accounts_email_lower_key",
      "public.is_platform_owner()",
      "auth.uid()",
      "column public.identity_accounts.application_user_id",
      "column public.identity_accounts.email",
      "column public.identity_accounts.status",
      "column public.profiles.id",
      "column public.profiles.email",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.is_platform_owner()",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "table_privileges": [
      {
        "table": "public.identity_accounts",
        "grantees": [
          "PUBLIC",
          "anon",
          "authenticated",
          "checksops"
        ],
        "privileges": [
          "UPDATE",
          "DELETE",
          "TRUNCATE"
        ],
        "intended": []
      }
    ],
    "altered_relations": [
      "public.identity_accounts"
    ]
  },
  // SQL 138 (owner 2026-10-31, "Okay, let's do option A and fix it correctly for SQL 138"; security audit
  // 2026-10-29 finding 18): SQL 113's public link writer aws_public_payee_record(text, text, jsonb) replaced
  // with the same signature, attributes and EXECUTE ACL and SQL 113's body plus one check: once the payee is
  // verified (verified_at) every event returns already_verified and writes nothing, so a leaked setup link
  // can no longer swap a verified payee's bank. Predecessor and supersedes SQL 113 (as SQL 101 for SQL 90):
  // the function it replaces is SQL 113's, and after SQL 138 SQL 113 counts as applied only while every
  // other SQL 113 object still matches (staging pin superseded_intended_sha256.sql113). definer_writes the
  // two tables the DEFINER function writes. aws_public_payee_by_token and the other four SQL 113 functions
  // are not touched. No table, column, policy, grant or trigger.
  sql138: {
    "key": "sql138",
    "label": "SQL 138",
    "choice": "sql138-payee-setup-link-closed-after-verification",
    "production_pin_rel": "ops/deployment-guard/sql138-payee-setup-link-closed-after-verification-production-apply.json",
    "script": "sql138-payee-setup-link-closed-after-verification-production-apply",
    "prerequisites": [
      "public.external_payment_recipients",
      "public.payment_provider_methods",
      "public.aws_public_payee_record(text, text, jsonb)",
      "public.aws_public_payee_by_token(text)",
      "role checksops",
      "column public.external_payment_recipients.id",
      "column public.external_payment_recipients.tenant_id",
      "column public.external_payment_recipients.environment",
      "column public.external_payment_recipients.provider_account_id",
      "column public.external_payment_recipients.onboarding_status",
      "column public.external_payment_recipients.secure_token",
      "column public.external_payment_recipients.token_expires_at",
      "column public.external_payment_recipients.updated_at",
      "column public.external_payment_recipients.provider_bank_account_id",
      "column public.external_payment_recipients.provider_bank_name",
      "column public.external_payment_recipients.provider_last_four",
      "column public.external_payment_recipients.bank_linked_at",
      "column public.external_payment_recipients.tos_accepted_at",
      "column public.external_payment_recipients.identity_submitted_at",
      "column public.external_payment_recipients.bank_verified_at",
      "column public.external_payment_recipients.verified_at",
      "column public.external_payment_recipients.disconnected_at",
      "column public.external_payment_recipients.setup_attempts",
      "column public.payment_provider_methods.id",
      "column public.payment_provider_methods.tenant_id",
      "column public.payment_provider_methods.external_recipient_id",
      "column public.payment_provider_methods.provider",
      "column public.payment_provider_methods.environment",
      "column public.payment_provider_methods.provider_account_id",
      "column public.payment_provider_methods.provider_bank_account_id",
      "column public.payment_provider_methods.bank_name",
      "column public.payment_provider_methods.account_type",
      "column public.payment_provider_methods.last_four",
      "column public.payment_provider_methods.holder_name",
      "column public.payment_provider_methods.verification_status",
      "column public.payment_provider_methods.connection_status",
      "column public.payment_provider_methods.can_receive",
      "column public.payment_provider_methods.can_send",
      "column public.payment_provider_methods.connected_at",
      "column public.payment_provider_methods.disconnected_at",
      "column public.payment_provider_methods.updated_at"
    ],
    "predecessors": [
      "sql113"
    ],
    "supersedes": [
      "sql113"
    ],
    "functions": [
      {
        "identity": "public.aws_public_payee_record(text, text, jsonb)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.external_payment_recipients",
      "public.payment_provider_methods"
    ]
  },

  // SQL 139 (staging billing write diagnostic #1515, main 1e51f8d3): public.tenant_billing_accounts' authenticated
  // write policy aws_write_tenant_billing_accounts had a live condition (sha256-12 8c72ef93d1e5, text unknown) that
  // does not call aws_can_write_tenant, so a tenant member could not lock or update its own row (lock:0). The file
  // replaces it with the repository's SQL 24 policy, FOR ALL TO authenticated USING / WITH CHECK
  // (public.aws_can_write_tenant(tenant_id)), as SQL 39 did for tenant_maintenance_payments. The pre-state is the
  // live policy as a staging read-live records it (no derived pre-state: the drifted text is unknown). No predecessor.
  // altered_relations: DROP / CREATE POLICY need the table owner. extra_preconditions / counts (read-only catalog
  // counts, never rows): the table is an RLS-enabled ordinary table, the write policy is PERMISSIVE FOR ALL, and the
  // live-only machine policy aws_write_tenant_billing_accounts_job is PERMISSIVE FOR ALL TO exactly {checksops} with
  // USING and WITH CHECK aws_monthly_billing_job() (the file raises sql139_* otherwise). The SELECT policies, the
  // _job policies and SQL 136's RESTRICTIVE aws_money_write_gate_*_tenant_billing_accounts are not touched (the
  // unrelated snapshot holds them). No function, table, column, grant or trigger.
  sql139: {
    "key": "sql139",
    "label": "SQL 139",
    "choice": "sql139-tenant-billing-accounts-write-policy-reconcile",
    "production_pin_rel": "ops/deployment-guard/sql139-tenant-billing-accounts-write-policy-reconcile-production-apply.json",
    "script": "sql139-tenant-billing-accounts-write-policy-reconcile-production-apply",
    "prerequisites": [
      "public.tenant_billing_accounts",
      "column public.tenant_billing_accounts.tenant_id",
      "public.aws_can_write_tenant(uuid)",
      "public.aws_monthly_billing_job()",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [],
    "extra_preconditions": [
      "billing_table_rls_enabled",
      "billing_write_policy_permissive_all",
      "billing_job_policy_intact"
    ],
    "counts": {
      "billing_table_rls_enabled": {
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('public.tenant_billing_accounts') AND c.relkind = 'r' AND c.relrowsecurity"
      },
      "billing_write_policy_permissive_all": {
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_policy pol WHERE pol.polrelid = pg_catalog.to_regclass('public.tenant_billing_accounts') AND pol.polname = 'aws_write_tenant_billing_accounts' AND pol.polpermissive AND pol.polcmd = '*'"
      },
      "billing_job_policy_intact": {
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_policy pol WHERE pol.polrelid = pg_catalog.to_regclass('public.tenant_billing_accounts') AND pol.polname = 'aws_write_tenant_billing_accounts_job' AND pol.polpermissive AND pol.polcmd = '*' AND pol.polroles = ARRAY(SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'checksops') AND pg_catalog.pg_get_expr(pol.polqual, pol.polrelid) = ANY (ARRAY['aws_monthly_billing_job()', '(aws_monthly_billing_job())', 'public.aws_monthly_billing_job()', '(public.aws_monthly_billing_job())']::text[]) AND pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid) = ANY (ARRAY['aws_monthly_billing_job()', '(aws_monthly_billing_job())', 'public.aws_monthly_billing_job()', '(public.aws_monthly_billing_job())']::text[])"
      }
    },
    "functions": [],
    "policies": [
      {
        "table": "public.tenant_billing_accounts",
        "name": "aws_write_tenant_billing_accounts",
        "cmd": "ALL",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_can_write_tenant(tenant_id)",
        "with_check": "public.aws_can_write_tenant(tenant_id)"
      }
    ],
    "altered_relations": [
      "public.tenant_billing_accounts"
    ]
  },
  // SQL 140 (staging WalletOps automatic funding save refused: /aws/lambda/checksops-staging-api 2026-11-02
  // 12:31:40Z, POST /staging/functions/v1/save-tenant-wallet-funding-settings 403 "permission denied for table
  // tenant_wallet_funding_settings"): the column INSERT and UPDATE the save needs. saveTenantWalletFundingSettings
  // (aws/functions/api/tenant-settings-handlers.mjs, #1524) upserts tenant_id, auto_funding_enabled,
  // funding_bank_account_id, funding_payment_method_id, funding_strategy, target_wallet_balance_cents,
  // maximum_single_pull_cents, maximum_daily_pull_cents, require_payment_approval, authorization_accepted_at,
  // authorization_accepted_by and authorization_version, and on conflict updates the same (not tenant_id) plus
  // updated_at. The restored AWS databases gave checksops SELECT only; no repository migration grants a write on
  // this table. The file grants INSERT on the twelve and UPDATE on the twelve to checksops. Like SQL 92, SQL 114,
  // SQL 134 and SQL 135 its fingerprint is each named column's ACL (column_acl: pg_attribute.attacl, every
  // grantee); any other live grant on those thirteen columns refuses the pre-conditions (column_acl_replaceable).
  // The table ACL, every other column, the RLS flag and the policies (SQL 24's write policy, the SELECT policy and
  // SQL 136's gates) are in the unrelated snapshot. No predecessor, policy, function or trigger.
  sql140: {
    "key": "sql140",
    "label": "SQL 140",
    "choice": "sql140-wallet-funding-settings-write-grants",
    "production_pin_rel": "ops/deployment-guard/sql140-wallet-funding-settings-write-grants-production-apply.json",
    "script": "sql140-wallet-funding-settings-write-grants-production-apply",
    "prerequisites": [
      "public.tenant_wallet_funding_settings",
      "column public.tenant_wallet_funding_settings.tenant_id",
      "column public.tenant_wallet_funding_settings.auto_funding_enabled",
      "column public.tenant_wallet_funding_settings.funding_bank_account_id",
      "column public.tenant_wallet_funding_settings.funding_payment_method_id",
      "column public.tenant_wallet_funding_settings.funding_strategy",
      "column public.tenant_wallet_funding_settings.target_wallet_balance_cents",
      "column public.tenant_wallet_funding_settings.maximum_single_pull_cents",
      "column public.tenant_wallet_funding_settings.maximum_daily_pull_cents",
      "column public.tenant_wallet_funding_settings.require_payment_approval",
      "column public.tenant_wallet_funding_settings.authorization_accepted_at",
      "column public.tenant_wallet_funding_settings.authorization_accepted_by",
      "column public.tenant_wallet_funding_settings.authorization_version",
      "column public.tenant_wallet_funding_settings.updated_at",
      "role checksops"
    ],
    "predecessors": [],
    "functions": [],
    "column_acl": [
      {
        "table": "public.tenant_wallet_funding_settings",
        "column": "tenant_id",
        "acl": [
          "checksops INSERT"
        ]
      },
      {
        "table": "public.tenant_wallet_funding_settings",
        "column": "auto_funding_enabled",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.tenant_wallet_funding_settings",
        "column": "funding_bank_account_id",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.tenant_wallet_funding_settings",
        "column": "funding_payment_method_id",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.tenant_wallet_funding_settings",
        "column": "funding_strategy",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.tenant_wallet_funding_settings",
        "column": "target_wallet_balance_cents",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.tenant_wallet_funding_settings",
        "column": "maximum_single_pull_cents",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.tenant_wallet_funding_settings",
        "column": "maximum_daily_pull_cents",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.tenant_wallet_funding_settings",
        "column": "require_payment_approval",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.tenant_wallet_funding_settings",
        "column": "authorization_accepted_at",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.tenant_wallet_funding_settings",
        "column": "authorization_accepted_by",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.tenant_wallet_funding_settings",
        "column": "authorization_version",
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.tenant_wallet_funding_settings",
        "column": "updated_at",
        "acl": [
          "checksops UPDATE"
        ]
      }
    ],
    "altered_relations": [
      "public.tenant_wallet_funding_settings"
    ]
  },

  // SQL 141 (owner decision 2026-11-03: permanent vendors; a tenant adds a vendor as a payee by its Partner Code,
  // with no partnership and nothing shared): two new tables and three SECURITY DEFINER functions. Creates
  // public.vendor_tenants (one row per vendor organization) and public.tenant_vendor_payees (one row per tenant ->
  // vendor payee link; one live link per pair, partial unique index), each RLS on, not forced, one SELECT policy TO
  // authenticated (the organization's members via aws_user_tenant_ids() or the platform owner), and table ACL
  // exactly SELECT for checksops and authenticated (every other non-owner grant revoked, the default privileges of
  // a new table included: the cause of SQL 117's staging rollback). The functions aws_vendor_payee_add(uuid, text),
  // aws_vendor_payee_remove(uuid, uuid) and aws_platform_owner_set_tenant_vendor(uuid, boolean) (VOLATILE,
  // search_path public, row_security off; EXECUTE checksops and the owner) write only the two tables the file
  // creates, which the login owns. definer_writes lists the two existing relations the file's own
  // sql141_definer_cannot_read check names (the add function reads tenants and tenant_partner_code_aliases past
  // RLS), as SQL 133 lists the relations its DEFINER gate reads; the new tables cannot be listed (absent in the
  // pre-state). public.tenants and every existing object are unchanged (no altered_relations). No predecessor.
  sql141: {
    "key": "sql141",
    "label": "SQL 141",
    "choice": "sql141-permanent-vendor-payees",
    "production_pin_rel": "ops/deployment-guard/sql141-permanent-vendor-payees-production-apply.json",
    "script": "sql141-permanent-vendor-payees-production-apply",
    "prerequisites": [
      "public.tenants",
      "public.tenant_users",
      "public.tenant_partner_code_aliases",
      "auth.uid()",
      "public.aws_user_tenant_ids()",
      "public.is_platform_owner()",
      "role checksops",
      "role authenticated",
      "column public.tenants.id",
      "column public.tenants.name",
      "column public.tenants.partner_code",
      "column public.tenants.subscription_status",
      "column public.tenant_users.tenant_id",
      "column public.tenant_users.user_id",
      "column public.tenant_partner_code_aliases.tenant_id",
      "column public.tenant_partner_code_aliases.code"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_vendor_payee_add(uuid, text)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"]
      },
      {
        "identity": "public.aws_vendor_payee_remove(uuid, uuid)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"]
      },
      {
        "identity": "public.aws_platform_owner_set_tenant_vendor(uuid, boolean)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"]
      }
    ],
    "policies": [
      {
        "table": "public.vendor_tenants",
        "name": "aws_select_vendor_tenants",
        "cmd": "SELECT",
        "roles": ["authenticated"],
        "permissive": true,
        "qual": "((tenant_id IN ( SELECT public.aws_user_tenant_ids() AS aws_user_tenant_ids)) OR public.is_platform_owner())",
        "with_check": null
      },
      {
        "table": "public.tenant_vendor_payees",
        "name": "aws_select_tenant_vendor_payees",
        "cmd": "SELECT",
        "roles": ["authenticated"],
        "permissive": true,
        "qual": "((tenant_id IN ( SELECT public.aws_user_tenant_ids() AS aws_user_tenant_ids)) OR public.is_platform_owner())",
        "with_check": null
      }
    ],
    "tables": [
      {
        "name": "public.vendor_tenants",
        "rls": true,
        "forced": false,
        "columns": [
          ["tenant_id", "uuid", true, null],
          ["created_at", "timestamp with time zone", true, "now()"],
          ["created_by", "uuid", false, null]
        ],
        "constraints": [
          ["vendor_tenants_pkey", "PRIMARY KEY (tenant_id)"],
          ["vendor_tenants_tenant_id_fkey", "FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE"]
        ],
        "indexes": [
          ["vendor_tenants_pkey", "CREATE UNIQUE INDEX vendor_tenants_pkey ON public.vendor_tenants USING btree (tenant_id)"]
        ],
        "acl": ["authenticated SELECT", "checksops SELECT"]
      },
      {
        "name": "public.tenant_vendor_payees",
        "rls": true,
        "forced": false,
        "columns": [
          ["id", "uuid", true, "gen_random_uuid()"],
          ["tenant_id", "uuid", true, null],
          ["vendor_tenant_id", "uuid", true, null],
          ["partner_code_used", "text", false, null],
          ["added_by", "uuid", false, null],
          ["created_at", "timestamp with time zone", true, "now()"],
          ["removed_at", "timestamp with time zone", false, null],
          ["removed_by", "uuid", false, null]
        ],
        "constraints": [
          ["tenant_vendor_payees_not_self", "CHECK ((tenant_id <> vendor_tenant_id))"],
          ["tenant_vendor_payees_pkey", "PRIMARY KEY (id)"],
          ["tenant_vendor_payees_tenant_id_fkey", "FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE"],
          ["tenant_vendor_payees_vendor_tenant_id_fkey", "FOREIGN KEY (vendor_tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE"]
        ],
        "indexes": [
          ["tenant_vendor_payees_live_pair_key", "CREATE UNIQUE INDEX tenant_vendor_payees_live_pair_key ON public.tenant_vendor_payees USING btree (tenant_id, vendor_tenant_id) WHERE (removed_at IS NULL)"],
          ["tenant_vendor_payees_pkey", "CREATE UNIQUE INDEX tenant_vendor_payees_pkey ON public.tenant_vendor_payees USING btree (id)"],
          ["tenant_vendor_payees_vendor_idx", "CREATE INDEX tenant_vendor_payees_vendor_idx ON public.tenant_vendor_payees USING btree (vendor_tenant_id)"]
        ],
        "acl": ["authenticated SELECT", "checksops SELECT"]
      }
    ],
    "definer_writes": [
      "public.tenants",
      "public.tenant_partner_code_aliases"
    ]
  },

  // SQL 142 (owner decision 2026-11-04, "Option 2"): tenant admins may add and edit the shared mortgage company
  // directory. public.mortgage_companies' only write policy (aws/rls/sql/24_complete_write_policies.sql,
  // aws_write_mortgage_companies FOR ALL TO authenticated, aws_is_authenticated() AND aws_is_cross_tenant_reader())
  // admits the platform owner alone, so a tenant admin's add or edit from Manager or a Loss Draft check answered
  // rls_denied (production API log 2026-11-04T20:28:16Z; read-only production lookups SSM da2687b5 and f90ee490).
  // The file adds two PERMISSIVE policies TO authenticated on public.aws_is_tenant_manager_admin() (the platform
  // owner, a user_roles admin or a tenant_users owner/admin): aws_insert_mortgage_companies_tenant_admin FOR INSERT
  // WITH CHECK (admin AND is_active) and aws_update_mortgage_companies_tenant_admin FOR UPDATE USING / WITH CHECK
  // (admin AND is_active). Deactivating, reactivating and deleting stay platform-owner only: the owner policy is not
  // changed (it is in the unrelated snapshot) and must be intact before any apply. The pre-state is derivable (the
  // two policies absent). No predecessor. altered_relations: CREATE POLICY needs the table owner. extra_preconditions
  // / counts (read-only catalog counts, never rows; each exactly 1): RLS enabled on the ordinary table, is_active a
  // boolean column, the owner policy in its exact form, and no policy on the table other than the SELECT policy, the
  // owner policy and this file's two (the file raises sql142_* otherwise). No function, table, column, grant or trigger.
  sql142: {
    "key": "sql142",
    "label": "SQL 142",
    "choice": "sql142-mortgage-companies-tenant-admin-write",
    "production_pin_rel": "ops/deployment-guard/sql142-mortgage-companies-tenant-admin-write-production-apply.json",
    "script": "sql142-mortgage-companies-tenant-admin-write-production-apply",
    "prerequisites": [
      "public.mortgage_companies",
      "column public.mortgage_companies.is_active",
      "public.aws_is_tenant_manager_admin()",
      "public.aws_is_authenticated()",
      "public.aws_is_cross_tenant_reader()",
      "role authenticated"
    ],
    "predecessors": [],
    "extra_preconditions": [
      "mortgage_companies_rls_enabled",
      "mortgage_companies_is_active_boolean",
      "mortgage_companies_owner_policy_intact",
      "mortgage_companies_no_unexpected_policy"
    ],
    "counts": {
      "mortgage_companies_rls_enabled": {
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('public.mortgage_companies') AND c.relkind = 'r' AND c.relrowsecurity"
      },
      "mortgage_companies_is_active_boolean": {
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_attribute a WHERE a.attrelid = pg_catalog.to_regclass('public.mortgage_companies') AND a.attname = 'is_active' AND NOT a.attisdropped AND a.atttypid = 'pg_catalog.bool'::pg_catalog.regtype"
      },
      "mortgage_companies_owner_policy_intact": {
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_policy pol WHERE pol.polrelid = pg_catalog.to_regclass('public.mortgage_companies') AND pol.polname = 'aws_write_mortgage_companies' AND pol.polpermissive AND pol.polcmd = '*' AND pol.polroles = ARRAY(SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'authenticated') AND pg_catalog.pg_get_expr(pol.polqual, pol.polrelid) = ANY (ARRAY['(aws_is_authenticated() AND aws_is_cross_tenant_reader())', '(public.aws_is_authenticated() AND public.aws_is_cross_tenant_reader())']::text[]) AND pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid) = ANY (ARRAY['(aws_is_authenticated() AND aws_is_cross_tenant_reader())', '(public.aws_is_authenticated() AND public.aws_is_cross_tenant_reader())']::text[])"
      },
      "mortgage_companies_no_unexpected_policy": {
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('public.mortgage_companies') AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy pol WHERE pol.polrelid = c.oid AND pol.polname NOT IN ('aws_select_mortgage_companies', 'aws_write_mortgage_companies', 'aws_insert_mortgage_companies_tenant_admin', 'aws_update_mortgage_companies_tenant_admin'))"
      }
    },
    "functions": [],
    "policies": [
      {
        "table": "public.mortgage_companies",
        "name": "aws_insert_mortgage_companies_tenant_admin",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": null,
        "with_check": "(public.aws_is_tenant_manager_admin() AND is_active)"
      },
      {
        "table": "public.mortgage_companies",
        "name": "aws_update_mortgage_companies_tenant_admin",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_is_tenant_manager_admin() AND is_active)",
        "with_check": "(public.aws_is_tenant_manager_admin() AND is_active)"
      }
    ],
    "altered_relations": [
      "public.mortgage_companies"
    ]
  },

  // SQL 143 (owner decisions 2026-11-05: "Remove should delete it. It can always be added again later, anyone can do
  // this, mortgage agents should be able to share and edit list", then "1" = delete only when unused): any member of
  // any tenant or an active mortgage desk agent may add, edit and delete active rows of the shared mortgage company
  // directory, and a company is deleted (or its id changed) only while no claim, loss draft or check case uses it.
  // Two functions: public.aws_can_edit_mortgage_company_directory() (SECURITY DEFINER sql helper, EXECUTE
  // authenticated, checksops and the owner) and the trigger function public.aws_mortgage_company_in_use_guard()
  // (SECURITY DEFINER, row_security off, EXECUTE the owner only); the BEFORE DELETE OR UPDATE OF id row trigger
  // aws_mortgage_company_in_use_guard; three PERMISSIVE policies TO authenticated on the helper AND is_active
  // (aws_insert / aws_update / aws_delete_mortgage_companies_member); SQL 142's two tenant-admin policies dropped.
  // Predecessor and supersedes SQL 142 (the file requires SQL 142's two policies in their exact form and replaces
  // them): after SQL 143, SQL 142 counts as applied while SQL 143 is. No superseded_intended_sha256 is pinned: SQL
  // 142 has no object SQL 143 keeps (its fingerprint after SQL 143 is its own pre-state, both policies absent).
  // altered_relations: CREATE POLICY and CREATE TRIGGER need the table owner. extra_preconditions / counts
  // (read-only catalog counts, never rows; each exactly 1, null fails closed) mirror the file's preconditions: RLS
  // enabled on the ordinary table, a uuid id and a boolean is_active, the three referencing tables with a uuid
  // mortgage_company_id, the owner policy intact, SQL 142's two policies in SQL 142's form (or, on a re-run, absent
  // with this file's three present), no other policy, and the login (the guard's owner) reading the three referencing
  // tables past row level security (owner without FORCE, or superuser / BYPASSRLS, with SELECT): the file's verify
  // raises sql143_guard_cannot_see_all_rows otherwise. No table, column, grant or row changes.
  sql143: {
    "key": "sql143",
    "label": "SQL 143",
    "choice": "sql143-mortgage-companies-member-delete-unused",
    "production_pin_rel": "ops/deployment-guard/sql143-mortgage-companies-member-delete-unused-production-apply.json",
    "script": "sql143-mortgage-companies-member-delete-unused-production-apply",
    "prerequisites": [
      "public.mortgage_companies",
      "column public.mortgage_companies.id",
      "column public.mortgage_companies.is_active",
      "public.claims",
      "column public.claims.mortgage_company_id",
      "public.loss_draft_tracking",
      "column public.loss_draft_tracking.mortgage_company_id",
      "public.check_cases",
      "column public.check_cases.mortgage_company_id",
      "public.aws_is_authenticated()",
      "public.aws_is_cross_tenant_reader()",
      "public.aws_has_any_tenant_membership()",
      "public.aws_is_active_mortgage_agent(uuid)",
      "auth.uid()",
      "role authenticated",
      "role checksops"
    ],
    "predecessors": [
      "sql142"
    ],
    "supersedes": [
      "sql142"
    ],
    "extra_preconditions": [
      "mortgage_companies_rls_enabled",
      "mortgage_companies_id_uuid_is_active_boolean",
      "mortgage_company_references_uuid",
      "mortgage_companies_owner_policy_intact",
      "mortgage_companies_sql142_policies_replaceable",
      "mortgage_companies_no_unexpected_policy",
      "mortgage_company_references_readable_by_login"
    ],
    "counts": {
      "mortgage_companies_rls_enabled": {
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('public.mortgage_companies') AND c.relkind = 'r' AND c.relrowsecurity"
      },
      "mortgage_companies_id_uuid_is_active_boolean": {
        "sql": "SELECT (count(*) = 2)::int AS n FROM pg_catalog.pg_attribute a WHERE a.attrelid = pg_catalog.to_regclass('public.mortgage_companies') AND NOT a.attisdropped AND ((a.attname = 'id' AND a.atttypid = 'pg_catalog.uuid'::pg_catalog.regtype) OR (a.attname = 'is_active' AND a.atttypid = 'pg_catalog.bool'::pg_catalog.regtype))"
      },
      "mortgage_company_references_uuid": {
        "sql": "SELECT (count(*) = 3)::int AS n FROM pg_catalog.pg_class c JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attname = 'mortgage_company_id' AND NOT a.attisdropped AND a.atttypid = 'pg_catalog.uuid'::pg_catalog.regtype WHERE c.relkind = 'r' AND c.oid IN (pg_catalog.to_regclass('public.claims'), pg_catalog.to_regclass('public.loss_draft_tracking'), pg_catalog.to_regclass('public.check_cases'))"
      },
      "mortgage_companies_owner_policy_intact": {
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_policy pol WHERE pol.polrelid = pg_catalog.to_regclass('public.mortgage_companies') AND pol.polname = 'aws_write_mortgage_companies' AND pol.polpermissive AND pol.polcmd = '*' AND pol.polroles = ARRAY(SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'authenticated') AND pg_catalog.pg_get_expr(pol.polqual, pol.polrelid) = ANY (ARRAY['(aws_is_authenticated() AND aws_is_cross_tenant_reader())', '(public.aws_is_authenticated() AND public.aws_is_cross_tenant_reader())']::text[]) AND pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid) = ANY (ARRAY['(aws_is_authenticated() AND aws_is_cross_tenant_reader())', '(public.aws_is_authenticated() AND public.aws_is_cross_tenant_reader())']::text[])"
      },
      "mortgage_companies_sql142_policies_replaceable": {
        "sql": "WITH f AS (SELECT ARRAY['(aws_is_tenant_manager_admin() AND is_active)', '(public.aws_is_tenant_manager_admin() AND is_active)']::text[] AS forms), p AS (SELECT pol.polname, pol.polpermissive, pol.polcmd, pol.polroles, pg_catalog.pg_get_expr(pol.polqual, pol.polrelid) AS q, pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid) AS w FROM pg_catalog.pg_policy pol WHERE pol.polrelid = pg_catalog.to_regclass('public.mortgage_companies')), r AS (SELECT ARRAY(SELECT x.oid FROM pg_catalog.pg_roles x WHERE x.rolname = 'authenticated') AS roles) SELECT (((SELECT count(*) FROM p, f, r WHERE p.polname = 'aws_insert_mortgage_companies_tenant_admin' AND p.polpermissive AND p.polcmd = 'a' AND p.polroles = r.roles AND p.q IS NULL AND p.w = ANY (f.forms)) = 1 AND (SELECT count(*) FROM p, f, r WHERE p.polname = 'aws_update_mortgage_companies_tenant_admin' AND p.polpermissive AND p.polcmd = 'w' AND p.polroles = r.roles AND p.q = ANY (f.forms) AND p.w = ANY (f.forms)) = 1 AND (SELECT count(*) FROM p WHERE p.polname IN ('aws_insert_mortgage_companies_tenant_admin', 'aws_update_mortgage_companies_tenant_admin')) = 2) OR ((SELECT count(*) FROM p WHERE p.polname IN ('aws_insert_mortgage_companies_tenant_admin', 'aws_update_mortgage_companies_tenant_admin')) = 0 AND (SELECT count(*) FROM p WHERE p.polname IN ('aws_insert_mortgage_companies_member', 'aws_update_mortgage_companies_member', 'aws_delete_mortgage_companies_member')) = 3))::int AS n"
      },
      "mortgage_companies_no_unexpected_policy": {
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('public.mortgage_companies') AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy pol WHERE pol.polrelid = c.oid AND pol.polname NOT IN ('aws_select_mortgage_companies', 'aws_write_mortgage_companies', 'aws_insert_mortgage_companies_tenant_admin', 'aws_update_mortgage_companies_tenant_admin', 'aws_insert_mortgage_companies_member', 'aws_update_mortgage_companies_member', 'aws_delete_mortgage_companies_member'))"
      },
      "mortgage_company_references_readable_by_login": {
        "sql": "SELECT (count(*) = 3)::int AS n FROM pg_catalog.pg_class c JOIN pg_catalog.pg_roles l ON l.rolname = current_user WHERE c.oid IN (pg_catalog.to_regclass('public.claims'), pg_catalog.to_regclass('public.loss_draft_tracking'), pg_catalog.to_regclass('public.check_cases')) AND pg_catalog.has_table_privilege(l.oid, c.oid, 'SELECT') AND ((c.relowner = l.oid AND NOT c.relforcerowsecurity) OR l.rolsuper OR l.rolbypassrls)"
      }
    },
    "functions": [
      {
        "identity": "public.aws_can_edit_mortgage_company_directory()",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_mortgage_company_in_use_guard()",
        "acl": [
          "owner EXECUTE"
        ]
      }
    ],
    "policies": [
      {
        "table": "public.mortgage_companies",
        "name": "aws_insert_mortgage_companies_member",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": null,
        "with_check": "(public.aws_can_edit_mortgage_company_directory() AND is_active)"
      },
      {
        "table": "public.mortgage_companies",
        "name": "aws_update_mortgage_companies_member",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_can_edit_mortgage_company_directory() AND is_active)",
        "with_check": "(public.aws_can_edit_mortgage_company_directory() AND is_active)"
      },
      {
        "table": "public.mortgage_companies",
        "name": "aws_delete_mortgage_companies_member",
        "cmd": "DELETE",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_can_edit_mortgage_company_directory() AND is_active)",
        "with_check": null
      }
    ],
    "dropped_policies": [
      {
        "table": "public.mortgage_companies",
        "name": "aws_insert_mortgage_companies_tenant_admin"
      },
      {
        "table": "public.mortgage_companies",
        "name": "aws_update_mortgage_companies_tenant_admin"
      }
    ],
    "triggers": [
      {
        "table": "public.mortgage_companies",
        "name": "aws_mortgage_company_in_use_guard",
        "def": "CREATE TRIGGER aws_mortgage_company_in_use_guard BEFORE DELETE OR UPDATE OF id ON public.mortgage_companies FOR EACH ROW EXECUTE FUNCTION public.aws_mortgage_company_in_use_guard()"
      }
    ],
    "altered_relations": [
      "public.mortgage_companies"
    ]
  },

  // SQL 144 (owner 2026-11-06: "yes build it, include partner payments as income not tax"): an organization
  // reads the payments other organizations sent into its wallet. A send writes its payment_transfers legs under
  // the sender's tenant_id with destination_tenant_id = the partner it pays, and aws_select_payment_transfers
  // lets a member read only its own tenant_id, so the recipient saw them nowhere. One new SECURITY DEFINER read,
  // public.get_tenant_incoming_transfers(uuid) (plpgsql, STABLE, search_path public, pg_temp): caller gate
  // aws_can_access_tenant(_tenant_id) (42501 otherwise); rows destination_tenant_id = _tenant_id, another
  // sender, leg_role send_wallet / send_bank, status submitted / pending / processing / completed / returned;
  // narrow columns (never provider_metadata or payment method ids); check and claim context only for a check
  // the sender shares with _tenant_id (active shared_checks row) or for the platform owner. EXECUTE checksops
  // and the owner (PUBLIC, anon, authenticated and service_role revoked, as SQL 126). definer_writes lists the
  // five relations the DEFINER function must reach past RLS as their owner (a read filtered by RLS would show
  // the recipient nothing). No predecessor. No table, column, policy, grant, trigger or row change.
  sql144: {
    "key": "sql144",
    "label": "SQL 144",
    "choice": "sql144-tenant-incoming-transfers",
    "production_pin_rel": "ops/deployment-guard/sql144-tenant-incoming-transfers-production-apply.json",
    "script": "sql144-tenant-incoming-transfers-production-apply",
    "prerequisites": [
      "public.payment_transfers",
      "public.tenants",
      "public.shared_checks",
      "public.check_intake_items",
      "public.claims",
      "public.aws_can_access_tenant(uuid)",
      "public.is_platform_owner()",
      "role checksops",
      "column public.payment_transfers.id",
      "column public.payment_transfers.tenant_id",
      "column public.payment_transfers.destination_tenant_id",
      "column public.payment_transfers.leg_role",
      "column public.payment_transfers.status",
      "column public.payment_transfers.amount_cents",
      "column public.payment_transfers.speed",
      "column public.payment_transfers.environment",
      "column public.payment_transfers.check_id",
      "column public.payment_transfers.created_at",
      "column public.payment_transfers.submitted_at",
      "column public.payment_transfers.completed_at",
      "column public.tenants.id",
      "column public.tenants.name",
      "column public.shared_checks.check_id",
      "column public.shared_checks.source_tenant_id",
      "column public.shared_checks.target_tenant_id",
      "column public.shared_checks.revoked_at",
      "column public.check_intake_items.id",
      "column public.check_intake_items.check_number",
      "column public.check_intake_items.carrier_name",
      "column public.check_intake_items.property_address",
      "column public.check_intake_items.funds_type",
      "column public.check_intake_items.amount",
      "column public.check_intake_items.claim_id",
      "column public.check_intake_items.detected_claim_number",
      "column public.check_intake_items.payee_line",
      "column public.claims.id",
      "column public.claims.claim_number",
      "column public.claims.policyholder_name"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.get_tenant_incoming_transfers(uuid)",
        "result": "TABLE(id uuid, amount_cents bigint, status text, speed text, environment text, leg_role text, created_at timestamp with time zone, submitted_at timestamp with time zone, completed_at timestamp with time zone, check_id uuid, sender_tenant_id uuid, sender_name text, check_number text, carrier_name text, property_address text, funds_type text, check_amount numeric, claim_id uuid, detected_claim_number text, payee_line text, claim_number text, policyholder_name text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.payment_transfers",
      "public.tenants",
      "public.shared_checks",
      "public.check_intake_items",
      "public.claims"
    ]
  },

  // SQL 145 (owner 2026-11-07: "build the fee leg fix"): the platform owner's fee collection records its
  // payment_transfers leg. Since SQL 90 no permissive INSERT policy on payment_transfers admits the platform owner
  // for a tenant it is not a member of (aws_write_payment_transfers: aws_can_write_tenant = membership; SQL 72's
  // aws_member_insert_payment_transfers: membership), so the collection_insert_leg statement of
  // tenant-collection-v2.mjs failed with 42501 (production 2026-11-06T22:53:11Z, Freedom 2026-10). One new SECURITY
  // DEFINER writer, public.aws_platform_owner_insert_billing_collection_leg(...) (plpgsql, VOLATILE, search_path
  // public, pg_temp), RETURNS public.payment_transfers: caller auth.uid() and is_platform_owner() (42501), a server
  // write path (SQL 136's aws_money_write_allowed(), 42501), a tenant-collection-v2 leg (leg_role wallet / ach_debit,
  // the billing-<period>-<tenant>-wallet|bank key, metadata contract, period and leg type; 22023), an obligation of
  // that tenant and period whose amount covers this leg plus the other one (22023); the API's INSERT with its ON
  // CONFLICT update, only over the same kind of leg (23505 otherwise). EXECUTE checksops and the owner (PUBLIC, anon,
  // authenticated and service_role revoked, as SQL 144). definer_writes: the table it writes and the obligation table
  // it reads, both reached past RLS as their owner. No predecessor in the release engine (SQL 136's gate function is a
  // prerequisite). No table, column, policy, grant, trigger or row change.
  sql145: {
    "key": "sql145",
    "label": "SQL 145",
    "choice": "sql145-platform-owner-billing-collection-leg",
    "production_pin_rel": "ops/deployment-guard/sql145-platform-owner-billing-collection-leg-production-apply.json",
    "script": "sql145-platform-owner-billing-collection-leg-production-apply",
    "prerequisites": [
      "public.payment_transfers",
      "public.payment_transfers_idempotency_uniq",
      "public.tenant_maintenance_payments",
      "public.is_platform_owner()",
      "public.aws_money_write_allowed()",
      "auth.uid()",
      "role checksops",
      "column public.payment_transfers.id",
      "column public.payment_transfers.tenant_id",
      "column public.payment_transfers.provider",
      "column public.payment_transfers.environment",
      "column public.payment_transfers.status",
      "column public.payment_transfers.idempotency_key",
      "column public.payment_transfers.amount_cents",
      "column public.payment_transfers.platform_fee_cents",
      "column public.payment_transfers.net_amount_cents",
      "column public.payment_transfers.speed",
      "column public.payment_transfers.description",
      "column public.payment_transfers.source_tenant_account_id",
      "column public.payment_transfers.wallet_id",
      "column public.payment_transfers.leg_role",
      "column public.payment_transfers.provider_transfer_id",
      "column public.payment_transfers.provider_status",
      "column public.payment_transfers.failure_reason",
      "column public.payment_transfers.provider_metadata",
      "column public.payment_transfers.submitted_at",
      "column public.payment_transfers.updated_at",
      "column public.tenant_maintenance_payments.id",
      "column public.tenant_maintenance_payments.tenant_id",
      "column public.tenant_maintenance_payments.amount_cents",
      "column public.tenant_maintenance_payments.billing_period"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_platform_owner_insert_billing_collection_leg(uuid, text, text, text, bigint, text, text, uuid, text, text, text, text, jsonb)",
        "result": "public.payment_transfers",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.payment_transfers",
      "public.tenant_maintenance_payments"
    ]
  },

  // SQL 146 (owner 2026-11-07: "build the catch-up update fix"): the Moov status catch-up locks its rows and writes a
  // fee collection leg's Moov status. The catch-up apply (providers/moov-status-catch-up.mjs) runs as the platform
  // owner, who reads every tenant's payment rows but is not a member of them; payment_transfers' permissive UPDATE
  // policies are membership-only since SQL 90 and PostgreSQL applies them to SELECT ... FOR UPDATE, so its lock
  // returned no row (production run 42395949680: catch_up_state_changed_since_plan, found {legs: {}}), and the
  // settlement code's UPDATE of a fee leg finds no row either. Two new SECURITY DEFINER functions (plpgsql, VOLATILE,
  // search_path public, pg_temp), RETURNS jsonb: aws_moov_catch_up_lock_rows(text, text, uuid[]) locks a Moov
  // transfer's payment_transfers rows and the named obligations FOR UPDATE and returns their statuses (the platform
  // owner only, 42501, in the Moov webhook apply context, 42501); aws_moov_apply_collection_leg_status(text, text,
  // bigint, text, text, text, timestamptz) writes one tenant-collection-v2 leg's status as applyBillingProviderEvent
  // does, matching the transfer id and Moov's amount, never backwards (the webhook apply context, and with a user only
  // the platform owner; 42501). EXECUTE checksops and the owner (PUBLIC, anon, authenticated and service_role revoked,
  // as SQL 145). definer_writes: the two tables they lock or write, both reached past RLS as their owner. No
  // predecessor in the release engine (SQL 91's aws_moov_webhook_apply_active() is a prerequisite). No table, column,
  // policy, grant, trigger or row change.
  sql146: {
    "key": "sql146",
    "label": "SQL 146",
    "choice": "sql146-moov-status-catch-up-writes",
    "production_pin_rel": "ops/deployment-guard/sql146-moov-status-catch-up-writes-production-apply.json",
    "script": "sql146-moov-status-catch-up-writes-production-apply",
    "prerequisites": [
      "public.payment_transfers",
      "public.tenant_maintenance_payments",
      "public.is_platform_owner()",
      "public.aws_moov_webhook_apply_active()",
      "auth.uid()",
      "role checksops",
      "column public.payment_transfers.id",
      "column public.payment_transfers.tenant_id",
      "column public.payment_transfers.provider",
      "column public.payment_transfers.environment",
      "column public.payment_transfers.provider_transfer_id",
      "column public.payment_transfers.provider_status",
      "column public.payment_transfers.status",
      "column public.payment_transfers.leg_role",
      "column public.payment_transfers.amount_cents",
      "column public.payment_transfers.failure_reason",
      "column public.payment_transfers.provider_metadata",
      "column public.payment_transfers.completed_at",
      "column public.payment_transfers.updated_at",
      "column public.tenant_maintenance_payments.id",
      "column public.tenant_maintenance_payments.status"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_moov_catch_up_lock_rows(text, text, uuid[])",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_moov_apply_collection_leg_status(text, text, bigint, text, text, text, timestamp with time zone)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.payment_transfers",
      "public.tenant_maintenance_payments"
    ]
  },

  // SQL 147 (owner 2026-11-09: "apply SQL 147 in staging"; owner report 2026-11-09: "i could not record an external
  // payment"): a payment made outside ChecksOps is recorded against a check in one server transaction. Both screens
  // that record one wrote public.disbursement_batches / public.disbursement_splits from the browser through
  // /data/write, which refuses both tables on AWS (write-allowlist FINANCIAL_OR_PROVIDER_TABLES). One new SECURITY
  // DEFINER function (plpgsql, VOLATILE, search_path public, pg_temp), RETURNS jsonb:
  // aws_record_external_disbursement(uuid, uuid, jsonb, text) writes one completed batch and one settled
  // external_check split per payee, only for a member of the tenant (SQL 90's aws_can_write_tenant, 42501), with the
  // check locked FOR UPDATE, an idempotency key and the amount still available (check amount - PA fee - this
  // tenant's live splits and Moov send legs). EXECUTE checksops and the owner (PUBLIC, anon, authenticated and
  // service_role revoked, as SQL 145 / SQL 146). definer_writes: the six relations it reads or writes, all reached
  // past RLS as their owner (the file refuses otherwise: a DEFINER filtered by RLS would under-count what was paid).
  // No predecessor in the release engine (SQL 90's aws_can_write_tenant(uuid) is a prerequisite). No table, column,
  // policy, grant, trigger or row change.
  sql147: {
      "key": "sql147",
      "label": "SQL 147",
      "choice": "sql147-external-disbursement-record",
      "production_pin_rel": "ops/deployment-guard/sql147-external-disbursement-record-production-apply.json",
      "script": "sql147-external-disbursement-record-production-apply",
      "prerequisites": [
        "public.disbursement_batches",
        "public.disbursement_splits",
        "public.check_intake_items",
        "public.payment_transfers",
        "public.stakeholder_accounts",
        "public.check_stakeholders",
        "public.aws_can_write_tenant(uuid)",
        "auth.uid()",
        "role checksops",
        "column public.disbursement_batches.id",
        "column public.disbursement_batches.tenant_id",
        "column public.disbursement_batches.check_intake_item_id",
        "column public.disbursement_batches.created_by",
        "column public.disbursement_batches.check_amount",
        "column public.disbursement_batches.available_amount",
        "column public.disbursement_batches.reserve_held",
        "column public.disbursement_batches.status",
        "column public.disbursement_batches.notes",
        "column public.disbursement_batches.completed_at",
        "column public.disbursement_batches.approved_at",
        "column public.disbursement_batches.approved_by",
        "column public.disbursement_batches.approved_amount_cents",
        "column public.disbursement_splits.id",
        "column public.disbursement_splits.batch_id",
        "column public.disbursement_splits.tenant_id",
        "column public.disbursement_splits.amount",
        "column public.disbursement_splits.status",
        "column public.disbursement_splits.method",
        "column public.disbursement_splits.external_check_number",
        "column public.disbursement_splits.recipient_name",
        "column public.disbursement_splits.recipient_type",
        "column public.disbursement_splits.external_notes",
        "column public.disbursement_splits.stakeholder_account_id",
        "column public.disbursement_splits.idempotence_key",
        "column public.disbursement_splits.settled_at",
        "column public.check_intake_items.id",
        "column public.check_intake_items.tenant_id",
        "column public.check_intake_items.amount",
        "column public.check_intake_items.pa_fee_pct",
        "column public.check_intake_items.pa_fee_amount",
        "column public.payment_transfers.tenant_id",
        "column public.payment_transfers.check_id",
        "column public.payment_transfers.leg_role",
        "column public.payment_transfers.status",
        "column public.payment_transfers.amount_cents",
        "column public.stakeholder_accounts.id",
        "column public.stakeholder_accounts.tenant_id",
        "column public.stakeholder_accounts.nickname",
        "column public.check_stakeholders.check_intake_item_id",
        "column public.check_stakeholders.tenant_id",
        "column public.check_stakeholders.stakeholder_account_id"
      ],
      "predecessors": [],
      "functions": [
        {
          "identity": "public.aws_record_external_disbursement(uuid, uuid, jsonb, text)",
          "acl": [
            "checksops EXECUTE",
            "owner EXECUTE"
          ],
          "revokes": [
            "PUBLIC EXECUTE",
            "anon EXECUTE",
            "authenticated EXECUTE",
            "service_role EXECUTE"
          ]
        }
      ],
      "definer_writes": [
        "public.disbursement_batches",
        "public.disbursement_splits",
        "public.check_intake_items",
        "public.payment_transfers",
        "public.stakeholder_accounts",
        "public.check_stakeholders"
      ]
  },

  // SQL 148 (owner 2026-11-10: "build the second-mortgagee fix"; tooling: "build the SQL 148 tooling and merge it when
  // green"): Send to Mortgage Desk can send a 2nd mortgagee while the 1st request is open, and the two requests are
  // linked. Two changes in one transaction:
  //   1) the unique index public.mortgage_handling_requests_one_open_per_check is redefined in place, same name, from
  //      the Supabase definition (migration 20260715110727: (check_intake_item_id) WHERE status IN ('requested',
  //      'in_progress'), carried by the database copy) to (check_intake_item_id, COALESCE(endorsement_order, 1)) for
  //      the same open statuses. indexes[].replaces names the Supabase definition: the engine accepts only that one
  //      or the file's own live (replaced_indexes_replaceable), and the inspect reports which is live
  //      (index_definitions). Absent is refused too: both databases carry the Supabase index, and the file's
  //      duplicate check for that case would need a row count this spec does not take. The file's other gate (no
  //      other valid unique index keying the table on check_intake_item_id alone) is the catalog count
  //      other_per_check_unique_indexes, which must be 0 (no_other_per_check_unique_index).
  //   2) one new SECURITY DEFINER function (plpgsql, VOLATILE, search_path public, pg_temp), RETURNS jsonb:
  //      aws_link_second_mortgagee(uuid, uuid) marks the 1st request 1 of 2 and the 2nd 2 of 2 with the 1st as
  //      predecessor, only for a member of the requests' tenant (SQL 90's aws_can_write_tenant), both rows locked FOR
  //      UPDATE. EXECUTE checksops and the owner (PUBLIC, anon, authenticated and service_role revoked).
  // definer_writes: the table it updates past RLS as its owner (the file refuses otherwise; only the owner may redefine
  // the index). No predecessor in the release engine (SQL 90's aws_can_write_tenant(uuid) is a prerequisite). No table,
  // column, policy, grant, trigger or row change.
  sql148: {
      "key": "sql148",
      "label": "SQL 148",
      "choice": "sql148-second-mortgagee-link",
      "production_pin_rel": "ops/deployment-guard/sql148-second-mortgagee-link-production-apply.json",
      "script": "sql148-second-mortgagee-link-production-apply",
      "prerequisites": [
        "public.mortgage_handling_requests",
        "public.aws_can_write_tenant(uuid)",
        "auth.uid()",
        "role checksops",
        "column public.mortgage_handling_requests.id",
        "column public.mortgage_handling_requests.tenant_id",
        "column public.mortgage_handling_requests.check_intake_item_id",
        "column public.mortgage_handling_requests.status",
        "column public.mortgage_handling_requests.endorsement_order",
        "column public.mortgage_handling_requests.total_mortgagees",
        "column public.mortgage_handling_requests.predecessor_request_id"
      ],
      "predecessors": [],
      "functions": [
        {
          "identity": "public.aws_link_second_mortgagee(uuid, uuid)",
          "acl": [
            "checksops EXECUTE",
            "owner EXECUTE"
          ],
          "revokes": [
            "PUBLIC EXECUTE",
            "anon EXECUTE",
            "authenticated EXECUTE",
            "service_role EXECUTE"
          ]
        }
      ],
      "indexes": [
        {
          "table": "public.mortgage_handling_requests",
          "name": "mortgage_handling_requests_one_open_per_check",
          "def": "CREATE UNIQUE INDEX mortgage_handling_requests_one_open_per_check ON public.mortgage_handling_requests USING btree (check_intake_item_id, COALESCE(endorsement_order, 1)) WHERE (status = ANY (ARRAY['requested'::text, 'in_progress'::text]))",
          "replaces": [
            {
              "label": "supabase_20260715110727",
              "def": "CREATE UNIQUE INDEX mortgage_handling_requests_one_open_per_check ON public.mortgage_handling_requests USING btree (check_intake_item_id) WHERE (status = ANY (ARRAY['requested'::text, 'in_progress'::text]))"
            }
          ]
        }
      ],
      "extra_preconditions": [
        "no_other_per_check_unique_index"
      ],
      "counts": {
        "other_per_check_unique_indexes": {
          "requires": [
            "public.mortgage_handling_requests"
          ],
          "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = pg_catalog.to_regclass('public.mortgage_handling_requests') AND i.indisunique AND i.indisvalid AND i.indnkeyatts = 1 AND i.indexprs IS NULL AND i.indkey[0] = (SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = i.indrelid AND a.attname = 'check_intake_item_id' AND NOT a.attisdropped) AND c.relname <> 'mortgage_handling_requests_one_open_per_check'"
        }
      },
      "definer_writes": [
        "public.mortgage_handling_requests"
      ]
  },

  // SQL 150 (owner 2026-11-10: "I want to be able to record up to the check amount"; tooling: "build the SQL 150 tooling
  // and merge it when green"): a payment made outside ChecksOps can be recorded up to the check amount. CREATE OR REPLACE
  // of SQL 147's public.aws_record_external_disbursement(uuid, uuid, jsonb, text) with one change: the saved PA fee is no
  // longer subtracted from the amount available (check amount - this tenant's live splits and Moov send legs), so
  // check_intake_items.pa_fee_pct / pa_fee_amount are no longer read (nor prerequisites). Same identity, attributes
  // (plpgsql, VOLATILE, SECURITY DEFINER, search_path public, pg_temp, RETURNS jsonb), member gate, input checks, check
  // lock, idempotency, refusal above what is available, the two INSERTs and EXECUTE checksops and the owner (PUBLIC, anon,
  // authenticated and service_role revoked), as SQL 147. Predecessor and supersedes SQL 147 (as SQL 138 for SQL 113): the
  // expected pre-state in both databases is the function exactly as SQL 147 left it (applied in staging and production
  // 2026-11-10), so the engine refuses SQL 150 (predecessors_applied) unless SQL 147 reads applied; after SQL 150, SQL 147
  // counts as applied while SQL 150 is. No superseded_intended_sha256 is pinned (as SQL 143 for SQL 142): SQL 147's only
  // object is the function SQL 150 replaces, so SQL 150's own fingerprint fixes SQL 147's (re-derived by the tests).
  // definer_writes: SQL 147's six relations, reached past RLS as their owner (the file refuses otherwise with
  // sql150_definer_cannot_write). No table, column, policy, grant, trigger or row change.
  sql150: {
      "key": "sql150",
      "label": "SQL 150",
      "choice": "sql150-external-disbursement-up-to-check-amount",
      "production_pin_rel": "ops/deployment-guard/sql150-external-disbursement-up-to-check-amount-production-apply.json",
      "script": "sql150-external-disbursement-up-to-check-amount-production-apply",
      "prerequisites": [
        "public.disbursement_batches",
        "public.disbursement_splits",
        "public.check_intake_items",
        "public.payment_transfers",
        "public.stakeholder_accounts",
        "public.check_stakeholders",
        "public.aws_can_write_tenant(uuid)",
        "auth.uid()",
        "role checksops",
        "column public.disbursement_batches.id",
        "column public.disbursement_batches.tenant_id",
        "column public.disbursement_batches.check_intake_item_id",
        "column public.disbursement_batches.created_by",
        "column public.disbursement_batches.check_amount",
        "column public.disbursement_batches.available_amount",
        "column public.disbursement_batches.reserve_held",
        "column public.disbursement_batches.status",
        "column public.disbursement_batches.notes",
        "column public.disbursement_batches.completed_at",
        "column public.disbursement_batches.approved_at",
        "column public.disbursement_batches.approved_by",
        "column public.disbursement_batches.approved_amount_cents",
        "column public.disbursement_splits.id",
        "column public.disbursement_splits.batch_id",
        "column public.disbursement_splits.tenant_id",
        "column public.disbursement_splits.amount",
        "column public.disbursement_splits.status",
        "column public.disbursement_splits.method",
        "column public.disbursement_splits.external_check_number",
        "column public.disbursement_splits.recipient_name",
        "column public.disbursement_splits.recipient_type",
        "column public.disbursement_splits.external_notes",
        "column public.disbursement_splits.stakeholder_account_id",
        "column public.disbursement_splits.idempotence_key",
        "column public.disbursement_splits.settled_at",
        "column public.check_intake_items.id",
        "column public.check_intake_items.tenant_id",
        "column public.check_intake_items.amount",
        "column public.payment_transfers.tenant_id",
        "column public.payment_transfers.check_id",
        "column public.payment_transfers.leg_role",
        "column public.payment_transfers.status",
        "column public.payment_transfers.amount_cents",
        "column public.stakeholder_accounts.id",
        "column public.stakeholder_accounts.tenant_id",
        "column public.stakeholder_accounts.nickname",
        "column public.check_stakeholders.check_intake_item_id",
        "column public.check_stakeholders.tenant_id",
        "column public.check_stakeholders.stakeholder_account_id"
      ],
      "predecessors": [
        "sql147"
      ],
      "supersedes": [
        "sql147"
      ],
      "functions": [
        {
          "identity": "public.aws_record_external_disbursement(uuid, uuid, jsonb, text)",
          "acl": [
            "checksops EXECUTE",
            "owner EXECUTE"
          ],
          "revokes": [
            "PUBLIC EXECUTE",
            "anon EXECUTE",
            "authenticated EXECUTE",
            "service_role EXECUTE"
          ]
        }
      ],
      "definer_writes": [
        "public.disbursement_batches",
        "public.disbursement_splits",
        "public.check_intake_items",
        "public.payment_transfers",
        "public.stakeholder_accounts",
        "public.check_stakeholders"
      ]
  },
  // SQL 152 (owner 2026-11-10: "work on these fixes"; 2026-11-11: "Yes" to SQL 152 and its tooling): the agreement's
  // $0.30 invoice fee (3.6) and $2.00 failed deposit fee (3.7) as usage events. SQL 149 (never applied, no tooling)
  // plus SQL 118's revoke of every non-owner grant on the new table public.tenant_usage_fee_launch (SQL 149 revoked
  // only PUBLIC, so the default-privilege grants staging and production give a new table would have stayed: SQL 117's
  // failure). New: that table (one row, RLS on, no grant: acl []), five functions (EXECUTE for the owner only), the
  // triggers aws_moov_invoice_fee on moov_invoices and aws_checkalt_deposit_failed_fee on checkalt_deposits, the partial
  // unique index check_billing_events_usage_source_uidx, and four integer NOT NULL DEFAULT 0 columns on
  // tenant_maintenance_payments (acl []: no column grant). Prerequisites the file's own (SQL 120's
  // aws_record_checkalt_billing_event() among them); no predecessor (as SQL 120 for SQL 98), no supersedes (SQL 149 has
  // no spec or pin). definer_writes: check_billing_events, which the trigger functions insert into as its owner.
  sql152: {
    "key": "sql152",
    "label": "SQL 152",
    "choice": "sql152-invoice-and-failed-deposit-fees",
    "production_pin_rel": "ops/deployment-guard/sql152-invoice-and-failed-deposit-fees-production-apply.json",
    "script": "sql152-invoice-and-failed-deposit-fees-production-apply",
    "prerequisites": [
      "public.tenants",
      "public.check_intake_items",
      "public.check_billing_events",
      "public.checkalt_deposits",
      "public.moov_invoices",
      "public.tenant_maintenance_payments",
      "public.aws_record_checkalt_billing_event()",
      "column public.check_intake_items.tenant_id",
      "column public.check_intake_items.claim_id",
      "column public.check_billing_events.tenant_id",
      "column public.check_billing_events.check_intake_item_id",
      "column public.check_billing_events.event_type",
      "column public.check_billing_events.unit_price_cents",
      "column public.check_billing_events.currency",
      "column public.check_billing_events.status",
      "column public.check_billing_events.billed_at",
      "column public.check_billing_events.claim_id",
      "column public.check_billing_events.source_kind",
      "column public.check_billing_events.source_id",
      "column public.checkalt_deposits.id",
      "column public.checkalt_deposits.check_intake_item_id",
      "column public.checkalt_deposits.tenant_id",
      "column public.checkalt_deposits.status",
      "column public.moov_invoices.id",
      "column public.moov_invoices.tenant_id",
      "column public.moov_invoices.sent_at",
      "column public.moov_invoices.claim_id"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_usage_fee_launched_at()",
        "acl": [
          "owner EXECUTE"
        ],
        "result": "timestamp with time zone"
      },
      {
        "identity": "public.aws_invoice_fee_cents()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_failed_deposit_fee_cents()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_record_invoice_fee()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_record_failed_deposit_fee()",
        "acl": [
          "owner EXECUTE"
        ]
      }
    ],
    "tables": [
      {
        "name": "public.tenant_usage_fee_launch",
        "rls": true,
        "forced": false,
        "columns": [
          [
            "singleton",
            "boolean",
            true,
            "true"
          ],
          [
            "launched_at",
            "timestamp with time zone",
            true,
            "now()"
          ],
          [
            "note",
            "text",
            false,
            null
          ]
        ],
        "constraints": [
          [
            "tenant_usage_fee_launch_pkey",
            "PRIMARY KEY (singleton)"
          ],
          [
            "tenant_usage_fee_launch_singleton_check",
            "CHECK (singleton)"
          ]
        ],
        "indexes": [
          [
            "tenant_usage_fee_launch_pkey",
            "CREATE UNIQUE INDEX tenant_usage_fee_launch_pkey ON public.tenant_usage_fee_launch USING btree (singleton)"
          ]
        ],
        "acl": []
      }
    ],
    "added_columns": [
      {
        "table": "public.tenant_maintenance_payments",
        "column": "invoice_fee_count",
        "type": "integer",
        "notnull": true,
        "default": "0",
        "acl": []
      },
      {
        "table": "public.tenant_maintenance_payments",
        "column": "invoice_fee_amount_cents",
        "type": "integer",
        "notnull": true,
        "default": "0",
        "acl": []
      },
      {
        "table": "public.tenant_maintenance_payments",
        "column": "failed_deposit_count",
        "type": "integer",
        "notnull": true,
        "default": "0",
        "acl": []
      },
      {
        "table": "public.tenant_maintenance_payments",
        "column": "failed_deposit_amount_cents",
        "type": "integer",
        "notnull": true,
        "default": "0",
        "acl": []
      }
    ],
    "indexes": [
      {
        "table": "public.check_billing_events",
        "name": "check_billing_events_usage_source_uidx",
        "def": "CREATE UNIQUE INDEX check_billing_events_usage_source_uidx ON public.check_billing_events USING btree (source_kind, source_id, event_type) WHERE (event_type = ANY (ARRAY['invoice_sent'::text, 'failed_deposit'::text]))"
      }
    ],
    "triggers": [
      {
        "table": "public.moov_invoices",
        "name": "aws_moov_invoice_fee",
        "def": "CREATE TRIGGER aws_moov_invoice_fee AFTER INSERT OR UPDATE OF sent_at ON public.moov_invoices FOR EACH ROW EXECUTE FUNCTION public.aws_record_invoice_fee()"
      },
      {
        "table": "public.checkalt_deposits",
        "name": "aws_checkalt_deposit_failed_fee",
        "def": "CREATE TRIGGER aws_checkalt_deposit_failed_fee AFTER INSERT OR UPDATE OF status ON public.checkalt_deposits FOR EACH ROW EXECUTE FUNCTION public.aws_record_failed_deposit_fee()"
      }
    ],
    "definer_writes": [
      "public.check_billing_events"
    ],
    "altered_relations": [
      "public.checkalt_deposits",
      "public.moov_invoices",
      "public.check_billing_events",
      "public.tenant_maintenance_payments"
    ]
  },
  // SQL 153 (owner 2026-11-10/11: "For 2 mortgage companies in check charge $5 for the additional mortgage company",
  // "Flat $5", "it should be an additional $5 if 2 mortgage companies are on check"; 2026-11-11: pick up the $5
  // second-mortgage fee, then "Option B" for its tooling): the flat $5 for a check's 2nd mortgage company. The file has
  // three steps; the engine models two of them:
  //   1) NOT MODELLED. If check_billing_events carries a CHECK on event_type, the file rewrites it from the values the
  //      live constraint holds at apply time plus 'mortgage_ops_second_mortgagee' (a multi-column or unrecognised one
  //      is refused, 55000 sql153_event_type_check_unrecognized). That post-state depends on the live database, so no
  //      spec entry can fix it. The repository defines no CHECK on that column (Supabase 20260605162924 added it as
  //      plain text; SQL 120, 149, 151, 152 add event types without one), so the tooling requires none to exist: the
  //      catalog count event_type_checks (the file's own selection: every CHECK of the table whose columns include
  //      event_type) must be 0 (no_event_type_check). Step 1 is then a no-op on every database the tooling applies to.
  //      A database with such a CHECK is a stop for its own reviewed change.
  //   2) the partial unique index check_billing_events_one_second_mortgagee_per_check (one non-voided 2nd-company
  //      charge per check; rendered as pg_get_indexdef prints it, as aws/tests/sql153-second-mortgagee-fee-pg.test.mjs
  //      reads it on PostgreSQL 16);
  //   3) two integer NOT NULL DEFAULT 0 columns on tenant_maintenance_payments (acl []: no column grant).
  // The COMMENT ON INDEX / COLUMN statements are not fingerprinted (no category reads comments). Prerequisites the
  // file's own (55000 sql153_prerequisite_missing). No predecessor: the header's "on top of SQL 84, SQL 98 and SQL 148"
  // describes the API behaviour the fee joins, not objects the file needs (it creates nothing they create and reads only
  // the prerequisites above; SQL 84's per-check index has another name in production, check_billing_events_mortgage_ops_
  // check_uidx, so it is not a prerequisite either). altered_relations: the two tables the file alters as their owner.
  // No function, trigger, policy, grant or row change.
  sql153: {
    "key": "sql153",
    "label": "SQL 153",
    "choice": "sql153-second-mortgagee-fee",
    "production_pin_rel": "ops/deployment-guard/sql153-second-mortgagee-fee-production-apply.json",
    "script": "sql153-second-mortgagee-fee-production-apply",
    "prerequisites": [
      "public.check_billing_events",
      "public.mortgage_handling_requests",
      "public.tenant_maintenance_payments",
      "column public.check_billing_events.event_type",
      "column public.check_billing_events.status",
      "column public.check_billing_events.check_intake_item_id",
      "column public.check_billing_events.claim_id",
      "column public.check_billing_events.mortgage_request_id",
      "column public.mortgage_handling_requests.endorsement_order"
    ],
    "predecessors": [],
    "functions": [],
    "added_columns": [
      {
        "table": "public.tenant_maintenance_payments",
        "column": "mortgage_ops_second_mortgagee_count",
        "type": "integer",
        "notnull": true,
        "default": "0",
        "acl": []
      },
      {
        "table": "public.tenant_maintenance_payments",
        "column": "mortgage_ops_second_mortgagee_amount_cents",
        "type": "integer",
        "notnull": true,
        "default": "0",
        "acl": []
      }
    ],
    "indexes": [
      {
        "table": "public.check_billing_events",
        "name": "check_billing_events_one_second_mortgagee_per_check",
        "def": "CREATE UNIQUE INDEX check_billing_events_one_second_mortgagee_per_check ON public.check_billing_events USING btree (check_intake_item_id) WHERE ((event_type = 'mortgage_ops_second_mortgagee'::text) AND (status IS DISTINCT FROM 'voided'::text) AND (check_intake_item_id IS NOT NULL))"
      }
    ],
    "extra_preconditions": [
      "no_event_type_check"
    ],
    "counts": {
      "event_type_checks": {
        "requires": [
          "public.check_billing_events"
        ],
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_constraint c WHERE c.conrelid = pg_catalog.to_regclass('public.check_billing_events') AND c.contype = 'c' AND (SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.conrelid AND a.attname = 'event_type' AND NOT a.attisdropped) = ANY (c.conkey)"
      }
    },
    "altered_relations": [
      "public.check_billing_events",
      "public.tenant_maintenance_payments"
    ]
  },
  // SQL 154 (owner 2026-11-10: the optional Starter Package; 2026-11-11: option A, SQL 151 plus EXECUTE on
  // aws_starter_package_checks_used(uuid) for checksops, which the API's billing snapshot calls): $3,500 one time for the
  // setup fee, 12 months of Monthly Maintenance and 250 included Checks. SQL 151 (never applied) has no spec or pin. New:
  // four package columns on tenants and the CHECK tenants_starter_package_valid, check_billing_events.package_included,
  // four functions (the Checks used and the setter with EXECUTE for checksops and the owner; the two trigger functions
  // for the owner only), the triggers aws_check_billing_event_starter_package (BEFORE, check_billing_events) and
  // aws_tenant_starter_package_audit (AFTER UPDATE, tenants). It replaces SQL 102's aws_tenants_member_column_guard() in
  // place (CREATE OR REPLACE, no REVOKE: SQL 102's ACL, PUBLIC and the owner, stays): predecessor SQL 102, and it
  // supersedes SQL 102 and SQL 98 (both define that guard: SQL 102 replaced SQL 98's), so after SQL 154 each counts as
  // applied only while every other object of its own still matches (staging pin superseded_intended_sha256). No
  // refuse_after is added to SQL 102: re-running SQL 102 puts back its guard, which fails closed (the file's step 7).
  // Prerequisites the file's own (SQL 120's aws_check_processing_price_cents(uuid), SQL 152's
  // aws_failed_deposit_fee_cents(), SQL 96's and SQL 102's helpers) plus the columns the bodies read and write.
  sql154: {
    "key": "sql154",
    "label": "SQL 154",
    "choice": "sql154-tenant-starter-package",
    "production_pin_rel": "ops/deployment-guard/sql154-tenant-starter-package-production-apply.json",
    "script": "sql154-tenant-starter-package-production-apply",
    "prerequisites": [
      "public.tenants",
      "public.check_billing_events",
      "public.tenant_pricing_audit",
      "public.aws_tenants_member_column_guard()",
      "public.aws_tenant_profile_columns()",
      "public.aws_tenant_has_moov_account(uuid)",
      "public.aws_tenant_pricing_columns()",
      "public.aws_check_processing_price_cents(uuid)",
      "public.aws_failed_deposit_fee_cents()",
      "auth.uid()",
      "public.is_platform_owner()",
      "public.aws_is_authenticated()",
      "public.aws_is_tenant_member(uuid)",
      "role checksops",
      "column public.tenants.id",
      "column public.check_billing_events.id",
      "column public.check_billing_events.tenant_id",
      "column public.check_billing_events.event_type",
      "column public.check_billing_events.status",
      "column public.check_billing_events.unit_price_cents",
      "column public.check_billing_events.billed_at",
      "column public.tenant_pricing_audit.tenant_id",
      "column public.tenant_pricing_audit.actor_id",
      "column public.tenant_pricing_audit.field",
      "column public.tenant_pricing_audit.old_value",
      "column public.tenant_pricing_audit.new_value"
    ],
    "predecessors": [
      "sql102"
    ],
    "supersedes": [
      "sql102",
      "sql98"
    ],
    "functions": [
      {
        "identity": "public.aws_starter_package_checks_used(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_apply_starter_package_to_event()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_platform_owner_set_tenant_starter_package(uuid, boolean, date, date, integer)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_tenant_starter_package_audit_row()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_tenants_member_column_guard()",
        "acl": [
          "PUBLIC EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": []
      }
    ],
    "added_columns": [
      {
        "table": "public.tenants",
        "column": "starter_package_enabled",
        "type": "boolean",
        "notnull": true,
        "default": "false",
        "acl": []
      },
      {
        "table": "public.tenants",
        "column": "starter_package_starts_on",
        "type": "date",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.tenants",
        "column": "starter_package_maintenance_ends_on",
        "type": "date",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.tenants",
        "column": "starter_package_included_checks",
        "type": "integer",
        "notnull": true,
        "default": "250",
        "acl": []
      },
      {
        "table": "public.check_billing_events",
        "column": "package_included",
        "type": "boolean",
        "notnull": true,
        "default": "false",
        "acl": []
      }
    ],
    "constraints": [
      {
        "table": "public.tenants",
        "name": "tenants_starter_package_valid",
        "def": "CHECK (((starter_package_included_checks >= 0) AND ((NOT starter_package_enabled) OR ((starter_package_starts_on IS NOT NULL) AND (starter_package_maintenance_ends_on IS NOT NULL) AND (starter_package_maintenance_ends_on >= starter_package_starts_on)))))"
      }
    ],
    "triggers": [
      {
        "table": "public.check_billing_events",
        "name": "aws_check_billing_event_starter_package",
        "def": "CREATE TRIGGER aws_check_billing_event_starter_package BEFORE INSERT OR UPDATE OF status ON public.check_billing_events FOR EACH ROW EXECUTE FUNCTION public.aws_apply_starter_package_to_event()"
      },
      {
        "table": "public.tenants",
        "name": "aws_tenant_starter_package_audit",
        "def": "CREATE TRIGGER aws_tenant_starter_package_audit AFTER UPDATE ON public.tenants FOR EACH ROW EXECUTE FUNCTION public.aws_tenant_starter_package_audit_row()"
      }
    ],
    "definer_writes": [
      "public.tenants",
      "public.tenant_pricing_audit",
      "public.check_billing_events"
    ],
    "altered_relations": [
      "public.tenants",
      "public.check_billing_events"
    ]
  },
  // SQL 76 to production (owner 2026-11-11: "apply SQL 76 to production through the guarded path", then "Option 1": SQL 76
  // itself through this engine, not a renumbered copy). aws/workflows/sql/76_tenant_partnership_invitee_consent.sql,
  // byte for byte as staging applied it on 2026-10-14 through its own staging pin (AUTHORIZED_SQL76_PARTNERSHIP_CONSENT,
  // run 38553052449): the BEFORE INSERT OR UPDATE trigger aws_tenant_partnership_consent_guard on tenant_partnerships
  // (only an invitee-tenant writer, or one of aws_connect_partner_by_code's own three row writes, can make a row live;
  // the tenant pair is fixed) and its function (EXECUTE for the owner only: REVOKE ALL FROM PUBLIC), and the five
  // Supabase-era write and admin policies dropped. The staging executor keeps routing the choice to its SQL 76 handler
  // (resolveAuthorizedMigration checks SQL 76 first); this spec serves the production tool. Preconditions: the guard
  // trusts connect by the sha256 of its three row writes and by its owner, so connect must be exactly SQL 32's (body,
  // SECURITY DEFINER, search_path=public, row_security=off) and its owner must not be the API login or one it is a
  // member of; no other trigger on the table. No predecessor; no table, column, grant or row change.
  sql155: {
    "key": "sql155",
    "label": "SQL 155",
    "choice": "sql155-claim-owner-org-stamp",
    "production_pin_rel": "ops/deployment-guard/sql155-claim-owner-org-stamp-production-apply.json",
    "script": "sql155-claim-owner-org-stamp-production-apply",
    "production_noop": true,
    "prerequisites": [
      "public.claims",
      "public.tenants",
      "public.tenant_users",
      "column public.claims.org_id",
      "column public.tenants.slug",
      "column public.tenant_users.tenant_id",
      "column public.tenant_users.user_id",
      "auth.uid()",
      "public.aws_is_cross_tenant_reader()",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_claim_owner_tenant_id()",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_stamp_claim_org_id()",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "triggers": [
      {
        "table": "public.claims",
        "name": "trg_aws_stamp_claim_org_id",
        "def": "CREATE TRIGGER trg_aws_stamp_claim_org_id BEFORE INSERT OR UPDATE ON public.claims FOR EACH ROW EXECUTE FUNCTION public.aws_stamp_claim_org_id()"
      }
    ],
    "definer_writes": [
      "public.tenants",
      "public.tenant_users"
    ],
    "altered_relations": [
      "public.claims"
    ]
  },
  sql156: {
    "key": "sql156",
    "label": "SQL 156",
    "choice": "sql156-mortgage-desk-shared-check-library",
    "production_pin_rel": "ops/deployment-guard/sql156-mortgage-desk-shared-check-library-production-apply.json",
    "script": "sql156-mortgage-desk-shared-check-library-production-apply",
    "prerequisites": [
      "public.mortgage_handling_requests",
      "public.shared_checks",
      "public.tenant_documents",
      "public.tenants",
      "column public.mortgage_handling_requests.tenant_id",
      "column public.mortgage_handling_requests.check_intake_item_id",
      "column public.mortgage_handling_requests.status",
      "column public.mortgage_handling_requests.assigned_employee_id",
      "column public.shared_checks.check_id",
      "column public.shared_checks.source_tenant_id",
      "column public.shared_checks.target_tenant_id",
      "column public.shared_checks.revoked_at",
      "column public.tenant_documents.tenant_id",
      "column public.tenant_documents.doc_type",
      "column public.tenant_documents.file_name",
      "column public.tenant_documents.file_path",
      "column public.tenant_documents.mime_type",
      "column public.tenant_documents.file_size",
      "column public.tenant_documents.auto_share_mortgage_ops",
      "column public.tenant_documents.created_at",
      "column public.tenants.name",
      "auth.uid()",
      "public.is_platform_owner()",
      "public.aws_is_mortgage_ops_agent()",
      "public.has_role(uuid, public.app_role)",
      "role checksops"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_mortgage_desk_shared_library_documents(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "TABLE(tenant_id uuid, tenant_name text, requesting_tenant boolean, tenant_document_id uuid, doc_type text, file_name text, file_path text, mime_type text, file_size bigint, created_at timestamp with time zone)"
      },
      {
        "identity": "public.aws_mortgage_agent_can_read_shared_library_path(text[], text, uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.mortgage_handling_requests",
      "public.shared_checks",
      "public.tenant_documents",
      "public.tenants"
    ]
  },
  // SQL 158 (owner 2026-11-12: "Tenant Management desk view plus 'Message agent'"; then "Tenant management and the agent
  // assigned can see the notes", "If no agent then tenant management can assign", "Note is only visible to agent"; after
  // SQL 157's grants defect, "go with SQL 158"): SQL 157 (never applied, no tooling) plus the revoke of every non-owner
  // grant on its new table. One table, public.mortgage_desk_agent_notes (RLS on, no policy, no grant to anyone, default
  // privileges included, as SQL 118 and SQL 152), its FK to mortgage_handling_requests and index, and six SECURITY DEFINER
  // functions, EXECUTE checksops and the owner. Constraint, index and result texts are as the catalog prints them.
  sql158: {
    "key": "sql158",
    "label": "SQL 158",
    "choice": "sql158-mortgage-desk-oversight-and-agent-notes",
    "production_pin_rel": "ops/deployment-guard/sql158-mortgage-desk-oversight-and-agent-notes-production-apply.json",
    "script": "sql158-mortgage-desk-oversight-and-agent-notes-production-apply",
    "prerequisites": [
      "public.mortgage_handling_requests",
      "public.mortgage_ops_request_audit",
      "public.mortgage_agent_accounts",
      "public.identity_accounts",
      "public.profiles",
      "public.user_roles",
      "public.tenants",
      "column public.mortgage_handling_requests.id",
      "column public.mortgage_handling_requests.tenant_id",
      "column public.mortgage_handling_requests.status",
      "column public.mortgage_handling_requests.assigned_employee_id",
      "column public.mortgage_handling_requests.mortgage_company",
      "column public.mortgage_handling_requests.mortgage_servicer",
      "column public.mortgage_handling_requests.loan_number",
      "column public.mortgage_handling_requests.claim_number",
      "column public.mortgage_handling_requests.homeowner_name",
      "column public.mortgage_handling_requests.created_at",
      "column public.mortgage_handling_requests.accepted_at",
      "column public.mortgage_handling_requests.completed_at",
      "column public.mortgage_handling_requests.updated_at",
      "column public.mortgage_ops_request_audit.mortgage_request_id",
      "column public.mortgage_ops_request_audit.actor_id",
      "column public.mortgage_ops_request_audit.action",
      "column public.mortgage_ops_request_audit.reason",
      "column public.mortgage_ops_request_audit.from_status",
      "column public.mortgage_ops_request_audit.to_status",
      "column public.mortgage_ops_request_audit.payload",
      "column public.mortgage_agent_accounts.application_user_id",
      "column public.mortgage_agent_accounts.status",
      "column public.identity_accounts.application_user_id",
      "column public.identity_accounts.email",
      "column public.profiles.id",
      "column public.profiles.email",
      "column public.profiles.full_name",
      "column public.user_roles.user_id",
      "column public.user_roles.role",
      "column public.tenants.id",
      "column public.tenants.name",
      "auth.uid()",
      "public.is_platform_owner()",
      "public.aws_is_mortgage_ops_agent()",
      "public.has_role(uuid, public.app_role)",
      "role checksops"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_mortgage_desk_overview(uuid, text, integer, integer)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "TABLE(request_id uuid, tenant_id uuid, tenant_name text, status text, mortgage_company text, loan_number text, claim_number text, homeowner_name text, assigned_agent_id uuid, assigned_agent_name text, created_at timestamp with time zone, accepted_at timestamp with time zone, completed_at timestamp with time zone, status_since timestamp with time zone, seconds_in_status bigint, turnaround_seconds bigint, note_count integer, last_note_at timestamp with time zone, total_count bigint)"
      },
      {
        "identity": "public.aws_mortgage_desk_assignable_agents()",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "TABLE(agent_id uuid, agent_name text, in_progress_count integer)"
      },
      {
        "identity": "public.aws_mortgage_desk_assign_agent(uuid, uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "TABLE(request_id uuid, agent_id uuid, agent_name text, agent_email text, accepted_at timestamp with time zone, tenant_name text, mortgage_company text, loan_number text)"
      },
      {
        "identity": "public.aws_mortgage_desk_add_agent_note(uuid, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "TABLE(note_id uuid, request_id uuid, agent_id uuid, agent_name text, agent_email text, created_at timestamp with time zone, tenant_name text, mortgage_company text, loan_number text)"
      },
      {
        "identity": "public.aws_mortgage_desk_record_agent_note_email(uuid, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_mortgage_desk_agent_notes(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "TABLE(note_id uuid, request_id uuid, author_id uuid, agent_id uuid, body text, email_status text, emailed_at timestamp with time zone, created_at timestamp with time zone)"
      }
    ],
    "tables": [
      {
        "name": "public.mortgage_desk_agent_notes",
        "rls": true,
        "forced": false,
        "columns": [
          [
            "id",
            "uuid",
            true,
            "gen_random_uuid()"
          ],
          [
            "request_id",
            "uuid",
            true,
            null
          ],
          [
            "author_id",
            "uuid",
            true,
            null
          ],
          [
            "agent_id",
            "uuid",
            true,
            null
          ],
          [
            "body",
            "text",
            true,
            null
          ],
          [
            "email_status",
            "text",
            true,
            "'pending'::text"
          ],
          [
            "emailed_at",
            "timestamp with time zone",
            false,
            null
          ],
          [
            "created_at",
            "timestamp with time zone",
            true,
            "now()"
          ]
        ],
        "constraints": [
          [
            "mortgage_desk_agent_notes_body_length",
            "CHECK (((length(btrim(body)) >= 1) AND (length(btrim(body)) <= 2000)))"
          ],
          [
            "mortgage_desk_agent_notes_email_status",
            "CHECK ((email_status = ANY (ARRAY['pending'::text, 'sent'::text, 'failed'::text, 'skipped'::text])))"
          ],
          [
            "mortgage_desk_agent_notes_pkey",
            "PRIMARY KEY (id)"
          ],
          [
            "mortgage_desk_agent_notes_request_id_fkey",
            "FOREIGN KEY (request_id) REFERENCES public.mortgage_handling_requests(id) ON DELETE CASCADE"
          ]
        ],
        "indexes": [
          [
            "mortgage_desk_agent_notes_pkey",
            "CREATE UNIQUE INDEX mortgage_desk_agent_notes_pkey ON public.mortgage_desk_agent_notes USING btree (id)"
          ],
          [
            "mortgage_desk_agent_notes_request_idx",
            "CREATE INDEX mortgage_desk_agent_notes_request_idx ON public.mortgage_desk_agent_notes USING btree (request_id, created_at DESC)"
          ]
        ],
        "acl": []
      }
    ],
    "definer_writes": [
      "public.mortgage_handling_requests",
      "public.mortgage_ops_request_audit",
      "public.mortgage_agent_accounts",
      "public.identity_accounts",
      "public.profiles",
      "public.user_roles",
      "public.tenants"
    ]
  },
  // SQL 159 (owner 2026-11-12, option (a), "A now"): the table SELECT production's checksops lacks on
  // homeowner_intro_requests, so a contractor's Leads list loads (production 2026-11-10 20:01Z, /prep/data/query
  // "permission denied for table homeowner_intro_requests"). As SQL 104: the fingerprint is checksops's pinned
  // SELECT line only; every other grant on the table must stay as it was (other_table_privileges_unchanged). GRANT
  // of a held privilege is a no-op, so staging (which holds it through its staging-only grants) reads as already
  // applied. No write grant, no policy or RLS change. No predecessor.
  sql159: {
    "key": "sql159",
    "label": "SQL 159",
    "choice": "sql159-homeowner-intro-requests-select-grant",
    "production_pin_rel": "ops/deployment-guard/sql159-homeowner-intro-requests-select-grant-production-apply.json",
    "script": "sql159-homeowner-intro-requests-select-grant-production-apply",
    "prerequisites": [
      "public.homeowner_intro_requests",
      "role checksops"
    ],
    "predecessors": [],
    "functions": [],
    "table_privileges": [
      {
        "table": "public.homeowner_intro_requests",
        "grantees": [
          "checksops"
        ],
        "privileges": [
          "SELECT"
        ],
        "intended": [
          "checksops SELECT"
        ]
      }
    ],
    "altered_relations": [
      "public.homeowner_intro_requests"
    ]
  },
  // SQL 160 (owner 2026-11-12: "we are removing the mortgage handling for an additional check if an additional check is
  // on the same request. There will be no more $5 charge"; agent pay for an additional check "Stop paying it"; "if a user
  // deposits a check outside of checksops they should NOT be charged $4", "yes make that free too"; "start SQL 160 yes"):
  // CREATE OR REPLACE of four live functions, each body the one the production billing trigger inspect of 2026-11-12 read
  // (aws/tests/fixtures/sql160-live-billing-functions-2026-11-12.sql) with only the SQL 160 lines changed. The first
  // replacement of existing live functions with no GRANT or REVOKE: CREATE OR REPLACE keeps owner, ACL, SECURITY DEFINER
  // and proconfig, so each `acl` is the live EXECUTE ACL that inspect observed (ops/deployment-guard/
  // billing-trigger-inspect.json production_inspect.observed_functions; owner checksops_admin read as `owner`) and
  // `revokes` is empty: a live grant outside it refuses (function_acl_replaceable) instead of being assumed revoked.
  // The fixture's SET name TO 'value' clauses are parsed as SET name = value (release-sql-state.mjs). The pre-state is
  // the same objects with the inspected bodies: releaseIntendedHash('sql160', fixture text). record_check_billing_event()
  // is also SQL 98's (its fingerprint moves with this body; nothing pending names SQL 98 as a predecessor). The spec
  // format has no trigger prerequisite: the triggers the functions run under (trg_record_check_billing_event and
  // tr_record_mortgage_handling_billing on check_intake_items, tr_accrue_mortgage_ops_billing and
  // tr_earn_mortgage_agent_compensation on mortgage_handling_requests) are named in the pin and runbook and stay as they
  // are. No table, trigger, policy, grant or data change; no definer_writes (no write path changes).
  sql160: {
    "key": "sql160",
    "label": "SQL 160",
    "choice": "sql160-no-additional-check-or-manual-deposit-fee",
    "production_pin_rel": "ops/deployment-guard/sql160-no-additional-check-or-manual-deposit-fee-production-apply.json",
    "script": "sql160-no-additional-check-or-manual-deposit-fee-production-apply",
    "prerequisites": [
      "public.deposit_items",
      "public.check_billing_events",
      "public.mortgage_handling_requests",
      "public.mortgage_agent_compensation_rates",
      "column public.deposit_items.check_id",
      "column public.deposit_items.provider",
      "column public.check_billing_events.event_type",
      "column public.check_billing_events.check_intake_item_id",
      "column public.mortgage_handling_requests.claim_id",
      "column public.mortgage_agent_compensation_rates.additional_cents",
      "public.record_check_billing_event()",
      "public.accrue_mortgage_ops_billing(uuid)",
      "public.earn_mortgage_agent_compensation(uuid)",
      "public.tg_record_mortgage_handling_billing()",
      "public.aws_check_billing_charges_when_per_check_off()",
      "public.aws_check_billing_default_price_cents()",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.record_check_billing_event()",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": []
      },
      {
        "identity": "public.accrue_mortgage_ops_billing(uuid)",
        "acl": [
          "PUBLIC EXECUTE",
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [],
        "result": "public.check_billing_events"
      },
      {
        "identity": "public.earn_mortgage_agent_compensation(uuid)",
        "acl": [
          "owner EXECUTE"
        ],
        "revokes": [],
        "result": "public.mortgage_agent_compensation_entries"
      },
      {
        "identity": "public.tg_record_mortgage_handling_billing()",
        "acl": [
          "PUBLIC EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": []
      }
    ]
  },
  // SQL 161 (owner 2026-11-12: "A new SQL 161 that gives staging that one permission, then SQL 160"): EXECUTE on
  // public.tg_record_mortgage_handling_billing() granted to checksops; nothing else. The staging read-live of SQL 160
  // (run 43307779123, 2026-11-12) read that function's ACL as PUBLIC and the owner only, where production holds PUBLIC,
  // checksops and the owner (billing-trigger-inspect.json production_inspect.observed_functions, every grant by the owner
  // checksops_admin); SQL 160's CREATE OR REPLACE keeps the ACL, so its staging post-state could not reach its intended
  // fingerprint. An ACL-only migration in SQL 131's shape: acl_functions with grantors, no attributes (the body is not
  // asserted; acl_functions_otherwise_unchanged requires everything but the ACL unchanged), revokes [] (PUBLIC and the
  // owner are kept, so a live entry for any other grantee or grantor refuses: acl_functions_acl_replaceable). Staging's
  // expected pre-state is PUBLIC and the owner; production already holds the intended ACL, so production is expected to
  // read as already in the intended state (the file is a no-op there). No predecessor; SQL 160 is not changed and does
  // not name SQL 161 (it runs after it in staging by the order of work).
  sql161: {
    "key": "sql161",
    "label": "SQL 161",
    "choice": "sql161-tg-mortgage-handling-billing-checksops-execute",
    "production_pin_rel": "ops/deployment-guard/sql161-tg-mortgage-handling-billing-checksops-execute-production-apply.json",
    "script": "sql161-tg-mortgage-handling-billing-checksops-execute-production-apply",
    "prerequisites": [
      "public.tg_record_mortgage_handling_billing()",
      "role checksops"
    ],
    "predecessors": [],
    "functions": [],
    "acl_functions": [
      {
        "identity": "public.tg_record_mortgage_handling_billing()",
        "acl": [
          "PUBLIC EXECUTE grantor=owner",
          "checksops EXECUTE grantor=owner",
          "owner EXECUTE grantor=owner"
        ],
        "revokes": []
      }
    ],
    "render": {
      "grantors": true
    }
  },
  // SQL 162 (owner 2026-11-12: "Sends to someone other than the partner", "Yes for 1, 2, and run the inspect"): a
  // partner learns which checks shared with it the sharing organization has paid from by a send to someone else. A
  // send writes its payment_transfers legs under the sender's tenant_id and leaves check_stage alone, so a shared
  // check paid out to a homeowner or contractor stays under the partner's Deposited: aws_select_payment_transfers
  // shows a member only its own tenant_id, and SQL 144 returns only legs addressed to the caller. One new SECURITY
  // DEFINER read, public.get_shared_check_source_sends(uuid) (plpgsql, STABLE, search_path public, pg_temp): caller
  // gate aws_can_access_tenant(_tenant_id) (42501 otherwise); one row per check and sharing organization for the
  // checks actively shared with _tenant_id that have a send_wallet / send_bank leg of the sharing organization in
  // status submitted / pending / processing / completed whose destination is not _tenant_id; columns check_id,
  // source_tenant_id and last_sent_at only (never an amount, a payee or a status). EXECUTE checksops and the owner
  // (PUBLIC, anon, authenticated and service_role revoked, as SQL 144). definer_writes lists the two relations the
  // DEFINER function must reach past RLS as their owner. No predecessor. No table, column, policy, grant, trigger or
  // row change.
  sql162: {
    "key": "sql162",
    "label": "SQL 162",
    "choice": "sql162-shared-check-source-sends",
    "production_pin_rel": "ops/deployment-guard/sql162-shared-check-source-sends-production-apply.json",
    "script": "sql162-shared-check-source-sends-production-apply",
    "prerequisites": [
      "public.payment_transfers",
      "public.shared_checks",
      "public.aws_can_access_tenant(uuid)",
      "role checksops",
      "column public.payment_transfers.tenant_id",
      "column public.payment_transfers.destination_tenant_id",
      "column public.payment_transfers.leg_role",
      "column public.payment_transfers.status",
      "column public.payment_transfers.check_id",
      "column public.payment_transfers.created_at",
      "column public.shared_checks.check_id",
      "column public.shared_checks.source_tenant_id",
      "column public.shared_checks.target_tenant_id",
      "column public.shared_checks.revoked_at"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.get_shared_check_source_sends(uuid)",
        "result": "TABLE(check_id uuid, source_tenant_id uuid, last_sent_at timestamp with time zone)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.payment_transfers",
      "public.shared_checks"
    ]
  },
  // SQL 163 (owner 2026-11-12: the Mortgage Desk agent sees no check on a request ("check not linked"), no logged
  // contact, and the homeowner link fails with missing_cognito_token; 2026-11-13 "Start the desk fixes"). Three new
  // SECURITY DEFINER functions behind SQL 124's aws_mortgage_desk_readable_request (assigned mortgage agent or platform
  // owner; in_progress or completed; the request has a check): aws_mortgage_desk_request_check(uuid) (the check's
  // display fields, never routing or account numbers), aws_mortgage_desk_homeowner_timeline(uuid) (the claim's
  // homeowner_ledger_events of the request's tenant, newest 200, the note only) and
  // aws_mortgage_desk_homeowner_link(uuid, text) (reuses or inserts the homeowner_ledger_tokens row of the homeowner on
  // file; never a caller-chosen address). EXECUTE checksops and the owner (PUBLIC, anon, authenticated and service_role
  // revoked). definer_writes lists the relations the DEFINER functions reach past RLS as their owner. No predecessor.
  // No table, column, policy, grant, trigger or row change.
  sql163: {
    "key": "sql163",
    "label": "SQL 163",
    "choice": "sql163-mortgage-desk-check-timeline-homeowner-link",
    "production_pin_rel": "ops/deployment-guard/sql163-mortgage-desk-check-timeline-homeowner-link-production-apply.json",
    "script": "sql163-mortgage-desk-check-timeline-homeowner-link-production-apply",
    "prerequisites": [
      "public.mortgage_handling_requests",
      "public.check_intake_items",
      "public.claims",
      "public.homeowner_ledger_events",
      "public.homeowner_ledger_tokens",
      "public.aws_mortgage_desk_readable_request(uuid)",
      "auth.uid()",
      "role checksops",
      "column public.mortgage_handling_requests.tenant_id",
      "column public.mortgage_handling_requests.claim_id",
      "column public.mortgage_handling_requests.check_intake_item_id",
      "column public.mortgage_handling_requests.homeowner_email",
      "column public.mortgage_handling_requests.homeowner_name",
      "column public.check_intake_items.claim_id",
      "column public.check_intake_items.tenant_id",
      "column public.check_intake_items.amount",
      "column public.check_intake_items.check_number",
      "column public.check_intake_items.carrier_name",
      "column public.check_intake_items.payee_line",
      "column public.check_intake_items.payee_address",
      "column public.check_intake_items.property_address",
      "column public.check_intake_items.issue_date",
      "column public.check_intake_items.detected_claim_number",
      "column public.check_intake_items.front_image_path",
      "column public.check_intake_items.back_image_path",
      "column public.check_intake_items.status",
      "column public.check_intake_items.check_stage",
      "column public.check_intake_items.funds_type",
      "column public.claims.org_id",
      "column public.claims.policyholder_email",
      "column public.claims.policyholder_name",
      "column public.homeowner_ledger_events.tenant_id",
      "column public.homeowner_ledger_events.claim_id",
      "column public.homeowner_ledger_events.event_type",
      "column public.homeowner_ledger_events.occurred_at",
      "column public.homeowner_ledger_events.actor_label",
      "column public.homeowner_ledger_events.payload_json",
      "column public.homeowner_ledger_events.amount",
      "column public.homeowner_ledger_tokens.token",
      "column public.homeowner_ledger_tokens.tenant_id",
      "column public.homeowner_ledger_tokens.claim_id",
      "column public.homeowner_ledger_tokens.homeowner_email",
      "column public.homeowner_ledger_tokens.homeowner_name",
      "column public.homeowner_ledger_tokens.revoked_at",
      "column public.homeowner_ledger_tokens.expires_at",
      "column public.homeowner_ledger_tokens.created_by",
      "column public.homeowner_ledger_tokens.created_at"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_mortgage_desk_request_check(uuid)",
        "result": "TABLE(check_id uuid, claim_id uuid, amount numeric, check_number text, carrier_name text, payee_line text, payee_address text, property_address text, issue_date text, detected_claim_number text, front_image_path text, back_image_path text, status text, check_stage text, funds_type text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_mortgage_desk_homeowner_timeline(uuid)",
        "result": "TABLE(event_id uuid, event_type text, occurred_at timestamp with time zone, actor_label text, note text, amount numeric, from_desk boolean)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_mortgage_desk_homeowner_link(uuid, text)",
        "result": "TABLE(token text, homeowner_email text, homeowner_name text, tenant_id uuid, reused boolean)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.check_intake_items",
      "public.claims",
      "public.homeowner_ledger_events",
      "public.homeowner_ledger_tokens",
      "public.mortgage_handling_requests"
    ]
  },
  // SQL 164 (owner 2026-11-13: "Build the transfer to bank"; design docs/WALLET_TO_BANK_TRANSFER_DESIGN.md, #1849): the
  // wallet -> bank transfer's leg. The file replaces SQL 109's public.aws_moov_webhook_apply_transfer_status in place
  // with one change, wallet_withdrawal added to the legs it owns (everything else SQL 109's, EXECUTE for checksops and
  // the owner), and adds two nullable bigint columns to public.tenant_wallet_funding_settings, the tenant's own
  // transfer-to-bank limits, each with a NULL-or-positive CHECK and column INSERT and UPDATE for checksops (as SQL 140
  // for the other settings columns). Predecessor and supersedes SQL 109 (as SQL 150 for SQL 147: SQL 109's only object
  // is the function this file replaces, so no superseded_intended_sha256 is pinned). definer_writes: SQL 109's two
  // relations. SQL 146 is not touched: its collection writer already answers not_owned for this leg.
  sql164: {
    "key": "sql164",
    "label": "SQL 164",
    "choice": "sql164-wallet-withdrawal-leg-and-limits",
    "production_pin_rel": "ops/deployment-guard/sql164-wallet-withdrawal-leg-and-limits-production-apply.json",
    "script": "sql164-wallet-withdrawal-leg-and-limits-production-apply",
    "prerequisites": [
      "public.aws_moov_webhook_apply_active()",
      "public.payment_transfers",
      "public.payment_event_log",
      "public.tenant_wallet_funding_settings",
      "role checksops",
      "column public.payment_transfers.id",
      "column public.payment_transfers.tenant_id",
      "column public.payment_transfers.provider",
      "column public.payment_transfers.environment",
      "column public.payment_transfers.provider_transfer_id",
      "column public.payment_transfers.provider_status",
      "column public.payment_transfers.status",
      "column public.payment_transfers.leg_role",
      "column public.payment_transfers.failure_reason",
      "column public.payment_transfers.provider_metadata",
      "column public.payment_transfers.completed_at",
      "column public.payment_transfers.updated_at",
      "column public.payment_event_log.provider",
      "column public.payment_event_log.environment",
      "column public.payment_event_log.tenant_id",
      "column public.payment_event_log.transfer_id",
      "column public.payment_event_log.provider_transfer_id",
      "column public.payment_event_log.event_type",
      "column public.payment_event_log.previous_status",
      "column public.payment_event_log.new_status",
      "column public.payment_event_log.provider_metadata",
      "column public.tenant_wallet_funding_settings.tenant_id"
    ],
    "predecessors": [
      "sql109"
    ],
    "supersedes": [
      "sql109"
    ],
    "functions": [
      {
        "identity": "public.aws_moov_webhook_apply_transfer_status(text, text, text, text, text, text, text, text, text, text, timestamp with time zone)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.payment_transfers",
      "public.payment_event_log"
    ],
    "added_columns": [
      {
        "table": "public.tenant_wallet_funding_settings",
        "column": "wallet_withdraw_max_per_transfer_cents",
        "type": "bigint",
        "notnull": false,
        "default": null,
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.tenant_wallet_funding_settings",
        "column": "wallet_withdraw_max_per_day_cents",
        "type": "bigint",
        "notnull": false,
        "default": null,
        "acl": [
          "checksops INSERT",
          "checksops UPDATE"
        ]
      }
    ],
    "constraints": [
      {
        "table": "public.tenant_wallet_funding_settings",
        "name": "tenant_wallet_funding_settings_withdraw_per_transfer_check",
        "def": "CHECK (((wallet_withdraw_max_per_transfer_cents IS NULL) OR (wallet_withdraw_max_per_transfer_cents > 0)))"
      },
      {
        "table": "public.tenant_wallet_funding_settings",
        "name": "tenant_wallet_funding_settings_withdraw_per_day_check",
        "def": "CHECK (((wallet_withdraw_max_per_day_cents IS NULL) OR (wallet_withdraw_max_per_day_cents > 0)))"
      }
    ],
    "altered_relations": [
      "public.tenant_wallet_funding_settings"
    ]
  },
  // SQL 165 (owner 2026-11-13: pay a vendor from a check or from a payroll payment; "New migration" and "Record in
  // payroll"): the API's read of a tenant's vendor payees, and payroll runs that can name a vendor. Creates
  // public.aws_vendor_payees_for_tenant(uuid) (STABLE, SECURITY DEFINER, search_path public, row_security off; EXECUTE
  // checksops and the owner): a member's live SQL 141 payee links with each vendor's name, is_vendor and
  // subscription_status, because the API login cannot read another organization's vendor_tenants row. On
  // public.payroll_runs: vendor_tenant_id uuid (nullable; FK to tenants; partial index; column INSERT for checksops),
  // stakeholder_account_id NOT NULL dropped (altered_columns, from_notnull true), and payroll_runs_one_payee_check
  // (exactly one of the two). Predecessor SQL 141 (its tables are read; nothing of SQL 141 changes, so no supersedes).
  // definer_writes lists the relations the function reads past RLS, as the file's sql165_definer_cannot_read check
  // names them (as SQL 141 listed its reads). No policy, table grant or trigger changes.
  sql165: {
    "key": "sql165",
    "label": "SQL 165",
    "choice": "sql165-vendor-payee-lookup-and-payroll-vendor",
    "production_pin_rel": "ops/deployment-guard/sql165-vendor-payee-lookup-and-payroll-vendor-production-apply.json",
    "script": "sql165-vendor-payee-lookup-and-payroll-vendor-production-apply",
    "prerequisites": [
      "public.tenants",
      "public.tenant_users",
      "public.vendor_tenants",
      "public.tenant_vendor_payees",
      "public.payroll_runs",
      "auth.uid()",
      "public.aws_user_tenant_ids()",
      "role checksops",
      "column public.tenants.id",
      "column public.tenants.name",
      "column public.tenants.subscription_status",
      "column public.vendor_tenants.tenant_id",
      "column public.tenant_vendor_payees.id",
      "column public.tenant_vendor_payees.tenant_id",
      "column public.tenant_vendor_payees.vendor_tenant_id",
      "column public.tenant_vendor_payees.partner_code_used",
      "column public.tenant_vendor_payees.created_at",
      "column public.tenant_vendor_payees.removed_at",
      "column public.payroll_runs.id",
      "column public.payroll_runs.tenant_id",
      "column public.payroll_runs.stakeholder_account_id"
    ],
    "predecessors": [
      "sql141"
    ],
    "functions": [
      {
        "identity": "public.aws_vendor_payees_for_tenant(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.tenants",
      "public.vendor_tenants",
      "public.tenant_vendor_payees"
    ],
    "added_columns": [
      {
        "table": "public.payroll_runs",
        "column": "vendor_tenant_id",
        "type": "uuid",
        "notnull": false,
        "default": null,
        "acl": [
          "checksops INSERT"
        ]
      }
    ],
    "altered_columns": [
      {
        "table": "public.payroll_runs",
        "column": "stakeholder_account_id",
        "type": "uuid",
        "default": null,
        "from_notnull": true,
        "notnull": false
      }
    ],
    "constraints": [
      {
        "table": "public.payroll_runs",
        "name": "payroll_runs_vendor_tenant_id_fkey",
        "def": "FOREIGN KEY (vendor_tenant_id) REFERENCES public.tenants(id)"
      },
      {
        "table": "public.payroll_runs",
        "name": "payroll_runs_one_payee_check",
        "def": "CHECK ((num_nonnulls(stakeholder_account_id, vendor_tenant_id) = 1))"
      }
    ],
    "indexes": [
      {
        "table": "public.payroll_runs",
        "name": "payroll_runs_vendor_tenant_idx",
        "def": "CREATE INDEX payroll_runs_vendor_tenant_idx ON public.payroll_runs USING btree (vendor_tenant_id) WHERE (vendor_tenant_id IS NOT NULL)"
      }
    ],
    "altered_relations": [
      "public.payroll_runs"
    ]
  },
  // SQL 166 (owner 2026-11-14: "Mortgage agent needs to be able to change the claim from monitor to not monitored, so
  // the tenants see that type of update"; only while in progress, allowed with a warning when escrow or draws are
  // recorded, a check-thread message for the tenant, refused without a loss-draft file). One new SECURITY DEFINER
  // function behind SQL 122's aws_mortgage_desk_working_request (assigned mortgage agent or platform owner; in_progress;
  // the request has a check): aws_mortgage_desk_set_monitoring(uuid, text) sets loss_draft_tracking.monitoring_type of
  // the request's check, writes the loss_draft_audit_log row and one check_messages row, and returns
  // escrow_or_draws_recorded. EXECUTE checksops and the owner (PUBLIC, anon, authenticated and service_role revoked).
  // definer_writes lists the relations the DEFINER function reaches past RLS as its owner. No predecessor. No table,
  // column, policy, grant, trigger or row change.
  sql166: {
    "key": "sql166",
    "label": "SQL 166",
    "choice": "sql166-mortgage-desk-set-monitoring",
    "production_pin_rel": "ops/deployment-guard/sql166-mortgage-desk-set-monitoring-production-apply.json",
    "script": "sql166-mortgage-desk-set-monitoring-production-apply",
    "prerequisites": [
      "public.mortgage_handling_requests",
      "public.loss_draft_tracking",
      "public.loss_draft_audit_log",
      "public.check_messages",
      "public.aws_mortgage_desk_working_request(uuid, text[])",
      "auth.uid()",
      "role checksops",
      "column public.mortgage_handling_requests.id",
      "column public.mortgage_handling_requests.check_intake_item_id",
      "column public.loss_draft_tracking.id",
      "column public.loss_draft_tracking.check_intake_item_id",
      "column public.loss_draft_tracking.monitoring_type",
      "column public.loss_draft_tracking.escrow_status",
      "column public.loss_draft_tracking.total_escrowed",
      "column public.loss_draft_tracking.draw_amount_requested",
      "column public.loss_draft_tracking.draw_amount_released",
      "column public.loss_draft_tracking.holdback_amount",
      "column public.loss_draft_tracking.draw_stage",
      "column public.loss_draft_tracking.updated_at",
      "column public.loss_draft_audit_log.loss_draft_id",
      "column public.loss_draft_audit_log.action",
      "column public.loss_draft_audit_log.actor_id",
      "column public.loss_draft_audit_log.amount",
      "column public.loss_draft_audit_log.notes",
      "column public.loss_draft_audit_log.old_values",
      "column public.loss_draft_audit_log.new_values",
      "column public.check_messages.id",
      "column public.check_messages.check_id",
      "column public.check_messages.sender_id",
      "column public.check_messages.body",
      "column public.check_messages.is_deleted",
      "column public.check_messages.created_at"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_mortgage_desk_set_monitoring(uuid, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.check_messages",
      "public.loss_draft_audit_log",
      "public.loss_draft_tracking",
      "public.mortgage_handling_requests"
    ]
  },
  // SQL 167 (owner 2026-11-14: "Need to be able to change/correct claim number once edited for ledger to link to
  // existing claim"): a linked check whose claim number was wrong moves to the existing claim the corrected number
  // names, before deposit only (SQL 43's lock rule), with its loss draft file and signature requests. One new SECURITY
  // DEFINER function, public.claim_ledger_relink_check(uuid, uuid, text, text, uuid) (plpgsql, VOLATILE, search_path
  // public, row_security off, RETURNS jsonb as SQL 44): action inspect or relink; the check locked FOR UPDATE; SQL 44's
  // same-tenant claim match copied exactly (ambiguous, cross_tenant, no_match; never creates, renames or deletes a
  // claim); relink moves this check's claim_id and its loss_draft_tracking and signature_requests rows still on the old
  // claim, and writes one check_audit_log row. EXECUTE checksops and the owner (PUBLIC, anon, authenticated and
  // service_role revoked, as SQL 162). definer_writes: the six relations the file's sql167_definer_cannot_reach check
  // names. No predecessor (SQL 41's ocr_claim_number_key is a prerequisite); SQL 41, 43 and 44 are not touched. No
  // table, column, policy, grant or trigger change.
  sql167: {
    "key": "sql167",
    "label": "SQL 167",
    "choice": "sql167-claim-ledger-relink-check",
    "production_pin_rel": "ops/deployment-guard/sql167-claim-ledger-relink-check-production-apply.json",
    "script": "sql167-claim-ledger-relink-check-production-apply",
    "prerequisites": [
      "public.check_intake_items",
      "public.claims",
      "public.loss_draft_tracking",
      "public.signature_requests",
      "public.check_audit_log",
      "public.claim_settlements",
      "public.ocr_claim_number_key(text)",
      "role checksops",
      "column public.check_intake_items.id",
      "column public.check_intake_items.tenant_id",
      "column public.check_intake_items.claim_id",
      "column public.check_intake_items.check_stage",
      "column public.check_intake_items.deposited_at",
      "column public.check_intake_items.updated_at",
      "column public.claims.id",
      "column public.claims.claim_number",
      "column public.claims.org_id",
      "column public.claims.policyholder_name",
      "column public.loss_draft_tracking.check_intake_item_id",
      "column public.loss_draft_tracking.claim_id",
      "column public.signature_requests.check_intake_item_id",
      "column public.signature_requests.claim_id",
      "column public.check_audit_log.check_id",
      "column public.check_audit_log.tenant_id",
      "column public.check_audit_log.actor_id",
      "column public.check_audit_log.event_type",
      "column public.check_audit_log.event_description",
      "column public.check_audit_log.event_data",
      "column public.claim_settlements.claim_id"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.claim_ledger_relink_check(uuid, uuid, text, text, uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.check_intake_items",
      "public.claims",
      "public.loss_draft_tracking",
      "public.signature_requests",
      "public.check_audit_log",
      "public.claim_settlements"
    ]
  },
  // SQL 168 (owner 2026-11-16: "We need to make sure once a mortgage agent handles a check, if another check comes in
  // they handle each one for that check file"; decisions: auto-assign, the same claim_id, in_progress or completed by a
  // still-active agent, else nothing; copy the details): two new SECURITY DEFINER functions (plpgsql, VOLATILE,
  // search_path public, pg_temp, row_security on) and two new triggers. public.aws_mortgage_desk_route_same_agent(uuid,
  // text) inserts one request for a check that has a claim_id and a loss draft, is not deposited, voided or returned (SQL
  // 167's rule) and has no requested, in-progress or completed request, when the same tenant's 1st-mortgagee request on
  // another check of that claim is in progress (most recent first) or completed and its agent is active (SQL 158's rule),
  // copying its details, then runs the agent's accept on it (in_progress, accepted_at now), posts one check_messages
  // row on the check's thread from the agent (owner 2026-11-16: the tenant sees it; no email) and writes one
  // mortgage_ops_request_audit row; public.aws_mortgage_desk_route_same_agent_trigger() runs it in a subtransaction for
  // aws_loss_draft_route_same_agent (AFTER INSERT ON loss_draft_tracking) and aws_check_claim_route_same_agent (AFTER
  // UPDATE ON check_intake_items WHEN claim_id is set or changed). EXECUTE for the owner only (PUBLIC, anon, authenticated,
  // service_role and checksops revoked). definer_writes: the seven relations the file's sql168_definer_cannot_reach
  // check names; altered_relations: the two tables the triggers are on. No predecessor; no table, column, policy or grant change.
  sql168: {
    "key": "sql168",
    "label": "SQL 168",
    "choice": "sql168-mortgage-desk-same-agent-new-check",
    "production_pin_rel": "ops/deployment-guard/sql168-mortgage-desk-same-agent-new-check-production-apply.json",
    "script": "sql168-mortgage-desk-same-agent-new-check-production-apply",
    "prerequisites": [
      "public.check_intake_items",
      "public.loss_draft_tracking",
      "public.mortgage_handling_requests",
      "public.mortgage_ops_request_audit",
      "public.mortgage_agent_accounts",
      "public.check_messages",
      "public.profiles",
      "public.has_role(uuid, public.app_role)",
      "column public.check_intake_items.id",
      "column public.check_intake_items.tenant_id",
      "column public.check_intake_items.claim_id",
      "column public.check_intake_items.check_stage",
      "column public.check_intake_items.deposited_at",
      "column public.loss_draft_tracking.check_intake_item_id",
      "column public.mortgage_handling_requests.id",
      "column public.mortgage_handling_requests.tenant_id",
      "column public.mortgage_handling_requests.check_intake_item_id",
      "column public.mortgage_handling_requests.claim_id",
      "column public.mortgage_handling_requests.status",
      "column public.mortgage_handling_requests.assigned_employee_id",
      "column public.mortgage_handling_requests.accepted_at",
      "column public.mortgage_handling_requests.completed_at",
      "column public.mortgage_handling_requests.created_at",
      "column public.mortgage_handling_requests.updated_at",
      "column public.mortgage_handling_requests.endorsement_order",
      "column public.mortgage_handling_requests.mortgage_company",
      "column public.mortgage_handling_requests.mortgage_servicer",
      "column public.mortgage_handling_requests.loan_number",
      "column public.mortgage_handling_requests.policy_number",
      "column public.mortgage_handling_requests.claim_number",
      "column public.mortgage_handling_requests.insurance_company",
      "column public.mortgage_handling_requests.loss_type",
      "column public.mortgage_handling_requests.date_of_loss",
      "column public.mortgage_handling_requests.homeowner_name",
      "column public.mortgage_handling_requests.homeowner_email",
      "column public.mortgage_handling_requests.homeowner_phone",
      "column public.mortgage_handling_requests.property_address",
      "column public.mortgage_handling_requests.homeowner_ssn_last_four",
      "column public.mortgage_ops_request_audit.mortgage_request_id",
      "column public.mortgage_ops_request_audit.actor_id",
      "column public.mortgage_ops_request_audit.action",
      "column public.mortgage_ops_request_audit.reason",
      "column public.mortgage_ops_request_audit.from_status",
      "column public.mortgage_ops_request_audit.to_status",
      "column public.mortgage_ops_request_audit.payload",
      "column public.mortgage_agent_accounts.application_user_id",
      "column public.mortgage_agent_accounts.status",
      "column public.check_messages.id",
      "column public.check_messages.check_id",
      "column public.check_messages.sender_id",
      "column public.check_messages.body",
      "column public.check_messages.is_deleted",
      "column public.check_messages.created_at",
      "column public.profiles.id",
      "column public.profiles.full_name"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_mortgage_desk_route_same_agent(uuid, text)",
        "acl": [
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE",
          "checksops EXECUTE"
        ]
      },
      {
        "identity": "public.aws_mortgage_desk_route_same_agent_trigger()",
        "acl": [
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE",
          "checksops EXECUTE"
        ]
      }
    ],
    "triggers": [
      {
        "table": "public.loss_draft_tracking",
        "name": "aws_loss_draft_route_same_agent",
        "def": "CREATE TRIGGER aws_loss_draft_route_same_agent AFTER INSERT ON public.loss_draft_tracking FOR EACH ROW EXECUTE FUNCTION public.aws_mortgage_desk_route_same_agent_trigger()"
      },
      {
        "table": "public.check_intake_items",
        "name": "aws_check_claim_route_same_agent",
        "def": "CREATE TRIGGER aws_check_claim_route_same_agent AFTER UPDATE ON public.check_intake_items FOR EACH ROW WHEN (((new.claim_id IS NOT NULL) AND (old.claim_id IS DISTINCT FROM new.claim_id))) EXECUTE FUNCTION public.aws_mortgage_desk_route_same_agent_trigger()"
      }
    ],
    "definer_writes": [
      "public.check_intake_items",
      "public.loss_draft_tracking",
      "public.mortgage_handling_requests",
      "public.mortgage_ops_request_audit",
      "public.mortgage_agent_accounts",
      "public.check_messages",
      "public.profiles"
    ],
    "altered_relations": [
      "public.loss_draft_tracking",
      "public.check_intake_items"
    ]
  },
  // SQL 169 (owner 2026-11-16, on deleting a check that has a ChecksOps charge: "Delete, keep charge (Recommended)"):
  // replaces check_billing_events_check_intake_item_id_fkey (FOREIGN KEY (check_intake_item_id) REFERENCES
  // public.check_intake_items(id) ON DELETE CASCADE, the Supabase inline key) with the same key ON DELETE SET NULL under
  // the same name, so deleting a check keeps its charges, unlinked. Accepted predecessor exactly the CASCADE key; the file
  // refuses a NOT NULL column, a missing key, a second key or another definition, and leaves an already SET NULL key as
  // it is. altered_relations: the table that holds the key. No function, trigger, policy, grant or column change; no
  // predecessor.
  sql169: {
    "key": "sql169",
    "label": "SQL 169",
    "choice": "sql169-check-billing-events-keep-charge-on-check-delete",
    "production_pin_rel": "ops/deployment-guard/sql169-check-billing-events-keep-charge-on-check-delete-production-apply.json",
    "script": "sql169-check-billing-events-keep-charge-on-check-delete-production-apply",
    "prerequisites": [
      "public.check_billing_events",
      "public.check_intake_items",
      "column public.check_billing_events.check_intake_item_id",
      "column public.check_intake_items.id"
    ],
    "predecessors": [],
    "functions": [],
    "constraints": [
      {
        "table": "public.check_billing_events",
        "name": "check_billing_events_check_intake_item_id_fkey",
        "def": "FOREIGN KEY (check_intake_item_id) REFERENCES public.check_intake_items(id) ON DELETE SET NULL"
      }
    ],
    "altered_relations": [
      "public.check_billing_events"
    ]
  },
  // SQL 170 (owner 2026-11-19, "Is there anyway for tenants to see if an email has been delivered and opened? For this
  // to show up near the payee signature request", then "Yeah build 1 and 2": the opened link and Resend's delivery
  // reports): eight columns on public.check_endorsements (the latest request email's Resend id, delivered, bounced with
  // its reason, marked as spam, and the link's first and last opening and count; link_open_count NOT NULL DEFAULT 0, the
  // rest nullable with no default; no column grant), the partial index check_endorsements_email_message_id_idx, and three
  // SECURITY DEFINER functions (search_path public, row_security off; EXECUTE checksops and the owner) the API calls:
  // aws_endorsement_email_sent, aws_endorsement_email_event and aws_endorsement_link_opened. definer_writes: the table
  // the functions update past RLS (the file's sql170_definer_cannot_write check). No predecessor; no policy, trigger,
  // table grant or other column change.
  sql170: {
    "key": "sql170",
    "label": "SQL 170",
    "choice": "sql170-check-endorsement-email-status",
    "production_pin_rel": "ops/deployment-guard/sql170-check-endorsement-email-status-production-apply.json",
    "script": "sql170-check-endorsement-email-status-production-apply",
    "prerequisites": [
      "public.check_endorsements",
      "role checksops",
      "column public.check_endorsements.id"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_endorsement_email_event(text, text, timestamp with time zone, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_endorsement_email_sent(uuid, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_endorsement_link_opened(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.check_endorsements"
    ],
    "added_columns": [
      {
        "table": "public.check_endorsements",
        "column": "email_message_id",
        "type": "text",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.check_endorsements",
        "column": "email_delivered_at",
        "type": "timestamp with time zone",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.check_endorsements",
        "column": "email_bounced_at",
        "type": "timestamp with time zone",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.check_endorsements",
        "column": "email_bounce_reason",
        "type": "text",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.check_endorsements",
        "column": "email_complained_at",
        "type": "timestamp with time zone",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.check_endorsements",
        "column": "link_first_opened_at",
        "type": "timestamp with time zone",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.check_endorsements",
        "column": "link_last_opened_at",
        "type": "timestamp with time zone",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.check_endorsements",
        "column": "link_open_count",
        "type": "integer",
        "notnull": true,
        "default": "0",
        "acl": []
      }
    ],
    "indexes": [
      {
        "table": "public.check_endorsements",
        "name": "check_endorsements_email_message_id_idx",
        "def": "CREATE INDEX check_endorsements_email_message_id_idx ON public.check_endorsements USING btree (email_message_id) WHERE (email_message_id IS NOT NULL)"
      }
    ],
    "altered_relations": [
      "public.check_endorsements"
    ]
  },
  // SQL 171 (owner 2026-11-19: app notifications when signatures are received, funds are disbursed or received, the
  // wallet changes, or a message arrives; the app side is PR 2016, src/lib/nativePush.ts): where the API keeps the phone
  // push tokens a signed-in user registers. One table, public.device_push_tokens (RLS on, no policy, no grant to anyone
  // but the owner, default privileges included, as SQL 118 and SQL 158), its unique token key and per-user index, and two
  // SECURITY DEFINER functions, aws_push_register_device(text, text) (returns uuid) and aws_push_unregister_device(text)
  // (returns boolean), search_path public, row_security off, EXECUTE checksops and the owner. Constraint and index texts
  // are as the catalog prints them. The functions write only the file's own table (no definer_writes); nothing reads the
  // tokens yet. No predecessor.
  sql171: {
    "key": "sql171",
    "label": "SQL 171",
    "choice": "sql171-device-push-tokens",
    "production_pin_rel": "ops/deployment-guard/sql171-device-push-tokens-production-apply.json",
    "script": "sql171-device-push-tokens-production-apply",
    "prerequisites": [
      "auth.uid()",
      "gen_random_uuid()",
      "role checksops"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_push_register_device(text, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_unregister_device(text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "tables": [
      {
        "name": "public.device_push_tokens",
        "rls": true,
        "forced": false,
        "columns": [
          [
            "id",
            "uuid",
            true,
            "gen_random_uuid()"
          ],
          [
            "user_id",
            "uuid",
            true,
            null
          ],
          [
            "platform",
            "text",
            true,
            null
          ],
          [
            "token",
            "text",
            true,
            null
          ],
          [
            "created_at",
            "timestamp with time zone",
            true,
            "now()"
          ],
          [
            "last_seen_at",
            "timestamp with time zone",
            true,
            "now()"
          ]
        ],
        "constraints": [
          [
            "device_push_tokens_pkey",
            "PRIMARY KEY (id)"
          ],
          [
            "device_push_tokens_platform",
            "CHECK ((platform = ANY (ARRAY['ios'::text, 'android'::text])))"
          ],
          [
            "device_push_tokens_token_key",
            "UNIQUE (token)"
          ],
          [
            "device_push_tokens_token_shape",
            "CHECK ((((length(token) >= 1) AND (length(token) <= 4096)) AND (token !~ '\\s'::text)))"
          ]
        ],
        "indexes": [
          [
            "device_push_tokens_pkey",
            "CREATE UNIQUE INDEX device_push_tokens_pkey ON public.device_push_tokens USING btree (id)"
          ],
          [
            "device_push_tokens_token_key",
            "CREATE UNIQUE INDEX device_push_tokens_token_key ON public.device_push_tokens USING btree (token)"
          ],
          [
            "device_push_tokens_user_idx",
            "CREATE INDEX device_push_tokens_user_idx ON public.device_push_tokens USING btree (user_id, last_seen_at DESC)"
          ]
        ],
        "acl": []
      }
    ]
  },
  // SQL 172 (owner 2026-11-23, "Yes build opened and clicked": Resend's opened and clicked events for a payee's
  // endorsement request email, next to Delivered): six columns on public.check_endorsements (the latest request email's
  // first and last opened time and open count, first and last clicked time and click count; the two counts NOT NULL
  // DEFAULT 0, the times nullable with no default; no column grant) and one SECURITY DEFINER function (search_path public,
  // row_security off; EXECUTE checksops and the owner) the API calls with Resend's verified events:
  // aws_endorsement_email_engagement. definer_writes: the table the function updates past RLS (the file's
  // sql172_definer_cannot_write check). Predecessor SQL 170 (its email_message_id and aws_endorsement_email_event, which
  // the file's own sql172_prerequisite_missing check also requires); none of SQL 170's objects is named or changed here.
  // No policy, trigger, index, table grant or other column change.
  sql172: {
    "key": "sql172",
    "label": "SQL 172",
    "choice": "sql172-check-endorsement-email-engagement",
    "production_pin_rel": "ops/deployment-guard/sql172-check-endorsement-email-engagement-production-apply.json",
    "script": "sql172-check-endorsement-email-engagement-production-apply",
    "prerequisites": [
      "public.check_endorsements",
      "role checksops",
      "column public.check_endorsements.id"
    ],
    "predecessors": [
      "sql170"
    ],
    "functions": [
      {
        "identity": "public.aws_endorsement_email_engagement(text, text, timestamp with time zone)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.check_endorsements"
    ],
    "added_columns": [
      {
        "table": "public.check_endorsements",
        "column": "email_first_opened_at",
        "type": "timestamp with time zone",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.check_endorsements",
        "column": "email_last_opened_at",
        "type": "timestamp with time zone",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.check_endorsements",
        "column": "email_open_count",
        "type": "integer",
        "notnull": true,
        "default": "0",
        "acl": []
      },
      {
        "table": "public.check_endorsements",
        "column": "email_first_clicked_at",
        "type": "timestamp with time zone",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.check_endorsements",
        "column": "email_last_clicked_at",
        "type": "timestamp with time zone",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.check_endorsements",
        "column": "email_click_count",
        "type": "integer",
        "notnull": true,
        "default": "0",
        "acl": []
      }
    ],
    "altered_relations": [
      "public.check_endorsements"
    ]
  },
  // SQL 173 (owner 2026-11-23, "Proceed with the per job build. Make sure it is for insurance jobs and cash jobs"; step 3
  // of the per-job design): job costs paid outside ChecksOps recorded against an insurance job (a claim) or a cash job,
  // for per-job profit. One table, public.job_expenses (exactly one of claim_id / cash_job_id, each a foreign key ON
  // DELETE CASCADE; category, amount, paid_by, text-length and idempotency-key CHECKs; soft delete; a per-tenant partial
  // unique idempotency key and two partial job indexes), RLS on, not forced, one SELECT policy TO authenticated in the
  // form of aws/rls/sql/12_final_select_policies.sql (aws_is_cross_tenant_reader() OR aws_can_access_tenant(tenant_id)),
  // no write policy, table ACL exactly SELECT for checksops and authenticated (every other non-owner grant revoked,
  // default privileges included, as SQL 141). Two SECURITY DEFINER functions (search_path public, row_security off;
  // EXECUTE checksops and the owner): aws_job_expense_add (p_user_id = auth.uid() and a member by SQL 90's
  // aws_can_write_tenant, as SQL 147; the claim by the API's claimBelongsToTenant rule, the cash job by its tenant_id;
  // idempotent on the key) returning jsonb, and aws_job_expense_delete (soft delete) returning boolean. They write only
  // the file's own table, which the login owns. definer_writes lists the three existing relations the file's own
  // sql173_definer_cannot_read check names (the add function reads claims, cash_jobs and check_intake_items past RLS),
  // as SQL 141 lists the relations its DEFINER reads; the new table cannot be listed (absent in the pre-state). The
  // foreign keys add only PostgreSQL's internal referential triggers on claims and cash_jobs (no altered_relations, as
  // SQL 141's on tenants). No predecessor in the release engine (SQL 90's aws_can_write_tenant(uuid) is a prerequisite).
  sql173: {
    "key": "sql173",
    "label": "SQL 173",
    "choice": "sql173-job-expenses",
    "production_pin_rel": "ops/deployment-guard/sql173-job-expenses-production-apply.json",
    "script": "sql173-job-expenses-production-apply",
    "prerequisites": [
      "public.claims",
      "public.cash_jobs",
      "public.check_intake_items",
      "public.tenant_users",
      "public.aws_can_write_tenant(uuid)",
      "public.aws_can_access_tenant(uuid)",
      "public.aws_is_cross_tenant_reader()",
      "auth.uid()",
      "gen_random_uuid()",
      "role checksops",
      "role authenticated",
      "column public.cash_jobs.id",
      "column public.cash_jobs.tenant_id",
      "column public.check_intake_items.claim_id",
      "column public.check_intake_items.tenant_id",
      "column public.claims.id",
      "column public.claims.org_id",
      "column public.tenant_users.tenant_id",
      "column public.tenant_users.user_id"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_job_expense_add(uuid, uuid, uuid, text, bigint, date, text, text, text, text, text, uuid)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"]
      },
      {
        "identity": "public.aws_job_expense_delete(uuid, uuid, uuid)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"]
      }
    ],
    "policies": [
      {
        "table": "public.job_expenses",
        "name": "aws_select_job_expenses",
        "cmd": "SELECT",
        "roles": ["authenticated"],
        "permissive": true,
        "qual": "(public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id))",
        "with_check": null
      }
    ],
    "tables": [
      {
        "name": "public.job_expenses",
        "rls": true,
        "forced": false,
        "columns": [
          ["id", "uuid", true, "gen_random_uuid()"],
          ["tenant_id", "uuid", true, null],
          ["claim_id", "uuid", false, null],
          ["cash_job_id", "uuid", false, null],
          ["category", "text", true, null],
          ["amount_cents", "bigint", true, null],
          ["expense_date", "date", true, null],
          ["paid_to", "text", false, null],
          ["paid_by", "text", false, null],
          ["notes", "text", false, null],
          ["receipt_path", "text", false, null],
          ["created_by", "uuid", false, null],
          ["created_at", "timestamp with time zone", true, "now()"],
          ["updated_at", "timestamp with time zone", true, "now()"],
          ["deleted_at", "timestamp with time zone", false, null],
          ["deleted_by", "uuid", false, null],
          ["idempotency_key", "text", false, null]
        ],
        "constraints": [
          ["job_expenses_amount", "CHECK (((amount_cents > 0) AND (amount_cents <= '100000000000'::bigint)))"],
          ["job_expenses_cash_job_id_fkey", "FOREIGN KEY (cash_job_id) REFERENCES public.cash_jobs(id) ON DELETE CASCADE"],
          ["job_expenses_category", "CHECK ((category = ANY (ARRAY['materials'::text, 'labor'::text, 'subcontractor'::text, 'permit'::text, 'equipment'::text, 'other'::text])))"],
          ["job_expenses_claim_id_fkey", "FOREIGN KEY (claim_id) REFERENCES public.claims(id) ON DELETE CASCADE"],
          ["job_expenses_idempotency_key_shape", "CHECK ((idempotency_key ~ '^[A-Za-z0-9_:-]{8,100}$'::text))"],
          ["job_expenses_one_job", "CHECK ((num_nonnulls(claim_id, cash_job_id) = 1))"],
          ["job_expenses_paid_by", "CHECK ((paid_by = ANY (ARRAY['company_card'::text, 'supplier_account'::text, 'cash'::text, 'check'::text, 'ach'::text, 'other'::text])))"],
          ["job_expenses_pkey", "PRIMARY KEY (id)"],
          ["job_expenses_text_lengths", "CHECK (((length(paid_to) <= 200) AND (length(notes) <= 2000) AND (length(receipt_path) <= 500)))"]
        ],
        "indexes": [
          ["job_expenses_pkey", "CREATE UNIQUE INDEX job_expenses_pkey ON public.job_expenses USING btree (id)"],
          ["job_expenses_tenant_cash_job_idx", "CREATE INDEX job_expenses_tenant_cash_job_idx ON public.job_expenses USING btree (tenant_id, cash_job_id) WHERE (deleted_at IS NULL)"],
          ["job_expenses_tenant_claim_idx", "CREATE INDEX job_expenses_tenant_claim_idx ON public.job_expenses USING btree (tenant_id, claim_id) WHERE (deleted_at IS NULL)"],
          ["job_expenses_tenant_idempotency_key", "CREATE UNIQUE INDEX job_expenses_tenant_idempotency_key ON public.job_expenses USING btree (tenant_id, idempotency_key) WHERE (idempotency_key IS NOT NULL)"]
        ],
        "acl": ["authenticated SELECT", "checksops SELECT"]
      }
    ],
    "definer_writes": [
      "public.claims",
      "public.cash_jobs",
      "public.check_intake_items"
    ]
  },
  // SQL 174: the one Check Alt deposit attempt stranded before the provider sign-in goes back to queued (owner
  // 2026-11-24, "start step 3"). Before PR 2068 markHttpAttempted ran before the Check Alt sign-in; the sign-in answered
  // 504 at 19:58 UTC, no deposit request was sent, and the row stayed 'submitting' with provider_http_attempted_at set.
  // One owner-only SECURITY DEFINER function, aws_checkalt_reset_stranded_attempt(timestamptz, timestamptz) (search_path
  // public, pg_temp; row_security off; EXECUTE for the owner only), which the file calls once for the minute 2026-11-24
  // 19:58 UTC: exactly one stranded attempt is reset, none is a no-op, more than one raises. The fingerprint is the
  // function's (the row is data); the data rule is the declared count checkalt_stranded_attempts_in_window (the
  // function's own matching rule, aggregate only: never ids, amounts or names) and the per-environment precondition
  // checkalt_stranded_attempt_in_window, as SQL 98's fee destination rule differs by environment: production must hold
  // exactly one such attempt before the apply (the PR 2067 inspect found one of 92), staging none (the row exists only in
  // production; the staging apply proves the file, the owner-only function and the zero-row path, owner 2026-11-24).
  // checkalt_reset_attempts_in_window counts the rows the function has already reset (informational, for the record).
  // definer_writes: the function updates checkalt_deposits and reads check_intake_items past RLS (row_security off). No
  // predecessor; the four status triggers on checkalt_deposits (SQL 120, 121, 123, 152) do nothing for submitting ->
  // queued, so none is a predecessor.
  sql174: {
    "key": "sql174",
    "label": "SQL 174",
    "choice": "sql174-checkalt-reset-stranded-attempt",
    "production_pin_rel": "ops/deployment-guard/sql174-checkalt-reset-stranded-attempt-production-apply.json",
    "script": "sql174-checkalt-reset-stranded-attempt-production-apply",
    "prerequisites": [
      "public.checkalt_deposits",
      "public.check_intake_items",
      "column public.check_intake_items.deposited_at",
      "column public.check_intake_items.id",
      "column public.checkalt_deposits.check_intake_item_id",
      "column public.checkalt_deposits.checkalt_reference",
      "column public.checkalt_deposits.created_at",
      "column public.checkalt_deposits.failure_class",
      "column public.checkalt_deposits.id",
      "column public.checkalt_deposits.last_error",
      "column public.checkalt_deposits.last_status_payload",
      "column public.checkalt_deposits.provider_http_attempted_at",
      "column public.checkalt_deposits.status",
      "column public.checkalt_deposits.updated_at"
    ],
    "predecessors": [],
    "counts": {
      "checkalt_stranded_attempts_in_window": {
        "requires": [
          "public.checkalt_deposits",
          "public.check_intake_items"
        ],
        "sql": "SELECT count(*)::int AS n FROM public.checkalt_deposits d\nJOIN public.check_intake_items c ON c.id = d.check_intake_item_id\nWHERE d.checkalt_reference IS NULL AND d.status = 'submitting'\nAND d.provider_http_attempted_at >= '2026-11-24 19:58:00+00'::timestamptz AND d.provider_http_attempted_at < '2026-11-24 19:59:00+00'::timestamptz\nAND d.created_at >= '2026-11-24 19:58:00+00'::timestamptz AND d.created_at < '2026-11-24 19:59:00+00'::timestamptz\nAND d.failure_class IS NULL AND d.last_error IS NULL AND d.last_status_payload->>'phase' = 'submitting'\nAND c.deposited_at IS NULL\nAND NOT EXISTS (SELECT 1 FROM public.checkalt_deposits o WHERE o.check_intake_item_id = d.check_intake_item_id AND o.id <> d.id)"
      },
      "checkalt_reset_attempts_in_window": {
        "requires": [
          "public.checkalt_deposits"
        ],
        "sql": "SELECT count(*)::int AS n FROM public.checkalt_deposits d\nWHERE d.status = 'queued' AND d.provider_http_attempted_at IS NULL AND d.checkalt_reference IS NULL\nAND d.created_at >= '2026-11-24 19:58:00+00'::timestamptz AND d.created_at < '2026-11-24 19:59:00+00'::timestamptz\nAND d.last_status_payload ? 'stranded_reset'"
      }
    },
    "extra_preconditions": [
      "checkalt_stranded_attempt_in_window"
    ],
    "functions": [
      {
        "identity": "public.aws_checkalt_reset_stranded_attempt(timestamp with time zone, timestamp with time zone)",
        "acl": [
          "owner EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.checkalt_deposits",
      "public.check_intake_items"
    ]
  },
  // SQL 175 (owner 2026-12-01: "For deductible build option A company settings. Platform tenant sets it. There should be
  // a drop down to select the type of company. If a company does both we will leave it as contractor so they see the
  // deductible."; option A is a company-level setting that says whether the company collects the deductible): a company
  // type on every tenant, contractor or public adjuster, set only by the platform owner; every existing and new tenant is
  // a contractor until the platform owner says otherwise (the operator's stated default, not objected to by the owner,
  // not the owner's words). New: tenants.company_type (text NOT
  // NULL DEFAULT 'contractor') and the CHECK tenants_company_type_valid. Replaced in place, both SQL 102's and defined by
  // no later migration: aws_tenant_profile_columns() (SQL 102's list plus company_type) and
  // aws_platform_owner_set_tenant_profile(uuid, jsonb) (SQL 102's body plus the company_type branch: a JSON string equal
  // to contractor or public_adjuster, else 22023 invalid_value), each with SQL 102's attributes and ACL (the file repeats
  // SQL 102's REVOKE from PUBLIC and GRANT to checksops and authenticated). The tenants column guard (SQL 154's body) and
  // SQL 102's audit trigger function read aws_tenant_profile_columns(), so the column is the platform owner's and audited
  // with no change to either; members get no write path (the guard's member list is not touched). Predecessor SQL 102,
  // which reads applied through SQL 154 (SQL 154 replaced its guard); SQL 175 supersedes SQL 102 too, so after SQL 175
  // SQL 102 counts as applied only while every other object of its own still matches: its guard as SQL 154 renders it and
  // these two functions as SQL 175 renders them (staging pin superseded_intended_sha256.sql102, the two replacements
  // composed on SQL 102's intended state; SQL 154's own value for SQL 102 names SQL 102's list and setter and stops
  // matching by design). No refuse_after is added to SQL 102: re-running SQL 102 puts back its list and setter, which
  // fails closed (nobody signed in could change company_type). Prerequisites the file's own that the spec format can
  // state (the file also requires the guard and audit triggers on tenants, enabled, and the guard reading the list).
  // definer_writes: the setter updates tenants past RLS, and that update fires SQL 102's audit trigger function, which
  // writes tenant_pricing_audit.
  sql175: {
    "key": "sql175",
    "label": "SQL 175",
    "choice": "sql175-tenant-company-type",
    "production_pin_rel": "ops/deployment-guard/sql175-tenant-company-type-production-apply.json",
    "script": "sql175-tenant-company-type-production-apply",
    "prerequisites": [
      "public.tenants",
      "public.tenant_pricing_audit",
      "public.aws_tenant_profile_columns()",
      "public.aws_platform_owner_set_tenant_profile(uuid, jsonb)",
      "public.aws_tenant_profile_audit_row()",
      "public.aws_tenants_member_column_guard()",
      "public.is_platform_owner()",
      "auth.uid()",
      "role checksops",
      "role authenticated",
      "column public.tenants.id"
    ],
    "predecessors": [
      "sql102"
    ],
    "supersedes": [
      "sql102"
    ],
    "functions": [
      {
        "identity": "public.aws_tenant_profile_columns()",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_platform_owner_set_tenant_profile(uuid, jsonb)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "added_columns": [
      {
        "table": "public.tenants",
        "column": "company_type",
        "type": "text",
        "notnull": true,
        "default": "'contractor'::text",
        "acl": []
      }
    ],
    "constraints": [
      {
        "table": "public.tenants",
        "name": "tenants_company_type_valid",
        "def": "CHECK ((company_type = ANY (ARRAY['contractor'::text, 'public_adjuster'::text])))"
      }
    ],
    "definer_writes": [
      "public.tenants",
      "public.tenant_pricing_audit"
    ],
    "altered_relations": [
      "public.tenants"
    ]
  },
  // SQL 176 (owner 2026-11-19, decisions 2026-12-03: phone notifications when a signature is received, funds are disbursed
  // or received, the wallet changes, or a message arrives; to everyone in the company that owns the check or transfer except
  // the person who did it, the text naming the amount and the person or company, within about a minute): the queue of app
  // push notifications and what fills it. One new table, public.push_outbox (RLS on, no policy, no grant to anyone but the
  // owner, default privileges included, as SQL 118, SQL 158 and SQL 171), its unique source key and due index; eleven
  // functions, all EXECUTE for the owner only except the sender's three: the internal insert aws_push_enqueue (SECURITY
  // DEFINER), aws_push_money_text and aws_push_actor (invoker helpers), the five SECURITY DEFINER trigger functions, and
  // aws_push_outbox_claim / aws_push_outbox_finish / aws_push_remove_tokens (SECURITY DEFINER, EXECUTE checksops and the
  // owner); and five AFTER triggers on existing tables (check_endorsements, signature_signers, payment_transfers,
  // check_messages, shared_check_messages), whose definitions are as pg_get_triggerdef prints them. aws_push_outbox_claim
  // returns TABLE(...), stated as pg_get_function_result renders it (SQL 117). Constraint and index texts are as the
  // catalog prints them. Predecessor SQL 171 (device_push_tokens, which the claim reads and remove_tokens deletes from).
  // Prerequisites: the file's own sql176_prerequisite_missing list that the spec format can state. definer_writes: the
  // existing relations the DEFINER functions reach past RLS as their owner (row_security off): device_push_tokens (read
  // and deleted), tenant_users, tenants, check_intake_items, signature_requests and shared_checks (read); push_outbox is
  // the file's own table, which the login owns. altered_relations: the five tables the file creates triggers on (DROP
  // TRIGGER needs their owner). No policy, column, grant or data change on any existing table.
  sql176: {
    "key": "sql176",
    "label": "SQL 176",
    "choice": "sql176-push-notification-outbox",
    "production_pin_rel": "ops/deployment-guard/sql176-push-notification-outbox-production-apply.json",
    "script": "sql176-push-notification-outbox-production-apply",
    "prerequisites": [
      "public.device_push_tokens",
      "public.tenant_users",
      "public.tenants",
      "public.check_intake_items",
      "public.check_endorsements",
      "public.signature_requests",
      "public.signature_signers",
      "public.payment_transfers",
      "public.check_messages",
      "public.shared_check_messages",
      "public.shared_checks",
      "auth.uid()",
      "gen_random_uuid()",
      "role checksops",
      "column public.device_push_tokens.user_id",
      "column public.device_push_tokens.platform",
      "column public.device_push_tokens.token",
      "column public.tenant_users.tenant_id",
      "column public.tenant_users.user_id",
      "column public.tenants.id",
      "column public.tenants.name",
      "column public.check_intake_items.id",
      "column public.check_intake_items.tenant_id",
      "column public.check_intake_items.uploaded_by",
      "column public.check_intake_items.check_number",
      "column public.check_intake_items.amount",
      "column public.check_endorsements.id",
      "column public.check_endorsements.check_id",
      "column public.check_endorsements.tenant_id",
      "column public.check_endorsements.payee_name",
      "column public.check_endorsements.status",
      "column public.signature_requests.id",
      "column public.signature_requests.created_by",
      "column public.signature_requests.document_name",
      "column public.signature_requests.check_intake_item_id",
      "column public.signature_signers.id",
      "column public.signature_signers.signature_request_id",
      "column public.signature_signers.signer_name",
      "column public.signature_signers.status",
      "column public.payment_transfers.id",
      "column public.payment_transfers.tenant_id",
      "column public.payment_transfers.destination_tenant_id",
      "column public.payment_transfers.status",
      "column public.payment_transfers.amount_cents",
      "column public.payment_transfers.check_id",
      "column public.payment_transfers.leg_role",
      "column public.payment_transfers.is_facilitator_fee",
      "column public.check_messages.id",
      "column public.check_messages.check_id",
      "column public.check_messages.sender_id",
      "column public.check_messages.body",
      "column public.check_messages.is_deleted",
      "column public.shared_check_messages.id",
      "column public.shared_check_messages.check_id",
      "column public.shared_check_messages.sender_user_id",
      "column public.shared_check_messages.body",
      "column public.shared_checks.check_id",
      "column public.shared_checks.source_tenant_id",
      "column public.shared_checks.target_tenant_id",
      "column public.shared_checks.revoked_at"
    ],
    "predecessors": [
      "sql171"
    ],
    "functions": [
      {
        "identity": "public.aws_push_enqueue(text, text, uuid, uuid, uuid, text, text, jsonb, text, uuid, text)",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_money_text(bigint)",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_actor()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_on_endorsement_signed()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_on_signer_signed()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_on_transfer_status()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_on_check_message()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_on_shared_check_message()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_outbox_claim(integer)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "TABLE(outbox_id uuid, kind text, title text, body text, data jsonb, devices jsonb)"
      },
      {
        "identity": "public.aws_push_outbox_finish(uuid, integer, integer, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_remove_tokens(text[])",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "tables": [
      {
        "name": "public.push_outbox",
        "rls": true,
        "forced": false,
        "columns": [
          [
            "id",
            "uuid",
            true,
            "gen_random_uuid()"
          ],
          [
            "kind",
            "text",
            true,
            null
          ],
          [
            "audience",
            "text",
            true,
            null
          ],
          [
            "tenant_id",
            "uuid",
            false,
            null
          ],
          [
            "user_id",
            "uuid",
            false,
            null
          ],
          [
            "exclude_user_id",
            "uuid",
            false,
            null
          ],
          [
            "title",
            "text",
            true,
            null
          ],
          [
            "body",
            "text",
            true,
            null
          ],
          [
            "data",
            "jsonb",
            true,
            "'{}'::jsonb"
          ],
          [
            "source_table",
            "text",
            true,
            null
          ],
          [
            "source_id",
            "uuid",
            true,
            null
          ],
          [
            "source_event",
            "text",
            true,
            null
          ],
          [
            "status",
            "text",
            true,
            "'pending'::text"
          ],
          [
            "attempts",
            "integer",
            true,
            "0"
          ],
          [
            "sent_count",
            "integer",
            true,
            "0"
          ],
          [
            "failed_count",
            "integer",
            true,
            "0"
          ],
          [
            "last_error",
            "text",
            false,
            null
          ],
          [
            "created_at",
            "timestamp with time zone",
            true,
            "now()"
          ],
          [
            "claimed_at",
            "timestamp with time zone",
            false,
            null
          ],
          [
            "finished_at",
            "timestamp with time zone",
            false,
            null
          ]
        ],
        "constraints": [
          [
            "push_outbox_body_len",
            "CHECK (((length(body) >= 1) AND (length(body) <= 400)))"
          ],
          [
            "push_outbox_has_audience",
            "CHECK (((tenant_id IS NOT NULL) OR (user_id IS NOT NULL)))"
          ],
          [
            "push_outbox_kind",
            "CHECK ((kind = ANY (ARRAY['signature'::text, 'money'::text, 'wallet'::text, 'message'::text])))"
          ],
          [
            "push_outbox_pkey",
            "PRIMARY KEY (id)"
          ],
          [
            "push_outbox_source_key",
            "UNIQUE (source_table, source_id, source_event, audience)"
          ],
          [
            "push_outbox_status",
            "CHECK ((status = ANY (ARRAY['pending'::text, 'sending'::text, 'sent'::text, 'failed'::text, 'no_devices'::text, 'expired'::text])))"
          ],
          [
            "push_outbox_title_len",
            "CHECK (((length(title) >= 1) AND (length(title) <= 120)))"
          ]
        ],
        "indexes": [
          [
            "push_outbox_due_idx",
            "CREATE INDEX push_outbox_due_idx ON public.push_outbox USING btree (created_at) WHERE (status = ANY (ARRAY['pending'::text, 'sending'::text]))"
          ],
          [
            "push_outbox_pkey",
            "CREATE UNIQUE INDEX push_outbox_pkey ON public.push_outbox USING btree (id)"
          ],
          [
            "push_outbox_source_key",
            "CREATE UNIQUE INDEX push_outbox_source_key ON public.push_outbox USING btree (source_table, source_id, source_event, audience)"
          ]
        ],
        "acl": []
      }
    ],
    "triggers": [
      {
        "table": "public.check_endorsements",
        "name": "aws_push_endorsement_signed",
        "def": "CREATE TRIGGER aws_push_endorsement_signed AFTER INSERT OR UPDATE OF status ON public.check_endorsements FOR EACH ROW EXECUTE FUNCTION public.aws_push_on_endorsement_signed()"
      },
      {
        "table": "public.signature_signers",
        "name": "aws_push_signer_signed",
        "def": "CREATE TRIGGER aws_push_signer_signed AFTER INSERT OR UPDATE OF status ON public.signature_signers FOR EACH ROW EXECUTE FUNCTION public.aws_push_on_signer_signed()"
      },
      {
        "table": "public.payment_transfers",
        "name": "aws_push_transfer_status",
        "def": "CREATE TRIGGER aws_push_transfer_status AFTER INSERT OR UPDATE OF status ON public.payment_transfers FOR EACH ROW EXECUTE FUNCTION public.aws_push_on_transfer_status()"
      },
      {
        "table": "public.check_messages",
        "name": "aws_push_check_message",
        "def": "CREATE TRIGGER aws_push_check_message AFTER INSERT ON public.check_messages FOR EACH ROW EXECUTE FUNCTION public.aws_push_on_check_message()"
      },
      {
        "table": "public.shared_check_messages",
        "name": "aws_push_shared_check_message",
        "def": "CREATE TRIGGER aws_push_shared_check_message AFTER INSERT ON public.shared_check_messages FOR EACH ROW EXECUTE FUNCTION public.aws_push_on_shared_check_message()"
      }
    ],
    "definer_writes": [
      "public.device_push_tokens",
      "public.tenant_users",
      "public.tenants",
      "public.check_intake_items",
      "public.signature_requests",
      "public.shared_checks"
    ],
    "altered_relations": [
      "public.check_endorsements",
      "public.signature_signers",
      "public.payment_transfers",
      "public.check_messages",
      "public.shared_check_messages"
    ]
  },
  // SQL 177 (owner 2026-12-03: "I send a form directly to check alt which is why i need to see the EIN, account and
  // routing number. I cant view it in Moov so i need to be able to see it from platform admin compliance and docs for the
  // tenant"): the full bank account and routing numbers of a Moov bank, kept only as KMS ciphertext ('kms:v1:...', as
  // SQL 91's ein_ciphertext). public.payment_provider_methods (SQL 91) gains account_number_ciphertext and
  // routing_number_ciphertext (text, nullable, no default, no column grant: SQL 105's table grants cover them) and the
  // CHECKs payment_provider_methods_account_number_ciphertext_check and ..._routing_number_ciphertext_check (NULL or
  // LIKE 'kms:v1:%'; constraint texts as the catalog prints them). No function, policy, trigger, grant or row change.
  // Predecessor SQL 91 (routing_last_four, which the file requires). SQL 91 fingerprints only its own column and CHECK
  // on this table (routing_last_four), not the table's full column list, so SQL 177 supersedes nothing: SQL 91 keeps
  // reading applied by its own fingerprint. Prerequisites: the file's own sql177_prerequisite_missing list.
  // altered_relations: ALTER TABLE needs the table's owner.
  sql177: {
    "key": "sql177",
    "label": "SQL 177",
    "choice": "sql177-bank-account-number-ciphertext",
    "production_pin_rel": "ops/deployment-guard/sql177-bank-account-number-ciphertext-production-apply.json",
    "script": "sql177-bank-account-number-ciphertext-production-apply",
    "prerequisites": [
      "public.payment_provider_methods",
      "column public.payment_provider_methods.routing_last_four",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [
      "sql91"
    ],
    "functions": [],
    "added_columns": [
      {
        "table": "public.payment_provider_methods",
        "column": "account_number_ciphertext",
        "type": "text",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.payment_provider_methods",
        "column": "routing_number_ciphertext",
        "type": "text",
        "notnull": false,
        "default": null,
        "acl": []
      }
    ],
    "constraints": [
      {
        "table": "public.payment_provider_methods",
        "name": "payment_provider_methods_account_number_ciphertext_check",
        "def": "CHECK (((account_number_ciphertext IS NULL) OR (account_number_ciphertext ~~ 'kms:v1:%'::text)))"
      },
      {
        "table": "public.payment_provider_methods",
        "name": "payment_provider_methods_routing_number_ciphertext_check",
        "def": "CHECK (((routing_number_ciphertext IS NULL) OR (routing_number_ciphertext ~~ 'kms:v1:%'::text)))"
      }
    ],
    "altered_relations": [
      "public.payment_provider_methods"
    ]
  },
  // SQL 178 (owner 2026-12-04: "partners shared on a check cannot send a message . it says new row violates row-level
  // security policy for table "shared_check_messages""): the only write policy on public.shared_check_messages
  // (aws/rls/sql/24, aws_write_shared_check_messages FOR ALL on aws_can_write_check, narrowed by SQL 90 to the check's
  // own company) refused a partner's message, though the API (executeSharedCheckMessages) admits a member of a company on
  // an unrevoked share. The file adds one PERMISSIVE policy, aws_partner_insert_shared_check_messages FOR INSERT TO
  // authenticated WITH CHECK (sender_user_id = auth.uid() AND aws_can_write_tenant(sender_tenant_id) AND an unrevoked
  // shared_checks row for the check names sender_tenant_id as source or target), with its COMMENT (policy_comments: DROP
  // + CREATE POLICY would lose it). The owner policy and the SELECT policy are not changed (the unrelated snapshot holds
  // them). The pre-state is derivable (the policy absent). No predecessor: aws_can_write_tenant is a prerequisite (SQL
  // 90's membership-only form, applied in production; SQL 101 supersedes SQL 90's fingerprint). altered_relations: CREATE
  // POLICY needs the table owner. extra_preconditions / counts (read-only catalog counts, never rows): RLS on the ordinary
  // table and its three uuid columns (the file raises sql178_* otherwise). No function, table, column, grant or trigger.
  sql178: {
    "key": "sql178",
    "label": "SQL 178",
    "choice": "sql178-partner-shared-check-messages",
    "production_pin_rel": "ops/deployment-guard/sql178-partner-shared-check-messages-production-apply.json",
    "script": "sql178-partner-shared-check-messages-production-apply",
    "render": {
      "policy_comments": true
    },
    "prerequisites": [
      "public.shared_check_messages",
      "column public.shared_check_messages.check_id",
      "column public.shared_check_messages.sender_user_id",
      "column public.shared_check_messages.sender_tenant_id",
      "public.shared_checks",
      "column public.shared_checks.check_id",
      "column public.shared_checks.source_tenant_id",
      "column public.shared_checks.target_tenant_id",
      "column public.shared_checks.revoked_at",
      "auth.uid()",
      "public.aws_can_write_tenant(uuid)",
      "role authenticated"
    ],
    "predecessors": [],
    "extra_preconditions": [
      "shared_check_messages_rls_enabled",
      "shared_check_messages_sender_columns_uuid"
    ],
    "counts": {
      "shared_check_messages_rls_enabled": {
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('public.shared_check_messages') AND c.relkind = 'r' AND c.relrowsecurity"
      },
      "shared_check_messages_sender_columns_uuid": {
        "sql": "SELECT (count(*) = 3)::int AS n FROM pg_catalog.pg_attribute a WHERE a.attrelid = pg_catalog.to_regclass('public.shared_check_messages') AND a.attname IN ('check_id', 'sender_user_id', 'sender_tenant_id') AND NOT a.attisdropped AND a.atttypid = 'pg_catalog.uuid'::pg_catalog.regtype"
      }
    },
    "functions": [],
    "policies": [
      {
        "table": "public.shared_check_messages",
        "name": "aws_partner_insert_shared_check_messages",
        "cmd": "INSERT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": null,
        "with_check": "((sender_user_id = auth.uid()) AND public.aws_can_write_tenant(sender_tenant_id) AND (EXISTS ( SELECT 1 FROM public.shared_checks sc WHERE ((sc.check_id = shared_check_messages.check_id) AND (sc.revoked_at IS NULL) AND ((shared_check_messages.sender_tenant_id = sc.source_tenant_id) OR (shared_check_messages.sender_tenant_id = sc.target_tenant_id))))))",
        "comment": "SQL 178: a member of a company on an unrevoked share of the check (source or target) adds its own message, as that company. INSERT only; UPDATE and DELETE stay owner-only (aws_write_shared_check_messages)."
      }
    ],
    "altered_relations": [
      "public.shared_check_messages"
    ]
  },
  // SQL 179 (owner 2026-12-04: "Under each individual tenant go to integrations and add areas for FI Key, busUnitID,
  // busUnitName."; Check Alt then had every tenant registered with the owner's own ssoKey and FI key, so only the business
  // unit is per tenant; "start the migration PR"): a Check Alt business unit on each tenant's Check Alt account, set only
  // by the platform owner. public.checkalt_tenant_accounts gains bus_unit_id and bus_unit_name (text, nullable, no
  // default, no column grant) and the CHECKs checkalt_tenant_accounts_bus_unit_id_valid (1 to 18 digits) and
  // ..._bus_unit_name_valid (1 to 200 characters, trimmed, no control characters), constraint texts as the catalog prints
  // them (observed on PostgreSQL 16). New function public.aws_platform_owner_set_checkalt_business_unit(uuid, jsonb)
  // (plpgsql, VOLATILE, SECURITY DEFINER, search_path = public, pg_temp, row_security = off; EXECUTE checksops and
  // authenticated, PUBLIC revoked, as SQL 81's writer): the platform owner sets or clears the two values on an existing
  // account; it never creates one and never touches the registration, enabled or auto_approve_* fields. The column and
  // function comments are not fingerprinted (the engine renders policy comments only). No predecessor: no migration under
  // aws/workflows/sql fingerprints a column, constraint or function of this file (SQL 90 fingerprints only the table's
  // write policy, which this file leaves as it is; SQL 126 names the table as a prerequisite; SQL 81 only defines its
  // writer function, which this file neither reads nor changes); the table, its columns and is_platform_owner() (SQL 137) are
  // prerequisites. Prerequisites: the file's own sql179_prerequisite_missing list that the spec format can state; the
  // rest (RLS on the table, a unique index on tenant_id alone) are extra_preconditions read as catalog counts (never
  // rows), each exactly 1, null failing closed. definer_writes: the setter updates the table past RLS as its owner.
  // altered_relations: ALTER TABLE needs the table's owner. No policy, trigger, grant or row change.
  sql179: {
    "key": "sql179",
    "label": "SQL 179",
    "choice": "sql179-checkalt-tenant-business-unit",
    "production_pin_rel": "ops/deployment-guard/sql179-checkalt-tenant-business-unit-production-apply.json",
    "script": "sql179-checkalt-tenant-business-unit-production-apply",
    "prerequisites": [
      "public.checkalt_tenant_accounts",
      "column public.checkalt_tenant_accounts.tenant_id",
      "column public.checkalt_tenant_accounts.updated_at",
      "public.is_platform_owner()",
      "role checksops",
      "role authenticated"
    ],
    "predecessors": [],
    "extra_preconditions": [
      "checkalt_tenant_accounts_rls_enabled",
      "checkalt_tenant_accounts_tenant_id_unique"
    ],
    "counts": {
      "checkalt_tenant_accounts_rls_enabled": {
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('public.checkalt_tenant_accounts') AND c.relkind = 'r' AND c.relrowsecurity"
      },
      "checkalt_tenant_accounts_tenant_id_unique": {
        "sql": "SELECT (count(*) > 0)::int AS n FROM pg_catalog.pg_index i JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0] WHERE i.indrelid = pg_catalog.to_regclass('public.checkalt_tenant_accounts') AND i.indisunique AND i.indnkeyatts = 1 AND i.indpred IS NULL AND a.attname = 'tenant_id' AND a.atttypid = 'pg_catalog.uuid'::pg_catalog.regtype"
      }
    },
    "functions": [
      {
        "identity": "public.aws_platform_owner_set_checkalt_business_unit(uuid, jsonb)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "added_columns": [
      {
        "table": "public.checkalt_tenant_accounts",
        "column": "bus_unit_id",
        "type": "text",
        "notnull": false,
        "default": null,
        "acl": []
      },
      {
        "table": "public.checkalt_tenant_accounts",
        "column": "bus_unit_name",
        "type": "text",
        "notnull": false,
        "default": null,
        "acl": []
      }
    ],
    "constraints": [
      {
        "table": "public.checkalt_tenant_accounts",
        "name": "checkalt_tenant_accounts_bus_unit_id_valid",
        "def": "CHECK (((bus_unit_id IS NULL) OR (bus_unit_id ~ '^[0-9]{1,18}$'::text)))"
      },
      {
        "table": "public.checkalt_tenant_accounts",
        "name": "checkalt_tenant_accounts_bus_unit_name_valid",
        "def": "CHECK (((bus_unit_name IS NULL) OR (((char_length(bus_unit_name) >= 1) AND (char_length(bus_unit_name) <= 200)) AND (bus_unit_name = btrim(bus_unit_name)) AND (bus_unit_name !~ '[[:cntrl:]]'::text))))"
      }
    ],
    "definer_writes": [
      "public.checkalt_tenant_accounts"
    ],
    "altered_relations": [
      "public.checkalt_tenant_accounts"
    ]
  },
  // SQL 180 (owner 2026-12-05: "Can you just have the customer name, Jon Smith? I don't want that subject line or any
  // line to get dragged out longer than it needs to be. ... if money has been received to your wallet, the subject line
  // should show the partner's name who sent you money, if an invoice was paid, it should show the business name or
  // customer name who paid the invoice."): phone notifications lead with the name. Replaced in place, all SQL 176's and
  // defined by no other release migration: the five trigger functions (aws_push_on_endorsement_signed,
  // aws_push_on_signer_signed, aws_push_on_transfer_status, aws_push_on_check_message, aws_push_on_shared_check_message),
  // with SQL 176's attributes and ACL (plpgsql, VOLATILE, SECURITY DEFINER, search_path = public, row_security = off;
  // owner EXECUTE only) and only the title, the body and the warning code changed; SQL 176's triggers on them are not
  // touched. New: aws_push_short_name(text) (sql, IMMUTABLE), aws_push_insured_from_payee_line(text) (plpgsql,
  // IMMUTABLE), aws_push_check_customer(uuid) (sql, STABLE), all invoker with search_path = public and owner EXECUTE
  // only, and the SECURITY DEFINER trigger function aws_push_on_invoice_paid() with its AFTER INSERT OR UPDATE OF status
  // trigger aws_push_invoice_paid on public.moov_invoices (as pg_get_triggerdef prints it). Predecessor SQL 176 (the
  // outbox, aws_push_enqueue, aws_push_money_text, aws_push_actor and the five functions this file replaces); SQL 180
  // supersedes SQL 176 too, so after SQL 180 SQL 176 counts as applied only while every other object of its own still
  // matches: its table, its other six functions and its five triggers as SQL 176 renders them and the five trigger
  // functions as SQL 180 renders them (staging pin superseded_intended_sha256.sql176). No refuse_after is added to SQL
  // 176: re-running SQL 176 only puts back its own notification text. Prerequisites: the file's own
  // sql180_prerequisite_missing list. definer_writes: the existing relations the DEFINER trigger functions read past RLS
  // as their owner (row_security off, inherited by the invoker helpers they call): check_intake_items, claims,
  // check_payees, signature_requests, tenants and shared_checks. altered_relations: moov_invoices, which the file creates
  // a trigger on (DROP TRIGGER needs its owner). No table, column, policy, grant or data change.
  sql180: {
    "key": "sql180",
    "label": "SQL 180",
    "choice": "sql180-push-notification-names",
    "production_pin_rel": "ops/deployment-guard/sql180-push-notification-names-production-apply.json",
    "script": "sql180-push-notification-names-production-apply",
    "prerequisites": [
      "public.push_outbox",
      "public.aws_push_enqueue(text, text, uuid, uuid, uuid, text, text, jsonb, text, uuid, text)",
      "public.aws_push_money_text(bigint)",
      "public.aws_push_actor()",
      "public.aws_push_on_endorsement_signed()",
      "public.aws_push_on_signer_signed()",
      "public.aws_push_on_transfer_status()",
      "public.aws_push_on_check_message()",
      "public.aws_push_on_shared_check_message()",
      "public.tenants",
      "public.claims",
      "public.check_intake_items",
      "public.check_payees",
      "public.check_endorsements",
      "public.signature_requests",
      "public.signature_signers",
      "public.payment_transfers",
      "public.check_messages",
      "public.shared_check_messages",
      "public.shared_checks",
      "public.moov_invoices",
      "column public.tenants.id",
      "column public.tenants.name",
      "column public.claims.id",
      "column public.claims.policyholder_name",
      "column public.check_intake_items.id",
      "column public.check_intake_items.tenant_id",
      "column public.check_intake_items.uploaded_by",
      "column public.check_intake_items.check_number",
      "column public.check_intake_items.amount",
      "column public.check_intake_items.claim_id",
      "column public.check_intake_items.payee_line",
      "column public.check_payees.check_id",
      "column public.check_payees.payee_name",
      "column public.check_payees.payee_type",
      "column public.check_endorsements.id",
      "column public.check_endorsements.check_id",
      "column public.check_endorsements.tenant_id",
      "column public.check_endorsements.status",
      "column public.signature_requests.id",
      "column public.signature_requests.created_by",
      "column public.signature_requests.document_name",
      "column public.signature_requests.check_intake_item_id",
      "column public.signature_signers.id",
      "column public.signature_signers.signature_request_id",
      "column public.signature_signers.signer_name",
      "column public.signature_signers.status",
      "column public.payment_transfers.id",
      "column public.payment_transfers.tenant_id",
      "column public.payment_transfers.destination_tenant_id",
      "column public.payment_transfers.status",
      "column public.payment_transfers.amount_cents",
      "column public.payment_transfers.check_id",
      "column public.payment_transfers.leg_role",
      "column public.payment_transfers.is_facilitator_fee",
      "column public.check_messages.id",
      "column public.check_messages.check_id",
      "column public.check_messages.sender_id",
      "column public.check_messages.body",
      "column public.check_messages.is_deleted",
      "column public.shared_check_messages.id",
      "column public.shared_check_messages.check_id",
      "column public.shared_check_messages.sender_user_id",
      "column public.shared_check_messages.body",
      "column public.shared_checks.check_id",
      "column public.shared_checks.source_tenant_id",
      "column public.shared_checks.target_tenant_id",
      "column public.shared_checks.revoked_at",
      "column public.moov_invoices.id",
      "column public.moov_invoices.tenant_id",
      "column public.moov_invoices.customer_name",
      "column public.moov_invoices.invoice_number",
      "column public.moov_invoices.total_amount",
      "column public.moov_invoices.paid_amount",
      "column public.moov_invoices.status"
    ],
    "predecessors": [
      "sql176"
    ],
    "supersedes": [
      "sql176"
    ],
    "functions": [
      {
        "identity": "public.aws_push_short_name(text)",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_insured_from_payee_line(text)",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_check_customer(uuid)",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_on_endorsement_signed()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_on_signer_signed()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_on_transfer_status()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_on_check_message()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_on_shared_check_message()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_on_invoice_paid()",
        "acl": [
          "owner EXECUTE"
        ]
      }
    ],
    "triggers": [
      {
        "table": "public.moov_invoices",
        "name": "aws_push_invoice_paid",
        "def": "CREATE TRIGGER aws_push_invoice_paid AFTER INSERT OR UPDATE OF status ON public.moov_invoices FOR EACH ROW EXECUTE FUNCTION public.aws_push_on_invoice_paid()"
      }
    ],
    "definer_writes": [
      "public.check_intake_items",
      "public.claims",
      "public.check_payees",
      "public.signature_requests",
      "public.tenants",
      "public.shared_checks"
    ],
    "altered_relations": [
      "public.moov_invoices"
    ]
  },
  // SQL 181 (owner 2026-12-05: "I also want notifications for claim check files that are in outstanding. If there is a
  // claim check file that has outstanding money for more than 30 days, a notification should be sent to all users and
  // partners with the customer name and the subject line, advising there is outstanding funds for that claim"; then 30
  // days from the last check, again every 30 days, partners with an active share, "Outstanding deductible is for
  // contractors only to show"): outstanding-funds reminders. One new table, public.push_outstanding_runs (the days the
  // scan ran; RLS on, no policy, no grant to anyone but the owner, default privileges included, as SQL 176's push_outbox),
  // its primary key; three new functions, all EXECUTE for the owner only: aws_push_claim_customer(uuid, uuid) (sql,
  // STABLE, invoker), aws_push_outstanding_scan(timestamptz) and aws_push_outstanding_daily() (plpgsql, VOLATILE,
  // SECURITY DEFINER, search_path = public, row_security = off). Replaced in place, SQL 176's and defined by no other
  // release migration: aws_push_outbox_claim(integer), with SQL 176's attributes, result and ACL (the file repeats the
  // REVOKE from PUBLIC and the GRANT to checksops) and SQL 176's body after one call to aws_push_outstanding_daily(). The
  // fingerprint is the catalog (bodies, attributes, ACLs, the table's columns, RLS, constraints, indexes and grants), never
  // a row, so it does not depend on the time of day the daily gate (9:00 America/New_York) reads. Predecessors SQL 176 (the
  // outbox, aws_push_enqueue, aws_push_money_text and the function this file replaces) and SQL 180 (aws_push_short_name,
  // aws_push_insured_from_payee_line); SQL 181 supersedes SQL 176 too, so after SQL 181 SQL 176 counts as applied only
  // while every other object of its own still matches: its table, its other functions and its five triggers as SQL 176
  // renders them, its five trigger functions as SQL 180 renders them and aws_push_outbox_claim as SQL 181 renders it
  // (staging pin superseded_intended_sha256.sql176, both replacements composed on SQL 176's intended state; SQL 180's own
  // value for SQL 176 names SQL 176's claim and stops matching by design). No refuse_after is added to SQL 176 or SQL 180:
  // re-running SQL 176 only puts back its own claim (no reminders), which fails closed. tenants.company_type (SQL 175) is a
  // column prerequisite, not a predecessor (as the file checks it). Prerequisites: the file's own
  // sql181_prerequisite_missing list. definer_writes: the existing relations the DEFINER functions read past RLS as their
  // owner (row_security off, inherited by the invoker helper they call): device_push_tokens and tenant_users (the claim and
  // aws_push_enqueue), tenants, claims, check_intake_items, check_payees, shared_checks and claim_settlements (the scan);
  // push_outbox and push_outstanding_runs are owned by the login. No trigger, policy, column or data change on any
  // existing table; no altered relation.
  sql181: {
    "key": "sql181",
    "label": "SQL 181",
    "choice": "sql181-push-outstanding-reminders",
    "production_pin_rel": "ops/deployment-guard/sql181-push-outstanding-reminders-production-apply.json",
    "script": "sql181-push-outstanding-reminders-production-apply",
    "prerequisites": [
      "public.push_outbox",
      "public.aws_push_enqueue(text, text, uuid, uuid, uuid, text, text, jsonb, text, uuid, text)",
      "public.aws_push_money_text(bigint)",
      "public.aws_push_outbox_claim(integer)",
      "public.aws_push_short_name(text)",
      "public.aws_push_insured_from_payee_line(text)",
      "public.device_push_tokens",
      "public.tenants",
      "public.tenant_users",
      "public.claims",
      "public.check_intake_items",
      "public.check_payees",
      "public.shared_checks",
      "public.claim_settlements",
      "column public.tenants.id",
      "column public.tenants.company_type",
      "column public.tenant_users.tenant_id",
      "column public.tenant_users.user_id",
      "column public.claims.id",
      "column public.claims.claim_number",
      "column public.claims.policyholder_name",
      "column public.check_intake_items.id",
      "column public.check_intake_items.tenant_id",
      "column public.check_intake_items.claim_id",
      "column public.check_intake_items.amount",
      "column public.check_intake_items.created_at",
      "column public.check_intake_items.payee_line",
      "column public.check_payees.check_id",
      "column public.check_payees.payee_name",
      "column public.check_payees.payee_type",
      "column public.shared_checks.check_id",
      "column public.shared_checks.source_tenant_id",
      "column public.shared_checks.target_tenant_id",
      "column public.shared_checks.revoked_at",
      "column public.claim_settlements.id",
      "column public.claim_settlements.claim_id",
      "column public.claim_settlements.replacement_cost_value",
      "column public.claim_settlements.non_recoverable_depreciation",
      "column public.claim_settlements.deductible",
      "column public.claim_settlements.other_structures_rcv",
      "column public.claim_settlements.other_structures_non_recoverable_depreciation",
      "column public.claim_settlements.other_structures_deductible",
      "column public.claim_settlements.pwi_rcv",
      "column public.claim_settlements.pwi_non_recoverable_depreciation",
      "column public.claim_settlements.personal_property_rcv",
      "column public.claim_settlements.personal_property_non_recoverable_depreciation",
      "column public.claim_settlements.ale_rcv",
      "column public.claim_settlements.ale_non_recoverable_depreciation",
      "column public.claim_settlements.supplement_expected"
    ],
    "predecessors": [
      "sql176",
      "sql180"
    ],
    "supersedes": [
      "sql176"
    ],
    "functions": [
      {
        "identity": "public.aws_push_claim_customer(uuid, uuid)",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_outstanding_scan(timestamp with time zone)",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_outstanding_daily()",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_push_outbox_claim(integer)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "TABLE(outbox_id uuid, kind text, title text, body text, data jsonb, devices jsonb)"
      }
    ],
    "tables": [
      {
        "name": "public.push_outstanding_runs",
        "rls": true,
        "forced": false,
        "columns": [
          [
            "run_date",
            "date",
            true,
            null
          ],
          [
            "ran_at",
            "timestamp with time zone",
            true,
            "now()"
          ],
          [
            "queued",
            "integer",
            false,
            null
          ]
        ],
        "constraints": [
          [
            "push_outstanding_runs_pkey",
            "PRIMARY KEY (run_date)"
          ]
        ],
        "indexes": [
          [
            "push_outstanding_runs_pkey",
            "CREATE UNIQUE INDEX push_outstanding_runs_pkey ON public.push_outstanding_runs USING btree (run_date)"
          ]
        ],
        "acl": []
      }
    ],
    "definer_writes": [
      "public.device_push_tokens",
      "public.tenant_users",
      "public.tenants",
      "public.claims",
      "public.check_intake_items",
      "public.check_payees",
      "public.shared_checks",
      "public.claim_settlements"
    ]
  },
  // SQL 182 (owner 2026-12-05, "Option 1"): public.claim_settlements.supplement_expected, numeric(12,2) NOT NULL DEFAULT
  // 0 as supabase/migrations/20260607000000_claim_check_tracking.sql defined it and the website already reads it. The
  // AWS databases never had it: SQL 181's staging read-live (run 47529251184) reported prerequisites_missing column
  // public.claim_settlements.supplement_expected, so SQL 182 is applied before SQL 181 in each environment. Type and
  // default as format_type and pg_get_expr print them. No column grant: nothing writes the column (the settlement writer
  // and SQL 53 name only the category amounts), and a table-level SELECT covers a new column; the file refuses when
  // checksops or authenticated reads the table through column grants only (sql182_column_level_select), and the count
  // claim_settlements_column_only_select_roles reports that case in the inspect beforehand (reported, not a stop of its
  // own; the file's refusal is the stop). No predecessor: claim_settlements came from the restored database, no AWS
  // migration fingerprints its columns, so SQL 182 supersedes nothing. Prerequisites: the file's own
  // sql182_prerequisite_missing list. altered_relations: ALTER TABLE needs the table's owner.
  sql182: {
    "key": "sql182",
    "label": "SQL 182",
    "choice": "sql182-claim-settlements-supplement-expected",
    "production_pin_rel": "ops/deployment-guard/sql182-claim-settlements-supplement-expected-production-apply.json",
    "script": "sql182-claim-settlements-supplement-expected-production-apply",
    "prerequisites": [
      "public.claim_settlements",
      "column public.claim_settlements.claim_id"
    ],
    "predecessors": [],
    "counts": {
      "claim_settlements_column_only_select_roles": {
        "requires": [
          "public.claim_settlements"
        ],
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_roles r WHERE r.rolname IN ('checksops', 'authenticated') AND NOT pg_catalog.has_table_privilege(r.oid, 'public.claim_settlements'::pg_catalog.regclass, 'SELECT') AND pg_catalog.has_any_column_privilege(r.oid, 'public.claim_settlements'::pg_catalog.regclass, 'SELECT')"
      }
    },
    "functions": [],
    "added_columns": [
      {
        "table": "public.claim_settlements",
        "column": "supplement_expected",
        "type": "numeric(12,2)",
        "notnull": true,
        "default": "0",
        "acl": []
      }
    ],
    "altered_relations": [
      "public.claim_settlements"
    ]
  },
  // SQL 183 (owner 2026-12-06: Monitored Claims "Inspection set (date), % work complete", "The tenant well enter the %
  // complete", and "It should go back to the same agent who handled the original request."): four nullable columns on
  // public.loss_draft_tracking (inspection_date date, work_complete_pct smallint with CHECK
  // loss_draft_tracking_work_complete_pct_range 0..100, work_complete_updated_at timestamptz, work_complete_updated_by
  // uuid; no default), each with column UPDATE for checksops and authenticated (the roles SQL 50 and SQL 134 grant the
  // table's column UPDATE to; a table-level SELECT and INSERT already cover a new column), and one new SECURITY DEFINER
  // function, public.aws_loss_draft_return_to_mortgage_agent(uuid, text) (plpgsql, VOLATILE, search_path public,
  // pg_temp, RETURNS jsonb): a member of the loss draft's tenant reopens its check's most recent completed Mortgage Desk
  // request for the same agent and writes one mortgage_ops_request_audit row. EXECUTE checksops and the owner (PUBLIC,
  // anon, authenticated and service_role revoked, as SQL 166). Prerequisites: the file's own sql183_prerequisite_missing
  // list. definer_writes: the five relations the file's sql183_definer_cannot_reach check names. The count
  // loss_draft_tracking_unexpected_grant_roles reports the file's sql183_unexpected_grants case in the inspect
  // beforehand (reported, not a stop of its own; the file's refusal is the stop). No predecessor: SQL 90's
  // aws_is_tenant_member and has_role are prerequisites, and no earlier release file is replaced, so SQL 183 supersedes
  // nothing. altered_relations: ALTER TABLE needs the table's owner.
  sql183: {
    "key": "sql183",
    "label": "SQL 183",
    "choice": "sql183-loss-draft-inspection-progress",
    "production_pin_rel": "ops/deployment-guard/sql183-loss-draft-inspection-progress-production-apply.json",
    "script": "sql183-loss-draft-inspection-progress-production-apply",
    "prerequisites": [
      "public.loss_draft_tracking",
      "public.check_intake_items",
      "public.claims",
      "public.mortgage_handling_requests",
      "public.mortgage_ops_request_audit",
      "public.mortgage_agent_accounts",
      "public.aws_is_tenant_member(uuid)",
      "public.has_role(uuid, public.app_role)",
      "auth.uid()",
      "role checksops",
      "role authenticated",
      "column public.loss_draft_tracking.id",
      "column public.loss_draft_tracking.check_intake_item_id",
      "column public.loss_draft_tracking.claim_id",
      "column public.loss_draft_tracking.escrow_status",
      "column public.loss_draft_tracking.monitoring_type",
      "column public.check_intake_items.id",
      "column public.check_intake_items.tenant_id",
      "column public.claims.id",
      "column public.claims.org_id",
      "column public.mortgage_handling_requests.id",
      "column public.mortgage_handling_requests.tenant_id",
      "column public.mortgage_handling_requests.check_intake_item_id",
      "column public.mortgage_handling_requests.status",
      "column public.mortgage_handling_requests.assigned_employee_id",
      "column public.mortgage_handling_requests.endorsement_order",
      "column public.mortgage_handling_requests.accepted_at",
      "column public.mortgage_handling_requests.completed_at",
      "column public.mortgage_handling_requests.work_notes",
      "column public.mortgage_handling_requests.updated_at",
      "column public.mortgage_ops_request_audit.mortgage_request_id",
      "column public.mortgage_ops_request_audit.actor_id",
      "column public.mortgage_ops_request_audit.action",
      "column public.mortgage_ops_request_audit.previous_agent_id",
      "column public.mortgage_ops_request_audit.reason",
      "column public.mortgage_ops_request_audit.from_status",
      "column public.mortgage_ops_request_audit.to_status",
      "column public.mortgage_ops_request_audit.accepted_at_preserved",
      "column public.mortgage_ops_request_audit.payload",
      "column public.mortgage_agent_accounts.application_user_id",
      "column public.mortgage_agent_accounts.status"
    ],
    "predecessors": [],
    "counts": {
      "loss_draft_tracking_unexpected_grant_roles": {
        "requires": [
          "public.loss_draft_tracking",
          "column public.loss_draft_tracking.monitoring_type"
        ],
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_roles r WHERE r.rolname IN ('checksops', 'authenticated') AND (NOT pg_catalog.has_table_privilege(r.oid, 'public.loss_draft_tracking'::pg_catalog.regclass, 'SELECT') OR pg_catalog.has_table_privilege(r.oid, 'public.loss_draft_tracking'::pg_catalog.regclass, 'UPDATE') OR NOT pg_catalog.has_column_privilege(r.oid, 'public.loss_draft_tracking'::pg_catalog.regclass, 'monitoring_type', 'UPDATE'))"
      }
    },
    "functions": [
      {
        "identity": "public.aws_loss_draft_return_to_mortgage_agent(uuid, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "added_columns": [
      {
        "table": "public.loss_draft_tracking",
        "column": "inspection_date",
        "type": "date",
        "notnull": false,
        "default": null,
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.loss_draft_tracking",
        "column": "work_complete_pct",
        "type": "smallint",
        "notnull": false,
        "default": null,
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.loss_draft_tracking",
        "column": "work_complete_updated_at",
        "type": "timestamp with time zone",
        "notnull": false,
        "default": null,
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.loss_draft_tracking",
        "column": "work_complete_updated_by",
        "type": "uuid",
        "notnull": false,
        "default": null,
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      }
    ],
    "constraints": [
      {
        "table": "public.loss_draft_tracking",
        "name": "loss_draft_tracking_work_complete_pct_range",
        "def": "CHECK (((work_complete_pct >= 0) AND (work_complete_pct <= 100)))"
      }
    ],
    "definer_writes": [
      "public.check_intake_items",
      "public.loss_draft_tracking",
      "public.mortgage_agent_accounts",
      "public.mortgage_handling_requests",
      "public.mortgage_ops_request_audit"
    ],
    "altered_relations": [
      "public.loss_draft_tracking"
    ]
  },
  // SQL 184 (owner 2026-12-06: "Users should be able to delete any cash jobs." and "new database change (SQL 184), plus
  // the server change and a Delete button with a confirm step"): one new SECURITY DEFINER function,
  // public.aws_delete_cash_job(uuid) (plpgsql, VOLATILE, search_path public, pg_temp, RETURNS jsonb): a member of the
  // job's tenant deletes the cash job; its checks are kept and unlinked (check_intake_items.cash_job_id NULL, one
  // check_audit_log row each), its payments, line items and attachments are deleted, one audit_logs row keeps the job and
  // every payment, job_expenses (SQL 173, when present) cascade. EXECUTE checksops and the owner (PUBLIC, anon,
  // authenticated and service_role revoked, as SQL 183). No table, column, constraint, index, trigger, policy or grant
  // changes. Prerequisites: the file's own sql184_prerequisite_missing list (job_expenses is optional in the file, so it
  // is neither a prerequisite nor a definer_writes relation here: production has no job_expenses until SQL 173 is
  // applied; the file's own sql184_definer_cannot_reach check covers it when present). definer_writes: the seven
  // relations the file's sql184_definer_cannot_reach check always names. The count cash_jobs_unexpected_references
  // reports the file's sql184_unexpected_reference case in the inspect beforehand (reported, not a stop of its own; the
  // file's refusal is the stop). No predecessor: SQL 90's aws_is_tenant_member is a prerequisite, and no earlier release
  // file is replaced, so SQL 184 supersedes nothing. No altered relation: the file alters no table.
  sql184: {
    "key": "sql184",
    "label": "SQL 184",
    "choice": "sql184-cash-job-delete",
    "production_pin_rel": "ops/deployment-guard/sql184-cash-job-delete-production-apply.json",
    "script": "sql184-cash-job-delete-production-apply",
    "prerequisites": [
      "public.cash_jobs",
      "public.cash_job_payments",
      "public.cash_job_line_items",
      "public.cash_job_attachments",
      "public.check_intake_items",
      "public.audit_logs",
      "public.check_audit_log",
      "public.aws_is_tenant_member(uuid)",
      "auth.uid()",
      "role checksops",
      "column public.cash_jobs.id",
      "column public.cash_jobs.tenant_id",
      "column public.cash_jobs.job_name",
      "column public.cash_jobs.customer_name",
      "column public.cash_job_payments.id",
      "column public.cash_job_payments.cash_job_id",
      "column public.cash_job_payments.amount",
      "column public.cash_job_payments.payment_date",
      "column public.cash_job_payments.payment_method",
      "column public.cash_job_payments.reference_number",
      "column public.cash_job_payments.payee_name",
      "column public.cash_job_payments.stakeholder_account_id",
      "column public.cash_job_line_items.id",
      "column public.cash_job_line_items.cash_job_id",
      "column public.cash_job_attachments.id",
      "column public.cash_job_attachments.cash_job_id",
      "column public.cash_job_attachments.file_path",
      "column public.check_intake_items.id",
      "column public.check_intake_items.tenant_id",
      "column public.check_intake_items.cash_job_id",
      "column public.audit_logs.id",
      "column public.audit_logs.user_id",
      "column public.audit_logs.action",
      "column public.audit_logs.record_type",
      "column public.audit_logs.record_id",
      "column public.audit_logs.old_values",
      "column public.audit_logs.new_values",
      "column public.audit_logs.metadata",
      "column public.check_audit_log.check_id",
      "column public.check_audit_log.tenant_id",
      "column public.check_audit_log.actor_id",
      "column public.check_audit_log.event_type",
      "column public.check_audit_log.event_description",
      "column public.check_audit_log.event_data"
    ],
    "predecessors": [],
    "counts": {
      "cash_jobs_unexpected_references": {
        "requires": [
          "public.cash_jobs",
          "public.cash_job_payments",
          "public.cash_job_line_items",
          "public.cash_job_attachments",
          "public.check_intake_items"
        ],
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_constraint c WHERE c.contype = 'f' AND c.confrelid IN ('public.cash_jobs'::pg_catalog.regclass, 'public.cash_job_payments'::pg_catalog.regclass, 'public.cash_job_line_items'::pg_catalog.regclass, 'public.cash_job_attachments'::pg_catalog.regclass) AND NOT (c.confrelid = 'public.cash_jobs'::pg_catalog.regclass AND (c.conrelid IN ('public.cash_job_payments'::pg_catalog.regclass, 'public.cash_job_line_items'::pg_catalog.regclass, 'public.cash_job_attachments'::pg_catalog.regclass, 'public.check_intake_items'::pg_catalog.regclass) OR (c.conrelid = pg_catalog.to_regclass('public.job_expenses') AND c.confdeltype = 'c')) AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.conrelid AND a.attname = 'cash_job_id' AND NOT a.attisdropped)]::smallint[])"
      }
    },
    "functions": [
      {
        "identity": "public.aws_delete_cash_job(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.audit_logs",
      "public.cash_job_attachments",
      "public.cash_job_line_items",
      "public.cash_job_payments",
      "public.cash_jobs",
      "public.check_audit_log",
      "public.check_intake_items"
    ]
  },
  // SQL 185 (owner 2026-12-07, "Option 1"): SQL 183's Monitored Claims change (owner 2026-12-06) for production's
  // public.loss_draft_tracking grants. The read-only production inspect of SQL 183 (SSM
  // 2c498ddb-ba28-4a8c-bc7d-3359939501ed) counted loss_draft_tracking_unexpected_grant_roles = 2 and the Mortgage Desk
  // access inspect (SSM ada6cbd9-340b-4303-8d2b-7ecc6d95e927) shows why: checksops holds a table-level SELECT, INSERT,
  // DELETE and UPDATE, authenticated no table-level privilege, both only SQL 134's column UPDATE. SQL 185 is SQL 183's
  // file with one check relaxed (sql185_unexpected_grants: only checksops must read the table and update
  // monitoring_type, by its own or an inherited grant), sql185_* tokens, SQL 185 comments and payload source 'sql185'.
  // The objects are SQL 183's (the same columns, CHECK, column UPDATE grants, function, attributes and EXECUTE ACL), so
  // this spec is SQL 183's with the count loss_draft_tracking_checksops_missing_grants (the file's
  // sql185_unexpected_grants case, reported, not a stop of its own). In staging, where SQL 183 is applied, the columns,
  // the constraint and the grants are held and the file replaces SQL 183's function (payload source 'sql185'). No
  // predecessor: production does not have SQL 183, and SQL 185 must not require it; SQL 185 supersedes nothing (SQL 183's
  // production pin is retired unapplied by a record PR). altered_relations: ALTER TABLE needs the table's owner.
  sql185: {
    "key": "sql185",
    "label": "SQL 185",
    "choice": "sql185-loss-draft-inspection-progress-grants",
    "production_pin_rel": "ops/deployment-guard/sql185-loss-draft-inspection-progress-grants-production-apply.json",
    "script": "sql185-loss-draft-inspection-progress-grants-production-apply",
    "prerequisites": [
      "public.loss_draft_tracking",
      "public.check_intake_items",
      "public.claims",
      "public.mortgage_handling_requests",
      "public.mortgage_ops_request_audit",
      "public.mortgage_agent_accounts",
      "public.aws_is_tenant_member(uuid)",
      "public.has_role(uuid, public.app_role)",
      "auth.uid()",
      "role checksops",
      "role authenticated",
      "column public.loss_draft_tracking.id",
      "column public.loss_draft_tracking.check_intake_item_id",
      "column public.loss_draft_tracking.claim_id",
      "column public.loss_draft_tracking.escrow_status",
      "column public.loss_draft_tracking.monitoring_type",
      "column public.check_intake_items.id",
      "column public.check_intake_items.tenant_id",
      "column public.claims.id",
      "column public.claims.org_id",
      "column public.mortgage_handling_requests.id",
      "column public.mortgage_handling_requests.tenant_id",
      "column public.mortgage_handling_requests.check_intake_item_id",
      "column public.mortgage_handling_requests.status",
      "column public.mortgage_handling_requests.assigned_employee_id",
      "column public.mortgage_handling_requests.endorsement_order",
      "column public.mortgage_handling_requests.accepted_at",
      "column public.mortgage_handling_requests.completed_at",
      "column public.mortgage_handling_requests.work_notes",
      "column public.mortgage_handling_requests.updated_at",
      "column public.mortgage_ops_request_audit.mortgage_request_id",
      "column public.mortgage_ops_request_audit.actor_id",
      "column public.mortgage_ops_request_audit.action",
      "column public.mortgage_ops_request_audit.previous_agent_id",
      "column public.mortgage_ops_request_audit.reason",
      "column public.mortgage_ops_request_audit.from_status",
      "column public.mortgage_ops_request_audit.to_status",
      "column public.mortgage_ops_request_audit.accepted_at_preserved",
      "column public.mortgage_ops_request_audit.payload",
      "column public.mortgage_agent_accounts.application_user_id",
      "column public.mortgage_agent_accounts.status"
    ],
    "predecessors": [],
    "counts": {
      "loss_draft_tracking_checksops_missing_grants": {
        "requires": [
          "public.loss_draft_tracking",
          "column public.loss_draft_tracking.monitoring_type"
        ],
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_roles r WHERE r.rolname = 'checksops' AND NOT (pg_catalog.has_table_privilege(r.oid, 'public.loss_draft_tracking'::pg_catalog.regclass, 'SELECT') AND pg_catalog.has_column_privilege(r.oid, 'public.loss_draft_tracking'::pg_catalog.regclass, 'monitoring_type', 'UPDATE'))"
      }
    },
    "functions": [
      {
        "identity": "public.aws_loss_draft_return_to_mortgage_agent(uuid, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "added_columns": [
      {
        "table": "public.loss_draft_tracking",
        "column": "inspection_date",
        "type": "date",
        "notnull": false,
        "default": null,
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.loss_draft_tracking",
        "column": "work_complete_pct",
        "type": "smallint",
        "notnull": false,
        "default": null,
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.loss_draft_tracking",
        "column": "work_complete_updated_at",
        "type": "timestamp with time zone",
        "notnull": false,
        "default": null,
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.loss_draft_tracking",
        "column": "work_complete_updated_by",
        "type": "uuid",
        "notnull": false,
        "default": null,
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      }
    ],
    "constraints": [
      {
        "table": "public.loss_draft_tracking",
        "name": "loss_draft_tracking_work_complete_pct_range",
        "def": "CHECK (((work_complete_pct >= 0) AND (work_complete_pct <= 100)))"
      }
    ],
    "definer_writes": [
      "public.check_intake_items",
      "public.loss_draft_tracking",
      "public.mortgage_agent_accounts",
      "public.mortgage_handling_requests",
      "public.mortgage_ops_request_audit"
    ],
    "altered_relations": [
      "public.loss_draft_tracking"
    ]
  },
  // SQL 186 (owner 2026-12-07: "Users need to be able to add another mortgage to be handled by the mortgage agent. I
  // uploaded a check for Rossi and checked off that there are two mortgage companies, but only one is showing up for the
  // mortgage agent to contact. ..."; setup: "Start the SQL 186 setup PR"; tooling: "Start the SQL 186 tooling PR"): a
  // check's 2nd mortgage company gets its own loss draft. Three objects:
  //   - public.idx_loss_draft_check_id redefined in place, same name (as SQL 148 for the Mortgage Desk's
  //     mortgage_handling_requests_one_open_per_check): UNIQUE (check_intake_item_id, COALESCE(endorsement_order, 1))
  //     WHERE check_intake_item_id IS NOT NULL, replacing the Supabase definition (20260309012836, one loss draft per
  //     check). The index must be live as one of the two; absent or any other definition refuses (the file refuses
  //     another with sql186_unexpected_index). extra_preconditions no_other_per_check_unique_index with this table's
  //     count (the file's sql186_other_per_check_unique);
  //   - the new SECURITY DEFINER public.aws_add_second_loss_draft(uuid, text, text) (EXECUTE checksops and the owner);
  //   - SQL 166's public.aws_mortgage_desk_set_monitoring(uuid, text), CREATE OR REPLACE with the same attributes and
  //     ACL and SQL 166's body with one change (the loss draft of the request's own endorsement order). Predecessor and
  //     supersedes SQL 166 (as SQL 150 for SQL 147): both databases carry SQL 166 (applied in staging, wave 58, and in
  //     production 2026-11-14), so the expected pre-state is SQL 166's function as SQL 166 left it, the new function
  //     absent and the index at the Supabase definition; no superseded_intended_sha256 (SQL 166 has no other object).
  // definer_writes: the six relations the file's sql186_definer_cannot_reach check names. No table, column, policy,
  // grant or trigger change.
  sql186: {
    "key": "sql186",
    "label": "SQL 186",
    "choice": "sql186-second-loss-draft",
    "production_pin_rel": "ops/deployment-guard/sql186-second-loss-draft-production-apply.json",
    "script": "sql186-second-loss-draft-production-apply",
    "prerequisites": [
      "public.loss_draft_tracking",
      "public.check_intake_items",
      "public.loss_draft_audit_log",
      "public.check_audit_log",
      "public.mortgage_handling_requests",
      "public.check_messages",
      "public.aws_is_tenant_member(uuid)",
      "public.aws_mortgage_desk_working_request(uuid, text[])",
      "public.aws_mortgage_desk_set_monitoring(uuid, text)",
      "auth.uid()",
      "role checksops",
      "column public.loss_draft_tracking.id",
      "column public.loss_draft_tracking.claim_id",
      "column public.loss_draft_tracking.check_intake_item_id",
      "column public.loss_draft_tracking.mortgage_servicer",
      "column public.loss_draft_tracking.loan_number",
      "column public.loss_draft_tracking.escrow_status",
      "column public.loss_draft_tracking.monitoring_type",
      "column public.loss_draft_tracking.total_escrowed",
      "column public.loss_draft_tracking.draw_amount_requested",
      "column public.loss_draft_tracking.draw_amount_released",
      "column public.loss_draft_tracking.holdback_amount",
      "column public.loss_draft_tracking.draw_stage",
      "column public.loss_draft_tracking.created_by",
      "column public.loss_draft_tracking.updated_at",
      "column public.loss_draft_tracking.endorsement_order",
      "column public.loss_draft_tracking.predecessor_loss_draft_id",
      "column public.check_intake_items.id",
      "column public.check_intake_items.tenant_id",
      "column public.loss_draft_audit_log.loss_draft_id",
      "column public.loss_draft_audit_log.action",
      "column public.loss_draft_audit_log.actor_id",
      "column public.loss_draft_audit_log.amount",
      "column public.loss_draft_audit_log.notes",
      "column public.loss_draft_audit_log.old_values",
      "column public.loss_draft_audit_log.new_values",
      "column public.check_audit_log.check_id",
      "column public.check_audit_log.tenant_id",
      "column public.check_audit_log.actor_id",
      "column public.check_audit_log.event_type",
      "column public.check_audit_log.event_description",
      "column public.check_audit_log.event_data",
      "column public.mortgage_handling_requests.id",
      "column public.mortgage_handling_requests.check_intake_item_id",
      "column public.mortgage_handling_requests.endorsement_order",
      "column public.check_messages.id",
      "column public.check_messages.check_id",
      "column public.check_messages.sender_id",
      "column public.check_messages.body",
      "column public.check_messages.is_deleted",
      "column public.check_messages.created_at"
    ],
    "predecessors": [
      "sql166"
    ],
    "supersedes": [
      "sql166"
    ],
    "functions": [
      {
        "identity": "public.aws_add_second_loss_draft(uuid, text, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_mortgage_desk_set_monitoring(uuid, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "indexes": [
      {
        "table": "public.loss_draft_tracking",
        "name": "idx_loss_draft_check_id",
        "def": "CREATE UNIQUE INDEX idx_loss_draft_check_id ON public.loss_draft_tracking USING btree (check_intake_item_id, COALESCE(endorsement_order, 1)) WHERE (check_intake_item_id IS NOT NULL)",
        "replaces": [
          {
            "label": "supabase_20260309012836",
            "def": "CREATE UNIQUE INDEX idx_loss_draft_check_id ON public.loss_draft_tracking USING btree (check_intake_item_id) WHERE (check_intake_item_id IS NOT NULL)"
          }
        ]
      }
    ],
    "extra_preconditions": [
      "no_other_per_check_unique_index"
    ],
    "counts": {
      "other_per_check_unique_indexes": {
        "requires": [
          "public.loss_draft_tracking"
        ],
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = pg_catalog.to_regclass('public.loss_draft_tracking') AND i.indisunique AND i.indisvalid AND i.indnkeyatts = 1 AND i.indexprs IS NULL AND i.indkey[0] = (SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = i.indrelid AND a.attname = 'check_intake_item_id' AND NOT a.attisdropped) AND c.relname <> 'idx_loss_draft_check_id'"
      }
    },
    "definer_writes": [
      "public.check_audit_log",
      "public.check_intake_items",
      "public.check_messages",
      "public.loss_draft_audit_log",
      "public.loss_draft_tracking",
      "public.mortgage_handling_requests"
    ]
  },
  // SQL 187 (owner 2026-12-07: "I want a user to be able to upload a check in Claim Titan so that is captures everything
  // as it would if it was uploaded in ChecksOps. I want the Check to also show in ChecksOps if uploaded through Claim
  // Titan"; "go with the API upload and start building phase 1"; "For right now the platform tenant can create the API
  // keys"; tooling: "keep the caps and start the SQL 187 tooling PR"): the database half of the partner API. Four new
  // tables (partner_api_connections, partner_api_check_links, partner_api_events, partner_api_rate_windows: RLS on, no
  // policy, no grant to anyone but the owner, default privileges included, as SQL 118, SQL 158, SQL 171 and SQL 176),
  // their constraints and indexes as the catalog prints them; sixteen functions, every one with PUBLIC, anon,
  // authenticated and service_role revoked: the invoker helper aws_partner_api_check_snapshot, the SECURITY DEFINER
  // aws_partner_api_enqueue and aws_partner_api_caller_connection and the SECURITY DEFINER trigger function, EXECUTE for
  // the owner only, and twelve SECURITY DEFINER functions with EXECUTE for checksops and the owner (authenticate; the
  // platform owner's create_connection, set_webhook, revoke_connection, list_connections; the acting user's
  // find_request, link_check, get_check, list_checks, list_events; the sender's events_claim and event_finish); and one
  // AFTER UPDATE trigger on check_intake_items (aws_partner_api_check_change, WHEN status or ocr_status changes), its
  // definition as pg_get_triggerdef prints it. aws_partner_api_events_claim returns TABLE(...) and
  // aws_partner_api_caller_connection returns the row type of the file's own first table, both stated as
  // pg_get_function_result renders them under search_path pg_catalog (SQL 117).
  // tables[].identity (new with this spec): partner_api_events.sequence is GENERATED ALWAYS AS IDENTITY, the first
  // identity column a release file creates. The entry states the column, its kind ('a' ALWAYS) and the sequence
  // PostgreSQL creates for it; the engine fingerprints the three with the table and skips that sequence, and nothing
  // else, in the unrelated snapshot (it is a relation of schema public the file creates).
  // No predecessor, supersedes nothing. Prerequisites: the file's own sql187_prerequisite_missing list. definer_writes:
  // the existing relations the DEFINER functions reach past RLS as their owner (row_security off): tenants,
  // tenant_users and check_intake_items (read only; the four tables written are the file's own, which the login owns).
  // altered_relations: check_intake_items (DROP TRIGGER and CREATE TRIGGER need its owner). No policy, column, grant or
  // row change on any existing table.
  sql187: {
    "key": "sql187",
    "label": "SQL 187",
    "choice": "sql187-partner-api-connections",
    "production_pin_rel": "ops/deployment-guard/sql187-partner-api-connections-production-apply.json",
    "script": "sql187-partner-api-connections-production-apply",
    "prerequisites": [
      "public.tenants",
      "public.tenant_users",
      "public.check_intake_items",
      "public.aws_is_platform_owner_user(uuid)",
      "auth.uid()",
      "gen_random_uuid()",
      "role checksops",
      "column public.tenants.id",
      "column public.tenant_users.tenant_id",
      "column public.tenant_users.user_id",
      "column public.check_intake_items.id",
      "column public.check_intake_items.tenant_id",
      "column public.check_intake_items.status",
      "column public.check_intake_items.check_stage",
      "column public.check_intake_items.ocr_status",
      "column public.check_intake_items.carrier_name",
      "column public.check_intake_items.check_number",
      "column public.check_intake_items.amount",
      "column public.check_intake_items.issue_date",
      "column public.check_intake_items.payee_line",
      "column public.check_intake_items.is_multi_payee",
      "column public.check_intake_items.detected_claim_number",
      "column public.check_intake_items.deposited_at",
      "column public.check_intake_items.created_at",
      "column public.check_intake_items.updated_at"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_partner_api_check_snapshot(uuid, uuid)",
        "acl": [
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_partner_api_enqueue(uuid, text, text, jsonb)",
        "acl": [
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_partner_api_caller_connection(uuid)",
        "acl": [
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ],
        "result": "public.partner_api_connections"
      },
      {
        "identity": "public.aws_partner_api_authenticate(text, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_partner_api_create_connection(uuid, uuid, text, text, text, text, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_partner_api_set_webhook(uuid, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_partner_api_revoke_connection(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_partner_api_list_connections(uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_partner_api_find_request(uuid, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_partner_api_link_check(uuid, uuid, text, text, text, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_partner_api_get_check(uuid, uuid)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_partner_api_list_checks(uuid, text, integer)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_partner_api_list_events(uuid, bigint, integer)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_partner_api_on_check_change()",
        "acl": [
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_partner_api_events_claim(integer)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ],
        "result": "TABLE(event_id uuid, sequence bigint, connection_id uuid, event_type text, payload jsonb, created_at timestamp with time zone, webhook_url text, webhook_secret_version integer, attempt integer)"
      },
      {
        "identity": "public.aws_partner_api_event_finish(uuid, boolean, integer, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "tables": [
      {
        "name": "public.partner_api_connections",
        "rls": true,
        "forced": false,
        "columns": [
          [
            "id",
            "uuid",
            true,
            "gen_random_uuid()"
          ],
          [
            "tenant_id",
            "uuid",
            true,
            null
          ],
          [
            "partner",
            "text",
            true,
            null
          ],
          [
            "label",
            "text",
            true,
            null
          ],
          [
            "acting_user_id",
            "uuid",
            true,
            null
          ],
          [
            "key_id",
            "text",
            true,
            null
          ],
          [
            "key_hash",
            "text",
            true,
            null
          ],
          [
            "webhook_url",
            "text",
            false,
            null
          ],
          [
            "webhook_secret_version",
            "integer",
            true,
            "1"
          ],
          [
            "rate_limit_per_minute",
            "integer",
            true,
            "120"
          ],
          [
            "status",
            "text",
            true,
            "'active'::text"
          ],
          [
            "created_at",
            "timestamp with time zone",
            true,
            "now()"
          ],
          [
            "created_by",
            "uuid",
            true,
            null
          ],
          [
            "revoked_at",
            "timestamp with time zone",
            false,
            null
          ],
          [
            "revoked_by",
            "uuid",
            false,
            null
          ],
          [
            "last_used_at",
            "timestamp with time zone",
            false,
            null
          ]
        ],
        "constraints": [
          [
            "partner_api_connections_key_hash",
            "CHECK ((key_hash ~ '^[0-9a-f]{64}$'::text))"
          ],
          [
            "partner_api_connections_key_id",
            "CHECK ((key_id ~ '^[A-Za-z0-9]{16,40}$'::text))"
          ],
          [
            "partner_api_connections_key_id_key",
            "UNIQUE (key_id)"
          ],
          [
            "partner_api_connections_label_len",
            "CHECK (((length(label) >= 1) AND (length(label) <= 120)))"
          ],
          [
            "partner_api_connections_partner",
            "CHECK ((partner ~ '^[a-z][a-z0-9_]{1,39}$'::text))"
          ],
          [
            "partner_api_connections_pkey",
            "PRIMARY KEY (id)"
          ],
          [
            "partner_api_connections_rate_limit",
            "CHECK (((rate_limit_per_minute >= 1) AND (rate_limit_per_minute <= 6000)))"
          ],
          [
            "partner_api_connections_secret_version",
            "CHECK ((webhook_secret_version >= 1))"
          ],
          [
            "partner_api_connections_status",
            "CHECK ((status = ANY (ARRAY['active'::text, 'revoked'::text])))"
          ],
          [
            "partner_api_connections_tenant_id_fkey",
            "FOREIGN KEY (tenant_id) REFERENCES public.tenants(id)"
          ],
          [
            "partner_api_connections_webhook_url",
            "CHECK (((webhook_url IS NULL) OR ((webhook_url ~ '^https://[^[:space:]]+$'::text) AND (length(webhook_url) <= 2000))))"
          ]
        ],
        "indexes": [
          [
            "partner_api_connections_key_id_key",
            "CREATE UNIQUE INDEX partner_api_connections_key_id_key ON public.partner_api_connections USING btree (key_id)"
          ],
          [
            "partner_api_connections_pkey",
            "CREATE UNIQUE INDEX partner_api_connections_pkey ON public.partner_api_connections USING btree (id)"
          ],
          [
            "partner_api_connections_tenant_idx",
            "CREATE INDEX partner_api_connections_tenant_idx ON public.partner_api_connections USING btree (tenant_id, created_at)"
          ]
        ],
        "acl": []
      },
      {
        "name": "public.partner_api_check_links",
        "rls": true,
        "forced": false,
        "columns": [
          [
            "id",
            "uuid",
            true,
            "gen_random_uuid()"
          ],
          [
            "connection_id",
            "uuid",
            true,
            null
          ],
          [
            "tenant_id",
            "uuid",
            true,
            null
          ],
          [
            "check_id",
            "uuid",
            true,
            null
          ],
          [
            "external_claim_id",
            "text",
            true,
            null
          ],
          [
            "external_reference",
            "text",
            false,
            null
          ],
          [
            "idempotency_key",
            "text",
            true,
            null
          ],
          [
            "request_hash",
            "text",
            true,
            null
          ],
          [
            "created_at",
            "timestamp with time zone",
            true,
            "now()"
          ]
        ],
        "constraints": [
          [
            "partner_api_check_links_check_id_fkey",
            "FOREIGN KEY (check_id) REFERENCES public.check_intake_items(id) ON DELETE CASCADE"
          ],
          [
            "partner_api_check_links_check_key",
            "UNIQUE (connection_id, check_id)"
          ],
          [
            "partner_api_check_links_claim_len",
            "CHECK (((length(external_claim_id) >= 1) AND (length(external_claim_id) <= 200)))"
          ],
          [
            "partner_api_check_links_connection_id_fkey",
            "FOREIGN KEY (connection_id) REFERENCES public.partner_api_connections(id)"
          ],
          [
            "partner_api_check_links_idempotency_key",
            "UNIQUE (connection_id, idempotency_key)"
          ],
          [
            "partner_api_check_links_idempotency_len",
            "CHECK (((length(idempotency_key) >= 1) AND (length(idempotency_key) <= 200)))"
          ],
          [
            "partner_api_check_links_pkey",
            "PRIMARY KEY (id)"
          ],
          [
            "partner_api_check_links_reference_len",
            "CHECK (((external_reference IS NULL) OR ((length(external_reference) >= 1) AND (length(external_reference) <= 200))))"
          ],
          [
            "partner_api_check_links_request_hash",
            "CHECK ((request_hash ~ '^[0-9a-f]{64}$'::text))"
          ]
        ],
        "indexes": [
          [
            "partner_api_check_links_check_idx",
            "CREATE INDEX partner_api_check_links_check_idx ON public.partner_api_check_links USING btree (check_id)"
          ],
          [
            "partner_api_check_links_check_key",
            "CREATE UNIQUE INDEX partner_api_check_links_check_key ON public.partner_api_check_links USING btree (connection_id, check_id)"
          ],
          [
            "partner_api_check_links_claim_idx",
            "CREATE INDEX partner_api_check_links_claim_idx ON public.partner_api_check_links USING btree (connection_id, external_claim_id, created_at)"
          ],
          [
            "partner_api_check_links_idempotency_key",
            "CREATE UNIQUE INDEX partner_api_check_links_idempotency_key ON public.partner_api_check_links USING btree (connection_id, idempotency_key)"
          ],
          [
            "partner_api_check_links_pkey",
            "CREATE UNIQUE INDEX partner_api_check_links_pkey ON public.partner_api_check_links USING btree (id)"
          ]
        ],
        "acl": []
      },
      {
        "name": "public.partner_api_events",
        "rls": true,
        "forced": false,
        "identity": [
          [
            "sequence",
            "a",
            "public.partner_api_events_sequence_seq"
          ]
        ],
        "columns": [
          [
            "id",
            "uuid",
            true,
            "gen_random_uuid()"
          ],
          [
            "sequence",
            "bigint",
            true,
            null
          ],
          [
            "connection_id",
            "uuid",
            true,
            null
          ],
          [
            "tenant_id",
            "uuid",
            true,
            null
          ],
          [
            "check_id",
            "uuid",
            false,
            null
          ],
          [
            "event_type",
            "text",
            true,
            null
          ],
          [
            "dedupe_key",
            "text",
            true,
            null
          ],
          [
            "payload",
            "jsonb",
            true,
            null
          ],
          [
            "status",
            "text",
            true,
            "'pending'::text"
          ],
          [
            "attempts",
            "integer",
            true,
            "0"
          ],
          [
            "next_attempt_at",
            "timestamp with time zone",
            true,
            "now()"
          ],
          [
            "claimed_at",
            "timestamp with time zone",
            false,
            null
          ],
          [
            "last_status_code",
            "integer",
            false,
            null
          ],
          [
            "last_error",
            "text",
            false,
            null
          ],
          [
            "created_at",
            "timestamp with time zone",
            true,
            "now()"
          ],
          [
            "delivered_at",
            "timestamp with time zone",
            false,
            null
          ],
          [
            "finished_at",
            "timestamp with time zone",
            false,
            null
          ]
        ],
        "constraints": [
          [
            "partner_api_events_connection_id_fkey",
            "FOREIGN KEY (connection_id) REFERENCES public.partner_api_connections(id)"
          ],
          [
            "partner_api_events_dedupe_key",
            "UNIQUE (connection_id, dedupe_key)"
          ],
          [
            "partner_api_events_dedupe_len",
            "CHECK (((length(dedupe_key) >= 1) AND (length(dedupe_key) <= 200)))"
          ],
          [
            "partner_api_events_pkey",
            "PRIMARY KEY (id)"
          ],
          [
            "partner_api_events_sequence_key",
            "UNIQUE (sequence)"
          ],
          [
            "partner_api_events_status",
            "CHECK ((status = ANY (ARRAY['pending'::text, 'sending'::text, 'delivered'::text, 'failed'::text, 'no_endpoint'::text])))"
          ],
          [
            "partner_api_events_type",
            "CHECK ((event_type ~ '^[a-z_]{1,40}\\.[a-z_]{1,40}$'::text))"
          ]
        ],
        "indexes": [
          [
            "partner_api_events_connection_idx",
            "CREATE INDEX partner_api_events_connection_idx ON public.partner_api_events USING btree (connection_id, sequence)"
          ],
          [
            "partner_api_events_dedupe_key",
            "CREATE UNIQUE INDEX partner_api_events_dedupe_key ON public.partner_api_events USING btree (connection_id, dedupe_key)"
          ],
          [
            "partner_api_events_due_idx",
            "CREATE INDEX partner_api_events_due_idx ON public.partner_api_events USING btree (next_attempt_at) WHERE (status = ANY (ARRAY['pending'::text, 'sending'::text]))"
          ],
          [
            "partner_api_events_pkey",
            "CREATE UNIQUE INDEX partner_api_events_pkey ON public.partner_api_events USING btree (id)"
          ],
          [
            "partner_api_events_sequence_key",
            "CREATE UNIQUE INDEX partner_api_events_sequence_key ON public.partner_api_events USING btree (sequence)"
          ]
        ],
        "acl": []
      },
      {
        "name": "public.partner_api_rate_windows",
        "rls": true,
        "forced": false,
        "columns": [
          [
            "connection_id",
            "uuid",
            true,
            null
          ],
          [
            "window_start",
            "timestamp with time zone",
            true,
            null
          ],
          [
            "requests",
            "integer",
            true,
            "0"
          ]
        ],
        "constraints": [
          [
            "partner_api_rate_windows_connection_id_fkey",
            "FOREIGN KEY (connection_id) REFERENCES public.partner_api_connections(id)"
          ],
          [
            "partner_api_rate_windows_pkey",
            "PRIMARY KEY (connection_id, window_start)"
          ]
        ],
        "indexes": [
          [
            "partner_api_rate_windows_pkey",
            "CREATE UNIQUE INDEX partner_api_rate_windows_pkey ON public.partner_api_rate_windows USING btree (connection_id, window_start)"
          ]
        ],
        "acl": []
      }
    ],
    "triggers": [
      {
        "table": "public.check_intake_items",
        "name": "aws_partner_api_check_change",
        "def": "CREATE TRIGGER aws_partner_api_check_change AFTER UPDATE ON public.check_intake_items FOR EACH ROW WHEN (((old.status IS DISTINCT FROM new.status) OR (old.ocr_status IS DISTINCT FROM new.ocr_status))) EXECUTE FUNCTION public.aws_partner_api_on_check_change()"
      }
    ],
    "definer_writes": [
      "public.tenants",
      "public.tenant_users",
      "public.check_intake_items"
    ],
    "altered_relations": [
      "public.check_intake_items"
    ]
  },
  // SQL 188 (owner 2026-12-08: "I need to be able to add documents in the loss draft. Right now, if I click the tab docs
  // and hit add document, I receive an error when clicking any document saying fail to add operation not allowed listed",
  // then "Start PR 1"): one new SECURITY DEFINER function, public.aws_add_loss_draft_document(uuid, text, text) (plpgsql,
  // VOLATILE, search_path public, pg_temp, RETURNS jsonb): a member of the loss draft's check tenant, or a mortgage agent
  // on an open or assigned Mortgage Desk request for the check (the API's rule for loss draft document update and
  // delete), adds one not-required document to the loss draft's Docs list with one loss_draft_audit_log row
  // ('document_added'). EXECUTE checksops and the owner (PUBLIC, anon, authenticated and service_role revoked, as SQL
  // 184). No table, column, constraint, index, trigger, policy or grant changes: checksops keeps no INSERT on
  // loss_draft_documents. Prerequisites: the file's own sql188_prerequisite_missing list. definer_writes: the six
  // relations the file's sql188_definer_cannot_reach check names. The count
  // loss_draft_documents_unexpected_required_columns reports the file's sql188_unexpected_required_column case in the
  // inspect beforehand (reported, not a stop of its own; the file's refusal is the stop). No predecessor: SQL 90's
  // aws_is_tenant_member is a prerequisite, and no earlier release file is replaced, so SQL 188 supersedes nothing. No
  // altered relation: the file alters no table.
  sql188: {
    "key": "sql188",
    "label": "SQL 188",
    "choice": "sql188-loss-draft-add-document",
    "production_pin_rel": "ops/deployment-guard/sql188-loss-draft-add-document-production-apply.json",
    "script": "sql188-loss-draft-add-document-production-apply",
    "prerequisites": [
      "public.loss_draft_documents",
      "public.loss_draft_tracking",
      "public.loss_draft_audit_log",
      "public.check_intake_items",
      "public.user_roles",
      "public.mortgage_handling_requests",
      "public.aws_is_tenant_member(uuid)",
      "auth.uid()",
      "role checksops",
      "column public.loss_draft_documents.id",
      "column public.loss_draft_documents.loss_draft_id",
      "column public.loss_draft_documents.document_type",
      "column public.loss_draft_documents.document_label",
      "column public.loss_draft_documents.is_required",
      "column public.loss_draft_documents.is_submitted",
      "column public.loss_draft_tracking.id",
      "column public.loss_draft_tracking.check_intake_item_id",
      "column public.loss_draft_audit_log.loss_draft_id",
      "column public.loss_draft_audit_log.action",
      "column public.loss_draft_audit_log.actor_id",
      "column public.loss_draft_audit_log.new_values",
      "column public.loss_draft_audit_log.notes",
      "column public.check_intake_items.id",
      "column public.check_intake_items.tenant_id",
      "column public.user_roles.user_id",
      "column public.user_roles.role",
      "column public.mortgage_handling_requests.tenant_id",
      "column public.mortgage_handling_requests.check_intake_item_id",
      "column public.mortgage_handling_requests.status",
      "column public.mortgage_handling_requests.assigned_employee_id"
    ],
    "predecessors": [],
    "counts": {
      "loss_draft_documents_unexpected_required_columns": {
        "requires": [
          "public.loss_draft_documents"
        ],
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.loss_draft_documents'::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attnotnull AND NOT a.atthasdef AND a.attidentity = '' AND a.attgenerated = '' AND a.attname NOT IN ('loss_draft_id', 'document_type', 'document_label', 'is_required', 'is_submitted')"
      }
    },
    "functions": [
      {
        "identity": "public.aws_add_loss_draft_document(uuid, text, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.check_intake_items",
      "public.loss_draft_audit_log",
      "public.loss_draft_documents",
      "public.loss_draft_tracking",
      "public.mortgage_handling_requests",
      "public.user_roles"
    ]
  },
  // SQL 189 (owner 2026-12-08: "property pros consulting should [not] see any other tenants messages. right now they can
  // see Freedom Adjustments. Fix ASAP"): a check's internal messages are read by the check's own company, not by a
  // partner the check is shared with. Three read rules, one change each (public.aws_can_access_check becomes
  // public.aws_can_access_check_non_partner, the same rule without the shared-check partner branch):
  //   - the policies aws_select_check_messages on public.check_messages and aws_select_check_message_reads on
  //     public.check_message_reads (aws/rls 12; fingerprinted by no release migration), dropped and created again FOR
  //     SELECT TO authenticated USING (public.aws_can_access_check_non_partner(check_id)), each with its COMMENT
  //     (policy_comments: DROP + CREATE POLICY would lose it; the qual as pg_get_expr prints it under search_path
  //     pg_catalog). The pre-state is each environment's live policy as a read-live or inspect records it;
  //   - SQL 126's public.get_check_unread_counts(), CREATE OR REPLACE with SQL 126's attributes (sql, STABLE, SECURITY
  //     DEFINER, search_path = public, the TABLE result as pg_get_function_result prints it) and SQL 126's body with the
  //     one HAVING call changed. The file grants and revokes nothing (as SQL 129), so the reviewed ACL is the one SQL 126
  //     left (checksops and the owner) and `revokes` is empty: any other live grant refuses (function_acl_replaceable)
  //     instead of being assumed revoked.
  // Predecessor SQL 126 (the function this file replaces is one of its thirteen); SQL 189 supersedes SQL 126 too (as SQL
  // 180 for SQL 176 and SQL 101 for SQL 90), so after SQL 189 SQL 126 counts as applied only while its other twelve
  // functions are as SQL 126 renders them and get_check_unread_counts() as SQL 189 renders it (staging pin
  // superseded_intended_sha256.sql126). No refuse_after is added to SQL 126: re-running SQL 126 puts back the partner's
  // unread rows but not its reads (the policies stay), until SQL 189 is re-run. Prerequisites: the file's own
  // sql189_prerequisite_missing list. extra_preconditions / counts (read-only catalog counts, never rows; each exactly 1,
  // null fails closed) mirror the file's other refusals: RLS on both tables and check_id uuid on both
  // (sql189_prerequisite_missing), the two SELECT policies absent or PERMISSIVE FOR SELECT TO exactly {authenticated}
  // and no other permissive SELECT or ALL policy on either table whose rule is not aws_can_write_check(check_id)
  // (sql189_unexpected_policy), and the function SECURITY DEFINER returning its TABLE (sql189_unexpected_function).
  // altered_relations: DROP / CREATE POLICY need the table owner. The write policies (aws_write_check_messages,
  // aws_write_check_message_reads), public.aws_can_access_check, public.get_total_unread_check_messages() and every
  // grant are not touched (the unrelated snapshot holds them). No table, column, constraint, index, trigger or row change.
  sql189: {
    "key": "sql189",
    "label": "SQL 189",
    "choice": "sql189-internal-check-messages-owner-only",
    "production_pin_rel": "ops/deployment-guard/sql189-internal-check-messages-owner-only-production-apply.json",
    "script": "sql189-internal-check-messages-owner-only-production-apply",
    "render": {
      "policy_comments": true
    },
    "prerequisites": [
      "public.check_messages",
      "column public.check_messages.check_id",
      "column public.check_messages.sender_id",
      "column public.check_messages.is_deleted",
      "column public.check_messages.created_at",
      "public.check_message_reads",
      "column public.check_message_reads.check_id",
      "column public.check_message_reads.user_id",
      "column public.check_message_reads.last_read_at",
      "public.aws_can_access_check_non_partner(uuid)",
      "public.get_check_unread_counts()",
      "auth.uid()",
      "role authenticated"
    ],
    "predecessors": [
      "sql126"
    ],
    "supersedes": [
      "sql126"
    ],
    "extra_preconditions": [
      "check_messages_rls_enabled",
      "check_messages_check_id_uuid",
      "check_messages_select_policies_replaceable",
      "check_messages_no_other_select_policy",
      "check_unread_counts_definer_table"
    ],
    "counts": {
      "check_messages_rls_enabled": {
        "sql": "SELECT (count(*) = 2)::int AS n FROM pg_catalog.pg_class c WHERE c.oid IN (pg_catalog.to_regclass('public.check_messages'), pg_catalog.to_regclass('public.check_message_reads')) AND c.relrowsecurity"
      },
      "check_messages_check_id_uuid": {
        "sql": "SELECT (count(*) = 2)::int AS n FROM pg_catalog.pg_attribute a WHERE a.attrelid IN (pg_catalog.to_regclass('public.check_messages'), pg_catalog.to_regclass('public.check_message_reads')) AND a.attname = 'check_id' AND NOT a.attisdropped AND a.atttypid = 'pg_catalog.uuid'::pg_catalog.regtype"
      },
      "check_messages_select_policies_replaceable": {
        "sql": "SELECT (count(*) = 0)::int AS n FROM pg_catalog.pg_policy p WHERE ((p.polrelid = pg_catalog.to_regclass('public.check_messages') AND p.polname = 'aws_select_check_messages') OR (p.polrelid = pg_catalog.to_regclass('public.check_message_reads') AND p.polname = 'aws_select_check_message_reads')) AND NOT (p.polcmd = 'r' AND p.polpermissive AND p.polroles = ARRAY(SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'authenticated'))"
      },
      "check_messages_no_other_select_policy": {
        "sql": "SELECT (count(*) = 0)::int AS n FROM pg_catalog.pg_policy p WHERE ((p.polrelid = pg_catalog.to_regclass('public.check_messages') AND p.polname <> 'aws_select_check_messages') OR (p.polrelid = pg_catalog.to_regclass('public.check_message_reads') AND p.polname <> 'aws_select_check_message_reads')) AND p.polpermissive AND p.polcmd IN ('r', '*') AND pg_catalog.replace(pg_catalog.pg_get_expr(p.polqual, p.polrelid), 'public.', '') IS DISTINCT FROM 'aws_can_write_check(check_id)'"
      },
      "check_unread_counts_definer_table": {
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure('public.get_check_unread_counts()') AND p.prosecdef AND p.proretset AND pg_catalog.pg_get_function_result(p.oid) = 'TABLE(check_id uuid, unread_count bigint, last_message_at timestamp with time zone)'"
      }
    },
    "functions": [
      {
        "identity": "public.get_check_unread_counts()",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [],
        "result": "TABLE(check_id uuid, unread_count bigint, last_message_at timestamp with time zone)"
      }
    ],
    "policies": [
      {
        "table": "public.check_messages",
        "name": "aws_select_check_messages",
        "cmd": "SELECT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_can_access_check_non_partner(check_id)",
        "with_check": null,
        "comment": "SQL 189: a check's internal messages are read by whoever public.aws_can_access_check_non_partner admits (the check's own company, platform reader, funds recipient, working mortgage agent). A company that only has the check through a share does not read them; the partner thread is public.shared_check_messages."
      },
      {
        "table": "public.check_message_reads",
        "name": "aws_select_check_message_reads",
        "cmd": "SELECT",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "public.aws_can_access_check_non_partner(check_id)",
        "with_check": null,
        "comment": "SQL 189: read receipts of a check's internal thread follow the thread's read rule (public.aws_can_access_check_non_partner); a shared-check partner does not read them."
      }
    ],
    "altered_relations": [
      "public.check_messages",
      "public.check_message_reads"
    ]
  },
  // SQL 190 (owner 2026-12-09: "Start SQL 190 (a new migration PR that adds public.aws_can_access_check_non_partner(uuid);
  // nothing applied"): one new SECURITY DEFINER function, public.aws_can_access_check_non_partner(uuid) (sql, STABLE,
  // search_path = public, row_security = off, RETURNS boolean): the check read rule without the shared-check partner
  // branch. SQL 189 lists it as a prerequisite, and SQL 189's staging read-live (run 48198708672) and read-only production
  // inspect (SSM acf60926-21c9-4f13-92db-af90b56a2850), both 2026-12-09, reported exactly that prerequisite missing: SQL
  // 190 goes before SQL 189. The function is the ELSE branch of the live public.aws_can_access_check (aws/rls 34), word
  // for word, so public.aws_can_access_check answers the same before and after; it is deliberately not the wider text of
  // aws/rls 11. EXECUTE checksops, authenticated and the owner (PUBLIC, anon and service_role revoked, as aws/rls 15 and
  // 34 grant the other access helpers). The function's COMMENT is not part of the fingerprint (the engine fingerprints
  // no function comment). No table, column, constraint, index, trigger, policy, RLS setting or table grant changes, and
  // no other function. Prerequisites: the file's own sql190_prerequisite_missing list. definer_writes: the one relation
  // the file's sql190_definer_cannot_reach check names (the engine's reach check is the file's condition; the function
  // only reads it). extra_preconditions / counts (read-only catalog counts, never rows; each exactly 1, null fails
  // closed) mirror the file's two sql190_unexpected_function refusals: the live public.aws_can_access_check(uuid) is
  // plpgsql, SECURITY DEFINER, with aws/rls 34's body (sha256 of pg_proc.prosrc, re-derived from that file's bytes by the
  // tests), and a function of this file's name is absent or sql, SECURITY DEFINER, returning boolean (not a set) and
  // owned by a role the login is a member of. No predecessor: no release migration creates what the file reads, and
  // nothing is replaced, so SQL 190 supersedes nothing. SQL 189's spec is not changed (it names the function as a
  // prerequisite, not SQL 190 as a predecessor). No altered relation: the file alters no table.
  sql190: {
    "key": "sql190",
    "label": "SQL 190",
    "choice": "sql190-check-access-non-partner",
    "production_pin_rel": "ops/deployment-guard/sql190-check-access-non-partner-production-apply.json",
    "script": "sql190-check-access-non-partner-production-apply",
    "prerequisites": [
      "public.check_intake_items",
      "column public.check_intake_items.id",
      "column public.check_intake_items.tenant_id",
      "public.aws_is_cross_tenant_reader()",
      "public.aws_can_access_tenant(uuid)",
      "public.aws_can_access_check(uuid)",
      "role authenticated",
      "role checksops"
    ],
    "predecessors": [],
    "extra_preconditions": [
      "check_access_rule_is_rls34",
      "check_access_non_partner_absent_or_replaceable"
    ],
    "counts": {
      "check_access_rule_is_rls34": {
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang WHERE p.oid = pg_catalog.to_regprocedure('public.aws_can_access_check(uuid)') AND l.lanname = 'plpgsql' AND p.prosecdef AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc, 'UTF8')), 'hex') = '7de00253afe325a3e849132128edd106be642542bc5cd79733d0d552d8dbe2a1'"
      },
      "check_access_non_partner_absent_or_replaceable": {
        "sql": "SELECT (count(*) = 0)::int AS n FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang WHERE p.oid = pg_catalog.to_regprocedure('public.aws_can_access_check_non_partner(uuid)') AND NOT (l.lanname = 'sql' AND p.prosecdef AND NOT p.proretset AND p.prorettype = 'pg_catalog.bool'::pg_catalog.regtype AND pg_catalog.pg_has_role(current_user, p.proowner, 'USAGE'))"
      }
    },
    "functions": [
      {
        "identity": "public.aws_can_access_check_non_partner(uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.check_intake_items"
    ]
  },
  // SQL 191 (owner 2026-12-13: "For the outstanding checks notifications for that 30 days of an outstanding check should
  // not begin until after a check is deposited. that is when the 30 days starts, not the date of issuance"): SQL 181's
  // public.aws_push_outstanding_scan(timestamptz) replaced in place, same signature, result, attributes (plpgsql,
  // VOLATILE, SECURITY DEFINER, search_path = public, row_security = off), owner and ACL (owner EXECUTE only). Its clock
  // is the claim's newest deposit (check_intake_items.deposited_at, else deposit_items.cleared_at) instead of the newest
  // upload (created_at); a claim with no deposited check is not reminded; a claim reminded in the last 29 days is not
  // reminded again. No table, column, policy, grant or other function changes. Predecessor SQL 181 (it creates the
  // function this file replaces); SQL 191 supersedes SQL 181, so after SQL 191 SQL 181 counts as applied only while
  // every other object of its own still matches (staging pin superseded_intended_sha256.sql181: SQL 181's intended state
  // with the scan as these bytes render it). SQL 176 still counts through SQL 181's own superseded value (SQL 191 changes
  // nothing of SQL 176's). No refuse_after on SQL 181: re-running SQL 181 only puts back the upload clock, which fails
  // closed. Prerequisites: the file's own sql191_prerequisite_missing list. definer_writes: SQL 181's relations read
  // past RLS as the owner, plus deposit_items (the new clock); push_outbox is owned by the login.
  sql191: {
    "key": "sql191",
    "label": "SQL 191",
    "choice": "sql191-push-outstanding-from-deposit",
    "production_pin_rel": "ops/deployment-guard/sql191-push-outstanding-from-deposit-production-apply.json",
    "script": "sql191-push-outstanding-from-deposit-production-apply",
    "prerequisites": [
      "public.push_outbox",
      "public.push_outstanding_runs",
      "public.aws_push_outstanding_scan(timestamp with time zone)",
      "public.aws_push_outstanding_daily()",
      "public.aws_push_claim_customer(uuid, uuid)",
      "public.aws_push_enqueue(text, text, uuid, uuid, uuid, text, text, jsonb, text, uuid, text)",
      "public.aws_push_money_text(bigint)",
      "public.check_intake_items",
      "public.deposit_items",
      "column public.check_intake_items.deposited_at",
      "column public.check_intake_items.created_at",
      "column public.deposit_items.check_id",
      "column public.deposit_items.cleared_at",
      "column public.push_outbox.source_table",
      "column public.push_outbox.source_id",
      "column public.push_outbox.source_event",
      "column public.push_outbox.tenant_id",
      "column public.push_outbox.created_at"
    ],
    "predecessors": [
      "sql181"
    ],
    "supersedes": [
      "sql181"
    ],
    "functions": [
      {
        "identity": "public.aws_push_outstanding_scan(timestamp with time zone)",
        "acl": [
          "owner EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.device_push_tokens",
      "public.tenant_users",
      "public.tenants",
      "public.claims",
      "public.check_intake_items",
      "public.check_payees",
      "public.shared_checks",
      "public.claim_settlements",
      "public.deposit_items"
    ]
  },
  // SQL 192 (owner 2026-12-14: "Just allow tenants to disburse more than that check amount for every check"): CREATE OR
  // REPLACE of SQL 150's public.aws_record_external_disbursement(uuid, uuid, jsonb, text) with two changes: a total above
  // what is left on the check is recorded (no external_disbursement_exceeds_available), and remaining_cents is never below
  // 0, with fully_disbursed true once the total reaches what was left. Same identity, attributes (plpgsql, VOLATILE,
  // SECURITY DEFINER, search_path public, pg_temp, RETURNS jsonb), member gate, input checks, check lock, idempotency, the
  // two INSERTs and EXECUTE checksops and the owner (PUBLIC, anon, authenticated and service_role revoked), as SQL 150.
  // Predecessor and supersedes SQL 150 (as SQL 150 for SQL 147): the expected pre-state in both databases is the function
  // exactly as SQL 150 left it, so the engine refuses SQL 192 (predecessors_applied) unless SQL 150 reads applied; after
  // SQL 192, SQL 150 (and through it SQL 147) counts as applied while SQL 192 is. No superseded_intended_sha256 is pinned
  // (as SQL 150 for SQL 147): SQL 150's only object is the function SQL 192 replaces. Prerequisites and definer_writes:
  // SQL 150's (the file refuses otherwise with sql192_prerequisite_missing / sql192_definer_cannot_write). No table,
  // column, policy, grant, trigger or row change.
  sql192: {
      "key": "sql192",
      "label": "SQL 192",
      "choice": "sql192-external-disbursement-past-check-amount",
      "production_pin_rel": "ops/deployment-guard/sql192-external-disbursement-past-check-amount-production-apply.json",
      "script": "sql192-external-disbursement-past-check-amount-production-apply",
      "prerequisites": [
        "public.disbursement_batches",
        "public.disbursement_splits",
        "public.check_intake_items",
        "public.payment_transfers",
        "public.stakeholder_accounts",
        "public.check_stakeholders",
        "public.aws_can_write_tenant(uuid)",
        "auth.uid()",
        "role checksops",
        "column public.disbursement_batches.id",
        "column public.disbursement_batches.tenant_id",
        "column public.disbursement_batches.check_intake_item_id",
        "column public.disbursement_batches.created_by",
        "column public.disbursement_batches.check_amount",
        "column public.disbursement_batches.available_amount",
        "column public.disbursement_batches.reserve_held",
        "column public.disbursement_batches.status",
        "column public.disbursement_batches.notes",
        "column public.disbursement_batches.completed_at",
        "column public.disbursement_batches.approved_at",
        "column public.disbursement_batches.approved_by",
        "column public.disbursement_batches.approved_amount_cents",
        "column public.disbursement_splits.id",
        "column public.disbursement_splits.batch_id",
        "column public.disbursement_splits.tenant_id",
        "column public.disbursement_splits.amount",
        "column public.disbursement_splits.status",
        "column public.disbursement_splits.method",
        "column public.disbursement_splits.external_check_number",
        "column public.disbursement_splits.recipient_name",
        "column public.disbursement_splits.recipient_type",
        "column public.disbursement_splits.external_notes",
        "column public.disbursement_splits.stakeholder_account_id",
        "column public.disbursement_splits.idempotence_key",
        "column public.disbursement_splits.settled_at",
        "column public.check_intake_items.id",
        "column public.check_intake_items.tenant_id",
        "column public.check_intake_items.amount",
        "column public.payment_transfers.tenant_id",
        "column public.payment_transfers.check_id",
        "column public.payment_transfers.leg_role",
        "column public.payment_transfers.status",
        "column public.payment_transfers.amount_cents",
        "column public.stakeholder_accounts.id",
        "column public.stakeholder_accounts.tenant_id",
        "column public.stakeholder_accounts.nickname",
        "column public.check_stakeholders.check_intake_item_id",
        "column public.check_stakeholders.tenant_id",
        "column public.check_stakeholders.stakeholder_account_id"
      ],
      "predecessors": [
        "sql150"
      ],
      "supersedes": [
        "sql150"
      ],
      "functions": [
        {
          "identity": "public.aws_record_external_disbursement(uuid, uuid, jsonb, text)",
          "acl": [
            "checksops EXECUTE",
            "owner EXECUTE"
          ],
          "revokes": [
            "PUBLIC EXECUTE",
            "anon EXECUTE",
            "authenticated EXECUTE",
            "service_role EXECUTE"
          ]
        }
      ],
      "definer_writes": [
        "public.disbursement_batches",
        "public.disbursement_splits",
        "public.check_intake_items",
        "public.payment_transfers",
        "public.stakeholder_accounts",
        "public.check_stakeholders"
      ]
  },
  // SQL 193 (owner 2026-12-14: "Once a check is reviewed and started for endorsing, emails automatically go out and
  // resend daily"; "yes start with daily reminder emails"): two new SECURITY DEFINER functions for the scheduled
  // endorsement-reminders job, plpgsql, VOLATILE, search_path = public, row_security = off, EXECUTE for checksops and
  // the owner only (REVOKE ALL FROM PUBLIC): public.aws_endorsement_reminders_claim(timestamptz, integer) takes the
  // endorsements due a reminder (stamps last_reminder_at and reminder_count, keeps token_expires_at at least 30 days
  // ahead) and returns what the email needs with the company's branding; public.aws_endorsement_reminder_finish(uuid,
  // boolean, text) records the outcome in endorsement_audit_log and check_audit_log. No predecessor: no release file
  // defines either function, so the expected pre-state in both databases is the derived absent state
  // (releaseStateHash('sql193', {})), as SQL 190's. Prerequisites: the file's own sql193_prerequisite_missing list
  // plus role checksops. definer_writes: the relations the owner reads or writes with row security off (FORCE ROW LEVEL
  // SECURITY there would make the functions fail), tenant_email_settings included (the claim reads it when present).
  // No table, column, policy, trigger, grant on a table or row change.
  sql193: {
    "key": "sql193",
    "label": "SQL 193",
    "choice": "sql193-endorsement-daily-reminders",
    "production_pin_rel": "ops/deployment-guard/sql193-endorsement-daily-reminders-production-apply.json",
    "script": "sql193-endorsement-daily-reminders-production-apply",
    "prerequisites": [
      "public.check_endorsements",
      "public.check_intake_items",
      "public.endorsement_audit_log",
      "public.check_audit_log",
      "public.tenants",
      "role checksops",
      "column public.check_endorsements.id",
      "column public.check_endorsements.check_id",
      "column public.check_endorsements.tenant_id",
      "column public.check_endorsements.payee_name",
      "column public.check_endorsements.payee_type",
      "column public.check_endorsements.status",
      "column public.check_endorsements.signed_at",
      "column public.check_endorsements.request_sent_at",
      "column public.check_endorsements.last_reminder_at",
      "column public.check_endorsements.reminder_count",
      "column public.check_endorsements.token",
      "column public.check_endorsements.token_expires_at",
      "column public.check_endorsements.contact_email",
      "column public.check_endorsements.updated_at",
      "column public.check_intake_items.id",
      "column public.check_intake_items.tenant_id",
      "column public.check_intake_items.status",
      "column public.check_intake_items.deposited_at",
      "column public.check_intake_items.check_number",
      "column public.check_intake_items.carrier_name",
      "column public.check_intake_items.amount",
      "column public.endorsement_audit_log.endorsement_id",
      "column public.endorsement_audit_log.check_id",
      "column public.endorsement_audit_log.event_type",
      "column public.endorsement_audit_log.event_description",
      "column public.endorsement_audit_log.event_data",
      "column public.check_audit_log.check_id",
      "column public.check_audit_log.event_type",
      "column public.check_audit_log.event_description",
      "column public.check_audit_log.event_data",
      "column public.check_audit_log.tenant_id",
      "column public.tenants.id"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_endorsement_reminders_claim(timestamp with time zone, integer)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "TABLE(endorsement_id uuid, check_id uuid, tenant_id uuid, payee_name text, contact_email text, token text, reminder_number integer, check_number text, carrier_name text, amount numeric, branding jsonb)"
      },
      {
        "identity": "public.aws_endorsement_reminder_finish(uuid, boolean, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.check_endorsements",
      "public.check_intake_items",
      "public.endorsement_audit_log",
      "public.check_audit_log",
      "public.tenants",
      "public.tenant_email_settings"
    ]
  },
  // SQL 194 (owner 2026-12-14: in review "Add stakeholders in this stage. Add the % or flat fee that stakeholder would
  // received here", "Add email for payees", "Edit expiration days here"; while endorsing "IF an email needs to be edited,
  // the users can edit them and resend sooner than 24 hours"; the owner chose fees that pre-fill payouts and an edited
  // message used for resends and daily reminders). Five nullable columns, no default: check_stakeholders fee_type
  // ('percent' | 'flat'), fee_percent numeric(7,4) 0-100, fee_amount numeric(12,2) >= 0, with the CHECK
  // check_stakeholders_fee_consistent (one consistent fee or none, a CASE so it is never NULL);
  // check_intake_items.endorsement_link_days integer 1-365; check_endorsements.email_message text <= 2000 characters.
  // Each new column has column UPDATE for checksops and authenticated (a table-level SELECT and INSERT already cover a new
  // column). One new permissive UPDATE policy for authenticated, aws_member_update_check_stakeholders (a member of the
  // link's tenant, the rows SQL 79's member DELETE policy covers). SQL 193's
  // public.aws_endorsement_reminders_claim(timestamptz, integer) replaced in place (same identity, attributes, result and
  // ACL; the link is kept working the check's endorsement_link_days, else 30), and one new SECURITY DEFINER function,
  // public.aws_endorsement_reminder_messages(uuid[]) (sql, STABLE, search_path public, row_security off), EXECUTE
  // checksops and the owner (REVOKE ALL FROM PUBLIC), as SQL 193's. Predecessor and supersedes SQL 193 with
  // superseded_intended_sha256.sql193 (SQL 193's aws_endorsement_reminder_finish is not replaced, so SQL 193 counts as
  // applied through SQL 194 only while it still matches). Prerequisites: the file's own sql194_prerequisite_missing list
  // plus the policy's helpers and both roles. definer_writes: what the two functions read or write with row security off.
  // altered_relations: ALTER TABLE needs the table's owner.
  sql194: {
    "key": "sql194",
    "label": "SQL 194",
    "choice": "sql194-review-fees-link-days-email-message",
    "production_pin_rel": "ops/deployment-guard/sql194-review-fees-link-days-email-message-production-apply.json",
    "script": "sql194-review-fees-link-days-email-message-production-apply",
    "prerequisites": [
      "public.check_stakeholders",
      "public.check_endorsements",
      "public.check_intake_items",
      "public.tenants",
      "public.aws_endorsement_reminders_claim(timestamp with time zone, integer)",
      "public.aws_is_authenticated()",
      "public.aws_user_tenant_ids()",
      "role checksops",
      "role authenticated",
      "column public.check_stakeholders.id",
      "column public.check_stakeholders.tenant_id",
      "column public.check_intake_items.id",
      "column public.check_intake_items.tenant_id",
      "column public.check_intake_items.status",
      "column public.check_intake_items.deposited_at",
      "column public.check_intake_items.check_number",
      "column public.check_intake_items.carrier_name",
      "column public.check_intake_items.amount",
      "column public.check_endorsements.id",
      "column public.check_endorsements.check_id",
      "column public.check_endorsements.tenant_id",
      "column public.check_endorsements.payee_name",
      "column public.check_endorsements.payee_type",
      "column public.check_endorsements.status",
      "column public.check_endorsements.signed_at",
      "column public.check_endorsements.request_sent_at",
      "column public.check_endorsements.last_reminder_at",
      "column public.check_endorsements.reminder_count",
      "column public.check_endorsements.token",
      "column public.check_endorsements.token_expires_at",
      "column public.check_endorsements.contact_email",
      "column public.check_endorsements.updated_at",
      "column public.tenants.id"
    ],
    "predecessors": [
      "sql193"
    ],
    "supersedes": [
      "sql193"
    ],
    "functions": [
      {
        "identity": "public.aws_endorsement_reminders_claim(timestamp with time zone, integer)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "TABLE(endorsement_id uuid, check_id uuid, tenant_id uuid, payee_name text, contact_email text, token text, reminder_number integer, check_number text, carrier_name text, amount numeric, branding jsonb)"
      },
      {
        "identity": "public.aws_endorsement_reminder_messages(uuid[])",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "TABLE(endorsement_id uuid, email_message text)"
      }
    ],
    "added_columns": [
      {
        "table": "public.check_stakeholders",
        "column": "fee_type",
        "type": "text",
        "notnull": false,
        "default": null,
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.check_stakeholders",
        "column": "fee_percent",
        "type": "numeric(7,4)",
        "notnull": false,
        "default": null,
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.check_stakeholders",
        "column": "fee_amount",
        "type": "numeric(12,2)",
        "notnull": false,
        "default": null,
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.check_intake_items",
        "column": "endorsement_link_days",
        "type": "integer",
        "notnull": false,
        "default": null,
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      },
      {
        "table": "public.check_endorsements",
        "column": "email_message",
        "type": "text",
        "notnull": false,
        "default": null,
        "acl": [
          "authenticated UPDATE",
          "checksops UPDATE"
        ]
      }
    ],
    "constraints": [
      {
        "table": "public.check_stakeholders",
        "name": "check_stakeholders_fee_type_check",
        "def": "CHECK ((fee_type = ANY (ARRAY['percent'::text, 'flat'::text])))"
      },
      {
        "table": "public.check_stakeholders",
        "name": "check_stakeholders_fee_percent_check",
        "def": "CHECK (((fee_percent >= (0)::numeric) AND (fee_percent <= (100)::numeric)))"
      },
      {
        "table": "public.check_stakeholders",
        "name": "check_stakeholders_fee_amount_check",
        "def": "CHECK ((fee_amount >= (0)::numeric))"
      },
      {
        "table": "public.check_stakeholders",
        "name": "check_stakeholders_fee_consistent",
        "def": "CHECK (\nCASE fee_type\n    WHEN 'percent'::text THEN ((fee_percent IS NOT NULL) AND (fee_amount IS NULL))\n    WHEN 'flat'::text THEN ((fee_amount IS NOT NULL) AND (fee_percent IS NULL))\n    ELSE ((fee_type IS NULL) AND (fee_percent IS NULL) AND (fee_amount IS NULL))\nEND)"
      },
      {
        "table": "public.check_intake_items",
        "name": "check_intake_items_endorsement_link_days_check",
        "def": "CHECK (((endorsement_link_days >= 1) AND (endorsement_link_days <= 365)))"
      },
      {
        "table": "public.check_endorsements",
        "name": "check_endorsements_email_message_check",
        "def": "CHECK ((char_length(email_message) <= 2000))"
      }
    ],
    "policies": [
      {
        "table": "public.check_stakeholders",
        "name": "aws_member_update_check_stakeholders",
        "cmd": "UPDATE",
        "roles": [
          "authenticated"
        ],
        "permissive": true,
        "qual": "(public.aws_is_authenticated() AND (tenant_id IN ( SELECT public.aws_user_tenant_ids() AS aws_user_tenant_ids)))",
        "with_check": "(public.aws_is_authenticated() AND (tenant_id IN ( SELECT public.aws_user_tenant_ids() AS aws_user_tenant_ids)))"
      }
    ],
    "definer_writes": [
      "public.check_endorsements",
      "public.check_intake_items",
      "public.tenants",
      "public.tenant_email_settings"
    ],
    "altered_relations": [
      "public.check_stakeholders",
      "public.check_intake_items",
      "public.check_endorsements"
    ]
  },
  // SQL 195 (owner 2026-12-15: a scheduled job with no signed-in user is to submit check deposits for the companies that
  // opted in; no dollar limit per check, a temporary rollout to two companies, every member of an opted-in company
  // benefits, a kill switch must exist): the database side of the one-time opt-in. Two new tables:
  // public.tenant_auto_deposit_optins (one row per company; tenant_id the primary key and a foreign key to tenants ON
  // DELETE CASCADE, stepup_log_id a foreign key to financial_stepup_log, the CHECK that an enabled row names who, when
  // and the step-up row) and the append-only public.tenant_auto_deposit_optin_audit (no foreign key, one index). Both:
  // RLS on, not forced, one SELECT policy TO authenticated in the form of aws/rls/sql/12_final_select_policies.sql
  // (aws_is_cross_tenant_reader() OR aws_can_access_tenant(tenant_id)), no write policy, table ACL exactly SELECT for
  // checksops and authenticated (every other non-owner grant revoked, default privileges included, as SQL 141 and
  // SQL 173); the audit table is protected as SQL 96's tenant_pricing_audit is. One AFTER INSERT OR UPDATE OR DELETE
  // trigger on the opt-in table, its definition as pg_get_triggerdef prints it, on a SECURITY DEFINER trigger function
  // (EXECUTE for the owner only). Two more SECURITY DEFINER functions (search_path public, row_security off), EXECUTE
  // checksops, authenticated and the owner, as SQL 98 grants its switch's reader and setter:
  // aws_set_tenant_auto_deposit_optin(uuid, boolean) (any member of the company, the role ignored as in SQL 90;
  // turning on needs the caller's own financial_stepup_log row for the company, action deposit.auto_optin, factor totp,
  // source app_financial_totp, from the last 900 seconds; turning off needs none and is also open to the platform
  // owner, who cannot turn it on) and
  // aws_tenant_auto_deposit_optin(uuid) (the flag, false with no row). Predecessors SQL 97 (only the server writes an
  // app_financial_totp step-up row) and SQL 106 (the step-up log is append-only): the opt-in rests on both. Supersedes
  // nothing. Prerequisites: the file's own sql195_prerequisite_missing list. definer_writes: the existing relations the
  // DEFINER functions read past RLS as their owner (the two tables written are the file's own, which the login owns).
  // The foreign keys add only PostgreSQL's internal referential triggers on tenants and financial_stepup_log (no
  // altered_relations, as SQL 141's and SQL 173's). No column, policy, grant or row change on any existing table.
  sql195: {
    "key": "sql195",
    "label": "SQL 195",
    "choice": "sql195-tenant-auto-deposit-optin",
    "production_pin_rel": "ops/deployment-guard/sql195-tenant-auto-deposit-optin-production-apply.json",
    "script": "sql195-tenant-auto-deposit-optin-production-apply",
    "prerequisites": [
      "public.tenants",
      "public.tenant_users",
      "public.financial_stepup_log",
      "public.is_platform_owner()",
      "public.aws_can_access_tenant(uuid)",
      "public.aws_is_cross_tenant_reader()",
      "public.aws_financial_stepup_log_writer_guard()",
      "auth.uid()",
      "gen_random_uuid()",
      "role checksops",
      "role authenticated",
      "column public.financial_stepup_log.action_key",
      "column public.financial_stepup_log.created_at",
      "column public.financial_stepup_log.factor_type",
      "column public.financial_stepup_log.id",
      "column public.financial_stepup_log.metadata",
      "column public.financial_stepup_log.succeeded",
      "column public.financial_stepup_log.tenant_id",
      "column public.financial_stepup_log.user_id",
      "column public.tenant_users.tenant_id",
      "column public.tenant_users.user_id",
      "column public.tenants.id"
    ],
    "predecessors": [
      "sql97",
      "sql106"
    ],
    "functions": [
      {
        "identity": "public.aws_tenant_auto_deposit_optin_audit_row()",
        "acl": [
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_set_tenant_auto_deposit_optin(uuid, boolean)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_tenant_auto_deposit_optin(uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "policies": [
      {
        "table": "public.tenant_auto_deposit_optins",
        "name": "aws_select_tenant_auto_deposit_optins",
        "cmd": "SELECT",
        "roles": ["authenticated"],
        "permissive": true,
        "qual": "(public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id))",
        "with_check": null
      },
      {
        "table": "public.tenant_auto_deposit_optin_audit",
        "name": "aws_select_tenant_auto_deposit_optin_audit",
        "cmd": "SELECT",
        "roles": ["authenticated"],
        "permissive": true,
        "qual": "(public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id))",
        "with_check": null
      }
    ],
    "tables": [
      {
        "name": "public.tenant_auto_deposit_optins",
        "rls": true,
        "forced": false,
        "columns": [
          ["tenant_id", "uuid", true, null],
          ["enabled", "boolean", true, null],
          ["enabled_by", "uuid", false, null],
          ["enabled_at", "timestamp with time zone", false, null],
          ["stepup_log_id", "uuid", false, null],
          ["disabled_by", "uuid", false, null],
          ["disabled_at", "timestamp with time zone", false, null],
          ["updated_at", "timestamp with time zone", true, "now()"]
        ],
        "constraints": [
          ["tenant_auto_deposit_optins_enabled_authorized", "CHECK (((NOT enabled) OR ((enabled_by IS NOT NULL) AND (enabled_at IS NOT NULL) AND (stepup_log_id IS NOT NULL))))"],
          ["tenant_auto_deposit_optins_pkey", "PRIMARY KEY (tenant_id)"],
          ["tenant_auto_deposit_optins_stepup_log_id_fkey", "FOREIGN KEY (stepup_log_id) REFERENCES public.financial_stepup_log(id)"],
          ["tenant_auto_deposit_optins_tenant_id_fkey", "FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE"]
        ],
        "indexes": [
          ["tenant_auto_deposit_optins_pkey", "CREATE UNIQUE INDEX tenant_auto_deposit_optins_pkey ON public.tenant_auto_deposit_optins USING btree (tenant_id)"]
        ],
        "acl": ["authenticated SELECT", "checksops SELECT"]
      },
      {
        "name": "public.tenant_auto_deposit_optin_audit",
        "rls": true,
        "forced": false,
        "columns": [
          ["id", "uuid", true, "gen_random_uuid()"],
          ["tenant_id", "uuid", true, null],
          ["actor_id", "uuid", false, null],
          ["operation", "text", true, null],
          ["old_enabled", "boolean", false, null],
          ["new_enabled", "boolean", false, null],
          ["stepup_log_id", "uuid", false, null],
          ["created_at", "timestamp with time zone", true, "now()"]
        ],
        "constraints": [
          ["tenant_auto_deposit_optin_audit_operation", "CHECK ((operation = ANY (ARRAY['INSERT'::text, 'UPDATE'::text, 'DELETE'::text])))"],
          ["tenant_auto_deposit_optin_audit_pkey", "PRIMARY KEY (id)"]
        ],
        "indexes": [
          ["tenant_auto_deposit_optin_audit_pkey", "CREATE UNIQUE INDEX tenant_auto_deposit_optin_audit_pkey ON public.tenant_auto_deposit_optin_audit USING btree (id)"],
          ["tenant_auto_deposit_optin_audit_tenant_idx", "CREATE INDEX tenant_auto_deposit_optin_audit_tenant_idx ON public.tenant_auto_deposit_optin_audit USING btree (tenant_id, created_at DESC)"]
        ],
        "acl": ["authenticated SELECT", "checksops SELECT"]
      }
    ],
    "triggers": [
      {
        "table": "public.tenant_auto_deposit_optins",
        "name": "aws_tenant_auto_deposit_optin_audit",
        "def": "CREATE TRIGGER aws_tenant_auto_deposit_optin_audit AFTER INSERT OR DELETE OR UPDATE ON public.tenant_auto_deposit_optins FOR EACH ROW EXECUTE FUNCTION public.aws_tenant_auto_deposit_optin_audit_row()"
      }
    ],
    "definer_writes": [
      "public.tenants",
      "public.tenant_users",
      "public.financial_stepup_log"
    ]
  },
  // SQL 196 (2026-12-15: once a check's deposit has cleared, a scheduled job with no signed-in user is to send each
  // stakeholder the share set on the check; the payout goes out as soon as the deposit is cleared, no dollar limit, the
  // companies come from the job's input, a check is paid at most once): the database side. One new table,
  // public.check_auto_payouts (one row per check; check_id the primary key and a foreign key to check_intake_items ON
  // DELETE CASCADE, tenant_id a foreign key to tenants ON DELETE CASCADE, stepup_log_id a foreign key to
  // financial_stepup_log, the CHECKs on the eight statuses, that an enabled row names who, when, the step-up row and
  // the snapshot, and that an armed row is enabled; one index on (tenant_id, status)): RLS on, not forced, one SELECT
  // policy TO authenticated in the form of aws/rls/sql/12_final_select_policies.sql (aws_is_cross_tenant_reader() OR
  // aws_can_access_tenant(tenant_id)), no write policy, table ACL exactly SELECT for checksops and authenticated (every
  // other non-owner grant revoked, default privileges included, as SQL 141, SQL 173 and SQL 195). Five SECURITY
  // DEFINER functions (search_path public, row_security off): aws_check_auto_payout_shares(uuid) (the shares now, in
  // cents; EXECUTE for the owner only), aws_set_check_auto_payout(uuid, boolean, uuid) (any member of the check's
  // company, the role ignored as in SQL 90; turning on needs the caller's own financial_stepup_log row for the company,
  // action payout.auto_arm, factor totp, source app_financial_totp, a login session recorded, from the last 900
  // seconds, shares that fit the check, a check that is deposited or on its way to a deposit, and no payment_transfers
  // row of the check that is not failed or canceled; turning off needs none, is refused while the job holds the check
  // as claimed, and is also open to the platform owner, who cannot turn it on) and
  // aws_check_auto_payout(uuid) (the read, with whether the shares still match the snapshot), both EXECUTE checksops,
  // authenticated and the owner as SQL 195's setter and reader; aws_auto_payouts_claim(timestamptz, integer, uuid[])
  // and aws_auto_payout_finish(uuid, text, text) (the job's take, only of a check in the Deposited stage that nothing
  // was sent from and whose own company's deposit is cleared, and its outcome), EXECUTE checksops and the owner only
  // as SQL 193's job functions. Predecessors SQL 97 (only the server writes an app_financial_totp step-up row) and
  // SQL 106 (the step-up log is append-only): the turn-on rests on both. Supersedes nothing. Prerequisites: the file's
  // own sql196_prerequisite_missing list (SQL 194's fee columns included, as columns). definer_writes: the existing
  // relations the DEFINER functions read past RLS as their owner, and check_audit_log, which they write (the table
  // written besides is the file's own, which the login owns). The foreign keys add only PostgreSQL's internal
  // referential triggers on check_intake_items, tenants and financial_stepup_log (no altered_relations, as SQL 141's,
  // SQL 173's and SQL 195's). No column, policy, grant or row change on any existing table.
  sql196: {
    "key": "sql196",
    "label": "SQL 196",
    "choice": "sql196-check-auto-payouts",
    "production_pin_rel": "ops/deployment-guard/sql196-check-auto-payouts-production-apply.json",
    "script": "sql196-check-auto-payouts-production-apply",
    "prerequisites": [
      "public.tenants",
      "public.tenant_users",
      "public.financial_stepup_log",
      "public.check_intake_items",
      "public.check_stakeholders",
      "public.checkalt_deposits",
      "public.check_audit_log",
      "public.payment_transfers",
      "public.is_platform_owner()",
      "public.aws_can_access_tenant(uuid)",
      "public.aws_is_cross_tenant_reader()",
      "public.aws_financial_stepup_log_writer_guard()",
      "auth.uid()",
      "gen_random_uuid()",
      "role checksops",
      "role authenticated",
      "column public.check_audit_log.actor_id",
      "column public.check_audit_log.check_id",
      "column public.check_audit_log.event_data",
      "column public.check_audit_log.event_description",
      "column public.check_audit_log.event_type",
      "column public.check_audit_log.tenant_id",
      "column public.check_intake_items.amount",
      "column public.check_intake_items.check_stage",
      "column public.check_intake_items.id",
      "column public.check_intake_items.status",
      "column public.check_intake_items.tenant_id",
      "column public.check_stakeholders.check_intake_item_id",
      "column public.check_stakeholders.fee_amount",
      "column public.check_stakeholders.fee_percent",
      "column public.check_stakeholders.fee_type",
      "column public.check_stakeholders.id",
      "column public.check_stakeholders.partner_tenant_id",
      "column public.check_stakeholders.stakeholder_account_id",
      "column public.checkalt_deposits.check_intake_item_id",
      "column public.checkalt_deposits.status",
      "column public.checkalt_deposits.tenant_id",
      "column public.financial_stepup_log.action_key",
      "column public.financial_stepup_log.created_at",
      "column public.financial_stepup_log.factor_type",
      "column public.financial_stepup_log.id",
      "column public.financial_stepup_log.metadata",
      "column public.financial_stepup_log.succeeded",
      "column public.financial_stepup_log.tenant_id",
      "column public.financial_stepup_log.user_id",
      "column public.payment_transfers.check_id",
      "column public.payment_transfers.status",
      "column public.tenant_users.tenant_id",
      "column public.tenant_users.user_id",
      "column public.tenants.id"
    ],
    "predecessors": [
      "sql97",
      "sql106"
    ],
    "functions": [
      {
        "identity": "public.aws_check_auto_payout_shares(uuid)",
        "acl": [
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_set_check_auto_payout(uuid, boolean, uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_check_auto_payout(uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "TABLE(check_id uuid, tenant_id uuid, send_key uuid, snapshot jsonb, enabled_by uuid, stepup_log_id uuid, claimed_at timestamp with time zone)",
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_auto_payout_finish(uuid, text, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "policies": [
      {
        "table": "public.check_auto_payouts",
        "name": "aws_select_check_auto_payouts",
        "cmd": "SELECT",
        "roles": ["authenticated"],
        "permissive": true,
        "qual": "(public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id))",
        "with_check": null
      }
    ],
    "tables": [
      {
        "name": "public.check_auto_payouts",
        "rls": true,
        "forced": false,
        "columns": [
          ["check_id", "uuid", true, null],
          ["tenant_id", "uuid", true, null],
          ["enabled", "boolean", true, null],
          ["enabled_by", "uuid", false, null],
          ["enabled_at", "timestamp with time zone", false, null],
          ["stepup_log_id", "uuid", false, null],
          ["snapshot", "jsonb", false, null],
          ["status", "text", true, "'off'::text"],
          ["send_key", "uuid", false, null],
          ["claimed_at", "timestamp with time zone", false, null],
          ["finished_at", "timestamp with time zone", false, null],
          ["last_error", "text", false, null],
          ["created_at", "timestamp with time zone", true, "now()"],
          ["updated_at", "timestamp with time zone", true, "now()"]
        ],
        "constraints": [
          ["check_auto_payouts_armed_enabled", "CHECK (((status <> 'armed'::text) OR enabled))"],
          ["check_auto_payouts_check_id_fkey", "FOREIGN KEY (check_id) REFERENCES public.check_intake_items(id) ON DELETE CASCADE"],
          ["check_auto_payouts_enabled_authorized", "CHECK (((NOT enabled) OR ((enabled_by IS NOT NULL) AND (enabled_at IS NOT NULL) AND (stepup_log_id IS NOT NULL) AND (snapshot IS NOT NULL))))"],
          ["check_auto_payouts_pkey", "PRIMARY KEY (check_id)"],
          ["check_auto_payouts_status_check", "CHECK ((status = ANY (ARRAY['off'::text, 'armed'::text, 'claimed'::text, 'paid'::text, 'partial'::text, 'failed'::text, 'over_allocated'::text, 'stale'::text])))"],
          ["check_auto_payouts_stepup_log_id_fkey", "FOREIGN KEY (stepup_log_id) REFERENCES public.financial_stepup_log(id)"],
          ["check_auto_payouts_tenant_id_fkey", "FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE"]
        ],
        "indexes": [
          ["check_auto_payouts_pkey", "CREATE UNIQUE INDEX check_auto_payouts_pkey ON public.check_auto_payouts USING btree (check_id)"],
          ["check_auto_payouts_tenant_status_idx", "CREATE INDEX check_auto_payouts_tenant_status_idx ON public.check_auto_payouts USING btree (tenant_id, status)"]
        ],
        "acl": ["authenticated SELECT", "checksops SELECT"]
      }
    ],
    "definer_writes": [
      "public.tenants",
      "public.tenant_users",
      "public.financial_stepup_log",
      "public.check_intake_items",
      "public.check_stakeholders",
      "public.checkalt_deposits",
      "public.check_audit_log",
      "public.payment_transfers"
    ]
  },
  // SQL 197 (2026-12-17: asked what the backup should be when a deposit never shows as cleared, the owner chose
  // "Automatic after X days", with X "4 business days"): SQL 196's public.aws_auto_payouts_claim(timestamptz, integer,
  // uuid[]) replaced in place (same identity, attributes, RETURNS TABLE result and ACL: EXECUTE checksops and the owner).
  // The only changes in its body: a row is also taken when a deposit of the check's own company was accepted by Check
  // Alt (lower(status) 'submitted' with checkalt_reference and submitted_at set; accepted at GREATEST(submitted_at,
  // approved_at)) at least 4 business days (Monday to Friday UTC dates, no holiday calendar) before the run and no
  // deposit of the check came back returned or rejected; and such a claim writes its own check_audit_log row (reason
  // deposit_age_fallback). Every other rule of SQL 196's claim is unchanged. Predecessor and supersedes SQL 196 with
  // superseded_intended_sha256.sql196 (SQL 196's other four functions, its table and its policy are not replaced, so SQL
  // 196 counts as applied through SQL 197 only while they still match). Prerequisites: the file's own
  // sql197_prerequisite_missing list (SQL 196's table, its shares function and the claim itself included).
  // definer_writes: what the claim reads or writes with row security off. No table, column, policy, grant on a table or
  // row change.
  sql197: {
    "key": "sql197",
    "label": "SQL 197",
    "choice": "sql197-auto-payout-deposit-age-fallback",
    "production_pin_rel": "ops/deployment-guard/sql197-auto-payout-deposit-age-fallback-production-apply.json",
    "script": "sql197-auto-payout-deposit-age-fallback-production-apply",
    "prerequisites": [
      "public.check_auto_payouts",
      "public.check_intake_items",
      "public.checkalt_deposits",
      "public.check_stakeholders",
      "public.check_audit_log",
      "public.payment_transfers",
      "public.aws_check_auto_payout_shares(uuid)",
      "public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])",
      "gen_random_uuid()",
      "role checksops",
      "column public.check_audit_log.actor_id",
      "column public.check_audit_log.check_id",
      "column public.check_audit_log.event_data",
      "column public.check_audit_log.event_description",
      "column public.check_audit_log.event_type",
      "column public.check_audit_log.tenant_id",
      "column public.check_auto_payouts.check_id",
      "column public.check_auto_payouts.claimed_at",
      "column public.check_auto_payouts.enabled",
      "column public.check_auto_payouts.enabled_at",
      "column public.check_auto_payouts.enabled_by",
      "column public.check_auto_payouts.finished_at",
      "column public.check_auto_payouts.last_error",
      "column public.check_auto_payouts.send_key",
      "column public.check_auto_payouts.snapshot",
      "column public.check_auto_payouts.status",
      "column public.check_auto_payouts.stepup_log_id",
      "column public.check_auto_payouts.tenant_id",
      "column public.check_auto_payouts.updated_at",
      "column public.check_intake_items.check_stage",
      "column public.check_intake_items.id",
      "column public.check_intake_items.status",
      "column public.check_intake_items.tenant_id",
      "column public.checkalt_deposits.approved_at",
      "column public.checkalt_deposits.check_intake_item_id",
      "column public.checkalt_deposits.checkalt_reference",
      "column public.checkalt_deposits.status",
      "column public.checkalt_deposits.submitted_at",
      "column public.checkalt_deposits.tenant_id",
      "column public.payment_transfers.check_id",
      "column public.payment_transfers.status"
    ],
    "predecessors": [
      "sql196"
    ],
    "supersedes": [
      "sql196"
    ],
    "functions": [
      {
        "identity": "public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "TABLE(check_id uuid, tenant_id uuid, send_key uuid, snapshot jsonb, enabled_by uuid, stepup_log_id uuid, claimed_at timestamp with time zone)",
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.check_auto_payouts",
      "public.check_intake_items",
      "public.checkalt_deposits",
      "public.check_stakeholders",
      "public.check_audit_log",
      "public.payment_transfers"
    ]
  },
  // SQL 198 (owner 2026-12-17: "If the system sees that the wallet has enough money can it show same day and next day
  // disbursements but if it sees there is not enough money in wallet it shows standard disbursement?", fees "$1.00 /
  // $0.75 / $0.50", and "Add the database change (Recommended)" for the $0.50): a Standard send has its own fee. SQL
  // 120's public.aws_send_speed_fee_type(text), public.aws_send_speed_fee_cents(uuid, text) and the trigger function
  // public.aws_record_send_speed_fee() replaced in place (same identities, results, attributes and ACL, EXECUTE for the
  // owner only): 'standard' / 'moov_standard' -> moov_standard at a flat 50 cents; 'next_day' / 'moov_next_day' / 'ach'
  // / no speed -> moov_next_day and 'same_day' / 'moov_same_day' -> moov_same_day at the tenant rates as before; the
  // trigger function finds a recipient's existing fee whatever its send fee type (a fee recorded as moov_next_day
  // before SQL 198 is neither billed twice nor left unvoided). Two columns on tenant_maintenance_payments,
  // standard_count and standard_usage_cents (integer NOT NULL DEFAULT 0, no grant), the invoice breakdown. The file's
  // step 1 (admit 'moov_standard' in a live CHECK on check_billing_events.event_type, as SQL 153) is NOT MODELLED, as
  // SQL 153's: the tooling requires no such CHECK (no_event_type_check, the catalog count event_type_checks = 0), so
  // step 1 is a no-op wherever it applies. Predecessor and supersedes SQL 120 with superseded_intended_sha256.sql120
  // (SQL 120's other two functions, triggers and index are not replaced, so SQL 120 counts as applied through SQL 198
  // only while they still match). Prerequisites: the file's own sql198_prerequisite_missing list. definer_writes: the
  // relations the replaced DEFINER functions read or write with row security off. altered_relations: ALTER TABLE needs
  // the owner.
  sql198: {
    "key": "sql198",
    "label": "SQL 198",
    "choice": "sql198-standard-send-fee",
    "production_pin_rel": "ops/deployment-guard/sql198-standard-send-fee-production-apply.json",
    "script": "sql198-standard-send-fee-production-apply",
    "prerequisites": [
      "public.tenants",
      "public.check_billing_events",
      "public.tenant_maintenance_payments",
      "public.aws_send_speed_fee_type(text)",
      "public.aws_send_speed_fee_cents(uuid, text)",
      "public.aws_record_send_speed_fee()",
      "column public.tenants.id",
      "column public.tenants.next_day_rate_cents",
      "column public.tenants.same_day_rate_cents",
      "column public.check_billing_events.event_type",
      "column public.tenant_maintenance_payments.id"
    ],
    "predecessors": [
      "sql120"
    ],
    "supersedes": [
      "sql120"
    ],
    "functions": [
      {
        "identity": "public.aws_send_speed_fee_type(text)",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_send_speed_fee_cents(uuid, text)",
        "acl": [
          "owner EXECUTE"
        ]
      },
      {
        "identity": "public.aws_record_send_speed_fee()",
        "acl": [
          "owner EXECUTE"
        ]
      }
    ],
    "added_columns": [
      {
        "table": "public.tenant_maintenance_payments",
        "column": "standard_count",
        "type": "integer",
        "notnull": true,
        "default": "0",
        "acl": []
      },
      {
        "table": "public.tenant_maintenance_payments",
        "column": "standard_usage_cents",
        "type": "integer",
        "notnull": true,
        "default": "0",
        "acl": []
      }
    ],
    "extra_preconditions": [
      "no_event_type_check"
    ],
    "counts": {
      "event_type_checks": {
        "requires": [
          "public.check_billing_events"
        ],
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_constraint c WHERE c.conrelid = pg_catalog.to_regclass('public.check_billing_events') AND c.contype = 'c' AND (SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.conrelid AND a.attname = 'event_type' AND NOT a.attisdropped) = ANY (c.conkey)"
      }
    },
    "definer_writes": [
      "public.tenants",
      "public.check_billing_events"
    ],
    "altered_relations": [
      "public.check_billing_events",
      "public.tenant_maintenance_payments"
    ]
  },
  // SQL 199 (owner 2026-12-17: "there should be a way to keep money in your wallet ... or be able to leave that
  // additional amount in my wallet", "we would want that $10,000 to be in the wallet by the time the check gets
  // deposited", "add pull early to part 2", "Build Part 2"): the wallet top-up robots, the database side. Two new tables
  // in SQL 196's form: public.tenant_wallet_topup (one row per company: the daily and the early robot, who turned each on
  // with which step-up row, and why both stopped; tenant_id the primary key and a foreign key to tenants ON DELETE
  // CASCADE, the two step-up columns foreign keys to financial_stepup_log, the CHECKs that an enabled robot names who,
  // when and the step-up row) and public.wallet_topup_pulls (one row per pull the job started; foreign keys to tenants ON
  // DELETE CASCADE, check_intake_items ON DELETE SET NULL and financial_stepup_log; the CHECKs on kind, status, a
  // positive amount and no check on a daily pull; one daily pull per company and date and one early pull per check
  // (unique partial indexes) and an index on (tenant_id, status)): RLS on, not forced, one SELECT policy TO authenticated
  // each (aws_is_cross_tenant_reader() OR aws_can_access_tenant(tenant_id)), no write policy, table ACL exactly SELECT for
  // checksops and authenticated (every other non-owner grant revoked, default privileges included). Four new SECURITY
  // DEFINER functions (search_path public, row_security off): aws_set_wallet_topup(uuid, text, boolean, uuid) (any member
  // of the company, the role ignored; turning a robot on needs the caller's own financial_stepup_log row for the
  // company, action wallet.topup_authorize, factor totp, source app_financial_totp, a login session recorded, from the
  // last 900 seconds, as SQL 196's turn-on; turning off needs none and is also open to the platform owner, who cannot
  // turn on), EXECUTE checksops, authenticated and the owner; aws_wallet_topup_claim(uuid, text, uuid, bigint,
  // timestamptz), aws_wallet_topup_finish(uuid, text, text, text) and aws_wallet_topup_open_pulls(uuid[]) (the job's
  // take, capped at the company's maximum per transfer and per UTC day, its outcome, a returned pull or a failed one that
  // reached Moov turning both robots off, and the pulls still open), EXECUTE checksops and the owner only. And SQL 197's
  // public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) replaced in place (same identity, attributes, RETURNS
  // TABLE result and ACL: EXECUTE checksops and the owner) with one more condition: no early pull of the check is
  // claimed, submitted or unknown. Predecessors SQL 97 and SQL 106 (the turn-on rests on the step-up log, as SQL 196's)
  // and SQL 197 (the claim it replaces). Supersedes SQL 197 and SQL 196 (both define the claim: SQL 197 replaced SQL
  // 196's), with superseded_intended_sha256.sql197 and .sql196, so after SQL 199 each counts as applied only while every
  // other object of its own still matches (as SQL 154 for SQL 102 and SQL 98). Prerequisites: the file's own
  // sql199_prerequisite_missing list. definer_writes: the existing relations the DEFINER functions read past RLS as their
  // owner, and check_audit_log, which they write. The foreign keys add only PostgreSQL's internal referential triggers on
  // tenants, check_intake_items and financial_stepup_log (no altered_relations, as SQL 196's). No column, policy, grant
  // or row change on any existing table.
  sql199: {
    "key": "sql199",
    "label": "SQL 199",
    "choice": "sql199-wallet-topup",
    "production_pin_rel": "ops/deployment-guard/sql199-wallet-topup-production-apply.json",
    "script": "sql199-wallet-topup-production-apply",
    "prerequisites": [
      "public.tenants",
      "public.tenant_users",
      "public.financial_stepup_log",
      "public.tenant_wallet_funding_settings",
      "public.check_auto_payouts",
      "public.check_intake_items",
      "public.checkalt_deposits",
      "public.check_stakeholders",
      "public.check_audit_log",
      "public.payment_transfers",
      "public.is_platform_owner()",
      "public.aws_can_access_tenant(uuid)",
      "public.aws_is_cross_tenant_reader()",
      "public.aws_financial_stepup_log_writer_guard()",
      "public.aws_check_auto_payout_shares(uuid)",
      "public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])",
      "auth.uid()",
      "gen_random_uuid()",
      "role checksops",
      "role authenticated",
      "column public.check_audit_log.actor_id",
      "column public.check_audit_log.check_id",
      "column public.check_audit_log.event_data",
      "column public.check_audit_log.event_description",
      "column public.check_audit_log.event_type",
      "column public.check_audit_log.tenant_id",
      "column public.check_auto_payouts.check_id",
      "column public.check_auto_payouts.claimed_at",
      "column public.check_auto_payouts.enabled",
      "column public.check_auto_payouts.enabled_at",
      "column public.check_auto_payouts.enabled_by",
      "column public.check_auto_payouts.finished_at",
      "column public.check_auto_payouts.last_error",
      "column public.check_auto_payouts.send_key",
      "column public.check_auto_payouts.snapshot",
      "column public.check_auto_payouts.status",
      "column public.check_auto_payouts.stepup_log_id",
      "column public.check_auto_payouts.tenant_id",
      "column public.check_auto_payouts.updated_at",
      "column public.check_intake_items.check_stage",
      "column public.check_intake_items.id",
      "column public.check_intake_items.status",
      "column public.check_intake_items.tenant_id",
      "column public.checkalt_deposits.approved_at",
      "column public.checkalt_deposits.check_intake_item_id",
      "column public.checkalt_deposits.checkalt_reference",
      "column public.checkalt_deposits.status",
      "column public.checkalt_deposits.submitted_at",
      "column public.checkalt_deposits.tenant_id",
      "column public.financial_stepup_log.action_key",
      "column public.financial_stepup_log.created_at",
      "column public.financial_stepup_log.factor_type",
      "column public.financial_stepup_log.id",
      "column public.financial_stepup_log.metadata",
      "column public.financial_stepup_log.succeeded",
      "column public.financial_stepup_log.tenant_id",
      "column public.financial_stepup_log.user_id",
      "column public.payment_transfers.check_id",
      "column public.payment_transfers.status",
      "column public.tenant_users.tenant_id",
      "column public.tenant_users.user_id",
      "column public.tenant_wallet_funding_settings.funding_bank_account_id",
      "column public.tenant_wallet_funding_settings.maximum_daily_pull_cents",
      "column public.tenant_wallet_funding_settings.maximum_single_pull_cents",
      "column public.tenant_wallet_funding_settings.tenant_id",
      "column public.tenants.id"
    ],
    "predecessors": [
      "sql97",
      "sql106",
      "sql197"
    ],
    "supersedes": [
      "sql197",
      "sql196"
    ],
    "functions": [
      {
        "identity": "public.aws_set_wallet_topup(uuid, text, boolean, uuid)",
        "acl": [
          "authenticated EXECUTE",
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_wallet_topup_claim(uuid, text, uuid, bigint, timestamp with time zone)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_wallet_topup_finish(uuid, text, text, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_wallet_topup_open_pulls(uuid[])",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "TABLE(pull_id uuid, tenant_id uuid, kind text, check_id uuid, amount_cents bigint, status text, moov_transfer_id text, acted_as uuid, created_at timestamp with time zone)",
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      },
      {
        "identity": "public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "TABLE(check_id uuid, tenant_id uuid, send_key uuid, snapshot jsonb, enabled_by uuid, stepup_log_id uuid, claimed_at timestamp with time zone)",
        "revokes": [
          "PUBLIC EXECUTE",
          "anon EXECUTE",
          "authenticated EXECUTE",
          "service_role EXECUTE"
        ]
      }
    ],
    "policies": [
      {
        "table": "public.tenant_wallet_topup",
        "name": "aws_select_tenant_wallet_topup",
        "cmd": "SELECT",
        "roles": ["authenticated"],
        "permissive": true,
        "qual": "(public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id))",
        "with_check": null
      },
      {
        "table": "public.wallet_topup_pulls",
        "name": "aws_select_wallet_topup_pulls",
        "cmd": "SELECT",
        "roles": ["authenticated"],
        "permissive": true,
        "qual": "(public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id))",
        "with_check": null
      }
    ],
    "tables": [
      {
        "name": "public.tenant_wallet_topup",
        "rls": true,
        "forced": false,
        "columns": [
          ["tenant_id", "uuid", true, null],
          ["daily_enabled", "boolean", true, "false"],
          ["daily_enabled_by", "uuid", false, null],
          ["daily_enabled_at", "timestamp with time zone", false, null],
          ["daily_stepup_log_id", "uuid", false, null],
          ["early_enabled", "boolean", true, "false"],
          ["early_enabled_by", "uuid", false, null],
          ["early_enabled_at", "timestamp with time zone", false, null],
          ["early_stepup_log_id", "uuid", false, null],
          ["stopped_at", "timestamp with time zone", false, null],
          ["stopped_reason", "text", false, null],
          ["created_at", "timestamp with time zone", true, "now()"],
          ["updated_at", "timestamp with time zone", true, "now()"]
        ],
        "constraints": [
          ["tenant_wallet_topup_daily_authorized", "CHECK (((NOT daily_enabled) OR ((daily_enabled_by IS NOT NULL) AND (daily_enabled_at IS NOT NULL) AND (daily_stepup_log_id IS NOT NULL))))"],
          ["tenant_wallet_topup_daily_stepup_log_id_fkey", "FOREIGN KEY (daily_stepup_log_id) REFERENCES public.financial_stepup_log(id)"],
          ["tenant_wallet_topup_early_authorized", "CHECK (((NOT early_enabled) OR ((early_enabled_by IS NOT NULL) AND (early_enabled_at IS NOT NULL) AND (early_stepup_log_id IS NOT NULL))))"],
          ["tenant_wallet_topup_early_stepup_log_id_fkey", "FOREIGN KEY (early_stepup_log_id) REFERENCES public.financial_stepup_log(id)"],
          ["tenant_wallet_topup_pkey", "PRIMARY KEY (tenant_id)"],
          ["tenant_wallet_topup_tenant_id_fkey", "FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE"]
        ],
        "indexes": [
          ["tenant_wallet_topup_pkey", "CREATE UNIQUE INDEX tenant_wallet_topup_pkey ON public.tenant_wallet_topup USING btree (tenant_id)"]
        ],
        "acl": ["authenticated SELECT", "checksops SELECT"]
      },
      {
        "name": "public.wallet_topup_pulls",
        "rls": true,
        "forced": false,
        "columns": [
          ["id", "uuid", true, "gen_random_uuid()"],
          ["tenant_id", "uuid", true, null],
          ["kind", "text", true, null],
          ["check_id", "uuid", false, null],
          ["business_date", "date", true, null],
          ["amount_cents", "bigint", true, null],
          ["status", "text", true, "'claimed'::text"],
          ["acted_as", "uuid", true, null],
          ["stepup_log_id", "uuid", true, null],
          ["moov_transfer_id", "text", false, null],
          ["last_error", "text", false, null],
          ["created_at", "timestamp with time zone", true, "now()"],
          ["updated_at", "timestamp with time zone", true, "now()"],
          ["finished_at", "timestamp with time zone", false, null]
        ],
        "constraints": [
          ["wallet_topup_pulls_amount_check", "CHECK ((amount_cents > 0))"],
          ["wallet_topup_pulls_check_id_fkey", "FOREIGN KEY (check_id) REFERENCES public.check_intake_items(id) ON DELETE SET NULL"],
          ["wallet_topup_pulls_daily_no_check", "CHECK (((kind <> 'daily'::text) OR (check_id IS NULL)))"],
          ["wallet_topup_pulls_kind_check", "CHECK ((kind = ANY (ARRAY['daily'::text, 'early'::text])))"],
          ["wallet_topup_pulls_pkey", "PRIMARY KEY (id)"],
          ["wallet_topup_pulls_status_check", "CHECK ((status = ANY (ARRAY['claimed'::text, 'submitted'::text, 'completed'::text, 'failed'::text, 'returned'::text, 'unknown'::text])))"],
          ["wallet_topup_pulls_stepup_log_id_fkey", "FOREIGN KEY (stepup_log_id) REFERENCES public.financial_stepup_log(id)"],
          ["wallet_topup_pulls_tenant_id_fkey", "FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE"]
        ],
        "indexes": [
          ["wallet_topup_pulls_daily_once_idx", "CREATE UNIQUE INDEX wallet_topup_pulls_daily_once_idx ON public.wallet_topup_pulls USING btree (tenant_id, business_date) WHERE (kind = 'daily'::text)"],
          ["wallet_topup_pulls_early_once_idx", "CREATE UNIQUE INDEX wallet_topup_pulls_early_once_idx ON public.wallet_topup_pulls USING btree (check_id) WHERE (kind = 'early'::text)"],
          ["wallet_topup_pulls_pkey", "CREATE UNIQUE INDEX wallet_topup_pulls_pkey ON public.wallet_topup_pulls USING btree (id)"],
          ["wallet_topup_pulls_tenant_status_idx", "CREATE INDEX wallet_topup_pulls_tenant_status_idx ON public.wallet_topup_pulls USING btree (tenant_id, status)"]
        ],
        "acl": ["authenticated SELECT", "checksops SELECT"]
      }
    ],
    "definer_writes": [
      "public.tenants",
      "public.tenant_users",
      "public.financial_stepup_log",
      "public.tenant_wallet_funding_settings",
      "public.check_auto_payouts",
      "public.check_intake_items",
      "public.checkalt_deposits",
      "public.check_stakeholders",
      "public.check_audit_log",
      "public.payment_transfers"
    ]
  },
  // SQL 200 (owner 2026-12-17: ChecksOps "inside Procore", "side panel next to projects", a Procore project matches "a
  // job/claim", "yes start the database PR"): which ChecksOps job a Procore project goes with, for the side panel. One
  // new table, public.procore_project_links (RLS on, SQL 173's tenant-scoped SELECT policy, SELECT for checksops and
  // authenticated only; exactly one of claim_id and cash_job_id; one job per Procore project per company), and two new
  // SECURITY DEFINER functions, aws_procore_project_link_set and aws_procore_project_link_clear, EXECUTE checksops and
  // the owner. Modelled on SQL 173. No predecessor; nothing superseded. definer_writes: the set function reads claims,
  // cash_jobs and check_intake_items past RLS (the sql200_definer_cannot_read check names them).
  sql200: {
    "key": "sql200",
    "label": "SQL 200",
    "choice": "sql200-procore-project-links",
    "production_pin_rel": "ops/deployment-guard/sql200-procore-project-links-production-apply.json",
    "script": "sql200-procore-project-links-production-apply",
    "prerequisites": [
      "public.claims",
      "public.cash_jobs",
      "public.check_intake_items",
      "public.tenant_users",
      "public.aws_can_write_tenant(uuid)",
      "public.aws_can_access_tenant(uuid)",
      "public.aws_is_cross_tenant_reader()",
      "auth.uid()",
      "gen_random_uuid()",
      "role checksops",
      "role authenticated",
      "column public.cash_jobs.id",
      "column public.cash_jobs.tenant_id",
      "column public.check_intake_items.claim_id",
      "column public.check_intake_items.tenant_id",
      "column public.claims.id",
      "column public.claims.org_id",
      "column public.tenant_users.tenant_id",
      "column public.tenant_users.user_id"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_procore_project_link_set(uuid, bigint, bigint, uuid, uuid, uuid)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"]
      },
      {
        "identity": "public.aws_procore_project_link_clear(uuid, bigint, bigint, uuid)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"]
      }
    ],
    "policies": [
      {
        "table": "public.procore_project_links",
        "name": "aws_select_procore_project_links",
        "cmd": "SELECT",
        "roles": ["authenticated"],
        "permissive": true,
        "qual": "(public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id))",
        "with_check": null
      }
    ],
    "tables": [
      {
        "name": "public.procore_project_links",
        "rls": true,
        "forced": false,
        "columns": [
          ["id", "uuid", true, "gen_random_uuid()"],
          ["tenant_id", "uuid", true, null],
          ["procore_company_id", "bigint", true, null],
          ["procore_project_id", "bigint", true, null],
          ["claim_id", "uuid", false, null],
          ["cash_job_id", "uuid", false, null],
          ["linked_by", "uuid", true, null],
          ["created_at", "timestamp with time zone", true, "now()"],
          ["updated_at", "timestamp with time zone", true, "now()"]
        ],
        "constraints": [
          ["procore_project_links_cash_job_id_fkey", "FOREIGN KEY (cash_job_id) REFERENCES public.cash_jobs(id) ON DELETE CASCADE"],
          ["procore_project_links_claim_id_fkey", "FOREIGN KEY (claim_id) REFERENCES public.claims(id) ON DELETE CASCADE"],
          ["procore_project_links_ids", "CHECK (((procore_company_id > 0) AND (procore_project_id > 0)))"],
          ["procore_project_links_one_job", "CHECK ((num_nonnulls(claim_id, cash_job_id) = 1))"],
          ["procore_project_links_pkey", "PRIMARY KEY (id)"]
        ],
        "indexes": [
          ["procore_project_links_pkey", "CREATE UNIQUE INDEX procore_project_links_pkey ON public.procore_project_links USING btree (id)"],
          ["procore_project_links_tenant_cash_job_idx", "CREATE INDEX procore_project_links_tenant_cash_job_idx ON public.procore_project_links USING btree (tenant_id, cash_job_id) WHERE (cash_job_id IS NOT NULL)"],
          ["procore_project_links_tenant_claim_idx", "CREATE INDEX procore_project_links_tenant_claim_idx ON public.procore_project_links USING btree (tenant_id, claim_id) WHERE (claim_id IS NOT NULL)"],
          ["procore_project_links_tenant_project", "CREATE UNIQUE INDEX procore_project_links_tenant_project ON public.procore_project_links USING btree (tenant_id, procore_company_id, procore_project_id)"]
        ],
        "acl": ["authenticated SELECT", "checksops SELECT"]
      }
    ],
    "definer_writes": [
      "public.claims",
      "public.cash_jobs",
      "public.check_intake_items"
    ]
  },
  // SQL 201: the one Check Alt deposit attempt Check Alt answered not-ok because the depositor account was not
  // registered goes back to queued (owner 2026-12-18: "I spoke with Chec Alt and they advise that the account wasn't
  // registered and asked that we re-register it and try the deposit again", then "I re-registered it, start SQL 201").
  // The 14:25 UTC press was posted, Check Alt answered not-ok, and the row was saved status 'error', failure_class
  // 'provider_error', provider_http_attempted_at set, no reference; every later press answers reconciliation_required.
  // SQL 174's shape: one owner-only SECURITY DEFINER function, aws_checkalt_reset_error_attempt(timestamptz,
  // timestamptz) (search_path public, pg_temp; row_security off; EXECUTE for the owner only), which the file calls once
  // for the minute 2026-12-18 14:25 UTC: exactly one error attempt is reset (failure_class and last_error cleared too,
  // since persistProviderOutcome COALESCEs them), none is a no-op, more than one raises. The fingerprint is the
  // function's (the row is data); the data rule is the declared count checkalt_error_attempts_in_window (the function's
  // own matching rule, aggregate only: never ids, amounts or names) and the per-environment precondition
  // checkalt_error_attempt_in_window, as SQL 174's: production must hold exactly one such attempt before the apply (the
  // checkalt-deposit-state-inspect of PR 2571, SSM 35eceb33, found one), staging none (the row exists only in
  // production; the staging apply proves the file, the owner-only function and the zero-row path).
  // checkalt_error_reset_attempts_in_window counts the rows the function has already reset (informational, for the
  // record). definer_writes: the function updates checkalt_deposits and reads check_intake_items past RLS (row_security
  // off). No predecessor; the four status triggers on checkalt_deposits (SQL 120, 121, 123, 152) do nothing for error ->
  // queued, so none is a predecessor.
  sql201: {
    "key": "sql201",
    "label": "SQL 201",
    "choice": "sql201-checkalt-reset-error-attempt",
    "production_pin_rel": "ops/deployment-guard/sql201-checkalt-reset-error-attempt-production-apply.json",
    "script": "sql201-checkalt-reset-error-attempt-production-apply",
    "prerequisites": [
      "public.checkalt_deposits",
      "public.check_intake_items",
      "column public.check_intake_items.deposited_at",
      "column public.check_intake_items.id",
      "column public.checkalt_deposits.check_intake_item_id",
      "column public.checkalt_deposits.checkalt_reference",
      "column public.checkalt_deposits.created_at",
      "column public.checkalt_deposits.failure_class",
      "column public.checkalt_deposits.id",
      "column public.checkalt_deposits.last_error",
      "column public.checkalt_deposits.last_status_payload",
      "column public.checkalt_deposits.provider_http_attempted_at",
      "column public.checkalt_deposits.status",
      "column public.checkalt_deposits.updated_at"
    ],
    "predecessors": [],
    "counts": {
      "checkalt_error_attempts_in_window": {
        "requires": [
          "public.checkalt_deposits",
          "public.check_intake_items"
        ],
        "sql": "SELECT count(*)::int AS n FROM public.checkalt_deposits d\nJOIN public.check_intake_items c ON c.id = d.check_intake_item_id\nWHERE d.checkalt_reference IS NULL AND d.status = 'error'\nAND d.failure_class = 'provider_error' AND d.last_error IS NOT NULL AND d.last_status_payload->>'phase' = 'provider_outcome'\nAND d.provider_http_attempted_at >= '2026-12-18 14:25:00+00'::timestamptz AND d.provider_http_attempted_at < '2026-12-18 14:26:00+00'::timestamptz\nAND d.created_at >= '2026-12-18 14:25:00+00'::timestamptz AND d.created_at < '2026-12-18 14:26:00+00'::timestamptz\nAND c.deposited_at IS NULL\nAND NOT EXISTS (SELECT 1 FROM public.checkalt_deposits o WHERE o.check_intake_item_id = d.check_intake_item_id AND o.id <> d.id)"
      },
      "checkalt_error_reset_attempts_in_window": {
        "requires": [
          "public.checkalt_deposits"
        ],
        "sql": "SELECT count(*)::int AS n FROM public.checkalt_deposits d\nWHERE d.status = 'queued' AND d.provider_http_attempted_at IS NULL AND d.checkalt_reference IS NULL\nAND d.created_at >= '2026-12-18 14:25:00+00'::timestamptz AND d.created_at < '2026-12-18 14:26:00+00'::timestamptz\nAND d.last_status_payload->'stranded_reset'->>'migration' = '201'"
      }
    },
    "extra_preconditions": [
      "checkalt_error_attempt_in_window"
    ],
    "functions": [
      {
        "identity": "public.aws_checkalt_reset_error_attempt(timestamp with time zone, timestamp with time zone)",
        "acl": [
          "owner EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.checkalt_deposits",
      "public.check_intake_items"
    ]
  },
  // SQL 202: a company's ClaimTitan connection and which ClaimTitan claim goes with which ChecksOps claim, for the
  // ClaimTitan claim import (owner 2026-12-18/19: "Can we start looking at claim titan integration and ChecksOps with
  // what we have", the design docs/CLAIMTITAN_INTEGRATION_DESIGN.md with D1-D5 accepted, "Start the migration PR", and
  // "Yes if that makes the most sense" to keeping the token in AWS Secrets Manager like Procore's). SQL 200's shape: two
  // new tables (RLS on, one tenant SELECT policy each, SELECT only for checksops and authenticated, no token column) and
  // five checksops-only SECURITY DEFINER functions. No predecessor; supersedes nothing; claims and check_intake_items are
  // only read. The count claims_claim_number_unique is reported, never a precondition: whether public.claims still holds
  // the single-column UNIQUE on claim_number (the design's V1), which the import's matching depends on.
  sql202: {
    "key": "sql202",
    "label": "SQL 202",
    "choice": "sql202-claimtitan-connections",
    "production_pin_rel": "ops/deployment-guard/sql202-claimtitan-connections-production-apply.json",
    "script": "sql202-claimtitan-connections-production-apply",
    "prerequisites": [
      "public.claims",
      "public.check_intake_items",
      "public.tenant_users",
      "public.aws_can_write_tenant(uuid)",
      "public.aws_can_access_tenant(uuid)",
      "public.aws_is_cross_tenant_reader()",
      "auth.uid()",
      "gen_random_uuid()",
      "role checksops",
      "role authenticated",
      "column public.check_intake_items.claim_id",
      "column public.check_intake_items.tenant_id",
      "column public.claims.id",
      "column public.claims.org_id",
      "column public.tenant_users.tenant_id",
      "column public.tenant_users.user_id"
    ],
    "predecessors": [],
    "counts": {
      "claims_claim_number_unique": {
        "requires": [
          "public.claims"
        ],
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_index i\nJOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]\nWHERE i.indrelid = pg_catalog.to_regclass('public.claims') AND i.indisunique AND i.indnkeyatts = 1 AND i.indpred IS NULL AND i.indexprs IS NULL\nAND a.attname = 'claim_number'"
      }
    },
    "functions": [
      {
        "identity": "public.aws_claimtitan_connection_save(uuid, bigint, text, bigint, text, uuid)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"]
      },
      {
        "identity": "public.aws_claimtitan_connection_disconnect(uuid, uuid, uuid)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"]
      },
      {
        "identity": "public.aws_claimtitan_connection_refresh_result(uuid, text, timestamp with time zone, text)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"]
      },
      {
        "identity": "public.aws_claimtitan_claim_link_record(uuid, bigint, uuid, text, timestamp with time zone, uuid)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"]
      },
      {
        "identity": "public.aws_claimtitan_claim_link_mark_stale(uuid, bigint)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"]
      }
    ],
    "policies": [
      {
        "table": "public.claimtitan_connections",
        "name": "aws_select_claimtitan_connections",
        "cmd": "SELECT",
        "roles": ["authenticated"],
        "permissive": true,
        "qual": "(public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id))",
        "with_check": null
      },
      {
        "table": "public.claimtitan_claim_links",
        "name": "aws_select_claimtitan_claim_links",
        "cmd": "SELECT",
        "roles": ["authenticated"],
        "permissive": true,
        "qual": "(public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id))",
        "with_check": null
      }
    ],
    "tables": [
      {
        "name": "public.claimtitan_connections",
        "rls": true,
        "forced": false,
        "columns": [
          ["id", "uuid", true, "gen_random_uuid()"],
          ["tenant_id", "uuid", true, null],
          ["team_id", "bigint", true, null],
          ["team_name", "text", true, null],
          ["ct_user_id", "bigint", true, null],
          ["ct_user_email", "text", true, null],
          ["status", "text", true, "'active'::text"],
          ["refresh_cursor", "timestamp with time zone", false, null],
          ["last_refresh_at", "timestamp with time zone", false, null],
          ["last_error_code", "text", false, null],
          ["last_error_at", "timestamp with time zone", false, null],
          ["notes_enabled", "boolean", true, "false"],
          ["connected_by", "uuid", true, null],
          ["connected_at", "timestamp with time zone", true, "now()"],
          ["disconnected_by", "uuid", false, null],
          ["disconnected_at", "timestamp with time zone", false, null],
          ["created_at", "timestamp with time zone", true, "now()"],
          ["updated_at", "timestamp with time zone", true, "now()"]
        ],
        "constraints": [
          ["claimtitan_connections_email", "CHECK ((((length(ct_user_email) >= 3) AND (length(ct_user_email) <= 320)) AND (strpos(ct_user_email, '@'::text) > 1)))"],
          ["claimtitan_connections_error_code", "CHECK (((last_error_code IS NULL) OR (last_error_code ~ '^[a-z0-9_]{1,80}$'::text)))"],
          ["claimtitan_connections_ids", "CHECK (((team_id > 0) AND (ct_user_id > 0)))"],
          ["claimtitan_connections_pkey", "PRIMARY KEY (id)"],
          ["claimtitan_connections_status", "CHECK ((status = ANY (ARRAY['active'::text, 'needs_reconnect'::text, 'disconnected'::text])))"],
          ["claimtitan_connections_team_name", "CHECK (((length(team_name) >= 1) AND (length(team_name) <= 200)))"]
        ],
        "indexes": [
          ["claimtitan_connections_active_idx", "CREATE INDEX claimtitan_connections_active_idx ON public.claimtitan_connections USING btree (last_refresh_at) WHERE (status = 'active'::text)"],
          ["claimtitan_connections_pkey", "CREATE UNIQUE INDEX claimtitan_connections_pkey ON public.claimtitan_connections USING btree (id)"],
          ["claimtitan_connections_tenant_team", "CREATE UNIQUE INDEX claimtitan_connections_tenant_team ON public.claimtitan_connections USING btree (tenant_id, team_id)"]
        ],
        "acl": ["authenticated SELECT", "checksops SELECT"]
      },
      {
        "name": "public.claimtitan_claim_links",
        "rls": true,
        "forced": false,
        "columns": [
          ["id", "uuid", true, "gen_random_uuid()"],
          ["tenant_id", "uuid", true, null],
          ["connection_id", "uuid", true, null],
          ["ct_claim_id", "bigint", true, null],
          ["claim_id", "uuid", true, null],
          ["match_method", "text", true, null],
          ["ct_updated_at", "timestamp with time zone", false, null],
          ["last_synced_at", "timestamp with time zone", true, "now()"],
          ["stale", "boolean", true, "false"],
          ["linked_by", "uuid", false, null],
          ["created_at", "timestamp with time zone", true, "now()"],
          ["updated_at", "timestamp with time zone", true, "now()"]
        ],
        "constraints": [
          ["claimtitan_claim_links_claim_id_fkey", "FOREIGN KEY (claim_id) REFERENCES public.claims(id) ON DELETE CASCADE"],
          ["claimtitan_claim_links_connection_id_fkey", "FOREIGN KEY (connection_id) REFERENCES public.claimtitan_connections(id)"],
          ["claimtitan_claim_links_ct_claim", "CHECK ((ct_claim_id > 0))"],
          ["claimtitan_claim_links_manual_by", "CHECK (((match_method = 'manual'::text) = (linked_by IS NOT NULL)))"],
          ["claimtitan_claim_links_method", "CHECK ((match_method = ANY (ARRAY['created'::text, 'matched_claim_number'::text, 'manual'::text])))"],
          ["claimtitan_claim_links_pkey", "PRIMARY KEY (id)"]
        ],
        "indexes": [
          ["claimtitan_claim_links_connection_claim", "CREATE UNIQUE INDEX claimtitan_claim_links_connection_claim ON public.claimtitan_claim_links USING btree (connection_id, claim_id)"],
          ["claimtitan_claim_links_connection_ct_claim", "CREATE UNIQUE INDEX claimtitan_claim_links_connection_ct_claim ON public.claimtitan_claim_links USING btree (connection_id, ct_claim_id)"],
          ["claimtitan_claim_links_pkey", "CREATE UNIQUE INDEX claimtitan_claim_links_pkey ON public.claimtitan_claim_links USING btree (id)"],
          ["claimtitan_claim_links_tenant_claim_idx", "CREATE INDEX claimtitan_claim_links_tenant_claim_idx ON public.claimtitan_claim_links USING btree (tenant_id, claim_id)"]
        ],
        "acl": ["authenticated SELECT", "checksops SELECT"]
      }
    ],
    "definer_writes": [
      "public.claims",
      "public.check_intake_items"
    ]
  },
  // SQL 203 (owner report 2026-12-19: Condition One could not pay its partner Freedom Adjustment LLC, "This partner
  // hasn't finished payment setup"; Freedom's Moov account was connected outside ChecksOps and carries no foreignID or
  // checksops_tenant_id metadata, so moov-send.mjs's GET /accounts?foreignID= finds nothing): SQL 165's shape, one new
  // read-only function public.aws_partner_payment_account(uuid, uuid, uuid, text) RETURNS jsonb (plpgsql, STABLE,
  // SECURITY DEFINER, search_path public, row_security off; EXECUTE checksops and the owner). A member of the paying
  // organization (auth.uid(), aws_user_tenant_ids()) reads only the provider_account_id the partner saved in
  // payment_provider_accounts (provider moov, the asked environment, latest updated_at), and only while moov-send.mjs's
  // partner rule holds (the check shared with the partner, or the pair live in tenant_partnerships with no later
  // revocation of the pair or of this check's share). No predecessor: no release file defines the function, so the
  // expected pre-state in both databases is the derived absent state (releaseStateHash('sql203', {})). Prerequisites: the
  // file's own sql203_prerequisite_missing list. definer_writes lists the relations the function reads past RLS, as the
  // file's sql203_definer_cannot_read check names them (as SQL 165 listed its reads). No table, column, policy, trigger,
  // grant on a table or row change.
  sql203: {
    "key": "sql203",
    "label": "SQL 203",
    "choice": "sql203-partner-payment-account",
    "production_pin_rel": "ops/deployment-guard/sql203-partner-payment-account-production-apply.json",
    "script": "sql203-partner-payment-account-production-apply",
    "prerequisites": [
      "public.tenant_users",
      "public.shared_checks",
      "public.tenant_partnerships",
      "public.payment_provider_accounts",
      "auth.uid()",
      "public.aws_user_tenant_ids()",
      "role checksops",
      "column public.payment_provider_accounts.environment",
      "column public.payment_provider_accounts.provider",
      "column public.payment_provider_accounts.provider_account_id",
      "column public.payment_provider_accounts.tenant_id",
      "column public.payment_provider_accounts.updated_at",
      "column public.shared_checks.check_id",
      "column public.shared_checks.revoked_at",
      "column public.shared_checks.source_tenant_id",
      "column public.shared_checks.target_tenant_id",
      "column public.tenant_partnerships.accepted_at",
      "column public.tenant_partnerships.created_at",
      "column public.tenant_partnerships.invitee_tenant_id",
      "column public.tenant_partnerships.inviter_tenant_id",
      "column public.tenant_partnerships.revoked_at",
      "column public.tenant_partnerships.status"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_partner_payment_account(uuid, uuid, uuid, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.shared_checks",
      "public.tenant_partnerships",
      "public.payment_provider_accounts"
    ]
  },
  // SQL 204: ClaimTitan Phase B, check updates as notes on the ClaimTitan claim (owner 2026-12-20: "Start phase B", the
  // design docs/CLAIMTITAN_PHASE_B_NOTES_DESIGN.md with B1-B6 accepted, then "Start the migration PR"). SQL 187's shape
  // for the outbox and its check trigger, SQL 202's for the table and the member function: one new table
  // claimtitan_note_outbox (RLS on, one tenant SELECT policy, SELECT only for checksops and authenticated, no token or note
  // text column), one new AFTER INSERT OR UPDATE OF status, check_stage, claim_id trigger on check_intake_items (its
  // function owner-only; it never fails the change it watches), and three checksops-only SECURITY DEFINER functions (the
  // member switch, the sender's claim and finish). No predecessor: SQL 202's tables are prerequisites, and no earlier
  // release file is replaced, so SQL 204 supersedes nothing. altered_relations: check_intake_items (the new trigger).
  // definer_writes: the three relations the file's sql204_definer_cannot_read check names.
  sql204: {
    "key": "sql204",
    "label": "SQL 204",
    "choice": "sql204-claimtitan-note-outbox",
    "production_pin_rel": "ops/deployment-guard/sql204-claimtitan-note-outbox-production-apply.json",
    "script": "sql204-claimtitan-note-outbox-production-apply",
    "prerequisites": [
      "public.check_intake_items",
      "public.claimtitan_connections",
      "public.claimtitan_claim_links",
      "public.aws_can_write_tenant(uuid)",
      "public.aws_can_access_tenant(uuid)",
      "public.aws_is_cross_tenant_reader()",
      "auth.uid()",
      "gen_random_uuid()",
      "pg_current_xact_id()",
      "role checksops",
      "role authenticated",
      "column public.check_intake_items.amount",
      "column public.check_intake_items.carrier_name",
      "column public.check_intake_items.check_number",
      "column public.check_intake_items.check_stage",
      "column public.check_intake_items.claim_id",
      "column public.check_intake_items.id",
      "column public.check_intake_items.issue_date",
      "column public.check_intake_items.status",
      "column public.check_intake_items.tenant_id",
      "column public.claimtitan_claim_links.claim_id",
      "column public.claimtitan_claim_links.connection_id",
      "column public.claimtitan_claim_links.ct_claim_id",
      "column public.claimtitan_claim_links.id",
      "column public.claimtitan_claim_links.stale",
      "column public.claimtitan_claim_links.tenant_id",
      "column public.claimtitan_connections.id",
      "column public.claimtitan_connections.notes_enabled",
      "column public.claimtitan_connections.status",
      "column public.claimtitan_connections.team_id",
      "column public.claimtitan_connections.tenant_id",
      "column public.claimtitan_connections.updated_at"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_claimtitan_connection_set_notes(uuid, uuid, boolean, uuid)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"],
        "revokes": ["PUBLIC EXECUTE", "anon EXECUTE", "authenticated EXECUTE", "service_role EXECUTE"]
      },
      {
        "identity": "public.aws_claimtitan_on_check_change()",
        "acl": ["owner EXECUTE"],
        "revokes": ["PUBLIC EXECUTE", "anon EXECUTE", "authenticated EXECUTE", "service_role EXECUTE"]
      },
      {
        "identity": "public.aws_claimtitan_notes_claim(integer)",
        "result": "TABLE(note_id uuid, tenant_id uuid, connection_id uuid, team_id bigint, ct_claim_id bigint, check_id uuid, milestone text, attempt integer, queued_at timestamp with time zone, carrier_name text, check_number text, amount numeric, issue_date date)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"],
        "revokes": ["PUBLIC EXECUTE", "anon EXECUTE", "authenticated EXECUTE", "service_role EXECUTE"]
      },
      {
        "identity": "public.aws_claimtitan_note_finish(uuid, boolean, integer, text, bigint, integer)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"],
        "revokes": ["PUBLIC EXECUTE", "anon EXECUTE", "authenticated EXECUTE", "service_role EXECUTE"]
      }
    ],
    "policies": [
      {
        "table": "public.claimtitan_note_outbox",
        "name": "aws_select_claimtitan_note_outbox",
        "cmd": "SELECT",
        "roles": ["authenticated"],
        "permissive": true,
        "qual": "(public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id))",
        "with_check": null
      }
    ],
    "tables": [
      {
        "name": "public.claimtitan_note_outbox",
        "rls": true,
        "forced": false,
        "columns": [
          ["id", "uuid", true, "gen_random_uuid()"],
          ["tenant_id", "uuid", true, null],
          ["connection_id", "uuid", true, null],
          ["link_id", "uuid", true, null],
          ["ct_claim_id", "bigint", true, null],
          ["check_id", "uuid", true, null],
          ["milestone", "text", true, null],
          ["dedupe_key", "text", true, null],
          ["status", "text", true, "'pending'::text"],
          ["attempts", "integer", true, "0"],
          ["next_attempt_at", "timestamp with time zone", true, "now()"],
          ["claimed_at", "timestamp with time zone", false, null],
          ["sent_at", "timestamp with time zone", false, null],
          ["finished_at", "timestamp with time zone", false, null],
          ["last_status_code", "integer", false, null],
          ["last_error", "text", false, null],
          ["ct_note_id", "bigint", false, null],
          ["created_at", "timestamp with time zone", true, "now()"]
        ],
        "constraints": [
          ["claimtitan_note_outbox_attempts", "CHECK (((attempts >= 0) AND (attempts <= 4)))"],
          ["claimtitan_note_outbox_check_id_fkey", "FOREIGN KEY (check_id) REFERENCES public.check_intake_items(id) ON DELETE CASCADE"],
          ["claimtitan_note_outbox_connection_id_fkey", "FOREIGN KEY (connection_id) REFERENCES public.claimtitan_connections(id)"],
          ["claimtitan_note_outbox_ct_claim", "CHECK ((ct_claim_id > 0))"],
          ["claimtitan_note_outbox_dedupe_key", "CHECK (((length(dedupe_key) >= 1) AND (length(dedupe_key) <= 200)))"],
          ["claimtitan_note_outbox_error", "CHECK (((last_error IS NULL) OR ((length(last_error) >= 1) AND (length(last_error) <= 500))))"],
          ["claimtitan_note_outbox_link_id_fkey", "FOREIGN KEY (link_id) REFERENCES public.claimtitan_claim_links(id) ON DELETE CASCADE"],
          ["claimtitan_note_outbox_milestone", "CHECK ((milestone = ANY (ARRAY['received'::text, 'signatures_requested'::text, 'approved_for_deposit'::text, 'branch_deposit_required'::text, 'loss_draft'::text, 'reissue_requested'::text, 'voided'::text, 'deposited'::text, 'funds_released'::text])))"],
          ["claimtitan_note_outbox_note_id", "CHECK (((ct_note_id IS NULL) OR (ct_note_id > 0)))"],
          ["claimtitan_note_outbox_pkey", "PRIMARY KEY (id)"],
          ["claimtitan_note_outbox_status", "CHECK ((status = ANY (ARRAY['pending'::text, 'sending'::text, 'sent'::text, 'failed'::text, 'switched_off'::text, 'stale_link'::text])))"],
          ["claimtitan_note_outbox_status_code", "CHECK (((last_status_code IS NULL) OR ((last_status_code >= 100) AND (last_status_code <= 599))))"]
        ],
        "indexes": [
          ["claimtitan_note_outbox_connection_idx", "CREATE INDEX claimtitan_note_outbox_connection_idx ON public.claimtitan_note_outbox USING btree (connection_id, created_at)"],
          ["claimtitan_note_outbox_dedupe", "CREATE UNIQUE INDEX claimtitan_note_outbox_dedupe ON public.claimtitan_note_outbox USING btree (dedupe_key)"],
          ["claimtitan_note_outbox_due_idx", "CREATE INDEX claimtitan_note_outbox_due_idx ON public.claimtitan_note_outbox USING btree (next_attempt_at) WHERE (status = ANY (ARRAY['pending'::text, 'sending'::text]))"],
          ["claimtitan_note_outbox_pkey", "CREATE UNIQUE INDEX claimtitan_note_outbox_pkey ON public.claimtitan_note_outbox USING btree (id)"]
        ],
        "acl": ["authenticated SELECT", "checksops SELECT"]
      }
    ],
    "triggers": [
      {
        "table": "public.check_intake_items",
        "name": "aws_claimtitan_note_check_change",
        "def": "CREATE TRIGGER aws_claimtitan_note_check_change AFTER INSERT OR UPDATE OF status, check_stage, claim_id ON public.check_intake_items FOR EACH ROW EXECUTE FUNCTION public.aws_claimtitan_on_check_change()"
      }
    ],
    "definer_writes": [
      "public.check_intake_items",
      "public.claimtitan_connections",
      "public.claimtitan_claim_links"
    ],
    "altered_relations": [
      "public.check_intake_items"
    ]
  },
  // SQL 205: ClaimTitan claim refresh, the two reads the scheduled claimtitan-sync job needs (owner 2026-12-21: "Start
  // claim refresh", the design docs/CLAIMTITAN_CLAIM_REFRESH_DESIGN.md with R1-R6 accepted ("Accept R1-R6 and merge"),
  // then "Add SQL 205 first"). The job runs as checksops with no app identity, so the RLS policies of claims and SQL 202's
  // tables hide every row from it; SQL 203's shape: read-only checksops-only SECURITY DEFINER functions, no table,
  // policy or trigger. No predecessor: SQL 202's tables are prerequisites and no earlier release file is replaced.
  // definer_writes: the four relations the file's sql205_definer_cannot_read check names (the engine's definer check
  // is the same ownership/BYPASSRLS test the file makes; the functions only read them).
  sql205: {
    "key": "sql205",
    "label": "SQL 205",
    "choice": "sql205-claimtitan-refresh-reads",
    "production_pin_rel": "ops/deployment-guard/sql205-claimtitan-refresh-reads-production-apply.json",
    "script": "sql205-claimtitan-refresh-reads-production-apply",
    "prerequisites": [
      "public.claims",
      "public.check_intake_items",
      "public.claimtitan_connections",
      "public.claimtitan_claim_links",
      "role checksops",
      "column public.check_intake_items.claim_id",
      "column public.check_intake_items.tenant_id",
      "column public.claims.claim_number",
      "column public.claims.created_at",
      "column public.claims.id",
      "column public.claims.org_id",
      "column public.claimtitan_claim_links.claim_id",
      "column public.claimtitan_claim_links.connection_id",
      "column public.claimtitan_claim_links.ct_claim_id",
      "column public.claimtitan_claim_links.match_method",
      "column public.claimtitan_claim_links.stale",
      "column public.claimtitan_connections.id",
      "column public.claimtitan_connections.last_refresh_at",
      "column public.claimtitan_connections.refresh_cursor",
      "column public.claimtitan_connections.status",
      "column public.claimtitan_connections.team_id",
      "column public.claimtitan_connections.tenant_id"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_claimtitan_refresh_connections(integer)",
        "result": "TABLE(connection_id uuid, tenant_id uuid, team_id bigint, refresh_cursor timestamp with time zone, last_refresh_at timestamp with time zone, catch_up boolean)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"],
        "revokes": ["PUBLIC EXECUTE", "anon EXECUTE", "authenticated EXECUTE", "service_role EXECUTE"]
      },
      {
        "identity": "public.aws_claimtitan_refresh_candidates(uuid, text[])",
        "acl": ["checksops EXECUTE", "owner EXECUTE"],
        "revokes": ["PUBLIC EXECUTE", "anon EXECUTE", "authenticated EXECUTE", "service_role EXECUTE"]
      }
    ],
    "definer_writes": [
      "public.claims",
      "public.check_intake_items",
      "public.claimtitan_connections",
      "public.claimtitan_claim_links"
    ]
  },
  // SQL 206 (owner 2026-12-21: "send fewer reminders", to an offer of days 1, 3, 7 and 14): two functions replaced in
  // place, same identity, attributes, result and ACL (EXECUTE checksops and the owner). SQL 194's
  // public.aws_endorsement_reminders_claim(timestamptz, integer): only the due rule changes, a wait of 20, 44, 92 or 164
  // hours after 1, 2, 3 or 4 emails and none after 5 (SQL 194: 20 hours each, 30 emails). SQL 193's
  // public.aws_endorsement_reminder_finish(uuid, boolean, text): escalation_needed after the 5th email, not the 30th, and
  // the audit text. Predecessors SQL 194 (the claim) and SQL 193 (the finish function, which SQL 194 left alone).
  // Supersedes both, with superseded_intended_sha256.sql194 and .sql193: after SQL 206 SQL 194 counts as applied only
  // while its columns, CHECKs, policy and messages function still match. Prerequisites: the file's own
  // sql206_prerequisite_missing list. definer_writes: SQL 193's, what the two functions read or write with row security
  // off. No table, column, policy, grant on a table or row change.
  sql206: {
    "key": "sql206",
    "label": "SQL 206",
    "choice": "sql206-endorsement-fewer-reminders",
    "production_pin_rel": "ops/deployment-guard/sql206-endorsement-fewer-reminders-production-apply.json",
    "script": "sql206-endorsement-fewer-reminders-production-apply",
    "prerequisites": [
      "public.check_endorsements",
      "public.check_intake_items",
      "public.endorsement_audit_log",
      "public.check_audit_log",
      "public.tenants",
      "public.aws_endorsement_reminders_claim(timestamp with time zone, integer)",
      "public.aws_endorsement_reminder_finish(uuid, boolean, text)",
      "role checksops",
      "column public.check_endorsements.id",
      "column public.check_endorsements.check_id",
      "column public.check_endorsements.tenant_id",
      "column public.check_endorsements.payee_name",
      "column public.check_endorsements.payee_type",
      "column public.check_endorsements.status",
      "column public.check_endorsements.signed_at",
      "column public.check_endorsements.request_sent_at",
      "column public.check_endorsements.last_reminder_at",
      "column public.check_endorsements.reminder_count",
      "column public.check_endorsements.token",
      "column public.check_endorsements.token_expires_at",
      "column public.check_endorsements.contact_email",
      "column public.check_endorsements.updated_at",
      "column public.check_intake_items.id",
      "column public.check_intake_items.tenant_id",
      "column public.check_intake_items.status",
      "column public.check_intake_items.deposited_at",
      "column public.check_intake_items.check_number",
      "column public.check_intake_items.carrier_name",
      "column public.check_intake_items.amount",
      "column public.check_intake_items.endorsement_link_days",
      "column public.endorsement_audit_log.endorsement_id",
      "column public.endorsement_audit_log.check_id",
      "column public.endorsement_audit_log.event_type",
      "column public.endorsement_audit_log.event_description",
      "column public.endorsement_audit_log.event_data",
      "column public.check_audit_log.check_id",
      "column public.check_audit_log.event_type",
      "column public.check_audit_log.event_description",
      "column public.check_audit_log.event_data",
      "column public.check_audit_log.tenant_id",
      "column public.tenants.id"
    ],
    "predecessors": [
      "sql194",
      "sql193"
    ],
    "supersedes": [
      "sql194",
      "sql193"
    ],
    "functions": [
      {
        "identity": "public.aws_endorsement_reminders_claim(timestamp with time zone, integer)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ],
        "result": "TABLE(endorsement_id uuid, check_id uuid, tenant_id uuid, payee_name text, contact_email text, token text, reminder_number integer, check_number text, carrier_name text, amount numeric, branding jsonb)"
      },
      {
        "identity": "public.aws_endorsement_reminder_finish(uuid, boolean, text)",
        "acl": [
          "checksops EXECUTE",
          "owner EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.check_endorsements",
      "public.check_intake_items",
      "public.endorsement_audit_log",
      "public.check_audit_log",
      "public.tenants",
      "public.tenant_email_settings"
    ]
  },
  // SQL 207: ClaimTitan claim refresh, slice 2, field updates on linked claims (owner 2026-12-22: "Start SQL 206 PR";
  // 206 was taken on main, so this is the next free number; docs/CLAIMTITAN_CLAIM_REFRESH_DESIGN.md §5, R4 and R5).
  // SQL 204's shape for the table and SQL 202's for its policy and ACL: one new audit table claimtitan_claim_field_changes
  // (RLS on, one tenant SELECT policy, SELECT only for checksops and authenticated), because the design's claim_events
  // does not exist in the AWS database; and one checksops-only SECURITY DEFINER function that applies ClaimTitan's newer
  // values to the listed claims columns of a linked claim, with one audit row per changed field. No predecessor: SQL
  // 202's tables are prerequisites and no earlier release file is replaced. No trigger, and claims.status is never
  // written. definer_writes: the four relations the file's sql207_definer_cannot_write check names (the function updates
  // claims and claimtitan_claim_links and reads the other two).
  sql207: {
    "key": "sql207",
    "label": "SQL 207",
    "choice": "sql207-claimtitan-refresh-fields",
    "production_pin_rel": "ops/deployment-guard/sql207-claimtitan-refresh-fields-production-apply.json",
    "script": "sql207-claimtitan-refresh-fields-production-apply",
    "prerequisites": [
      "public.claims",
      "public.check_intake_items",
      "public.claimtitan_connections",
      "public.claimtitan_claim_links",
      "public.aws_can_access_tenant(uuid)",
      "public.aws_is_cross_tenant_reader()",
      "gen_random_uuid()",
      "role checksops",
      "role authenticated",
      "column public.check_intake_items.claim_id",
      "column public.check_intake_items.tenant_id",
      "column public.claims.id",
      "column public.claims.insurance_company",
      "column public.claims.is_closed",
      "column public.claims.loss_date",
      "column public.claims.loss_description",
      "column public.claims.loss_type",
      "column public.claims.org_id",
      "column public.claims.policyholder_address",
      "column public.claims.policyholder_name",
      "column public.claims.state_code",
      "column public.claimtitan_claim_links.claim_id",
      "column public.claimtitan_claim_links.connection_id",
      "column public.claimtitan_claim_links.ct_claim_id",
      "column public.claimtitan_claim_links.ct_updated_at",
      "column public.claimtitan_claim_links.last_synced_at",
      "column public.claimtitan_claim_links.stale",
      "column public.claimtitan_claim_links.tenant_id",
      "column public.claimtitan_claim_links.updated_at",
      "column public.claimtitan_connections.id",
      "column public.claimtitan_connections.status",
      "column public.claimtitan_connections.tenant_id"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_claimtitan_claim_refresh_apply(uuid, bigint, timestamp with time zone, jsonb)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"],
        "revokes": ["PUBLIC EXECUTE", "anon EXECUTE", "authenticated EXECUTE", "service_role EXECUTE"]
      }
    ],
    "policies": [
      {
        "table": "public.claimtitan_claim_field_changes",
        "name": "aws_select_claimtitan_claim_field_changes",
        "cmd": "SELECT",
        "roles": ["authenticated"],
        "permissive": true,
        "qual": "(public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id))",
        "with_check": null
      }
    ],
    "tables": [
      {
        "name": "public.claimtitan_claim_field_changes",
        "rls": true,
        "forced": false,
        "columns": [
          ["id", "uuid", true, "gen_random_uuid()"],
          ["tenant_id", "uuid", true, null],
          ["claim_id", "uuid", true, null],
          ["connection_id", "uuid", true, null],
          ["ct_claim_id", "bigint", true, null],
          ["field", "text", true, null],
          ["old_value", "text", false, null],
          ["new_value", "text", false, null],
          ["ct_updated_at", "timestamp with time zone", true, null],
          ["changed_at", "timestamp with time zone", true, "now()"]
        ],
        "constraints": [
          ["claimtitan_claim_field_changes_claim_id_fkey", "FOREIGN KEY (claim_id) REFERENCES public.claims(id) ON DELETE CASCADE"],
          ["claimtitan_claim_field_changes_connection_id_fkey", "FOREIGN KEY (connection_id) REFERENCES public.claimtitan_connections(id)"],
          ["claimtitan_claim_field_changes_ct_claim", "CHECK ((ct_claim_id > 0))"],
          ["claimtitan_claim_field_changes_field", "CHECK ((field = ANY (ARRAY['policyholder_name'::text, 'policyholder_address'::text, 'state_code'::text, 'insurance_company'::text, 'loss_date'::text, 'loss_type'::text, 'loss_description'::text, 'is_closed'::text])))"],
          ["claimtitan_claim_field_changes_pkey", "PRIMARY KEY (id)"]
        ],
        "indexes": [
          ["claimtitan_claim_field_changes_claim_idx", "CREATE INDEX claimtitan_claim_field_changes_claim_idx ON public.claimtitan_claim_field_changes USING btree (claim_id, changed_at DESC)"],
          ["claimtitan_claim_field_changes_pkey", "CREATE UNIQUE INDEX claimtitan_claim_field_changes_pkey ON public.claimtitan_claim_field_changes USING btree (id)"],
          ["claimtitan_claim_field_changes_tenant_idx", "CREATE INDEX claimtitan_claim_field_changes_tenant_idx ON public.claimtitan_claim_field_changes USING btree (tenant_id, changed_at DESC)"]
        ],
        "acl": ["authenticated SELECT", "checksops SELECT"]
      }
    ],
    "definer_writes": [
      "public.claims",
      "public.check_intake_items",
      "public.claimtitan_connections",
      "public.claimtitan_claim_links"
    ]
  },
  // SQL 209: partner API keys that see every check of their company, and alert addresses a partner turns on and off (the
  // database side of the Zapier connection; owner 2026-12-22: "The company should always see everything"). SQL 187's
  // shape: three new tables (partner_api_company_scopes, partner_api_hooks, partner_api_hook_deliveries: RLS on, no
  // policy, no grant to anyone but the owner, default privileges included); twelve functions, PUBLIC, anon,
  // authenticated and service_role revoked on every one: the invoker helper aws_partner_api_company_snapshot, the
  // SECURITY DEFINER aws_partner_api_company_enqueue and the two trigger functions, EXECUTE for the owner only, and
  // eight SECURITY DEFINER functions with EXECUTE for checksops and the owner; and three triggers, two on
  // check_intake_items and one on SQL 187's partner_api_events, as pg_get_triggerdef prints them.
  // aws_partner_api_hook_deliveries_claim returns TABLE(...), stated as pg_get_function_result renders it (SQL 117).
  // added_constraints: aws_partner_api_company_check_added is a CONSTRAINT TRIGGER (it runs at commit), and PostgreSQL
  // records one as a pg_constraint row (contype 't') of the same name on check_intake_items. The entry leaves that one
  // row out of the unrelated snapshot; its definition is fingerprinted as the trigger.
  // No predecessor: SQL 187's tables and functions are prerequisites, and none is replaced. The file also refuses without
  // SQL 187's trigger aws_partner_api_check_change, which the engine has no prerequisite kind for. After SQL 209 is
  // applied, an inspect of the applied and retired sql187 reports its partner_api_events as different: SQL 187's
  // fingerprint lists that table's triggers, and SQL 209 adds one.
  // definer_writes: the existing relations the DEFINER functions reach past RLS as their owner (partner_api_events is
  // written, the other three read). altered_relations: the two tables that get a trigger. No row change at the apply.
  sql209: {
    "key": "sql209",
    "label": "SQL 209",
    "choice": "sql209-partner-company-hooks",
    "production_pin_rel": "ops/deployment-guard/sql209-partner-company-hooks-production-apply.json",
    "script": "sql209-partner-company-hooks-production-apply",
    "prerequisites": [
      "public.check_intake_items",
      "public.partner_api_connections",
      "public.partner_api_check_links",
      "public.partner_api_events",
      "auth.uid()",
      "public.aws_is_platform_owner_user(uuid)",
      "public.aws_partner_api_caller_connection(uuid)",
      "public.aws_partner_api_check_snapshot(uuid, uuid)",
      "role checksops"
    ],
    "predecessors": [],
    "functions": [
      {
        "identity": "public.aws_partner_api_company_snapshot(uuid, uuid)",
        "acl": ["owner EXECUTE"],
        "revokes": ["PUBLIC EXECUTE", "anon EXECUTE", "authenticated EXECUTE", "service_role EXECUTE"]
      },
      {
        "identity": "public.aws_partner_api_company_enqueue(uuid, uuid, text, text, jsonb)",
        "acl": ["owner EXECUTE"],
        "revokes": ["PUBLIC EXECUTE", "anon EXECUTE", "authenticated EXECUTE", "service_role EXECUTE"]
      },
      {
        "identity": "public.aws_partner_api_enable_company_scope(uuid)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"],
        "revokes": ["PUBLIC EXECUTE", "anon EXECUTE", "authenticated EXECUTE", "service_role EXECUTE"]
      },
      {
        "identity": "public.aws_partner_api_has_company_scope(uuid)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"],
        "revokes": ["PUBLIC EXECUTE", "anon EXECUTE", "authenticated EXECUTE", "service_role EXECUTE"]
      },
      {
        "identity": "public.aws_partner_api_company_get_check(uuid, uuid)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"],
        "revokes": ["PUBLIC EXECUTE", "anon EXECUTE", "authenticated EXECUTE", "service_role EXECUTE"]
      },
      {
        "identity": "public.aws_partner_api_company_list_checks(uuid, text, integer)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"],
        "revokes": ["PUBLIC EXECUTE", "anon EXECUTE", "authenticated EXECUTE", "service_role EXECUTE"]
      },
      {
        "identity": "public.aws_partner_api_add_hook(uuid, text, text)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"],
        "revokes": ["PUBLIC EXECUTE", "anon EXECUTE", "authenticated EXECUTE", "service_role EXECUTE"]
      },
      {
        "identity": "public.aws_partner_api_remove_hook(uuid, uuid)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"],
        "revokes": ["PUBLIC EXECUTE", "anon EXECUTE", "authenticated EXECUTE", "service_role EXECUTE"]
      },
      {
        "identity": "public.aws_partner_api_on_company_check()",
        "acl": ["owner EXECUTE"],
        "revokes": ["PUBLIC EXECUTE", "anon EXECUTE", "authenticated EXECUTE", "service_role EXECUTE"]
      },
      {
        "identity": "public.aws_partner_api_on_event()",
        "acl": ["owner EXECUTE"],
        "revokes": ["PUBLIC EXECUTE", "anon EXECUTE", "authenticated EXECUTE", "service_role EXECUTE"]
      },
      {
        "identity": "public.aws_partner_api_hook_deliveries_claim(integer)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"],
        "revokes": ["PUBLIC EXECUTE", "anon EXECUTE", "authenticated EXECUTE", "service_role EXECUTE"],
        "result": "TABLE(delivery_id uuid, event_id uuid, sequence bigint, connection_id uuid, event_type text, payload jsonb, created_at timestamp with time zone, webhook_url text, webhook_secret_version integer, attempt integer)"
      },
      {
        "identity": "public.aws_partner_api_hook_delivery_finish(uuid, boolean, integer, text)",
        "acl": ["checksops EXECUTE", "owner EXECUTE"],
        "revokes": ["PUBLIC EXECUTE", "anon EXECUTE", "authenticated EXECUTE", "service_role EXECUTE"]
      }
    ],
    "tables": [
      {
        "name": "public.partner_api_company_scopes",
        "rls": true,
        "forced": false,
        "columns": [
          ["connection_id", "uuid", true, null],
          ["tenant_id", "uuid", true, null],
          ["created_at", "timestamp with time zone", true, "now()"],
          ["created_by", "uuid", true, null]
        ],
        "constraints": [
          ["partner_api_company_scopes_connection_id_fkey", "FOREIGN KEY (connection_id) REFERENCES public.partner_api_connections(id)"],
          ["partner_api_company_scopes_pkey", "PRIMARY KEY (connection_id)"]
        ],
        "indexes": [
          ["partner_api_company_scopes_pkey", "CREATE UNIQUE INDEX partner_api_company_scopes_pkey ON public.partner_api_company_scopes USING btree (connection_id)"],
          ["partner_api_company_scopes_tenant_idx", "CREATE INDEX partner_api_company_scopes_tenant_idx ON public.partner_api_company_scopes USING btree (tenant_id)"]
        ],
        "acl": []
      },
      {
        "name": "public.partner_api_hooks",
        "rls": true,
        "forced": false,
        "columns": [
          ["id", "uuid", true, "gen_random_uuid()"],
          ["connection_id", "uuid", true, null],
          ["tenant_id", "uuid", true, null],
          ["url", "text", true, null],
          ["event_type", "text", true, null],
          ["status", "text", true, "'active'::text"],
          ["created_at", "timestamp with time zone", true, "now()"],
          ["removed_at", "timestamp with time zone", false, null],
          ["removed_reason", "text", false, null]
        ],
        "constraints": [
          ["partner_api_hooks_connection_id_fkey", "FOREIGN KEY (connection_id) REFERENCES public.partner_api_connections(id)"],
          ["partner_api_hooks_event_type", "CHECK ((event_type = ANY (ARRAY['check.created'::text, 'check.read'::text, 'check.read_failed'::text, 'check.status_changed'::text])))"],
          ["partner_api_hooks_pkey", "PRIMARY KEY (id)"],
          ["partner_api_hooks_removed_reason", "CHECK (((removed_reason IS NULL) OR (removed_reason = ANY (ARRAY['partner'::text, 'gone'::text]))))"],
          ["partner_api_hooks_status", "CHECK ((status = ANY (ARRAY['active'::text, 'removed'::text])))"],
          ["partner_api_hooks_url", "CHECK (((url ~ '^https://[^[:space:]]+$'::text) AND (length(url) <= 2000)))"]
        ],
        "indexes": [
          ["partner_api_hooks_active_idx", "CREATE INDEX partner_api_hooks_active_idx ON public.partner_api_hooks USING btree (connection_id, event_type) WHERE (status = 'active'::text)"],
          ["partner_api_hooks_pkey", "CREATE UNIQUE INDEX partner_api_hooks_pkey ON public.partner_api_hooks USING btree (id)"]
        ],
        "acl": []
      },
      {
        "name": "public.partner_api_hook_deliveries",
        "rls": true,
        "forced": false,
        "columns": [
          ["id", "uuid", true, "gen_random_uuid()"],
          ["hook_id", "uuid", true, null],
          ["event_id", "uuid", true, null],
          ["status", "text", true, "'pending'::text"],
          ["attempts", "integer", true, "0"],
          ["next_attempt_at", "timestamp with time zone", true, "now()"],
          ["claimed_at", "timestamp with time zone", false, null],
          ["last_status_code", "integer", false, null],
          ["last_error", "text", false, null],
          ["created_at", "timestamp with time zone", true, "now()"],
          ["finished_at", "timestamp with time zone", false, null]
        ],
        "constraints": [
          ["partner_api_hook_deliveries_event_id_fkey", "FOREIGN KEY (event_id) REFERENCES public.partner_api_events(id) ON DELETE CASCADE"],
          ["partner_api_hook_deliveries_hook_id_fkey", "FOREIGN KEY (hook_id) REFERENCES public.partner_api_hooks(id)"],
          ["partner_api_hook_deliveries_once", "UNIQUE (hook_id, event_id)"],
          ["partner_api_hook_deliveries_pkey", "PRIMARY KEY (id)"],
          ["partner_api_hook_deliveries_status", "CHECK ((status = ANY (ARRAY['pending'::text, 'sending'::text, 'delivered'::text, 'failed'::text, 'cancelled'::text])))"]
        ],
        "indexes": [
          ["partner_api_hook_deliveries_due_idx", "CREATE INDEX partner_api_hook_deliveries_due_idx ON public.partner_api_hook_deliveries USING btree (next_attempt_at) WHERE (status = ANY (ARRAY['pending'::text, 'sending'::text]))"],
          ["partner_api_hook_deliveries_event_idx", "CREATE INDEX partner_api_hook_deliveries_event_idx ON public.partner_api_hook_deliveries USING btree (event_id)"],
          ["partner_api_hook_deliveries_once", "CREATE UNIQUE INDEX partner_api_hook_deliveries_once ON public.partner_api_hook_deliveries USING btree (hook_id, event_id)"],
          ["partner_api_hook_deliveries_pkey", "CREATE UNIQUE INDEX partner_api_hook_deliveries_pkey ON public.partner_api_hook_deliveries USING btree (id)"]
        ],
        "acl": []
      }
    ],
    "triggers": [
      {
        "table": "public.check_intake_items",
        "name": "aws_partner_api_company_check_added",
        "def": "CREATE CONSTRAINT TRIGGER aws_partner_api_company_check_added AFTER INSERT ON public.check_intake_items DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.aws_partner_api_on_company_check()"
      },
      {
        "table": "public.check_intake_items",
        "name": "aws_partner_api_company_check_change",
        "def": "CREATE TRIGGER aws_partner_api_company_check_change AFTER UPDATE ON public.check_intake_items FOR EACH ROW WHEN (((old.status IS DISTINCT FROM new.status) OR (old.ocr_status IS DISTINCT FROM new.ocr_status))) EXECUTE FUNCTION public.aws_partner_api_on_company_check()"
      },
      {
        "table": "public.partner_api_events",
        "name": "aws_partner_api_event_hooks",
        "def": "CREATE TRIGGER aws_partner_api_event_hooks AFTER INSERT ON public.partner_api_events FOR EACH ROW EXECUTE FUNCTION public.aws_partner_api_on_event()"
      }
    ],
    "added_constraints": [
      {
        "table": "public.check_intake_items",
        "name": "aws_partner_api_company_check_added"
      }
    ],
    "definer_writes": [
      "public.check_intake_items",
      "public.partner_api_connections",
      "public.partner_api_check_links",
      "public.partner_api_events"
    ],
    "altered_relations": [
      "public.check_intake_items",
      "public.partner_api_events"
    ]
  },
  // SQL 211: the one Check Alt deposit attempt Check Alt answered not-ok on 2026-12-29 at 19:53 UTC goes back to queued
  // (owner 2026-12-29: "The deposit still didn't go through", "There is nothing in check alt portal", then "yes, write the
  // unlock and open it for review"). SQL 201's rule and reset in a function of its own,
  // aws_checkalt_reset_refused_attempt(timestamptz, timestamptz) (SECURITY DEFINER; search_path public, pg_temp;
  // row_security off; EXECUTE for the owner only), so SQL 201's fingerprint stays as it was applied. The file calls it once
  // for that minute: exactly one refused attempt is reset (failure_class and last_error cleared too, since
  // persistProviderOutcome COALESCEs them), none is a no-op, more than one raises. The fingerprint is the function's (the
  // row is data); the data rule is the declared count checkalt_refused_attempts_in_window (aggregate only: never ids,
  // amounts, names or error text) and the per-environment precondition checkalt_refused_attempt_in_window: production must
  // hold exactly one such attempt before the apply (checkalt-deposit-state-inspect, SSM 0284694a, found one), staging none.
  // checkalt_refused_reset_attempts_in_window counts the rows already reset (informational). No predecessor.
  sql211: {
    "key": "sql211",
    "label": "SQL 211",
    "choice": "sql211-checkalt-reset-refused-attempt",
    "production_pin_rel": "ops/deployment-guard/sql211-checkalt-reset-refused-attempt-production-apply.json",
    "script": "sql211-checkalt-reset-refused-attempt-production-apply",
    "prerequisites": [
      "public.checkalt_deposits",
      "public.check_intake_items",
      "column public.check_intake_items.deposited_at",
      "column public.check_intake_items.id",
      "column public.checkalt_deposits.check_intake_item_id",
      "column public.checkalt_deposits.checkalt_reference",
      "column public.checkalt_deposits.created_at",
      "column public.checkalt_deposits.failure_class",
      "column public.checkalt_deposits.id",
      "column public.checkalt_deposits.last_error",
      "column public.checkalt_deposits.last_status_payload",
      "column public.checkalt_deposits.provider_http_attempted_at",
      "column public.checkalt_deposits.status",
      "column public.checkalt_deposits.updated_at"
    ],
    "predecessors": [],
    "counts": {
      "checkalt_refused_attempts_in_window": {
        "requires": [
          "public.checkalt_deposits",
          "public.check_intake_items"
        ],
        "sql": "SELECT count(*)::int AS n FROM public.checkalt_deposits d\nJOIN public.check_intake_items c ON c.id = d.check_intake_item_id\nWHERE d.checkalt_reference IS NULL AND d.status = 'error'\nAND d.failure_class = 'provider_error' AND d.last_error IS NOT NULL AND d.last_status_payload->>'phase' = 'provider_outcome'\nAND d.provider_http_attempted_at >= '2026-12-29 19:53:00+00'::timestamptz AND d.provider_http_attempted_at < '2026-12-29 19:54:00+00'::timestamptz\nAND d.created_at >= '2026-12-29 19:53:00+00'::timestamptz AND d.created_at < '2026-12-29 19:54:00+00'::timestamptz\nAND c.deposited_at IS NULL\nAND NOT EXISTS (SELECT 1 FROM public.checkalt_deposits o WHERE o.check_intake_item_id = d.check_intake_item_id AND o.id <> d.id)"
      },
      "checkalt_refused_reset_attempts_in_window": {
        "requires": [
          "public.checkalt_deposits"
        ],
        "sql": "SELECT count(*)::int AS n FROM public.checkalt_deposits d\nWHERE d.status = 'queued' AND d.provider_http_attempted_at IS NULL AND d.checkalt_reference IS NULL\nAND d.created_at >= '2026-12-29 19:53:00+00'::timestamptz AND d.created_at < '2026-12-29 19:54:00+00'::timestamptz\nAND d.last_status_payload->'stranded_reset'->>'migration' = '211'"
      }
    },
    "extra_preconditions": [
      "checkalt_refused_attempt_in_window"
    ],
    "functions": [
      {
        "identity": "public.aws_checkalt_reset_refused_attempt(timestamp with time zone, timestamp with time zone)",
        "acl": [
          "owner EXECUTE"
        ]
      }
    ],
    "definer_writes": [
      "public.checkalt_deposits",
      "public.check_intake_items"
    ]
  },
  sql76: {
    "key": "sql76",
    "label": "SQL 76",
    "production_only": true,
    "choice": "sql76-tenant-partnership-consent",
    "production_pin_rel": "ops/deployment-guard/sql76-tenant-partnership-consent-production-apply.json",
    "script": "sql76-tenant-partnership-consent-production-apply",
    "prerequisites": [
      "public.tenant_partnerships",
      "column public.tenant_partnerships.inviter_tenant_id",
      "column public.tenant_partnerships.invitee_tenant_id",
      "column public.tenant_partnerships.status",
      "column public.tenant_partnerships.revoked_at",
      "public.aws_user_tenant_ids()",
      "public.aws_can_write_tenant(uuid)",
      "public.aws_connect_partner_by_code(text, uuid)",
      "auth.uid()",
      "role checksops"
    ],
    "predecessors": [],
    "extra_preconditions": [
      "partnership_connect_pinned",
      "partnership_connect_not_api_owned",
      "tenant_partnerships_no_other_trigger"
    ],
    "counts": {
      "partnership_connect_pinned": {
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure('public.aws_connect_partner_by_code(text, uuid)') AND p.prosecdef AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc, 'UTF8')), 'hex') = '1d8e36deefc46bf447b57f13d510a8a9184f61783c8e181fef4150384c327a08' AND COALESCE(ARRAY(SELECT x FROM pg_catalog.unnest(p.proconfig) x ORDER BY x), ARRAY[]::text[]) = ARRAY['row_security=off', 'search_path=public']::text[]"
      },
      "partnership_connect_not_api_owned": {
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure('public.aws_connect_partner_by_code(text, uuid)') AND pg_catalog.pg_get_userbyid(p.proowner) <> 'checksops' AND NOT pg_catalog.pg_has_role('checksops', p.proowner, 'MEMBER')"
      },
      "tenant_partnerships_no_other_trigger": {
        "sql": "SELECT count(*)::int AS n FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('public.tenant_partnerships') AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal AND t.tgname <> 'aws_tenant_partnership_consent_guard')"
      }
    },
    "functions": [
      {
        "identity": "public.aws_tenant_partnership_consent_guard()",
        "acl": [
          "owner EXECUTE"
        ]
      }
    ],
    "triggers": [
      {
        "table": "public.tenant_partnerships",
        "name": "aws_tenant_partnership_consent_guard",
        "def": "CREATE TRIGGER aws_tenant_partnership_consent_guard BEFORE INSERT OR UPDATE ON public.tenant_partnerships FOR EACH ROW EXECUTE FUNCTION public.aws_tenant_partnership_consent_guard()"
      }
    ],
    "dropped_policies": [
      { "table": "public.tenant_partnerships", "name": "Inviter can create partnerships" },
      { "table": "public.tenant_partnerships", "name": "Partners can update partnerships" },
      { "table": "public.tenant_partnerships", "name": "Admins can create any partnership" },
      { "table": "public.tenant_partnerships", "name": "Admins can view any partnership" },
      { "table": "public.tenant_partnerships", "name": "Admins can update any partnership" }
    ],
    "altered_relations": [
      "public.tenant_partnerships"
    ]
  },
});
