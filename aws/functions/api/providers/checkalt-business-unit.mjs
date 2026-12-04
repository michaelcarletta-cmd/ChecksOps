/**
 * A tenant's Check Alt business unit (busUnitId, busUnitName), set by the platform owner on Platform Admin -> Tenant ->
 * Integrations (src/components/settings/CheckAltTenantAccountCard.tsx, src/lib/payments/checkAltBusinessUnit.ts).
 *
 * Owner 2026-12-04: "Under each individual tenant go to integrations and add areas for FI Key, busUnitID,
 * busUnitName." Check Alt asked for every tenant to be registered with the owner's own ssoKey and the platform FI key,
 * so only the business unit is per tenant.
 *
 *   checkalt-register-account { tenant_id, action: "set_business_unit", bus_unit_id, bus_unit_name }
 *     production: public.aws_platform_owner_set_checkalt_business_unit(uuid, jsonb) (SQL 179) on the tenant's
 *                 checkalt_tenant_accounts row; staging: the tenant's isolated UAT row in aws_provider_sandbox_objects.
 *   checkalt-verify-account { action: "status" } also returns bus_unit_id and bus_unit_name (null when unset), in
 *     production only once SQL 179's setter exists, so a website that asks before then shows a note, not fields.
 *
 * Saving never calls Check Alt and never changes the registration. Nothing sends the business unit to Check Alt:
 * which Check Alt requests take it is not yet confirmed. The rules are SQL 179's (its setter and CHECKs).
 */

export const CHECKALT_SET_BUSINESS_UNIT_ACTION = 'set_business_unit';

/** SQL 179's setter, as to_regprocedure reads it. */
export const CHECKALT_BUSINESS_UNIT_SETTER = 'public.aws_platform_owner_set_checkalt_business_unit(uuid, jsonb)';

const ID_RE = /^[0-9]{1,18}$/;
const NAME_MAX = 200;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

export const BUSINESS_UNIT_MESSAGES = Object.freeze({
  bus_unit_id: 'The business unit ID must be digits only, up to 18 digits.',
  bus_unit_name: 'The business unit name must be up to 200 characters, with no tabs, line breaks or other control characters.',
  missing: 'Enter a business unit ID or name to save.',
});

/**
 * The values to save from a request body. A key that is absent stays as it is; null or an empty string clears it.
 * Returns { values } (only the keys sent) or { field, message } for the first invalid one.
 */
export function parseBusinessUnitBody(body = {}) {
  const values = {};
  if (Object.hasOwn(body, 'bus_unit_id')) {
    const raw = body.bus_unit_id;
    if (raw === null || (typeof raw === 'string' && raw.trim() === '')) values.bus_unit_id = null;
    else if (typeof raw === 'string' && ID_RE.test(raw.trim())) values.bus_unit_id = raw.trim();
    else if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) values.bus_unit_id = String(raw);
    else return { field: 'bus_unit_id', message: BUSINESS_UNIT_MESSAGES.bus_unit_id };
  }
  if (Object.hasOwn(body, 'bus_unit_name')) {
    const raw = body.bus_unit_name;
    if (raw === null || (typeof raw === 'string' && raw.trim() === '')) values.bus_unit_name = null;
    else if (typeof raw === 'string' && raw.trim().length <= NAME_MAX && !CONTROL_RE.test(raw.trim())) values.bus_unit_name = raw.trim();
    else return { field: 'bus_unit_name', message: BUSINESS_UNIT_MESSAGES.bus_unit_name };
  }
  if (Object.keys(values).length === 0) return { field: 'bus_unit_id', message: BUSINESS_UNIT_MESSAGES.missing };
  return { values };
}

/** The two values as the status reply carries them (null when unset). */
export const businessUnitOf = (source) => ({
  bus_unit_id: typeof source?.bus_unit_id === 'string' && source.bus_unit_id ? source.bus_unit_id : null,
  bus_unit_name: typeof source?.bus_unit_name === 'string' && source.bus_unit_name ? source.bus_unit_name : null,
});
