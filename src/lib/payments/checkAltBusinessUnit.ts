/**
 * A tenant's Check Alt business unit (busUnitId, busUnitName), shown and set by the platform owner on
 * Platform Admin -> Tenant -> Integrations -> Register Tenant Account with CheckAlt.
 *
 * Owner 2026-12-04: "Under each individual tenant go to integrations and add areas for FI Key, busUnitID,
 * busUnitName." Check Alt then asked for every tenant to be registered with the owner's own ssoKey and the platform
 * FI key. Owner 2026-12-05 then gave each tenant its own FI key, set on the same card (checkAltTenantFiKey.ts).
 *
 * Database: SQL 179 (checkalt_tenant_accounts.bus_unit_id / bus_unit_name and the platform-owner setter
 * aws_platform_owner_set_checkalt_business_unit). Server contract (the API change is its own PR):
 *   - checkalt-verify-account { action: "status" } also returns bus_unit_id and bus_unit_name (null when unset).
 *     A server without the change omits both keys, and the card then shows a note instead of the fields.
 *   - checkalt-register-account { tenant_id, action: "set_business_unit", bus_unit_id, bus_unit_name } saves them
 *     on the tenant's existing registration and answers { success: true, bus_unit_id, bus_unit_name }. An empty value
 *     clears it. It never calls Check Alt and never changes the registration.
 * Nothing here is sent to Check Alt: which Check Alt requests take the business unit is not yet confirmed.
 *
 * Pure (no Supabase import) so tests/checkalt-business-unit-spa.test.ts can run it under node. The rules match the
 * SQL 179 setter and CHECKs.
 */

/** Must equal the action the API's checkalt-register-account handles. */
export const CHECKALT_SET_BUSINESS_UNIT_ACTION = "set_business_unit";

/** 1 to 18 digits (Check Alt's example is 207841); kept as text so a leading zero is never lost. */
export const CHECKALT_BUS_UNIT_ID_PATTERN = /^\d{1,18}$/;

export const CHECKALT_BUS_UNIT_NAME_MAX = 200;

// eslint-disable-next-line no-control-regex -- the rule is exactly "no control characters", as SQL 179's CHECK
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

export interface CheckAltBusinessUnit {
  bus_unit_id: string | null;
  bus_unit_name: string | null;
}

export interface CheckAltBusinessUnitForm {
  bus_unit_id: string;
  bus_unit_name: string;
}

/** Whether a status reply comes from a server that knows the business unit (it sends both keys, even when null). */
export function statusHasBusinessUnit(status: unknown): boolean {
  return !!status && typeof status === "object" && "bus_unit_id" in status && "bus_unit_name" in status;
}

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : typeof value === "number" && Number.isFinite(value) ? String(value) : null;

/** The stored values from a status reply (null when unset or unknown). */
export function businessUnitFromStatus(status: unknown): CheckAltBusinessUnit {
  const s = (status && typeof status === "object" ? status : {}) as Record<string, unknown>;
  return { bus_unit_id: text(s.bus_unit_id), bus_unit_name: text(s.bus_unit_name) };
}

/** The form's starting values. */
export function businessUnitForm(status: unknown): CheckAltBusinessUnitForm {
  const unit = businessUnitFromStatus(status);
  return { bus_unit_id: unit.bus_unit_id ?? "", bus_unit_name: unit.bus_unit_name ?? "" };
}

/** Field errors by key; empty when the form can be saved. An empty field is allowed: it clears the value. */
export function validateBusinessUnit(form: CheckAltBusinessUnitForm): Partial<Record<keyof CheckAltBusinessUnitForm, string>> {
  const errors: Partial<Record<keyof CheckAltBusinessUnitForm, string>> = {};
  const id = form.bus_unit_id.trim();
  const name = form.bus_unit_name.trim();
  if (id && !CHECKALT_BUS_UNIT_ID_PATTERN.test(id)) errors.bus_unit_id = "Digits only, up to 18 digits.";
  if (name.length > CHECKALT_BUS_UNIT_NAME_MAX) errors.bus_unit_name = `Up to ${CHECKALT_BUS_UNIT_NAME_MAX} characters.`;
  else if (CONTROL_CHARACTERS.test(name)) errors.bus_unit_name = "Remove tabs, line breaks and other control characters.";
  return errors;
}

/** Whether the form differs from what is stored (trimmed; empty equals unset). */
export function businessUnitChanged(form: CheckAltBusinessUnitForm, stored: CheckAltBusinessUnit): boolean {
  return (form.bus_unit_id.trim() || null) !== stored.bus_unit_id || (form.bus_unit_name.trim() || null) !== stored.bus_unit_name;
}

/** The checkalt-register-account body that saves the business unit. Empty values are sent as null (clear). */
export function buildSetBusinessUnitBody(tenantId: string, form: CheckAltBusinessUnitForm) {
  return {
    tenant_id: tenantId,
    action: CHECKALT_SET_BUSINESS_UNIT_ACTION,
    bus_unit_id: form.bus_unit_id.trim() || null,
    bus_unit_name: form.bus_unit_name.trim() || null,
  };
}
