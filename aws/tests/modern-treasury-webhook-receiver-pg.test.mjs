/**
 * The Modern Treasury update listener on PostgreSQL 16, as the API login (checksops, no user), with the real webhook
 * receipts (SQL 40), sign-up tables and policies (SQL 91) and payment status function (SQL 109), against the pretend
 * Modern Treasury. Run as root the server starts as the ubuntu account.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { test } from 'node:test';
import { hmacHex } from '../functions/api/providers/hmac.mjs';
import { createModernTreasuryClient } from '../functions/api/providers/modern-treasury/client.mjs';
import { handleModernTreasuryWebhook } from '../functions/api/providers/modern-treasury/webhook-receiver.mjs';
import { pretendModernTreasury } from './helpers/modern-treasury-fake.mjs';
import { TENANT_A, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { PAYMENT_SCHEMA } from './helpers/sql109-payment-schema.mjs';

const KEY = 'webhook-key';
const ENV = { AWS_MODERN_TREASURY_WEBHOOK_ENABLED: 'true', AWS_MODERN_TREASURY_SANDBOX_ENABLED: 'true', CHECKSOPS_ENV: 'staging' };
const sql = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const SQL40 = sql('providers/sql/40_tranche4_webhook_receipts.sql');
/** The account columns this path reads or writes, beside the fixture's few. */
const ACCOUNT_COLUMNS = `ALTER TABLE public.payment_provider_accounts
  ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'moov', ADD COLUMN IF NOT EXISTS capabilities jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS verification_status text, ADD COLUMN IF NOT EXISTS disabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS can_send_payments boolean, ADD COLUMN IF NOT EXISTS can_receive_payments boolean,
  ADD COLUMN IF NOT EXISTS can_ach_credit boolean, ADD COLUMN IF NOT EXISTS can_ach_debit boolean,
  ADD COLUMN IF NOT EXISTS last_webhook_event_at timestamptz, ADD COLUMN IF NOT EXISTS last_webhook_event_type text;`;

test('PostgreSQL 16: payment and company updates are recorded once, never backwards, and never lost', { timeout: 300000 }, async (t) => {
  const reason = pgSkipReason();
  if (reason) { t.skip(reason); return; }
  let pg;
  try { pg = (await import('pg')).default; } catch { t.skip('pg module is not installed'); return; }
  const fx = await releaseFixture(pg, 'pg-mtwebhook-', 64540, { extra: [PAYMENT_SCHEMA, ACCOUNT_COLUMNS] });
  const { admin, connectAs } = fx;
  try {
    await admin.query(SQL40.slice(0, SQL40.indexOf('CREATE OR REPLACE FUNCTION')));
    const owner = await connectAs('checksops_admin');
    try {
      await owner.query(sql('workflows/sql/91_moov_onboarding.sql'));

      // ---------------------------------------------------------------- the pretend Modern Treasury
      const mt = pretendModernTreasury();
      const wallet = mt.wallet(TENANT_A, 0);
      const company = mt.party('Freedom', TENANT_A, { checksops_tenant_id: TENANT_A });
      const entity = mt.store.legal_entities.find((e) => e.id === company.legal_entity_id);
      let onRead = async () => {};
      let failReads = null;
      const client = createModernTreasuryClient({
        organizationId: 'org', apiKey: 'key', testAccountId: wallet.id, env: ENV,
        fetchImpl: async (url, init) => {
          await onRead(new URL(url).pathname);
          return failReads ? new Response('{}', { status: failReads }) : mt.fetchImpl(url, init);
        },
      });
      const order = (fields = {}) => mt.add('payment_orders', {
        ...mt.base('payment_order'), created_at: new Date().toISOString(), type: 'ach', direction: 'credit', amount: 12500, metadata: {},
        originating_account_id: wallet.id, receiving_account_id: randomUUID(), status: 'sent', ...fields,
      });
      const save = async (id, { status = 'submitted', leg = 'send_bank', environment = 'sandbox' } = {}) => (await admin.query(
        `INSERT INTO public.payment_transfers (tenant_id, environment, provider_transfer_id, status, idempotency_key, amount_cents, leg_role)
         VALUES ($1, $2, $3, $4, $5, 12500, $6) RETURNING id`, [TENANT_A, environment, id, status, randomUUID(), leg],
      )).rows[0].id;
      const row = async (id) => (await admin.query('SELECT status, failure_reason FROM public.payment_transfers WHERE id = $1', [id])).rows[0];
      const receipts = async () => Number((await admin.query('SELECT count(*) FROM public.aws_provider_webhook_receipts')).rows[0].count);

      let sequence = 0;
      const message = (data, eventName = 'updated') => {
        sequence += 1;
        const body = JSON.stringify({ event: eventName, data: { live_mode: false, sequence, ...data } });
        return { body, headers: { 'X-Signature': hmacHex(KEY, body), 'X-Webhook-ID': 'w1' } };
      };
      const about = (o, eventName) => message({ object: 'payment_order', id: o.id }, eventName);
      const receive = (event, over = {}) => handleModernTreasuryWebhook(event, {
        client, webhookKey: KEY, env: ENV,
        loadCredentials: async () => ({ host: 'localhost', username: 'checksops', password: 'x', database: 'postgres' }),
        openDatabase: () => {
          const { host, port } = admin;
          return new pg.Client({ host, port, user: 'checksops', database: 'postgres', query_timeout: 5000 });
        },
        ...over,
      });

      // Without the database function an update is not thrown away: they are asked to send it again.
      const pay = order({ status: 'completed' });
      const paid = await save(pay.id);
      const first = about(pay, 'completed');
      const early = await receive(first);
      assert.deepEqual([early.statusCode, early.error, await receipts()], [503, 'status_writer_unavailable', 0]);
      await owner.query(sql('workflows/sql/109_moov_transfer_webhook_status.sql'));

      // The same message again now works, and a third copy changes nothing.
      const done = await receive(first);
      assert.deepEqual([done.statusCode, done.applied, (await row(paid)).status, await receipts()], [200, true, 'completed', 1], JSON.stringify(done));
      const copy = await receive(first);
      assert.deepEqual([copy.statusCode, copy.duplicate, await receipts()], [200, true, 1]);

      // They send several messages for one payment. Another "completed" is accepted and changes nothing.
      const more = await receive(about(pay, 'updated'));
      assert.deepEqual([more.statusCode, more.applied, more.skipped], [200, false, 'unchanged']);

      // The bank sends it back: a "return" message that names the payment.
      Object.assign(pay, { status: 'returned', current_return: { code: 'R01', reason: 'Insufficient funds' } });
      const bounced = await receive(message({ object: 'return', id: randomUUID(), returnable_type: 'payment_order', returnable_id: pay.id }, 'created'));
      assert.equal(bounced.applied, true, JSON.stringify(bounced));
      assert.deepEqual(await row(paid), { status: 'returned', failure_reason: 'ACH return R01: Insufficient funds' });
      // An old answer afterwards cannot undo it.
      pay.status = 'completed'; pay.current_return = null;
      assert.equal((await receive(about(pay, 'completed'))).skipped, 'stale');
      assert.equal((await row(paid)).status, 'returned');

      // Two messages at once: the second waits, then reads the newer truth.
      const race = order();
      const raced = await save(race.id);
      let reads = 0;
      onRead = async (path) => {
        if (!path.endsWith(race.id)) return;
        reads += 1;
        if (reads === 1) {
          await new Promise((r) => { setTimeout(r, 300); });
          assert.equal(reads, 1, 'the second message waits for the first');
          race.status = 'completed';
        }
      };
      const both = await Promise.all([receive(about(race, 'sent')), receive(about(race, 'completed'))]);
      onRead = async () => {};
      assert.deepEqual(both.map((r) => r.statusCode), [200, 200]);
      assert.equal((await row(raced)).status, 'completed');

      // A message that beats our own save is asked for again; an old payment that is not ours is set aside.
      const quick = order({ status: 'completed' });
      const quickMessage = about(quick);
      const before = await receipts();
      const tooSoon = await receive(quickMessage);
      assert.deepEqual([tooSoon.statusCode, tooSoon.error, await receipts()], [503, 'payment_not_saved_yet', before]);
      const quickRow = await save(quick.id);
      assert.equal((await receive(quickMessage)).applied, true);
      assert.equal((await row(quickRow)).status, 'completed');
      const stranger = order({ status: 'completed', created_at: new Date(Date.now() - 10 * 60_000).toISOString() });
      const setAside = await receive(about(stranger));
      assert.deepEqual([setAside.statusCode, setAside.skipped], [200, 'unknown_payment']);

      // Still on its way: nothing to record yet, and no reason to ask again.
      const moving = await receive(about(order()));
      assert.deepEqual([moving.statusCode, moving.applied], [200, false]);

      // A real-money row with the same id is never touched.
      const live = order({ status: 'completed', created_at: '2026-01-01T00:00:00Z' });
      const liveRow = await save(live.id, { environment: 'production' });
      assert.equal((await receive(about(live))).skipped, 'unknown_payment');
      assert.equal((await row(liveRow)).status, 'submitted');

      // Modern Treasury down, or our key refused: nothing is kept, so it comes again.
      const later = order({ status: 'completed' });
      await save(later.id);
      const kept = await receipts();
      for (const status of [500, 429, 401]) {
        failReads = status;
        const failed = await receive(about(later));
        assert.equal(failed.statusCode, 503, String(status));
        assert.doesNotMatch(JSON.stringify(failed), /org|Basic|localhost/);
      }
      failReads = null;
      assert.equal(await receipts(), kept);

      // ---------------------------------------------------------------- a company's review result
      await admin.query(
        `INSERT INTO public.payment_provider_accounts (provider, tenant_id, environment, provider_account_id, onboarding_status)
         VALUES ('modern_treasury', $1, 'sandbox', $2, 'verification_pending')`, [TENANT_A, company.id],
      );
      const account = async () => (await admin.query(
        'SELECT onboarding_status, verification_status, disabled FROM public.payment_provider_accounts WHERE provider_account_id = $1', [company.id],
      )).rows[0];
      const review = async (status, eventName) => {
        entity.status = status;
        const result = await receive(message({ object: 'legal_entity', id: entity.id }, eventName));
        assert.deepEqual([result.statusCode, result.applied], [200, true], JSON.stringify(result));
        return account();
      };
      assert.equal((await review('pending', 'submitted')).onboarding_status, 'verification_pending');
      assert.deepEqual(await review('active', 'activated'), { onboarding_status: 'active', verification_status: 'verified', disabled: false });
      assert.equal((await review('suspended', 'suspended')).onboarding_status, 'suspended');
      // An owner of a company, or somebody we do not know.
      const nobody = await receive(message({ object: 'legal_entity', id: randomUUID() }));
      assert.deepEqual([nobody.statusCode, nobody.skipped], [200, 'no_matching_account']);

      // Nothing here ever sends money or changes anything at Modern Treasury.
      assert.ok(mt.calls.every((c) => c.method === 'GET'), JSON.stringify(mt.calls.map((c) => c.method)));
    } finally {
      await owner.end();
    }
  } finally {
    await fx.close();
  }
});
