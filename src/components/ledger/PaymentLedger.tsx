import { useState, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useTenant } from "@/contexts/TenantContext";
import { toast } from "sonner";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { format, startOfYear, endOfYear, startOfMonth, endOfMonth, subMonths } from "date-fns";
import { Download, Search, TrendingUp, TrendingDown, DollarSign } from "lucide-react";
import { displayCase } from "@/lib/displayCase";
import { useCaseInsuredNames } from "@/hooks/useCaseInsuredNames";
import {
  DEPOSIT_CUSTOMER_SELECT,
  depositCaseIds,
  depositCustomerName,
  depositPartyLabel,
} from "@/lib/depositCustomerLabel";
import {
  PAYROLL_FINANCE_QUERY_KEY,
  PAYROLL_SOURCE_LABEL,
  fetchPayrollRuns,
  payrollLedgerRows,
} from "@/lib/payments/payrollRows";
import { INCOMING_SOURCE_LABEL, SEND_SOURCE_LABEL, incomingLedgerRows, sendLedgerRows } from "@/lib/payments/transferFinanceRows";
import { inRange, useIncomingTransfers, useSentPaymentLegs } from "@/hooks/useTransferFinance";

const STATUS_COLORS: Record<string, string> = {
  submitted: "text-blue-600 border-blue-500/30 bg-blue-500/10",
  settled: "text-emerald-600 border-emerald-500/30 bg-emerald-500/10",
  returned: "text-red-600 border-red-500/30 bg-red-500/10",
  failed: "text-red-600 border-red-500/30 bg-red-500/10",
  pending: "text-amber-600 border-amber-500/30 bg-amber-500/10",
};

const ACCOUNT_TYPE_LABELS: Record<string, string> = {
  subcontractor: "Subcontractor",
  contractor: "Contractor",
  sales_rep: "Sales Rep",
  appraisal: "Appraisal",
  supplier: "Supplier",
  adjuster: "Adjuster",
  vendor: "Vendor",
  insured: "Insured",
  overhead: "Overhead",
  operating: "Operating",
  partner: "Partner",
  other: "Other",
};

const TYPE_COLORS: Record<string, string> = {
  subcontractor: "text-purple-600 border-purple-500/30 bg-purple-500/10",
  contractor: "text-emerald-600 border-emerald-500/30 bg-emerald-500/10",
  sales_rep: "text-pink-600 border-pink-500/30 bg-pink-500/10",
  appraisal: "text-indigo-600 border-indigo-500/30 bg-indigo-500/10",
  supplier: "text-amber-600 border-amber-500/30 bg-amber-500/10",
  adjuster: "text-orange-600 border-orange-500/30 bg-orange-500/10",
  vendor: "text-blue-600 border-blue-500/30 bg-blue-500/10",
  insured: "text-cyan-600 border-cyan-500/30 bg-cyan-500/10",
  other: "text-muted-foreground border-border bg-muted/30",
};

const EDITABLE_TYPES = ["subcontractor", "contractor", "sales_rep", "appraisal", "supplier", "adjuster", "vendor", "insured", "other"];

type DateRange = "this_month" | "last_month" | "this_year" | "all";

export function PaymentLedger() {
  const { tenant } = useTenant();
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [dateRange, setDateRange] = useState<DateRange>("this_year");

  const updateType = async (id: string, newType: string) => {
    if (id.startsWith("payroll:")) return; // payroll runs take the payee's account type
    if (id.startsWith("send:")) return; // sends are payment_transfers legs, not editable splits
    const { error } = await (supabase as any)
      .from("disbursement_splits")
      .update({ recipient_type: newType })
      .eq("id", id);
    if (error) {
      toast.error("Could not update type");
      return;
    }
    toast.success("Type updated");
    queryClient.invalidateQueries({ queryKey: ["payment-ledger"] });
    queryClient.invalidateQueries({ queryKey: ["recipient-report"] });
    queryClient.invalidateQueries({ queryKey: ["tax-summary"] });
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

  // Payroll sends record payroll_runs, not disbursement_splits; list them here as "Payroll".
  const { data: payrollRuns = [] } = useQuery({
    queryKey: [PAYROLL_FINANCE_QUERY_KEY, "payment-ledger", tenant?.id, dateRange],
    enabled: !!tenant?.id,
    queryFn: () => fetchPayrollRuns(
      supabase,
      tenant!.id,
      dateFilters ? { from: dateFilters.from.toISOString(), to: dateFilters.to.toISOString() } : null,
    ),
  });

  const { data: splitPayments = [], isLoading } = useQuery({
    queryKey: ["payment-ledger", tenant?.id, dateRange],
    enabled: !!tenant?.id,
    queryFn: async () => {
      let query = (supabase as any)
        .from("disbursement_splits")
        .select(`
          id, amount, status, submitted_at, settled_at, returned_at,
          return_code, return_desc, created_at,
          method, recipient_name, recipient_type, external_check_number,
          stakeholder_accounts (
            id, nickname, custname, account_type, chk_acct
          ),
          disbursement_batches (
            id, check_amount, check_intake_item_id,
            check_intake_items:check_intake_item_id (
              check_number, carrier_name, amount,
              claim_id, ${DEPOSIT_CUSTOMER_SELECT}
            )
          )
        `)
        .eq("tenant_id", tenant!.id)
        .neq("status", "pending")
        .order("created_at", { ascending: false });

      if (dateFilters) {
        query = query
          .gte("created_at", dateFilters.from.toISOString())
          .lte("created_at", dateFilters.to.toISOString());
      }

      const { data, error } = await query;
      if (error) throw error;
      return data ?? [];
    },
  });

  // Payments sent from the Funds tab write payment_transfers legs, not splits: an expense too
  // (owner 2026-11-06). Payments partners sent into this wallet are listed under Payments received.
  const { data: sentLegs } = useSentPaymentLegs();
  const { data: incomingTransfers } = useIncomingTransfers();
  const received = useMemo(
    () => inRange(incomingLedgerRows(incomingTransfers), (r) => r.at, dateFilters),
    [incomingTransfers, dateFilters],
  );

  // A ChecksOps send is a payment_transfers leg, not a split; its check comes with the legs.
  const sendRows = useMemo(
    () => inRange(sendLedgerRows(sentLegs), (r) => r.created_at, dateFilters),
    [sentLegs, dateFilters],
  );

  // Customer (insured) name of each payment's source check, same rule as the Deposited Checks report.
  // Owner, 2026-12-01: a payment to a partner "only shows the carrier"; it shows "the same customer
  // and carrier" as a payment recorded outside ChecksOps, so sends are labeled by the same rule.
  const caseInsuredNames = useCaseInsuredNames(
    depositCaseIds([...splitPayments, ...sendRows].map((p) => p.disbursement_batches?.check_intake_items)),
    "payment-ledger",
  );

  const payments = useMemo(
    () => [
      ...[...splitPayments, ...sendRows].map((p) => {
        const check = p.disbursement_batches?.check_intake_items;
        if (!check) return p;
        const customerName = depositCustomerName(check, caseInsuredNames);
        const party = depositPartyLabel({ customerName, carrierName: check.carrier_name, formatCarrier: displayCase });
        return { ...p, _customerName: customerName, _party: party };
      }),
      ...payrollLedgerRows(payrollRuns),
    ].sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
    ),
    [splitPayments, payrollRuns, sendRows, caseInsuredNames],
  );

  const filtered = useMemo(() => {
    return payments.filter((p: any) => {
      const acct = p.stakeholder_accounts;
      const batch = p.disbursement_batches;
      const check = batch?.check_intake_items;
      const name = acct?.nickname ?? acct?.custname ?? p.recipient_name ?? "";
      const type = acct?.account_type ?? p.recipient_type ?? "other";

      const matchSearch = !search ||
        name.toLowerCase().includes(search.toLowerCase()) ||
        check?.check_number?.toLowerCase().includes(search.toLowerCase()) ||
        check?.carrier_name?.toLowerCase().includes(search.toLowerCase()) ||
        p._customerName?.toLowerCase().includes(search.toLowerCase()) ||
        p.external_check_number?.toLowerCase().includes(search.toLowerCase()) ||
        (p.source === "payroll" &&
          (PAYROLL_SOURCE_LABEL.toLowerCase().includes(search.toLowerCase()) ||
            p.memo?.toLowerCase().includes(search.toLowerCase()))) ||
        (p.source === "send" && SEND_SOURCE_LABEL.toLowerCase().includes(search.toLowerCase()));

      const matchType = typeFilter === "all" || type === typeFilter;
      const matchStatus = statusFilter === "all" || p.status === statusFilter;

      return matchSearch && matchType && matchStatus;
    });
  }, [payments, search, typeFilter, statusFilter]);

  const stats = useMemo(() => {
    const settled = filtered.filter((p: any) => p.status === "settled");
    const totalOut = settled.reduce((s: number, p: any) => s + Number(p.amount), 0);
    const byType = settled.reduce((acc: Record<string, number>, p: any) => {
      const t = p.stakeholder_accounts?.account_type ?? p.recipient_type ?? "other";
      acc[t] = (acc[t] ?? 0) + Number(p.amount);
      return acc;
    }, {});
    const uniqueRecipients = new Set(settled.map((p: any) => p.stakeholder_accounts?.id ?? p.recipient_name)).size;
    return { totalOut, byType, uniqueRecipients, count: settled.length };
  }, [filtered]);

  const exportCSV = () => {
    const headers = ["Date", "Recipient", "Type", "Account (last 4)", "Check #", "Customer", "Carrier", "Amount", "Status", "Return Code"];
    const rows = filtered.map((p: any) => {
      const acct = p.stakeholder_accounts;
      const check = p.disbursement_batches?.check_intake_items;
      return [
        format(new Date(p.created_at), "MM/dd/yyyy"),
        acct?.nickname ?? acct?.custname ?? "—",
        ACCOUNT_TYPE_LABELS[acct?.account_type] ?? "—",
        acct?.chk_acct ? `••••${acct.chk_acct.slice(-4)}` : "—",
        p.source === "payroll" ? PAYROLL_SOURCE_LABEL : (check?.check_number ?? "—"),
        p.source === "payroll" ? "—" : (p._customerName ?? "—"),
        p.source === "payroll" ? (p.memo ?? "—") : (check?.carrier_name ?? "—"),
        Number(p.amount).toFixed(2),
        p.status,
        p.return_code ?? "—",
      ];
    });

    const csv = [headers, ...rows].map(r => r.map(v => `"${v}"`).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `payments_${format(new Date(), "yyyy-MM-dd")}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-4">
      <div className="grid gap-4 md:grid-cols-3">
        <Card className="bg-emerald-500/5 border-emerald-500/10">
          <CardContent className="p-4 flex items-center justify-between">
            <div>
              <p className="text-[10px] tracking-wider font-semibold text-emerald-600/80">Disbursements (Settled)</p>
              <p className="text-xl font-bold mt-0.5">${stats.totalOut.toLocaleString("en-US", { minimumFractionDigits: 2 })}</p>
            </div>
            <div className="h-8 w-8 rounded-full bg-emerald-500/10 flex items-center justify-center">
              <TrendingDown className="h-4 w-4 text-emerald-600" />
            </div>
          </CardContent>
        </Card>
        
        <Card className="bg-blue-500/5 border-blue-500/10">
          <CardContent className="p-4 flex items-center justify-between">
            <div>
              <p className="text-[10px] tracking-wider font-semibold text-blue-600/80">Recipients</p>
              <p className="text-xl font-bold mt-0.5">{stats.uniqueRecipients}</p>
            </div>
            <div className="h-8 w-8 rounded-full bg-blue-500/10 flex items-center justify-center">
              <Search className="h-4 w-4 text-blue-600" />
            </div>
          </CardContent>
        </Card>

        <Card className="bg-purple-500/5 border-purple-500/10">
          <CardContent className="p-4 flex items-center justify-between">
            <div>
              <p className="text-[10px] tracking-wider font-semibold text-purple-600/80">Total Payments</p>
              <p className="text-xl font-bold mt-0.5">{stats.count}</p>
            </div>
            <div className="h-8 w-8 rounded-full bg-purple-500/10 flex items-center justify-center">
              <DollarSign className="h-4 w-4 text-purple-600" />
            </div>
          </CardContent>
        </Card>
      </div>


      <Card>
        <CardContent className="pt-3 pb-3">
          <div className="flex flex-wrap gap-2 items-center">
            <div className="relative flex-1 min-w-48">
              <Search className="absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
              <Input className="h-8 text-sm pl-8" placeholder="Search recipient, check #, customer, carrier..." value={search} onChange={(e) => setSearch(e.target.value)} />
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
              <SelectTrigger className="h-8 text-sm w-36"><SelectValue placeholder="All types" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all" className="text-xs">All types</SelectItem>
                {Object.entries(ACCOUNT_TYPE_LABELS).map(([v, l]) => (
                  <SelectItem key={v} value={v} className="text-xs">{l}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={statusFilter} onValueChange={setStatusFilter}>
              <SelectTrigger className="h-8 text-sm w-32"><SelectValue placeholder="All status" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all" className="text-xs">All status</SelectItem>
                <SelectItem value="settled" className="text-xs">Settled</SelectItem>
                <SelectItem value="submitted" className="text-xs">In Transit</SelectItem>
                <SelectItem value="returned" className="text-xs">Returned</SelectItem>
                <SelectItem value="failed" className="text-xs">Failed</SelectItem>
              </SelectContent>
            </Select>
            <Button size="sm" variant="outline" className="h-8 text-xs" onClick={exportCSV}>
              <Download className="h-3.5 w-3.5 mr-1" />Export CSV
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-0">
          {isLoading ? (
            <div className="p-6 text-center text-sm text-muted-foreground">Loading payments...</div>
          ) : filtered.length === 0 ? (
            <div className="p-6 text-center text-sm text-muted-foreground">No payments found for the selected filters.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-xs text-muted-foreground">
                    <th className="text-left p-3 font-medium">Date</th>
                    <th className="text-left p-3 font-medium">Recipient</th>
                    <th className="text-left p-3 font-medium hidden md:table-cell">Type</th>
                    <th className="text-left p-3 font-medium hidden md:table-cell">Check #</th>
                    <th className="text-left p-3 font-medium hidden lg:table-cell">Customer / Carrier</th>
                    <th className="text-right p-3 font-medium">Amount</th>
                    <th className="text-left p-3 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((p: any) => {
                    const acct = p.stakeholder_accounts;
                    const check = p.disbursement_batches?.check_intake_items;
                    const name = acct?.nickname ?? acct?.custname ?? p.recipient_name ?? "—";
                    const type = acct?.account_type ?? p.recipient_type ?? null;
                    const isPayroll = p.source === "payroll";
                    const isSend = p.source === "send";
                    const acctLabel = acct?.chk_acct
                      ? `••••${acct.chk_acct.slice(-4)}`
                      : p.method === "external_check"
                        ? (p.external_check_number ? `Ck #${p.external_check_number}` : "External check")
                        : "";
                    return (
                      <tr key={p.id} className="border-b last:border-0 hover:bg-muted/30 transition-colors">
                        <td className="p-3 text-xs text-muted-foreground whitespace-nowrap">{format(new Date(p.created_at), "MMM d, yyyy")}</td>
                        <td className="p-3">
                          <p className="font-medium text-xs">{name}</p>
                          {acctLabel && <p className="text-[10px] text-muted-foreground font-mono">{acctLabel}</p>}
                        </td>
                        <td className="p-3 hidden md:table-cell">
                          {acct || isPayroll || isSend ? (
                            <Badge variant="outline" className={`text-[10px] ${TYPE_COLORS[type ?? ""] ?? ""}`}>
                              {type ? (ACCOUNT_TYPE_LABELS[type] ?? type) : "—"}
                            </Badge>
                          ) : (
                            <Select value={type ?? "other"} onValueChange={(v) => updateType(p.id, v)}>
                              <SelectTrigger className={`h-6 text-[10px] px-1.5 border ${TYPE_COLORS[type ?? "other"] ?? ""} gap-1 w-auto min-w-[90px]`}>
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {EDITABLE_TYPES.map((t) => (
                                  <SelectItem key={t} value={t} className="text-xs">{ACCOUNT_TYPE_LABELS[t]}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          )}
                        </td>
                        {isPayroll ? (
                          <>
                            <td className="p-3 hidden md:table-cell">
                              <Badge variant="outline" className="text-[10px]">{PAYROLL_SOURCE_LABEL}</Badge>
                            </td>
                            <td className="p-3 text-xs hidden lg:table-cell text-muted-foreground">{p.memo || "—"}</td>
                          </>
                        ) : (
                          <>
                            <td className="p-3 text-xs font-mono hidden md:table-cell">{check?.check_number ?? "—"}</td>
                            <td className="p-3 text-xs hidden lg:table-cell">
                              <p className="font-medium">{p._party?.primary ?? (isSend ? (displayCase(check?.carrier_name) || SEND_SOURCE_LABEL) : "—")}</p>
                              {p._party?.secondary && <p className="text-[10px] text-muted-foreground">{p._party.secondary}</p>}
                            </td>
                          </>
                        )}
                        <td className="p-3 text-right font-medium text-sm">${Number(p.amount).toLocaleString("en-US", { minimumFractionDigits: 2 })}</td>
                        <td className="p-3">
                          <Badge variant="outline" className={`text-[10px] ${STATUS_COLORS[p.status] ?? ""}`}>
                            {isSend && p.send_status === "in_transit" ? "sent" : p.status}{p.return_code && ` · ${p.return_code}`}
                          </Badge>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr className="border-t bg-muted/20">
                    <td colSpan={5} className="p-3 text-xs text-muted-foreground">{filtered.length} payment{filtered.length !== 1 ? "s" : ""}</td>
                    <td className="p-3 text-right font-semibold text-sm">
                      ${filtered.filter((p: any) => p.status === "settled").reduce((s: number, p: any) => s + Number(p.amount), 0).toLocaleString("en-US", { minimumFractionDigits: 2 })}
                    </td>
                    <td className="p-3 text-xs text-muted-foreground">settled</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {received.length > 0 && (
        <Card>
          <CardContent className="p-0">
            <div className="px-3 pt-3 pb-2 flex items-center gap-2">
              <TrendingUp className="h-4 w-4 text-emerald-600" />
              <p className="text-sm font-medium">Payments received</p>
              <p className="text-xs text-muted-foreground">{INCOMING_SOURCE_LABEL}s other organizations sent into this wallet (income, not 1099 payments)</p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-xs text-muted-foreground">
                    <th className="text-left p-3 font-medium">Date</th>
                    <th className="text-left p-3 font-medium">From</th>
                    <th className="text-left p-3 font-medium hidden md:table-cell">Check #</th>
                    <th className="text-left p-3 font-medium">Customer / Carrier</th>
                    <th className="text-right p-3 font-medium">Amount</th>
                    <th className="text-left p-3 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {received.map((r) => {
                    // Who the payment was received for: customer first, carrier and claim # underneath.
                    const party = depositPartyLabel({ customerName: r.customerName, carrierName: r.carrier, claimNumber: r.claimNumber ? `Claim #${r.claimNumber}` : null, formatCarrier: displayCase });
                    return (
                    <tr key={r.id} className="border-b last:border-0 hover:bg-muted/30 transition-colors">
                      <td className="p-3 text-xs text-muted-foreground whitespace-nowrap">{format(new Date(r.at), "MMM d, yyyy")}</td>
                      <td className="p-3 text-xs font-medium">{r.senderName}</td>
                      <td className="p-3 text-xs font-mono hidden md:table-cell">{r.checkNumber ?? "—"}</td>
                      <td className="p-3 text-xs" data-received-customer>
                        <p className="font-medium">{party.primary}</p>
                        {party.secondary && <p className="text-[10px] text-muted-foreground">{party.secondary}</p>}
                      </td>
                      <td className="p-3 text-right font-medium text-sm text-emerald-600">+${r.amount.toLocaleString("en-US", { minimumFractionDigits: 2 })}</td>
                      <td className="p-3">
                        <Badge variant="outline" className={`text-[10px] ${STATUS_COLORS[r.status === "completed" ? "settled" : r.status === "returned" ? "returned" : "submitted"]}`}>
                          {r.status === "completed" ? "received" : r.status === "returned" ? "returned" : "in transit"}
                        </Badge>
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr className="border-t bg-muted/20">
                    <td colSpan={4} className="p-3 text-xs text-muted-foreground">{received.length} payment{received.length !== 1 ? "s" : ""} received</td>
                    <td className="p-3 text-right font-semibold text-sm">
                      ${received.filter((r) => r.counted).reduce((s, r) => s + r.amount, 0).toLocaleString("en-US", { minimumFractionDigits: 2 })}
                    </td>
                    <td className="p-3 text-xs text-muted-foreground">not returned</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
