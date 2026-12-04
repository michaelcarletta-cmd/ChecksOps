/**
 * The table and helpers SQL 179 (aws/workflows/sql/179_checkalt_tenant_business_unit.sql) reads, as the Supabase
 * migration (20260626172006_checkalt_tenant_accounts.sql), aws/rls 12, 24 and 26 and SQL 90 and 137 leave them, with
 * the roles production has (checksops_admin owns public; checksops, the API login, is a member of authenticated) and
 * two registered tenants. Run as the PostgreSQL superuser. Used by sql179-checkalt-tenant-business-unit-pg.test.mjs and
 * release-sql179-executor.test.mjs.
 */
export const uuid = (n) => `17900000-0000-4000-8000-${String(n).padStart(12, '0')}`;
// Tenants: A and B have Check Alt accounts; C has none.
export const [A, B, C] = [1, 2, 3].map((n) => uuid(n));
// Users: the platform owner, a member of A, a member of B.
export const [OWNER, UA, UB] = [11, 12, 13].map((n) => uuid(n));

/** The schema and rows, as one SQL text. */
export const SCHEMA = `
CREATE ROLE checksops_admin LOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE checksops LOGIN NOSUPERUSER NOBYPASSRLS INHERIT IN ROLE authenticated;
GRANT USAGE, CREATE ON SCHEMA public TO checksops_admin;
GRANT USAGE ON SCHEMA public TO checksops, authenticated;
CREATE SCHEMA auth;
GRANT USAGE ON SCHEMA auth TO checksops, authenticated, checksops_admin;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('request.app_user_id', true), '')::uuid $$;
SET ROLE checksops_admin;
CREATE TABLE public.tenants (id uuid PRIMARY KEY, name text NOT NULL);
CREATE TABLE public.tenant_users (user_id uuid NOT NULL, tenant_id uuid NOT NULL);
CREATE TABLE public.platform_owner_ids (user_id uuid PRIMARY KEY);
CREATE FUNCTION public.is_platform_owner() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public SET row_security = off
  AS $$ SELECT EXISTS (SELECT 1 FROM public.platform_owner_ids o WHERE o.user_id = auth.uid()) $$;
CREATE FUNCTION public.aws_can_access_tenant(_tenant_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public SET row_security = off
  AS $$ SELECT EXISTS (SELECT 1 FROM public.tenant_users tu WHERE tu.user_id = auth.uid() AND tu.tenant_id = _tenant_id) $$;
CREATE FUNCTION public.update_updated_at_column() RETURNS trigger LANGUAGE plpgsql
  AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
CREATE TABLE public.checkalt_tenant_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  sso_user_id text NOT NULL,
  deposit_account_number text NOT NULL,
  first_name text NOT NULL,
  last_name text NOT NULL,
  email text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  registered_at timestamptz,
  last_register_payload jsonb,
  auto_approve_enabled boolean NOT NULL DEFAULT false,
  auto_approve_max_cents integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT checkalt_tenant_accounts_tenant_uq UNIQUE (tenant_id));
CREATE INDEX idx_checkalt_tenant_accounts_tenant ON public.checkalt_tenant_accounts (tenant_id);
CREATE TRIGGER update_checkalt_tenant_accounts_updated_at BEFORE UPDATE ON public.checkalt_tenant_accounts
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
ALTER TABLE public.checkalt_tenant_accounts ENABLE ROW LEVEL SECURITY;
CREATE POLICY aws_select_checkalt_tenant_accounts ON public.checkalt_tenant_accounts FOR SELECT TO authenticated
  USING (public.aws_can_access_tenant(tenant_id));
CREATE POLICY aws_write_checkalt_tenant_accounts ON public.checkalt_tenant_accounts FOR ALL TO authenticated
  USING (COALESCE(public.is_platform_owner(), false)) WITH CHECK (COALESCE(public.is_platform_owner(), false));
GRANT SELECT ON public.checkalt_tenant_accounts TO authenticated;
RESET ROLE;
INSERT INTO public.tenants (id, name) VALUES ('${A}', 'A'), ('${B}', 'B'), ('${C}', 'C');
INSERT INTO public.tenant_users (user_id, tenant_id) VALUES ('${UA}', '${A}'), ('${UB}', '${B}');
INSERT INTO public.platform_owner_ids (user_id) VALUES ('${OWNER}');
INSERT INTO public.checkalt_tenant_accounts
  (tenant_id, sso_user_id, deposit_account_number, first_name, last_name, email, enabled, registered_at, last_register_payload,
   auto_approve_enabled, auto_approve_max_cents, updated_at) VALUES
  ('${A}', 'owner-sso', '123456789', 'Pat', 'Owner', 'owner@example.com', true, '2026-11-01T00:00:00Z', '{"sso_key":"owner-sso"}',
   true, 50000, '2026-11-01T00:00:00Z'),
  ('${B}', 'owner-sso', '987654321', 'Pat', 'Owner', 'owner@example.com', true, '2026-11-02T00:00:00Z', NULL,
   false, NULL, '2026-11-02T00:00:00Z');
`;
