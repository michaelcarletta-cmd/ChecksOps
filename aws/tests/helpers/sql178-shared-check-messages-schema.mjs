/**
 * The tables, helpers and policies SQL 178 (aws/workflows/sql/178_partner_shared_check_messages.sql) reads, as the AWS
 * RLS set (aws/rls 11, 12, 24; SQL 90) leaves them, with the roles production has (checksops_admin owns public;
 * checksops, the API login, is a member of authenticated). Run as the PostgreSQL superuser. Used by
 * sql178-partner-shared-check-messages-pg.test.mjs and release-sql178-executor.test.mjs.
 */
export const uuid = (n) => `17800000-0000-4000-8000-${String(n).padStart(12, '0')}`;
// Companies: A owns the checks; B is A's partner on CHECK_1; C's share was revoked; D is on no share; E is B's partner
// on a reshare of CHECK_1 (source B).
export const [A, B, C, D, E] = [1, 2, 3, 4, 5].map((n) => uuid(n));
// Users: one per company, and BD a member of both B and D.
export const [UA, UB, UC, UD, UE, UBD] = [11, 12, 13, 14, 15, 16].map((n) => uuid(n));
export const CHECK_1 = uuid(101);
export const CHECK_2 = uuid(102); // A's, shared with nobody.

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
CREATE TABLE public.tenant_users (user_id uuid NOT NULL, tenant_id uuid NOT NULL);
CREATE TABLE public.check_intake_items (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);
CREATE TABLE public.shared_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL, source_tenant_id uuid NOT NULL,
  target_tenant_id uuid NOT NULL, revoked_at timestamptz);
CREATE TABLE public.shared_check_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL, sender_user_id uuid NOT NULL,
  sender_tenant_id uuid NOT NULL, body text NOT NULL CHECK (length(trim(body)) > 0), created_at timestamptz NOT NULL DEFAULT now());
CREATE FUNCTION public.aws_is_tenant_member(_tenant_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public SET row_security = off
  AS $$ SELECT EXISTS (SELECT 1 FROM public.tenant_users tu WHERE tu.user_id = auth.uid() AND tu.tenant_id = _tenant_id) $$;
CREATE FUNCTION public.aws_can_write_tenant(_tenant_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public SET row_security = off
  AS $$ SELECT auth.uid() IS NOT NULL AND _tenant_id IS NOT NULL AND public.aws_is_tenant_member(_tenant_id) $$;
CREATE FUNCTION public.aws_can_write_check(_check_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public SET row_security = off
  AS $$ SELECT EXISTS (SELECT 1 FROM public.check_intake_items ci WHERE ci.id = _check_id AND public.aws_can_write_tenant(ci.tenant_id)) $$;
CREATE FUNCTION public.aws_can_access_check(_check_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public SET row_security = off
  AS $$ SELECT EXISTS (SELECT 1 FROM public.check_intake_items ci WHERE ci.id = _check_id AND public.aws_is_tenant_member(ci.tenant_id))
         OR EXISTS (SELECT 1 FROM public.shared_checks sc WHERE sc.check_id = _check_id AND sc.revoked_at IS NULL
                     AND public.aws_is_tenant_member(sc.target_tenant_id)) $$;
ALTER TABLE public.tenant_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.check_intake_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shared_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shared_check_messages ENABLE ROW LEVEL SECURITY;
CREATE POLICY aws_select_shared_checks ON public.shared_checks FOR SELECT TO authenticated
  USING (public.aws_can_access_check(check_id));
CREATE POLICY aws_write_shared_checks ON public.shared_checks FOR ALL TO authenticated
  USING (public.aws_can_write_check(check_id)) WITH CHECK (public.aws_can_write_check(check_id));
CREATE POLICY aws_select_shared_check_messages ON public.shared_check_messages FOR SELECT TO authenticated
  USING (public.aws_can_access_check(check_id));
CREATE POLICY aws_write_shared_check_messages ON public.shared_check_messages FOR ALL TO authenticated
  USING (public.aws_can_write_check(check_id)) WITH CHECK (public.aws_can_write_check(check_id));
-- UPDATE and DELETE are granted here (production grants checksops only SELECT and INSERT, SQL 66) so that it is RLS,
-- not a missing grant, that keeps a partner from changing a message.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.shared_check_messages TO checksops;
GRANT SELECT ON public.shared_checks, public.check_intake_items TO authenticated;
RESET ROLE;
INSERT INTO public.tenant_users (user_id, tenant_id) VALUES
  ('${UA}', '${A}'), ('${UB}', '${B}'), ('${UC}', '${C}'), ('${UD}', '${D}'), ('${UE}', '${E}'), ('${UBD}', '${B}'), ('${UBD}', '${D}');
INSERT INTO public.check_intake_items (id, tenant_id) VALUES ('${CHECK_1}', '${A}'), ('${CHECK_2}', '${A}');
INSERT INTO public.shared_checks (check_id, source_tenant_id, target_tenant_id, revoked_at) VALUES
  ('${CHECK_1}', '${A}', '${B}', NULL), ('${CHECK_1}', '${A}', '${C}', now()), ('${CHECK_1}', '${B}', '${E}', NULL);
`;
