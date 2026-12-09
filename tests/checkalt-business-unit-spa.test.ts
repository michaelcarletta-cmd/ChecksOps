/**
 * Platform Admin -> Tenant -> Integrations: the tenant's Check Alt business unit (busUnitId, busUnitName), SQL 179.
 *
 * Run: node --experimental-strip-types --test tests/checkalt-business-unit-spa.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  CHECKALT_SET_BUSINESS_UNIT_ACTION,
  buildSetBusinessUnitBody,
  businessUnitChanged,
  businessUnitForm,
  businessUnitFromStatus,
  statusHasBusinessUnit,
  validateBusinessUnit,
} from "../src/lib/payments/checkAltBusinessUnit.ts";

const card = readFileSync("src/components/settings/CheckAltTenantAccountCard.tsx", "utf8");
const sql179 = readFileSync("aws/workflows/sql/179_checkalt_tenant_business_unit.sql", "utf8");

test("a server without the business unit is told apart from one with it unset", () => {
  assert.equal(statusHasBusinessUnit({ registered: true, sso_user_id: "owner" }), false);
  assert.equal(statusHasBusinessUnit({ registered: true, bus_unit_id: null, bus_unit_name: null }), true);
  assert.equal(statusHasBusinessUnit(null), false);
  assert.equal(statusHasBusinessUnit(undefined), false);
});

test("stored values and the form read the status reply", () => {
  assert.deepEqual(businessUnitFromStatus({ bus_unit_id: "207841", bus_unit_name: "Freedom" }), { bus_unit_id: "207841", bus_unit_name: "Freedom" });
  assert.deepEqual(businessUnitFromStatus({ bus_unit_id: 207841, bus_unit_name: " " }), { bus_unit_id: "207841", bus_unit_name: null });
  assert.deepEqual(businessUnitFromStatus({}), { bus_unit_id: null, bus_unit_name: null });
  assert.deepEqual(businessUnitForm({ bus_unit_id: null, bus_unit_name: "Freedom" }), { bus_unit_id: "", bus_unit_name: "Freedom" });
  assert.deepEqual(businessUnitForm(null), { bus_unit_id: "", bus_unit_name: "" });
});

test("validation matches SQL 179: digits up to 18, a name up to 200 characters with no control characters; empty clears", () => {
  assert.deepEqual(validateBusinessUnit({ bus_unit_id: "207841", bus_unit_name: "Freedom Adjustment" }), {});
  assert.deepEqual(validateBusinessUnit({ bus_unit_id: "", bus_unit_name: "" }), {});
  assert.deepEqual(validateBusinessUnit({ bus_unit_id: " 0012 ", bus_unit_name: "  padded  " }), {});
  assert.deepEqual(validateBusinessUnit({ bus_unit_id: "123456789012345678", bus_unit_name: "x".repeat(200) }), {});
  for (const id of ["20784A", "-5", "1.5", "1234567890123456789", "207 841"]) {
    assert.ok(validateBusinessUnit({ bus_unit_id: id, bus_unit_name: "" }).bus_unit_id, id);
  }
  assert.ok(validateBusinessUnit({ bus_unit_id: "", bus_unit_name: "x".repeat(201) }).bus_unit_name);
  assert.ok(validateBusinessUnit({ bus_unit_id: "", bus_unit_name: "a\tb" }).bus_unit_name);
  assert.ok(validateBusinessUnit({ bus_unit_id: "", bus_unit_name: "a\u007fb" }).bus_unit_name);
  // The same limits as the database.
  assert.match(sql179, /bus_unit_id ~ '\^\[0-9\]\{1,18\}\$'/);
  assert.match(sql179, /char_length\(bus_unit_name\) BETWEEN 1 AND 200/);
});

test("the save body: the agreed action, trimmed values, empty sent as null to clear", () => {
  assert.equal(CHECKALT_SET_BUSINESS_UNIT_ACTION, "set_business_unit");
  assert.deepEqual(buildSetBusinessUnitBody("t-1", { bus_unit_id: " 207841 ", bus_unit_name: " Freedom " }), {
    tenant_id: "t-1", action: "set_business_unit", bus_unit_id: "207841", bus_unit_name: "Freedom",
  });
  assert.deepEqual(buildSetBusinessUnitBody("t-1", { bus_unit_id: "", bus_unit_name: "  " }), {
    tenant_id: "t-1", action: "set_business_unit", bus_unit_id: null, bus_unit_name: null,
  });
  // No registration field rides along, and no FI key.
  const body = buildSetBusinessUnitBody("t-1", { bus_unit_id: "1", bus_unit_name: "x" });
  assert.deepEqual(Object.keys(body).sort(), ["action", "bus_unit_id", "bus_unit_name", "tenant_id"]);
});

test("Save is offered only for a change", () => {
  const stored = { bus_unit_id: "207841", bus_unit_name: "Freedom" };
  assert.equal(businessUnitChanged({ bus_unit_id: "207841", bus_unit_name: "Freedom" }, stored), false);
  assert.equal(businessUnitChanged({ bus_unit_id: " 207841 ", bus_unit_name: "Freedom " }, stored), false);
  assert.equal(businessUnitChanged({ bus_unit_id: "207842", bus_unit_name: "Freedom" }, stored), true);
  assert.equal(businessUnitChanged({ bus_unit_id: "", bus_unit_name: "Freedom" }, stored), true);
  assert.equal(businessUnitChanged({ bus_unit_id: "", bus_unit_name: "" }, { bus_unit_id: null, bus_unit_name: null }), false);
});

test("the card: two fields with their own ids, saved through checkalt-register-account, only once registered", () => {
  assert.match(card, /id="bus_unit_id"/);
  assert.match(card, /id="bus_unit_name"/);
  assert.match(card, /Business unit ID \(busUnitId\)/);
  assert.match(card, /Business unit name \(busUnitName\)/);
  assert.match(card, /invokeCheckAlt\("checkalt-register-account", buildSetBusinessUnitBody\(tenantId, busUnit\)\)/);
  assert.match(card, /&& registered\s*\n\s*&& businessUnitSupported/);
  assert.match(card, /disabled=\{!registered\}/);
  // A server without the change: a note, not fields that would fail.
  assert.match(card, /!businessUnitSupported && !statusError/);
  // The per-tenant FI key has its own id (tenant_fi_key); no platform fi_key or business_unit field, no table read.
  assert.equal(/id="fi_key"/.test(card), false);
  assert.equal(/id="business_unit"/.test(card), false);
  assert.equal(/from\("checkalt_tenant_accounts"\)/.test(card), false);
});
