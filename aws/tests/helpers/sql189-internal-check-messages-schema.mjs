/**
 * What SQL 189 (aws/workflows/sql/189_internal_check_messages_owner_only.sql) reads and replaces, added to SQL 178's
 * fixture (helpers/sql178-shared-check-messages-schema.mjs: companies A..E, CHECK_1 shared by A with B, reshared by B
 * with E, C's share revoked, CHECK_2 shared with nobody): public.check_messages and public.check_message_reads as the
 * AWS RLS set leaves them (aws/rls 12 and 24: read public.aws_can_access_check(check_id), write
 * public.aws_can_write_check(check_id)), public.aws_can_access_check_non_partner (aws/rls 11, reduced to the fixture's
 * tables: the check's own company) and public.get_check_unread_counts() as SQL 126 leaves it, sliced from its file.
 * Run as the PostgreSQL superuser after SCHEMA of the SQL 178 helper.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { A, CHECK_1, CHECK_2, UA, uuid } from './sql178-shared-check-messages-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SQL126 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/126_definer_reads_caller_gates.sql'), 'utf8');

const slice = (text, start, end) => {
  const from = text.indexOf(start);
  const to = from < 0 ? -1 : text.indexOf(end, from + start.length);
  if (from < 0 || to <= from) throw new Error(`${start} not found`);
  return text.slice(from, to + end.length);
};

/** SQL 126's public.get_check_unread_counts(), verbatim. */
export const SQL126_UNREAD_COUNTS = slice(SQL126, 'CREATE OR REPLACE FUNCTION public.get_check_unread_counts()', '$$;');

/** A second member of company A, so that A's own unread counts have a sender that is not the reader. */
export const UA2 = uuid(17);

export const SCHEMA_189 = `
SET ROLE checksops_admin;
CREATE TABLE public.check_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL REFERENCES public.check_intake_items(id),
  sender_id uuid NOT NULL, body text NOT NULL, is_deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.check_message_reads (
  user_id uuid NOT NULL, check_id uuid NOT NULL REFERENCES public.check_intake_items(id),
  last_read_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, check_id));
CREATE FUNCTION public.aws_can_access_check_non_partner(_check_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public SET row_security = off
  AS $$ SELECT EXISTS (SELECT 1 FROM public.check_intake_items ci WHERE ci.id = _check_id AND public.aws_is_tenant_member(ci.tenant_id)) $$;
ALTER TABLE public.check_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.check_message_reads ENABLE ROW LEVEL SECURITY;
CREATE POLICY aws_select_check_messages ON public.check_messages FOR SELECT TO authenticated
  USING (public.aws_can_access_check(check_id));
CREATE POLICY aws_write_check_messages ON public.check_messages FOR ALL TO authenticated
  USING (public.aws_can_write_check(check_id)) WITH CHECK (public.aws_can_write_check(check_id));
CREATE POLICY aws_select_check_message_reads ON public.check_message_reads FOR SELECT TO authenticated
  USING (public.aws_can_access_check(check_id));
CREATE POLICY aws_write_check_message_reads ON public.check_message_reads FOR ALL TO authenticated
  USING (public.aws_can_write_check(check_id)) WITH CHECK (public.aws_can_write_check(check_id));
GRANT SELECT, INSERT, UPDATE, DELETE ON public.check_messages, public.check_message_reads TO checksops;
${SQL126_UNREAD_COUNTS}
REVOKE ALL ON FUNCTION public.get_check_unread_counts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_check_unread_counts() TO checksops;
RESET ROLE;
INSERT INTO public.tenant_users (user_id, tenant_id) VALUES ('${UA2}', '${A}');
INSERT INTO public.check_messages (check_id, sender_id, body) VALUES
  ('${CHECK_1}', '${UA}', 'internal: on the shared check'),
  ('${CHECK_1}', '${UA2}', 'internal: second on the shared check'),
  ('${CHECK_2}', '${UA}', 'internal: on the unshared check');
INSERT INTO public.check_message_reads (user_id, check_id) VALUES ('${UA}', '${CHECK_1}');
INSERT INTO public.shared_check_messages (check_id, sender_user_id, sender_tenant_id, body) VALUES
  ('${CHECK_1}', '${UA}', '${A}', 'partner thread: from A');
`;
