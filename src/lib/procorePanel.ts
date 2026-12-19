/**
 * Procore side panel: the website side of the procore-connection actions panel, jobs, link and
 * unlink (aws/functions/api/procore.mjs).
 *
 * Procore opens /integrations/procore/panel in a side panel next to a project, with the project's
 * Procore company and project ids in the address (the Side Panel component's URL in the Procore
 * developer portal: PROCORE_PANEL_URL_TEMPLATE). The person signs in to ChecksOps inside the panel,
 * and the panel shows the ChecksOps claim or cash job that project is linked to, with its checks.
 *
 * Pure helpers only (no React, no network), so aws/tests can import this file directly. The server
 * is the authority for every rule here: who is a member, which job belongs to the company, and
 * whether Procore shows the project to the company's connection.
 */

/** The panel's path on this site. */
export const PROCORE_PANEL_PATH = "/integrations/procore/panel";
/**
 * The URL to save as the Side Panel component's URL in the Procore developer portal (staging).
 * Procore fills in {{procore.company.id}} and {{procore.project.id}} for the project open next to it.
 */
export const PROCORE_PANEL_URL_TEMPLATE =
  "https://staging.checksops.com/integrations/procore/panel?procore_company_id={{procore.company.id}}&procore_project_id={{procore.project.id}}";
/** localStorage key remembering which ChecksOps company the panel uses, when the person has more than one. */
export const PROCORE_PANEL_TENANT_KEY = "checksops.procore.panelTenant";

export const PROCORE_PANEL_MAX_SEARCH = 100;

const ID_RE = /^[1-9][0-9]{0,14}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A Procore id: digits only, as the server accepts it; anything else (an unfilled {{…}} too) is null. */
export const procorePanelId = (value: unknown): string | null => {
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : typeof value === "string" ? value.trim() : "";
  return ID_RE.test(text) ? text : null;
};

export type ProcorePanelParams =
  | { kind: "ok"; companyId: string; projectId: string }
  | { kind: "invalid" };

/** The Procore company and project from the panel's address. */
export const procorePanelParams = (search: string): ProcorePanelParams => {
  const p = new URLSearchParams(search);
  const companyId = procorePanelId(p.get("procore_company_id") ?? p.get("company_id"));
  const projectId = procorePanelId(p.get("procore_project_id") ?? p.get("project_id"));
  return companyId && projectId ? { kind: "ok", companyId, projectId } : { kind: "invalid" };
};

export type PanelJobType = "claim" | "cash_job";

export type PanelJob = {
  type: PanelJobType;
  id: string;
  title: string;
  claim_number: string | null;
  customer_name: string | null;
  address: string | null;
  status: string | null;
};

export type PanelCheck = {
  id: string;
  check_number: string | null;
  amount: number | null;
  carrier_name: string | null;
  status: string | null;
  check_stage: string | null;
  issue_date: string | null;
  deposited_at: string | null;
  created_at: string | null;
};

export type PanelLink = {
  job_type: PanelJobType;
  job_id: string;
  linked_at: string | null;
  linked_by_you: boolean;
};

export type PanelState = { link: PanelLink | null; job: PanelJob | null; checks: PanelCheck[] };

const str = (value: unknown) => (typeof value === "string" && value ? value : null);
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const jobType = (value: unknown): PanelJobType | null => (value === "claim" || value === "cash_job" ? value : null);
const obj = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

export const panelJobFrom = (value: unknown): PanelJob | null => {
  const v = obj(value);
  const type = jobType(v?.type);
  const id = str(v?.id);
  if (!v || !type || !id || !UUID_RE.test(id)) return null;
  const title = str(v.title) || (type === "claim" ? "Claim" : "Job");
  return {
    type,
    id,
    title,
    claim_number: str(v.claim_number),
    customer_name: str(v.customer_name),
    address: str(v.address),
    status: str(v.status),
  };
};

export const panelCheckFrom = (value: unknown): PanelCheck | null => {
  const v = obj(value);
  const id = str(v?.id);
  if (!v || !id) return null;
  return {
    id,
    check_number: str(v.check_number),
    amount: num(v.amount),
    carrier_name: str(v.carrier_name),
    status: str(v.status),
    check_stage: str(v.check_stage),
    issue_date: str(v.issue_date),
    deposited_at: str(v.deposited_at),
    created_at: str(v.created_at),
  };
};

/** The panel reply: the link (or none), its job and the job's checks. Anything malformed reads as no link. */
export const panelStateFrom = (reply: unknown): PanelState => {
  const r = obj(reply);
  const l = obj(r?.link);
  const type = jobType(l?.job_type);
  const jobId = str(l?.job_id);
  const link = l && type && jobId ? { job_type: type, job_id: jobId, linked_at: str(l.linked_at), linked_by_you: l.linked_by_you === true } : null;
  const job = link ? panelJobFrom(r?.job) : null;
  const checks = link && Array.isArray(r?.checks) ? (r!.checks as unknown[]).map(panelCheckFrom).filter((c): c is PanelCheck => !!c) : [];
  return { link, job, checks };
};

export const panelJobsFrom = (reply: unknown): PanelJob[] => {
  const r = obj(reply);
  return Array.isArray(r?.jobs) ? (r!.jobs as unknown[]).map(panelJobFrom).filter((j): j is PanelJob => !!j) : [];
};

/** The body for link: exactly one of claim_id or cash_job_id. */
export const panelLinkBody = (job: Pick<PanelJob, "type" | "id">) =>
  job.type === "claim" ? { action: "link", claim_id: job.id } : { action: "link", cash_job_id: job.id };

/** The search text sent to jobs: trimmed, at most PROCORE_PANEL_MAX_SEARCH characters, empty for all. */
export const panelSearchText = (value: string) => value.trim().slice(0, PROCORE_PANEL_MAX_SEARCH);

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
export const panelAmount = (amount: number | null) => (amount === null ? "—" : money.format(amount));

/** A job's second line: claim number or customer, then address. */
export const panelJobDetail = (job: PanelJob) =>
  [job.type === "claim" ? job.claim_number : job.customer_name, job.address].filter(Boolean).join(" · ");

export const panelJobKind = (type: PanelJobType) => (type === "claim" ? "Claim" : "Cash job");

export type PanelMembership = { tenantId: string; name: string };

/** The person's companies from tenant_users rows with a tenants(name) embed. */
export const panelMembershipsFrom = (rows: unknown): PanelMembership[] => {
  if (!Array.isArray(rows)) return [];
  const seen = new Set<string>();
  const out: PanelMembership[] = [];
  for (const row of rows) {
    const r = obj(row);
    const tenantId = str(r?.tenant_id);
    if (!tenantId || seen.has(tenantId)) continue;
    seen.add(tenantId);
    const tenant = obj(Array.isArray(r?.tenants) ? (r!.tenants as unknown[])[0] : r?.tenants);
    out.push({ tenantId, name: str(tenant?.name) || "Company" });
  }
  return out;
};

/** The company to use: the remembered one if still a membership, else the only one, else none (ask). */
export const panelTenantChoice = (memberships: PanelMembership[], remembered: string | null): string | null => {
  if (remembered && memberships.some((m) => m.tenantId === remembered)) return remembered;
  return memberships.length === 1 ? memberships[0].tenantId : null;
};
