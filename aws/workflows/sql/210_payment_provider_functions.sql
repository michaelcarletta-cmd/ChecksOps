-- SQL 210: the payment functions know which payment provider a request belongs to.
-- AWS only: nothing under supabase/migrations changes. Not applied by this change.
--
-- Why: every saved account, bank, payee and payment has a provider column, but nine functions have the word 'moov' typed
-- inside. A payment saved as 'modern_treasury' would never get its "paid" or "returned" update, and a payee made
-- through Modern Treasury would be saved as Moov's.
--
-- What this file does:
-- 1) public.aws_payment_provider() RETURNS text: new. The provider of the current request: the setting
--    request.payment_provider, or 'moov' when it is not set. Anything but 'moov' or 'modern_treasury' is refused (22023
--    payment_provider_invalid). Only server code sets it, for one transaction, and nothing in the app does today.
-- 2) CREATE OR REPLACE of nine functions, each the newest version in this folder with only the word changed:
--      asks aws_payment_provider(): aws_moov_webhook_apply_transfer_status (SQL 164), aws_moov_catch_up_lock_rows and
--        aws_moov_apply_collection_leg_status (SQL 146), aws_platform_owner_insert_billing_collection_leg (SQL 145),
--        aws_payee_create and aws_payee_apply_status (SQL 113), aws_partner_payment_account (SQL 203);
--      uses the saved row's own provider: the event log row in aws_moov_webhook_apply_transfer_status, the payable row in
--        aws_payee_apply_status, and aws_public_payee_record (SQL 138), so a payee stays with the provider it began with;
--      counts either provider's account: aws_tenant_has_moov_account (SQL 102), so a company with an account at either
--        one cannot be moved between test and live.
--    With the setting absent and only 'moov' rows saved, every one of them does what it does now.
--
-- Not changed: no table, column, row, index, policy, trigger or grant of an existing function. The names keep "moov":
-- the API calls them by name. verification_source stays 'moov' for every payee: its CHECK allows no other word.
--
-- Refuses to run (55000 sql210_function_unexpected) unless each of the nine is exactly the version copied here, or
-- already this file's: a function changed since then is never overwritten.
--
-- Going back: run the nine CREATE OR REPLACE statements of the files named above.
-- Transactions: no BEGIN/COMMIT; the guarded SQL executor runs it inside one transaction. Idempotent.

DO $sql210_prereq$
DECLARE
  v_bad text[];
BEGIN
  SELECT array_agg(want.name ORDER BY want.name) INTO v_bad
  FROM (
    VALUES
      ('aws_moov_webhook_apply_transfer_status', '6417cb722e16253ee7593e878cf3245e', 'c545c84a64604671af8335e144a495b7'),
      ('aws_moov_catch_up_lock_rows', '47be96a4bb188a1a5fe7a26bcc5a705e', 'f4f48fa8da87d8f555a1f502e1811d4e'),
      ('aws_moov_apply_collection_leg_status', '02b9aaacd6e87cc3ebf8bfccd84daa40', '23c5661cd2e367eae1589417ec6d28f2'),
      ('aws_platform_owner_insert_billing_collection_leg', '44cefce40b186489aacbd9b6e4059524', '149386e245c208c6288d83ef7f8d4bfc'),
      ('aws_payee_create', '0cab94fbc4a90db2a48ada18f03d96ed', '4f075b15d331969f07296403253cd91d'),
      ('aws_payee_apply_status', 'b05707c031aff17bfb0136692d3c263c', 'f3187d37019dfee84a195ba81ad26ce4'),
      ('aws_public_payee_record', '2262959a7cbd1871e6a7e8ae9f7dab75', '359fa538a131ccd659ee01ab78e9b505'),
      ('aws_partner_payment_account', 'd365c9490370fe899efb3806d6a10c4c', '318c6dc54ee6956dc4c61c7ebff79dc8'),
      ('aws_tenant_has_moov_account', '41001713c301c72a5436c1aec685d687', '3eaa13020c88c9598ee541c1c78c5936')
  ) AS want(name, before_md5, after_md5)
  WHERE (SELECT count(*) FROM pg_catalog.pg_proc p
          WHERE p.pronamespace = 'public'::regnamespace AND p.proname = want.name) <> 1
     OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace AND p.proname = want.name
          AND md5(p.prosrc) IN (want.before_md5, want.after_md5));
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'sql210_function_unexpected: missing, or not the version SQL 210 was written from: %',
      array_to_string(v_bad, ', ')
      USING ERRCODE = '55000';
  END IF;
END
$sql210_prereq$;

CREATE OR REPLACE FUNCTION public.aws_payment_provider()
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_provider text := COALESCE(NULLIF(current_setting('request.payment_provider', true), ''), 'moov');
BEGIN
  IF v_provider NOT IN ('moov', 'modern_treasury') THEN
    RAISE EXCEPTION 'payment_provider_invalid' USING ERRCODE = '22023';
  END IF;
  RETURN v_provider;
END
$$;
REVOKE ALL ON FUNCTION public.aws_payment_provider() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_payment_provider() TO checksops;
COMMENT ON FUNCTION public.aws_payment_provider() IS
  'SQL 210: the payment provider of the current request (request.payment_provider), moov when it is not set.';

-- SQL 164's function.
CREATE OR REPLACE FUNCTION public.aws_moov_webhook_apply_transfer_status(
  _environment text,
  _provider_transfer_id text,
  _status text,
  _provider_status text,
  _event_id text,
  _event_type text,
  _return_code text,
  _return_reason text,
  _correction_code text,
  _correction_reason text,
  _completed_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.payment_transfers%ROWTYPE;
  v_old text;
  v_new text;
  v_old_rank integer;
  v_new_rank integer;
  v_outcome text;
  v_notify boolean := false;
  v_return_code text;
  v_return_reason text;
  v_correction_code text;
  v_correction_reason text;
  v_event_id text := left(btrim(COALESCE(_event_id, '')), 200);
  v_event_type text := left(COALESCE(NULLIF(btrim(COALESCE(_event_type, '')), ''), 'transfer.updated'), 120);
  v_provider_status text := NULLIF(left(btrim(COALESCE(_provider_status, '')), 40), '');
  v_follow_up text;
  v_failure text;
  v_meta jsonb := '{}'::jsonb;
BEGIN
  IF NOT COALESCE(public.aws_moov_webhook_apply_active(), false) THEN
    RAISE EXCEPTION 'moov_webhook_apply_required: Moov transfer status is written by the webhook route only'
      USING ERRCODE = '42501';
  END IF;
  IF _environment IS NULL OR _environment NOT IN ('production', 'sandbox') THEN
    RAISE EXCEPTION 'moov_webhook_environment_invalid' USING ERRCODE = '22023';
  END IF;
  IF btrim(COALESCE(_provider_transfer_id, '')) = '' OR v_event_id = '' THEN
    RAISE EXCEPTION 'moov_webhook_ids_required' USING ERRCODE = '22023';
  END IF;
  IF _status IS NOT NULL
     AND _status NOT IN ('submitted', 'pending', 'processing', 'completed', 'failed', 'canceled', 'returned') THEN
    RAISE EXCEPTION 'moov_webhook_status_invalid' USING ERRCODE = '22023';
  END IF;

  IF upper(btrim(COALESCE(_return_code, ''))) ~ '^R[0-9]{2}$' THEN
    v_return_code := upper(btrim(_return_code));
    v_return_reason := NULLIF(left(btrim(COALESCE(_return_reason, '')), 200), '');
  END IF;
  IF upper(btrim(COALESCE(_correction_code, ''))) ~ '^C[0-9]{2}$' THEN
    v_correction_code := upper(btrim(_correction_code));
    v_correction_reason := NULLIF(left(btrim(COALESCE(_correction_reason, '')), 200), '');
  END IF;

  SELECT t.* INTO v_row
    FROM public.payment_transfers t
   WHERE t.provider = public.aws_payment_provider()
     AND t.environment = _environment
     AND t.provider_transfer_id = btrim(_provider_transfer_id)
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'unknown_transfer', 'notify', false);
  END IF;
  IF v_row.leg_role IS NULL OR v_row.leg_role NOT IN ('wallet_funding', 'send_wallet', 'send_bank', 'wallet_withdrawal') THEN
    RETURN jsonb_build_object('transfer_id', v_row.id, 'tenant_id', v_row.tenant_id, 'leg_role', v_row.leg_role,
      'previous_status', v_row.status, 'new_status', v_row.status, 'outcome', 'not_owned', 'notify', false);
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.payment_event_log e
     WHERE e.transfer_id = v_row.id
       AND e.provider_metadata->>'moov_event_id' = v_event_id
  ) THEN
    RETURN jsonb_build_object('transfer_id', v_row.id, 'tenant_id', v_row.tenant_id, 'leg_role', v_row.leg_role,
      'previous_status', v_row.status, 'new_status', v_row.status, 'outcome', 'duplicate_event', 'notify', false);
  END IF;

  v_old := v_row.status;
  v_old_rank := CASE v_old
    WHEN 'submitted' THEN 1
    WHEN 'pending' THEN 2 WHEN 'processing' THEN 2
    WHEN 'completed' THEN 3
    WHEN 'failed' THEN 4 WHEN 'canceled' THEN 4
    WHEN 'returned' THEN 5
    ELSE 0 END;
  v_new_rank := CASE _status
    WHEN 'submitted' THEN 1
    WHEN 'pending' THEN 2 WHEN 'processing' THEN 2
    WHEN 'completed' THEN 3
    WHEN 'failed' THEN 4 WHEN 'canceled' THEN 4
    WHEN 'returned' THEN 5
    ELSE -1 END;

  IF _status IS NOT NULL AND v_new_rank > v_old_rank THEN
    v_new := _status;
    v_outcome := 'applied';
  ELSIF v_correction_code IS NOT NULL THEN
    v_new := v_old;
    v_outcome := 'correction';
  ELSIF _status IS NOT NULL AND _status = v_old THEN
    v_new := v_old;
    v_outcome := 'unchanged';
  ELSE
    v_new := v_old;
    v_outcome := 'stale';
  END IF;

  IF v_outcome = 'applied' AND v_new IN ('failed', 'returned', 'canceled') AND v_old_rank >= 1 THEN
    v_follow_up := CASE v_new
      WHEN 'returned' THEN 'Moov reported this transfer returned' || COALESCE(' (' || v_return_code || ')', '') || '; check the bank details and send again if needed.'
      WHEN 'failed' THEN 'Moov reported this transfer failed' || COALESCE(' (' || v_return_code || ')', '') || '; check the bank details and send again if needed.'
      ELSE 'Moov canceled this transfer; send again if needed.' END;
  ELSIF v_correction_code IS NOT NULL THEN
    v_follow_up := 'The bank sent a notification of change (' || v_correction_code || '); update the bank details before the next payment.';
  END IF;
  IF v_outcome = 'applied' AND v_new IN ('failed', 'returned') THEN
    v_notify := true;
  END IF;

  IF v_outcome IN ('applied', 'correction') OR (v_outcome = 'unchanged' AND v_return_code IS NOT NULL
       AND COALESCE(v_row.provider_metadata->'moov_return'->>'code', '') = '') THEN
    IF v_outcome = 'applied' THEN
      v_meta := v_meta || jsonb_build_object('moov_last_webhook', jsonb_build_object(
        'event_id', v_event_id, 'event_type', v_event_type, 'provider_status', v_provider_status,
        'status', v_new, 'at', now()));
    END IF;
    IF v_return_code IS NOT NULL AND v_new IN ('failed', 'returned') THEN
      v_meta := v_meta || jsonb_build_object('moov_return', jsonb_strip_nulls(jsonb_build_object(
        'code', v_return_code, 'reason', v_return_reason, 'event_id', v_event_id, 'at', now())));
    END IF;
    IF v_correction_code IS NOT NULL THEN
      v_meta := v_meta || jsonb_build_object('moov_correction', jsonb_strip_nulls(jsonb_build_object(
        'code', v_correction_code, 'reason', v_correction_reason, 'event_id', v_event_id, 'at', now())));
    END IF;
    IF v_follow_up IS NOT NULL THEN
      v_meta := v_meta || jsonb_build_object('manual_follow_up', jsonb_build_object('reason', v_follow_up, 'at', now()));
    END IF;
    v_failure := CASE
      WHEN v_new IN ('failed', 'returned') AND v_return_code IS NOT NULL
        THEN left('ACH return ' || v_return_code || COALESCE(': ' || v_return_reason, ''), 500)
      WHEN v_outcome = 'applied' AND v_new IN ('failed', 'returned', 'canceled')
        THEN left('Moov reported ' || COALESCE(v_provider_status, v_new), 500)
      ELSE NULL END;

    UPDATE public.payment_transfers t
       SET status = v_new,
           provider_status = CASE WHEN v_outcome = 'applied' THEN COALESCE(v_provider_status, t.provider_status) ELSE t.provider_status END,
           completed_at = CASE WHEN v_outcome = 'applied' AND v_new = 'completed'
                               THEN COALESCE(t.completed_at, _completed_at, now()) ELSE t.completed_at END,
           failure_reason = CASE WHEN v_failure IS NOT NULL
                                  AND (v_return_code IS NOT NULL OR t.failure_reason IS NULL OR v_outcome = 'applied')
                                 THEN v_failure ELSE t.failure_reason END,
           provider_metadata = COALESCE(t.provider_metadata, '{}'::jsonb) || v_meta,
           updated_at = now()
     WHERE t.id = v_row.id;
  END IF;

  INSERT INTO public.payment_event_log
    (provider, environment, tenant_id, transfer_id, provider_transfer_id, event_type,
     previous_status, new_status, provider_metadata)
  VALUES (
    v_row.provider, v_row.environment, v_row.tenant_id, v_row.id, v_row.provider_transfer_id, v_event_type,
    v_old, v_new,
    jsonb_strip_nulls(jsonb_build_object(
      'moov_event_id', v_event_id,
      'outcome', v_outcome,
      'provider_status', v_provider_status,
      'requested_status', _status,
      'return_code', v_return_code,
      'return_reason', v_return_reason,
      'correction_code', v_correction_code,
      'correction_reason', v_correction_reason,
      'manual_follow_up', v_follow_up,
      'source', 'moov_transfer_webhook')));

  RETURN jsonb_build_object('transfer_id', v_row.id, 'tenant_id', v_row.tenant_id, 'leg_role', v_row.leg_role,
      'previous_status', v_row.status, 'new_status', v_new, 'outcome', v_outcome, 'notify', v_notify);
END
$$;

-- SQL 146's function.
CREATE OR REPLACE FUNCTION public.aws_moov_catch_up_lock_rows(
  _environment text,
  _provider_transfer_id text,
  _obligation_ids uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ids uuid[] := COALESCE(_obligation_ids, ARRAY[]::uuid[]);
  v_legs jsonb;
  v_obligations jsonb;
BEGIN
  IF NOT COALESCE(public.aws_moov_webhook_apply_active(), false) THEN
    RAISE EXCEPTION 'moov_catch_up_webhook_apply_required'
      USING ERRCODE = '42501';
  END IF;
  IF auth.uid() IS NULL OR NOT COALESCE(public.is_platform_owner(), false) THEN
    RAISE EXCEPTION 'moov_catch_up_forbidden'
      USING ERRCODE = '42501';
  END IF;
  IF _environment IS NULL OR _environment NOT IN ('production', 'sandbox')
     OR btrim(COALESCE(_provider_transfer_id, '')) = ''
     OR COALESCE(cardinality(v_ids), 0) > 50 THEN
    RAISE EXCEPTION 'moov_catch_up_invalid'
      USING ERRCODE = '22023';
  END IF;

  PERFORM 1
     FROM public.payment_transfers t
    WHERE t.provider = public.aws_payment_provider()
      AND t.environment = _environment
      AND t.provider_transfer_id = btrim(_provider_transfer_id)
    ORDER BY t.id
      FOR UPDATE;
  SELECT jsonb_object_agg(t.id::text, t.status) INTO v_legs
    FROM public.payment_transfers t
   WHERE t.provider = public.aws_payment_provider()
     AND t.environment = _environment
     AND t.provider_transfer_id = btrim(_provider_transfer_id);

  PERFORM 1
     FROM public.tenant_maintenance_payments o
    WHERE o.id = ANY (v_ids)
    ORDER BY o.id
      FOR UPDATE;
  SELECT jsonb_object_agg(o.id::text, o.status) INTO v_obligations
    FROM public.tenant_maintenance_payments o
   WHERE o.id = ANY (v_ids);

  RETURN jsonb_build_object('legs', COALESCE(v_legs, '{}'::jsonb), 'obligations', COALESCE(v_obligations, '{}'::jsonb));
END;
$$;

-- SQL 146's function.
CREATE OR REPLACE FUNCTION public.aws_moov_apply_collection_leg_status(
  _environment text,
  _provider_transfer_id text,
  _amount_cents bigint,
  _status text,
  _provider_status text,
  _reason text,
  _completed_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row public.payment_transfers%ROWTYPE;
  v_old_rank integer;
  v_new_rank integer;
  v_outcome text;
  v_provider_status text := NULLIF(left(lower(btrim(COALESCE(_provider_status, ''))), 40), '');
BEGIN
  IF NOT COALESCE(public.aws_moov_webhook_apply_active(), false) THEN
    RAISE EXCEPTION 'moov_collection_leg_webhook_apply_required'
      USING ERRCODE = '42501';
  END IF;
  IF auth.uid() IS NOT NULL AND NOT COALESCE(public.is_platform_owner(), false) THEN
    RAISE EXCEPTION 'moov_collection_leg_forbidden'
      USING ERRCODE = '42501';
  END IF;
  IF _environment IS NULL OR _environment NOT IN ('production', 'sandbox')
     OR btrim(COALESCE(_provider_transfer_id, '')) = ''
     OR _amount_cents IS NULL OR _amount_cents <= 0
     OR _status IS NULL OR _status NOT IN ('settled', 'failed', 'returned') THEN
    RAISE EXCEPTION 'moov_collection_leg_invalid'
      USING ERRCODE = '22023';
  END IF;

  SELECT t.* INTO v_row
    FROM public.payment_transfers t
   WHERE t.provider = public.aws_payment_provider()
     AND t.environment = _environment
     AND t.provider_transfer_id = btrim(_provider_transfer_id)
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'unknown_transfer');
  END IF;
  IF COALESCE(v_row.leg_role, '') IN ('wallet_funding', 'send_wallet', 'send_bank')
     OR NOT (COALESCE(v_row.provider_metadata ->> 'collection_contract', '') = 'tenant-collection-v2'
             OR COALESCE(v_row.provider_metadata ->> 'checksops_kind', '') = 'monthly_subscription') THEN
    RETURN jsonb_build_object('transfer_id', v_row.id, 'tenant_id', v_row.tenant_id, 'leg_role', v_row.leg_role,
      'previous_status', v_row.status, 'new_status', v_row.status, 'outcome', 'not_owned');
  END IF;
  IF v_row.amount_cents IS DISTINCT FROM _amount_cents THEN
    RETURN jsonb_build_object('transfer_id', v_row.id, 'tenant_id', v_row.tenant_id, 'leg_role', v_row.leg_role,
      'previous_status', v_row.status, 'new_status', v_row.status, 'outcome', 'amount_mismatch');
  END IF;

  v_old_rank := CASE lower(COALESCE(v_row.status, ''))
    WHEN 'submitted' THEN 1
    WHEN 'pending' THEN 2 WHEN 'processing' THEN 2
    WHEN 'settled' THEN 3 WHEN 'completed' THEN 3
    WHEN 'failed' THEN 4 WHEN 'canceled' THEN 4 WHEN 'cancelled' THEN 4
    WHEN 'returned' THEN 5 WHEN 'reversed' THEN 5
    ELSE 0 END;
  v_new_rank := CASE _status WHEN 'settled' THEN 3 WHEN 'failed' THEN 4 ELSE 5 END;
  IF v_new_rank > v_old_rank THEN
    v_outcome := 'applied';
  ELSIF v_row.status = _status THEN
    v_outcome := 'unchanged';
  ELSE
    v_outcome := 'stale';
  END IF;

  IF v_outcome = 'applied' THEN
    UPDATE public.payment_transfers t
       SET status = _status,
           provider_status = v_provider_status,
           completed_at = CASE WHEN _status = 'settled' THEN COALESCE(t.completed_at, _completed_at, now()) ELSE t.completed_at END,
           failure_reason = CASE WHEN _status IN ('failed', 'returned')
                                 THEN COALESCE(NULLIF(left(btrim(COALESCE(_reason, '')), 500), ''), t.failure_reason)
                                 ELSE t.failure_reason END,
           updated_at = now()
     WHERE t.id = v_row.id;
  END IF;

  RETURN jsonb_build_object('transfer_id', v_row.id, 'tenant_id', v_row.tenant_id, 'leg_role', v_row.leg_role,
    'previous_status', v_row.status, 'new_status', CASE WHEN v_outcome = 'applied' THEN _status ELSE v_row.status END,
    'outcome', v_outcome);
END;
$$;

-- SQL 145's function.
CREATE OR REPLACE FUNCTION public.aws_platform_owner_insert_billing_collection_leg(
  _tenant_id uuid,
  _environment text,
  _status text,
  _idempotency_key text,
  _amount_cents bigint,
  _description text,
  _source_tenant_account_id text,
  _wallet_id uuid,
  _leg_role text,
  _provider_transfer_id text,
  _provider_status text,
  _failure_reason text,
  _provider_metadata jsonb
)
RETURNS public.payment_transfers
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_period text;
  v_suffix text;
  v_other_key text;
  v_obligation text;
  v_due bigint;
  v_other bigint;
  v_row public.payment_transfers%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL OR NOT COALESCE(public.is_platform_owner(), false) THEN
    RAISE EXCEPTION 'billing_collection_leg_forbidden'
      USING ERRCODE = '42501';
  END IF;
  IF NOT COALESCE(public.aws_money_write_allowed(), false) THEN
    RAISE EXCEPTION 'billing_collection_leg_not_server_write'
      USING ERRCODE = '42501';
  END IF;

  IF _tenant_id IS NULL OR _leg_role IS NULL OR _leg_role NOT IN ('wallet', 'ach_debit') THEN
    RAISE EXCEPTION 'billing_collection_leg_invalid: leg_role'
      USING ERRCODE = '22023';
  END IF;
  v_suffix := CASE _leg_role WHEN 'wallet' THEN 'wallet' ELSE 'bank' END;
  v_period := CASE WHEN jsonb_typeof(_provider_metadata) = 'object' THEN _provider_metadata ->> 'billing_period' END;
  IF v_period IS NULL OR v_period !~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
     OR (_provider_metadata ->> 'collection_contract') IS DISTINCT FROM 'tenant-collection-v2'
     OR (_provider_metadata ->> 'leg_type') IS DISTINCT FROM _leg_role
     OR _idempotency_key IS DISTINCT FROM ('billing-' || v_period || '-' || _tenant_id::text || '-' || v_suffix) THEN
    RAISE EXCEPTION 'billing_collection_leg_invalid: key'
      USING ERRCODE = '22023';
  END IF;
  IF _environment IS NULL OR _environment NOT IN ('production', 'sandbox')
     OR _status IS NULL OR _status NOT IN ('due', 'submitted', 'settled')
     OR _amount_cents IS NULL OR _amount_cents <= 0 THEN
    RAISE EXCEPTION 'billing_collection_leg_invalid: row'
      USING ERRCODE = '22023';
  END IF;

  v_obligation := _provider_metadata ->> 'obligation_id';
  IF v_obligation IS NULL OR v_obligation !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'billing_collection_leg_invalid: obligation'
      USING ERRCODE = '22023';
  END IF;
  SELECT tmp.amount_cents INTO v_due
    FROM public.tenant_maintenance_payments tmp
   WHERE tmp.id = v_obligation::uuid
     AND tmp.tenant_id = _tenant_id
     AND tmp.billing_period = v_period;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'billing_collection_leg_invalid: obligation'
      USING ERRCODE = '22023';
  END IF;

  v_other_key := 'billing-' || v_period || '-' || _tenant_id::text || '-'
    || CASE v_suffix WHEN 'wallet' THEN 'bank' ELSE 'wallet' END;
  SELECT COALESCE(sum(pt.amount_cents), 0) INTO v_other
    FROM public.payment_transfers pt
   WHERE pt.tenant_id = _tenant_id
     AND pt.idempotency_key = v_other_key
     AND lower(COALESCE(pt.status, '')) NOT IN ('failed', 'failure', 'returned', 'reversed', 'canceled', 'cancelled');
  IF v_due IS NULL OR _amount_cents + v_other > v_due THEN
    RAISE EXCEPTION 'billing_collection_leg_invalid: amount'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.payment_transfers AS pt
    (tenant_id, provider, environment, status, idempotency_key, amount_cents,
     platform_fee_cents, net_amount_cents, speed, description,
     source_tenant_account_id, wallet_id, leg_role, provider_transfer_id,
     provider_status, failure_reason, provider_metadata, submitted_at)
  VALUES (_tenant_id, public.aws_payment_provider(), _environment, _status, _idempotency_key, _amount_cents,
          0, _amount_cents, 'standard', _description,
          _source_tenant_account_id, _wallet_id, _leg_role, _provider_transfer_id,
          _provider_status, _failure_reason, _provider_metadata, now())
  ON CONFLICT (tenant_id, idempotency_key) DO UPDATE SET
    provider_transfer_id = COALESCE(EXCLUDED.provider_transfer_id, pt.provider_transfer_id),
    provider_status = COALESCE(EXCLUDED.provider_status, pt.provider_status),
    status = EXCLUDED.status,
    updated_at = now()
  WHERE pt.leg_role = EXCLUDED.leg_role
    AND (pt.provider_metadata ->> 'collection_contract') = 'tenant-collection-v2'
  RETURNING * INTO v_row;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'billing_collection_leg_conflict'
      USING ERRCODE = '23505';
  END IF;
  RETURN v_row;
END;
$$;

-- SQL 113's function.
CREATE OR REPLACE FUNCTION public.aws_payee_create(
  _recipient_id uuid,
  _tenant_id uuid,
  _display_name text,
  _email text,
  _recipient_type text,
  _relationship text,
  _environment text,
  _provider_account_id text,
  _token text,
  _token_expires_at timestamptz,
  _claim_id uuid,
  _check_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_name text := left(trim(COALESCE(_display_name, '')), 200);
  v_email text := lower(trim(COALESCE(_email, '')));
  v_type text := lower(trim(COALESCE(_recipient_type, '')));
  v_rel text := lower(trim(COALESCE(_relationship, '')));
  v_env text := lower(trim(COALESCE(_environment, '')));
  v_acct text := trim(COALESCE(_provider_account_id, ''));
  v_token text := trim(COALESCE(_token, ''));
  existing public.external_payment_recipients%ROWTYPE;
  v_stakeholder uuid;
BEGIN
  IF v_actor IS NULL OR _tenant_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.aws_user_tenant_ids() t WHERE t = _tenant_id) THEN
    RETURN jsonb_build_object('error', 'forbidden');
  END IF;
  IF _recipient_id IS NULL THEN RETURN jsonb_build_object('error', 'invalid_recipient_id'); END IF;
  IF v_name = '' THEN RETURN jsonb_build_object('error', 'invalid_name'); END IF;
  IF length(v_email) > 320 OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RETURN jsonb_build_object('error', 'invalid_email');
  END IF;
  IF v_type NOT IN ('individual', 'business') THEN RETURN jsonb_build_object('error', 'invalid_type'); END IF;
  IF v_rel NOT IN ('operating', 'vendor', 'subcontractor', 'overhead', 'insured', 'contractor',
                   'supplier', 'sales_rep', 'homeowner', 'other') THEN
    v_rel := 'other';
  END IF;
  IF v_env NOT IN ('sandbox', 'production') THEN RETURN jsonb_build_object('error', 'invalid_environment'); END IF;
  IF v_acct !~ '^[A-Za-z0-9-]{8,64}$' THEN RETURN jsonb_build_object('error', 'invalid_provider_account'); END IF;
  IF length(v_token) < 32 OR v_token !~ '^[A-Za-z0-9_-]+$' THEN RETURN jsonb_build_object('error', 'invalid_token'); END IF;
  IF _token_expires_at IS NULL OR _token_expires_at <= now() OR _token_expires_at > now() + interval '30 days' THEN
    RETURN jsonb_build_object('error', 'invalid_expiry');
  END IF;

  SELECT * INTO existing FROM public.external_payment_recipients WHERE id = _recipient_id FOR UPDATE;
  IF FOUND THEN
    IF existing.tenant_id <> _tenant_id OR existing.provider_account_id IS DISTINCT FROM v_acct THEN
      RETURN jsonb_build_object('error', 'conflict');
    END IF;
    RETURN jsonb_build_object('ok', true, 'replayed', true, 'recipient_id', existing.id,
                              'stakeholder_account_id', existing.stakeholder_account_id);
  END IF;
  IF EXISTS (SELECT 1 FROM public.external_payment_recipients
              WHERE provider = public.aws_payment_provider() AND environment = v_env AND provider_account_id = v_acct) THEN
    RETURN jsonb_build_object('error', 'conflict');
  END IF;

  INSERT INTO public.stakeholder_accounts (
    tenant_id, created_by, nickname, custname, account_type, origin,
    is_active, is_primary, is_partner_payout,
    verification_status, verification_source, verification_recipient_email,
    homeowner_email, homeowner_name,
    provider, provider_environment, provider_account_id
  ) VALUES (
    _tenant_id, v_actor, v_name, v_name, v_rel, 'provider_recipient',
    true, false, false,
    'pending', 'moov', v_email,
    CASE WHEN v_rel = 'homeowner' THEN v_email END, CASE WHEN v_rel = 'homeowner' THEN v_name END,
    public.aws_payment_provider(), v_env, v_acct
  )
  RETURNING id INTO v_stakeholder;

  INSERT INTO public.external_payment_recipients (
    id, tenant_id, provider, environment, display_name, email, recipient_type, relationship,
    provider_account_id, onboarding_status, secure_token, token_expires_at, claim_id, check_id,
    created_by, stakeholder_account_id
  ) VALUES (
    _recipient_id, _tenant_id, public.aws_payment_provider(), v_env, v_name, v_email, v_type, v_rel,
    v_acct, 'invited', v_token, _token_expires_at, _claim_id, _check_id,
    v_actor, v_stakeholder
  );

  RETURN jsonb_build_object('ok', true, 'replayed', false, 'recipient_id', _recipient_id,
                            'stakeholder_account_id', v_stakeholder);
END
$$;

-- SQL 113's function.
CREATE OR REPLACE FUNCTION public.aws_payee_apply_status(
  _environment text,
  _provider_account_id text,
  _status text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  rec public.external_payment_recipients%ROWTYPE;
  v_status text := lower(trim(COALESCE(_status, '')));
BEGIN
  IF v_status NOT IN ('verified', 'pending_review', 'failed') THEN
    RETURN jsonb_build_object('error', 'invalid_status');
  END IF;
  SELECT * INTO rec FROM public.external_payment_recipients
   WHERE provider = public.aws_payment_provider() AND environment = lower(trim(COALESCE(_environment, '')))
     AND provider_account_id = trim(COALESCE(_provider_account_id, ''))
   LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error', 'not_found'); END IF;
  IF rec.disconnected_at IS NOT NULL THEN RETURN jsonb_build_object('error', 'disconnected'); END IF;

  IF v_status = 'verified' THEN
    IF rec.tos_accepted_at IS NULL OR rec.identity_submitted_at IS NULL
       OR rec.provider_bank_account_id IS NULL OR rec.bank_verified_at IS NULL THEN
      RETURN jsonb_build_object('error', 'setup_incomplete');
    END IF;
    UPDATE public.external_payment_recipients
       SET verified_at = COALESCE(verified_at, now()), onboarding_status = 'verified',
           token_used_at = COALESCE(token_used_at, now()), updated_at = now()
     WHERE id = rec.id;
    UPDATE public.stakeholder_accounts
       SET verification_status = 'verified', verification_source = 'moov',
           verified_at = COALESCE(verified_at, now()), verification_completed_at = now(),
           provider = rec.provider, provider_environment = rec.environment,
           provider_account_id = rec.provider_account_id,
           provider_bank_account_id = rec.provider_bank_account_id,
           provider_bank_name = rec.provider_bank_name, provider_last_four = rec.provider_last_four,
           updated_at = now()
     WHERE id = rec.stakeholder_account_id AND tenant_id = rec.tenant_id AND origin = 'provider_recipient';
  ELSE
    UPDATE public.external_payment_recipients
       SET onboarding_status = v_status, updated_at = now()
     WHERE id = rec.id AND verified_at IS NULL;
    UPDATE public.stakeholder_accounts
       SET verification_status = CASE WHEN v_status = 'failed' THEN 'failed' ELSE 'pending' END,
           updated_at = now()
     WHERE id = rec.stakeholder_account_id AND tenant_id = rec.tenant_id AND origin = 'provider_recipient'
       AND verification_status NOT IN ('verified', 'admin_override');
  END IF;

  RETURN jsonb_build_object('ok', true, 'recipient_id', rec.id, 'tenant_id', rec.tenant_id,
                            'stakeholder_account_id', rec.stakeholder_account_id, 'status', v_status);
END
$$;

-- SQL 138's function.
CREATE OR REPLACE FUNCTION public.aws_public_payee_record(_token text, _event text, _data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  rec public.external_payment_recipients%ROWTYPE;
  v_token text := trim(COALESCE(_token, ''));
  v_event text := lower(trim(COALESCE(_event, '')));
  v_data jsonb := COALESCE(_data, '{}'::jsonb);
  v_bank_id text;
  v_bank_name text;
  v_last_four text;
  v_account_type text;
  v_holder text;
  v_method uuid;
BEGIN
  IF length(v_token) < 32 THEN RETURN jsonb_build_object('error', 'not_found'); END IF;
  SELECT * INTO rec FROM public.external_payment_recipients WHERE secure_token = v_token LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error', 'not_found'); END IF;
  IF rec.disconnected_at IS NOT NULL THEN RETURN jsonb_build_object('error', 'disconnected'); END IF;
  -- SQL 138: a verified payee's link records nothing (no bank swap, no other step, no counter).
  IF rec.verified_at IS NOT NULL THEN RETURN jsonb_build_object('error', 'already_verified'); END IF;
  IF rec.token_expires_at IS NULL OR rec.token_expires_at < now() THEN
    RETURN jsonb_build_object('error', 'expired');
  END IF;
  IF rec.setup_attempts >= 60 THEN RETURN jsonb_build_object('error', 'rate_limited'); END IF;

  UPDATE public.external_payment_recipients
     SET setup_attempts = setup_attempts + 1, updated_at = now()
   WHERE id = rec.id;

  IF v_event = 'tos_accepted' THEN
    UPDATE public.external_payment_recipients
       SET tos_accepted_at = COALESCE(tos_accepted_at, now()),
           onboarding_status = CASE WHEN onboarding_status IN ('invited', 'not_started') THEN 'tos_accepted' ELSE onboarding_status END
     WHERE id = rec.id;

  ELSIF v_event = 'identity_submitted' THEN
    UPDATE public.external_payment_recipients
       SET identity_submitted_at = now(),
           onboarding_status = CASE WHEN onboarding_status IN ('invited', 'not_started', 'tos_accepted', 'failed')
                                    THEN 'identity_submitted' ELSE onboarding_status END
     WHERE id = rec.id;

  ELSIF v_event = 'bank_linked' THEN
    v_bank_id := trim(COALESCE(v_data->>'provider_bank_account_id', ''));
    v_bank_name := NULLIF(left(trim(COALESCE(v_data->>'bank_name', '')), 120), '');
    v_last_four := trim(COALESCE(v_data->>'last_four', ''));
    v_account_type := lower(trim(COALESCE(v_data->>'account_type', '')));
    v_holder := NULLIF(left(trim(COALESCE(v_data->>'holder_name', '')), 200), '');
    IF v_bank_id !~ '^[A-Za-z0-9-]{8,64}$' THEN RETURN jsonb_build_object('error', 'invalid_bank_account'); END IF;
    IF v_last_four !~ '^[0-9]{4}$' THEN RETURN jsonb_build_object('error', 'invalid_last_four'); END IF;
    IF v_account_type NOT IN ('checking', 'savings') THEN RETURN jsonb_build_object('error', 'invalid_account_type'); END IF;

    -- One active bank per payee: a new bank replaces the earlier one.
    UPDATE public.payment_provider_methods
       SET connection_status = 'disconnected', disconnected_at = now(), updated_at = now()
     WHERE external_recipient_id = rec.id AND provider_bank_account_id <> v_bank_id
       AND connection_status <> 'disconnected';

    SELECT id INTO v_method FROM public.payment_provider_methods
     WHERE provider = rec.provider AND environment = rec.environment AND provider_bank_account_id = v_bank_id
     LIMIT 1;
    IF v_method IS NULL THEN
      INSERT INTO public.payment_provider_methods (
        tenant_id, external_recipient_id, provider, environment, provider_account_id,
        provider_bank_account_id, bank_name, account_type, last_four, holder_name,
        verification_status, connection_status, can_receive, can_send, connected_at
      ) VALUES (
        rec.tenant_id, rec.id, rec.provider, rec.environment, rec.provider_account_id,
        v_bank_id, v_bank_name, v_account_type, v_last_four, v_holder,
        'pending', 'connected', true, false, now()
      );
    ELSIF EXISTS (SELECT 1 FROM public.payment_provider_methods
                   WHERE id = v_method AND external_recipient_id IS DISTINCT FROM rec.id) THEN
      RETURN jsonb_build_object('error', 'conflict');
    ELSE
      UPDATE public.payment_provider_methods
         SET bank_name = v_bank_name, account_type = v_account_type, last_four = v_last_four,
             holder_name = v_holder, connection_status = 'connected', disconnected_at = NULL,
             updated_at = now()
       WHERE id = v_method;
    END IF;

    UPDATE public.external_payment_recipients
       SET provider_bank_account_id = v_bank_id, provider_bank_name = v_bank_name,
           provider_last_four = v_last_four, bank_linked_at = now(), bank_verified_at = NULL,
           onboarding_status = CASE WHEN verified_at IS NULL THEN 'bank_linked' ELSE onboarding_status END
     WHERE id = rec.id;

  ELSIF v_event = 'bank_verified' THEN
    v_bank_id := trim(COALESCE(v_data->>'provider_bank_account_id', ''));
    IF rec.provider_bank_account_id IS NULL OR v_bank_id <> rec.provider_bank_account_id THEN
      RETURN jsonb_build_object('error', 'bank_mismatch');
    END IF;
    UPDATE public.payment_provider_methods
       SET verification_status = 'verified', updated_at = now()
     WHERE external_recipient_id = rec.id AND provider_bank_account_id = v_bank_id;
    UPDATE public.external_payment_recipients
       SET bank_verified_at = COALESCE(bank_verified_at, now()),
           onboarding_status = CASE WHEN verified_at IS NULL THEN 'bank_verified' ELSE onboarding_status END
     WHERE id = rec.id;

  ELSE
    RETURN jsonb_build_object('error', 'invalid_event');
  END IF;

  RETURN public.aws_public_payee_by_token(v_token);
END
$$;

-- SQL 203's function.
CREATE OR REPLACE FUNCTION public.aws_partner_payment_account(_tenant_id uuid, _partner_tenant_id uuid, _check_id uuid, _environment text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_account text;
BEGIN
  IF v_actor IS NULL OR _tenant_id IS NULL OR _partner_tenant_id IS NULL OR _check_id IS NULL OR _environment IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.aws_user_tenant_ids() t WHERE t = _tenant_id) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'forbidden');
  END IF;

  IF _partner_tenant_id = _tenant_id THEN
    RETURN jsonb_build_object('ok', false, 'error', 'forbidden');
  END IF;

  IF _environment NOT IN ('production', 'sandbox') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_environment');
  END IF;

  -- The partner relationship: moov-send.mjs resolveDestinations' share query, $1 = _check_id, $2 = _tenant_id,
  -- $3 = _partner_tenant_id.
  IF NOT (
    EXISTS (
      SELECT 1 FROM public.shared_checks
      WHERE check_id = _check_id AND revoked_at IS NULL
        AND source_tenant_id = _tenant_id AND target_tenant_id = _partner_tenant_id)
    OR EXISTS (
      SELECT 1
      FROM (
        SELECT min(LEAST(COALESCE(p.accepted_at, p.created_at, '-infinity'::timestamptz), now())) AS since
        FROM public.tenant_partnerships p
        WHERE p.status = 'active' AND p.revoked_at IS NULL
          AND ((p.inviter_tenant_id = _tenant_id AND p.invitee_tenant_id = _partner_tenant_id)
            OR (p.inviter_tenant_id = _partner_tenant_id AND p.invitee_tenant_id = _tenant_id))
      ) live
      WHERE live.since IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM public.tenant_partnerships q
          WHERE q.revoked_at IS NOT NULL AND q.revoked_at >= live.since
            AND ((q.inviter_tenant_id = _tenant_id AND q.invitee_tenant_id = _partner_tenant_id)
              OR (q.inviter_tenant_id = _partner_tenant_id AND q.invitee_tenant_id = _tenant_id)))
        AND NOT EXISTS (
          SELECT 1 FROM public.shared_checks s
          WHERE s.check_id = _check_id AND s.revoked_at IS NOT NULL AND s.revoked_at >= live.since
            AND s.source_tenant_id = _tenant_id AND s.target_tenant_id = _partner_tenant_id))
  ) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'partner_not_shared');
  END IF;

  SELECT a.provider_account_id INTO v_account
    FROM public.payment_provider_accounts a
   WHERE a.tenant_id = _partner_tenant_id AND a.provider = public.aws_payment_provider() AND a.environment = _environment
   ORDER BY a.updated_at DESC NULLS LAST
   LIMIT 1;

  RETURN jsonb_build_object('ok', true, 'provider_account_id', v_account);
END
$$;

-- SQL 102's function.
CREATE OR REPLACE FUNCTION public.aws_tenant_has_moov_account(_tenant_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET row_security = off
AS $$
BEGIN
  IF to_regclass('public.payment_provider_accounts') IS NULL THEN
    RETURN false;
  END IF;
  RETURN EXISTS (SELECT 1 FROM public.payment_provider_accounts a
                  WHERE a.tenant_id = _tenant_id AND a.provider IN ('moov', 'modern_treasury'));
END
$$;
