-- SQL 189: a check's internal messages are read by the check's own company, not by a partner it is shared with. AWS
-- only: nothing under supabase/migrations changes.
--
-- Why (owner 2026-12-08): "property pros consulting should [not] see any other tenants messages. right now they can see
-- Freedom Adjustments. Fix ASAP". public.check_messages is a check's internal thread (the Messages tab and the Messages
-- list). Its read rule, and the read rule of public.check_message_reads (who read the thread, and when), is
-- public.aws_can_access_check(check_id) (aws/rls 12), and SQL 126 gave public.get_check_unread_counts() the same rule.
-- public.aws_can_access_check is true for the check's company AND for a company the check is shared with on an
-- unrevoked share (public.aws_is_active_shared_check_target, aws/rls 11 and 34). So when one company shares a check with
-- a partner, the partner's users read the owning company's internal messages on that check, and the check appears in
-- the partner's Messages list with its message count. The partner discussion has its own table,
-- public.shared_check_messages (SQL 178); the internal thread was never meant to follow the share.
--
-- What this file does (three read rules, one change each: public.aws_can_access_check becomes
-- public.aws_can_access_check_non_partner, which is the same rule without the shared-check partner branch):
-- 1) policy aws_select_check_messages on public.check_messages: FOR SELECT TO authenticated
--      USING (public.aws_can_access_check_non_partner(check_id));
-- 2) policy aws_select_check_message_reads on public.check_message_reads: the same;
-- 3) public.get_check_unread_counts(): the same text as SQL 126 with the one HAVING call changed. CREATE OR REPLACE
--    keeps its owner, SECURITY DEFINER, search_path and EXECUTE grants. public.get_total_unread_check_messages() sums it
--    and is not changed.
--
-- Who reads what afterwards: everyone public.aws_can_access_check_non_partner admits, exactly as before (members of the
-- check's own company, the platform's cross-tenant reader, the funds recipient company, the mortgage agent working the
-- check). A company that only has the check through a share reads no internal message, no read receipt and gets no
-- unread row for it. Its own access to the shared check, its children and the partner thread
-- (public.shared_check_messages, public.shared_checks) is unchanged: public.aws_can_access_check is not changed.
-- Writing is unchanged (aws_write_check_messages and aws_write_check_message_reads, public.aws_can_write_check: the
-- check's own company only since SQL 90), so a partner never could post to the internal thread.
--
-- Not changed: no other policy, table, column, constraint, index, trigger, function, RLS setting or grant; no row is
-- written or removed.
--
-- Refuses (55000):
--   sql189_prerequisite_missing   public.check_messages (check_id uuid, sender_id, is_deleted, created_at),
--                                 public.check_message_reads (check_id uuid, user_id, last_read_at),
--                                 public.aws_can_access_check_non_partner(uuid), public.get_check_unread_counts(),
--                                 auth.uid() or the role authenticated is missing, or row level security is off on
--                                 either table;
--   sql189_unexpected_policy      aws_select_check_messages or aws_select_check_message_reads exists and is not a
--                                 permissive FOR SELECT TO authenticated policy, or either table has another permissive
--                                 policy that lets a SELECT through (FOR SELECT or FOR ALL) whose rule is not
--                                 public.aws_can_write_check(check_id): this file would not be what decides who reads;
--   sql189_unexpected_function    public.get_check_unread_counts() is not SECURITY DEFINER or does not return
--                                 (check_id uuid, unread_count bigint, last_message_at timestamptz).
-- Idempotent: the policies are dropped and created again and the function replaced with the same definitions.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql189_prerequisites$
DECLARE
  v_missing text[] := ARRAY[]::text[];
  v_table text;
  v_column text;
  v_policy text;
  v_authenticated oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'authenticated');
  v_columns CONSTANT jsonb := '{"check_messages": ["check_id", "sender_id", "is_deleted", "created_at"],
                               "check_message_reads": ["check_id", "user_id", "last_read_at"]}'::jsonb;
  v_select_policies CONSTANT jsonb := '{"check_messages": "aws_select_check_messages",
                                       "check_message_reads": "aws_select_check_message_reads"}'::jsonb;
BEGIN
  FOR v_table IN SELECT k FROM pg_catalog.jsonb_object_keys(v_columns) AS k ORDER BY k DESC LOOP
    IF pg_catalog.to_regclass('public.' || v_table) IS NULL THEN
      v_missing := pg_catalog.array_append(v_missing, 'public.' || v_table);
      CONTINUE;
    END IF;
    FOR v_column IN SELECT c FROM pg_catalog.jsonb_array_elements_text(v_columns -> v_table) AS c LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_attribute a
         WHERE a.attrelid = pg_catalog.to_regclass('public.' || v_table) AND a.attname = v_column AND NOT a.attisdropped
           AND (v_column <> 'check_id' OR a.atttypid = 'uuid'::regtype)) THEN
        v_missing := pg_catalog.array_append(v_missing,
          'public.' || v_table || '.' || v_column || CASE WHEN v_column = 'check_id' THEN ' (uuid)' ELSE '' END);
      END IF;
    END LOOP;
    IF NOT (SELECT c.relrowsecurity FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('public.' || v_table)) THEN
      v_missing := pg_catalog.array_append(v_missing, 'row level security on public.' || v_table);
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('public.aws_can_access_check_non_partner(uuid)') IS NULL THEN
    v_missing := pg_catalog.array_append(v_missing, 'public.aws_can_access_check_non_partner(uuid)');
  END IF;
  IF pg_catalog.to_regprocedure('public.get_check_unread_counts()') IS NULL THEN
    v_missing := pg_catalog.array_append(v_missing, 'public.get_check_unread_counts()');
  END IF;
  IF pg_catalog.to_regprocedure('auth.uid()') IS NULL THEN v_missing := pg_catalog.array_append(v_missing, 'auth.uid()'); END IF;
  IF v_authenticated IS NULL THEN v_missing := pg_catalog.array_append(v_missing, 'role authenticated'); END IF;
  IF pg_catalog.cardinality(v_missing) > 0 THEN
    RAISE EXCEPTION 'sql189_prerequisite_missing: %', pg_catalog.array_to_string(v_missing, ', ')
      USING ERRCODE = '55000';
  END IF;

  FOR v_table IN SELECT k FROM pg_catalog.jsonb_object_keys(v_select_policies) AS k ORDER BY k DESC LOOP
    -- A policy of this file's name from anywhere else is not this file's.
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
       WHERE p.polrelid = pg_catalog.to_regclass('public.' || v_table) AND p.polname = (v_select_policies ->> v_table)
         AND NOT (p.polcmd = 'r' AND p.polpermissive AND p.polroles = ARRAY[v_authenticated]::oid[])) THEN
      RAISE EXCEPTION 'sql189_unexpected_policy: public.%.% is not a permissive FOR SELECT TO authenticated policy',
        v_table, v_select_policies ->> v_table USING ERRCODE = '55000';
    END IF;
    -- Policies are permissive: any other one that lets a SELECT through would keep the partner reading. The only one
    -- the AWS RLS set has is the write policy (FOR ALL, the check's own company), which admits no partner.
    SELECT p.polname INTO v_policy
      FROM pg_catalog.pg_policy p
     WHERE p.polrelid = pg_catalog.to_regclass('public.' || v_table) AND p.polname <> (v_select_policies ->> v_table)
       AND p.polpermissive AND p.polcmd IN ('r', '*')
       AND pg_catalog.replace(pg_catalog.pg_get_expr(p.polqual, p.polrelid), 'public.', '')
           IS DISTINCT FROM 'aws_can_write_check(check_id)'
     ORDER BY p.polname LIMIT 1;
    IF v_policy IS NOT NULL THEN
      RAISE EXCEPTION 'sql189_unexpected_policy: public.%.% also lets a SELECT through', v_table, v_policy
        USING ERRCODE = '55000';
    END IF;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = pg_catalog.to_regprocedure('public.get_check_unread_counts()') AND p.prosecdef AND p.proretset
       AND pg_catalog.pg_get_function_result(p.oid)
           = 'TABLE(check_id uuid, unread_count bigint, last_message_at timestamp with time zone)') THEN
    RAISE EXCEPTION 'sql189_unexpected_function: public.get_check_unread_counts() is not the SECURITY DEFINER function returning (check_id uuid, unread_count bigint, last_message_at timestamptz)'
      USING ERRCODE = '55000';
  END IF;
END
$sql189_prerequisites$;

-- 1) the internal thread: the check's own side only ----------------------------------------------------------------------
DROP POLICY IF EXISTS aws_select_check_messages ON public.check_messages;
CREATE POLICY aws_select_check_messages ON public.check_messages
  FOR SELECT TO authenticated
  USING (public.aws_can_access_check_non_partner(check_id));

COMMENT ON POLICY aws_select_check_messages ON public.check_messages IS
  'SQL 189: a check''s internal messages are read by whoever public.aws_can_access_check_non_partner admits (the check''s own company, platform reader, funds recipient, working mortgage agent). A company that only has the check through a share does not read them; the partner thread is public.shared_check_messages.';

-- 2) its read receipts: the same ------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS aws_select_check_message_reads ON public.check_message_reads;
CREATE POLICY aws_select_check_message_reads ON public.check_message_reads
  FOR SELECT TO authenticated
  USING (public.aws_can_access_check_non_partner(check_id));

COMMENT ON POLICY aws_select_check_message_reads ON public.check_message_reads IS
  'SQL 189: read receipts of a check''s internal thread follow the thread''s read rule (public.aws_can_access_check_non_partner); a shared-check partner does not read them.';

-- 3) the Messages list: SQL 126's text with the one HAVING call changed -----------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_check_unread_counts()
RETURNS TABLE(check_id uuid, unread_count bigint, last_message_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    m.check_id,
    COUNT(*) FILTER (
      WHERE m.sender_id <> auth.uid()
        AND (r.last_read_at IS NULL OR m.created_at > r.last_read_at)
    ) AS unread_count,
    MAX(m.created_at) AS last_message_at
  FROM public.check_messages m
  LEFT JOIN public.check_message_reads r
    ON r.check_id = m.check_id AND r.user_id = auth.uid()
  WHERE m.is_deleted = false
  GROUP BY m.check_id
  -- SQL 189: only the checks whose internal messages the caller may read (the check_messages read rule,
  -- aws_can_access_check_non_partner); SQL 126 used aws_can_access_check, which also admits a shared-check partner.
  HAVING COALESCE(public.aws_can_access_check_non_partner(m.check_id), false);
$$;
