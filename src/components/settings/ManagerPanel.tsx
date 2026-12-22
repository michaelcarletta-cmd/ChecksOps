import { lazy, Suspense, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowDownToLine, Banknote, Building2, FileBarChart, RotateCcw, Search, ShieldAlert } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { ListSkeleton } from "@/components/shell";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { getEffectiveStatus } from "@/features/check-command/status";
import type { CheckItem } from "@/features/check-command/types";
import { SHOW_CHECKALT } from "@/lib/depositRails";
import { fetchSharedChecksForQueue } from "@/lib/sharedChecksRead";

const PendingApprovalDeposits = lazy(() =>
  import("@/components/settings/CheckAltSettings").then((m) => ({ default: m.PendingApprovalDeposits })),
);
const BankDepositReconciliation = lazy(() => import("@/components/deposit-ops/BankDepositReconciliation"));
const ReturnedChecksPanel = lazy(() =>
  import("@/components/checks/ReturnedChecksPanel").then((m) => ({ default: m.ReturnedChecksPanel })),
);
const MortgageCompaniesDirectory = lazy(() =>
  import("@/components/checks/MortgageCompaniesDirectory").then((m) => ({ default: m.MortgageCompaniesDirectory })),
);
const SendHomeownerUploadLink = lazy(() =>
  import("@/components/homeowner-ledger/SendHomeownerUploadLink").then((m) => ({ default: m.SendHomeownerUploadLink })),
);
const HomeownerSubmittedChecksInbox = lazy(() =>
  import("@/components/homeowner-ledger/HomeownerSubmittedChecksInbox").then((m) => ({ default: m.HomeownerSubmittedChecksInbox })),
);
const DepositReports = lazy(() =>
  import("@/components/deposit-ops/DepositReports").then((m) => ({ default: m.DepositReports })),
);

const TabLoader = () => (
  <div className="py-2">
    <ListSkeleton rows={6} />
  </div>
);

/** The sections filtered by the search box here; the others have their own search or none. */
const SEARCHED_SECTIONS = ["bank_deposits", "returned"];

/**
 * Settings → Manager (owner 2026-12-22: moved here from the Checks page). Partners is not in it: that
 * lives only in Settings → Partners. Reissue opens its list on the Checks page, where the check file is.
 */
export function ManagerPanel({ tenantId, basePath }: { tenantId: string; basePath: string }) {
  const navigate = useNavigate();
  const [section, setSection] = useState(SHOW_CHECKALT ? "pending_approvals" : "reports");
  const [searchQuery, setSearchQuery] = useState("");

  // Open bank returns drive the Returned badge: a lightweight count query.
  const { data: returnedCount = 0 } = useQuery({
    queryKey: ["returned-checks-count", tenantId],
    queryFn: async () => {
      const { count, error } = await supabase
        .from("check_intake_items")
        .select("id", { count: "exact", head: true })
        .eq("tenant_id", tenantId)
        .not("returned_at", "is", null)
        .is("return_resolved_at", null);
      if (error) throw error;
      return count ?? 0;
    },
  });

  // The Reissue badge counts what the Reissue list shows: this company's checks and the ones shared with it.
  const { data: ownReissueRows = [] } = useQuery({
    queryKey: ["manager-reissue-checks", tenantId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("check_intake_items")
        .select("id, status, check_stage, partner_status, external_origin")
        .eq("tenant_id", tenantId)
        .or("status.eq.reissue_requested,partner_status.eq.reissue_requested");
      if (error) throw error;
      return ((data ?? []) as unknown as CheckItem[]).filter((c) => c.check_stage !== "deposited");
    },
  });
  const { data: sharedChecks = [] } = useQuery({
    queryKey: ["shared-with-me-checks", tenantId],
    queryFn: async () =>
      (await fetchSharedChecksForQueue(supabase, tenantId)) as unknown as (CheckItem & { _shared: true; _sourceTenantName: string })[],
  });
  const reissueCount = useMemo(
    () =>
      new Set(
        [...ownReissueRows, ...sharedChecks]
          .filter((c) => getEffectiveStatus(c) === "reissue_requested")
          .map((c) => c.id),
      ).size,
    [ownReissueRows, sharedChecks],
  );

  return (
    <Tabs value={section} onValueChange={setSection}>
      <TabsList className="h-auto w-full flex-wrap justify-start gap-1 rounded-2xl bg-muted p-1">
        {SHOW_CHECKALT && (
          <>
            <TabsTrigger value="pending_approvals" className="text-xs gap-1"><ShieldAlert className="h-3 w-3" />Waiting on Deposit</TabsTrigger>
            <TabsTrigger value="bank_deposits" className="text-xs gap-1"><Banknote className="h-3 w-3" />Bank Deposits</TabsTrigger>
          </>
        )}
        <TabsTrigger value="returned" className="text-xs gap-1"><RotateCcw className="h-3 w-3" />Returned{returnedCount > 0 ? ` (${returnedCount})` : ""}</TabsTrigger>
        <TabsTrigger value="mortgage_cos" className="text-xs gap-1"><Building2 className="h-3 w-3" />Mortgage Cos</TabsTrigger>
        <button
          type="button"
          onClick={() => navigate(`${basePath}/checks?tab=reissue`)}
          className="text-xs gap-1 inline-flex items-center justify-center whitespace-nowrap rounded-sm px-3 py-1.5 font-medium ring-offset-background transition-all hover:bg-background/60"
        >
          <RotateCcw className="h-3 w-3" />Reissue{reissueCount > 0 ? ` (${reissueCount})` : ""}
        </button>
        <TabsTrigger value="homeowner_uploads" className="text-xs gap-1"><ArrowDownToLine className="h-3 w-3 rotate-180" />Homeowner Uploads</TabsTrigger>
        <TabsTrigger value="reports" className="text-xs gap-1"><FileBarChart className="h-3 w-3" />Reports</TabsTrigger>
      </TabsList>

      {SEARCHED_SECTIONS.includes(section) && (
        <div className="relative mt-3">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
          <Input
            aria-label="Search checks"
            placeholder="Search by name, claim #, check #, carrier, or amount..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="pl-9"
          />
        </div>
      )}

      <Suspense fallback={<TabLoader />}>
        {SHOW_CHECKALT && (
          <>
            <TabsContent value="pending_approvals" className="mt-3">
              <PendingApprovalDeposits />
            </TabsContent>
            <TabsContent value="bank_deposits" className="mt-3">
              <BankDepositReconciliation searchQuery={searchQuery} />
            </TabsContent>
          </>
        )}
        <TabsContent value="returned" className="mt-3">
          <ReturnedChecksPanel searchQuery={searchQuery} />
        </TabsContent>
        <TabsContent value="mortgage_cos" className="mt-3">
          <MortgageCompaniesDirectory />
        </TabsContent>
        <TabsContent value="homeowner_uploads" className="mt-3 space-y-4">
          <SendHomeownerUploadLink />
          <HomeownerSubmittedChecksInbox
            tenantId={tenantId}
            onCheckCreated={(id) => {
              // Trigger OCR for the new check (not partner ingest).
              supabase.functions.invoke("check-ocr-intake", {
                body: { check_id: id, checkId: id },
              }).catch(console.error);
              // Open it in Review on the Checks page.
              navigate(`${basePath}/checks?tab=review`, { state: { reviewCheckId: id } });
            }}
          />
        </TabsContent>
        <TabsContent value="reports" className="mt-3">
          <DepositReports />
        </TabsContent>
      </Suspense>
    </Tabs>
  );
}
