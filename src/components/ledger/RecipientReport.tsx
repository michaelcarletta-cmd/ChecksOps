import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useTenant } from "@/contexts/TenantContext";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Download, Search, Users, Pencil } from "lucide-react";
import { toast } from "@/hooks/use-toast";
import { format, startOfYear, endOfYear, startOfMonth, endOfMonth, subMonths } from "date-fns";
import { useActiveStakeholders } from "@/hooks/useActiveStakeholders";
import { recipientTotalsByName, withActiveStakeholders } from "@/lib/payments/activeStakeholders";
import {
  PAYROLL_FINANCE_QUERY_KEY,
  PAYROLL_SOURCE_LABEL,
  fetchPayrollRuns,
  payrollRecipientReportRows,
} from "@/lib/payments/payrollRows";
import { SEND_SOURCE_LABEL, incomingBySender, sendRecipientReportRows } from "@/lib/payments/transferFinanceRows";
import { inRange, useIncomingTransfers, useSendRecipientOrgNames, useSentPaymentLegs } from "@/hooks/useTransferFinance";
import { usePartnerType } from "@/hooks/usePartnerType";
import { DEFAULT_PARTNER_TYPE } from "@/lib/payments/recipientType";
import {
  RECIPIENT_REPORT_SPLIT_SELECT,
  checkClaimNumber,
  checkClientName,
  receivedTransactions,
  sentTransactions,
} from "@/lib/payments/recipientDrilldown";
import { RecipientDrilldownSheet } from "./RecipientDrilldownSheet";
import { ReportExportMenu, type ReportExportKind } from "./ReportExportMenu";
import { saveFileOrToast } from "@/lib/saveFileOrToast";


const TYPE_LABELS: Record<string, string> = {
  subcontractor: "Subs",
  contractor: "Contractors",
  sales_rep: "Sales Reps",
  appraisal: "Appraisal",
  supplier: "Suppliers",
  adjuster: "Adjusters",
  vendor: "Vendors",
  client: "Insured",
  insured: "Insured",
  overhead: "Overhead",
  operating: "Operating",
  partner: "Partners",
  other: "Other",
};

/** Partner payments show their company's Type, so "Partners" is not a choice (owner 2026-12-28). */
const TYPE_OPTIONS = Object.entries(TYPE_LABELS).filter(([v]) => v !== "partner");

const CATEGORY_TILES: { key: string; label: string }[] = [
  { key: "subcontractor", label: "Subs" },
  { key: "contractor", label: "Contractors" },
  { key: "sales_rep", label: "Sales Reps" },
  { key: "client", label: "Insured" },
  { key: "appraisal", label: "Appraisal" },
  { key: "supplier", label: "Suppliers" },
  { key: "adjuster", label: "Adjusters" },
];

const TYPE_COLORS: Record<string, string> = {
  vendor: "text-blue-600 border-blue-500/30 bg-blue-500/10",
  subcontractor: "text-purple-600 border-purple-500/30 bg-purple-500/10",
  supplier: "text-amber-600 border-amber-500/30 bg-amber-500/10",
  contractor: "text-emerald-600 border-emerald-500/30 bg-emerald-500/10",
  sales_rep: "text-pink-600 border-pink-500/30 bg-pink-500/10",
  appraisal: "text-indigo-600 border-indigo-500/30 bg-indigo-500/10",
  adjuster: "text-orange-600 border-orange-500/30 bg-orange-500/10",
  client: "text-teal-600 border-teal-500/30 bg-teal-500/10",
  insured: "text-cyan-600 border-cyan-500/30 bg-cyan-500/10",
  other: "text-muted-foreground border-border bg-muted/30",
};

type DateRange = "this_month" | "last_month" | "this_year" | "all";

const DATE_RANGE_LABELS: Record<DateRange, string> = {
  this_month: "This month",
  last_month: "Last month",
  this_year: "This year",
  all: "All time",
};

export function RecipientReport() {
  const { tenant } = useTenant();
  const qc = useQueryClient();
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [dateRange, setDateRange] = useState<DateRange>("this_year");
  const [editTarget, setEditTarget] = useState<{ name: string; type: string; count: number; variants: Array<{ name: string; type: string; count: number }> } | null>(null);
  const [editName, setEditName] = useState("");
  const [editType, setEditType] = useState("other");
  const [editSaving, setEditSaving] = useState(false);
  // The recipient whose transactions the drill-down sheet lists (owner 2026-11-15).
  const [drillName, setDrillName] = useState<string | null>(null);

  const openEdit = (name: string, type: string, variants: Array<{ name: string; type: string; count: number }>) => {
    setEditTarget({ name, type, count: variants.reduce((n, v) => n + v.count, 0), variants });
    setEditName(name);
    setEditType(type === "partner" ? DEFAULT_PARTNER_TYPE : type);
  };

  const saveEdit = async () => {
    if (!editTarget || !tenant?.id) return;
    const newName = editName.trim();
    if (!newName) {
      toast({ title: "Enter the recipient's name", variant: "destructive" });
      return;
    }
    setEditSaving(true);
    try {
      // One recipient can hold split rows recorded under several names and types: rename them all.
      for (const variant of editTarget.variants) {
        const { error } = await (supabase as any)
          .from("disbursement_splits")
          .update({ recipient_name: newName, recipient_type: editType })
          .eq("tenant_id", tenant.id)
          .eq("recipient_name", variant.name)
          .eq("recipient_type", variant.type);
        if (error) throw error;
      }
      toast({ title: "Recipient updated", description: `${editTarget.count} payment${editTarget.count !== 1 ? "s" : ""} updated` });
      setEditTarget(null);
      qc.invalidateQueries({ queryKey: ["recipient-report", tenant.id] });
      qc.invalidateQueries({ queryKey: ["recurring-recipients", tenant.id] });
    } catch (e: any) {
      toast({ title: "We couldn't update the recipient. Try again.", description: e.message, variant: "destructive" });
    } finally {
      setEditSaving(false);
    }
  };


  const dateFilters = useMemo(() => {
    const now = new Date();
    switch (dateRange) {
      case "this_month": return { from: startOfMonth(now), to: endOfMonth(now) };
      case "last_month": return { from: startOfMonth(subMonths(now, 1)), to: endOfMonth(subMonths(now, 1)) };
      case "this_year": return { from: startOfYear(now), to: endOfYear(now) };
      default: return null;
    }
  }, [dateRange]);

  const { data: rows = [], isLoading } = useQuery({
    queryKey: ["recipient-report", tenant?.id, dateRange],
    enabled: !!tenant?.id,
    queryFn: async () => {
      let q = (supabase as any)
        .from("disbursement_splits")
        .select(RECIPIENT_REPORT_SPLIT_SELECT)
        .eq("tenant_id", tenant!.id)
        .neq("status", "pending")
        .order("created_at", { ascending: false });
      if (dateFilters) {
        q = q.gte("created_at", dateFilters.from.toISOString())
             .lte("created_at", dateFilters.to.toISOString());
      }
      const { data, error } = await q;
      if (error) throw error;
      return data ?? [];
    },
  });

  // Payroll sends record payroll_runs, not disbursement_splits. Their rows use the payee's
  // name and type, so they group with that payee's other payments.
  const { data: payrollRuns = [] } = useQuery({
    queryKey: [PAYROLL_FINANCE_QUERY_KEY, "recipient-report", tenant?.id, dateRange],
    enabled: !!tenant?.id,
    queryFn: () => fetchPayrollRuns(
      supabase,
      tenant!.id,
      dateFilters ? { from: dateFilters.from.toISOString(), to: dateFilters.to.toISOString() } : null,
    ),
  });

  // Sends from the Funds tab (payment_transfers legs, not splits) are payments to their recipient
  // (owner 2026-11-06); partner payments into this wallet are listed apart, as Received from.
  const { data: sentLegs } = useSentPaymentLegs();
  // A partner or vendor send is named after the organization's ChecksOps name, not the Moov account
  // name recorded at send time, so it groups with that company's other payments (owner 2026-11-15).
  const { data: sendOrgNames } = useSendRecipientOrgNames(sentLegs);
  const partnerType = usePartnerType();
  const { data: incomingTransfers } = useIncomingTransfers();
  const receivedFrom = useMemo(
    () => incomingBySender(incomingTransfers, (p) => inRange([p], (x) => x.at, dateFilters).length > 0),
    [incomingTransfers, dateFilters],
  );

  const normalized = useMemo(() => {
    const splitRows = (rows as any[]).map((r) => {
      const acct = r.stakeholder_accounts;
      const name = acct?.nickname ?? acct?.custname ?? r.recipient_name ?? "—";
      const type = acct?.account_type ?? r.recipient_type ?? "other";
      const acct4 = acct?.chk_acct ? `••••${acct.chk_acct.slice(-4)}` : (r.method === "external_check" ? "External check" : "—");
      return {
        id: r.id,
        date: r.settled_at ?? r.created_at,
        name,
        type,
        acct4,
        amount: Number(r.amount ?? 0),
        status: r.status,
        method: r.method ?? "ach",
        // The drill-down's check reference: the outside check, else the deposited check paid from.
        reference: r.external_check_number ?? r.disbursement_batches?.check_intake_items?.check_number ?? null,
        // The client the payment was for, and its claim: from the deposited check paid from.
        clientName: checkClientName(r.disbursement_batches?.check_intake_items),
        claimNumber: checkClaimNumber(r.disbursement_batches?.check_intake_items),
      };
    });
    const sendRows = inRange(sendRecipientReportRows(sentLegs, sendOrgNames, partnerType), (r) => r.date, dateFilters);
    return [...splitRows, ...payrollRecipientReportRows(payrollRuns), ...sendRows];
  }, [rows, payrollRuns, sentLegs, sendOrgNames, partnerType, dateFilters]);

  const filtered = useMemo(() => normalized.filter((r) => {
    const matchSearch = !search || r.name.toLowerCase().includes(search.toLowerCase());
    const matchType = typeFilter === "all" || r.type === typeFilter;
    return matchSearch && matchType;
  }), [normalized, search, typeFilter]);

  const byType = useMemo(() => {
    const acc: Record<string, { total: number; count: number; recipients: Set<string> }> = {};
    for (const r of filtered) {
      if (r.status !== "settled") continue;
      const k = r.type;
      if (!acc[k]) acc[k] = { total: 0, count: 0, recipients: new Set() };
      acc[k].total += r.amount;
      acc[k].count += 1;
      acc[k].recipients.add(r.name);
    }
    return Object.entries(acc)
      .map(([type, v]) => ({ type, total: v.total, count: v.count, recipients: v.recipients.size }))
      .sort((a, b) => b.total - a.total);
  }, [filtered]);

  // Every Active Stakeholder from Settings is listed, with $0 when not paid in the range.
  const { data: stakeholders = [] } = useActiveStakeholders(tenant?.id);

  const byRecipient = useMemo(() => {
    // One row per person or company, whatever type each payment was recorded under.
    const paid = recipientTotalsByName(filtered.filter((r) => r.status === "settled"));
    return withActiveStakeholders(paid, stakeholders, { search, typeFilter });
  }, [filtered, stakeholders, search, typeFilter]);

  const grandTotal = byType.reduce((s, t) => s + t.total, 0);

  // Drill-down: every row the report loaded for this date range, all types, sent and received.
  const drillTransactions = useMemo(() => [
    ...sentTransactions(normalized, sentLegs),
    ...receivedTransactions(incomingTransfers, (at) => inRange([at], (x) => x, dateFilters).length > 0),
  ], [normalized, sentLegs, incomingTransfers, dateFilters]);
  const rangeLabel = dateFilters
    ? `${DATE_RANGE_LABELS[dateRange]} (${format(dateFilters.from, "MMM d, yyyy")} – ${format(dateFilters.to, "MMM d, yyyy")})`
    : DATE_RANGE_LABELS[dateRange];

  // The date range in file names: 2026-01-01-to-2026-12-31, or all-time.
  const fileRange = dateFilters
    ? `${format(dateFilters.from, "yyyy-MM-dd")}-to-${format(dateFilters.to, "yyyy-MM-dd")}`
    : "all-time";

  // Excel and PDF of Per-Recipient Detail as shown: the search and type filters applied (owner 2026-11-15).
  const [exporting, setExporting] = useState<ReportExportKind | null>(null);
  const exportReport = async (kind: ReportExportKind) => {
    setExporting(kind);
    try {
      const { recipientReportTable, reportTablePdf, reportTableXlsx, reportFileName, PDF_MIME, XLSX_MIME } = await import("@/lib/payments/recipientReportExport");
      const { downloadReportFile } = await import("@/lib/depositedChecksExport");
      const table = recipientReportTable({
        rows: byRecipient,
        typeLabel: (t) => TYPE_LABELS[t] ?? t,
        rangeLabel,
        typeFilterLabel: typeFilter === "all" ? "All types" : TYPE_LABELS[typeFilter] ?? typeFilter,
        search,
        companyName: tenant?.name ?? "",
      });
      const name = reportFileName(["recipient-report", fileRange], kind);
      if (kind === "pdf") await downloadReportFile(reportTablePdf(table), name, PDF_MIME);
      else await downloadReportFile(await reportTableXlsx(table), name, XLSX_MIME);
    } catch (e) {
      toast({ title: "We couldn't create the export file. Try again.", description: e instanceof Error ? e.message : String(e), variant: "destructive" });
    } finally {
      setExporting(null);
    }
  };

  const exportCSV = () => {
    const headers = ["Recipient", "Type", "Total Paid", "Payment Count", "Last Paid"];
    const rs = byRecipient.map((r) => [
      r.name,
      (r.types ?? [r.type]).map((t) => TYPE_LABELS[t] ?? t).join(" / "),
      r.total.toFixed(2),
      r.count,
      r.last ? format(new Date(r.last), "yyyy-MM-dd") : "",
    ]);
    const csv = [headers, ...rs].map((row) => row.map((v) => `"${v}"`).join(",")).join("\n");
    saveFileOrToast(csv, `recipient_report_${format(new Date(), "yyyy-MM-dd")}.csv`, "text/csv");
  };

  const tileTotals = useMemo(() => {
    const acc: Record<string, { total: number; count: number; recipients: Set<string> }> = {};
    for (const r of normalized) {
      if (r.status !== "settled") continue;
      if (!acc[r.type]) acc[r.type] = { total: 0, count: 0, recipients: new Set() };
      acc[r.type].total += r.amount;
      acc[r.type].count += 1;
      acc[r.type].recipients.add(r.name);
    }
    return acc;
  }, [normalized]);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
        {CATEGORY_TILES.map((t) => {
          const v = tileTotals[t.key] ?? { total: 0, count: 0, recipients: new Set() };
          const active = typeFilter === t.key;
          return (
            <button
              key={t.key}
              type="button"
              onClick={() => setTypeFilter(active ? "all" : t.key)}
              className={`text-left rounded-lg border p-3 transition-colors hover:bg-muted/40 ${active ? "border-primary bg-primary/5" : ""}`}
            >
              <div className="flex items-center justify-between mb-1">
                <Badge variant="outline" className={`text-[10px] ${TYPE_COLORS[t.key] ?? ""}`}>{t.label}</Badge>
                <span className="text-[10px] text-muted-foreground">{v.recipients.size}</span>
              </div>
              <p className="text-sm font-semibold">${v.total.toLocaleString("en-US", { minimumFractionDigits: 2 })}</p>
              <p className="text-[10px] text-muted-foreground">{v.count} payment{v.count !== 1 ? "s" : ""}</p>
            </button>
          );
        })}
      </div>

      <Card>
        <CardContent className="pt-3 pb-3">
          <div className="flex flex-wrap gap-2 items-center">
            <div className="relative flex-1 min-w-48">
              <Search className="absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
              <Input className="h-8 text-sm pl-8" placeholder="Search recipient name..." value={search} onChange={(e) => setSearch(e.target.value)} />
            </div>
            <Select value={dateRange} onValueChange={(v) => setDateRange(v as DateRange)}>
              <SelectTrigger className="h-8 text-sm w-36"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="this_month" className="text-xs">This month</SelectItem>
                <SelectItem value="last_month" className="text-xs">Last month</SelectItem>
                <SelectItem value="this_year" className="text-xs">This year</SelectItem>
                <SelectItem value="all" className="text-xs">All time</SelectItem>
              </SelectContent>
            </Select>
            <Select value={typeFilter} onValueChange={setTypeFilter}>
              <SelectTrigger className="h-8 text-sm w-40"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all" className="text-xs">All types</SelectItem>
                {TYPE_OPTIONS.map(([v, l]) => (
                  <SelectItem key={v} value={v} className="text-xs">{l}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button size="sm" variant="outline" className="h-8 text-xs" onClick={exportCSV}>
              <Download className="h-3.5 w-3.5 mr-1" />Export CSV
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm flex items-center gap-2">
            <Users className="h-4 w-4" />Totals by Recipient Type
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {isLoading ? (
            <div className="p-4 text-center text-sm text-muted-foreground">Loading...</div>
          ) : byType.length === 0 ? (
            <div className="p-4 text-center text-sm text-muted-foreground">No settled payments in this range.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-xs text-muted-foreground">
                    <th className="text-left p-3 font-medium">Type</th>
                    <th className="text-right p-3 font-medium">Recipients</th>
                    <th className="text-right p-3 font-medium">Payments</th>
                    <th className="text-right p-3 font-medium">Total Paid</th>
                    <th className="text-right p-3 font-medium hidden sm:table-cell">% of Total</th>
                  </tr>
                </thead>
                <tbody>
                  {byType.map((t) => (
                    <tr key={t.type} className="border-b last:border-0 hover:bg-muted/30">
                      <td className="p-3">
                        <Badge variant="outline" className={`text-[10px] ${TYPE_COLORS[t.type] ?? ""}`}>
                          {TYPE_LABELS[t.type] ?? t.type}
                        </Badge>
                      </td>
                      <td className="p-3 text-right text-xs">{t.recipients}</td>
                      <td className="p-3 text-right text-xs">{t.count}</td>
                      <td className="p-3 text-right font-semibold text-sm">
                        ${t.total.toLocaleString("en-US", { minimumFractionDigits: 2 })}
                      </td>
                      <td className="p-3 text-right text-xs text-muted-foreground hidden sm:table-cell">
                        {grandTotal > 0 ? ((t.total / grandTotal) * 100).toFixed(1) : "0.0"}%
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="border-t bg-muted/20">
                    <td className="p-3 text-xs text-muted-foreground" colSpan={3}>Total</td>
                    <td className="p-3 text-right font-semibold text-sm">
                      ${grandTotal.toLocaleString("en-US", { minimumFractionDigits: 2 })}
                    </td>
                    <td className="p-3 hidden sm:table-cell" />
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0 pb-2">
          <CardTitle className="text-sm">Per-Recipient Detail</CardTitle>
          <ReportExportMenu onExport={exportReport} busy={exporting} disabled={isLoading} label="Export Per-Recipient Detail" />
        </CardHeader>
        <CardContent className="p-0">
          {byRecipient.length === 0 ? (
            <div className="p-4 text-center text-sm text-muted-foreground">No recipients to show.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-xs text-muted-foreground">
                    <th className="text-left p-3 font-medium">Recipient</th>
                    <th className="text-left p-3 font-medium">Type</th>
                    <th className="text-right p-3 font-medium hidden sm:table-cell">Payments</th>
                    <th className="text-right p-3 font-medium">Total Paid</th>
                    <th className="text-left p-3 font-medium hidden md:table-cell">Last Paid</th>
                    <th className="p-3 w-10"></th>
                  </tr>
                </thead>
                <tbody>
                  {byRecipient.map((r, i) => (
                    <tr key={i} className="border-b last:border-0 hover:bg-muted/30 cursor-pointer" onClick={() => setDrillName(r.name)}>
                      <td className="p-3 font-medium text-xs">
                        <button
                          type="button"
                          className="text-left font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
                          aria-label={`Show transactions with ${r.name}`}
                          onClick={(e) => { e.stopPropagation(); setDrillName(r.name); }}
                        >
                          {r.name}
                        </button>
                        {(r.payrollCount ?? 0) > 0 && (
                          <Badge variant="outline" className="ml-1.5 text-[9px] py-0 h-4 align-middle">
                            {PAYROLL_SOURCE_LABEL}{r.payrollCount !== r.count ? ` ×${r.payrollCount}` : ""}
                          </Badge>
                        )}
                        {(r.sendCount ?? 0) > 0 && (
                          <Badge variant="outline" className="ml-1.5 text-[9px] py-0 h-4 align-middle">
                            {SEND_SOURCE_LABEL}{r.sendCount !== r.count ? ` ×${r.sendCount}` : ""}
                          </Badge>
                        )}
                      </td>
                      <td className="p-3">
                        <div className="flex flex-wrap gap-1">
                          {(r.types ?? [r.type]).map((t) => (
                            <Badge key={t} variant="outline" className={`text-[10px] ${TYPE_COLORS[t] ?? ""}`}>
                              {TYPE_LABELS[t] ?? t}
                            </Badge>
                          ))}
                        </div>
                      </td>
                      <td className="p-3 text-right text-xs hidden sm:table-cell">{r.count}</td>
                      <td className="p-3 text-right font-semibold text-sm">
                        ${r.total.toLocaleString("en-US", { minimumFractionDigits: 2 })}
                      </td>
                      <td className="p-3 text-xs text-muted-foreground hidden md:table-cell">
                        {r.last ? format(new Date(r.last), "MMM d, yyyy") : "—"}
                      </td>
                      <td className="p-3 text-right">
                        {/* Only split rows are renamed; payroll runs and sends keep their recipient's name. */}
                        {(r.splitVariants?.length ?? 0) > 0 && (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-7 w-7 p-0"
                            title="Edit recipient"
                            aria-label={`Edit recipient ${r.name}`}
                            onClick={(e) => { e.stopPropagation(); openEdit(r.name, r.type, r.splitVariants ?? []); }}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {receivedFrom.length > 0 && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base flex items-center gap-2">
              <Users className="h-4 w-4" /> Received from
            </CardTitle>
            <p className="text-xs text-muted-foreground">Payments other organizations sent into your ChecksOps Wallet: income, not 1099 payments.</p>
          </CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-xs text-muted-foreground">
                    <th className="text-left p-3 font-medium">From</th>
                    <th className="text-right p-3 font-medium hidden sm:table-cell">Payments</th>
                    <th className="text-right p-3 font-medium">Total received</th>
                    <th className="text-left p-3 font-medium hidden md:table-cell">Last received</th>
                  </tr>
                </thead>
                <tbody>
                  {receivedFrom.map((r) => (
                    <tr key={r.name} className="border-b last:border-0 hover:bg-muted/30 cursor-pointer" onClick={() => setDrillName(r.name)}>
                      <td className="p-3 font-medium text-xs">
                        <button
                          type="button"
                          className="text-left font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
                          aria-label={`Show transactions with ${r.name}`}
                          onClick={(e) => { e.stopPropagation(); setDrillName(r.name); }}
                        >
                          {r.name}
                        </button>
                      </td>
                      <td className="p-3 text-right text-xs hidden sm:table-cell">{r.count}</td>
                      <td className="p-3 text-right font-semibold text-sm text-emerald-600">
                        +${r.total.toLocaleString("en-US", { minimumFractionDigits: 2 })}
                      </td>
                      <td className="p-3 text-xs text-muted-foreground hidden md:table-cell">
                        {r.last ? format(new Date(r.last), "MMM d, yyyy") : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}

      <RecipientDrilldownSheet
        name={drillName}
        transactions={drillTransactions}
        rangeLabel={rangeLabel}
        fileRange={fileRange}
        companyName={tenant?.name ?? ""}
        onClose={() => setDrillName(null)}
      />

      <Dialog open={!!editTarget} onOpenChange={(o) => !o && setEditTarget(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Edit recipient</DialogTitle>
          </DialogHeader>
          {editTarget && (
            <div className="space-y-3">
              <p className="text-xs text-muted-foreground">
                Updates <span className="font-medium text-foreground">{editTarget.count}</span> payment
                {editTarget.count !== 1 ? "s" : ""} tied to <span className="font-medium text-foreground">{editTarget.name}</span>.
                To merge with an existing recipient, enter that recipient's exact name and matching type.
              </p>
              <div className="space-y-1.5">
                <Label className="text-xs">Recipient name</Label>
                <Input value={editName} onChange={(e) => setEditName(e.target.value)} className="h-9 text-sm" />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs">Type</Label>
                <Select value={editType} onValueChange={setEditType}>
                  <SelectTrigger className="h-9 text-sm"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {TYPE_OPTIONS.map(([v, l]) => (
                      <SelectItem key={v} value={v} className="text-xs">{l}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditTarget(null)}>Cancel</Button>
            <Button onClick={saveEdit} disabled={editSaving}>
              {editSaving ? "Saving..." : "Save changes"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
