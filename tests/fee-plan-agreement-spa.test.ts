/**
 * Platform Admin -> Tenant -> Integrations: the tenant's fee plan agreement card.
 *
 * Run: node --experimental-strip-types --test tests/fee-plan-agreement-spa.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  FEE_PLAN_AGREEMENT_FUNCTION,
  FeePlanAgreementError,
  buildCreateFeePlanAgreementBody,
  canCreateFeePlanAgreement,
  createFeePlanAgreement,
  feeAmountText,
  feePlanErrorMessage,
  isFeePlanUnavailableCode,
  loadFeePlanStatus,
  normalizeFeePlanStatus,
} from "../src/lib/payments/feePlanAgreement.ts";

const lib = readFileSync("src/lib/payments/feePlanAgreement.ts", "utf8");
const card = readFileSync("src/components/admin/TenantFeePlanAgreementCard.tsx", "utf8");
const adminTenants = readFileSync("src/pages/admin/AdminTenants.tsx", "utf8");

const PLAN = "11111111-1111-4111-8111-111111111111";

test("the function name and the request fields match the server", async () => {
  // @ts-expect-error -- untyped server module
  const server = await import("../aws/functions/api/providers/onboarding/fee-plan-agreement.mjs");
  assert.equal(FEE_PLAN_AGREEMENT_FUNCTION, server.FEE_PLAN_AGREEMENT_FUNCTION);
  const body = buildCreateFeePlanAgreementBody({ tenantId: "t1", planId: PLAN, termsAcknowledged: true });
  assert.deepEqual(body, { tenant_id: "t1", action: "create", plan_id: PLAN, terms_acknowledged: true });
  assert.ok(server.FEE_PLAN_AGREEMENT_ACTIONS.includes(body!.action));
  assert.equal(server.feePlanAgreementAction(body), "create");
  assert.equal(server.feePlanAgreementAction({ tenant_id: "t1", action: "status" }), "status");
});

test("the status reply is read through the server's own public shapes", async () => {
  // @ts-expect-error -- untyped server module
  const server = await import("../aws/functions/api/providers/onboarding/fee-plan-agreement.mjs");
  const status = normalizeFeePlanStatus({
    success: true,
    account_ready: true,
    stored: { fee_plan_code: "Standard", fee_plan_status: "assigned" },
    plans: [
      server.publicFeePlan({ planID: PLAN, name: "Standard", description: "Base", monthlyPlatformFee: { currency: "usd", valueDecimal: "25.00" } }),
      server.publicFeePlan({ name: "No id" }),
    ],
    agreements: [server.publicFeePlanAgreement({ agreementID: "a1", planID: PLAN, name: "Standard", status: "active", acceptedOn: "2026-12-01T00:00:00Z" })],
  });
  assert.equal(status.account_ready, true);
  assert.deepEqual(status.stored, { fee_plan_code: "Standard", fee_plan_status: "assigned" });
  assert.deepEqual(status.plans, [
    { plan_id: PLAN, name: "Standard", description: "Base", monthly_platform_fee: "USD 25.00", minimum_commitment: null },
  ]);
  assert.equal(status.agreements[0].agreement_id, "a1");
  assert.equal(status.agreements[0].status, "active");
  assert.equal(status.agreements[0].accepted_on, "2026-12-01T00:00:00Z");
});

test("a partial or empty reply never crashes and fails closed", () => {
  for (const raw of [null, undefined, "x", {}, { plans: "x", agreements: [null, 3] }]) {
    const s = normalizeFeePlanStatus(raw);
    assert.equal(s.account_ready, false);
    assert.deepEqual(s.plans, []);
    assert.deepEqual(s.agreements, []);
    assert.equal(canCreateFeePlanAgreement(s), false);
  }
  assert.equal(normalizeFeePlanStatus({ account_ready: "true" }).account_ready, false);
  assert.equal(feeAmountText({ currency: "USD" }), null);
  assert.equal(feeAmountText("25"), null);
  assert.equal(feeAmountText({ valueDecimal: "1.50" }), "1.50");
});

test("create is offered only with an account, a plan to choose and no agreement yet", () => {
  const base = { account_ready: true, stored: null, plans: [{ plan_id: PLAN }], agreements: [] };
  assert.equal(canCreateFeePlanAgreement(normalizeFeePlanStatus(base)), true);
  assert.equal(canCreateFeePlanAgreement(normalizeFeePlanStatus({ ...base, account_ready: false })), false);
  assert.equal(canCreateFeePlanAgreement(normalizeFeePlanStatus({ ...base, plans: [] })), false);
  assert.equal(canCreateFeePlanAgreement(normalizeFeePlanStatus({ ...base, agreements: [{ plan_id: PLAN }] })), false);
  assert.equal(canCreateFeePlanAgreement(null), false);
});

test("nothing is sent until a plan is chosen and the terms box is ticked", async () => {
  const calls: unknown[] = [];
  const send = async (body: Record<string, unknown>) => {
    calls.push(body);
    return { data: { success: true, created: true, already_exists: false, agreement: { agreement_id: "a1", plan_id: PLAN, name: "Standard" } }, error: null };
  };
  assert.equal(buildCreateFeePlanAgreementBody({ tenantId: "t1", planId: PLAN, termsAcknowledged: false }), null);
  assert.equal(buildCreateFeePlanAgreementBody({ tenantId: "t1", planId: " ", termsAcknowledged: true }), null);
  assert.equal(buildCreateFeePlanAgreementBody({ tenantId: "", planId: PLAN, termsAcknowledged: true }), null);
  await assert.rejects(
    createFeePlanAgreement({ tenantId: "t1", planId: PLAN, termsAcknowledged: false, send }),
    (e: unknown) => e instanceof FeePlanAgreementError && e.code === "terms_acknowledgement_required",
  );
  await assert.rejects(
    createFeePlanAgreement({ tenantId: "t1", planId: "", termsAcknowledged: true, send }),
    (e: unknown) => e instanceof FeePlanAgreementError && e.code === "invalid_uuid",
  );
  assert.deepEqual(calls, []);

  const result = await createFeePlanAgreement({ tenantId: "t1", planId: PLAN, termsAcknowledged: true, send });
  assert.deepEqual(calls, [{ tenant_id: "t1", action: "create", plan_id: PLAN, terms_acknowledged: true }]);
  assert.equal(result.created, true);
  assert.equal(result.already_exists, false);
  assert.equal(result.agreement.name, "Standard");
});

test("status sends only the tenant id and the read-only action", async () => {
  const calls: unknown[] = [];
  const status = await loadFeePlanStatus({
    tenantId: "t1",
    send: async (body) => {
      calls.push(body);
      return { data: { success: true, account_ready: false, stored: null, plans: [], agreements: [] }, error: null };
    },
  });
  assert.deepEqual(calls, [{ tenant_id: "t1", action: "status" }]);
  assert.equal(status.account_ready, false);
});

test("a refusal keeps the server's code and shows a reviewed sentence, never raw provider text", async () => {
  const refuse = (body: unknown) => async () => ({ data: null, error: { context: { body } } });
  await assert.rejects(
    loadFeePlanStatus({ tenantId: "t1", send: refuse({ success: false, error: "platform_owner_required" }) }),
    (e: unknown) => e instanceof FeePlanAgreementError && e.code === "platform_owner_required" && /platform owner/.test(e.message),
  );
  await assert.rejects(
    createFeePlanAgreement({ tenantId: "t1", planId: PLAN, termsAcknowledged: true, send: refuse({ success: false, error: "fee_plan_agreement_exists" }) }),
    (e: unknown) => e instanceof FeePlanAgreementError && e.code === "fee_plan_agreement_exists" && /already has a fee plan agreement/.test(e.message),
  );
  await assert.rejects(
    loadFeePlanStatus({ tenantId: "t1", send: refuse({ success: false, error: "moov_rejected", message: "Moov said no: acct 123" }) }),
    (e: unknown) => e instanceof FeePlanAgreementError && e.code === "moov_rejected" && e.message === "Couldn't load the fee plan.",
  );
  // An error body only readable through json(), and a reply without success: true.
  await assert.rejects(
    loadFeePlanStatus({ tenantId: "t1", send: async () => ({ data: null, error: { context: { json: async () => ({ error: "production_execution_blocked" }) } } }) }),
    (e: unknown) => e instanceof FeePlanAgreementError && isFeePlanUnavailableCode(e.code),
  );
  await assert.rejects(loadFeePlanStatus({ tenantId: "t1", send: async () => ({ data: { account_ready: true }, error: null }) }), FeePlanAgreementError);
  assert.equal(isFeePlanUnavailableCode("provider_disabled"), true);
  assert.equal(isFeePlanUnavailableCode("cross_tenant_denied"), false);
  assert.equal(feePlanErrorMessage(null, "fallback"), "fallback");
});

test("every refusal the server can answer with has a sentence here", () => {
  const server = readFileSync("aws/functions/api/providers/onboarding/fee-plan-agreement.mjs", "utf8");
  const codes = [...server.matchAll(/fail\('([a-z_]+)'/g)].map((m) => m[1]).filter((c) => c !== "unsupported_action");
  assert.ok(codes.length >= 6);
  for (const code of codes) assert.notEqual(feePlanErrorMessage(code, "fallback"), "fallback", code);
});

test("the card is on the tenant's Integrations tab, platform owner only, and never names the provider", () => {
  const tab = adminTenants.slice(adminTenants.indexOf('<TabsContent value="integrations"'));
  const region = tab.slice(0, tab.indexOf("</TabsContent>"));
  assert.match(region, /<TenantFeePlanAgreementCard key=\{`fee-plan-\$\{tenant\.id\}`\} tenantId=\{tenant\.id\} tenantName=\{tenant\.name\} \/>/);
  assert.equal(adminTenants.split("<TenantFeePlanAgreementCard").length, 2);
  // Not mounted on any tenant-facing screen.
  assert.match(card, /const canManage = isPlatformOwner\(user\?\.email\);/);
  assert.match(card, /enabled: canManage && !!tenantId/);
  assert.match(card, /if \(!canManage\) return null;/);
  assert.match(card, /supabase\.functions\.invoke\(FEE_PLAN_AGREEMENT_FUNCTION, \{ body \}\)/);
  // The button is disabled until the request can be built; the choice resets with the tenant.
  assert.match(card, /disabled=\{!createBody \|\| createMutation\.isPending\}/);
  assert.match(card, /useEffect\(\(\) => \{\s*setPlanId\(""\);\s*setTermsAcknowledged\(false\);\s*\}, \[tenantId\]\);/);
  // Text a person reads never names the payment provider.
  const visible = card.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "").replace(/^import .*$/gm, "");
  assert.doesNotMatch(visible, /moov/i);
  assert.doesNotMatch(lib.slice(lib.indexOf("const MESSAGES"), lib.indexOf("/** Reviewed sentences")), /moov/i);
  assert.doesNotMatch(lib, /^import /m);
});
