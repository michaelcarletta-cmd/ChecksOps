import { useMemo, useState, type KeyboardEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useTenant } from "@/contexts/TenantContext";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { TrendingUp, TrendingDown, DollarSign, Wallet, ArrowRight, ChevronRight, FolderOpen, Send, Users } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { format } from "date-fns";
import { Button } from "@/components/ui/button";
import { displayCase } from "@/lib/displayCase";
import { cn } from "@/lib/utils";
import { usePaidInvoiceRevenue } from "@/hooks/useWalletOps";
import { useCaseInsuredNames } from "@/hooks/useCaseInsuredNames";
import {
  DEPOSIT_CUSTOMER_SELECT_WITH_CLAIM_NUMBER,
  depositCaseIds,
  depositCustomerName,
  depositPartyLabel,
  type DepositCustomerSource,
} from "@/lib/depositCustomerLabel";
import {
  PAYROLL_FINANCE_QUERY_KEY,
  PAYROLL_SOURCE_LABEL,
  fetchPayrollRuns,
  payrollExpenseTotal,
  payrollSpeedFeeExpenseTotal,
} from "@/lib/payments/payrollRows";
import { PAYROLL_SPEED_FEES_LABEL } from "@/lib/payments/payrollSpeedFees";
import {
  REVENUE_EXPENSE_SPLIT_COLUMNS,
  revenueExpenseRows,
  type ExpenseSplit,
  type RevenueExpenseRow,
} from "@/lib/payments/revenueExpenseRows";
import { fileProfit, fileProfitLabel, formatCents, outgoingSections, toCents } from "@/lib/payments/fileProfit";
import {
  incomingRevenueRows,
  incomingRevenueTotal,
  sendExpenseRows,
  sendExpenseTotal,
} from "@/lib/payments/transferFinanceRows";
import { useIncomingTransfers, useSentPaymentLegs } from "@/hooks/useTransferFinance";
import { useToast } from "@/hooks/use-toast";
import { ReportExportMenu, type ReportExportKind } from "./ReportExportMenu";

type RevenueCheck = DepositCustomerSource & {
  id: string;
  amount: number | string | null;
  status: string | null;
  deposited_at: string | null;
  check_number: string | null;
  carrier_name: string | null;
  claim_id: string | null;
  freedom_claim_number: string | null;
  detected_claim_number?: string | null;
};

/** What the tab shows under the tiles: everything (as before), or the list behind one tile. */
type RevenueView = "overview" | "received" | "paid" | "profit";
type RevenueTile = Exclude<RevenueView, "overview">;

/** The Expenses table (also each section of the Total Paid view). */
function ExpenseTable({ rows, emptyText }: { rows: RevenueExpenseRow[]; emptyText: string }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b text-xs text-muted-foreground">
            <th className="text-left p-3 font-medium">Date Paid</th>
            <th className="text-left p-3 font-medium">Paid To / Description</th>
            <th className="text-left p-3 font-medium">Check # or Type</th>
            <th className="text-right p-3 font-medium">Amount</th>
            <th className="text-right p-3 font-medium">Status</th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={5} className="p-8 text-center text-muted-foreground italic">{emptyText}</td>
            </tr>
          ) : (
            rows.map((expense) => (
              <tr key={expense.key} className="border-b last:border-0 hover:bg-muted/30 transition-colors">
                <td className="p-3 text-xs text-muted-foreground whitespace-nowrap">
                  {expense.at ? format(new Date(expense.at), "MMM d, yyyy") : "—"}
                </td>
                <td className="p-3">
                  <p className="font-medium text-xs">{expense.title}</p>
                  {expense.subtitle && <p className="text-[10px] text-muted-foreground">{expense.subtitle}</p>}
                </td>
                <td className="p-3 text-xs font-mono">{expense.reference}</td>
                <td className="p-3 text-right font-medium text-sm text-rose-600">
                  -${expense.amount.toLocaleString("en-US", { minimumFractionDigits: 2 })}
                </td>
                <td className="p-3 text-right">
                  <Badge variant="outline" className="text-[10px] bg-rose-500/10 text-rose-600 border-rose-500/20">
                    {expense.status}
                  </Badge>
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}

/** Signed cents in the profit table: green when positive, red when negative, plain at zero. */
const signedClass = (cents: number) => (cents > 0 ? "text-success" : cents < 0 ? "text-destructive" : "text-muted-foreground");

export function RevenueSummary() {
  const { tenant } = useTenant();
  const { toast } = useToast();
  // Clicking a tile opens the list behind it; clicking the open tile again returns to the overview.
  const [view, setView] = useState<RevenueView>("overview");
  const toggleView = (tile: RevenueTile) => setView((current) => (current === tile ? "overview" : tile));
  const tileProps = (tile: RevenueTile, className?: string) => ({
    role: "button",
    tabIndex: 0,
    "aria-pressed": view === tile,
    "data-revenue-tile": tile,
    onClick: () => toggleView(tile),
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      toggleView(tile);
    },
    className: cn(
      "cursor-pointer select-none transition-shadow hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
      className,
      view === tile && "border-primary ring-2 ring-primary",
    ),
  });
  const tileHint = (tile: RevenueTile, label: string) => (
    <p className="mt-2 flex items-center gap-1 text-xs font-medium text-primary">
      {view === tile ? "Showing below · tap again to close" : label}
      {view !== tile && <ChevronRight className="h-3 w-3" aria-hidden="true" />}
    </p>
  );

  const { data: revenueData, isLoading: revenueLoading } = useQuery({
    queryKey: ["revenue-summary-incoming", tenant?.id],
    enabled: !!tenant?.id,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("check_intake_items")
        .select(`id, amount, status, deposited_at, check_number, carrier_name, claim_id, freedom_claim_number, ${DEPOSIT_CUSTOMER_SELECT_WITH_CLAIM_NUMBER}`)
        .eq("tenant_id", tenant!.id)
        .in("status", ["deposited", "funds_released"])
        .order("deposited_at", { ascending: false });

      if (error) throw error;
      return (data ?? []) as unknown as RevenueCheck[];
    },
  });

  // Customer (insured) name for each deposit: same source as the Deposited Checks report.
  const caseInsuredNames = useCaseInsuredNames(depositCaseIds(revenueData ?? []), "revenue-summary");

  const { data: disbursementData, isLoading: disbursementLoading } = useQuery({
    queryKey: ["revenue-summary-outgoing", tenant?.id],
    enabled: !!tenant?.id,
    queryFn: async () => {
      // Same filters as before (tenant, settled); the extra columns only feed the Expenses list.
      const { data, error } = await (supabase as any)
        .from("disbursement_splits")
        .select(REVENUE_EXPENSE_SPLIT_COLUMNS)
        .eq("tenant_id", tenant!.id)
        .eq("status", "settled");

      if (error) throw error;
      return (data ?? []) as ExpenseSplit[];
    },
  });

  // Payroll sends record payroll_runs, not disbursement_splits; paid payroll is an expense.
  const { data: payrollRuns, isLoading: payrollLoading } = useQuery({
    queryKey: [PAYROLL_FINANCE_QUERY_KEY, "revenue-summary", tenant?.id],
    enabled: !!tenant?.id,
    queryFn: () => fetchPayrollRuns(supabase, tenant!.id),
  });

  // Invoices a customer paid into the wallet are revenue too (no check is deposited for them).
  const { data: paidInvoices, isLoading: invoicesLoading } = usePaidInvoiceRevenue();

  // Owner 2026-11-06: "Payment being sent to partners or anyone is an expense for that company and any
  // money coming in is income." Sends write payment_transfers legs, not splits; partner payments into
  // this wallet come from SQL 144's read (none until it is live). Neither blocks the page.
  const { data: sentLegs, isLoading: sentLegsLoading } = useSentPaymentLegs();
  const { data: incomingTransfers, isLoading: incomingTransfersLoading } = useIncomingTransfers();

  const revenueSources = useMemo(() => {
    const checks = (revenueData ?? []).map((check) => {
      // Customer first, carrier (and claim #) underneath; carrier when there is no customer name.
      const label = depositPartyLabel({
        customerName: depositCustomerName(check, caseInsuredNames),
        carrierName: check.carrier_name,
        claimNumber: check.freedom_claim_number,
        formatCarrier: displayCase,
      });
      return {
        key: `check-${check.id}`,
        at: check.deposited_at as string | null,
        title: label.primary,
        subtitle: label.secondary,
        reference: check.check_number || "—",
        amount: Number(check.amount || 0),
        status: check.status === "deposited" ? "Deposited" : "Released",
      };
    });
    const invoices = (paidInvoices ?? []).map((invoice) => ({
      key: `invoice-${invoice.id}`,
      at: invoice.at as string | null,
      title: invoice.customerName || "Invoice payment",
      subtitle: "Invoice payment",
      reference: invoice.invoiceNumber || "—",
      amount: invoice.amountCents / 100,
      status: "Invoice paid",
    }));
    return [...checks, ...invoices, ...incomingRevenueRows(incomingTransfers)].sort(
      (a, b) => (b.at ? new Date(b.at).getTime() : 0) - (a.at ? new Date(a.at).getTime() : 0),
    );
  }, [revenueData, paidInvoices, incomingTransfers, caseInsuredNames]);

  // The items behind Total Paid (Expenses): settled splits, paid payroll, payroll speed fees, paid sends.
  const expenseRows = useMemo(
    () => [...revenueExpenseRows({ splits: disbursementData, payrollRuns }), ...sendExpenseRows(sentLegs)]
      .sort((a, b) => (b.at ? new Date(b.at).getTime() : 0) - (a.at ? new Date(a.at).getTime() : 0)),
    [disbursementData, payrollRuns, sentLegs],
  );

  const stats = useMemo(() => {
    const checkIncoming = revenueData?.reduce((sum, item) => sum + Number(item.amount || 0), 0) || 0;
    const invoiceIncoming = (paidInvoices ?? []).reduce((sum, invoice) => sum + invoice.amountCents, 0) / 100;
    const partnerIncoming = incomingRevenueTotal(incomingTransfers).total;
    const totalIncoming = checkIncoming + invoiceIncoming + partnerIncoming;
    const disbursementOutgoing = disbursementData?.reduce((sum, item) => sum + Number(item.amount || 0), 0) || 0;
    const payroll = payrollExpenseTotal(payrollRuns);
    // Speed fees are not charged by ChecksOps or stored; derived from each paid run's speed.
    const speedFees = payrollSpeedFeeExpenseTotal(payrollRuns);
    const sends = sendExpenseTotal(sentLegs);
    const totalOutgoing = disbursementOutgoing + payroll.total + speedFees.total + sends.total;
    const profit = totalIncoming - totalOutgoing;
    const margin = totalIncoming > 0 ? (profit / totalIncoming) * 100 : 0;

    return { totalIncoming, disbursementOutgoing, payrollOutgoing: payroll.total, payrollCount: payroll.count, speedFeeOutgoing: speedFees.total, speedFeeCount: speedFees.count, sendOutgoing: sends.total, sendCount: sends.count, totalOutgoing, profit, margin };
  }, [revenueData, paidInvoices, incomingTransfers, disbursementData, payrollRuns, sentLegs]);

  // Total Paid view: the same rows in two sections whose subtotals add up to the tile.
  const outgoing = useMemo(() => outgoingSections(expenseRows), [expenseRows]);

  // Net Profit view: one row per claim check file, then the money tied to no file, in cents.
  const profitByFile = useMemo(
    () => fileProfit({
      checks: revenueData,
      caseInsuredNames,
      splits: disbursementData,
      sentLegs,
      incomingTransfers,
      payrollCents: toCents(payrollExpenseTotal(payrollRuns).total) + toCents(payrollSpeedFeeExpenseTotal(payrollRuns).total),
      paidInvoiceCents: (paidInvoices ?? []).reduce((sum, invoice) => sum + invoice.amountCents, 0),
    }),
    [revenueData, caseInsuredNames, disbursementData, sentLegs, incomingTransfers, payrollRuns, paidInvoices],
  );
  const profitTotals = useMemo(() => {
    const moneyIn = profitByFile.unallocated.reduce((sum, line) => sum + Math.max(line.amountCents, 0), 0);
    const moneyOut = profitByFile.unallocated.reduce((sum, line) => sum + Math.max(-line.amountCents, 0), 0);
    return { receivedCents: profitByFile.filesReceivedCents + moneyIn, paidOutCents: profitByFile.filesPaidOutCents + moneyOut };
  }, [profitByFile]);

  // Excel and PDF of the whole report (Summary, Revenue Sources, Disbursements, Payroll, Profit by
  // file), whichever tile is open, with the shared report writers (as the Outstanding tab exports).
  const [exporting, setExporting] = useState<ReportExportKind | null>(null);
  const exportReport = async (kind: ReportExportKind) => {
    setExporting(kind);
    try {
      const { reportTablesPdf, reportTablesXlsx, reportFileName, PDF_MIME, XLSX_MIME } = await import("@/lib/payments/recipientReportExport");
      const { downloadReportFile } = await import("@/lib/depositedChecksExport");
      const { revenueProfitReportHeader, revenueProfitTables } = await import("@/lib/payments/revenueProfitExport");
      const now = new Date();
      const header = { companyName: tenant?.name ?? "", asOfLabel: `As of ${format(now, "MM/dd/yyyy")}` };
      const payroll = payrollExpenseTotal(payrollRuns);
      const speedFees = payrollSpeedFeeExpenseTotal(payrollRuns);
      const sends = sendExpenseTotal(sentLegs);
      // The parts of the two tiles in cents, from the rows the tiles add up.
      const tables = revenueProfitTables({
        ...header,
        parts: {
          depositedChecksCents: (revenueData ?? []).reduce((sum, item) => sum + toCents(item.amount), 0),
          paidInvoicesCents: (paidInvoices ?? []).reduce((sum, invoice) => sum + invoice.amountCents, 0),
          partnerPaymentsCents: toCents(incomingRevenueTotal(incomingTransfers).total),
          settledDisbursementsCents: (disbursementData ?? []).reduce((sum, item) => sum + toCents(item.amount), 0),
          paymentsSentCents: toCents(sends.total),
          paymentsSentCount: sends.count,
          payrollCents: toCents(payroll.total),
          payrollSpeedFeesCents: toCents(speedFees.total),
          payrollSpeedFeeCount: speedFees.count,
        },
        revenueSources,
        expenseRows,
        profit: profitByFile,
        formatCarrier: displayCase,
      });
      const report = revenueProfitReportHeader(header);
      const name = reportFileName(["revenue-profit", format(now, "yyyy-MM-dd")], kind);
      if (kind === "pdf") downloadReportFile(reportTablesPdf(tables, report), name, PDF_MIME);
      else downloadReportFile(await reportTablesXlsx(tables, report.title), name, XLSX_MIME);
    } catch (e) {
      toast({ title: "Export failed", description: e instanceof Error ? e.message : String(e), variant: "destructive" });
    } finally {
      setExporting(null);
    }
  };
  // The sent and partner payment reads do not hold the page back, but an export waits for them.
  const exportLoading = revenueLoading || disbursementLoading || invoicesLoading || payrollLoading || sentLegsLoading || incomingTransfersLoading;
  const nothingToExport = revenueSources.length === 0 && expenseRows.length === 0 && profitByFile.files.length === 0;
  const exportBar = (
    <div className="flex justify-end" data-revenue-export>
      <ReportExportMenu onExport={exportReport} busy={exporting} disabled={exportLoading || nothingToExport} label="Export Revenue & Profit" />
    </div>
  );

  if (revenueLoading || disbursementLoading || invoicesLoading || payrollLoading) {
    return (
      <div className="space-y-4">
        {exportBar}
        <div className="grid gap-4 md:grid-cols-3">
          {[1, 2, 3].map((i) => (
            <Card key={i}>
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <Skeleton className="h-4 w-[100px]" />
              </CardHeader>
              <CardContent>
                <Skeleton className="h-8 w-[120px] mb-1" />
                <Skeleton className="h-4 w-[80px]" />
              </CardContent>
            </Card>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {exportBar}
      <div className="grid gap-4 md:grid-cols-3">
        <Card {...tileProps("received")}>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Total Received (Revenue)</CardTitle>
            <TrendingUp className="h-4 w-4 text-emerald-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">
              ${stats.totalIncoming.toLocaleString("en-US", { minimumFractionDigits: 2 })}
            </div>
            <p className="text-xs text-muted-foreground">From deposited checks, paid invoices and partner payments</p>
            {tileHint("received", "View revenue sources")}
          </CardContent>
        </Card>

        <Card {...tileProps("paid")}>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Total Paid (Expenses)</CardTitle>
            <TrendingDown className="h-4 w-4 text-rose-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">
              ${stats.totalOutgoing.toLocaleString("en-US", { minimumFractionDigits: 2 })}
            </div>
            {stats.payrollCount > 0 || stats.sendCount > 0 ? (
              <div className="text-xs text-muted-foreground space-y-0.5">
                <p className="flex justify-between gap-2">
                  <span>Settled disbursements</span>
                  <span>${stats.disbursementOutgoing.toLocaleString("en-US", { minimumFractionDigits: 2 })}</span>
                </p>
                {stats.sendCount > 0 && (
                  <p className="flex justify-between gap-2">
                    <span>Payments sent ({stats.sendCount})</span>
                    <span>${stats.sendOutgoing.toLocaleString("en-US", { minimumFractionDigits: 2 })}</span>
                  </p>
                )}
                {stats.payrollCount > 0 && (
                  <p className="flex justify-between gap-2">
                    <span>{PAYROLL_SOURCE_LABEL}</span>
                    <span>${stats.payrollOutgoing.toLocaleString("en-US", { minimumFractionDigits: 2 })}</span>
                  </p>
                )}
                {stats.speedFeeCount > 0 && (
                  <p className="flex justify-between gap-2">
                    <span>{PAYROLL_SPEED_FEES_LABEL} ({stats.speedFeeCount})</span>
                    <span>${stats.speedFeeOutgoing.toLocaleString("en-US", { minimumFractionDigits: 2 })}</span>
                  </p>
                )}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">Settled disbursements, payments sent and payroll</p>
            )}
            {tileHint("paid", "View outgoing payments")}
          </CardContent>
        </Card>

        <Card {...tileProps("profit", "border-primary/20 bg-primary/5")}>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Net Profit</CardTitle>
            <DollarSign className="h-4 w-4 text-primary" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-primary">
              ${stats.profit.toLocaleString("en-US", { minimumFractionDigits: 2 })}
            </div>
            <div className="flex items-center gap-2 mt-1">
              <p className="text-xs text-muted-foreground">Retained earnings</p>
              <Badge variant="outline" className="text-[10px] font-mono py-0 h-4">
                {stats.margin.toFixed(1)}% margin
              </Badge>
            </div>
            {tileHint("profit", "View profit by file")}
          </CardContent>
        </Card>
      </div>

      {view !== "overview" && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-medium" aria-live="polite">
            {view === "received" ? "Revenue sources" : view === "paid" ? "Outgoing payments" : "Net Profit breakdown"}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={() => setView("overview")}>
            Show everything
          </Button>
        </div>
      )}

      {(view === "overview" || view === "received") && (
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base flex items-center gap-2">
            <Wallet className="h-4 w-4" /> Revenue Sources
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-xs text-muted-foreground">
                  <th className="text-left p-3 font-medium">Date Received</th>
                  <th className="text-left p-3 font-medium">Customer / Carrier / Claim</th>
                  <th className="text-left p-3 font-medium">Check / Invoice #</th>
                  <th className="text-right p-3 font-medium">Amount</th>
                  <th className="text-right p-3 font-medium">Status</th>
                </tr>
              </thead>
              <tbody>
                {revenueSources.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="p-8 text-center text-muted-foreground italic">No deposited checks, paid invoices or partner payments found.</td>
                  </tr>
                ) : (
                  revenueSources.map((source) => (
                    <tr key={source.key} className="border-b last:border-0 hover:bg-muted/30 transition-colors">
                      <td className="p-3 text-xs text-muted-foreground whitespace-nowrap">
                        {source.at ? format(new Date(source.at), "MMM d, yyyy") : "—"}
                      </td>
                      <td className="p-3">
                        <p className="font-medium text-xs">{source.title}</p>
                        {source.subtitle && <p className="text-[10px] text-muted-foreground">{source.subtitle}</p>}
                      </td>
                      <td className="p-3 text-xs font-mono">{source.reference}</td>
                      <td className="p-3 text-right font-medium text-sm text-emerald-600">
                        +${source.amount.toLocaleString("en-US", { minimumFractionDigits: 2 })}
                      </td>
                      <td className="p-3 text-right">
                        <Badge variant="outline" className="text-[10px] bg-emerald-500/10 text-emerald-600 border-emerald-500/20">
                          {source.status}
                        </Badge>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>
      )}

      {view === "overview" && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base flex items-center gap-2">
              <TrendingDown className="h-4 w-4" /> Expenses
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <ExpenseTable rows={expenseRows} emptyText="No paid expenses found." />
          </CardContent>
        </Card>
      )}

      {view === "paid" && (
        <>
          <Card data-outgoing-section="disbursements">
            <CardHeader className="pb-2">
              <CardTitle className="text-base flex items-center justify-between gap-2">
                <span className="flex items-center gap-2">
                  <Send className="h-4 w-4" /> Disbursements
                </span>
                <span className="text-sm font-semibold whitespace-nowrap">{formatCents(outgoing.disbursements.totalCents)}</span>
              </CardTitle>
              <p className="text-xs text-muted-foreground">
                Settled disbursements (payments made outside ChecksOps included) and payments sent to partners, vendors and other recipients.
              </p>
            </CardHeader>
            <CardContent className="p-0">
              <ExpenseTable rows={outgoing.disbursements.rows} emptyText="No settled disbursements or sent payments found." />
            </CardContent>
          </Card>

          <Card data-outgoing-section="payroll">
            <CardHeader className="pb-2">
              <CardTitle className="text-base flex items-center justify-between gap-2">
                <span className="flex items-center gap-2">
                  <Users className="h-4 w-4" /> Payroll
                </span>
                <span className="text-sm font-semibold whitespace-nowrap">{formatCents(outgoing.payroll.totalCents)}</span>
              </CardTitle>
              <p className="text-xs text-muted-foreground">Paid payroll and payroll speed fees.</p>
            </CardHeader>
            <CardContent className="p-0">
              <ExpenseTable rows={outgoing.payroll.rows} emptyText="No paid payroll found." />
            </CardContent>
          </Card>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-sm">
            <span className="text-muted-foreground">Disbursements + Payroll = Total Paid</span>
            <span className="font-semibold">{formatCents(outgoing.totalCents)}</span>
          </div>
        </>
      )}

      {view === "profit" && (
        <Card data-profit-by-file>
          <CardHeader className="pb-2">
            <CardTitle className="text-base flex items-center gap-2">
              <FolderOpen className="h-4 w-4" /> Profit by claim check file
            </CardTitle>
            <p className="text-xs text-muted-foreground">
              Received on the file (deposited checks and partner payments for the same claim or insured) minus everything
              paid out of it, settled payments only. Most recent activity first.
            </p>
          </CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-xs text-muted-foreground">
                    <th className="text-left p-2 sm:p-3 font-medium">File</th>
                    <th className="hidden sm:table-cell text-right p-2 sm:p-3 font-medium">Checks</th>
                    <th className="hidden sm:table-cell text-right p-2 sm:p-3 font-medium">Received</th>
                    <th className="hidden sm:table-cell text-right p-2 sm:p-3 font-medium">Paid out</th>
                    <th className="text-right p-2 sm:p-3 font-medium">Profit</th>
                  </tr>
                </thead>
                <tbody>
                  {profitByFile.files.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="p-8 text-center text-muted-foreground italic">No claim check files found.</td>
                    </tr>
                  ) : (
                    profitByFile.files.map((file) => {
                      const label = fileProfitLabel(file, displayCase);
                      return (
                        <tr key={file.key} className="border-b hover:bg-muted/30 transition-colors">
                          <td className="p-2 sm:p-3">
                            <p className="font-medium text-xs break-words">{label.primary}</p>
                            {label.secondary && <p className="text-[10px] text-muted-foreground break-words">{label.secondary}</p>}
                            {file.checkCount === 0 && (
                              <p className="text-[10px] text-muted-foreground" data-partner-payment-only>
                                Partner payment only · no check of its own
                              </p>
                            )}
                            <p className="text-[10px] text-muted-foreground sm:hidden">
                              {file.checkCount === 0 ? "" : `${file.checkCount} ${file.checkCount === 1 ? "check" : "checks"} · `}Received {formatCents(file.receivedCents)} · Paid out {formatCents(file.paidOutCents)}
                            </p>
                          </td>
                          <td className="hidden sm:table-cell p-2 sm:p-3 text-right text-xs">{file.checkCount === 0 ? "—" : file.checkCount}</td>
                          <td className="hidden sm:table-cell p-2 sm:p-3 text-right text-xs whitespace-nowrap">{formatCents(file.receivedCents)}</td>
                          <td className="hidden sm:table-cell p-2 sm:p-3 text-right text-xs whitespace-nowrap">{formatCents(file.paidOutCents)}</td>
                          <td className={cn("p-2 sm:p-3 text-right text-xs font-medium whitespace-nowrap", signedClass(file.profitCents))}>
                            {formatCents(file.profitCents)}
                            {file.marginPct !== null && (
                              <span className="block text-[10px] font-normal text-muted-foreground">{file.marginPct.toFixed(1)}%</span>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                  <tr className="border-b bg-muted/30">
                    <td className="p-2 sm:p-3 text-xs font-medium">
                      Files subtotal ({profitByFile.files.length})
                      <span className="block text-[10px] font-normal text-muted-foreground sm:hidden">
                        Received {formatCents(profitByFile.filesReceivedCents)} · Paid out {formatCents(profitByFile.filesPaidOutCents)}
                      </span>
                    </td>
                    <td className="hidden sm:table-cell p-2 sm:p-3" />
                    <td className="hidden sm:table-cell p-2 sm:p-3 text-right text-xs font-medium whitespace-nowrap">{formatCents(profitByFile.filesReceivedCents)}</td>
                    <td className="hidden sm:table-cell p-2 sm:p-3 text-right text-xs font-medium whitespace-nowrap">{formatCents(profitByFile.filesPaidOutCents)}</td>
                    <td className={cn("p-2 sm:p-3 text-right text-xs font-medium whitespace-nowrap", signedClass(profitByFile.filesProfitCents))}>
                      {formatCents(profitByFile.filesProfitCents)}
                    </td>
                  </tr>
                  {profitByFile.unallocated.map((line) => (
                    <tr key={line.key} className="border-b" data-unallocated-line={line.key}>
                      <td className="p-2 sm:p-3 text-xs text-muted-foreground">{line.label}</td>
                      <td className="hidden sm:table-cell p-2 sm:p-3" />
                      <td className="hidden sm:table-cell p-2 sm:p-3 text-right text-xs whitespace-nowrap">{line.amountCents > 0 ? formatCents(line.amountCents) : "—"}</td>
                      <td className="hidden sm:table-cell p-2 sm:p-3 text-right text-xs whitespace-nowrap">{line.amountCents < 0 ? formatCents(-line.amountCents) : "—"}</td>
                      <td className={cn("p-2 sm:p-3 text-right text-xs font-medium whitespace-nowrap", signedClass(line.amountCents))}>
                        {formatCents(line.amountCents)}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="bg-primary/5">
                    <td className="p-2 sm:p-3 text-sm font-semibold">
                      Net Profit
                      <span className="block text-[10px] font-normal text-muted-foreground sm:hidden">
                        Received {formatCents(profitTotals.receivedCents)} · Paid out {formatCents(profitTotals.paidOutCents)}
                      </span>
                    </td>
                    <td className="hidden sm:table-cell p-2 sm:p-3" />
                    <td className="hidden sm:table-cell p-2 sm:p-3 text-right text-xs font-semibold whitespace-nowrap">{formatCents(profitTotals.receivedCents)}</td>
                    <td className="hidden sm:table-cell p-2 sm:p-3 text-right text-xs font-semibold whitespace-nowrap">{formatCents(profitTotals.paidOutCents)}</td>
                    <td className="p-2 sm:p-3 text-right text-sm font-bold text-primary whitespace-nowrap">{formatCents(profitByFile.netProfitCents)}</td>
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
