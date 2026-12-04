-- SQL 178: a partner on a shared check can post a message to its thread. AWS only: nothing under supabase/migrations
-- changes.
--
-- Why (owner 2026-12-04): "partners shared on a check cannot send a message . it says new row violates row-level
-- security policy for table "shared_check_messages"". The API (write-app-metadata.mjs, executeSharedCheckMessages)
-- already lets a member of the check's company or of a company on an unrevoked share post, and derives sender_user_id
-- and sender_tenant_id itself. But the only write policy on the table is aws_write_shared_check_messages (aws/rls 24):
-- FOR ALL USING/WITH CHECK public.aws_can_write_check(check_id), which SQL 90 narrowed to members of the check's own
-- company so that reading a shared check never becomes writing it. That is right for the check and its children, but it
-- also refused the partner's own message on the shared thread. The Supabase-era policy "post shared check messages"
-- that allowed it was dropped with every dump policy (aws/rls 13) and never replaced.
--
-- What this file does:
-- 1) One new policy, aws_partner_insert_shared_check_messages: FOR INSERT TO authenticated, WITH CHECK
--      sender_user_id = auth.uid()                                  the row is the caller's own message,
--      AND public.aws_can_write_tenant(sender_tenant_id)            sent as a company the caller is a member of (SQL 90:
--                                                                   membership only, no platform-owner branch),
--      AND an unrevoked public.shared_checks row for check_id has   that company is on an active share of this check,
--          sender_tenant_id as its source or target tenant          as the sender or the partner (the API's own rule).
--    Policies are permissive, so this only adds INSERT of a message by a party to an active share. The owner's path
--    (aws_write_shared_check_messages) is unchanged.
--
-- Who can do what afterwards: a partner can add a message; it still cannot UPDATE or DELETE any message (no policy for
-- those commands lets it), write a message under another user or another company, post on a check that is not shared
-- with its company, or post after the share is revoked. Reading is unchanged (aws_select_shared_check_messages,
-- public.aws_can_access_check). public.aws_can_write_check is not changed: partner read still does not become write on
-- anything else. The shared_checks lookup in the policy runs under the caller's RLS; a party to an active share can see
-- that share through aws_select_shared_checks (public.aws_can_access_check), so the check only finds shares the caller
-- may read.
-- SQL 176's AFTER INSERT trigger on this table (aws_push_on_shared_check_message) then queues the push for partner
-- messages too, as it does for the owner's.
--
-- Not changed: no other policy, table, column, constraint, index, trigger, function, RLS setting or grant; no row is
-- written. SQL 66's INSERT grant to checksops already covers the write.
--
-- Refuses (55000):
--   sql178_prerequisite_missing   public.shared_check_messages (with check_id, sender_user_id, sender_tenant_id),
--                                 public.shared_checks (with check_id, source_tenant_id, target_tenant_id, revoked_at),
--                                 auth.uid(), public.aws_can_write_tenant(uuid) or the role authenticated is missing, or
--                                 row level security is off on public.shared_check_messages;
--   sql178_unexpected_policy      a policy named aws_partner_insert_shared_check_messages already exists that is not a
--                                 permissive FOR INSERT TO authenticated policy.
-- Idempotent: the policy is dropped and created again with the same definition.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql178_prerequisites$
DECLARE
  v_missing text[] := ARRAY[]::text[];
  v_column text;
BEGIN
  IF to_regclass('public.shared_check_messages') IS NULL THEN
    v_missing := array_append(v_missing, 'public.shared_check_messages');
  ELSE
    FOREACH v_column IN ARRAY ARRAY['check_id', 'sender_user_id', 'sender_tenant_id'] LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_attribute a
         WHERE a.attrelid = 'public.shared_check_messages'::regclass AND a.attname = v_column AND NOT a.attisdropped
           AND a.atttypid = 'uuid'::regtype) THEN
        v_missing := array_append(v_missing, 'public.shared_check_messages.' || v_column || ' (uuid)');
      END IF;
    END LOOP;
    IF NOT (SELECT c.relrowsecurity FROM pg_catalog.pg_class c WHERE c.oid = 'public.shared_check_messages'::regclass) THEN
      v_missing := array_append(v_missing, 'row level security on public.shared_check_messages');
    END IF;
  END IF;
  IF to_regclass('public.shared_checks') IS NULL THEN
    v_missing := array_append(v_missing, 'public.shared_checks');
  ELSE
    FOREACH v_column IN ARRAY ARRAY['check_id', 'source_tenant_id', 'target_tenant_id', 'revoked_at'] LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_attribute a
         WHERE a.attrelid = 'public.shared_checks'::regclass AND a.attname = v_column AND NOT a.attisdropped) THEN
        v_missing := array_append(v_missing, 'public.shared_checks.' || v_column);
      END IF;
    END LOOP;
  END IF;
  IF to_regprocedure('auth.uid()') IS NULL THEN v_missing := array_append(v_missing, 'auth.uid()'); END IF;
  IF to_regprocedure('public.aws_can_write_tenant(uuid)') IS NULL THEN
    v_missing := array_append(v_missing, 'public.aws_can_write_tenant(uuid)');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = 'authenticated') THEN
    v_missing := array_append(v_missing, 'role authenticated');
  END IF;
  IF cardinality(v_missing) > 0 THEN
    RAISE EXCEPTION 'sql178_prerequisite_missing: %', array_to_string(v_missing, ', ')
      USING ERRCODE = '55000';
  END IF;
  -- A policy of this name from anywhere else is not this file's.
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy p
     WHERE p.polrelid = 'public.shared_check_messages'::regclass AND p.polname = 'aws_partner_insert_shared_check_messages'
       AND NOT (p.polcmd = 'a' AND p.polpermissive
                AND p.polroles = ARRAY[(SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'authenticated')]::oid[])) THEN
    RAISE EXCEPTION 'sql178_unexpected_policy: public.shared_check_messages.aws_partner_insert_shared_check_messages is not a permissive FOR INSERT TO authenticated policy'
      USING ERRCODE = '55000';
  END IF;
END
$sql178_prerequisites$;

-- 1) a party to an active share posts its own message ---------------------------------------------------------------------
DROP POLICY IF EXISTS aws_partner_insert_shared_check_messages ON public.shared_check_messages;
CREATE POLICY aws_partner_insert_shared_check_messages ON public.shared_check_messages
  FOR INSERT TO authenticated
  WITH CHECK (
    sender_user_id = auth.uid()
    AND public.aws_can_write_tenant(sender_tenant_id)
    AND EXISTS (
      SELECT 1
        FROM public.shared_checks sc
       WHERE sc.check_id = shared_check_messages.check_id
         AND sc.revoked_at IS NULL
         AND shared_check_messages.sender_tenant_id IN (sc.source_tenant_id, sc.target_tenant_id)
    )
  );

COMMENT ON POLICY aws_partner_insert_shared_check_messages ON public.shared_check_messages IS
  'SQL 178: a member of a company on an unrevoked share of the check (source or target) adds its own message, as that company. INSERT only; UPDATE and DELETE stay owner-only (aws_write_shared_check_messages).';
