/**
 * Website step of "company type" (tenants.company_type, SQL 175: 'contractor' | 'public_adjuster').
 * Owner 2026-12-01: "For deductible build option A company settings. Platform tenant sets it. There should be a
 * drop down to select the type of company. If a company does both we will leave it as contractor so they see the
 * deductible." The platform owner picks the type in Tenant Management; the Outstanding tab's "Include deductible"
 * switch then starts off for a public adjuster company and on for a contractor, and the user's own stored choice
 * still wins. The API half is tenant-management-buttons.test.mjs.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  COMPANY_TYPE_HELP,
  COMPANY_TYPE_LABELS,
  normalizeCompanyType,
  outstandingShowDeductible,
} from '../../src/lib/companyType.ts';
import { TENANT_COMPANY_TYPES, TENANT_PROFILE_KEYS as API_PROFILE_KEYS } from '../functions/api/tenant-billing-handlers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('normalizeCompanyType: only "public_adjuster" is a public adjuster; anything else is a contractor', () => {
  assert.equal(normalizeCompanyType('public_adjuster'), 'public_adjuster');
  assert.equal(normalizeCompanyType('contractor'), 'contractor');
  for (const value of [undefined, null, '', 'Public_Adjuster', ' public_adjuster', 'public adjuster', 'attorney', 'both', 0, 1, true, {}, ['public_adjuster']]) {
    assert.equal(normalizeCompanyType(value), 'contractor', JSON.stringify(value));
  }
  // The website knows exactly the values the API accepts.
  assert.deepEqual(Object.keys(COMPANY_TYPE_LABELS), [...TENANT_COMPANY_TYPES]);
  assert.deepEqual(COMPANY_TYPE_LABELS, { contractor: 'Contractor', public_adjuster: 'Public adjuster' });
});

test('Outstanding "Include deductible": a stored choice wins; with none, on for a contractor and off for a public adjuster', () => {
  const cases = [
    // stored, company type, switch
    ['1', 'contractor', true],
    ['1', 'public_adjuster', true],
    ['0', 'contractor', false],
    ['0', 'public_adjuster', false],
    [null, 'contractor', true],
    [null, 'public_adjuster', false],
    [undefined, 'contractor', true],
    [undefined, 'public_adjuster', false],
  ];
  for (const [stored, companyType, expected] of cases) {
    assert.equal(outstandingShowDeductible(stored, companyType), expected, `${stored} x ${companyType}`);
  }
  // A value nobody wrote is not a choice: the company type decides.
  for (const junk of ['', 'true', 'false', 'on', 'off', '2']) {
    assert.equal(outstandingShowDeductible(junk, 'contractor'), true, junk);
    assert.equal(outstandingShowDeductible(junk, 'public_adjuster'), false, junk);
  }
  // An unreadable or unknown company type is a contractor: the deductible stays, as before this change.
  for (const unknown of [undefined, null, '', 'attorney']) {
    assert.equal(outstandingShowDeductible(null, unknown), true, String(unknown));
  }
});

test('the client profile keys include company_type and match the API contract', () => {
  const lib = read('src/lib/tenantProfile.ts');
  assert.match(lib, /company_type\?: "contractor" \| "public_adjuster";/);
  const keys = lib.slice(lib.indexOf('export const TENANT_PROFILE_KEYS'), lib.indexOf('];', lib.indexOf('export const TENANT_PROFILE_KEYS')));
  const client = [...keys.matchAll(/^\s+"([a-z_]+)",$/gm)].map((m) => m[1]);
  assert.ok(client.includes('company_type'));
  assert.deepEqual([...client].sort(), [...API_PROFILE_KEYS].sort());
  // On AWS the save is the platform owner's profile-update, and the server's refusal sentence is what is thrown.
  assert.match(lib, /body: \{ action: "profile-update", tenant_id: tenantId, \.\.\.profile \}/);
  assert.match(lib, /const refusal = functionRefusalMessage\(data, error, "Company details were not saved"\);\s+if \(refusal\) throw new Error\(refusal\);/);
});

test('Tenant Management, Company tab: a "Company type" dropdown with both options; only a changed value is sent', () => {
  const page = read('src/pages/admin/AdminTenants.tsx');
  const start = page.indexOf('function CompanyTab(');
  const tab = page.slice(start, page.indexOf('/* ---------------- Users Tab ---------------- */', start));
  assert.ok(start > 0 && tab.length > 0);
  assert.match(page, /company_type\?: string \| null;/);
  assert.match(tab, /const \[companyType, setCompanyType\] = useState<CompanyType>\(normalizeCompanyType\(tenant\.company_type\)\);/);
  // The dropdown follows what the server saved, like the other fields.
  assert.match(tab, /useEffect\(\(\) => \{[\s\S]*?setCompanyType\(normalizeCompanyType\(tenant\.company_type\)\);[\s\S]*?\}, \[tenant\]\);/);
  assert.match(tab, /<Label htmlFor="tenant-company-type">Company type<\/Label>/);
  assert.match(tab, /<Select value=\{companyType\} onValueChange=\{\(value\) => setCompanyType\(normalizeCompanyType\(value\)\)\}>/);
  const items = [...tab.slice(tab.indexOf('id="tenant-company-type"')).matchAll(/<SelectItem value="([a-z_]+)">\{COMPANY_TYPE_LABELS\.([a-z_]+)\}<\/SelectItem>/g)]
    .map((m) => [m[1], m[2]]);
  assert.deepEqual(items, [['contractor', 'contractor'], ['public_adjuster', 'public_adjuster']]);
  assert.match(tab, /<p className="text-xs text-muted-foreground">\{COMPANY_TYPE_HELP\}<\/p>/);
  assert.equal(COMPANY_TYPE_HELP, 'Public adjusters do not collect the deductible, so it is left out of Outstanding by default. If a company does both, leave it as Contractor.');
  // Changed-only: an untouched tenant (no value, or an unknown one, shows as Contractor) sends nothing.
  assert.match(tab, /if \(companyType !== normalizeCompanyType\(tenant\.company_type\)\) patch\.company_type = companyType;/);
  assert.equal((tab.match(/patch\.company_type/g) || []).length, 1);
  // A refusal ("Company type has an invalid value.") reaches the owner through the shared save toast.
  assert.match(page, /toast\(\{ title: "Save failed", description: e instanceof Error \? e\.message : "Company details were not saved", variant: "destructive" \}\);/);
  // The platform owner's page only.
  assert.match(page, /setAuthorized\(isPlatformOwner\(email, userId\)\)/);
});

test('the signed-in company reads its own tenants row, never tenants_public, and fails open to contractor', () => {
  const hook = read('src/lib/tenantCompanyType.ts');
  assert.match(hook, /\.from\("tenants"\)\s+\.select\("id, company_type" as never\)\s+\.in\("id", ids\);/);
  assert.equal((hook.match(/\.from\(/g) || []).length, 1);
  assert.doesNotMatch(hook, /from\("tenants_public"\)/);
  assert.match(hook, /if \(error\) return out;/);
  assert.match(hook, /out\.set\(row\.id, normalizeCompanyType\(row\.company_type\)\);/);
  assert.match(hook, /queryKey: \["tenant-company-type", tenantId\]/);
  assert.match(hook, /\.get\(tenantId as string\) \?\? "contractor"/);
  assert.match(hook, /companyType: query\.data \?\? \("contractor" as CompanyType\), isLoading: query\.isLoading/);
  // Read only: the website never writes the company type outside the platform owner's profile-update.
  assert.doesNotMatch(hook, /\.update\(|\.upsert\(|\.insert\(|functions\.invoke/);
});

test('Outstanding panel: the company type sets the default, the user\'s choice is stored only when the switch is moved', () => {
  const panel = read('src/components/checks/OutstandingClaimsPanel.tsx');
  assert.match(panel, /import \{ outstandingShowDeductible \} from "@\/lib\/companyType";/);
  assert.match(panel, /import \{ useTenantCompanyType \} from "@\/lib\/tenantCompanyType";/);
  assert.match(panel, /const \{ companyType, isLoading: companyTypeLoading \} = useTenantCompanyType\(tenantId\);/);
  assert.match(panel, /const showDeductible = outstandingShowDeductible\(storedDeductible, companyType\);/);
  // No flash: with no stored choice the list waits for the company type; a stored choice does not wait.
  assert.match(panel, /const deductibleDefaultPending = companyTypeLoading && storedDeductible !== "1" && storedDeductible !== "0";/);
  assert.match(panel, /const isLoading = claimsLoading \|\| deductibleDefaultPending;/);
  // The switch is not shown in a position it may leave a moment later.
  assert.match(panel, /<div className=\{`flex items-center gap-2\$\{deductibleDefaultPending \? " invisible" : ""\}`\}>\s+<Switch id="outstanding-show-deductible"/);
  // localStorage is written in exactly one place, the switch handler.
  assert.equal((panel.match(/localStorage\.setItem\(/g) || []).length, 1);
  const handler = panel.slice(panel.indexOf('const changeShowDeductible = useCallback('), panel.indexOf('}, [deductibleKey]);', panel.indexOf('const changeShowDeductible = useCallback(')));
  assert.match(handler, /setStoredDeductible\(next \? "1" : "0"\);/);
  assert.match(handler, /window\.localStorage\.setItem\(deductibleKey, next \? "1" : "0"\)/);
  // The effective value (not the stored one) feeds the rows, the switch and the export.
  assert.match(panel, /applyDeductibleChoice\(data\?\.rows \?\? \[\], showDeductible\)/);
  assert.match(panel, /checked=\{showDeductible\}/);
  assert.match(panel, /displayName: displayCase,\s+showDeductible,/);
  // The Claim Ledger card follows the same choice (claim-ledger-outstanding-company-type.test.mjs) and never writes it.
  assert.doesNotMatch(read('src/components/payments/ClaimLedgerCard.tsx'), /localStorage\.setItem\(/);
});
