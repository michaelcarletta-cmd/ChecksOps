/**
 * What SQL 190 (aws/workflows/sql/190_check_access_non_partner.sql) reads, as the live databases are expected to carry
 * it: public.aws_is_active_shared_check_target and public.aws_can_access_check sliced verbatim from
 * aws/rls/sql/34_c1c_partner_visibility.sql (the read rule whose ELSE branch SQL 190's function is), reduced helpers
 * for what they call (public.aws_is_cross_tenant_reader, public.aws_can_access_tenant, public.aws_can_write_check), a
 * check child table read through public.aws_can_access_check, and the internal thread of SQL 189
 * (public.check_messages, public.check_message_reads, SQL 126's public.get_check_unread_counts(), sliced from its
 * file) WITHOUT public.aws_can_access_check_non_partner: the state both databases reported on 2026-12-09.
 *
 * Companies A (owns both checks), B (partner: CHECK_1 shared with it), C (its share revoked), D (no share);
 * UP is the platform's cross-tenant reader and a member of no company. Run as the PostgreSQL superuser.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const RLS34 = fs.readFileSync(path.join(ROOT, 'aws/rls/sql/34_c1c_partner_visibility.sql'), 'utf8');
const SQL126 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/126_definer_reads_caller_gates.sql'), 'utf8');

const slice = (text, start, end) => {
  const from = text.indexOf(start);
  const to = from < 0 ? -1 : text.indexOf(end, from + start.length);
  if (from < 0 || to <= from) throw new Error(`${start} not found`);
  return text.slice(from, to + end.length);
};

/** aws/rls 34's two functions, verbatim. */
export const RLS34_SHARED_TARGET = slice(RLS34, 'CREATE OR REPLACE FUNCTION public.aws_is_active_shared_check_target(_check_id uuid)', '$$;');
export const RLS34_CAN_ACCESS_CHECK = slice(RLS34, 'CREATE OR REPLACE FUNCTION public.aws_can_access_check(_check_id uuid)', '$$;');
/** The body PostgreSQL stores for it (pg_proc.prosrc): the text between the dollar quotes. */
export const RLS34_CAN_ACCESS_CHECK_BODY = RLS34_CAN_ACCESS_CHECK.slice(
  RLS34_CAN_ACCESS_CHECK.indexOf('AS $$') + 'AS $$'.length, RLS34_CAN_ACCESS_CHECK.lastIndexOf('$$;'));
const SQL126_UNREAD_COUNTS = slice(SQL126, 'CREATE OR REPLACE FUNCTION public.get_check_unread_counts()', '$$;');

export const uuid = (n) => `19000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const [A, B, C, D] = [1, 2, 3, 4].map((n) => uuid(n));
export const [UA, UA2, UB, UC, UD, UP] = [11, 12, 13, 14, 15, 16].map((n) => uuid(n));
export const CHECK_1 = uuid(101); // A's, shared with B; C's share revoked.
export const CHECK_2 = uuid(102); // A's, shared with nobody.

export const SCHEMA_190 = `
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
CREATE TABLE public.platform_readers (user_id uuid PRIMARY KEY);
CREATE TABLE public.check_intake_items (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);
CREATE TABLE public.shared_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL, source_tenant_id uuid NOT NULL,
  target_tenant_id uuid NOT NULL, revoked_at timestamptz);
CREATE TABLE public.check_children (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL, note text NOT NULL);
CREATE TABLE public.check_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL REFERENCES public.check_intake_items(id),
  sender_id uuid NOT NULL, body text NOT NULL, is_deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.check_message_reads (
  user_id uuid NOT NULL, check_id uuid NOT NULL REFERENCES public.check_intake_items(id),
  last_read_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, check_id));
CREATE FUNCTION public.aws_is_cross_tenant_reader() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public SET row_security = off
  AS $$ SELECT EXISTS (SELECT 1 FROM public.platform_readers pr WHERE pr.user_id = auth.uid()) $$;
CREATE FUNCTION public.aws_can_access_tenant(_tenant_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public SET row_security = off
  AS $$ SELECT _tenant_id IS NOT NULL
           AND EXISTS (SELECT 1 FROM public.tenant_users tu WHERE tu.user_id = auth.uid() AND tu.tenant_id = _tenant_id) $$;
CREATE FUNCTION public.aws_can_write_check(_check_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public SET row_security = off
  AS $$ SELECT EXISTS (SELECT 1 FROM public.check_intake_items ci WHERE ci.id = _check_id AND public.aws_can_access_tenant(ci.tenant_id)) $$;
${RLS34_SHARED_TARGET}
${RLS34_CAN_ACCESS_CHECK}
REVOKE ALL ON FUNCTION public.aws_is_active_shared_check_target(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_can_access_check(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_is_active_shared_check_target(uuid) TO checksops, authenticated;
GRANT EXECUTE ON FUNCTION public.aws_can_access_check(uuid) TO checksops, authenticated;
ALTER TABLE public.tenant_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_readers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.check_intake_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shared_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.check_children ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.check_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.check_message_reads ENABLE ROW LEVEL SECURITY;
CREATE POLICY aws_select_check_intake_items ON public.check_intake_items FOR SELECT TO authenticated
  USING (public.aws_can_access_check(id));
CREATE POLICY aws_select_check_children ON public.check_children FOR SELECT TO authenticated
  USING (public.aws_can_access_check(check_id));
CREATE POLICY aws_select_check_messages ON public.check_messages FOR SELECT TO authenticated
  USING (public.aws_can_access_check(check_id));
CREATE POLICY aws_write_check_messages ON public.check_messages FOR ALL TO authenticated
  USING (public.aws_can_write_check(check_id)) WITH CHECK (public.aws_can_write_check(check_id));
CREATE POLICY aws_select_check_message_reads ON public.check_message_reads FOR SELECT TO authenticated
  USING (public.aws_can_access_check(check_id));
CREATE POLICY aws_write_check_message_reads ON public.check_message_reads FOR ALL TO authenticated
  USING (public.aws_can_write_check(check_id)) WITH CHECK (public.aws_can_write_check(check_id));
GRANT SELECT ON public.check_intake_items, public.check_children TO checksops;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.check_messages, public.check_message_reads TO checksops;
${SQL126_UNREAD_COUNTS}
REVOKE ALL ON FUNCTION public.get_check_unread_counts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_check_unread_counts() TO checksops;
RESET ROLE;
INSERT INTO public.tenant_users (user_id, tenant_id) VALUES
  ('${UA}', '${A}'), ('${UA2}', '${A}'), ('${UB}', '${B}'), ('${UC}', '${C}'), ('${UD}', '${D}');
INSERT INTO public.platform_readers (user_id) VALUES ('${UP}');
INSERT INTO public.check_intake_items (id, tenant_id) VALUES ('${CHECK_1}', '${A}'), ('${CHECK_2}', '${A}');
INSERT INTO public.shared_checks (check_id, source_tenant_id, target_tenant_id, revoked_at) VALUES
  ('${CHECK_1}', '${A}', '${B}', NULL), ('${CHECK_1}', '${A}', '${C}', now());
INSERT INTO public.check_children (check_id, note) VALUES ('${CHECK_1}', 'child of the shared check'), ('${CHECK_2}', 'child of the unshared check');
INSERT INTO public.check_messages (check_id, sender_id, body) VALUES
  ('${CHECK_1}', '${UA}', 'internal: on the shared check'),
  ('${CHECK_2}', '${UA}', 'internal: on the unshared check');
INSERT INTO public.check_message_reads (user_id, check_id) VALUES ('${UA}', '${CHECK_1}');
`;
