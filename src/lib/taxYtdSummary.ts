import { parseIssueDate } from "./issueDate.ts";
import { payrollTaxPayments, payrollVendorTaxPayments, type PayrollRun } from "./payments/payrollRows.ts";
import { recipientNameKey } from "./payments/activeStakeholders.ts";
import { NON_COMPANY_TYPES, defaultPartnerType, type PartnerTypeLookup } from "./payments/recipientType.ts";
import type { PartnerTaxPayment, VendorTaxPayment } from "./payments/transferFinanceRows.ts";
/**
 * Non-sensitive year-to-date payment reporting helpers.
 * Must never include TIN, EIN, SSN, or other tax-identifier values.
 */

export const LEGACY_INFORMATIONAL_THRESHOLD = 600;

export const MONTH_LABELS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;

export const ACCOUNT_TYPE_LABELS: Record<string, string> = {
  operating: "Operating",
  vendor: "Vendor",
  subcontractor: "Subcontractor",
  overhead: "Overhead",
  insured: "Insured",
  contractor: "Contractor",
  supplier: "Supplier",
  sales_rep: "Sales Rep",
  appraisal: "Appraisal",
  adjuster: "Adjuster",
  vendor_org: "Vendor (ChecksOps)",
  other: "Other",
};

/**
 * A vendor organization paid to its ChecksOps wallet (owner, 2026-11-13: "Include vendors in the 1099
 * reports"): one row per vendor, keyed vendor:<vendor_tenant_id>, from check-bound vendor sends and
 * vendor payroll runs. It has no bank account (no last 4) and no TIN in ChecksOps unless this
 * organization enters one under "Tax info"; both show as missing, never guessed.
 */
export const VENDOR_ORG_TYPE = "vendor_org";
export const VENDOR_ORG_DETAIL = "Vendor · ChecksOps Wallet";
/** The CSV's "Account (last 4)" for a vendor: there is no bank account to show. */
export const VENDOR_ACCOUNT_MISSING = "Missing: no bank account (ChecksOps Wallet)";
export const vendorRecipientRowKey = (vendorTenantId: string) => `vendor:${String(vendorTenantId).toLowerCase()}`;

/**
 * A partner organization paid to its ChecksOps wallet (owner, 2026-12-06: "Tax / 1099 I want partner
 * payments to appear on it"): one row per partner, keyed partner:<partner_tenant_id>, from check-bound
 * partner sends. Like a vendor it has no bank account (no last 4) and no TIN unless this organization
 * enters one under "Tax info". Its type is its company's (recipientType.ts), and the company's payments
 * made outside ChecksOps are in the same row, so its total is one number (owner 2026-12-28).
 */
export const PARTNER_ORG_DETAIL = "ChecksOps Wallet";
export const PARTNER_AND_OUTSIDE_DETAIL = "ChecksOps Wallet and outside payments";
export const partnerRecipientRowKey = (partnerTenantId: string) => `partner:${String(partnerTenantId).toLowerCase()}`;

/** Legacy informational categories only — not a filing determination. */
export const LEGACY_INFORMATIONAL_1099_TYPES = [
  "subcontractor",
  "vendor",
  "vendor_org",
  "contractor",
  "supplier",
  "sales_rep",
  "appraisal",
  "adjuster",
  "other",
];

export type RecipientRow = {
  id: string;
  nickname: string;
  custname: string;
  account_type: string;
  chk_acct: string;
  total: number;
  payment_count: number;
  requires_1099: boolean;
  needs_1099: boolean;
  monthly: number[];
  /** Paid to a ChecksOps wallet with no bank account on file: no last 4, and custname is a description. */
  wallet_org: boolean;
  /** Every key tax info for this recipient may be saved under: its own, then those of rows merged into it. */
  profile_keys: string[];
};

/**
 * The key a row's tax info is read from and saved to: the first of its keys with a TIN on file, else
 * the first with a profile, else the row's own. Info saved before two rows were merged stays attached.
 */
export function taxProfileKey(
  row: Pick<RecipientRow, "id" | "profile_keys">,
  profiles: Record<string, { tin_on_file?: boolean | null } | undefined>,
): string {
  return row.profile_keys.find((k) => profiles[k]?.tin_on_file) ?? row.profile_keys.find((k) => profiles[k]) ?? row.id;
}

type SplitPayment = {
  settled_at?: string | null;
  created_at?: string | null;
  amount?: number | string | null;
  recipient_name?: string | null;
  recipient_type?: string | null;
  stakeholder_accounts?: {
    id?: string;
    nickname?: string | null;
    custname?: string | null;
    account_type?: string | null;
    chk_acct?: string | null;
  } | null;
};

type CashPayment = {
  payment_date?: string | null;
  amount?: number | string | null;
  payee_name?: string | null;
  stakeholder_accounts?: SplitPayment["stakeholder_accounts"];
};

export function aggregateRecipientRows({
  payments = [],
  cashPayments = [],
  payrollRuns = [],
  vendorPayments = [],
  partnerPayments = [],
  partnerType = defaultPartnerType,
  year,
  threshold = LEGACY_INFORMATIONAL_THRESHOLD,
}: {
  payments?: SplitPayment[];
  cashPayments?: CashPayment[];
  /**
   * payroll_runs rows; only paid runs count, keyed acct:<stakeholder_account_id>, or
   * vendor:<vendor_tenant_id> for a payment to a vendor payee (SQL 165).
   */
  payrollRuns?: PayrollRun[];
  /** Check-bound sends to vendor payees (vendorSendTaxPayments), keyed vendor:<vendor_tenant_id>. */
  vendorPayments?: VendorTaxPayment[];
  /** Check-bound sends to partner organizations (partnerSendTaxPayments), keyed partner:<partner_tenant_id>. */
  partnerPayments?: PartnerTaxPayment[];
  /** The type of a partner's company (usePartnerType). */
  partnerType?: PartnerTypeLookup;
  year: number;
  threshold?: number;
}): RecipientRow[] {
  const map: Record<string, RecipientRow> = {};

  const upsert = (key: string, base: Partial<RecipientRow>, amount: number, monthIdx: number) => {
    if (!map[key]) {
      const accountType = base.account_type ?? "other";
      map[key] = {
        id: key,
        nickname: base.nickname ?? "—",
        custname: base.custname ?? "",
        account_type: accountType,
        chk_acct: base.chk_acct ?? "",
        total: 0,
        payment_count: 0,
        requires_1099: LEGACY_INFORMATIONAL_1099_TYPES.includes(accountType),
        needs_1099: false,
        monthly: Array(12).fill(0),
        wallet_org: base.wallet_org ?? false,
        profile_keys: [key],
      };
    }
    map[key].total += amount;
    map[key].payment_count += 1;
    map[key].monthly[monthIdx] += amount;
  };

  for (const p of [...payments, ...payrollTaxPayments(payrollRuns)] as SplitPayment[]) {
    const acct = p.stakeholder_accounts;
    const dateStr = p.settled_at ?? p.created_at;
    if (!dateStr) continue;
    const d = new Date(dateStr);
    if (d.getFullYear() !== year) continue;
    const m = d.getMonth();
    const amount = Number(p.amount ?? 0);
    if (acct?.id) {
      upsert(`acct:${acct.id}`, {
        nickname: acct.nickname ?? undefined,
        custname: acct.custname ?? undefined,
        account_type: acct.account_type ?? undefined,
        chk_acct: acct.chk_acct ?? undefined,
      }, amount, m);
    } else if (p.recipient_name) {
      const t = p.recipient_type ?? "other";
      upsert(`ext:${t}|${p.recipient_name.toLowerCase()}`, {
        nickname: p.recipient_name,
        custname: "External check",
        account_type: t,
        chk_acct: "",
      }, amount, m);
    }
  }

  for (const p of cashPayments) {
    const acct = p.stakeholder_accounts;
    if (!p.payment_date) continue;
    const d = parseIssueDate(p.payment_date);
    if (!d || d.getFullYear() !== year) continue;
    const m = d.getMonth();
    const amount = Number(p.amount ?? 0);
    if (acct?.id) {
      upsert(`acct:${acct.id}`, {
        nickname: acct.nickname ?? undefined,
        custname: acct.custname ?? undefined,
        account_type: acct.account_type ?? undefined,
        chk_acct: acct.chk_acct ?? undefined,
      }, amount, m);
    } else if (p.payee_name) {
      upsert(`cash:${p.payee_name.toLowerCase()}`, {
        nickname: p.payee_name,
        custname: "Cash job payee",
        account_type: "other",
        chk_acct: "",
      }, amount, m);
    }
  }

  // Vendor organizations: check-bound sends and payroll runs to the same vendor share one row.
  for (const p of [...vendorPayments, ...payrollVendorTaxPayments(payrollRuns)]) {
    if (!p.vendor_tenant_id || !p.at) continue;
    const d = new Date(p.at);
    if (!Number.isFinite(d.getTime()) || d.getFullYear() !== year) continue;
    const key = vendorRecipientRowKey(p.vendor_tenant_id);
    upsert(key, {
      nickname: p.vendor_name ?? "Vendor",
      custname: VENDOR_ORG_DETAIL,
      account_type: VENDOR_ORG_TYPE,
      wallet_org: true,
      chk_acct: "",
    }, Number(p.amount ?? 0), d.getMonth());
    // A later payment that knows the name fills in a row started without one.
    if (map[key].nickname === "Vendor" && p.vendor_name) map[key].nickname = p.vendor_name;
  }

  // Partner organizations (owner 2026-12-06): one row per partner.
  for (const p of partnerPayments) {
    if (!p.partner_tenant_id || !p.at) continue;
    const d = new Date(p.at);
    if (!Number.isFinite(d.getTime()) || d.getFullYear() !== year) continue;
    const key = partnerRecipientRowKey(p.partner_tenant_id);
    upsert(key, {
      nickname: p.partner_name ?? "Partner",
      custname: PARTNER_ORG_DETAIL,
      wallet_org: true,
      chk_acct: "",
    }, Number(p.amount ?? 0), d.getMonth());
    if (map[key].nickname === "Partner" && p.partner_name) map[key].nickname = p.partner_name;
  }
  mergePartnerRows(map, partnerType);

  for (const r of Object.values(map)) {
    r.needs_1099 = r.requires_1099 && r.total >= threshold;
  }

  return Object.values(map).sort((a, b) => b.total - a.total);
}

/**
 * Gives each partner row its company's type and adds the company's outside payments (recorded splits,
 * payroll and cash job payments under the same recipientNameKey) to it. Vendor rows, homeowners and the
 * tenant's own accounts are never merged. When two partners share a name there is no telling whose the
 * outside payments are, so those stay in their own rows.
 */
function mergePartnerRows(map: Record<string, RecipientRow>, partnerType: PartnerTypeLookup) {
  const partners = Object.values(map).filter((r) => r.id.startsWith("partner:"));
  const partnersByName = new Map<string, number>();
  const nameKey = (r: RecipientRow) => recipientNameKey(r.nickname === "—" ? r.custname : r.nickname);
  for (const p of partners) partnersByName.set(nameKey(p), (partnersByName.get(nameKey(p)) ?? 0) + 1);

  for (const p of partners) {
    p.account_type = partnerType(p.nickname);
    p.requires_1099 = LEGACY_INFORMATIONAL_1099_TYPES.includes(p.account_type);
    const key = nameKey(p);
    // "Partner" is the placeholder for an unknown name, not a company to match.
    if (!key || p.nickname === "Partner" || partnersByName.get(key) !== 1) continue;
    for (const r of Object.values(map)) {
      if (!/^(acct|ext|cash):/.test(r.id) || NON_COMPANY_TYPES.has(r.account_type) || nameKey(r) !== key) continue;
      p.total += r.total;
      p.payment_count += r.payment_count;
      p.monthly = p.monthly.map((v, i) => v + r.monthly[i]);
      p.profile_keys.push(r.id);
      if (r.chk_acct && !p.chk_acct) {
        // A bank account is on file: show it and its holder, as the account's own row did.
        p.chk_acct = r.chk_acct;
        p.custname = r.custname;
        p.wallet_org = false;
      } else if (p.wallet_org) {
        p.custname = PARTNER_AND_OUTSIDE_DETAIL;
      }
      delete map[r.id];
    }
  }
}

export function maskAccountLast4(chkAcct: string | null | undefined): string {
  if (!chkAcct) return "";
  return `••••${String(chkAcct).slice(-4)}`;
}

export function buildPaymentReportingCsv({
  year,
  recipients,
  monthlyTotals,
  totalPaid,
}: {
  year: number;
  recipients: RecipientRow[];
  monthlyTotals: number[];
  totalPaid: number;
}): string {
  const headers = [
    "Recipient",
    "Account Holder Name",
    "Type",
    "Account (last 4)",
    ...MONTH_LABELS.map((m) => `${m} ${year}`),
    `Total ${year}`,
    "Payment Count",
    "Legacy informational $600 flag (not a filing determination)",
  ];
  const rows = recipients.map((r) => [
    r.nickname,
    r.custname,
    ACCOUNT_TYPE_LABELS[r.account_type] ?? r.account_type,
    r.wallet_org ? VENDOR_ACCOUNT_MISSING : maskAccountLast4(r.chk_acct),
    ...r.monthly.map((v) => v.toFixed(2)),
    r.total.toFixed(2),
    r.payment_count,
    r.needs_1099 ? "YES" : "No",
  ]);
  const totalsRow = [
    "TOTAL", "", "", "",
    ...monthlyTotals.map((v) => v.toFixed(2)),
    totalPaid.toFixed(2), "", "",
  ];
  return [headers, ...rows, totalsRow]
    .map((row) => row.map((v) => `"${v}"`).join(","))
    .join("\n");
}

export function csvContainsTin(csv: string, sampleTin?: string): boolean {
  if (/(?:^|,)"?(?:tin|ein|ssn|tin_encrypted)"?(?:,|$)/im.test(csv)) return true;
  if (sampleTin) {
    const digits = String(sampleTin).replace(/\D/g, "");
    if (digits.length >= 5 && csv.includes(digits)) return true;
    if (csv.includes(String(sampleTin))) return true;
  }
  return false;
}
