import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { AlertTriangle, Loader2, Scale, Users } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/useAuth";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { extractInsuredName } from "@/features/check-command/status";
import { displayCase } from "@/lib/displayCase";
import { outstandingShowDeductible } from "@/lib/companyType";
import { useTenantCompanyType } from "@/lib/tenantCompanyType";
import { OUTSTANDING_CLAIMS_QUERY_KEY, loadOutstandingClaims } from "@/lib/outstandingClaimsLoad";
import {
  OUTSTANDING_PARTNER_ALL,
  OUTSTANDING_PARTNER_NONE,
  applyDeductibleChoice,
  filterOutstandingByPartner,
  filterOutstandingClaimRows,
  outstandingPartnerOptions,
  outstandingTotals,
} from "@/lib/outstandingClaims";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ReportExportMenu, type ReportExportKind } from "@/components/ledger/ReportExportMenu";

const money = (n: number) => `$${Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** This user's stored switch position: "1", "0", or null when never chosen (or storage is unavailable). */
const readStoredDeductible = (key: string): string | null => {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
};

/**
 * Checks → Outstanding (owner 2026-11-17): every claim with a balance above $0 by the claim ledger's
 * own figure (expected minus received), with recoverable depreciation and the deductible. Non-recoverable
 * depreciation is never released, so the ledger's figure leaves it out (owner 2026-12-01). A row opens
 * the claim's most recent check: the check file and its ledger. Excel and PDF as the recipient report.
 */
export default function OutstandingClaimsPanel({
  tenantId,
  companyName,
  searchQuery,
  selectedCheckId,
  onOpenCheck,
  compact,
}: {
  tenantId: string | null;
  companyName?: string | null;
  searchQuery: string;
  selectedCheckId: string | null;
  onOpenCheck: (checkId: string) => void;
  /** The list shares the row with an open check: show fewer columns. */
  compact?: boolean;
}) {
  const { toast } = useToast();
  const { data, isLoading: claimsLoading, error } = useQuery({
    queryKey: [OUTSTANDING_CLAIMS_QUERY_KEY, tenantId],
    enabled: !!tenantId,
    queryFn: () => loadOutstandingClaims(supabase, tenantId!, { insuredNameFromPayeeLine: extractInsuredName }),
  });

  // Deductibles can be left out (owner 2026-11-17: public adjusters and attorneys do not collect deductibles, only
  // contractors do). The choice is this user's, remembered in this browser. Off also takes each claim's deductible
  // out of its expected and outstanding amounts ("it should also adjust the outstanding amount").
  // Until the user chooses, the company type decides (owner 2026-12-01): on for a contractor, off for a public
  // adjuster. Nothing is stored until the user moves the switch, so a later change of company type still applies.
  const { user } = useAuth();
  const deductibleKey = `checksops.outstanding.showDeductible.${user?.id ?? "anonymous"}`;
  const [storedDeductible, setStoredDeductible] = useState<string | null>(() => readStoredDeductible(deductibleKey));
  useEffect(() => {
    setStoredDeductible(readStoredDeductible(deductibleKey));
  }, [deductibleKey]);
  const { companyType, isLoading: companyTypeLoading } = useTenantCompanyType(tenantId);
  const showDeductible = outstandingShowDeductible(storedDeductible, companyType);
  // No stored choice and the company type not read yet: wait (list and switch), so a public adjuster never sees
  // the contractor list or an "on" switch first.
  const deductibleDefaultPending = companyTypeLoading && storedDeductible !== "1" && storedDeductible !== "0";
  const isLoading = claimsLoading || deductibleDefaultPending;
  const changeShowDeductible = useCallback((next: boolean) => {
    setStoredDeductible(next ? "1" : "0");
    try {
      window.localStorage.setItem(deductibleKey, next ? "1" : "0");
    } catch {
      // Storage unavailable (private mode): the choice lasts for this visit only.
    }
  }, [deductibleKey]);

  // Partner filter (owner 2026-11-17): every claim, claims with no partner, or one partner's claims.
  const [partnerFilter, setPartnerFilter] = useState<string>(OUTSTANDING_PARTNER_ALL);
  const baseRows = useMemo(() => applyDeductibleChoice(data?.rows ?? [], showDeductible), [data, showDeductible]);
  const partnerOptions = useMemo(() => outstandingPartnerOptions(baseRows), [baseRows]);
  const withoutPartnerCount = useMemo(() => baseRows.filter((row) => row.partners.length === 0).length, [baseRows]);
  // A partner that is no longer on any outstanding claim (after a refresh) falls back to every claim.
  const activePartnerFilter = partnerFilter === OUTSTANDING_PARTNER_ALL || partnerFilter === OUTSTANDING_PARTNER_NONE
    || partnerOptions.some((p) => p.id === partnerFilter) ? partnerFilter : OUTSTANDING_PARTNER_ALL;
  const partnerFilterLabel = activePartnerFilter === OUTSTANDING_PARTNER_ALL ? null
    : activePartnerFilter === OUTSTANDING_PARTNER_NONE ? "No partner"
      : `Partner: ${partnerOptions.find((p) => p.id === activePartnerFilter)?.name ?? "Partner"}`;
  const rows = useMemo(
    () => filterOutstandingClaimRows(filterOutstandingByPartner(baseRows, activePartnerFilter), searchQuery),
    [baseRows, activePartnerFilter, searchQuery],
  );
  const totals = useMemo(() => outstandingTotals(rows), [rows]);
  const search = searchQuery.trim();

  // Excel and PDF of the list as shown (search applied), like the recipient report.
  const [exporting, setExporting] = useState<ReportExportKind | null>(null);
  const exportShown = async (kind: ReportExportKind) => {
    setExporting(kind);
    try {
      const { reportTablePdf, reportTableXlsx, reportFileName, PDF_MIME, XLSX_MIME } = await import("@/lib/payments/recipientReportExport");
      const { downloadReportFile } = await import("@/lib/depositedChecksExport");
      const { outstandingClaimsTable } = await import("@/lib/outstandingClaims");
      const now = new Date();
      const table = outstandingClaimsTable({
        rows,
        search,
        companyName: companyName ?? "",
        asOfLabel: `As of ${format(now, "MM/dd/yyyy")}`,
        displayName: displayCase,
        showDeductible,
        partnerFilterLabel,
      });
      const name = reportFileName(["outstanding-claims", format(now, "yyyy-MM-dd")], kind);
      if (kind === "pdf") await downloadReportFile(reportTablePdf(table), name, PDF_MIME);
      else await downloadReportFile(await reportTableXlsx(table), name, XLSX_MIME);
    } catch (e) {
      toast({ title: "We couldn't create the export file. Try again.", description: e instanceof Error ? e.message : String(e), variant: "destructive" });
    } finally {
      setExporting(null);
    }
  };

  return (
    <Card className="overflow-hidden">
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm flex items-center gap-2">
            <Scale className="h-4 w-4 text-amber-500" aria-hidden="true" />
            Outstanding
            {!isLoading && !error && (
              <span className="text-xs font-normal text-muted-foreground">
                {totals.count} claim{totals.count === 1 ? "" : "s"} · {money(totals.outstanding)}
              </span>
            )}
          </CardTitle>
          <div className="flex flex-wrap items-center gap-3">
            <Select value={activePartnerFilter} onValueChange={setPartnerFilter} disabled={isLoading || !!error}>
              <SelectTrigger className="h-8 w-[13rem] text-xs" aria-label="Filter outstanding claims by partner">
                <SelectValue placeholder="All partners" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={OUTSTANDING_PARTNER_ALL} className="text-xs">All claims</SelectItem>
                <SelectItem value={OUTSTANDING_PARTNER_NONE} className="text-xs">No partner ({withoutPartnerCount})</SelectItem>
                {partnerOptions.map((partner) => (
                  <SelectItem key={partner.id} value={partner.id} className="text-xs">{partner.name} ({partner.count})</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <div className={`flex items-center gap-2${deductibleDefaultPending ? " invisible" : ""}`}>
              <Switch id="outstanding-show-deductible" checked={showDeductible} onCheckedChange={changeShowDeductible} />
              <Label htmlFor="outstanding-show-deductible" className="text-xs font-normal cursor-pointer">Include deductible</Label>
            </div>
            <ReportExportMenu onExport={exportShown} busy={exporting} disabled={isLoading || !!error || rows.length === 0} label="Export Outstanding claims" />
          </div>
        </div>
        <p className="text-xs text-muted-foreground">
          Claims with a balance above $0: expected (full RCV, less non-recoverable depreciation, plus any expected supplement
          {showDeductible ? "" : ", less the deductible"}) minus the checks received.
          A claim stays here until its balance is $0, even after its check is paid out.
        </p>
      </CardHeader>
      <CardContent className="p-0">
        {data?.incomplete && (
          <div className="mx-4 mb-2 flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs" role="status">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden="true" />
            <span>Not every check could be loaded, so some balances may be higher than the ledger shows. Open the claim to see its ledger.</span>
          </div>
        )}
        {data && !data.partnersLoaded && (
          <div className="mx-4 mb-2 flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs" role="status">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden="true" />
            <span>Partner sharing could not be fully loaded, so some claims may not show their partners.</span>
          </div>
        )}
        {data && !data.sharedLoaded && (
          <div className="mx-4 mb-2 flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs" role="status">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden="true" />
            <span>Checks partners share with you could not all be loaded, so some of their claims may be missing.</span>
          </div>
        )}
        {isLoading ? (
          <div className="flex items-center justify-center gap-2 p-8 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading outstanding claims…
          </div>
        ) : error ? (
          <div className="p-8 text-center text-sm text-destructive" role="alert">
            Outstanding claims could not be loaded. {error instanceof Error ? error.message : ""}
          </div>
        ) : rows.length === 0 ? (
          <div className="p-8 text-center text-sm text-muted-foreground">
            {search ? `No outstanding claims match "${search}".`
              : partnerFilterLabel ? `No outstanding claims for this filter (${partnerFilterLabel}).`
                : "No claims have an outstanding balance."}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="text-xs">Claim</TableHead>
                  {!compact && <TableHead className="text-xs text-right">Expected</TableHead>}
                  {!compact && <TableHead className="text-xs text-right">Received</TableHead>}
                  {!compact && <TableHead className="text-xs text-right whitespace-nowrap">Recoverable Dep.</TableHead>}
                  {!compact && showDeductible && <TableHead className="text-xs text-right">Deductible</TableHead>}
                  <TableHead className="text-xs text-right">Outstanding</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => {
                  const isSelected = selectedCheckId === row.openCheckId;
                  const label = `Open claim ${row.claimNumber ?? "with no claim number"}: check file and ledger`;
                  return (
                    <TableRow
                      key={row.claimId}
                      role="button"
                      tabIndex={0}
                      aria-label={label}
                      aria-pressed={isSelected}
                      className={`cursor-pointer ${isSelected ? "bg-primary/5" : ""}`}
                      onClick={() => onOpenCheck(row.openCheckId)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onOpenCheck(row.openCheckId);
                        }
                      }}
                    >
                      <TableCell className="py-2">
                        <div className="text-sm font-medium">{row.claimNumber ? `#${row.claimNumber}` : "No claim number"}</div>
                        <div className="text-xs text-muted-foreground">
                          {row.policyholderName ? displayCase(row.policyholderName) : "Unknown insured"}
                          {" · "}{row.checkCount} check{row.checkCount === 1 ? "" : "s"}
                        </div>
                        {row.partners.length > 0 && (
                          <div className="text-xs text-muted-foreground">
                            <Users className="mr-1 inline h-3 w-3 align-[-2px]" aria-hidden="true" />
                            <span className="sr-only">Partners: </span>
                            {row.partners.map((p) => p.name).join(", ")}
                          </div>
                        )}
                        {compact && (
                          <div className="text-xs text-muted-foreground tabular-nums">
                            {money(row.received)} of {money(row.expected)} · Dep. {money(row.recoverableDepreciation)}
                            {showDeductible ? ` · Ded. ${money(row.deductible)}` : ""}
                          </div>
                        )}
                      </TableCell>
                      {!compact && <TableCell className="py-2 text-right text-sm tabular-nums">{money(row.expected)}</TableCell>}
                      {!compact && <TableCell className="py-2 text-right text-sm tabular-nums">{money(row.received)}</TableCell>}
                      {!compact && <TableCell className="py-2 text-right text-sm tabular-nums">{money(row.recoverableDepreciation)}</TableCell>}
                      {!compact && showDeductible && <TableCell className="py-2 text-right text-sm tabular-nums">{money(row.deductible)}</TableCell>}
                      <TableCell className="py-2 text-right text-sm font-semibold tabular-nums text-amber-600">{money(row.outstanding)}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
              <TableFooter>
                <TableRow>
                  <TableCell className="py-2 text-xs font-semibold">Total ({totals.count})</TableCell>
                  {!compact && <TableCell className="py-2 text-right text-xs font-semibold tabular-nums">{money(totals.expected)}</TableCell>}
                  {!compact && <TableCell className="py-2 text-right text-xs font-semibold tabular-nums">{money(totals.received)}</TableCell>}
                  {!compact && <TableCell className="py-2 text-right text-xs font-semibold tabular-nums">{money(totals.recoverableDepreciation)}</TableCell>}
                  {!compact && showDeductible && <TableCell className="py-2 text-right text-xs font-semibold tabular-nums">{money(totals.deductible)}</TableCell>}
                  <TableCell className="py-2 text-right text-xs font-semibold tabular-nums">{money(totals.outstanding)}</TableCell>
                </TableRow>
              </TableFooter>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
