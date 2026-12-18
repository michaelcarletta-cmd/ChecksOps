import { Fragment, lazy, Suspense, useState, useMemo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { useStepUp } from "@/hooks/useStepUp";
import {
  DEPOSIT_PHASE_LABEL,
  runCheckAltDepositClick,
  type DepositPhase,
} from "@/lib/checkaltDepositOrchestrator";
import { BANK_NOT_CONFIRMED_USER_ERROR } from "@/lib/awsCheckAltMoneyPath";
import { useVirtualizer } from "@tanstack/react-virtual";

import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { DEPOSITS_DISABLED_MESSAGE, useTenantDepositsEnabled } from "@/lib/tenantDeposits";
import { DepositsDisabledNotice } from "@/components/deposit-ops/DepositsDisabledNotice";
import { supabase } from "@/integrations/supabase/client";
import { isAwsStaging, awsApiBaseUrl } from "@/lib/awsStaging";
import { CheckAltImageComplianceCard } from "@/components/checks/CheckAltImageComplianceCard";
import { ChecksHeaderOperatingBalance } from "@/components/checks/ChecksHeaderOperatingBalance";
import { getFunctionErrorMessage } from "@/lib/edgeFunctionError";
import { FunctionsHttpError, FunctionsRelayError, FunctionsFetchError } from "@supabase/supabase-js";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/useAuth";
import { isPlatformOwner } from "@/lib/masterMerchant";
import { useTenantFilter } from "@/hooks/useTenantFilter";
import { useTenant } from "@/contexts/TenantContext";
import { endorsementCompanyNameForCheck } from "@/lib/endorsementCompanyName";
import { useAwsPollingFallback } from "@/hooks/useAwsPollingFallback";
import { fetchSharedChecksForQueue } from "@/lib/sharedChecksRead";
import {
  PARTNER_CHECK_ENDORSEMENTS,
  PARTNER_CHECK_PAYEES,
  attachPartnerPayees,
  selectOwnerThenPartner,
} from "@/lib/partnerSafeReads";
import { mapLaneFundsReceived } from "@/lib/fundsReceived";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Upload, FileCheck, Clock, AlertTriangle, CheckCircle2,
  Send, Eye, Users, Building2, Shield, ChevronRight,
  RefreshCw, Banknote, ClipboardCheck, RotateCcw, Printer, Landmark, Trash2, Search,
  FileImage, Undo2, HelpCircle, X as XIcon, Loader2 as Loader2Icon,
  MessageSquare, ArrowLeft, ShieldAlert,
} from "lucide-react";
import { useIsMobile } from "@/hooks/use-mobile";
import { useListViewState } from "@/hooks/useListViewState";
import { isNativeApp, playPanelEntrance, playSectionEntrance } from "@/lib/nativeApp";
import { preloadWhenIdle } from "@/lib/preloadWhenIdle";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { toast as sonnerToast } from "sonner";
import { Pencil, Check as CheckIcon, X, Plus } from "lucide-react";
import { format } from "date-fns";
import { formatIssueDateDisplay, toDateInputValue } from "@/lib/issueDate";

// Eager: default tab and inline panels
import { CheckReviewQueue, ReviewDecisionPanel } from "@/components/check-review/CheckReviewConsole";
import { CheckDashboardCards } from "@/components/check-review/CheckDashboardCards"; // kept for potential future use

import { useCanMoveChecks, useCheckAltAccess, useTenantMemberships } from "@/hooks/useCanMoveChecks";
import { checkAltAccessState } from "@/lib/checkAltOperatorAccess";
import { CheckAltAccessNote } from "@/components/checks/CheckAltAccessNote";
import { DepositImageViewer } from "@/components/checks/DepositImageViewer";
import { ViewCheckImageButton } from "@/components/checks/ViewCheckImageButton";
import { toStorageObjectPath } from "@/lib/storagePath";
import {
  assertCleanBackOriginalPath,
  depositApprovalPatch,
  isGeneratedBackArtifactPath,
  recoverCleanBackOriginalPath,
  resolveCleanBackOriginalPath,
  type CleanBackOriginalAudit,
  type CleanBackOriginalRecord,
} from "@/lib/checkImageInvariants";
import { AdminDeleteCheckButton } from "@/components/checks/AdminDeleteCheckButton";
import { ReuploadCheckImageButton } from "@/components/checks/ReuploadCheckImageButton";
import { MORTGAGE_COMPANY_PAYEE_TYPE, mortgageCompanyNamesToSave } from "@/lib/mortgageCompaniesOnCheck";
import { CheckImageCropper } from "@/components/checks/CheckImageCropper";
import { endorsementOverrideAtGuide, type EndorsementPhotoGuideBox } from "@/lib/endorsementPhotoGuide";
import { EndorsementOverride } from "@/lib/endorsementLayout";
import { LossDraftDetailPanel } from "@/components/loss-draft/LossDraftDetailPanel";
import { ArrowDownToLine, FileBarChart, Loader2 } from "lucide-react";
import { ListSkeleton } from "@/components/shell";

// Help moved to Settings → ChecksOps Guide
import { ShareCheckDialog } from "@/components/check-review/ShareCheckDialog";
import { CashJobReviewLink } from "@/components/cash-jobs/CashJobReviewLink";
import { MarkCheckReturnedDialog } from "@/components/checks/MarkCheckReturnedDialog";
import { SharedChecksBadge } from "@/components/check-review/SharedChecksBadge";
import { PartnerPaidOutBadge } from "@/components/check-review/PartnerPaidOutBadge";
import { DepositStatusPanel } from "@/components/check-review/DepositStatusPanel";
import { SignatureStatusPanel } from "@/components/check-review/SignatureStatusPanel";
import { ReviewSettlementTab } from "@/components/check-review/ReviewSettlementTab";
import { confirmDepositWithSharesOverCheck } from "@/lib/payments/depositShareWarning";
import { PostHomeownerUpdateCard } from "@/components/homeowner-ledger/PostHomeownerUpdateCard";
import { Share2, CalendarRange, Scale } from "lucide-react";
import { CheckProjectScheduleTab } from "@/components/homeowner-ledger/CheckProjectScheduleTab";
import { ShieldCheck } from "lucide-react";
import { CheckValidityBadge } from "@/components/checks/CheckValidityBadge";
import { checkValidityWarning } from "@/lib/checkValidity";
import { SendPaymentPanel } from "@/components/payments/SendPaymentPanel";
import { FundsTab as IncomingFundsTab } from "@/components/payments/FundsTab";
import { ClaimLedgerCard } from "@/components/payments/ClaimLedgerCard";
import { OUTSTANDING_CLAIMS_QUERY_KEY } from "@/lib/outstandingClaimsLoad";
import { ClaimCashFlowCard } from "@/components/loss-draft/ClaimCashFlowCard";




// Lazy-loaded: heavy tab-only / dialog-only modules (each becomes its own JS chunk)
const loadReturnedChecksPanel = () =>
  import("@/components/checks/ReturnedChecksPanel").then(m => ({ default: m.ReturnedChecksPanel }));
const ReturnedChecksPanel = lazy(loadReturnedChecksPanel);
// Checks → Outstanding (owner 2026-11-17): claims with a balance above $0 by the claim ledger's figure.
const loadOutstandingClaimsPanel = () =>
  import("@/components/checks/OutstandingClaimsPanel");
const OutstandingClaimsPanel = lazy(loadOutstandingClaimsPanel);
const loadLossDraftDashboard = () =>
  import("@/components/loss-draft/LossDraftDashboard").then(m => ({ default: m.LossDraftDashboard }));
const LossDraftDashboard = lazy(loadLossDraftDashboard);
// Endorsement adjuster is a core operational action — load eagerly so the
// button responds instantly. Keeping it out of a lazy chunk avoids the
// intermittent "click does nothing" behavior when the chunk was slow to fetch.
import { EndorsementAdjuster } from "@/components/checks/EndorsementAdjuster";
import { SHOW_CHECKALT } from "@/lib/depositRails";
import {
  depositChecksInSequence,
  describeBulkDepositSummary,
  describeResendSummary,
  fetchEndorsementsForChecks,
  isBulkSelectLane,
  resendEndorsementEmails,
} from "@/lib/checkBulkActions";
const preloadEndorsementAdjuster = () => Promise.resolve();

/**
 * The check detail row. `tenants(name)` is the check OWNER's Company Name (on
 * AWS it is served from tenants_public, so a partner viewing a shared check
 * reads it too): the endorsement preview shows the same name the server stamps.
 */
const CHECK_DETAIL_SELECT =
  "*, check_payees(*), checkalt_deposits(id, status, submitted_at, approved_at, updated_at, last_status_payload), tenants(name)";
const loadEndorsementChecklist = () =>
  import("@/components/check-review/EndorsementChecklist").then(m => ({ default: m.EndorsementChecklist }));
const EndorsementChecklist = lazy(loadEndorsementChecklist);
const loadSharedCheckEndorsements = () =>
  import("@/components/check-review/SharedCheckEndorsements").then(m => ({ default: m.SharedCheckEndorsements }));
const SharedCheckEndorsements = lazy(loadSharedCheckEndorsements);
const loadCheckFilesSection = () =>
  import("@/components/check-review/CheckFilesSection").then(m => ({ default: m.CheckFilesSection }));
const CheckFilesSection = lazy(loadCheckFilesSection);
// DTP status/badge moved into the Files tab — signed DTP PDFs live in check_files.
const loadDepositPacketGenerator = () =>
  import("@/components/check-review/DepositPacketGenerator").then(m => ({ default: m.DepositPacketGenerator }));
const DepositPacketGenerator = lazy(loadDepositPacketGenerator);
const loadDepositReports = () =>
  import("@/components/deposit-ops/DepositReports").then(m => ({ default: m.DepositReports }));
const DepositReports = lazy(loadDepositReports);
const loadTenantPartnerManager = () =>
  import("@/components/white-label/TenantPartnerManager").then(m => ({ default: m.TenantPartnerManager }));
const TenantPartnerManager = lazy(loadTenantPartnerManager);
const loadHomeownerSubmittedChecksInbox = () =>
  import("@/components/homeowner-ledger/HomeownerSubmittedChecksInbox").then(m => ({ default: m.HomeownerSubmittedChecksInbox }));
const HomeownerSubmittedChecksInbox = lazy(loadHomeownerSubmittedChecksInbox);
const loadSendHomeownerUploadLink = () =>
  import("@/components/homeowner-ledger/SendHomeownerUploadLink").then(m => ({ default: m.SendHomeownerUploadLink }));
const SendHomeownerUploadLink = lazy(loadSendHomeownerUploadLink);
const loadMortgageCompaniesDirectory = () =>
  import("@/components/checks/MortgageCompaniesDirectory").then(m => ({ default: m.MortgageCompaniesDirectory }));
const MortgageCompaniesDirectory = lazy(loadMortgageCompaniesDirectory);
const loadPendingApprovalDeposits = () =>
  import("@/components/settings/CheckAltSettings").then(m => ({ default: m.PendingApprovalDeposits }));
const PendingApprovalDeposits = lazy(loadPendingApprovalDeposits);
const loadBankDepositReconciliation = () =>
  import("@/components/deposit-ops/BankDepositReconciliation");
const BankDepositReconciliation = lazy(loadBankDepositReconciliation);
const loadLossPreventionPanel = () =>
  import("@/components/check-review/LossPreventionPanel").then(m => ({ default: m.LossPreventionPanel }));
const LossPreventionPanel = lazy(loadLossPreventionPanel);
const loadCheckMessagesPanel = () =>
  import("@/components/check-messages/CheckMessagesPanel").then(m => ({ default: m.CheckMessagesPanel }));
const CheckMessagesPanel = lazy(loadCheckMessagesPanel);
const loadCheckMessageThread = () =>
  import("@/components/check-messages/CheckMessageThread").then(m => ({ default: m.CheckMessageThread }));
const CheckMessageThread = lazy(loadCheckMessageThread);
const loadSharedCheckThread = () =>
  import("@/components/check-review/SharedCheckThread").then(m => ({ default: m.SharedCheckThread }));
const SharedCheckThread = lazy(loadSharedCheckThread);

/** The tab sections and the check panel's parts, fetched in the background once the page is idle. */
const SECTION_LOADERS: Array<() => Promise<unknown>> = [
  loadReturnedChecksPanel,
  loadOutstandingClaimsPanel,
  loadLossDraftDashboard,
  loadEndorsementChecklist,
  loadSharedCheckEndorsements,
  loadCheckFilesSection,
  loadDepositPacketGenerator,
  loadDepositReports,
  loadTenantPartnerManager,
  loadHomeownerSubmittedChecksInbox,
  loadSendHomeownerUploadLink,
  loadMortgageCompaniesDirectory,
  loadPendingApprovalDeposits,
  loadBankDepositReconciliation,
  loadLossPreventionPanel,
  loadCheckMessagesPanel,
  loadCheckMessageThread,
  loadSharedCheckThread,
];
/**
 * How long the check panel's slide-in lasts when it opens (WEB_PANEL_OPEN_TIMING, nativeApp.ts).
 * Building a check's full panel is heavy; done in the same moment as the panel opens, it blocks the
 * page (measured 2026-11-18 with the processor slowed 4x: a 229ms freeze). So the panel opens with
 * its light loading shape and builds the check once the slide has finished.
 */
const PANEL_OPEN_MS = 340;

/**
 * Mounted when the panel opens: shows the loading shape while the column widens, then builds its
 * children and lets them fade in. Already shown (switching to another check), it builds at once.
 * In the app with reduced motion nothing slides, so it builds at once too.
 */
function BuildAfterOpening({ children, bare = false }: { children: ReactNode; bare?: boolean }) {
  const [built, setBuilt] = useState(() =>
    // In the app with reduced motion nothing slides, so the check builds at once; the website always
    // slides (owner 2026-11-18).
    typeof window === "undefined" || (isNativeApp() && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true),
  );
  useEffect(() => {
    if (built) return;
    const timer = window.setTimeout(() => setBuilt(true), PANEL_OPEN_MS);
    return () => window.clearTimeout(timer);
  }, [built]);
  if (!built) return <CheckDetailPanelSkeleton bare={bare} />;
  return <div data-check-arrive="">{children}</div>;
}

/** The check panel's shape while its check loads: header, image and detail rows. */
function CheckDetailPanelSkeleton({ bare = false }: { bare?: boolean }) {
  // bare: inside a card that is already drawn (the Review panel), without a second border.
  return (
    <Card className={`check-panel-skeleton${bare ? " border-0 shadow-none" : ""}`} aria-busy="true" aria-label="Loading check">
      <CardHeader className="pb-3 space-y-2">
        <Skeleton className="h-5 w-2/5" />
        <Skeleton className="h-3.5 w-1/4" />
      </CardHeader>
      <CardContent className="space-y-4">
        <Skeleton className="h-40 w-full" />
        <div className="flex gap-2">
          <Skeleton className="h-8 w-24" />
          <Skeleton className="h-8 w-24" />
          <Skeleton className="h-8 w-24" />
        </div>
        <div className="space-y-2.5">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="flex items-center justify-between gap-4">
              <Skeleton className="h-3.5 w-1/4" />
              <Skeleton className="h-3.5 w-1/3" />
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

/** Skeleton shown while a lazy tab/section loads — keeps layout stable vs. a spinner. */
const TabLoader = () => (
  <div className="py-2">
    <ListSkeleton rows={6} />
  </div>
);




/* ------------------------------------------------------------------ */
/*  Types + status helpers (extracted — src/features/check-command)     */
/* ------------------------------------------------------------------ */

import type {
  CheckPayee,
  CheckAltDepositSummary,
  CheckItem,
  CheckEndorsementSummary,
  AuditEntry,
  ClaimOption,
  CheckGroup,
} from "@/features/check-command/types";
import {
  normalizeEndorsementName,
  normalizeEndorsementType,
  matchesAmountQuery,
  normalizeEndorsementStatus,
  mergeEndorsementSummaryRows,
  isMirroredCheck,
  lifecycleRank,
  getEffectiveStatus,
  getEffectiveStatusLabel,
  getLatestCheckAltDeposit,
  getCheckAltStatus,
  extractInsuredName,
  statusColors,
  recommendationConfig,
  payeeTypeIcons,
  endorsementColors,
  endorsementStatusLabel,
  FUNDS_TYPE_OPTIONS,
} from "@/features/check-command/status";
import { useCheckCommandRealtime } from "@/features/check-command/useCheckCommandRealtime";
import { optimisticStage, optimisticRemove } from "@/features/check-command/optimistic";
import { receivedAmount, sharedReleasedReceivedRows } from "@/features/check-command/sharedFundsReleased";
import { groupSplitsByClaim } from "@/features/check-command/groupSplitsByClaim";
import { incomingFundsReceivedRows, partnerPaidOutAt, receivedCheckIds } from "@/lib/payments/transferFinanceRows";
import { useIncomingTransfers, useSharedCheckSourceSends } from "@/hooks/useTransferFinance";
import {
  DISBURSED_SEND_STATUSES,
  SEND_LEG_ROLES,
  disbursedCheckIds,
  sentReleasedRows,
  sentStillDeposited,
  NO_CHECK_SENDS,
  type SendLegLike,
  type SentCheckLike,
} from "@/features/check-command/sentFundsReleased";
import { displayCase, displayCaseOrNull } from "@/lib/displayCase";
import { useDuplicateChecks } from "@/hooks/useDuplicateChecks";
import { DuplicateCheckBadge, DuplicateCheckBanner } from "@/components/checks/DuplicateCheckFlag";
import {
  COMPACT_LIST_SCROLL_CLASS,
  CompactCheckListBody,
  CompactCheckRow,
  CompactClaimGroupHeader,
  compactFundsTypeLabel,
} from "@/components/check-review/CompactCheckList";

/** Title for each check lane, shown like the Review tab's "Manual Review Queue". */
const LANE_TITLES: Record<string, { title: string; icon: typeof Send; accent: string }> = {
  endorsements: { title: "Endorsing", icon: Send, accent: "text-amber-400" },
  ready: { title: "Ready for Deposit", icon: CheckCircle2, accent: "text-emerald-400" },
  deposited: { title: "Deposited", icon: Banknote, accent: "text-primary" },
  reissue: { title: "Reissue Requested", icon: RotateCcw, accent: "text-orange-400" },
};


// Hidden for now (owner 2026-11-18): the large "Deposit Blocked" box at the top of the Endorsements tab, together with its
// "Skip Endorsements — Already Signed" button. The box and its handler stay in the code so it can be switched back on.
const SHOW_DEPOSIT_BLOCKED_BOX = false;

/* ------------------------------------------------------------------ */
/*  Class filter + total bar (shared)                                  */
/* ------------------------------------------------------------------ */

function ClassFilterBar<T>({
  classFilter,
  setClassFilter,
  items,
  getFundsType,
  getAmount,
  itemLabel = "check",
}: {
  classFilter: string;
  setClassFilter: (v: string) => void;
  items: T[];
  getFundsType: (item: T) => string | null | undefined;
  getAmount: (item: T) => number;
  itemLabel?: string;
}) {
  const counts = new Map<string, { count: number; total: number }>();
  items.forEach((it) => {
    const key = getFundsType(it) ?? "unclassified";
    const e = counts.get(key) ?? { count: 0, total: 0 };
    e.count += 1;
    e.total += getAmount(it) || 0;
    counts.set(key, e);
  });
  const visible = classFilter === "all"
    ? items
    : items.filter((it) => (getFundsType(it) ?? "unclassified") === classFilter);
  const visibleTotal = visible.reduce((s, it) => s + (getAmount(it) || 0), 0);
  return (
    <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2 bg-muted/30">
      <span className="text-[11px] font-medium text-muted-foreground tracking-wide">Class</span>
      <Select value={classFilter} onValueChange={setClassFilter}>
        <SelectTrigger className="h-7 w-[220px] text-xs">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">All classes ({items.length})</SelectItem>
          {FUNDS_TYPE_OPTIONS.map((o) => {
            const c = counts.get(o.value);
            if (!c) return null;
            return (
              <SelectItem key={o.value} value={o.value}>
                {o.label} ({c.count})
              </SelectItem>
            );
          })}
          {counts.has("unclassified") && (
            <SelectItem value="unclassified">
              Unclassified ({counts.get("unclassified")!.count})
            </SelectItem>
          )}
        </SelectContent>
      </Select>
      {classFilter !== "all" && (
        <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setClassFilter("all")}>
          Clear
        </Button>
      )}
      <div className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <span className="text-muted-foreground">
          {visible.length} {itemLabel}{visible.length === 1 ? "" : "s"}
        </span>
        <span className="font-semibold tabular-nums text-foreground">
          Total: ${visibleTotal.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
        </span>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Main component                                                     */
/* ------------------------------------------------------------------ */



export default function CheckCommandCenter() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { user } = useAuth();
  const { tenantId, isWhiteLabel, applyFilter } = useTenantFilter();
  const { tenant: pageTenant } = useTenant();
  const canMoveChecks = useCanMoveChecks();
  const isMobile = useIsMobile();
  const listView = useListViewState({ defaultTab: "endorsements" });
  const activeTab = listView.tab;

  const handleTabChange = useCallback((newTab: string) => {
    listView.setTab(newTab);
    setSelectedCheck(null);
    setReviewCheckId(null);
  }, [listView]);
  const [classFilter, setClassFilter] = useState<string>("all");
  const [selectedCheck, setSelectedCheck] = useState<string | null>(null);
  // A link to one check's file (?id=..., optionally with ?tab=...): a tapped push notification
  // opens /{slug}/checks?id=<check id> (NativePushRegistration). Open that check's file, then drop
  // the id from the address so going back or switching tabs behaves as usual.
  const linkedCheckId = listView.selected;
  const { patch: patchListView } = listView;
  useEffect(() => {
    if (!linkedCheckId) return;
    setSelectedCheck(linkedCheckId);
    patchListView({ selected: null }, { replace: true });
  }, [linkedCheckId, patchListView]);
  const [uploadDialogOpen, setUploadDialogOpen] = useState(false);
  const [reviewCheckId, setReviewCheckId] = useState<string | null>(null);
  // Opening a check on Review: the panel opens first; the queue's highlight follows a moment later
  // (deferred), so the click does not wait for the whole queue to redraw.
  const reviewQueueHighlight = useDeferredValue(reviewCheckId);
  const toggleReviewCheck = useCallback((id: string) => setReviewCheckId((curr) => (curr === id ? null : id)), []);
  // On mobile the Review & Decision bar and tabs are sticky. Opening a check or
  // switching tabs keeps the queue's scroll offset, which leaves the panel's
  // first rows (Edit Fields, Claim Ledger title) hidden under those bars.
  const reviewPanelRef = useRef<HTMLDivElement>(null);
  // The check panel slides in each time a check is opened or switched (app and website). Played
  // before the browser paints, so the new check is never seen for a frame before it moves; opening
  // (the panel was closed) waits for the column to widen, switching checks does not.
  const shownPanelRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const current = selectedCheck ?? reviewCheckId;
    const opening = shownPanelRef.current === null;
    shownPanelRef.current = current;
    if (!current) return;
    playPanelEntrance(".check-detail-panel", undefined, undefined, opening);
  }, [selectedCheck, reviewCheckId]);
  // Picking a status tab: its section settles in (the wrapper stays mounted, so no list remounts).
  // Played before the browser paints, so the new tab's content is never seen for a frame first.
  const shownTabRef = useRef(activeTab);
  useLayoutEffect(() => {
    if (shownTabRef.current === activeTab) return;
    shownTabRef.current = activeTab;
    playSectionEntrance("[data-lane-section]");
  }, [activeTab]);
  // Once the page is idle, fetch the code of every tab section and of the check panel's parts, so
  // the first click on a tab or a check does not wait for a download.
  useEffect(() => preloadWhenIdle(SECTION_LOADERS), []);
  const scrollReviewPanelToTop = useCallback(() => {
    if (!isMobile) return;
    requestAnimationFrame(() => reviewPanelRef.current?.scrollIntoView({ block: "start" }));
  }, [isMobile]);
  useEffect(() => {
    if (reviewCheckId) scrollReviewPanelToTop();
  }, [reviewCheckId, scrollReviewPanelToTop]);
  // helpOpen state removed — help moved to Settings → ChecksOps Guide
  const [shareCheckId, setShareCheckId] = useState<string | null>(null);
  const [markReturnedCheck, setMarkReturnedCheck] = useState<{ id: string; label: string } | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [bulkSelected, setBulkSelected] = useState<Set<string>>(new Set());
  const [bulkRunning, setBulkRunning] = useState(false);
  // Phase 9: deposited history is fetched in its own paginated query so the
  // main active-queue query never blows past its 2,000-row cap on tenants
  // with hundreds of thousands of historical deposits. Images stay forever.
  const DEPOSITED_PAGE_SIZE = 200;
  // The active (non-deposited) queue loads at most this many owned rows; past it
  // the lane badges fall back to the server-side stage totals.
  const QUEUE_ROW_CAP = 2000;
  const [depositedLimit, setDepositedLimit] = useState(DEPOSITED_PAGE_SIZE);

  const toggleBulk = useCallback((id: string) => {
    setBulkSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);
  const clearBulk = useCallback(() => setBulkSelected(new Set()), []);

  // Phase 3 + 5: Prefetch check detail on hover/focus so the panel opens
  // instantly. Phase 5 extends this to warm the endorsement summary, audit
  // log, and signed image URLs so images and signatures render without a
  // spinner too.
  const prefetchedDetailRef = useRef<Map<string, number>>(new Map());
  const prefetchCheckDetail = useCallback((id: string) => {
    if (!id) return;
    // Skip if we've prefetched this check in the last 20s — avoids thrashing
    // during scroll/hover flurries.
    const last = prefetchedDetailRef.current.get(id) ?? 0;
    const now = Date.now();
    if (now - last < 20_000) return;
    prefetchedDetailRef.current.set(id, now);

    // 1) Main detail row (payees + deposit status).
    const detailP = qc.prefetchQuery({
      queryKey: ["check-detail", id],
      queryFn: async () => {
        const { data, error } = await supabase
          .from("check_intake_items")
          .select(CHECK_DETAIL_SELECT)
          .eq("id", id)
          .single();
        if (error) throw error;
        return attachPartnerPayees(data, tenantId);
      },
      staleTime: 15_000,
    });

    // 2) Endorsement summary — merged endorsements + payees for the banner.
    qc.prefetchQuery({
      queryKey: ["check-endorsements-summary", id],
      queryFn: async () => {
        const [{ data: endorsementData, error: endorsementError }, { data: payeeData, error: payeeError }] = await Promise.all([
          selectOwnerThenPartner("check_endorsements", PARTNER_CHECK_ENDORSEMENTS, (from) =>
            from
              .select("id, payee_name, payee_type, status, signature_image_url, signature_method, signed_at, created_at")
              .eq("check_id", id),
          ),
          selectOwnerThenPartner("check_payees", PARTNER_CHECK_PAYEES, (from) =>
            from
              .select("id, payee_name, payee_type, endorsement_status, endorsed_at, contact_email, contact_phone, notification_sent_via, notification_sent_at")
              .eq("check_id", id),
          ),
        ]);
        if (endorsementError) throw endorsementError;
        if (payeeError) throw payeeError;
        return mergeEndorsementSummaryRows(
          id,
          (endorsementData ?? []) as CheckEndorsementSummary[],
          (payeeData ?? []) as CheckPayee[],
        );
      },
      staleTime: 15_000,
    });

    // 3) Audit history for the timeline.
    qc.prefetchQuery({
      queryKey: ["check-audit", id],
      queryFn: async () => {
        const { data } = await supabase
          .from("check_audit_log")
          .select("*")
          .eq("check_id", id)
          .order("created_at", { ascending: false });
        return (data ?? []) as AuditEntry[];
      },
      staleTime: 15_000,
    });

    // 4) Signed URLs for front/back images — once the detail row lands so we
    //    know the storage paths. Owner-only path (skip shared checks; those
    //    go through an edge function on open).
    detailP.then(() => {
      const row = qc.getQueryData<any>(["check-detail", id]);
      if (!row) return;
      const rowTenant = row.tenant_id as string | null | undefined;
      const ownerView = !!tenantId && !!rowTenant && rowTenant === tenantId;
      if (!ownerView) return;
      const front = row.front_image_path as string | null | undefined;
      const back = row.back_image_path as string | null | undefined;
      if (front) {
        qc.prefetchQuery({
          queryKey: ["check-front-img", front],
          queryFn: async () => {
            const p = toStorageObjectPath(front);
            if (!p) return null;
            const { data } = await supabase.storage.from("claim-files").createSignedUrl(p, 3600);
            return data?.signedUrl ?? null;
          },
          staleTime: 5 * 60_000,
        });
      }
      if (back) {
        qc.prefetchQuery({
          queryKey: ["check-back-img", back],
          queryFn: async () => {
            const p = toStorageObjectPath(back);
            if (!p) return null;
            const { data } = await supabase.storage.from("claim-files").createSignedUrl(p, 3600);
            return data?.signedUrl ?? null;
          },
          staleTime: 5 * 60_000,
        });
      }
    }).catch(() => { /* prefetch is best-effort */ });
  }, [qc, tenantId]);
  // Select checks / Select all (owner 2026-12-03): only on Endorsing and Ready for Deposit, and never
  // to move a check to another status. Endorsing resends the endorsement emails of the selected
  // checks; Ready for Deposit deposits them through CheckAlt, one after another. See checkBulkActions.ts.
  const bulkSelectLane = isBulkSelectLane(activeTab);
  useEffect(() => { setBulkSelected(new Set()); }, [activeTab]);
  const [bulkProgress, setBulkProgress] = useState<string | null>(null);
  const { requireStepUp: requireBulkStepUp } = useStepUp();
  const bulkCheckAltAccess = useCheckAltAccess();
  const { depositsEnabled: bulkDepositsEnabled } = useTenantDepositsEnabled(tenantId);
  const { data: bulkCheckAltEnabledRaw = false } = useQuery({
    queryKey: ["checkalt-enabled", tenantId],
    queryFn: async () => {
      const { data, error } = await supabase.rpc("is_checkalt_enabled_for_tenant", { _tenant_id: tenantId });
      if (error) throw error;
      return !!data;
    },
    enabled: !!tenantId && activeTab === "ready",
  });
  const canBulkDeposit = SHOW_CHECKALT && bulkCheckAltEnabledRaw && !!tenantId && bulkCheckAltAccess.canOperateIn(tenantId);

  const runBulkResend = useCallback(async (checks: Array<{ id: string; claimId: string | null }>) => {
    if (checks.length === 0) return;
    setBulkRunning(true);
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      if (!token) throw new Error("Not authenticated");
      // The CC the per-payee resend fills in by default: the claim's saved signature CC email.
      const claimOf = new Map(checks.map((c) => [c.id, c.claimId]));
      const claimIds = [...new Set(checks.map((c) => c.claimId).filter(Boolean))] as string[];
      const ccByClaim = new Map<string, string>();
      if (claimIds.length) {
        const { data: claimRows } = await supabase.from("claims").select("id, signature_cc_email").in("id", claimIds);
        for (const claim of (claimRows ?? []) as Array<{ id: string; signature_cc_email?: string | null }>) {
          const cc = String(claim.signature_cc_email ?? "").trim();
          if (cc) ccByClaim.set(claim.id, cc);
        }
      }
      const summary = await resendEndorsementEmails(checks.map((c) => c.id), {
        fetchEndorsements: (ids) => fetchEndorsementsForChecks(supabase, ids),
        sendOne: async (row) => {
          const claimId = claimOf.get(String(row.check_id));
          const cc = claimId ? ccByClaim.get(claimId) : undefined;
          const { error } = await supabase.functions.invoke("check-endorsement", {
            body: { action: "send_endorsement_request", endorsementId: row.id, method: "email", cc: cc ? [cc] : undefined },
            headers: { Authorization: `Bearer ${token}` },
          });
          return { error: error ? await getFunctionErrorMessage(error, "Failed to send endorsement request") : null };
        },
      });
      const told = describeResendSummary(summary);
      if (told.ok) sonnerToast.success(told.title, { description: told.description || undefined });
      else if (summary.sent > 0) sonnerToast.warning(told.title, { description: told.description || undefined });
      else sonnerToast.error(told.title, { description: told.description || undefined });
      if (summary.sent > 0) clearBulk();
    } catch (e: unknown) {
      sonnerToast.error("Could not resend endorsement emails", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBulkRunning(false);
      qc.invalidateQueries({ queryKey: ["check-endorsements-summary"] });
      qc.invalidateQueries({ queryKey: ["check-intake-items"] });
    }
  }, [clearBulk, qc]);

  const runBulkDeposit = useCallback(async (checks: Array<{ id: string; owned: boolean; label: string }>) => {
    if (!checks.length || !user?.id) return;
    if (!bulkDepositsEnabled) {
      sonnerToast.error("Deposits are off", { description: DEPOSITS_DISABLED_MESSAGE });
      return;
    }
    if (!confirm(`Deposit ${checks.length} check${checks.length === 1 ? "" : "s"} with CheckAlt? Each check is sent one after another, the same as clicking Deposit on it.`)) return;
    setBulkRunning(true);
    const labels = new Map(checks.map((c) => [c.id, c.label]));
    try {
      if (!(await confirmDepositWithSharesOverCheck(checks.map((c) => c.id)))) return;
      const summary = await depositChecksInSequence(
        checks,
        (checkId) => runCheckAltDepositClick(checkId, { apiBaseUrl: awsApiBaseUrl(), requireStepUp: requireBulkStepUp }),
        (done, total) => setBulkProgress(done < total ? `Depositing ${done + 1} of ${total}…` : null),
      );
      const told = describeBulkDepositSummary(summary, (id) => labels.get(id) ?? `Check ${id.slice(0, 8)}`);
      if (told.ok) sonnerToast.success(told.title, { description: told.description || undefined });
      else if (summary.submitted.length || summary.held.length) sonnerToast.warning(told.title, { description: told.description || undefined });
      else sonnerToast.error(told.title, { description: told.description || undefined });
      const left = new Set([...summary.failed.map((f) => f.checkId), ...summary.notTried, ...summary.skippedShared]);
      setBulkSelected(left);
    } finally {
      setBulkProgress(null);
      setBulkRunning(false);
      qc.invalidateQueries({ queryKey: ["check-intake-items"] });
      qc.invalidateQueries({ queryKey: ["check-dashboard-counts"] });
      qc.invalidateQueries({ queryKey: ["deposit-items"] });
    }
  }, [user?.id, bulkDepositsEnabled, requireBulkStepUp, qc]);

  // On mobile, scroll to top when a check is opened. Review-panel open is
  // handled by scrollReviewPanelToTop so the two scrolls do not fight.
  useEffect(() => {
    if (isMobile && selectedCheck) {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }, [selectedCheck, isMobile]);

  // Realtime: consolidated in useCheckCommandRealtime (debounced invalidations).
  useCheckCommandRealtime(tenantId);

  const canAccessManager = canMoveChecks;

  // Owner policy: every member of the check's tenant may delete it at any stage
  // through the accepted Delete Check workflow; partners may not. The server
  // checks the check's own tenant.
  const { memberships: deleteMemberships } = useTenantMemberships();
  const canDeleteCheckInTenant = (checkTenantId: string | null | undefined) =>
    !!checkTenantId && deleteMemberships.some(
      (row) => String(row.tenant_id) === String(checkTenantId),
    );


  const { data: checks = [], isLoading } = useQuery({
    queryKey: ["check-intake-items", tenantId],
    queryFn: async () => {
      // Phase 7 perf: explicit slim projection. `SELECT *` on check_intake_items
      // pulls 63 columns per row including large jsonb blobs (raw_ocr_front /
      // raw_ocr_back can be 20-80KB each, plus endorsement_render_meta and
      // encrypted routing/account fields). At 100k+ checks per tenant that
      // payload is what times the queue query out. Enumerate only what the
      // queue UI actually reads; the detail panel refetches the full row.
      const t0 = performance.now();
      const queueColumns = [
        "id",
        "claim_id",
        "tenant_id",
        "front_image_path",
        "back_image_path",
        "carrier_name",
        "check_number",
        "amount",
        "issue_date",
        "expiration_days",
        "detected_claim_number",
        "payee_line",
        "is_multi_payee",
        "ocr_status",
        "deposit_recommendation",
        "deposit_recommendation_reasons",
        "status",
        "check_stage",
        "created_at",
        "updated_at",
        "uploaded_by",
        "reviewed_by",
        "reviewed_at",
        "review_notes",
        "endorsement_packet_path",
        "endorsement_override",
        "funds_type",
        "property_address",
        "payment_classification",
        "payee_address",
        "deposited_at",
        "deposited_by_tenant_id",
        "partner_status",
        "partner_status_label",
        "partner_status_updated_at",
        "external_origin",
        "check_source",
        "cash_job_id",
        "cash_job_payment_class",
      ].join(", ");
      const { data, error } = await supabase
        .from("check_intake_items")
        .select(
          `${queueColumns}, check_payees(payee_name, payee_type, endorsement_status), checkalt_deposits(id, status, submitted_at, approved_at, updated_at)`,
        )
        .eq("tenant_id", tenantId!)
        // Phase 9: exclude deposited from active queue; loaded separately below.
        .or("check_stage.is.null,check_stage.neq.deposited")
        .order("created_at", { ascending: false })
        .limit(QUEUE_ROW_CAP);
      if (error) throw error;
      if (import.meta.env.DEV) {
        console.log(
          `[perf] check-queue fetched ${data?.length ?? 0} rows in ${(performance.now() - t0).toFixed(0)}ms`,
        );
      }
      return (data ?? []) as unknown as CheckItem[];
    },
    enabled: !!tenantId,
    refetchOnWindowFocus: false, // Prevent page jump/refresh when switching tabs
  });

  // Open bank returns drive the Returned tab badge. Kept as a lightweight
  // count query so the tab only appears when there is something to work.
  const { data: returnedCount = 0 } = useQuery({
    queryKey: ["returned-checks-count", tenantId],
    enabled: !!tenantId,
    queryFn: async () => {
      const { count, error } = await supabase
        .from("check_intake_items")
        .select("id", { count: "exact", head: true })
        .eq("tenant_id", tenantId!)
        .not("returned_at", "is", null)
        .is("return_resolved_at", null);
      if (error) throw error;
      return count ?? 0;
    },
  });

  // Phase 9: paginated deposited-checks history. Loaded only when the
  // Deposited tab is active. Uses the partial index on
  // (tenant_id, deposited_at DESC) WHERE check_stage='deposited'.
  const { data: depositedRows = [], isFetching: isFetchingDeposited } = useQuery({
    queryKey: ["check-intake-items-deposited", tenantId, depositedLimit],
    enabled: !!tenantId && activeTab === "deposited",
    refetchOnWindowFocus: false,
    staleTime: 30_000,
    queryFn: async () => {
      const queueColumns = [
        "id","claim_id","tenant_id","front_image_path","back_image_path",
        "carrier_name","check_number","amount","issue_date","expiration_days",
        "detected_claim_number","payee_line","is_multi_payee","ocr_status",
        "deposit_recommendation","deposit_recommendation_reasons","status",
        "check_stage","created_at","updated_at","uploaded_by","reviewed_by",
        "reviewed_at","review_notes","endorsement_packet_path","endorsement_override",
        "funds_type","property_address","payment_classification","payee_address",
        "deposited_at","deposited_by_tenant_id","partner_status","partner_status_label",
        "partner_status_updated_at","external_origin","check_source","cash_job_id",
        "cash_job_payment_class",
      ].join(", ");
      const { data, error } = await supabase
        .from("check_intake_items")
        .select(
          `${queueColumns}, check_payees(payee_name, payee_type, endorsement_status), checkalt_deposits(id, status, submitted_at, approved_at, updated_at)`,
        )
        .eq("tenant_id", tenantId!)
        .eq("check_stage", "deposited")
        .order("deposited_at", { ascending: false, nullsFirst: false })
        .order("updated_at", { ascending: false })
        .limit(depositedLimit);
      if (error) throw error;
      return (data ?? []) as unknown as CheckItem[];
    },
  });

  // Phase 8 (high-scale aggregates): pull true per-lane counts and totals from
  // an RPC so tab badges stay accurate even when a tenant has more than the
  // 2,000 rows the queue query loads. Falls back gracefully if the RPC errors.
  const { data: stageTotals } = useQuery({
    queryKey: ["check-stage-totals", tenantId],
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_check_stage_totals", {
        p_tenant_id: tenantId!,
      });
      if (error) throw error;
      const map = new Map<string, { count: number; total: number }>();
      for (const row of (data ?? []) as Array<{ stage: string; count: number; total_amount: number }>) {
        map.set(row.stage, { count: Number(row.count) || 0, total: Number(row.total_amount) || 0 });
      }
      return map;
    },
    enabled: !!tenantId,
    refetchOnWindowFocus: false,
    staleTime: 30_000,
  });

  // Partner checks — ONLY checks explicitly shared via shared_checks table.
  // Partnerships enable the ability to share, but do NOT auto-share every check.
  const { data: sharedChecks = [] } = useQuery({
    queryKey: ["shared-with-me-checks", tenantId],
    // One read for the checks and one for their partner-safe payees (sharedChecksRead.ts), not a
    // request per check: this list is refreshed every few seconds.
    queryFn: async () =>
      (await fetchSharedChecksForQueue(supabase, tenantId!)) as unknown as (CheckItem & { _shared: true; _sourceTenantName: string })[],
    enabled: !!tenantId,
    refetchOnWindowFocus: false, // Prevent page jump when switching tabs
  });

  // Realtime: when the source tenant updates a shared check (e.g. marks it
  // deposited), invalidate the partner's shared-checks list so the new status
  // shows up without a manual refresh.
  const sharedIdsKey = sharedChecks.map((c) => c.id).join(",");
  const pollSharedChecks = useCallback(() => {
    if (!tenantId || sharedChecks.length === 0) return;
    qc.invalidateQueries({ queryKey: ["shared-with-me-checks", tenantId] });
    qc.invalidateQueries({ queryKey: ["check-detail"] });
  }, [tenantId, sharedChecks.length, qc]);
  useAwsPollingFallback(!!tenantId && sharedChecks.length > 0, pollSharedChecks, 20_000);

  useEffect(() => {
    if (!tenantId || sharedChecks.length === 0) return;
    const ids = sharedChecks.map((c) => c.id);
    const channel = supabase
      .channel(`shared-checks-${tenantId}`)
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "check_intake_items", filter: `id=in.(${ids.join(",")})` },
        () => {
          qc.invalidateQueries({ queryKey: ["shared-with-me-checks", tenantId] });
          qc.invalidateQueries({ queryKey: ["check-detail"] });
        },
      )
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [tenantId, sharedIdsKey, qc]);

  // Sends from this organization's own checks (payment_transfers send legs). A check with one
  // disbursed send moves to Funds Released; Send stays available on it (sentFundsReleased.ts).
  const { data: checkSends = NO_CHECK_SENDS } = useQuery({
    queryKey: ["funds-released-sends", tenantId],
    queryFn: async () => {
      const { data: legData, error: legErr } = await supabase
        .from("payment_transfers")
        .select("id, check_id, leg_role, status, amount_cents, created_at, submitted_at, completed_at, destination_tenant_id, provider_metadata")
        .eq("tenant_id", tenantId!)
        .in("leg_role", [...SEND_LEG_ROLES])
        .in("status", [...DISBURSED_SEND_STATUSES])
        .order("created_at", { ascending: false })
        .limit(1000);
      if (legErr) throw legErr;
      const legs = ((legData ?? []) as unknown as SendLegLike[]).filter((l) => l?.check_id);
      const ids = [...disbursedCheckIds(legs)];
      if (!ids.length) return { legs, checks: [] as SentCheckLike[] };
      const { data: checkData, error: checkErr } = await supabase
        .from("check_intake_items")
        .select(
          "id, tenant_id, check_number, carrier_name, property_address, funds_type, amount, claim_id, detected_claim_number, payee_line, status, check_stage, claims:claim_id ( claim_number, policyholder_name )",
        )
        .eq("tenant_id", tenantId!)
        .in("id", ids);
      if (checkErr) throw checkErr;
      return { legs, checks: (checkData ?? []) as unknown as SentCheckLike[] };
    },
    enabled: !!tenantId,
    refetchInterval: 60_000,
  });
  const sentCheckIds = useMemo(() => disbursedCheckIds(checkSends.legs), [checkSends]);

  // Payments another organization sent into this wallet from a check (SQL 144 via /data/rpc): its
  // send legs are the sender's rows, so get_tenant_funds_received never has them. Empty until live.
  const { data: incomingTransfers = [] } = useIncomingTransfers(tenantId);
  // Checks another organization paid this one from (a send that was not returned). On this side
  // such a shared check belongs in Funds Received, where the payment is listed, not in Deposited:
  // a send leaves the check's check_stage at deposited, so the stage alone keeps it there.
  const receivedFromCheckIds = useMemo(() => receivedCheckIds(incomingTransfers), [incomingTransfers]);
  // Shared checks the sharing organization paid out of by a send to someone else (SQL 162 via
  // /data/rpc). Owner 2026-11-13: such a check stays in Deposited "with a note saying Freedom paid it
  // out"; nothing moves between tabs and no total changes. Empty until live.
  const { data: sharedSourceSends = [] } = useSharedCheckSourceSends(tenantId);
  const partnerPaidOut = useMemo(() => partnerPaidOutAt(sharedSourceSends), [sharedSourceSends]);

  // Fetch claim numbers + policyholder names for any linked claims so search works on them
  const linkedClaimIds = useMemo(() => {
    const ids = new Set<string>();
    checks.forEach((c) => { if (c.claim_id) ids.add(c.claim_id); });
    sharedChecks.forEach((c) => { if (c.claim_id) ids.add(c.claim_id); });
    return Array.from(ids);
  }, [checks, sharedChecks]);

  // Always keep allChecks sorted newest-first by created_at so any list
  // derived from it (every tab, search results, ungrouped fallbacks) renders
  // the most recently uploaded check at the top.
  const allChecks = useMemo(
    () => {
      const seen = new Set<string>();
      const merged: CheckItem[] = [];
      for (const c of [...checks, ...sharedChecks, ...depositedRows]) {
        if (!c?.id || seen.has(c.id)) continue;
        seen.add(c.id);
        merged.push(c);
      }
      return merged.sort(
        (a, b) =>
          new Date(b.created_at ?? 0).getTime() -
          new Date(a.created_at ?? 0).getTime(),
      );
    },
    [checks, sharedChecks, depositedRows],
  );

  const { data: linkedClaims = [] } = useQuery({
    queryKey: ["check-linked-claims", linkedClaimIds],
    queryFn: async () => {
      if (linkedClaimIds.length === 0) return [];
      const { data, error } = await supabase
        .from("claims")
        .select("id, claim_number, policyholder_name")
        .in("id", linkedClaimIds);
      if (error) throw error;
      return data ?? [];
    },
    enabled: linkedClaimIds.length > 0,
    staleTime: 60_000,
  });

  const claimLookup = useMemo(() => {
    const map = new Map<string, { claim_number: string | null; policyholder_name: string | null }>();
    linkedClaims.forEach((c: any) => map.set(c.id, { claim_number: c.claim_number, policyholder_name: c.policyholder_name }));
    return map;
  }, [linkedClaims]);

  const matchesSearch = useCallback((c: CheckItem) => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    const linked = c.claim_id ? claimLookup.get(c.claim_id) : null;
    const haystacks: (string | null | undefined)[] = [
      c.check_number,
      c.carrier_name,
      c.payee_line,
      c.detected_claim_number,
      c.property_address,
      linked?.claim_number,
      linked?.policyholder_name,
      ...(c.check_payees ?? []).map((p) => p.payee_name),
    ];
    if (haystacks.some((v) => v && v.toString().toLowerCase().includes(q))) return true;
    return matchesAmountQuery(q, c.amount);
  }, [searchQuery, claimLookup]);

  const awaitingEndorsement = allChecks.filter(
    (c) => {
      const s = getEffectiveStatus(c);
      // Only show checks the reviewer has explicitly routed to Endorsing.
      // deposit_recommendation === "endorsements_pending" is just an AI hint
      // surfaced inside the Review console — it must NOT auto-bucket checks
      // into Endorsing before a reviewer has approved that path.
      return s === "endorsements_in_progress" && matchesSearch(c);
    },
  );
  const readyForDeposit = allChecks.filter(
    (c) => {
      const s = getEffectiveStatus(c);
      const stage = c.check_stage;
      if (stage === "deposited" || getCheckAltStatus(c) === "pending_approval") return false;
      return (s === "approved_for_deposit" ||
        (c.deposit_recommendation === "ready_for_deposit" && s !== "deposited")) &&
        matchesSearch(c);
    },
  );
  const needsReview = allChecks.filter(
    (c) => {
      const s = getEffectiveStatus(c);

      const stage = (c as any).check_stage as string | undefined;
      // Exclude checks already routed to a downstream stage (loss draft, reissue,
      // branch, deposited, endorsing) so they don't double-list in Review.
      if (
        stage === "loss_draft" ||
        stage === "reissue" ||
        stage === "branch" ||
        stage === "deposited" ||
        stage === "endorsing" ||
        s === "loss_draft_required" ||
        s === "reissue_requested" ||
        s === "branch_deposit_required" ||
        s === "deposited" ||
        s === "endorsements_in_progress" ||
        s === "approved_for_deposit"
      ) {
        return false;
      }


      return (stage === "review" ||
        s === "needs_review" ||
        s === "manual_review_required" ||
        s === "endorsements_complete" ||
        s === "uploaded" ||
        c.deposit_recommendation === "branch_deposit_recommended" ||
        c.ocr_status === "failed") && matchesSearch(c);
    },
  );

  const reissueRequested = allChecks.filter((c) => getEffectiveStatus(c) === "reissue_requested" && matchesSearch(c));
  const branchDeposit = allChecks.filter((c) => getEffectiveStatus(c) === "branch_deposit_required" && matchesSearch(c));
  const depositedFromAll = allChecks.filter((c) => {
    const s = getEffectiveStatus(c);
    const stage = c.check_stage;
    const checkAltStatus = getCheckAltStatus(c);
    // Once funds have been disbursed, the check leaves Deposited: to Funds Released for the
    // organization that paid, to Funds Received for a partner it is shared with
    // (sharedFundsReleased.ts). One disbursed send is enough.
    if (stage === "funds_released" || stage === "disbursed_externally") return false;
    if (sentCheckIds.has(c.id)) return false;
    if ((c as { _shared?: boolean })._shared && receivedFromCheckIds.has(c.id)) return false;
    return (s === "deposited" || stage === "deposited" || checkAltStatus === "pending_approval") && matchesSearch(c);
  });
  // On the Deposited tab, merge the paginated owned deposited rows with any
  // shared/pending-approval checks so the visible list matches the badge count.
  const depositedChecks = (() => {
    if (activeTab !== "deposited") return depositedFromAll;
    // Re-check the stage when consuming the cached page. A realtime release can
    // arrive before this paginated query refetches; never let a stale deposited
    // row keep a funds-released check visible in this lane.
    const ownedFiltered = (depositedRows as CheckItem[]).filter(
      (c) => c.check_stage !== "funds_released" && c.check_stage !== "disbursed_externally" && !sentCheckIds.has(c.id) && matchesSearch(c),
    );
    const ownedIds = new Set(ownedFiltered.map((c) => c.id));
    const extras = depositedFromAll.filter((c) => !ownedIds.has(c.id));
    return [...ownedFiltered, ...extras];
  })();


  const lossDraftChecks = allChecks.filter((c) => {
    const s = getEffectiveStatus(c);
    const stage = (c as any).check_stage as string | undefined;
    return (stage === "loss_draft" || s === "loss_draft_required") && matchesSearch(c);
  });


  const rawFilteredChecks =
    activeTab === "endorsements" ? awaitingEndorsement
    : activeTab === "ready" ? readyForDeposit
    : activeTab === "review" ? needsReview
    : activeTab === "deposited" ? depositedChecks
    : activeTab === "reissue" ? reissueRequested
    : allChecks.filter(matchesSearch);

  const filteredChecks = classFilter === "all"
    ? rawFilteredChecks
    : rawFilteredChecks.filter((c) => (c.funds_type ?? "unclassified") === classFilter);

  // Duplicate uploads: same check number and amount as another check in this tenant.
  const ownTenantChecks = useMemo(
    () => checks.filter((c) => !(c as { _shared?: boolean })._shared && (!tenantId || c.tenant_id === tenantId)),
    [checks, tenantId],
  );
  const duplicateChecks = useDuplicateChecks(tenantId, ownTenantChecks);

  const classFilterCounts = (() => {
    const counts = new Map<string, { count: number; total: number }>();
    for (const c of rawFilteredChecks) {
      const key = c.funds_type ?? "unclassified";
      const entry = counts.get(key) ?? { count: 0, total: 0 };
      entry.count += 1;
      entry.total += c.amount ?? 0;
      counts.set(key, entry);
    }
    return counts;
  })();

  const filteredCumulativeTotal = filteredChecks.reduce((s, c) => s + (c.amount ?? 0), 0);

  // Lane counts and totals. The in-memory lists already hold every check the
  // tenant can see in a lane: its own (up to QUEUE_ROW_CAP non-deposited rows)
  // plus every check shared with it, so while the queue is under the cap the
  // in-memory count is exact and matches the list on screen. Past the cap, and
  // for the paginated Deposited lane, use get_check_stage_totals, which counts
  // owned checks plus active shared_checks targets for the tenant
  // (aws/rls/sql/33_partner_stage_totals.sql) and must not have the in-memory
  // shared checks added again on top. The server totals are only used without a
  // search or class filter, which the server does not know about.
  const useAggregate = !searchQuery.trim() && classFilter === "all" && !!stageTotals;
  const queueCapped = checks.length >= QUEUE_ROW_CAP;
  // The server still counts a sent check (check_stage deposited) as Deposited: leave it out.
  const sentDeposited = sentStillDeposited(checkSends.checks, sentCheckIds);
  // Likewise a shared check this organization was paid from by a send (still check_stage deposited).
  const receivedDeposited = sentStillDeposited(sharedChecks as any[], receivedFromCheckIds);
  const laneCountFor = (key: string, inMemory: CheckItem[]) => {
    if (!stageTotals) return inMemory.length;
    if (key === "deposited") {
      const server = stageTotals.get(key)?.count;
      return server == null ? inMemory.length : Math.max(0, server - sentDeposited.count - receivedDeposited.count);
    }
    if (queueCapped) return stageTotals.get(key)?.count ?? inMemory.length;
    return inMemory.length;
  };
  const laneTotalFor = (key: string, inMemory: CheckItem[]) => {
    const inMemoryTotal = inMemory.reduce((s, c) => s + (c.amount ?? 0), 0);
    if (!stageTotals) return inMemoryTotal;
    if (key === "deposited") {
      const server = stageTotals.get(key)?.total;
      return server == null ? inMemoryTotal : Math.max(0, server - sentDeposited.total - receivedDeposited.total);
    }
    if (queueCapped) return stageTotals.get(key)?.total ?? inMemoryTotal;
    return inMemoryTotal;
  };
  const activeLaneKey =
    activeTab === "endorsements" ? "endorsing"
    : activeTab === "ready" ? "ready"
    : activeTab === "review" ? "review"
    : activeTab === "deposited" ? "deposited"
    : null;
  const laneCumulativeTotal = useAggregate && activeLaneKey
    ? laneTotalFor(activeLaneKey, filteredChecks)
    : filteredCumulativeTotal;

  const buildCheckGroups = useCallback((items: CheckItem[]) => {
    const groups = new Map<string, CheckGroup>();

    items.forEach((check) => {
      const linked = check.claim_id ? claimLookup.get(check.claim_id) : null;
      const claimNumber = linked?.claim_number || check.detected_claim_number || "Unlinked claim";
      const insuredPayee = check.check_payees?.find((p) => p.payee_type === "insured")?.payee_name;
      const parsedInsured = extractInsuredName(check.payee_line);
      const policyholderName = linked?.policyholder_name || insuredPayee || parsedInsured || "Unknown insured";
      // Group strictly by claim number so every check tied to the same claim #
      // appears under one file. Unlinked checks stay separate (keyed by id).
      const hasClaim = !!(linked?.claim_number || check.detected_claim_number);
      const key = hasClaim
        ? `claim::${claimNumber.trim().toLowerCase()}`
        : `unlinked::${check.id}`;
      const existing = groups.get(key);

      if (existing) {
        existing.checks.push(check);
        existing.totalAmount += check.amount ?? 0;
        if (new Date(check.created_at).getTime() > new Date(existing.latestCreatedAt).getTime()) {
          existing.latestCreatedAt = check.created_at;
        }
      } else {
        groups.set(key, {
          key,
          claimNumber,
          policyholderName,
          checks: [check],
          totalAmount: check.amount ?? 0,
          latestCreatedAt: check.created_at,
        });
      }
    });

    const sorted = Array.from(groups.values()).sort(
      (a, b) => new Date(b.latestCreatedAt).getTime() - new Date(a.latestCreatedAt).getTime(),
    );
    // Newest check always at the top within each group, regardless of how
    // items were iterated when building the group.
    sorted.forEach((g) => {
      g.checks.sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
      );
    });
    return sorted;
  }, [claimLookup]);


  const groupedFilteredChecks = useMemo<CheckGroup[]>(() => buildCheckGroups(filteredChecks as CheckItem[]), [buildCheckGroups, filteredChecks]);

  // Phase 4: flatten grouped queue into a single item list for virtualization.
  type FlatQueueItem =
    | { kind: "header"; group: CheckGroup; key: string }
    | { kind: "row"; group: CheckGroup; check: CheckItem; key: string };
  const flatQueueItems = useMemo<FlatQueueItem[]>(() => {
    const out: FlatQueueItem[] = [];
    for (const g of groupedFilteredChecks) {
      out.push({ kind: "header", group: g, key: `${g.key}-h` });
      for (const c of g.checks) out.push({ kind: "row", group: g, check: c, key: c.id });
    }
    return out;
  }, [groupedFilteredChecks]);
  const VIRTUALIZE_THRESHOLD = 100;
  const shouldVirtualizeQueue = flatQueueItems.length > VIRTUALIZE_THRESHOLD;
  const queueScrollRef = useRef<HTMLDivElement>(null);
  const queueVirtualizer = useVirtualizer({
    count: flatQueueItems.length,
    getScrollElement: () => queueScrollRef.current,
    estimateSize: (i) => (flatQueueItems[i]?.kind === "header" ? 64 : 68),
    overscan: 12,
    measureElement: (el) => el?.getBoundingClientRect().height ?? 68,
  });

  const groupedReissueRequested = useMemo<CheckGroup[]>(() => buildCheckGroups(reissueRequested), [buildCheckGroups, reissueRequested]);
  const groupedBranchDeposit = useMemo<CheckGroup[]>(() => buildCheckGroups(branchDeposit), [buildCheckGroups, branchDeposit]);

  const { data: lossDraftCounts = {} } = useQuery({
    queryKey: ["loss-draft-counts", tenantId],
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_loss_draft_dashboard_counts_for_tenant" as any, {
        _tenant_id: tenantId!,
      });
      if (error) throw error;
      return (data ?? {}) as Record<string, number>;
    },
    enabled: !!tenantId,
    refetchInterval: 30_000,
  });

  // Funds released — disbursement splits that have settled (funds delivered to recipient)
  const { data: fundsReleased = [] } = useQuery({
    queryKey: ["funds-released", tenantId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("disbursement_splits")
        .select(`
          id, amount, settled_at, recipient_name, method, external_check_number,
          stakeholder_accounts (nickname, custname),
          disbursement_batches (
            id, check_intake_item_id,
            check_intake_items:check_intake_item_id (
              check_number, carrier_name, property_address, funds_type, amount,
              claim_id, detected_claim_number, payee_line,
              claims:claim_id ( claim_number, policyholder_name )
            )
          )
        `)

        .eq("tenant_id", tenantId!)
        .eq("status", "settled")
        .order("settled_at", { ascending: false })
        // The Funds Released badge and its Total are summed from these rows, so
        // load the whole settled history (1,000 splits) rather than the first 100.
        .limit(1000);
      if (error) throw error;
      return data ?? [];
    },
    enabled: !!tenantId,
    refetchInterval: 60_000,
  });

  // Funds received — settled disbursement splits paid TO this tenant by another
  // tenant. Uses a backend helper so recipient tenants can see the same check
  // context as Funds Released even when the split was paid by name only.
  const { data: fundsReceived = [] } = useQuery({
    queryKey: ["funds-received", tenantId],
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_tenant_funds_received" as any, {
        _tenant_id: tenantId!,
      });

      if (error) throw error;

      return mapLaneFundsReceived(data);
    },
    enabled: !!tenantId,
    refetchInterval: 60_000,
  });


  // Search inside the Funds Released / Funds Received lanes so a searched claim
  // check also surfaces here (and the lane badge reflects the match count).
  const matchesSplitSearch = useCallback((s: any) => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    const item = s?.disbursement_batches?.check_intake_items;
    const haystacks: (string | null | undefined)[] = [
      item?.check_number,
      item?.carrier_name,
      item?.payee_line,
      item?.property_address,
      item?.detected_claim_number,
      item?.claims?.claim_number,
      item?.claims?.policyholder_name,
      s?.recipient_name,
      s?.external_check_number,
      s?.sender?.name,
      s?.stakeholder_accounts?.nickname,
      s?.stakeholder_accounts?.custname,
    ];
    if (haystacks.some((v) => v && v.toString().toLowerCase().includes(q))) return true;
    // Match against the split amount or the parent check amount
    return (
      matchesAmountQuery(q, s?.amount != null ? Number(s.amount) : null) ||
      matchesAmountQuery(q, item?.amount != null ? Number(item.amount) : null)
    );
  }, [searchQuery]);

  const filteredFundsReleased = useMemo(
    () => {
      // Only this organization's own money out: its settled splits and its sends. A shared check
      // the partner released is listed under Funds Received (sharedFundsReleased.ts).
      // Sends write payment_transfers legs, not splits: one row per sent check and recipient.
      // A send from a check another organization shares with this one is this organization's own
      // money out too (partnerSend.ts); its check is read from the shared list, not by tenant.
      const sentReleased = sentReleasedRows(checkSends.legs, [...checkSends.checks, ...(sharedChecks as any[])]);
      return [...(fundsReleased as any[]), ...sentReleased].filter(matchesSplitSearch);
    },
    [fundsReleased, checkSends, sharedChecks, matchesSplitSearch],
  );
  const filteredFundsReceived = useMemo(
    () => {
      const received = [...(fundsReceived as any[]), ...incomingFundsReceivedRows(incomingTransfers)];
      // A shared check the partner released with no recorded payment to this organization is
      // listed from the check itself, so it never leaves every tab (sharedFundsReleased.ts).
      const sharedReleased = sharedReleasedReceivedRows(sharedChecks as any[], received);
      return [...received, ...sharedReleased].filter(matchesSplitSearch);
    },
    [fundsReceived, incomingTransfers, sharedChecks, matchesSplitSearch],
  );

  // Auto-jump to the tab that contains matches when the user searches and
  // the current tab is empty. Prevents the "where did my check go?" issue
  // when the check sits in a different status (e.g. Loss Draft) than the
  // currently-viewed tab.
  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) return;
    // Outstanding lists claims, not a check lane: the search filters that list in place.
    if (activeTab === "outstanding") return;

    // We define a small helper for searching lane counts so we can accurately jump 
    // to a tab that contains the results.
    const getLaneCount = (key: string, inMemory: CheckItem[]) => {
      if (!stageTotals || q || classFilter !== "all") return inMemory.length;
      return laneCountFor(key, inMemory);
    };

    const buckets: { tab: string; count: number }[] = [
      { tab: "review", count: getLaneCount("review", needsReview) },
      { tab: "endorsements", count: getLaneCount("endorsing", awaitingEndorsement) },
      { tab: "ready", count: getLaneCount("ready", readyForDeposit) },
      { tab: "lossdraft", count: lossDraftChecks.length },
      { tab: "branch", count: branchDeposit.length },
      { tab: "reissue", count: reissueRequested.length },
      { tab: "deposited", count: depositedChecks.length },
      { tab: "fundsreleased", count: filteredFundsReleased.length },
      { tab: "fundsreceived", count: filteredFundsReceived.length },
    ];
    const currentCount = buckets.find((b) => b.tab === activeTab)?.count ?? 0;
    if (currentCount > 0) return;
    const next = buckets.find((b) => b.count > 0);
    if (next && next.tab !== activeTab) {
      handleTabChange(next.tab);
      setSelectedCheck(null);
      setReviewCheckId(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchQuery, needsReview.length, awaitingEndorsement.length, readyForDeposit.length, lossDraftChecks.length, branchDeposit.length, reissueRequested.length, depositedChecks.length, filteredFundsReleased.length, filteredFundsReceived.length]);




  // Realtime: when a disbursement is recorded (Actum or external check), advance
  // the check stage and move it into the Funds Released bucket without a refresh.
  const pollCheckOpsRealtime = useCallback(() => {
    if (!tenantId) return;
    qc.invalidateQueries({ queryKey: ["funds-released", tenantId] });
    qc.invalidateQueries({ queryKey: ["funds-released-sends", tenantId] });
    qc.invalidateQueries({ queryKey: ["check-intake-items"] });
    qc.invalidateQueries({ queryKey: ["check-intake-items-deposited"] });
    qc.invalidateQueries({ queryKey: ["check-intake-items", "disbursed_externally"] });
    qc.invalidateQueries({ queryKey: ["check-stage-totals"] });
    qc.invalidateQueries({ queryKey: ["check-dashboard-counts"] });
    qc.invalidateQueries({ queryKey: ["funds-tab-disbursements", tenantId] });
  }, [tenantId, qc]);
  useAwsPollingFallback(!!tenantId, pollCheckOpsRealtime, 20_000);

  useEffect(() => {
    if (!tenantId) return;
    const channel = supabase
      .channel(`checkops-realtime-${tenantId}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "disbursement_splits", filter: `tenant_id=eq.${tenantId}` }, () => {
        qc.invalidateQueries({ queryKey: ["funds-released", tenantId] });
        qc.invalidateQueries({ queryKey: ["check-intake-items"] });
        qc.invalidateQueries({ queryKey: ["check-intake-items-deposited"] });
        qc.invalidateQueries({ queryKey: ["check-intake-items", "disbursed_externally"] });
        qc.invalidateQueries({ queryKey: ["check-stage-totals"] });
        qc.invalidateQueries({ queryKey: ["check-dashboard-counts"] });
        qc.invalidateQueries({ queryKey: ["funds-tab-disbursements", tenantId] });
      })
      .on("postgres_changes", { event: "UPDATE", schema: "public", table: "check_intake_items", filter: `tenant_id=eq.${tenantId}` }, () => {
        qc.invalidateQueries({ queryKey: ["check-intake-items"] });
        qc.invalidateQueries({ queryKey: ["check-intake-items-deposited"] });
        qc.invalidateQueries({ queryKey: ["check-stage-totals"] });
        qc.invalidateQueries({ queryKey: ["check-dashboard-counts"] });
      })
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [tenantId, qc]);

  return (
    <div className="space-y-4 max-w-full overflow-x-clip">
      <div className="relative overflow-hidden rounded-2xl border border-border/60 bg-gradient-to-br from-primary/10 via-card to-card p-4 shadow-sm md:p-6">
      <div aria-hidden className="pointer-events-none absolute -right-20 -top-24 h-64 w-64 rounded-full bg-primary/10 blur-3xl" />
      <div className="relative flex flex-wrap items-start sm:items-end justify-between gap-3">
        <div className="min-w-0 space-y-1.5">
          <h1 className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
            <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Banknote className="h-3.5 w-3.5" />
            </span>
            Check Center
          </h1>
          {isWhiteLabel ? (
            <ChecksHeaderOperatingBalance />
          ) : (
            <p className="text-sm text-muted-foreground">{"Insurance check intake, review & deposit readiness"}</p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1 md:gap-2 w-full sm:w-auto">
          {/* Help moved to Settings → ChecksOps Guide */}
          <Dialog open={uploadDialogOpen} onOpenChange={setUploadDialogOpen}>
            <DialogTrigger asChild>
              <Button variant="success" className="h-10 whitespace-nowrap rounded-xl"><Upload className="h-4 w-4 mr-2" /><span className="hidden sm:inline">Upload Check</span><span className="sm:hidden">Upload</span></Button>
            </DialogTrigger>
            <DialogContent className="max-w-lg">
              <DialogHeader><DialogTitle>Upload Insurance Check</DialogTitle></DialogHeader>
              <CheckUploadForm
                onSuccess={() => {
                  setUploadDialogOpen(false);
                  qc.invalidateQueries({ queryKey: ["check-intake-items"] });
                }}
              />
            </DialogContent>
          </Dialog>
        </div>
      </div>
      </div>

      {/* Search bar — filter checks by name, claim #, check #, or carrier */}
      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
        <Input
          placeholder="Search by name, claim #, check #, payee, carrier, or amount..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          className="pl-9 h-11 rounded-xl border-border/60 bg-card shadow-sm"
        />
        {searchQuery && (
          <Button
            variant="ghost"
            size="icon"
            className="absolute right-1 top-1/2 -translate-y-1/2 h-8 w-8"
            onClick={() => setSearchQuery("")}
            aria-label="Clear search"
            title="Clear search"
          >
            <XIcon className="h-4 w-4" />
          </Button>
        )}
      </div>

      <Tabs value={activeTab} onValueChange={handleTabChange}>
        {/* Unified gradient nav cards — all primary navigation */}
        <div className={`grid grid-cols-3 sm:grid-cols-4 lg:grid-cols-5 ${canAccessManager ? "xl:grid-cols-10" : "xl:grid-cols-9"} gap-1.5 sm:gap-2 md:gap-3`}>
          {(() => {
            // Phase 8: prefer RPC totals for tab badges when the user has no
            // active search/class filter, so counts stay accurate past the
            // 2,000-row queue cap. Fall back to in-memory counts otherwise.
            // Partner tenants (e.g. Condition One) receive checks via shared_checks
            // owned by another tenant — the per-tenant RPC misses those, so we
            // always add in-memory shared-check counts on top of the aggregate.
            const laneCount = (key: string, inMemory: CheckItem[]) =>
              useAggregate ? laneCountFor(key, inMemory) : inMemory.length;
            const tiles = [
            { key: "review",       label: "Review",            count: laneCount("review", needsReview),         icon: ClipboardCheck },
            { key: "endorsements", label: "Endorsing",         count: laneCount("endorsing", awaitingEndorsement), icon: Send },
            { key: "ready",        label: "Ready for Deposit", count: laneCount("ready", readyForDeposit),     icon: CheckCircle2 },
            { key: "deposited",    label: "Deposited",         count: laneCount("deposited", depositedChecks),     icon: Banknote },
            // Returned moved into Manager → Returned sub-tab.
            { key: "lossdraft",    label: "Loss Draft",        count: useAggregate ? ((lossDraftCounts as any)?.total_active ?? lossDraftChecks.length) : lossDraftChecks.length, icon: Landmark },

            // Bank Deposit card intentionally removed — users are pushed to CheckAlt for RDC.
            // The branch_deposit_required status still exists in the pipeline as a fallback,
            // but is no longer surfaced as a top-level tab in the command center.

            // Reissue moved into Manager → Reissue sub-tab.
            { key: "fundsreleased", label: "Funds Released",   count: filteredFundsReleased.length,       icon: Banknote },
            { key: "fundsreceived", label: "Funds Received",   count: filteredFundsReceived.length,       icon: Banknote },
            // Claims with a balance above $0 by the claim ledger's figure (owner 2026-11-17). No badge: the list loads when opened.
            { key: "outstanding",  label: "Outstanding",       count: null as number | null, icon: Scale },
            // Partners moved into Manager → Partners sub-tab (2026-07-07).
            ...(canAccessManager ? [{ key: "manager", label: "Manager", count: null as number | null, icon: Shield }] : []),
            { key: "messages",     label: "Messages",          count: null as number | null, icon: MessageSquare },
          ];
          // Phones show three compact tiles per row; the last tile stretches to
          // fill an incomplete final row. From sm up the desktop grid is unchanged.
          const remainder = tiles.length % 3;
          const lastTileMobileSpan = remainder === 0 ? "" : remainder === 1 ? "col-span-3 sm:col-span-1" : "col-span-2 sm:col-span-1";
          return tiles.map((tab, index) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.key;
            const isLast = index === tiles.length - 1;
            return (
              <button
                key={tab.key}
                data-status-tile=""
                data-active={isActive ? "true" : "false"}
                aria-pressed={isActive}
                onClick={() => handleTabChange(tab.key)}
                className={`relative flex flex-col items-center gap-0.5 sm:gap-1.5 rounded-xl sm:rounded-2xl px-1 py-2 sm:p-4 transition-colors duration-100 border cursor-pointer ${
                  isLast ? lastTileMobileSpan : ""
                } ${
                  isActive
                    ? "border-primary/50 bg-primary/10"
                    : "border-border/60 bg-card hover:bg-muted/40"
                }`}
              >
                <span className={`flex items-center justify-center rounded-lg sm:h-9 sm:w-9 sm:rounded-xl ${isActive ? "sm:bg-primary/15 text-primary" : "sm:bg-muted text-muted-foreground"}`}>
                  <Icon className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                </span>
                <span className={`text-[10px] leading-tight sm:text-xs font-semibold text-center ${isActive ? "text-foreground" : "text-muted-foreground"}`}>{tab.label}</span>
                {tab.count !== null && (
                  <Badge className={`rounded-full text-[9px] sm:text-[10px] px-1.5 sm:px-2 py-0 tabular-nums ${isActive ? "bg-foreground/10 text-foreground" : "bg-muted text-muted-foreground"}`}>
                    {tab.count}
                  </Badge>
                )}
              </button>
            );
          });
          })()}
        </div>

        {/* Returned checks now live in Manager → Returned sub-tab. */}
        {/* Every status tab's content: settles in each time a tab is picked (playSectionEntrance). */}
        <div data-lane-section="">


        {/* Loss Draft Tab */}
        {activeTab === "lossdraft" && (
          <div className="mt-3">
            <Suspense fallback={<TabLoader />}>
              <LossDraftDashboard searchQuery={searchQuery} />
            </Suspense>
          </div>
        )}

        {/* Manager Hub — Bank Deposits, Reports, Mortgage Cos (admin only) */}
        {activeTab === "manager" && canAccessManager && (
          <div className="mt-3">
            <Tabs defaultValue={SHOW_CHECKALT ? "pending_approvals" : "reports"}>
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
                  onClick={() => handleTabChange("reissue")}
                  className="text-xs gap-1 inline-flex items-center justify-center whitespace-nowrap rounded-sm px-3 py-1.5 font-medium ring-offset-background transition-all hover:bg-background/60"
                >
                  <RotateCcw className="h-3 w-3" />Reissue{reissueRequested.length > 0 ? ` (${reissueRequested.length})` : ""}
                </button>
                <TabsTrigger value="partners" className="text-xs gap-1"><Users className="h-3 w-3" />Partners</TabsTrigger>
                <TabsTrigger value="homeowner_uploads" className="text-xs gap-1"><ArrowDownToLine className="h-3 w-3 rotate-180" />Homeowner Uploads</TabsTrigger>
                <TabsTrigger value="reports" className="text-xs gap-1"><FileBarChart className="h-3 w-3" />Reports</TabsTrigger>
              </TabsList>
              {SHOW_CHECKALT && (
                <>
                  <TabsContent value="pending_approvals" className="mt-3">
                    <Suspense fallback={<TabLoader />}>
                      <PendingApprovalDeposits />
                    </Suspense>
                  </TabsContent>
                  <TabsContent value="bank_deposits" className="mt-3">
                    <Suspense fallback={<TabLoader />}>
                      <BankDepositReconciliation searchQuery={searchQuery} />
                    </Suspense>
                  </TabsContent>
                </>
              )}
              <TabsContent value="returned" className="mt-3">
                <Suspense fallback={<TabLoader />}>
                  <ReturnedChecksPanel searchQuery={searchQuery} />
                </Suspense>
              </TabsContent>
              <TabsContent value="reports" className="mt-3">

                <Suspense fallback={<TabLoader />}>
                  <DepositReports />
                </Suspense>
              </TabsContent>
              <TabsContent value="mortgage_cos" className="mt-3">
                <Suspense fallback={<TabLoader />}>
                  <MortgageCompaniesDirectory searchQuery={searchQuery} />
                </Suspense>
              </TabsContent>
              <TabsContent value="partners" className="mt-3">
                <Suspense fallback={<TabLoader />}>
                  <TenantPartnerManager />
                </Suspense>
              </TabsContent>
              <TabsContent value="homeowner_uploads" className="mt-3 space-y-4">
                <Suspense fallback={<TabLoader />}>
                  <SendHomeownerUploadLink />
                </Suspense>
                <Suspense fallback={<TabLoader />}>
                  <HomeownerSubmittedChecksInbox 
                    tenantId={tenantId} 
                    onCheckCreated={(id) => {
                      handleTabChange("review");
                      setReviewCheckId(id);
                      // Trigger OCR for the new check (not partner ingest).
                      supabase.functions.invoke("check-ocr-intake", {
                        body: { check_id: id, checkId: id }
                      }).catch(console.error);
                    }} 
                  />
                </Suspense>
              </TabsContent>
              {/* Reissue tab now uses the shared list+detail layout below so
                  each check opens with full details, images, and notes. */}


            </Tabs>
          </div>
        )}

        {/* Messages Tab — top-level colored card */}
        {activeTab === "messages" && (
          <div className="mt-3">
            <Suspense fallback={<TabLoader />}>
              <CheckMessagesPanel
                onOpenCheck={(id) => {
                  handleTabChange("endorsements");
                  setSelectedCheck(id);
                }}
              />

            </Suspense>
          </div>
        )}

        {/* Partners moved into Manager → Partners sub-tab (2026-07-07). */}


        {/* Reissue moved into Manager → Reissue sub-tab. */}

        {/* Branch Deposit Tab */}
        {activeTab === "branch" && (
          <div className="mt-3">
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm flex items-center gap-2">
                  <Building2 className="h-4 w-4 text-blue-400" />
                  Branch Deposit Required ({branchDeposit.length})
                </CardTitle>
              </CardHeader>
              <CardContent className="p-0">
                <ScrollArea className="h-[calc(100vh-400px)]">
                  {branchDeposit.length === 0 ? (
                    <div className="p-8 text-center text-muted-foreground">No branch deposits pending</div>
                  ) : (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Check #</TableHead>
                          <TableHead>Carrier</TableHead>
                          <TableHead className="text-right">Amount</TableHead>
                          <TableHead>Status</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {groupedBranchDeposit.map((group) => (
                          <Fragment key={group.key}>
                            <TableRow className="bg-muted/40 hover:bg-muted/40 border-t border-border/60 text-foreground font-semibold">
                              <TableCell colSpan={4} className="py-3">
                                <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                                  <ClaimCheckFileHeader group={group} compact />
                                </div>
                              </TableCell>
                            </TableRow>
                            {group.checks.map((check) => (
                              <TableRow key={check.id} className="cursor-pointer" onMouseEnter={() => prefetchCheckDetail(check.id)} onFocus={() => prefetchCheckDetail(check.id)} onClick={() => setSelectedCheck(check.id)}>
                                <TableCell className="font-mono text-sm">#{check.check_number || "—"}</TableCell>
                                <TableCell className="text-sm">{displayCase(check.carrier_name) || "—"}</TableCell>
                                <TableCell className="text-right tabular-nums">{check.amount != null ? `$${check.amount.toLocaleString("en-US", { minimumFractionDigits: 2 })}` : "—"}</TableCell>
                                <TableCell><Badge className={`text-[10px] ${statusColors[getEffectiveStatus(check)] ?? ""}`}>{getEffectiveStatusLabel(check)}</Badge></TableCell>
                              </TableRow>
                            ))}
                          </Fragment>
                        ))}
                      </TableBody>
                    </Table>
                  )}
                </ScrollArea>
              </CardContent>
            </Card>
          </div>
        )}

        {activeTab === "fundsreleased" && (
          <div className="mt-3 flex flex-col lg:flex-row gap-4 min-w-0" style={{ minHeight: "calc(100vh - 400px)" }}>
            <Card
              className={`split-column overflow-hidden transition-all duration-300 ease-in-out md:flex-shrink-0 w-full ${isMobile && selectedCheck ? "hidden" : ""}`}
              style={!isMobile ? { width: selectedCheck ? "40%" : "100%" } : undefined}
            >
              <CardHeader className="pb-2">
                <CardTitle className="text-sm flex items-center gap-2">
                  <Banknote className="h-4 w-4 text-emerald-400" />
                  Funds Released
                </CardTitle>
              </CardHeader>
              <ClassFilterBar
                classFilter={classFilter}
                setClassFilter={setClassFilter}
                items={filteredFundsReleased}
                getFundsType={(s: any) => s?.disbursement_batches?.check_intake_items?.funds_type}
                getAmount={(s: any) => Number(s.amount) || 0}
                itemLabel="disbursement"
              />
              <CardContent className="p-0">
                <ScrollArea className={COMPACT_LIST_SCROLL_CLASS}>
                  {(() => {
                    const visible = classFilter === "all"
                      ? filteredFundsReleased
                      : filteredFundsReleased.filter((s: any) => (s?.disbursement_batches?.check_intake_items?.funds_type ?? "unclassified") === classFilter);
                    if (visible.length === 0) {
                      return <div className="p-8 text-center text-muted-foreground">No funds released yet</div>;
                    }
                    return (
                      <CompactCheckListBody>
                        {groupSplitsByClaim(visible, (check) => {
                      const linked = check?.claim_id ? claimLookup.get(check.claim_id) : null;
                      const embedded = check?.claims ?? null;
                      return {
                        claimNumber: linked?.claim_number || embedded?.claim_number || check?.detected_claim_number || null,
                        policyholderName: linked?.policyholder_name || embedded?.policyholder_name || extractInsuredName(check?.payee_line) || null,
                      };
                    }).map((group) => (
                          <Fragment key={group.key}>
                            <CompactClaimGroupHeader
                              policyholderName={group.policyholderName}
                              claimNumber={group.claimNumber}
                              count={group.rows.length}
                              noun={["disbursement", "disbursements"]}
                              details={[`$${group.total.toLocaleString("en-US", { minimumFractionDigits: 2 })}`]}
                            />
                            {group.rows.map((split: any) => {
                              const batch = split.disbursement_batches;
                              const check = batch?.check_intake_items;
                              const fundsLabel = compactFundsTypeLabel(check?.funds_type);
                              const checkId = batch?.check_intake_item_id;
                              const isSelected = !!checkId && selectedCheck === checkId;
                              const acct = split.stakeholder_accounts;
                              const party = `To ${split.recipient_name ?? acct?.nickname ?? acct?.custname ?? "—"}`;
                              const carrier = displayCase(check?.carrier_name) || "—";
                              return (
                                <CompactCheckRow
                                  key={split.id}
                                  checkNumber={check?.check_number || "—"}
                                  amount={Number(split.amount)}
                                  selected={isSelected}
                                  interactive={!!checkId}
                                  onMouseEnter={() => checkId && prefetchCheckDetail(checkId)}
                                  onFocus={() => checkId && prefetchCheckDetail(checkId)}
                                  onClick={() => checkId && setSelectedCheck(isSelected ? null : checkId)}
                                  subtitle={
                                    <span title={check?.property_address ? `${carrier} · ${check.property_address}` : carrier}>
                                      {carrier}
                                      {check?.property_address ? ` · ${check.property_address}` : ""}
                                    </span>
                                  }
                                  pills={
                                    <>
                                      <Badge variant="outline" className="text-[10px] max-w-full truncate">
                                        {party}
                                        {split.external_check_number ? ` · Ck #${split.external_check_number}` : ""}
                                      </Badge>
                                      <Badge variant="outline" className="text-[10px]">
                                        {split._sendStatus ? (
                                          <>{split._sendStatus === "completed" ? "Settled" : "Sent"} {split._sentAt ? format(new Date(split._sentAt), "MMM d, yyyy") : "—"}</>
                                        ) : (
                                          <>Settled {split.settled_at ? format(new Date(split.settled_at), "MMM d, yyyy") : "—"}</>
                                        )}
                                      </Badge>
                                      {fundsLabel && (
                                        <Badge variant="outline" className="text-[10px]">{fundsLabel}</Badge>
                                      )}
                                    </>
                                  }
                                />
                              );
                            })}
                          </Fragment>
                        ))}
                      </CompactCheckListBody>
                    );
                  })()}
                </ScrollArea>
              </CardContent>
            </Card>

            {selectedCheck && (
              <div
                className={`check-detail-panel split-column transition-all duration-300 ease-in-out md:flex-shrink-0 overflow-hidden w-full ${isMobile && !selectedCheck ? "hidden" : ""}`}
                style={!isMobile ? { width: "60%" } : undefined}
              >
                <div className="space-y-2">
                  {isMobile && (
                    <div className="sticky top-0 z-10 bg-background border-b pb-2 mb-2 -mx-4 px-4">
                      <Button
                        variant="ghost"
                        size="sm"
                        className="gap-1 -ml-2 h-8 text-xs"
                        onClick={() => setSelectedCheck(null)}
                      >
                        <ArrowLeft className="h-4 w-4" /> Back to funds released
                      </Button>
                    </div>
                  )}
                  <BuildAfterOpening>
                    <CheckDetailPanel
                      checkId={selectedCheck}
                      onRefresh={() => qc.invalidateQueries({ queryKey: ["check-intake-items"] })}
                      onDeleted={() => setSelectedCheck(null)}
                    />
                  </BuildAfterOpening>
                </div>
              </div>
            )}
          </div>
        )}

        {activeTab === "outstanding" && (
          <div className="mt-3 flex flex-col lg:flex-row gap-4 min-w-0" style={{ minHeight: "calc(100vh - 400px)" }}>
            <div
              className={`split-column transition-all duration-300 ease-in-out md:flex-shrink-0 w-full min-w-0 ${isMobile && selectedCheck ? "hidden" : ""}`}
              style={!isMobile ? { width: selectedCheck ? "40%" : "100%" } : undefined}
            >
              <Suspense fallback={<TabLoader />}>
                <OutstandingClaimsPanel
                  tenantId={tenantId}
                  companyName={pageTenant?.name ?? null}
                  searchQuery={searchQuery}
                  selectedCheckId={selectedCheck}
                  onOpenCheck={(id) => setSelectedCheck(selectedCheck === id ? null : id)}
                  compact={isMobile || !!selectedCheck}
                />
              </Suspense>
            </div>

            {selectedCheck && (
              <div
                className="check-detail-panel split-column transition-all duration-300 ease-in-out md:flex-shrink-0 overflow-hidden w-full"
                style={!isMobile ? { width: "60%" } : undefined}
              >
                <div className="space-y-2">
                  {isMobile && (
                    <div className="sticky top-0 z-10 bg-background border-b pb-2 mb-2 -mx-4 px-4">
                      <Button
                        variant="ghost"
                        size="sm"
                        className="gap-1 -ml-2 h-8 text-xs"
                        onClick={() => setSelectedCheck(null)}
                      >
                        <ArrowLeft className="h-4 w-4" /> Back to outstanding
                      </Button>
                    </div>
                  )}
                  {/* The check file, opened on its claim ledger (Funds). */}
                  <BuildAfterOpening>
                    <CheckDetailPanel
                      key={selectedCheck}
                      checkId={selectedCheck}
                      initialTab="funds"
                      onRefresh={() => {
                        qc.invalidateQueries({ queryKey: ["check-intake-items"] });
                        qc.invalidateQueries({ queryKey: [OUTSTANDING_CLAIMS_QUERY_KEY] });
                      }}
                      onDeleted={() => {
                        setSelectedCheck(null);
                        qc.invalidateQueries({ queryKey: [OUTSTANDING_CLAIMS_QUERY_KEY] });
                      }}
                    />
                  </BuildAfterOpening>
                </div>
              </div>
            )}
          </div>
        )}

        {activeTab === "fundsreceived" && (
          <div className="mt-3 flex flex-col md:flex-row gap-4" style={{ minHeight: "calc(100vh - 400px)" }}>
            <Card
              className={`split-column overflow-hidden transition-all duration-300 ease-in-out md:flex-shrink-0 w-full ${isMobile && selectedCheck ? "hidden" : ""}`}
              style={!isMobile ? { width: selectedCheck ? "40%" : "100%" } : undefined}
            >
              <CardHeader className="pb-2">
                <CardTitle className="text-sm flex items-center gap-2">
                  <Banknote className="h-4 w-4 text-sky-400" />
                  Funds Received
                </CardTitle>
              </CardHeader>
              <ClassFilterBar
                classFilter={classFilter}
                setClassFilter={setClassFilter}
                items={filteredFundsReceived}
                getFundsType={(s: any) => s?.disbursement_batches?.check_intake_items?.funds_type}
                getAmount={(s: any) => receivedAmount(s)}
                itemLabel="receipt"
              />
              <CardContent className="p-0">
                <ScrollArea className={COMPACT_LIST_SCROLL_CLASS}>
                  {(() => {
                    const visible = classFilter === "all"
                      ? filteredFundsReceived
                      : filteredFundsReceived.filter((s: any) => (s?.disbursement_batches?.check_intake_items?.funds_type ?? "unclassified") === classFilter);
                    if (visible.length === 0) {
                      return <div className="p-8 text-center text-muted-foreground">No funds received yet</div>;
                    }
                    return (
                      <CompactCheckListBody>
                        {groupSplitsByClaim(visible, (check) => {
                      const linked = check?.claim_id ? claimLookup.get(check.claim_id) : null;
                      const embedded = check?.claims ?? null;
                      return {
                        claimNumber: linked?.claim_number || embedded?.claim_number || check?.detected_claim_number || null,
                        policyholderName: linked?.policyholder_name || embedded?.policyholder_name || extractInsuredName(check?.payee_line) || null,
                      };
                    }).map((group) => (
                          <Fragment key={group.key}>
                            <CompactClaimGroupHeader
                              policyholderName={group.policyholderName}
                              claimNumber={group.claimNumber}
                              count={group.rows.length}
                              noun={["receipt", "receipts"]}
                              details={[`$${group.total.toLocaleString("en-US", { minimumFractionDigits: 2 })}`]}
                            />
                            {group.rows.map((split: any) => {
                              const batch = split.disbursement_batches;
                              const check = batch?.check_intake_items;
                              const fundsLabel = compactFundsTypeLabel(check?.funds_type);
                              const checkId = batch?.check_intake_item_id;
                              const isSelected = !!checkId && selectedCheck === checkId;
                              const party = split._sharedReleasedBy
                                ? `Released by ${split._sharedReleasedBy}`
                                : `From ${split.sender?.name ?? "Partner tenant"}`;
                              const carrier = displayCase(check?.carrier_name) || "—";
                              return (
                                <CompactCheckRow
                                  key={split.id}
                                  checkNumber={check?.check_number || "—"}
                                  amount={Number(split.amount)}
                                  selected={isSelected}
                                  interactive={!!checkId}
                                  onMouseEnter={() => checkId && prefetchCheckDetail(checkId)}
                                  onFocus={() => checkId && prefetchCheckDetail(checkId)}
                                  onClick={() => checkId && setSelectedCheck(isSelected ? null : checkId)}
                                  subtitle={
                                    <span title={check?.property_address ? `${carrier} · ${check.property_address}` : carrier}>
                                      {carrier}
                                      {check?.property_address ? ` · ${check.property_address}` : ""}
                                    </span>
                                  }
                                  pills={
                                    <>
                                      <Badge variant="outline" className="text-[10px] max-w-full truncate">
                                        {party}
                                        {split.external_check_number ? ` · Ck #${split.external_check_number}` : ""}
                                      </Badge>
                                      <Badge variant="outline" className="text-[10px]">
                                        {split._sharedReleasedBy ? (
                                          <>Check amount · payment to you not recorded</>
                                        ) : split._incomingStatus === "returned" ? (
                                          <>Returned</>
                                        ) : split._incomingStatus === "in_transit" ? (
                                          <>Sent {split.created_at ? format(new Date(split.created_at), "MMM d, yyyy") : "—"}</>
                                        ) : (
                                          <>Received {split.settled_at ? format(new Date(split.settled_at), "MMM d, yyyy") : "—"}</>
                                        )}
                                      </Badge>
                                      {fundsLabel && (
                                        <Badge variant="outline" className="text-[10px]">{fundsLabel}</Badge>
                                      )}
                                    </>
                                  }
                                />
                              );
                            })}
                          </Fragment>
                        ))}
                      </CompactCheckListBody>
                    );
                  })()}
                </ScrollArea>
              </CardContent>
            </Card>

            {selectedCheck && (
              <div
                className={`check-detail-panel split-column transition-all duration-300 ease-in-out md:flex-shrink-0 overflow-hidden w-full ${isMobile && !selectedCheck ? "hidden" : ""}`}
                style={!isMobile ? { width: "60%" } : undefined}
              >
                <div className="space-y-2">
                  {isMobile && (
                    <div className="sticky top-0 z-10 bg-background border-b pb-2 mb-2 -mx-4 px-4">
                      <Button
                        variant="ghost"
                        size="sm"
                        className="gap-1 -ml-2 h-8 text-xs"
                        onClick={() => setSelectedCheck(null)}
                      >
                        <ArrowLeft className="h-4 w-4" /> Back to funds received
                      </Button>
                    </div>
                  )}
                  <BuildAfterOpening>
                    <CheckDetailPanel
                      checkId={selectedCheck}
                      onRefresh={() => qc.invalidateQueries({ queryKey: ["check-intake-items"] })}
                      onDeleted={() => setSelectedCheck(null)}
                    />
                  </BuildAfterOpening>
                </div>
              </div>
            )}
          </div>
        )}







        {/* Review Tab — only renders when active */}
        {activeTab === "review" && (
          <div className="mt-3 flex flex-col md:flex-row gap-4">
            <Card
              className={`split-column overflow-hidden transition-all duration-300 ease-in-out md:flex-shrink-0 w-full ${
                isMobile && reviewCheckId ? "hidden" : ""
              }`}
              style={!isMobile ? { width: reviewCheckId ? "40%" : "80%" } : undefined}
            >
              <CardHeader className="pb-2">
                <CardTitle className="text-sm flex items-center gap-2">
                  <ClipboardCheck className="h-4 w-4 text-orange-400" />
                  Manual Review Queue
                </CardTitle>
              </CardHeader>
              <CardContent className="p-0">
                <CheckReviewQueue
                  onSelectCheck={toggleReviewCheck}
                  selectedCheckId={reviewQueueHighlight}
                  searchQuery={searchQuery}
                />
              </CardContent>
            </Card>

            {/* overflow-hidden only from md up: on phones it would make this wrapper the
                sticky container, pushing the top-14 / top-[104px] Review bars down over
                the panel content. Ancestors use overflow-x-clip (not hidden) for the same
                reason, so the bars pin under the app header. */}
            <div
              className={`split-column transition-all duration-300 ease-in-out md:flex-shrink-0 md:overflow-hidden w-full ${
                isMobile && !reviewCheckId ? "hidden" : ""
              }`}
              style={!isMobile ? { width: reviewCheckId ? "60%" : "20%" } : undefined}
            >
              {reviewCheckId ? (
                <Card ref={reviewPanelRef} className="check-detail-panel scroll-mt-14">
                  {isMobile && (
                    <div className="sticky top-14 z-20 bg-card/95 backdrop-blur border-b px-3 py-2 flex items-center gap-2 rounded-t-lg">
                      <Button
                        variant="ghost"
                        size="sm"
                        className="gap-1 -ml-1 h-8 text-xs"
                        onClick={() => setReviewCheckId(null)}
                      >
                        <ArrowLeft className="h-4 w-4" /> Back to queue
                      </Button>
                      <span className="text-xs font-medium ml-auto text-muted-foreground">Review & Decision</span>
                    </div>
                  )}
                  {!isMobile && (
                    <CardHeader className="pb-2">
                      <CardTitle className="text-sm">Review & Decision</CardTitle>
                    </CardHeader>
                  )}
                  <CardContent className="p-0">
                    <BuildAfterOpening bare>
                    <Tabs defaultValue="review" onValueChange={scrollReviewPanelToTop}>
                       <div className="sticky top-[104px] md:top-0 z-10 bg-muted w-full overflow-x-auto scrollbar-hide border-b">
                         <TabsList className="w-max min-w-full rounded-none flex-nowrap justify-start">
                           <TabsTrigger value="review" className="text-xs whitespace-nowrap px-2 sm:px-3">Review</TabsTrigger>
                           <TabsTrigger value="settlement" className="text-xs whitespace-nowrap px-2 sm:px-3">Settlement</TabsTrigger>
                           <TabsTrigger value="packet" className="text-xs whitespace-nowrap px-2 sm:px-3">Deposit Packet</TabsTrigger>
                         </TabsList>
                       </div>
                      <TabsContent value="review" className="mt-0">
                        <ReviewDecisionPanel
                          checkId={reviewCheckId}
                          duplicateInfo={undefined} // ReviewQueue is rendered in the same tab, so CheckReviewConsole logic applies
                          onComplete={() => {
                            qc.invalidateQueries({ queryKey: ["check-intake-items"] });
                            qc.invalidateQueries({ queryKey: ["check-dashboard-counts"] });
                            setReviewCheckId(null);
                          }}
                        />
                      </TabsContent>
                      <TabsContent value="settlement" className="mt-0 p-3 md:p-4">
                        <ReviewSettlementTab checkId={reviewCheckId} />
                      </TabsContent>
                      <TabsContent value="packet" className="mt-0 p-3 md:p-4">
                        <Suspense fallback={<TabLoader />}>
                          <DepositPacketGenerator checkId={reviewCheckId} />
                        </Suspense>
                      </TabsContent>
                    </Tabs>
                    </BuildAfterOpening>
                  </CardContent>
                </Card>
              ) : (
                <Card className="hidden md:flex items-center justify-center h-[calc(100vh-400px)]">
                  <div className="text-center text-muted-foreground p-4">
                    <ClipboardCheck className="h-12 w-12 mx-auto mb-3 opacity-30" />
                    <p className="text-xs">Select a check</p>
                  </div>
                </Card>
              )}
            </div>
          </div>
        )}


        {activeTab === "reissue" && (
          <div className="mt-3 flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2">
            <span className="text-xs font-medium flex items-center gap-2">
              <RotateCcw className="h-3.5 w-3.5" /> Reissue requested ({reissueRequested.length})
            </span>
            <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => handleTabChange("manager")}>
              Back to Manager
            </Button>
          </div>
        )}

        {/* All other tabs — only render the active one */}
        {activeTab !== "review" && activeTab !== "lossdraft" && activeTab !== "manager" && activeTab !== "branch" && activeTab !== "messages" && activeTab !== "partners" && activeTab !== "fundsreleased" && activeTab !== "fundsreceived" && activeTab !== "outstanding" && (
          <div className="mt-3 flex flex-col md:flex-row gap-4" style={{ minHeight: "calc(100vh - 400px)" }}>
            {/* Check list — hidden on mobile when a check is selected */}
            <Card
              className={`split-column overflow-hidden transition-all duration-300 ease-in-out lg:flex-shrink-0 w-full min-w-0 ${isMobile && selectedCheck ? "hidden" : ""}`}
              style={!isMobile ? { width: selectedCheck ? "58%" : "80%" } : undefined}
            >
              {(() => {
                const lane = LANE_TITLES[activeTab] ?? { title: "Checks", icon: ClipboardCheck, accent: "text-muted-foreground" };
                const LaneIcon = lane.icon;
                return (
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm flex items-center gap-2">
                      <LaneIcon className={`h-4 w-4 ${lane.accent}`} />
                      {lane.title}
                    </CardTitle>
                  </CardHeader>
                );
              })()}
              <CardContent className="p-0 h-full">
                {bulkSelectLane && bulkSelected.size > 0 && (() => {
                  // The selected checks still in this lane (a refresh can move one out).
                  const inLane = filteredChecks.filter((c) => bulkSelected.has(c.id));
                  const depositable = inLane.map((c) => ({
                    id: c.id,
                    owned: !(c as { _shared?: boolean })._shared && c.tenant_id === tenantId,
                    label: c.check_number ? `Check #${c.check_number}` : `Check ${c.id.slice(0, 8)}`,
                  }));
                  return (
                    <div className="sticky top-0 z-20 flex flex-wrap items-center gap-2 border-b bg-primary/10 px-3 py-2 backdrop-blur safe-bottom sm:pb-2">
                      <span className="flex items-center gap-2 text-xs font-semibold text-foreground" aria-live="polite">
                        {bulkRunning && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                        {bulkProgress ?? `${inLane.length} selected`}
                      </span>
                      <div className="ml-auto flex flex-wrap gap-1" aria-busy={bulkRunning || undefined}>
                        {activeTab === "endorsements" && (
                          <Button size="sm" variant="outline" className="touch-target" disabled={bulkRunning || inLane.length === 0} onClick={() => runBulkResend(inLane.map((c) => ({ id: c.id, claimId: c.claim_id ?? null })))}>
                            <Send className="h-3.5 w-3.5 mr-1" aria-hidden="true" />Resend endorsement emails
                          </Button>
                        )}
                        {activeTab === "ready" && (
                          <Button
                            size="sm"
                            variant="success"
                            className="touch-target"
                            disabled={bulkRunning || !canBulkDeposit || !bulkDepositsEnabled || inLane.length === 0}
                            title={!canBulkDeposit ? "CheckAlt deposit is not available for your organization or role" : !bulkDepositsEnabled ? DEPOSITS_DISABLED_MESSAGE : undefined}
                            onClick={() => runBulkDeposit(depositable)}
                          >
                            <Banknote className="h-3.5 w-3.5 mr-1" aria-hidden="true" />Deposit {inLane.length} check{inLane.length === 1 ? "" : "s"}
                          </Button>
                        )}
                        <Button size="sm" variant="ghost" className="touch-target" disabled={bulkRunning} onClick={clearBulk}>Clear</Button>
                      </div>
                    </div>
                  );
                })()}
                <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2 bg-muted/30">
                  {bulkSelectLane && filteredChecks.length > 0 && (() => {
                    const allSelected = filteredChecks.every((c) => bulkSelected.has(c.id));
                    const someSelected = !allSelected && filteredChecks.some((c) => bulkSelected.has(c.id));
                    return (
                      <label className="mr-2 flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground cursor-pointer">
                        <input
                          type="checkbox"
                          className="h-4 w-4 accent-primary cursor-pointer"
                          checked={allSelected}
                          ref={(el) => { if (el) el.indeterminate = someSelected; }}
                          disabled={bulkRunning}
                          onChange={() => setBulkSelected(allSelected ? new Set() : new Set(filteredChecks.map((c) => c.id)))}
                        />
                        Select all
                      </label>
                    );
                  })()}
                  <span className="text-[11px] font-medium text-muted-foreground tracking-wide">Class</span>
                  <Select value={classFilter} onValueChange={setClassFilter}>
                    <SelectTrigger className="h-7 w-[220px] text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All classes ({rawFilteredChecks.length})</SelectItem>
                      {FUNDS_TYPE_OPTIONS.map((o) => {
                        const c = classFilterCounts.get(o.value);
                        if (!c) return null;
                        return (
                          <SelectItem key={o.value} value={o.value}>
                            {o.label} ({c.count})
                          </SelectItem>
                        );
                      })}
                      {classFilterCounts.has("unclassified") && (
                        <SelectItem value="unclassified">
                          Unclassified ({classFilterCounts.get("unclassified")!.count})
                        </SelectItem>
                      )}
                    </SelectContent>
                  </Select>
                  {classFilter !== "all" && (
                    <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setClassFilter("all")}>
                      Clear
                    </Button>
                  )}
                  <div className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                    <span className="text-muted-foreground">
                      {filteredChecks.length} check{filteredChecks.length === 1 ? "" : "s"}
                    </span>
                    <span className="font-semibold tabular-nums text-foreground">
                      Total: ${laneCumulativeTotal.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </span>
                  </div>
                </div>
                <div className="h-full min-w-0">
                  {isLoading ? (
                    <div className="p-8 text-center text-muted-foreground">Loading checks...</div>
                  ) : filteredChecks.length === 0 ? (
                    <div className="p-8 text-center text-muted-foreground">No checks in this category</div>
                  ) : (
                    (() => {
                      // Same compact layout as the Review tab (Manual Review Queue):
                      // one header per claim file, then a small card per check with
                      // the stage facts as pills. No wide table, no fixed-height
                      // inner scroll box on phones.
                      const hideDepositCol = activeTab === "endorsements" || activeTab === "ready" || activeTab === "deposited";
                      const hideReadySignal = activeTab === "ready" || activeTab === "deposited";

                      const renderHeaderRow = (group: CheckGroup) => {
                        let leading: JSX.Element | null = null;
                        if (bulkSelectLane && group.checks.length > 1) {
                          const groupIds = group.checks.map((c) => c.id);
                          const allChecked = groupIds.every((id) => bulkSelected.has(id));
                          const someChecked = !allChecked && groupIds.some((id) => bulkSelected.has(id));
                          leading = (
                            <input
                              type="checkbox"
                              className="h-4 w-4 accent-primary cursor-pointer"
                              checked={allChecked}
                              ref={(el) => { if (el) el.indeterminate = someChecked; }}
                              onClick={(e) => e.stopPropagation()}
                              onChange={() => {
                                setBulkSelected((prev) => {
                                  const next = new Set(prev);
                                  if (allChecked) groupIds.forEach((id) => next.delete(id));
                                  else groupIds.forEach((id) => next.add(id));
                                  return next;
                                });
                              }}
                              title="Select all checks in this file"
                            />
                          );
                        }
                        return (
                          <CompactClaimGroupHeader
                            policyholderName={group.policyholderName}
                            claimNumber={group.claimNumber}
                            cashJob={group.checks.every((c) => c.check_source === "cash_job") ? {} : null}
                            count={group.checks.length}
                            details={claimFileStageDetails(group, hideReadySignal)}
                            leading={leading}
                          />
                        );
                      };

                      const renderCheckRow = (check: CheckItem) => {
                        const effStatus = getEffectiveStatus(check);
                        const suppressRec =
                          check.deposit_recommendation === "ready_for_deposit" &&
                          (effStatus === "approved_for_deposit" || effStatus === "deposited");
                        const rec = check.deposit_recommendation && !suppressRec
                          ? recommendationConfig[check.deposit_recommendation]
                          : null;
                        const RecIcon = rec?.icon ?? null;
                        const isSelected = selectedCheck === check.id;
                        const isBulk = bulkSelected.has(check.id);
                        const isShared = (check as any)._shared;
                        const canDelete = !isShared && canDeleteCheckInTenant(check.tenant_id);
                        const sourceTenantName = (check as any)._sourceTenantName;
                        const fundsLabel = compactFundsTypeLabel(check.funds_type);
                        const payeeCount = check.check_payees?.length ?? 0;
                        const carrier = displayCase(check.carrier_name) || "Pending OCR";
                        return (
                          <CompactCheckRow
                            checkNumber={check.check_number}
                            amount={check.amount}
                            selected={isSelected}
                            className={isBulk && !isSelected ? "bg-primary/5" : ""}
                            onMouseEnter={() => prefetchCheckDetail(check.id)}
                            onFocus={() => prefetchCheckDetail(check.id)}
                            onClick={() => setSelectedCheck(isSelected ? null : check.id)}
                            leading={bulkSelectLane ? (
                              <input
                                type="checkbox"
                                className="h-4 w-4 accent-primary cursor-pointer"
                                checked={isBulk}
                                onChange={() => toggleBulk(check.id)}
                                aria-label="Select check"
                              />
                            ) : undefined}
                            titleAdornment={
                              <>
                                {isShared && <SharedChecksBadge sourceTenantName={sourceTenantName} />}
                                {isShared && partnerPaidOut.has(check.id) && (
                                  <PartnerPaidOutBadge sourceTenantName={sourceTenantName} paidAt={partnerPaidOut.get(check.id)} />
                                )}
                                {!isShared && <DuplicateCheckBadge duplicates={duplicateChecks.get(check.id)} />}
                              </>
                            }
                            subtitle={
                              <span title={check.property_address ? `${carrier} · ${check.property_address}` : carrier}>
                                {carrier}
                                {check.property_address ? ` · ${check.property_address}` : ""}
                              </span>
                            }
                            pills={
                              <>
                                {/* No stage pill: the lane title already names the stage (owner, 2026-11-29). */}
                                {payeeCount > 0 && (
                                  <Badge variant="outline" className="text-[10px]">
                                    {payeeCount} payee{payeeCount > 1 ? "s" : ""}{check.is_multi_payee ? " · Multi" : ""}
                                  </Badge>
                                )}
                                {fundsLabel && (
                                  <Badge variant="outline" className="text-[10px]">{fundsLabel}</Badge>
                                )}
                                <CheckValidityBadge issueDate={check.issue_date} expirationDays={check.expiration_days} check={check} hideWhenSafe />
                                {!hideDepositCol && RecIcon && (
                                  <Badge variant="outline" className={`text-[10px] gap-1 ${rec!.color}`} title={rec!.label}>
                                    <RecIcon className="h-3 w-3" />
                                    {rec!.label}
                                  </Badge>
                                )}
                              </>
                            }
                            actions={
                              <>
                                {!isShared && (
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    className="h-7 w-7 text-muted-foreground hover:text-foreground"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setShareCheckId(check.id);
                                    }}
                                    aria-label="Share check with partner"
                                    title="Share with partner"
                                  >
                                    <Share2 className="h-3.5 w-3.5" />
                                  </Button>
                                )}
                                {!isShared && ["deposited", "fundsreleased", "fundsreceived"].includes(activeTab) && !(check as any).returned_at && (
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    className="h-7 w-7 text-orange-400 hover:text-orange-300 hover:bg-orange-500/10"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setMarkReturnedCheck({
                                        id: check.id,
                                        label: check.check_number ? `Check #${check.check_number}` : "Check",
                                      });
                                    }}
                                    aria-label="Mark check returned by bank"
                                    title="Mark returned by bank"
                                  >
                                    <RotateCcw className="h-3.5 w-3.5" />
                                  </Button>
                                )}
                                {canDelete && !isShared && (
                                  <div onClick={(e) => e.stopPropagation()}>
                                    <AdminDeleteCheckButton
                                      checkId={check.id}
                                      checkNumber={check.check_number}
                                      tenantId={check.tenant_id}
                                      onDeleted={() => {
                                        optimisticRemove(qc, [check.id]);
                                        setSelectedCheck(null);
                                        qc.invalidateQueries({ queryKey: ["check-intake-items"] });
                                        qc.invalidateQueries({ queryKey: ["check-dashboard-counts"] });
                                      }}
                                      size="icon"
                                      variant="ghost"
                                      label=""
                                      className="h-7 w-7"
                                    />
                                  </div>
                                )}
                              </>
                            }
                          />
                        );
                      };

                      if (shouldVirtualizeQueue) {
                        // Large lanes keep virtualization; the scroll box is needed for
                        // it, but it is tall on phones so several checks show at once.
                        const virtualItems = queueVirtualizer.getVirtualItems();
                        const totalSize = queueVirtualizer.getTotalSize();
                        const paddingTop = virtualItems.length > 0 ? virtualItems[0].start : 0;
                        const paddingBottom = virtualItems.length > 0 ? totalSize - virtualItems[virtualItems.length - 1].end : 0;
                        return (
                          <div ref={queueScrollRef} className="overflow-y-auto h-[70vh] lg:h-[calc(100vh-460px)] min-h-[300px] min-w-0">
                            <div className="px-2">
                              {paddingTop > 0 && <div aria-hidden="true" style={{ height: paddingTop }} />}
                              {virtualItems.map((vi) => {
                                const item = flatQueueItems[vi.index];
                                if (!item) return null;
                                return (
                                  <div key={item.key} data-index={vi.index} ref={queueVirtualizer.measureElement} className="py-1">
                                    {item.kind === "header" ? renderHeaderRow(item.group) : renderCheckRow(item.check)}
                                  </div>
                                );
                              })}
                              {paddingBottom > 0 && <div aria-hidden="true" style={{ height: paddingBottom }} />}
                            </div>
                          </div>
                        );
                      }

                      return (
                        <ScrollArea className={COMPACT_LIST_SCROLL_CLASS}>
                          <CompactCheckListBody>
                            {groupedFilteredChecks.map((group) => (
                              <Fragment key={group.key}>
                                {renderHeaderRow(group)}
                                {group.checks.map((check) => (
                                  <Fragment key={check.id}>{renderCheckRow(check)}</Fragment>
                                ))}
                              </Fragment>
                            ))}
                          </CompactCheckListBody>
                        </ScrollArea>
                      );
                    })()
                  )}
                  {activeTab === "deposited" && (() => {
                    const totalDeposited = stageTotals?.get("deposited")?.count ?? depositedRows.length;
                    const canLoadMore = depositedRows.length >= depositedLimit && depositedRows.length < totalDeposited;
                    if (!canLoadMore && depositedRows.length === 0) return null;
                    return (
                      <div className="flex items-center justify-center gap-3 py-4 text-xs text-muted-foreground border-t">
                        <span>
                          Showing {depositedRows.length.toLocaleString()} of {totalDeposited.toLocaleString()} deposited
                        </span>
                        {canLoadMore && (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={isFetchingDeposited}
                            onClick={() => setDepositedLimit((n) => n + DEPOSITED_PAGE_SIZE)}
                          >
                            {isFetchingDeposited ? "Loading…" : `Load ${DEPOSITED_PAGE_SIZE} more`}
                          </Button>
                        )}
                      </div>
                    );
                  })()}
                </div>

              </CardContent>
            </Card>




            {/* Detail panel — hidden on mobile when no check selected */}
            <div
              className={`split-column ${selectedCheck ? "check-detail-panel " : ""}transition-all duration-300 ease-in-out lg:flex-shrink-0 overflow-hidden w-full min-w-0 ${isMobile && !selectedCheck ? "hidden" : ""}`}
              style={!isMobile ? { width: selectedCheck ? "42%" : "20%" } : undefined}
            >
              {selectedCheck ? (
                <div className="space-y-2">
                  {isMobile && (
                    <div className="sticky top-0 z-10 bg-background border-b pb-2 mb-2 -mx-4 px-4">
                      <Button
                        variant="ghost"
                        size="sm"
                        className="gap-1 -ml-2 h-8 text-xs"
                        onClick={() => setSelectedCheck(null)}
                      >
                        <ArrowLeft className="h-4 w-4" /> Back to checks
                      </Button>
                    </div>
                  )}
                  <BuildAfterOpening>
                    <CheckDetailPanel
                      checkId={selectedCheck}
                      onRefresh={() => qc.invalidateQueries({ queryKey: ["check-intake-items"] })}
                      onDeleted={() => setSelectedCheck(null)}
                    />
                  </BuildAfterOpening>
                </div>
              ) : (
                <Card className="flex flex-col items-center justify-center h-full">
                  <div className="text-center text-muted-foreground">
                    <ClipboardCheck className="h-12 w-12 mx-auto mb-3 opacity-30" />
                    <p className="text-xs">Select a check</p>
                  </div>
                </Card>
              )}
            </div>
          </div>
        )}
        </div>
      </Tabs>

      {/* Bank return capture — deposited checks that came back */}
      {markReturnedCheck && (
        <MarkCheckReturnedDialog
          checkId={markReturnedCheck.id}
          checkLabel={markReturnedCheck.label}
          open={!!markReturnedCheck}
          onOpenChange={(open) => { if (!open) setMarkReturnedCheck(null); }}
          onRecorded={() => {
            qc.invalidateQueries({ queryKey: ["check-intake-items"] });
            qc.invalidateQueries({ queryKey: ["check-intake-items-deposited"] });
            qc.invalidateQueries({ queryKey: ["returned-checks-count"] });
            qc.invalidateQueries({ queryKey: ["returned-checks"] });
          }}
        />
      )}

      {/* Share check dialog */}
      {shareCheckId && (
        <ShareCheckDialog
          checkId={shareCheckId}
          open={!!shareCheckId}
          onOpenChange={(open) => { if (!open) setShareCheckId(null); }}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Summary card (kept for Phase 1 compat)                             */
/* ------------------------------------------------------------------ */

/** The one summary line of a claim file in the compact lane list. */
function claimFileStageDetails(group: CheckGroup, hideReadySignal: boolean): string[] {
  const settledPayees = group.checks.reduce(
    (sum, check) => sum + (check.check_payees ?? []).filter((p) => {
      const status = (p.endorsement_status ?? "").toLowerCase();
      return status === "signed" || status === "waived";
    }).length,
    0,
  );
  const totalPayees = group.checks.reduce((sum, check) => sum + (check.check_payees?.length ?? 0), 0);
  const hasBlocked = group.checks.some((check) => ["loss_draft_required", "branch_deposit_required", "reissue_requested", "needs_review", "manual_review_required"].includes(check.status));
  const hasReady = group.checks.some((check) => check.status === "approved_for_deposit" || check.deposit_recommendation === "ready_for_deposit");
  const hasLossDraft = group.checks.some((check) => check.status === "loss_draft_required");
  const details = [`${settledPayees}/${totalPayees || 0} endorsements received`];
  if (hasLossDraft) details.push("Loss draft visibility active");
  if (hasBlocked) details.push("Blocked / pending");
  if (hasReady && !hideReadySignal) details.push("Ready signal");
  details.push(`$${group.totalAmount.toLocaleString("en-US", { minimumFractionDigits: 2 })}`);
  return details;
}

function ClaimCheckFileHeader({ group, compact = false, hideReadySignal = false }: { group: CheckGroup; compact?: boolean; hideReadySignal?: boolean }) {
  const settledPayees = group.checks.reduce(
    (sum, check) => sum + (check.check_payees ?? []).filter((p) => {
      const status = (p.endorsement_status ?? "").toLowerCase();
      return status === "signed" || status === "waived";
    }).length,
    0,
  );
  const totalPayees = group.checks.reduce((sum, check) => sum + (check.check_payees?.length ?? 0), 0);
  const hasBlocked = group.checks.some((check) => ["loss_draft_required", "branch_deposit_required", "reissue_requested", "needs_review", "manual_review_required"].includes(check.status));
  const hasReady = group.checks.some((check) => check.status === "approved_for_deposit" || check.deposit_recommendation === "ready_for_deposit");
  const hasLossDraft = group.checks.some((check) => check.status === "loss_draft_required");

  const isCashJobGroup = group.checks.every((c) => c.check_source === "cash_job");
  return (
    <div className="flex w-full flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          {isCashJobGroup ? (
            <Badge variant="secondary" className="rounded-full text-[10px] tracking-wide border-amber-500/40 text-amber-500">Cash Job</Badge>
          ) : (
            <Badge variant="secondary" className="rounded-full text-[10px] tracking-wide">Claim Check File</Badge>
          )}
          <span className="font-semibold text-foreground break-words leading-tight">{displayCase(group.policyholderName)}</span>
          {!isCashJobGroup && (
            <Badge variant="outline" className="rounded-full font-mono text-[10px]">Claim #{group.claimNumber}</Badge>
          )}
        </div>
        {!compact && (
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>{group.checks.length} {group.checks.length === 1 ? "check" : "checks"}</span>
            <span>•</span>
            <span>{settledPayees}/{totalPayees || 0} endorsements received</span>
            {hasLossDraft && <span>• Loss draft visibility active</span>}
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 sm:justify-end">
        {hasBlocked && <Badge variant="outline" className="rounded-full border-orange-500/30 text-orange-400 text-[10px]">Blocked / pending</Badge>}
        {hasReady && !hideReadySignal && <Badge variant="outline" className="rounded-full border-emerald-500/30 text-emerald-400 text-[10px]">Ready signal</Badge>}
        <div className="text-sm font-semibold tabular-nums text-foreground">
          ${group.totalAmount.toLocaleString("en-US", { minimumFractionDigits: 2 })}
        </div>
      </div>
    </div>
  );
}

function SummaryCard({
  label,
  count,
  icon: Icon,
  color,
}: {
  label: string;
  count: number;
  icon: typeof Upload;
  color: string;
}) {
  return (
    <Card className="rounded-2xl">
      <CardContent className="p-4 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-medium text-muted-foreground">{label}</p>
          <p className="mt-1 text-2xl font-semibold tracking-tight tabular-nums">{count}</p>
        </div>
        <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-muted ${color}`}>
          <Icon className="h-4 w-4" />
        </div>
      </CardContent>
    </Card>
  );
}

/* ------------------------------------------------------------------ */
/*  Upload form                                                        */
/* ------------------------------------------------------------------ */

function CheckUploadForm({ onSuccess }: { onSuccess: () => void }) {
  const { toast } = useToast();
  const { tenantId } = useTenantFilter();
  
  const [frontFile, setFrontFile] = useState<File | null>(null);
  const [backFile, setBackFile] = useState<File | null>(null);
  // Where the person put the endorsement box when cropping the back photo; the stamp follows it.
  const [backGuideBox, setBackGuideBox] = useState<EndorsementPhotoGuideBox | null>(null);
  const [pendingCrop, setPendingCrop] = useState<{ file: File; side: "front" | "back" } | null>(null);
  const [claimId, setClaimId] = useState<string>("");
  const [claimSearch, setClaimSearch] = useState("");
  const [uploading, setUploading] = useState(false);
  const [claimDropdownOpen, setClaimDropdownOpen] = useState(false);
  const [mortgagee1, setMortgagee1] = useState("");
  const [mortgagee2, setMortgagee2] = useState("");
  const [showSecondMortgagee, setShowSecondMortgagee] = useState(false);

  const { data: claims = [] } = useQuery({
    queryKey: ["claims-for-check-link", claimSearch],
    queryFn: async () => {
      let q = supabase
        .from("claims")
        .select("id, claim_number, policyholder_name")
        .order("created_at", { ascending: false })
        .limit(50);
      if (claimSearch.trim()) {
        q = q.or(`claim_number.ilike.%${claimSearch.trim()}%,policyholder_name.ilike.%${claimSearch.trim()}%`);
      }
      const { data } = await q;
      return (data ?? []) as ClaimOption[];
    },
  });

  const selectedClaim = useMemo(
    () => claims.find((c) => c.id === claimId) ?? null,
    [claims, claimId],
  );

  const handleUpload = async () => {
    if (!frontFile) {
      toast({ title: "Front image required", variant: "destructive" });
      return;
    }
    const mortgageCompanies = mortgageCompanyNamesToSave(mortgagee1, showSecondMortgagee ? mortgagee2 : "");
    if (mortgageCompanies.error) {
      toast({ title: "Mortgage company name too long", description: mortgageCompanies.error, variant: "destructive" });
      return;
    }
    setUploading(true);
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error("Not authenticated");

      const { data: session } = await supabase.auth.getSession();
      const aws = isAwsStaging();

      // AWS staging creates the internal check first so images can use the
      // validated check-scoped S3 prefix (checks/{checkId}/). Production still
      // uploads under checks/{userId}/{claimDir} then inserts.
      let check: { id: string } | null = null;
      let prefix: string;
      const ts = Date.now();

      if (aws) {
        const { createAwsCheck } = await import("@/integrations/aws/workflow");
        const token = session.session?.access_token;
        if (!token) throw new Error("Not authenticated");
        // The claim picked here is linked at create: the server checks that it
        // belongs to this tenant before it writes claim_id.
        const created = await createAwsCheck(token, {
          ...(tenantId ? { tenant_id: tenantId } : {}),
          ...(claimId ? { claim_id: claimId } : {}),
          review_notes: "AWS staging intake",
        });
        check = created.check as { id: string };
        prefix = created.imagePrefix.replace(/\/$/, "");
      } else {
        const claimDir = claimId || "unclaimed";
        prefix = `checks/${user.id}/${claimDir}`;
      }

      const frontPath = `${prefix}/${ts}_front_${frontFile.name}`;

      const { error: fErr } = await supabase.storage
        .from("claim-files")
        .upload(frontPath, frontFile);
      if (fErr) throw new Error(`Front upload failed: ${fErr.message}`);

      let backPath: string | null = null;
      if (backFile) {
        backPath = `${prefix}/${ts}_back_${backFile.name}`;
        const { error: bErr } = await supabase.storage
          .from("claim-files")
          .upload(backPath, backFile);
        if (bErr) throw new Error(`Back upload failed: ${bErr.message}`);
      }

      if (aws && check) {
        const { error: pathErr } = await supabase
          .from("check_intake_items")
          .update({
            front_image_path: frontPath,
            back_image_path: backPath,
            back_image_original_path: backPath,
            back_image_deposit_path: null,
            endorsement_render_status: "idle",
            endorsement_render_meta: null,
            // A new check has no saved placement yet, so the box position starts from the default.
            ...(backPath && backGuideBox !== null
              ? { endorsement_override: { ...endorsementOverrideAtGuide(null, backGuideBox) } }
              : {}),
          })
          .eq("id", check.id);
        if (pathErr) throw new Error(pathErr.message);
      } else {
      const { data: inserted, error: insErr } = await supabase
        .from("check_intake_items")
        .insert({
          front_image_path: frontPath,
          back_image_path: backPath,
          back_image_original_path: backPath,
          back_image_deposit_path: null,
          endorsement_render_status: "idle",
          endorsement_render_meta: null,
          ...(backPath && backGuideBox !== null
            ? { endorsement_override: { ...endorsementOverrideAtGuide(null, backGuideBox) } }
            : {}),
          claim_id: claimId || null,
          uploaded_by: user.id,
          ...(tenantId ? { tenant_id: tenantId } : {}),
        })
        .select()
        .single();

      if (insErr || !inserted) throw new Error(insErr?.message ?? "Insert failed");
      check = inserted;
      }

      // NOTE: Loss draft tracking rows are intentionally NOT created here.
      // They are auto-created by the DB trigger (trg_auto_create_loss_draft)
      // when the check is routed to Loss Draft during review. Creating them
      // at upload time caused duplicate rows in the Loss Draft dashboard.

      if (!check?.id) throw new Error("Insert failed");

      // Mortgage companies typed on the form (owner 2026-12-07): saved as the check's mortgage_company payees, in
      // order, before OCR reads the check (OCR skips a name the check already has). Routing the check to Loss Draft
      // creates its loss draft from them; the loss draft screen offers the 2nd. A failed save does not undo the upload.
      let mortgageCompanyWarning: string | null = null;
      for (const name of mortgageCompanies.names) {
        const { error: payeeErr } = await supabase.from("check_payees").insert({
          check_id: check.id,
          payee_name: name,
          payee_type: MORTGAGE_COMPANY_PAYEE_TYPE,
        });
        if (payeeErr) {
          mortgageCompanyWarning = `${name} was not saved on the check (${payeeErr.message}). Add it on the check's payees.`;
          break;
        }
      }

      // AWS create is image-less by design. After the front image is stored,
      // invoke the same check-ocr-intake path as production. Do not call
      // CheckAlt or Moov from upload.
      const { data: ocrResult, error: fnErr } = await supabase.functions.invoke("check-ocr-intake", {
        body: { checkId: check.id },
        headers: { Authorization: `Bearer ${session.session?.access_token}` },
      });

      const result = ocrResult as { success?: boolean; ocr_success?: boolean; skipped?: boolean; reason?: string; message?: string; error?: string } | null;

      if (fnErr) {
        // Network/edge error — check is uploaded and can still be completed manually in the review queue.
        console.error("OCR invoke error:", fnErr);
        toast({
          title: "Check uploaded — enter details manually",
          description: "We couldn't read this check automatically. It's in the review queue for manual entry.",
        });
      } else if (result?.skipped) {
        // Out of credits or rate-limited: the check goes to the review queue for manual entry.
        toast({
          title: "Check uploaded — automatic reading unavailable",
          description: result.message ?? "Enter the check details in the review queue.",
        });
      } else if (result && ((("success" in result) && !result.success) || (("ocr_success" in result) && !result.ocr_success))) {
        toast({
          title: "Check uploaded — enter details manually",
          description: typeof result.error === "string"
            ? result.error
            : "The check is in the review queue. Please complete the details manually.",
        });
      } else {
        toast({ title: "Check uploaded", description: "Reading the check details now." });
      }
      if (mortgageCompanyWarning) {
        toast({ title: "Mortgage company not saved", description: mortgageCompanyWarning, variant: "destructive" });
      }
      onSuccess();
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : "Unknown error";
      toast({ title: "Upload failed", description: msg, variant: "destructive" });
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <Label>Front of Check *</Label>
        <Input type="file" accept="image/*" onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) setPendingCrop({ file: f, side: "front" });
          e.currentTarget.value = "";
        }} />
        {frontFile && (
          <p className="text-xs text-muted-foreground mt-1 truncate">✓ {frontFile.name}</p>
        )}
      </div>
      <div>
        <Label>Back of Check</Label>
        <Input type="file" accept="image/*" onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) setPendingCrop({ file: f, side: "back" });
          e.currentTarget.value = "";
        }} />
        {backFile && (
          <p className="text-xs text-muted-foreground mt-1 truncate">✓ {backFile.name}</p>
        )}
      </div>
      <CheckImageCropper
        open={!!pendingCrop}
        file={pendingCrop?.file ?? null}
        title={pendingCrop?.side === "back" ? "Crop back of check" : "Crop front of check"}
        side={pendingCrop?.side}
        movableEndorsementGuide
        onCancel={() => setPendingCrop(null)}
        onConfirm={(cropped, placement) => {
          if (pendingCrop?.side === "front") setFrontFile(cropped);
          else if (pendingCrop?.side === "back") {
            setBackFile(cropped);
            setBackGuideBox(placement?.endorsementBox ?? null);
          }
          setPendingCrop(null);
        }}
      />
      {/* Link to Claim is intentionally hidden — this product is sold as a
          standalone check operations platform. When a tenant integrates an
          external CRM, the claim-linking UI will be re-enabled here. */}

      {/* Mortgagees on the check — supports up to two mortgage companies.
          Each one creates an independent Loss Draft tracking row that
          goes through its own monitored / not-monitored process. */}
      <div className="space-y-2 rounded-md border bg-muted/20 p-3">
        <div className="flex items-center gap-2">
          <Building2 className="h-4 w-4 text-amber-400" />
          <Label className="text-xs font-medium">Mortgage company on check (optional)</Label>
        </div>
        <Input
          placeholder="1st mortgage company name (as listed on check)"
          value={mortgagee1}
          onChange={(e) => setMortgagee1(e.target.value)}
          className="h-9"
        />
        {showSecondMortgagee ? (
          <div className="flex items-center gap-2">
            <Input
              placeholder="2nd mortgage company name"
              value={mortgagee2}
              onChange={(e) => setMortgagee2(e.target.value)}
              className="h-9"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-8 w-8 shrink-0"
              onClick={() => { setMortgagee2(""); setShowSecondMortgagee(false); }}
              aria-label="Remove second mortgagee"
              title="Remove second mortgagee"
            >
              <XIcon className="h-3.5 w-3.5" />
            </Button>
          </div>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 text-xs text-primary hover:text-primary"
            onClick={() => setShowSecondMortgagee(true)}
          >
            <Plus className="h-3 w-3 mr-1" />
            Add 2nd mortgage company
          </Button>
        )}
        <p className="text-[11px] text-muted-foreground">
          Saved on the check. When the check goes to Loss Draft, the 1st
          gets its loss draft; add the 2nd there (it is filled in), with its
          own monitored / not-monitored choice.
        </p>
      </div>

      <Button onClick={handleUpload} disabled={uploading || !frontFile} className="w-full">
        {uploading ? <RefreshCw className="h-4 w-4 mr-2 animate-spin" /> : <Upload className="h-4 w-4 mr-2" />}
        {uploading ? "Processing..." : "Upload & Analyze"}
      </Button>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Re-run OCR button                                                   */
/* ------------------------------------------------------------------ */

function RerunOcrButton({ checkId, onSuccess }: { checkId: string; onSuccess: () => void }) {
  const [running, setRunning] = useState(false);
  const { toast } = useToast();

  const handleRerun = async () => {
    setRunning(true);
    try {
      const { data: session } = await supabase.auth.getSession();
      const { data, error } = await supabase.functions.invoke("check-ocr-intake", {
        body: { checkId },
        headers: { Authorization: `Bearer ${session.session?.access_token}` },
      });
      if (error) throw new Error(await getFunctionErrorMessage(error, "OCR failed"));
      if (data && typeof data === "object" && (("success" in data && !data.success) || ("ocr_success" in data && !data.ocr_success))) {
        throw new Error(typeof data.error === "string" ? data.error : "OCR failed");
      }
      toast({ title: "OCR re-run complete" });
      onSuccess();
    } catch (e: unknown) {
      toast({ title: "OCR re-run failed", description: e instanceof Error ? e.message : "Unknown error", variant: "destructive" });
    } finally {
      setRunning(false);
    }
  };

  return (
    <Button variant="outline" size="sm" className="w-full text-xs h-7" onClick={handleRerun} disabled={running}>
      <RefreshCw className={`h-3 w-3 mr-1 ${running ? "animate-spin" : ""}`} />
      {running ? "Re-analyzing..." : "Re-run OCR"}
    </Button>
  );
}

/* ------------------------------------------------------------------ */
/*  Detail panel                                                       */
/* ------------------------------------------------------------------ */

function CheckDetailPanel({
  checkId,
  onRefresh,
  onDeleted,
  initialTab,
}: {
  checkId: string;
  onRefresh: () => void;
  onDeleted?: () => void;
  /** The tab shown first (Outstanding opens a check on its ledger: "funds"). Default: Overview. */
  initialTab?: string;
}) {
  const { requireStepUp } = useStepUp();
  const [detailTab, setDetailTab] = useState(initialTab ?? "overview");
  const isMobileDetail = useIsMobile();
  const [undoing, setUndoing] = useState(false);
  const [reuploadingBack, setReuploadingBack] = useState(false);
  const [preparingDepositPrint, setPreparingDepositPrint] = useState(false);
  const [showEndorsementAdjuster, setShowEndorsementAdjuster] = useState(false);
  const [hasUnapprovedEndorsementDeposit, setHasUnapprovedEndorsementDeposit] = useState(false);
  const requestCloseEndorsementAdjuster = useCallback(() => {
    if (hasUnapprovedEndorsementDeposit) {
      const ok = window.confirm(
        "You generated a deposit image but haven't approved it yet. Close anyway? The unapproved image will be discarded.",
      );
      if (!ok) return;
    }
    setHasUnapprovedEndorsementDeposit(false);
    setShowEndorsementAdjuster(false);
  }, [hasUnapprovedEndorsementDeposit]);
  const [depositViewerOpen, setDepositViewerOpen] = useState(false);
  const [depositViewerUrl, setDepositViewerUrl] = useState<string | null>(null);
  const [openingDepositView, setOpeningDepositView] = useState(false);
  const [depositingWithCheckAlt, setDepositingWithCheckAlt] = useState(false);
  const [depositPhase, setDepositPhase] = useState<DepositPhase>("idle");
  const [frontImageDimensions, setFrontImageDimensions] = useState<{ width: number; height: number } | null>(null);
  const [backImageDimensions, setBackImageDimensions] = useState<{ width: number; height: number } | null>(null);



  // Whether this tenant has CheckAlt RDC turned on (platform switch +
  // its own registered FinCapture account) — gates the per-check
  // "Deposit Check" button without exposing checkalt_tenant_accounts
  // or checkalt_config (both admin-only under RLS) to regular staff.
  const { tenantId: checkAltTenantId } = useTenantFilter();
  const { data: checkAltEnabledRaw = false } = useQuery({
    queryKey: ["checkalt-enabled", checkAltTenantId],
    queryFn: async () => {
      const { data, error } = await supabase.rpc("is_checkalt_enabled_for_tenant", {
        _tenant_id: checkAltTenantId,
      });
      if (error) throw error;
      return !!data;
    },
    enabled: !!checkAltTenantId,
  });
  // CheckAlt is hidden platform-wide for now (see src/lib/depositRails.ts).
  const checkAltEnabled = SHOW_CHECKALT && checkAltEnabledRaw;

  // Count of explicit payees on this check — used to decide whether to show
  // the fallback email-based endorsement composer.
  const { data: payeesCount = 0 } = useQuery({
    queryKey: ["check-payees-count", checkId],
    queryFn: async () => {
      const owner = await supabase
        .from("check_payees")
        .select("id", { count: "exact", head: true })
        .eq("check_id", checkId);
      if (owner.error) throw owner.error;
      if ((owner.count ?? 0) > 0) return owner.count ?? 0;
      const partner = await (supabase as any)
        .from(PARTNER_CHECK_PAYEES)
        .select("id", { count: "exact", head: true })
        .eq("check_id", checkId);
      if (partner.error) throw partner.error;
      return partner.count ?? 0;
    },
  });
  const [movingToDeposited, setMovingToDeposited] = useState(false);
  const [bypassingEndorsements, setBypassingEndorsements] = useState(false);
  const [branchApprovedAt, setBranchApprovedAt] = useState<number | null>(null);
  const [showForceMove, setShowForceMove] = useState(false);
  const [detailShareOpen, setDetailShareOpen] = useState(false);
  const { user } = useAuth();
  // The Audit tab is for management (the platform owner), also when viewing a tenant; tenants do not see it.
  const showAuditTab = isPlatformOwner(user?.email, user?.id);
  const { toast } = useToast();
  const qc = useQueryClient();
  const { tenantId } = useTenantFilter();
  const { tenant: currentTenant } = useTenant();

   const { data: check } = useQuery({
    queryKey: ["check-detail", checkId],
    queryFn: async () => {
      const t0 = performance.now();
      const { data, error } = await supabase
        .from("check_intake_items")
        .select(CHECK_DETAIL_SELECT)
        .eq("id", checkId)
        .single();
      if (error) throw error;
      if (import.meta.env.DEV) {
        console.log(`[perf] check-detail ${checkId.slice(0, 8)} in ${(performance.now() - t0).toFixed(0)}ms`);
      }
      return await attachPartnerPayees(data as CheckItem, tenantId);
    },
  });
  const duplicateRows = useMemo(() => (check ? [check] : []), [check]);
  const checkDuplicates = useDuplicateChecks(check?.tenant_id ?? tenantId, duplicateRows).get(checkId);

  // Realtime: refresh check detail + endorsements when any partner deposits or a payee signs.
  // AWS staging: poll while the detail panel is open.
  const pollCheckDetail = useCallback(() => {
    if (!checkId) return;
    qc.invalidateQueries({ queryKey: ["check-detail", checkId] });
    qc.invalidateQueries({ queryKey: ["check-endorsement-signatures", checkId] });
  }, [checkId, qc]);
  useAwsPollingFallback(!!checkId, pollCheckDetail, 12_000);

  useEffect(() => {
    if (!checkId) return;
    const channel = supabase
      .channel(`check-detail-rt-${checkId}`)
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "check_intake_items", filter: `id=eq.${checkId}` },
        () => {
          qc.invalidateQueries({ queryKey: ["check-detail", checkId] });
        },
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "check_endorsements", filter: `check_id=eq.${checkId}` },
        () => {
          qc.invalidateQueries({ queryKey: ["check-endorsement-signatures", checkId] });
        },
      )
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, [checkId, qc]);
  const savedOverride = (check?.endorsement_override as unknown as EndorsementOverride | null) ?? null;
  const showPayToOrder = savedOverride?.showPayToOrder ?? false;
  // Ownership: only the tenant that uploaded the check can edit it. Partners with whom
  // the check is shared are strictly read-only.
  const checkOwnerTenantId = (check as any)?.tenant_id as string | null | undefined;
  // "Pay to the order of" name: the owning tenant's Company Name (tenants.name),
  // the same name endorsement-composite.mjs stamps on the deposit image.
  const endorsementCompanyName = endorsementCompanyNameForCheck(check, currentTenant);
  const isOwner = !!tenantId && !!checkOwnerTenantId && tenantId === checkOwnerTenantId;
  const isSharedView = !!check && !isOwner;
  // Check Alt Deposit/Resubmit is only for owner/admin/manager/operator members
  // of the check's tenant. Viewers and partners a check is shared with do not
  // see it; the server refuses them either way.
  const checkAltAccess = useCheckAltAccess();
  const canDepositWithCheckAlt = isOwner && checkAltAccess.canOperateIn(checkOwnerTenantId);
  // A shared (partner) view is never allowed, so it needs no membership load.
  const checkAltDepositAccess = checkAltAccessState({
    isLoading: isOwner && checkAltAccess.isLoading,
    isError: isOwner && checkAltAccess.isError,
    allowed: canDepositWithCheckAlt,
  });

  const { data: frontImageUrl } = useQuery({
    queryKey: ["check-front-img", check?.front_image_path],
    enabled: !!check?.front_image_path,
    queryFn: async () => {
      if (isSharedView && check?.id) {
        const { data, error } = await supabase.functions.invoke("get-check-image-urls", {
          body: { checkId: check.id },
        });
        if (error) throw error;
        return (data as any)?.frontUrl ?? null;
      }
      const path = toStorageObjectPath(check!.front_image_path);
      if (!path) return null;
      const { data } = await supabase.storage
        .from("claim-files")
        .createSignedUrl(path, 3600);
      return data?.signedUrl ?? null;
    },
  });

  const {
    data: sharedBackImageUrl,
    error: backImageUrlError,
    isFetching: backImageUrlFetching,
    refetch: refetchBackImageUrl,
  } = useQuery({
    queryKey: ["check-back-img-shared", check?.id, check?.back_image_path],
    enabled: !!check?.id && !!check?.back_image_path && isSharedView,
    retry: 1,
    queryFn: async () => {
      const { data, error } = await supabase.functions.invoke("get-check-image-urls", {
        body: { checkId: check!.id },
      });
      if (error) throw error;
      return (data as any)?.backOriginalUrl ?? (data as any)?.backUrl ?? null;
    },
  });

  const {
    data: endorsementAdjusterImageSource,
    error: endorsementAdjusterImageUrlError,
    isFetching: endorsementAdjusterImageUrlFetching,
    refetch: refetchEndorsementAdjusterImageUrl,
  } = useQuery({
    // Keyed on the clean original only. Generating a deposit image writes back_image_deposit_path,
    // and the check's live update then refetches the check; keying on that column re-resolved this
    // image, unmounted the adjuster and dropped the generated preview before it could be approved.
    queryKey: ["check-back-img-original-for-adjuster", check?.id, check?.back_image_path, (check as any)?.back_image_original_path],
    // Prefetch on mount so opening the adjuster is instant — resolving the
    // original back-image path can cost 1-2 round trips (audit lookup + signed
    // URL) plus a full image download to read dimensions.
    enabled: !!check?.id && (
      !!check?.back_image_path
      || !!(check as any)?.back_image_original_path
      || !!(check as any)?.back_image_deposit_path
    ) && !isSharedView,
    staleTime: 5 * 60 * 1000,
    retry: 1,
    // Keep the open adjuster mounted while a changed key resolves.
    placeholderData: keepPreviousData,
    queryFn: async () => {
      const record: CleanBackOriginalRecord = {
        back_image_original_path: ((check as any)?.back_image_original_path as string | null) ?? null,
        back_image_path: check!.back_image_path ?? null,
        back_image_deposit_path: ((check as any)?.back_image_deposit_path as string | null) ?? null,
        endorsement_render_meta: (check as any)?.endorsement_render_meta ?? null,
      };

      const recovered = await resolveCleanBackOriginalPath({
        record,
        normalizePath: (value) => toStorageObjectPath(value),
        probeCleanStemPaths: async (candidates) => {
          const found: string[] = [];
          for (const candidate of candidates) {
            if (!candidate || isGeneratedBackArtifactPath(candidate)) continue;
            const { data } = await supabase.storage
              .from("claim-files")
              .createSignedUrl(candidate, 3600);
            if (data?.signedUrl) found.push(candidate);
          }
          return found;
        },
        loadAudits: async () => {
          const { data } = await supabase
            .from("check_audit_log")
            .select("event_data")
            .eq("check_id", check!.id)
            .order("created_at", { ascending: false })
            .limit(25);
          return (data ?? []).map((row: { event_data?: unknown }) => {
            const raw = row?.event_data;
            const eventData = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
            return {
              original_back_image_path: eventData.original_back_image_path as string | undefined,
              original_back_path: eventData.original_back_path as string | undefined,
              endorsed_back_image_path: eventData.endorsed_back_image_path as string | undefined,
              composited_path: eventData.composited_path as string | undefined,
              composited_back_path: eventData.composited_back_path as string | undefined,
            } satisfies CleanBackOriginalAudit;
          });
        },
        loadSiblingNames: async (directory) => {
          const { data, error } = await supabase.storage
            .from("claim-files")
            .list(directory, { limit: 100 });
          if (error) return [];
          return (data ?? []).map((entry: { name?: string | null; key?: string | null; path?: string | null }) => {
            const raw = String(entry?.name ?? entry?.key ?? entry?.path ?? "").trim();
            if (!raw) return "";
            return raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
          }).filter(Boolean);
        },
      });

      const sourcePath = assertCleanBackOriginalPath(recovered.path);
      const { data } = await supabase.storage
        .from("claim-files")
        .createSignedUrl(sourcePath, 3600);
      return data?.signedUrl
        ? { url: data.signedUrl, path: sourcePath }
        : null;
    },
  });

  // While the adjuster is open, hold on to the source it opened with for as long as the clean
  // original path is the same. Any server push (useLiveDataRefresh) refetches every active query,
  // including this one, and a refetch returns a new signed URL for the same image. A new URL reset
  // backImageDimensions, unmounted the adjuster and dropped the generated deposit image before it
  // could be approved. The adjuster mints its own fresh URL before rendering, so an older URL
  // here is safe; a different path (a re-upload) still replaces it.
  const [pinnedAdjusterSource, setPinnedAdjusterSource] = useState<{ url: string; path: string } | null>(null);
  useEffect(() => {
    const next = endorsementAdjusterImageSource ?? null;
    setPinnedAdjusterSource((prev) => {
      if (!next) return showEndorsementAdjuster ? prev : null;
      if (showEndorsementAdjuster && prev && prev.path === next.path) return prev;
      return next;
    });
  }, [endorsementAdjusterImageSource, showEndorsementAdjuster]);
  const adjusterSource = pinnedAdjusterSource ?? endorsementAdjusterImageSource ?? null;

  const backImageUrl = isSharedView
    ? (sharedBackImageUrl ?? null)
    : (adjusterSource?.url ?? null);

  const endorsementAdjusterSourceUrl = backImageUrl;
  const endorsementAdjusterSourcePath =
    adjusterSource?.path ??
    toStorageObjectPath(((check as any)?.back_image_original_path as string | null) ?? check?.back_image_path ?? null);

  const [backImageDimError, setBackImageDimError] = useState<string | null>(null);
  const [backImageDimReloadKey, setBackImageDimReloadKey] = useState(0);
  useEffect(() => {
    setBackImageDimensions(null);
    setBackImageDimError(null);
    if (!endorsementAdjusterSourceUrl) return;
    let cancelled = false;
    const img = new Image();
    img.decoding = "async";
    const timeout = window.setTimeout(() => {
      if (!cancelled && !img.complete) {
        setBackImageDimError("Timed out loading check image.");
      }
    }, 10000);
    img.onload = () => {
      if (cancelled) return;
      window.clearTimeout(timeout);
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        setBackImageDimensions({ width: img.naturalWidth, height: img.naturalHeight });
      } else {
        setBackImageDimError("Check image reported zero dimensions.");
      }
    };
    img.onerror = () => {
      if (cancelled) return;
      window.clearTimeout(timeout);
      setBackImageDimError("We couldn't load the check image.");
    };
    img.src = endorsementAdjusterSourceUrl;
    return () => { cancelled = true; window.clearTimeout(timeout); };
  }, [endorsementAdjusterSourceUrl, backImageDimReloadKey]);

  // Hard preparation timeout so "Preparing endorsement editor…" can never hang.
  const [endorsementPrepTimedOut, setEndorsementPrepTimedOut] = useState(false);
  const endorsementEditorReady = !!endorsementAdjusterSourceUrl && !!backImageDimensions;
  useEffect(() => {
    setEndorsementPrepTimedOut(false);
    if (!showEndorsementAdjuster) return;
    if (endorsementEditorReady) return;
    const t = window.setTimeout(() => setEndorsementPrepTimedOut(true), 8000);
    return () => window.clearTimeout(t);
  }, [showEndorsementAdjuster, endorsementEditorReady, backImageDimReloadKey, endorsementAdjusterSourceUrl]);

  const endorsementPrepError =
    backImageDimError ||
    (endorsementPrepTimedOut && !endorsementEditorReady
      ? "The endorsement editor could not finish loading. The check image may be temporarily unavailable."
      : null) ||
    ((endorsementAdjusterImageUrlError || backImageUrlError) && !endorsementAdjusterSourceUrl
      ? "We couldn't resolve the back-of-check image URL."
      : null);

  const retryEndorsementPrep = useCallback(() => {
    setEndorsementPrepTimedOut(false);
    setBackImageDimError(null);
    setBackImageDimensions(null);
    // A retry wants a fresh signed URL, not the one the open adjuster is holding.
    setPinnedAdjusterSource(null);
    qc.invalidateQueries({ queryKey: ["check-back-img-shared", check?.id] });
    qc.invalidateQueries({ queryKey: ["check-back-img-original-for-adjuster", check?.id] });
    void refetchBackImageUrl();
    void refetchEndorsementAdjusterImageUrl();
    setBackImageDimReloadKey((k) => k + 1);
  }, [qc, check?.back_image_path, check?.id, refetchBackImageUrl, refetchEndorsementAdjusterImageUrl]);

  useEffect(() => {
    setFrontImageDimensions(null);
    if (!frontImageUrl) return;
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (!cancelled) setFrontImageDimensions({ width: img.naturalWidth, height: img.naturalHeight });
    };
    img.src = frontImageUrl;
    return () => { cancelled = true; };
  }, [frontImageUrl]);



  const { data: auditLog = [] } = useQuery({
    queryKey: ["check-audit", checkId],
    queryFn: async () => {
      const { data } = await supabase
        .from("check_audit_log")
        .select("*")
        .eq("check_id", checkId)
        .order("created_at", { ascending: false });
      return (data ?? []) as AuditEntry[];
    },
  });

  // Fetch endorsements for blocking banner (moved above early return to fix hooks order)
  const { data: endorsements = [] } = useQuery({
    queryKey: ["check-endorsements-summary", checkId],
    queryFn: async () => {
        const [{ data: endorsementData, error: endorsementError }, { data: payeeData, error: payeeError }] = await Promise.all([
        selectOwnerThenPartner("check_endorsements", PARTNER_CHECK_ENDORSEMENTS, (from) =>
          from
            .select("id, payee_name, payee_type, status, signature_image_url, signature_method, signed_at, created_at")
            .eq("check_id", checkId),
        ),
        selectOwnerThenPartner("check_payees", PARTNER_CHECK_PAYEES, (from) =>
          from
            .select("id, payee_name, payee_type, endorsement_status, endorsed_at, contact_email, contact_phone, notification_sent_via, notification_sent_at")
            .eq("check_id", checkId),
        ),
      ]);

      if (endorsementError) throw endorsementError;
      if (payeeError) throw payeeError;

      return mergeEndorsementSummaryRows(
        checkId,
        (endorsementData ?? []) as CheckEndorsementSummary[],
        (payeeData ?? []) as CheckPayee[],
      );
    },
  });

  // Funds: payment count for this check (visible to either sender or recipient)
  const { data: incomingPaymentCount = 0 } = useQuery({
    queryKey: ["check-funds-count", checkId, tenantId],
    enabled: !!checkId && !!tenantId,
    queryFn: async () => {
      const { count } = await supabase
        .from("claim_check_payments")
        .select("id", { count: "exact", head: true })
        .eq("check_intake_item_id", checkId);
      return count ?? 0;
    },
  });

  // Funds: identify the contractor partner (target tenant) when PA is viewing
  const { data: contractorPartner } = useQuery({
    queryKey: ["check-contractor-partner", checkId, tenantId],
    enabled: !!checkId && !!tenantId && !!check && (check as any)?.tenant_id === tenantId,
    queryFn: async () => {
      const { data } = await supabase
        .from("shared_checks")
        .select("target_tenant_id")
        .eq("check_id", checkId)
        .eq("source_tenant_id", tenantId!)
        .is("revoked_at", null)
        .limit(1)
        .maybeSingle();
      if (!data) return null;
      const { data: tenant } = await supabase
        .from("tenants_public" as any)
        .select("id, name")
        .eq("id", data.target_tenant_id)
        .maybeSingle();
      return { id: data.target_tenant_id as string, name: (tenant as any)?.name as string ?? "Contractor" };
    },
  });


  // Fetch linked accounting entry
  const { data: accountingEntry } = useQuery({
    queryKey: ["check-accounting-link", checkId],
    queryFn: async () => {
      const { data } = await supabase
        .from("claim_checks")
        .select("id, deposit_status, eligibility_status, mortgage_flag, source")
        .eq("check_intake_item_id", checkId)
        .maybeSingle();
      return data;
    },
  });

  // Fetch loss draft tracking record if required
  const { data: lossDraftRecord } = useQuery({
    queryKey: ["check-loss-draft-link", checkId],
    enabled: !!check && (check.status === "loss_draft_required" || check.status === "needs_review"),
    queryFn: async () => {
      const { data } = await supabase
        .from("loss_draft_tracking")
        .select("id")
        .eq("check_intake_item_id", checkId)
        .maybeSingle();
      return data;
    },
  });

  const loadImageDimensions = useCallback((url: string) => {
    return new Promise<{ width: number; height: number }>((resolve, reject) => {
      const img = new Image();
      img.decoding = "async";
      img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
      img.onerror = () => reject(new Error(`Failed to load image dimensions for ${url}`));
      img.src = url;
    });
  }, []);

  const escPrint = useCallback((value: unknown) => {
    if (value == null) return "";
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/\"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }, []);

  const canUndo = check && ['branch_deposit_required', 'approved_for_deposit', 'loss_draft_required', 'reissue_requested'].includes(check.status) && check.status !== 'deposited';

  const handleBypassEndorsements = async () => {
    if (!user?.id || !check) return;
    setBypassingEndorsements(true);
    // Phase 4: reflect the stage move in the queue instantly.
    const rollbackStage = optimisticStage(qc, [checkId], "branch_deposit_required");
    try {

      const now = new Date().toISOString();

      const { error: endorsementErr } = await supabase
        .from("check_endorsements")
        .update({
          status: "signed",
          signed_at: now,
          signature_method: "physical_check",
          notes: "Physical endorsements already received on check",
          updated_at: now,
        })
        .eq("check_id", checkId)
        .not("status", "in", '("signed","waived")');
      if (endorsementErr) throw endorsementErr;

      const { error: payeeErr } = await supabase
        .from("check_payees")
        .update({
          endorsement_status: "signed",
          endorsed_at: now,
          updated_at: now,
        })
        .eq("check_id", checkId)
        .not("endorsement_status", "eq", "signed");
      if (payeeErr) throw payeeErr;

      const { error: decisionErr } = await supabase.rpc("submit_check_review_decision_safe", {
        p_check_id: checkId,
        p_reviewer_id: user.id,
        p_deposit_path: "branch_deposit_required",
        p_reviewer_notes: "Physical endorsements already received; moved directly to branch deposit.",
      });
      if (decisionErr) throw decisionErr;

      await supabase.from("check_audit_log").insert({
        check_id: checkId,
        event_type: "endorsement_bypass",
        actor_id: user.id,
        event_description: "Physical endorsements confirmed on check. Moved directly to branch deposit.",
      });

      toast({ title: "Moved to Branch Deposit", description: "Endorsements were marked received from the physical check." });
      qc.invalidateQueries({ queryKey: ["check-detail", checkId] });
      qc.invalidateQueries({ queryKey: ["review-check-detail", checkId] });
      qc.invalidateQueries({ queryKey: ["check-endorsements-summary", checkId] });
      qc.invalidateQueries({ queryKey: ["check-audit", checkId] });
      qc.invalidateQueries({ queryKey: ["check-review-queue"] });
      qc.invalidateQueries({ queryKey: ["check-dashboard-counts"] });
      onRefresh();
    } catch (e: any) {
      rollbackStage();
      toast({ title: "Move failed", description: e.message, variant: "destructive" });
    } finally {
      setBypassingEndorsements(false);
    }
  };

  const handleUndoDecision = async () => {
    if (!user?.id || !check) return;
    setUndoing(true);
    const rollbackStage = optimisticStage(qc, [checkId], "needs_review");
    try {
      const { data, error } = await supabase.rpc("submit_check_review_decision_safe", {
        p_check_id: checkId,
        p_reviewer_id: user.id,
        p_deposit_path: "revert_to_review",
        p_reviewer_notes: `Reverted from ${check.status} back to review`,
      });
      if (error) throw error;
      toast({ title: "Decision reverted", description: "Check returned to review queue." });
      qc.invalidateQueries({ queryKey: ["check-detail", checkId] });
      qc.invalidateQueries({ queryKey: ["check-audit", checkId] });
      qc.invalidateQueries({ queryKey: ["check-intake-items"] });
      onRefresh();
    } catch (e: any) {
      rollbackStage();
      toast({ title: "Error", description: e.message, variant: "destructive" });
    } finally {
      setUndoing(false);
    }
  };


  // Per-tenant deposits switch (platform owner, SQL 98): off disables every deposit action here.
  const { depositsEnabled } = useTenantDepositsEnabled(check?.tenant_id);

  // Branch deposit → Deposited transition
  // Routes through the deposit pipeline so the check appears in Deposit Operations
  // and reconciliation reports (creates a deposit_items row).
  const handleMoveToDeposited = async (force = false) => {
    if (!user?.id || !check) return;
    if (!depositsEnabled) {
      toast({ title: "Deposits are off", description: DEPOSITS_DISABLED_MESSAGE, variant: "destructive" });
      return;
    }
    // The bank did not confirm an earlier deposit of this check: it may still hold it. Ask before recording a
    // deposit made another way, so the check is not deposited twice.
    const lastBankAttempt = (check.checkalt_deposits ?? [])
      .slice()
      .sort((a: any, b: any) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""))[0];
    if (lastBankAttempt && String(lastBankAttempt.status) === "error" && typeof window !== "undefined"
      && !window.confirm(`${BANK_NOT_CONFIRMED_USER_ERROR} Make sure it is not already in your bank account, so the check is not deposited twice. Mark it deposited?`)) {
      return;
    }
    setMovingToDeposited(true);
    const rollbackStage = optimisticStage(qc, [checkId], "deposited");
    try {

      // 1. Check if a deposit_items row already exists for this check
      const { data: existingItem } = await supabase
        .from("deposit_items")
        .select("id, status")
        .eq("check_id", checkId)
        .maybeSingle();

      let depositItemId = existingItem?.id ?? null;

      // 2. If not, we need check.status = 'approved_for_deposit' to call prepare_deposit.
      //    If we're force-moving from branch_deposit_required (or some other state),
      //    flip it to approved_for_deposit first so the RPC accepts it.
      if (!depositItemId) {
        if (check.status !== "approved_for_deposit") {
          const { error: flipErr } = await supabase
            .from("check_intake_items")
            .update({ status: "approved_for_deposit", updated_at: new Date().toISOString() })
            .eq("id", checkId);
          if (flipErr) throw flipErr;
        }

        const { data: prepData, error: prepErr } = await supabase.rpc("deposit_action", {
          p_action: "prepare_deposit",
          p_actor_id: user.id,
          p_check_id: checkId,
          p_notes: force ? "Force-moved from Check Command Center" : "Moved to deposit pipeline from Check Command Center",
        });
        if (prepErr) throw prepErr;
        depositItemId = (prepData as any)?.deposit_item_id ?? null;
        if (!depositItemId) throw new Error("prepare_deposit did not return a deposit_item_id");
      }

      // 3. Read the deposit item state. The AWS mark_manual_deposit RPC owns
      // the manual_branch assignment, so do not run assign_provider first.
      // That avoids requiring manual_branch to be an active external provider.
      const { data: itemAfterPrep } = await supabase
        .from("deposit_items")
        .select("status")
        .eq("id", depositItemId)
        .single();

      // 4. Mark as manually deposited (sets provider = 'manual_branch' and
      // check_intake_items.status/check_stage = 'deposited' without provider execution).
      if (itemAfterPrep?.status !== "succeeded" && itemAfterPrep?.status !== "reconciled") {
        const { error: markErr } = await supabase.rpc("deposit_action", {
          p_action: "mark_manual_deposit",
          p_actor_id: user.id,
          p_deposit_item_id: depositItemId,
          p_notes: force ? "Force-marked deposited from Check Command Center" : "Marked deposited from Check Command Center",
        });
        if (markErr) throw markErr;
      }

      await supabase.from("check_audit_log").insert({
        check_id: checkId,
        event_type: force ? "force_moved_to_deposited" : "moved_to_deposited",
        actor_id: user.id,
        event_description: force
          ? "Check force-moved to deposited via deposit pipeline"
          : "Check moved to deposited via deposit pipeline",
        event_data: { deposit_item_id: depositItemId },
      });

      sonnerToast.success("Check moved to Deposited", {
        description: `Check #${check.check_number ?? checkId.slice(0, 8)} now visible in Deposit Operations.`,
      });
      setBranchApprovedAt(null);
      setShowForceMove(false);
      qc.invalidateQueries({ queryKey: ["check-detail", checkId] });
      qc.invalidateQueries({ queryKey: ["check-intake-items"] });
      qc.invalidateQueries({ queryKey: ["check-dashboard-counts"] });
      qc.invalidateQueries({ queryKey: ["check-audit", checkId] });
      qc.invalidateQueries({ queryKey: ["deposit-items"] });
      qc.invalidateQueries({ queryKey: ["deposit-recon-summary"] });
      onRefresh();
    } catch (e: any) {
      rollbackStage();
      toast({ title: "Failed to move check", description: e.message, variant: "destructive" });

    } finally {
      setMovingToDeposited(false);
    }
  };

  // Shows the endorsed check images for a deposit in the bank's mobile app: the deposit path when CheckAlt is
  // off, and the backup when the bank did not confirm a CheckAlt deposit.
  const openMobileDepositView = async () => {
    setOpeningDepositView(true);
    try {
      const finalUrl = await ensureDepositReadyBackImage();
      if (finalUrl) {
        setDepositViewerUrl(finalUrl);
        setDepositViewerOpen(true);
      } else {
        toast({
          title: "No deposit image",
          description: "Could not generate or find the final endorsed back image.",
          variant: "destructive",
        });
      }
    } catch (err: any) {
      console.error("[OPEN-DEPOSIT-VIEW]", err);
      toast({
        title: "Deposit image failed",
        description: err?.message ?? "An error occurred generating the deposit image.",
        variant: "destructive",
      });
    } finally {
      setOpeningDepositView(false);
    }
  };

  // One-click CheckAlt deposit: preflight + auto image prep, then TOTP, then submit.
  // No separate compliance/prepare click. No local prepare_deposit / assign_provider.
  const handleDepositWithCheckAlt = async () => {
    if (!user?.id || !check || depositingWithCheckAlt) return;
    if (!depositsEnabled) {
      toast({ title: "Deposits are off", description: DEPOSITS_DISABLED_MESSAGE, variant: "destructive" });
      return;
    }
    setDepositingWithCheckAlt(true);
    setDepositPhase("preparing");
    try {
      if (!(await confirmDepositWithSharesOverCheck([checkId]))) return;
      const result = await runCheckAltDepositClick(checkId, {
        apiBaseUrl: awsApiBaseUrl(),
        requireStepUp,
        onPhase: setDepositPhase,
      });
      if (!result.ok) {
        toast({
          title: result.attention === "endorsement" ? "Endorsement required" : "Deposit stopped",
          description: result.message,
          variant: "destructive",
        });
        return;
      }
      if (result.held) {
        sonnerToast.success("Verification complete", {
          description: "This check is prepared. Provider deposit is still disabled.",
        });
      } else {
        sonnerToast.success("Deposit queued", {
          description: `Check #${check.check_number ?? checkId.slice(0, 8)} — status will update shortly.`,
        });
      }
      qc.invalidateQueries({ queryKey: ["check-detail", checkId] });
      qc.invalidateQueries({ queryKey: ["check-intake-items"] });
      qc.invalidateQueries({ queryKey: ["deposit-items"] });
      qc.invalidateQueries({ queryKey: ["check-audit", checkId] });
      qc.invalidateQueries({ queryKey: ["checkalt-image-compliance", checkId] });
      onRefresh();
    } catch (e: any) {
      toast({ title: "Deposit failed", description: e.message, variant: "destructive" });
    } finally {
      setDepositingWithCheckAlt(false);
      setDepositPhase("idle");
    }
  };

  // 5-minute safeguard for branch checks
  useEffect(() => {
    if (check?.status !== "branch_deposit_required" || !branchApprovedAt) {
      setShowForceMove(false);
      return;
    }
    const timer = setTimeout(() => {
      setShowForceMove(true);
    }, 5 * 60 * 1000);
    return () => clearTimeout(timer);
  }, [check?.status, branchApprovedAt]);

  const ensureDepositReadyBackImage = async (overrideData?: EndorsementOverride | null) => {
    if (!check?.id || !check.back_image_path) return backImageUrl ?? null;

    setPreparingDepositPrint(true);
    try {
      const { data: session } = await supabase.auth.getSession();
      const { data, error } = await supabase.functions.invoke("composite-endorsement-signatures", {
        body: { checkId: check.id, overrideData: overrideData ?? undefined },
        headers: session.session?.access_token
          ? { Authorization: `Bearer ${session.session.access_token}` }
          : undefined,
      });

      if (error) {
        console.error("[CHECK-EXPORT] Edge function error:", error);

        // Parse structured error from FunctionsHttpError
        if (error instanceof FunctionsHttpError) {
          let body: any = null;
          try {
            body = await error.context.json();
          } catch {
            try { body = await error.context.text(); } catch { body = null; }
          }
          const e = new Error(body?.error || "Edge function returned non-2xx response.");
          (e as any).context = { body };
          throw e;
        }
        if (error instanceof FunctionsRelayError) {
          const e = new Error("Relay error while generating deposit image.");
          (e as any).context = { body: { code: "FUNCTIONS_RELAY_ERROR" } };
          throw e;
        }
        if (error instanceof FunctionsFetchError) {
          const e = new Error("Network error while calling deposit image function.");
          (e as any).context = { body: { code: "FUNCTIONS_FETCH_ERROR" } };
          throw e;
        }
        throw error;
      }

      const payload = (data ?? {}) as {
        success?: boolean;
        error?: string;
        code?: string;
        details?: Record<string, unknown>;
        skipped?: boolean;
        reason?: string;
        composited_path?: string;
        composited_back_path?: string;
        original_back_image_path?: string;
        endorsed_back_image_path?: string;
        output_format?: string;
        db_path_update_committed?: boolean;
        image_dimensions?: { width?: number; height?: number };
      };
      if (payload.success === false) {
        const e = new Error(payload.error ?? "Final deposit image could not be generated");
        (e as any).context = { body: payload };
        throw e;
      }

      let compositedPath =
        payload.endorsed_back_image_path ??
        payload.composited_path ??
        payload.composited_back_path ??
        null;

      const explicitOriginal = ((check as any)?.back_image_original_path as string | null) ?? null;
      let originalPath = payload.original_back_image_path ?? explicitOriginal ?? check.back_image_path ?? null;
      let renderMode = payload.output_format ?? null;
      let dbPathUpdateCommitted = payload.db_path_update_committed ?? null;

      if (!compositedPath || !originalPath || !renderMode) {
        const { data: latestCompositeAudit } = await supabase
          .from("check_audit_log")
          .select("event_data")
          .eq("check_id", check.id)
          .eq("event_type", "endorsement_signatures_composited")
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();

        const auditData = (latestCompositeAudit?.event_data ?? null) as {
          original_back_image_path?: string;
          original_back_path?: string;
          endorsed_back_image_path?: string;
          composited_path?: string;
          composited_back_path?: string;
          output_format?: string;
          db_path_update_committed?: boolean;
        } | null;

        originalPath =
          originalPath ??
          auditData?.original_back_image_path ??
          auditData?.original_back_path ??
          null;

        compositedPath =
          compositedPath ??
          auditData?.endorsed_back_image_path ??
          auditData?.composited_path ??
          auditData?.composited_back_path ??
          null;

        renderMode = renderMode ?? auditData?.output_format ?? null;
        dbPathUpdateCommitted = dbPathUpdateCommitted ?? auditData?.db_path_update_committed ?? null;
      }

      if (!compositedPath) {
        throw new Error("Endorsement composite was not produced for this check");
      }

      console.log("[CHECK-EXPORT] original image path:", originalPath);
      console.log("[CHECK-EXPORT] generated output path:", compositedPath);
      console.log("[CHECK-EXPORT] rasterized vs svg-fallback mode:", renderMode);
      console.log("[CHECK-EXPORT] DB path update committed:", dbPathUpdateCommitted);

      const { data: signedData, error: signedErr } = await supabase.storage
        .from("claim-files")
        .createSignedUrl(compositedPath, 3600);

      if (signedErr) throw signedErr;

      qc.setQueryData(["check-detail", checkId], (current: CheckItem | undefined) => (
        current
          ? {
              ...current,
              // Deposit view writes the endorsed artifact into the explicit deposit pointer.
              // The clean rear image remains in back_image_original_path/back_image_path.
              back_image_deposit_path: compositedPath,
              endorsement_override: overrideData
                ? (overrideData as unknown as Record<string, unknown>)
                : current.endorsement_override,
            }
          : current
      ));
      if (signedData?.signedUrl) {
        qc.setQueryData(["check-back-img", compositedPath], signedData.signedUrl);
      }
      if (payload.image_dimensions?.width && payload.image_dimensions?.height) {
        setBackImageDimensions({
          width: payload.image_dimensions.width,
          height: payload.image_dimensions.height,
        });
      }

      qc.invalidateQueries({ queryKey: ["check-detail", checkId] });
      qc.invalidateQueries({ queryKey: ["check-audit", checkId] });
      qc.invalidateQueries({ queryKey: ["check-back-img-shared", checkId] });
      qc.invalidateQueries({ queryKey: ["check-back-img-original-for-adjuster", checkId] });
      onRefresh();

      return signedData?.signedUrl ?? null;
    } catch (e: any) {
      toast({
        title: "Could not generate final deposit image",
        description: e?.message ?? "Final deposit image could not be generated",
        variant: "destructive",
      });
      return null;
    } finally {
      setPreparingDepositPrint(false);
    }
  };

  // Set once the skeleton has shown: the arriving content then fades in over it (index.css).
  const loadedAfterSkeletonRef = useRef(false);
  // While the check loads, the panel keeps its shape (header, image, rows) instead of staying empty,
  // so it opens as one smooth movement and the content settles in when it arrives.
  if (!check) {
    loadedAfterSkeletonRef.current = true;
    return <CheckDetailPanelSkeleton />;
  }

  // Suppress redundant "Ready for Deposit" recommendation when status already shows it.
  const suppressDetailRec =
    check.deposit_recommendation === "ready_for_deposit" &&
    (check.status === "approved_for_deposit" || check.status === "deposited");
  const rec = check.deposit_recommendation && !suppressDetailRec
    ? recommendationConfig[check.deposit_recommendation]
    : null;

  const pendingEndorsements = endorsements.filter(
    (e) => e.status === "pending" || e.status === "sent",
  );
  const rejectedEndorsements = endorsements.filter((e) => e.status === "rejected");
  const mortgageEndorsements = endorsements.filter(
    (e) => e.payee_type === "mortgage_company" && e.status === "manual_required",
  );
  // A check that has been manually advanced (admin override) to ready-for-deposit
  // is treated as endorsement-complete: the operator has confirmed the physical
  // check is good to deposit, so all deposit functions must stay available.
  const manuallyReadyForDeposit =
    check.status === "approved_for_deposit" ||
    check.status === "deposit_ready" ||
    check.status === "endorsements_complete" ||
    check.check_stage === "ready_for_deposit";
  const allEndorsementsComplete = manuallyReadyForDeposit || (endorsements.length > 0 && endorsements.every(
    (e) => e.status === "signed" || e.status === "waived" ||
      (e.payee_type === "mortgage_company" && e.status === "manual_required"),
  ));


  // Build blocking reasons
  const blockingReasons: string[] = [];
  if (pendingEndorsements.length > 0) {
    blockingReasons.push(
      `${pendingEndorsements.length} unsigned endorsement(s): ${pendingEndorsements.map((e) => displayCase(e.payee_name)).join(", ")}`,
    );
  }
  if (rejectedEndorsements.length > 0) {
    blockingReasons.push(
      `${rejectedEndorsements.length} rejected endorsement(s): ${rejectedEndorsements.map((e) => displayCase(e.payee_name)).join(", ")} — requires resolution`,
    );
  }
  if (check.status === "loss_draft_required") {
    blockingReasons.push("Check is in Loss Draft workflow. Deposit is blocked until final release.");
  } else if (mortgageEndorsements.length > 0) {
    blockingReasons.push(
      `${mortgageEndorsements.length} mortgage payee(s) routed to loss draft workflow`,
    );
  }
  const isDepositBlocked =
    !manuallyReadyForDeposit &&
    ((endorsements.length > 0 && !allEndorsementsComplete) || check.status === "loss_draft_required");


  const isFinalDepositImage = manuallyReadyForDeposit;

  const showWatermark = !isFinalDepositImage;

  return (
    <>
    <Card className="overflow-hidden" data-check-settle={loadedAfterSkeletonRef.current ? "" : undefined}>
      <CardHeader className="pb-2">
        {/* No status badge here: the lane the check was opened from already says its stage (owner, 2026-11-29). */}
        <CardTitle className="text-base">Check #{check.check_number ?? "Pending"}</CardTitle>
        <DuplicateCheckBanner duplicates={checkDuplicates} />
        <div className="flex flex-wrap gap-2 mt-2">
          <ViewCheckImageButton
            checkId={checkId}
            frontImagePath={check.front_image_path}
            backImagePath={check.back_image_path}
            backImageOriginalPath={((check as any)?.back_image_original_path as string | null) ?? null}
            backImageDepositPath={((check as any)?.back_image_deposit_path as string | null) ?? null}
            checkNumber={check.check_number}
            label="Check images"
            size="sm"
            variant="outline"
            className="h-7 text-xs"
          />
          {!isSharedView && (
            <Button
              variant="outline"
              size="sm"
              className="h-7 text-xs gap-1"
              onClick={() => setDetailShareOpen(true)}
              title="Share with partner"
            >
              <Share2 className="h-3 w-3" /> Share
            </Button>
          )}
          {/* Delete Check is not here: it sits under "Admin tools" at the bottom of the panel, where it
              is not tapped by accident (owner, 2026-11-29). */}
        </div>

        {/* Inline front-of-check thumbnail removed — the "Check images"
            button at the top of the panel is the single entry point for check
            imagery. */}
        {check.carrier_name && (
          <p className="text-sm text-muted-foreground">{displayCase(check.carrier_name)}</p>
        )}
        {check.amount != null && (
          <EditableAmount checkId={checkId} currentAmount={check.amount} readOnly={isSharedView} onSave={() => { qc.invalidateQueries({ queryKey: ["check-detail", checkId] }); onRefresh(); }} />
        )}
        {check.amount == null && (
          <EditableAmount checkId={checkId} currentAmount={null} readOnly={isSharedView} onSave={() => { qc.invalidateQueries({ queryKey: ["check-detail", checkId] }); onRefresh(); }} />
        )}

        {/* Validity assessment — issue date age vs 180-day stale threshold; none once the
            check is deposited (owner 2026-11-14, isCheckDeposited). */}
        {(() => {
          const v = checkValidityWarning(check, {
            staleThresholdDays: check.expiration_days,
            expirationThresholdDays: check.expiration_days
          });
          if (!v) return null;
          const tone =
            v.risk === "expired"
              ? "border-red-500/40 bg-red-500/10 text-red-400"
              : v.risk === "stale"
              ? "border-orange-500/40 bg-orange-500/10 text-orange-400"
              : "border-amber-500/40 bg-amber-500/10 text-amber-400";
          return (
            <div className={`mt-2 border rounded-lg p-3 space-y-1 ${tone}`}>
              <div className="flex items-center gap-2 font-semibold text-sm">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                Check validity: {v.label}
              </div>
              <p className="text-xs opacity-80 pl-6">{v.detail}</p>
            </div>
          );
        })()}

        {/* Shared / read-only banner for non-owner tenants */}
        {isSharedView && (
          <div className="mt-2 border border-blue-500/30 bg-blue-500/10 rounded-lg p-3 space-y-1">
            <div className="flex items-center gap-2 text-blue-400 font-semibold text-sm">
              <Eye className="h-4 w-4 shrink-0" />
              Shared check — read only
            </div>
            <p className="text-xs text-blue-300/80 pl-6">
              This check was uploaded by another organization. You can view details, but only the owner can edit the check or payees. If this check is in loss draft, you can still upload supporting documents from the claim's file area.
            </p>
          </div>
        )}

        {/* Deposit Blocked banner moved into Endorsements tab */}


        {/* Loss Draft Banner & Action */}
        {check.status === "loss_draft_required" && lossDraftRecord?.id && (
          <div className="mt-2 border border-blue-500/30 bg-blue-500/10 rounded-lg p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-blue-500 font-semibold text-sm">
                <Landmark className="h-4 w-4 shrink-0" />
                Loss Draft Active
              </div>
              <p className="text-xs text-blue-400/80">
                This check is being processed by the mortgage servicer. Deposit is blocked until the final release is completed.
              </p>
            </div>
            <Dialog>
              <DialogTrigger asChild>
                <Button size="sm" variant="outline" className="shrink-0 bg-blue-500/20 text-blue-400 border-blue-500/30 hover:bg-blue-500/30 hover:text-blue-300">
                  <Landmark className="h-4 w-4 mr-2" />
                  View Loss Draft
                </Button>
              </DialogTrigger>
              <DialogContent className="max-w-4xl max-h-[85vh] p-0 overflow-y-auto overscroll-contain border-border bg-card">
                <div className="p-4 bg-muted/30 border-b flex items-center justify-between">
                  <DialogTitle className="text-lg flex items-center gap-2">
                    <Landmark className="h-5 w-5 text-amber-400" />
                    Loss Draft Tracking
                  </DialogTitle>
                </div>
                <div className="p-0 bg-card">
                  <LossDraftDetailPanel 
                    lossDraftId={lossDraftRecord.id} 
                    onUpdate={() => onRefresh()} 
                  />
                </div>
              </DialogContent>
            </Dialog>
          </div>
        )}

        {/* Accounting Link */}
        {accountingEntry && (
          <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground bg-muted/30 rounded px-2.5 py-1.5">
            <FileCheck className="h-3 w-3 shrink-0 text-primary" />
            <span>Accounting entry auto-posted</span>
            <Badge variant="outline" className="text-[9px] px-1 ml-auto">
              {accountingEntry.source === "uploaded_check_ocr" ? "OCR" : "Manual"}
            </Badge>
            {accountingEntry.mortgage_flag && (
              <Badge className="bg-blue-500/20 text-blue-400 text-[9px] px-1">Mortgage</Badge>
            )}
          </div>
        )}

        {/* Endorsement Packet moved into Audit tab */}
      </CardHeader>
      <CardContent className="p-0">
        <Tabs value={detailTab} onValueChange={setDetailTab}>
          {/* Phones: Overview stays a tab; every other section is in one menu beside it (owner, 2026-11-29). */}
          {isMobileDetail && (
            <div className="flex items-center gap-2 bg-muted px-2 py-1.5" data-check-detail-mobile-tabs="">
              <Button
                type="button"
                size="sm"
                variant={detailTab === "overview" ? "secondary" : "ghost"}
                className="h-8 text-xs shrink-0"
                aria-pressed={detailTab === "overview"}
                onClick={() => setDetailTab("overview")}
              >
                Overview
              </Button>
              <Select value={detailTab === "overview" ? "" : detailTab} onValueChange={setDetailTab}>
                <SelectTrigger className="h-8 text-xs flex-1 min-w-0" aria-label="Other sections of this check">
                  <SelectValue placeholder="More sections" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="endorsements" className="text-xs">
                    Endorsements{pendingEndorsements.length > 0 ? ` (${pendingEndorsements.length})` : ""}
                  </SelectItem>
                  <SelectItem value="funds" className="text-xs">
                    Funds{incomingPaymentCount > 0 ? ` (${incomingPaymentCount})` : ""}
                  </SelectItem>
                  <SelectItem value="files" className="text-xs">Files</SelectItem>
                  <SelectItem value="partners" className="text-xs">Partners</SelectItem>
                  <SelectItem value="schedule" className="text-xs">Project Schedule</SelectItem>
                  {showAuditTab && <SelectItem value="audit" className="text-xs">Audit</SelectItem>}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className={isMobileDetail ? "hidden" : "w-full overflow-x-auto scrollbar-hide"}>
            <TabsList className="w-max min-w-full rounded-none flex-nowrap justify-start">
              <TabsTrigger value="overview" className="text-xs whitespace-nowrap px-2 sm:px-3">Overview</TabsTrigger>
              <TabsTrigger value="endorsements" className="text-xs whitespace-nowrap px-2 sm:px-3">
                Endorsements
                {pendingEndorsements.length > 0 && (
                  <span className="ml-1 bg-amber-500/30 text-amber-400 rounded-full text-[9px] px-1.5">
                    {pendingEndorsements.length}
                  </span>
                )}
              </TabsTrigger>

              
              <TabsTrigger value="funds" className="text-xs whitespace-nowrap px-2 sm:px-3 gap-1">
                Funds
                {incomingPaymentCount > 0 && (
                  <span className="ml-1 bg-emerald-500/30 text-emerald-400 rounded-full text-[9px] px-1.5">
                    {incomingPaymentCount}
                  </span>
                )}
              </TabsTrigger>
              <TabsTrigger value="files" className="text-xs whitespace-nowrap px-2 sm:px-3">Files</TabsTrigger>

              <TabsTrigger value="partners" className="text-xs whitespace-nowrap px-2 sm:px-3 gap-1">
                <Share2 className="h-3 w-3" /> Partners
                <MessageSquare className="h-3 w-3 ml-0.5 opacity-70" />
              </TabsTrigger>
              {/* Project Schedule: every stage, before and after deposit (owner, 2026-11-06). */}
              <TabsTrigger value="schedule" className="text-xs whitespace-nowrap px-2 sm:px-3 gap-1">
                <CalendarRange className="h-3 w-3" /> Project Schedule
              </TabsTrigger>
              {showAuditTab && (
                <TabsTrigger value="audit" className="text-xs whitespace-nowrap px-2 sm:px-3">Audit</TabsTrigger>
              )}
            </TabsList>
          </div>

          <ScrollArea className="md:h-[calc(100vh-340px)] md:min-h-[400px]">
            <TabsContent value="overview" className="p-4 space-y-3 mt-0">
              <PostHomeownerUpdateCard
                claimId={check.claim_id ?? null}
                tenantId={(check as any).tenant_id ?? null}
                checkId={checkId}
                compact
              />

              <DepositStatusPanel
                checkId={checkId}
                depositedAt={check.deposited_at ?? null}
                depositedByTenantId={check.deposited_by_tenant_id ?? null}
                lastUpdated={check.updated_at ?? null}
              />
              <SignatureStatusPanel checkId={checkId} />
              <EditableField
                label="Check #"
                checkId={checkId}
                field="check_number"
                value={check.check_number}
                readOnly={isSharedView}
                onSave={() => { qc.invalidateQueries({ queryKey: ["check-detail", checkId] }); onRefresh(); }}
              />
              <EditableField
                label={check.check_source === "cash_job" ? "Property" : "Carrier"}
                checkId={checkId}
                field="carrier_name"
                value={check.carrier_name}
                displayFormatter={displayCaseOrNull}
                readOnly={isSharedView}
                onSave={() => { qc.invalidateQueries({ queryKey: ["check-detail", checkId] }); onRefresh(); }}
              />
              <EditableField
                label="Issue Date"
                checkId={checkId}
                field="issue_date"
                value={check.issue_date}
                inputType="date"
                readOnly={isSharedView}
                displayFormatter={(v) => (v ? formatIssueDateDisplay(v) : null)}
                onSave={() => { qc.invalidateQueries({ queryKey: ["check-detail", checkId] }); onRefresh(); }}
              />
              <EditableField
                label="Expiration (Days)"
                checkId={checkId}
                field="expiration_days"
                value={check.expiration_days?.toString() ?? null}
                inputType="number"
                readOnly={isSharedView}
                displayFormatter={(v) => (v ? `${v} days` : "Default (180 days)")}
                onSave={() => { qc.invalidateQueries({ queryKey: ["check-detail", checkId] }); onRefresh(); }}
              />
              {check.check_source === "cash_job" && check.cash_job_id && (
                <CashJobReviewLink cashJobId={check.cash_job_id} />
              )}
              {check.check_source === "cash_job" ? (
                <div className="flex justify-between text-sm py-1">
                  <span className="text-muted-foreground">Class</span>
                  <span className="font-medium">
                    {check.cash_job_payment_class === "initial_deposit" ? "Initial Deposit" :
                     check.cash_job_payment_class === "final_payment" ? "Final Payment" :
                     check.cash_job_payment_class === "progress_payment" ? "Progress Payment" :
                     check.cash_job_payment_class === "other" ? "Other" : "—"}
                  </span>
                </div>
              ) : (
                <EditableField
                  label="Detected Claim #"
                  checkId={checkId}
                  field="detected_claim_number"
                  value={check.detected_claim_number}
                  readOnly={isSharedView}
                  onSave={() => { qc.invalidateQueries({ queryKey: ["check-detail", checkId] }); onRefresh(); }}
                />
              )}
              <EditableField
                label="Payee Line"
                checkId={checkId}
                field="payee_line"
                value={check.payee_line}
                displayFormatter={displayCaseOrNull}
                multiline
                readOnly={isSharedView}
                onSave={() => { qc.invalidateQueries({ queryKey: ["check-detail", checkId] }); onRefresh(); }}
              />
              <EditableField
                label="Multi-Payee"
                checkId={checkId}
                field="is_multi_payee"
                value={check.is_multi_payee ? "true" : "false"}
                inputType="boolean"
                readOnly={isSharedView}
                displayFormatter={(v) => (v === "true" ? "Yes" : "No")}
                onSave={() => { qc.invalidateQueries({ queryKey: ["check-detail", checkId] }); onRefresh(); }}
              />
              <FundsTypeField
                checkId={checkId}
                value={check.funds_type ?? null}
                readOnly={isSharedView}
                onSave={() => { qc.invalidateQueries({ queryKey: ["check-detail", checkId] }); onRefresh(); }}
              />
              <EditableField
                label="Property Address"
                checkId={checkId}
                field="property_address"
                value={check.property_address ?? null}
                multiline
                readOnly={isSharedView}
                onSave={() => { qc.invalidateQueries({ queryKey: ["check-detail", checkId] }); onRefresh(); }}
              />
              {/* OCR status/re-run intentionally hidden from Overview to
                  reduce noise. Access via Audit tab or admin tools. */}
              <Separator />
              {/* Inline front/back previews removed — the front of the check
                  is shown at the top of the detail panel, and the back is
                  available via the "View Check Images" button. The wrapper
                  below stays in place so the back-upload prompt and the
                  ready-for-deposit CTA continue to render. */}
              {(frontImageUrl || backImageUrl) && (
                <div className="space-y-2">
                  {!backImageUrl && !isSharedView && (
                    <div className="space-y-1">
                      <p className="text-[10px] text-muted-foreground">Back — No image uploaded</p>
                      <label className="cursor-pointer">
                        <Button variant="outline" size="sm" className="w-full text-xs" asChild disabled={reuploadingBack}>
                          <span><Upload className={`h-3 w-3 mr-1 ${reuploadingBack ? "animate-spin" : ""}`} />{reuploadingBack ? "Uploading..." : "Upload Back of Check"}</span>
                        </Button>
                        <input
                          type="file"
                          accept="image/*"
                          className="hidden"
                          onChange={async (e) => {
                            const file = e.target.files?.[0];
                            if (!file || !check) return;
                            setReuploadingBack(true);
                            try {
                              const ext = (file.name.split(".").pop() || "jpg").toLowerCase();
                              const newPath = `checks/${check.id}/back-${Date.now()}.${ext}`;
                              const { error: uploadErr } = await supabase.storage
                                .from("claim-files")
                                .upload(newPath, file, { cacheControl: "31536000", upsert: false, contentType: file.type || "image/jpeg" });
                              if (uploadErr) throw uploadErr;
                              const backUpdate: Record<string, unknown> = {
                                back_image_path: newPath,
                                back_image_original_path: newPath,
                                back_image_deposit_path: null,
                                endorsement_render_status: "idle",
                                endorsement_render_meta: null,
                              };
                              const { error: updateErr } = await supabase
                                .from("check_intake_items")
                                .update(backUpdate)
                                .eq("id", check.id);
                              if (updateErr) throw updateErr;
                              await supabase.from("check_audit_log").insert({
                                check_id: check.id,
                                event_type: "back_image_uploaded",
                                actor_id: user?.id ?? null,
                                event_description: "Back of check uploaded",
                                event_data: { new_path: newPath },
                              });
                              toast({ title: "Back image uploaded", description: "You can now collect endorsement signatures." });
                              qc.invalidateQueries({ queryKey: ["check-detail", checkId] });
                              qc.invalidateQueries({ queryKey: ["check-back-img-shared", checkId] });
                              qc.invalidateQueries({ queryKey: ["check-back-img-original-for-adjuster", checkId] });
                              onRefresh();
                            } catch (err: any) {
                              toast({ title: "Upload failed", description: err.message, variant: "destructive" });
                            } finally {
                              setReuploadingBack(false);
                              e.target.value = "";
                            }
                          }}
                        />
                      </label>
                    </div>
                  )}
                  {/* Ready-for-deposit CTA — only visible once all endorsements are complete.
                      When CheckAlt is enabled this is the one-click "Deposit Check"
                      button; otherwise it falls back to manual mobile deposit. */}
                  {(() => {
                    const latestCA = (check.checkalt_deposits ?? [])
                      .slice()
                      .sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""))[0];
                    const caRejected = latestCA && ["rejected", "returned", "error"].includes(String(latestCA.status));
                    // The bank answered not-ok, so it is not known whether it took the deposit.
                    const bankNotConfirmed = Boolean(latestCA) && String(latestCA.status) === "error";
                    const rejPayload = (latestCA?.last_status_payload as any) ?? null;
                    const rejCode = rejPayload?.status ?? rejPayload?.statusCode ?? null;
                    const rejDesc = rejPayload?.statusDescription ?? rejPayload?.description ?? null;
                    return (
                      <>
                        {caRejected && check.check_stage !== "deposited" && check.status !== "deposited" && (
                          <div className="rounded-md border border-red-500/30 bg-red-500/10 p-2 text-xs text-red-300 mt-1">
                            <div className="font-medium">
                              {bankNotConfirmed ? BANK_NOT_CONFIRMED_USER_ERROR : `Deposit ${latestCA?.status} ${rejCode ? `(code ${rejCode})` : ""}`}
                            </div>
                            {rejDesc && !bankNotConfirmed && <div className="text-red-200/80 mt-0.5">{String(rejDesc)}</div>}
                            {bankNotConfirmed ? (
                              <div className="text-red-200/60 mt-1">
                                Look for it in your bank account first. If it is not there, deposit it with your bank's mobile app or mark it deposited below.
                              </div>
                            ) : (!checkAltEnabled || canDepositWithCheckAlt) && (
                              <div className="text-red-200/60 mt-1">Click below to resubmit deposit.</div>
                            )}
                            {bankNotConfirmed && checkAltEnabled && !isSharedView && (
                              <Button
                                size="sm"
                                variant="outline"
                                className="w-full mt-2"
                                disabled={openingDepositView}
                                onClick={openMobileDepositView}
                              >
                                <FileImage className="h-4 w-4 mr-2" />
                                {openingDepositView ? "Preparing..." : "Open for Mobile Deposit"}
                              </Button>
                            )}
                          </div>
                        )}
                        {allEndorsementsComplete && !isDepositBlocked && check.check_stage !== "deposited" && check.status !== "deposited" && (
                          checkAltEnabled ? (
                            <>
                            <CheckAltImageComplianceCard
                              checkId={check.id}
                              frontImagePath={check.front_image_path}
                              backImageDepositPath={check.back_image_deposit_path}
                            />
                            {!depositsEnabled && <DepositsDisabledNotice className="mt-1" />}
                            {canDepositWithCheckAlt && (
                              <Button
                                size="sm"
                                variant="success"
                                className="w-full mt-1"
                                disabled={depositingWithCheckAlt || !depositsEnabled}
                                onClick={handleDepositWithCheckAlt}
                              >
                                <Banknote className="h-4 w-4 mr-2" />
                                {depositingWithCheckAlt
                                  ? DEPOSIT_PHASE_LABEL[depositPhase] || "Preparing check for deposit…"
                                  : caRejected ? "Resubmit Deposit" : "Deposit"}
                              </Button>
                            )}
                            <CheckAltAccessNote
                              state={checkAltDepositAccess}
                              action="deposit"
                              onRetry={() => checkAltAccess.retry()}
                              className="text-[11px] text-muted-foreground mt-1"
                            />
                            </>
                          ) : (
                       <Button
                         size="sm"
                         variant="success"
                         className="w-full mt-1"
                         disabled={openingDepositView}
                        onClick={openMobileDepositView}
                      >
                        <FileImage className="h-4 w-4 mr-2" />
                        {openingDepositView ? "Preparing..." : "Open for Mobile Deposit"}
                        </Button>
                      )
                        )}
                      </>
                    );
                  })()}
                </div>
              )}
              <Separator />
              {canUndo && !isSharedView && (
                <Button
                  size="sm"
                  variant="outline"
                  className="w-full mt-2 text-amber-400 border-amber-500/30 hover:bg-amber-500/10"
                  onClick={handleUndoDecision}
                  disabled={undoing}
                >
                  <Undo2 className="h-4 w-4 mr-2" />
                  {undoing ? "Reverting..." : `Undo Decision (${check.status.replace(/_/g, " ")})`}
                </Button>
              )}
              {/* Branch → Deposited transition */}
              {check.status === "branch_deposit_required" && !isSharedView && (
                <div className="space-y-2 mt-2">
                  {!depositsEnabled && <DepositsDisabledNotice />}
                  <Button
                    size="sm"
                    variant="outline"
                    className="w-full border-border text-foreground hover:bg-primary hover:text-primary-foreground"
                    onClick={() => {
                      setBranchApprovedAt(Date.now());
                      handleMoveToDeposited(false);
                    }}
                    disabled={movingToDeposited || !depositsEnabled}
                  >
                    {movingToDeposited ? (
                      <><Loader2Icon className="h-4 w-4 mr-2 animate-spin" />Moving...</>
                    ) : (
                      <><CheckCircle2 className="h-4 w-4 mr-2" />Move to Deposited</>
                    )}
                  </Button>
                  {showForceMove && (
                    <div className="border border-amber-500/30 bg-amber-500/10 rounded-lg p-3 space-y-2">
                      <p className="text-xs text-amber-400 font-medium">
                        ⚠ Check approval detected but not moved. Click below to force the transition.
                      </p>
                      <Button
                        size="sm"
                        variant="outline"
                        className="w-full border-amber-500/30 text-amber-400 hover:bg-amber-500/20"
                        onClick={() => handleMoveToDeposited(true)}
                        disabled={movingToDeposited || !depositsEnabled}
                      >
                        {movingToDeposited ? (
                          <><Loader2Icon className="h-4 w-4 mr-2 animate-spin" />Forcing...</>
                        ) : (
                          "Force Move to Deposited"
                        )}
                      </Button>
                    </div>
                  )}
                </div>
              )}
              {/* Approved → Deposited transition */}
              {check.status === "approved_for_deposit" && !isSharedView && !depositsEnabled && (
                <DepositsDisabledNotice className="mt-2" />
              )}
              {check.status === "approved_for_deposit" && !isSharedView && (
                <Button
                  size="sm"
                  variant="outline"
                  className="w-full mt-2 border-border text-foreground hover:bg-primary hover:text-primary-foreground"
                  onClick={() => handleMoveToDeposited(false)}
                  disabled={movingToDeposited || !depositsEnabled}
                >
                  {movingToDeposited ? (
                    <><Loader2Icon className="h-4 w-4 mr-2 animate-spin" />Moving...</>
                  ) : (
                    <><CheckCircle2 className="h-4 w-4 mr-2" />Mark as Deposited</>
                  )}
                </Button>
              )}
            </TabsContent>

            <TabsContent value="endorsements" className="p-4 mt-0 space-y-4">
              {/* Hidden for now (owner 2026-11-18): the "Deposit Blocked" box, with its reasons and its "Skip Endorsements —
                  Already Signed" button. The checklist below keeps its one-line notice and the per-payee "Endorsed on Check". */}
              {SHOW_DEPOSIT_BLOCKED_BOX && isDepositBlocked && (
                <div className="border border-amber-500/30 bg-amber-500/10 rounded-lg p-3 space-y-2">
                  <div className="flex items-center gap-2 text-amber-400 font-semibold text-sm">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    Deposit Blocked
                  </div>
                  {blockingReasons.map((reason, i) => (
                    <p key={i} className="text-xs text-amber-300/80 pl-6">• {reason}</p>
                  ))}
                  {pendingEndorsements.length > 0 && check.status !== "loss_draft_required" && !isSharedView && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="w-full mt-1 border-emerald-500/30 text-emerald-400 hover:bg-emerald-500/10"
                      onClick={handleBypassEndorsements}
                      disabled={bypassingEndorsements}
                    >
                      {bypassingEndorsements ? (
                        <><Loader2Icon className="h-4 w-4 mr-2 animate-spin" />Bypassing...</>
                      ) : (
                        <><CheckCircle2 className="h-4 w-4 mr-2" />Skip Endorsements — Already Signed</>
                      )}
                    </Button>
                  )}
                </div>
              )}
              <Suspense fallback={<TabLoader />}>
                <EndorsementChecklist
                  checkId={checkId}
                  onRefresh={onRefresh}
                  partnerMode={isSharedView}
                  isOwner={isOwner}
                  checkWorkflow={check}
                />
              </Suspense>

              {/* Fallback email-based endorsement composer — only shown when no payees
                  are listed on the check, since the checklist above handles signers. */}
              {payeesCount === 0 && (
                <Suspense fallback={<TabLoader />}>
                  <SharedCheckEndorsements
                    checkIntakeItemId={checkId}
                    documentName={`Check #${check?.check_number || ""} endorsement`.trim()}
                  />
                </Suspense>
              )}

              {/* Direction-to-Pay composer moved to the Files tab. */}




              {check?.back_image_path && !isSharedView && (
                <>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <Button
                      variant="outline"
                      size="sm"
                      className="w-full"
                      disabled={!check?.back_image_path}
                      onPointerEnter={() => { void preloadEndorsementAdjuster(); }}
                      onFocus={() => { void preloadEndorsementAdjuster(); }}
                      onClick={() => {
                        if (showEndorsementAdjuster) return;
                        // Open the dialog immediately — assets load inside it.
                        setShowEndorsementAdjuster(true);
                      }}
                    >
                      Adjust Received Endorsement
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="w-full"
                      onClick={async () => {
                        const nextShowPayToOrder = !showPayToOrder;
                        const nextOverride: EndorsementOverride = {
                          xPct: savedOverride?.xPct ?? 0.38,
                          yPct: savedOverride?.yPct ?? 0.5,
                          scale: savedOverride?.scale ?? 1,
                          rotationDeg: savedOverride?.rotationDeg ?? 0,
                          showPayToOrder: nextShowPayToOrder,
                        };

                        const { error: saveErr } = await supabase
                          .from("check_intake_items")
                          .update({
                            endorsement_override: nextOverride as any,
                            updated_at: new Date().toISOString(),
                          })
                          .eq("id", checkId);

                        if (saveErr) {
                          toast({
                            title: nextShowPayToOrder
                              ? "Failed to add pay to order text"
                              : "Failed to remove pay to order text",
                            description: saveErr.message,
                            variant: "destructive",
                          });
                          return;
                        }

                        qc.setQueryData(["check-detail", checkId], (current: CheckItem | undefined) => (
                          current
                            ? { ...current, endorsement_override: nextOverride as unknown as Record<string, unknown> }
                            : current
                        ));

                        try {
                           await ensureDepositReadyBackImage(nextOverride);
                        } catch (error) {
                          console.error("[CHECK-EXPORT] regenerate after pay-to-order toggle failed", error);
                        }

                        qc.invalidateQueries({ queryKey: ["check-detail", checkId] });
                        toast({
                          title: nextShowPayToOrder
                            ? "Pay to Order text added"
                            : "Pay to Order text removed",
                        });
                      }}
                    >
                      {showPayToOrder ? "Remove Pay to Order Text" : "Add Pay to Order Text"}
                    </Button>
                  </div>

                  <Dialog
                    open={showEndorsementAdjuster}
                    onOpenChange={(open) => {
                      if (!open) requestCloseEndorsementAdjuster();
                    }}
                  >
                    <DialogContent className="max-w-7xl w-[min(96vw,1680px)] max-h-[90vh] overflow-y-auto">
                      <DialogHeader>
                        <DialogTitle>Adjust Received Endorsement</DialogTitle>
                      </DialogHeader>
                      {endorsementAdjusterSourceUrl && backImageDimensions ? (
                        <EndorsementAdjuster
                          key={checkId}
                          checkId={checkId}
                          originalImageUrl={endorsementAdjusterSourceUrl}
                          originalImagePath={
                            endorsementAdjusterSourcePath
                          }
                          imageWidth={backImageDimensions.width}
                          imageHeight={backImageDimensions.height}
                          companyName={endorsementCompanyName}
                          companyTenantId={checkOwnerTenantId ?? null}
                          initialOverride={
                            (check?.endorsement_override as unknown as EndorsementOverride | null) ?? null
                          }
                          onUnapprovedDepositChange={setHasUnapprovedEndorsementDeposit}
                          onDepositImageApproved={async ({ depositPath }) => {
                            const recovered = recoverCleanBackOriginalPath({
                              record: {
                                back_image_original_path: ((check as any)?.back_image_original_path as string | null) ?? null,
                                back_image_path: check?.back_image_path ?? null,
                                back_image_deposit_path: ((check as any)?.back_image_deposit_path as string | null) ?? null,
                                endorsement_render_meta: (check as any)?.endorsement_render_meta ?? null,
                              },
                              normalizePath: (value) => toStorageObjectPath(value),
                            });
                            const originalToPersist = assertCleanBackOriginalPath(
                              recovered.ok ? recovered.path : endorsementAdjusterSourcePath,
                            );
                            // Preserve the clean rear image pointer; never overwrite it with the
                            // deposit-ready artifact. Deposit flows read back_image_deposit_path.
                            // The pointer is written only when it changes and lies in this check's
                            // folder: an older upload's rear under the uploader's folder is refused
                            // by the server ("image path is not scoped to this check").
                            const { patch: approvalPatch } = depositApprovalPatch({
                              checkId,
                              depositPath,
                              cleanOriginalPath: originalToPersist,
                              storedOriginalPath: ((check as any)?.back_image_original_path as string | null) ?? null,
                              normalizePath: (value) => toStorageObjectPath(value),
                            });
                            const { error: saveErr } = await supabase
                              .from("check_intake_items")
                              .update({
                                ...approvalPatch,
                                updated_at: new Date().toISOString(),
                              })
                              .eq("id", checkId);
                            if (saveErr) throw saveErr;
                            setHasUnapprovedEndorsementDeposit(false);
                            setShowEndorsementAdjuster(false);
                            qc.invalidateQueries({ queryKey: ["check-detail", checkId] });
                            qc.invalidateQueries({ queryKey: ["check-back-img-shared", checkId] });
                            qc.invalidateQueries({ queryKey: ["check-back-img-original-for-adjuster", checkId] });
                          }}
                          onClose={requestCloseEndorsementAdjuster}
                        />
                      ) : (
                        <div className="space-y-4 py-2">
                          <div className={`text-sm ${endorsementPrepError ? "text-destructive" : "text-muted-foreground"}`}>
                            {endorsementPrepError
                              ? endorsementPrepError
                              : !endorsementAdjusterSourceUrl
                                ? (endorsementAdjusterImageUrlFetching || backImageUrlFetching
                                    ? "Loading check image URL…"
                                    : "Preparing endorsement editor…")
                                : "Loading check image…"}
                          </div>
                          <div className="h-64 w-full animate-pulse rounded-md bg-muted" />
                          <div className="grid grid-cols-2 gap-3">
                            <div className="h-8 animate-pulse rounded bg-muted" />
                            <div className="h-8 animate-pulse rounded bg-muted" />
                          </div>
                          {(endorsementPrepError || endorsementPrepTimedOut) && (
                            <div className="flex gap-2">
                              <Button size="sm" variant="outline" onClick={retryEndorsementPrep}>
                                Retry Loading
                              </Button>
                              <Button size="sm" variant="ghost" onClick={() => setShowEndorsementAdjuster(false)}>
                                Close
                              </Button>
                            </div>
                          )}
                        </div>
                      )}
                    </DialogContent>
                  </Dialog>
                </>
              )}

              {/* Payees are managed inline in the endorsement list above —
                  one row per payee with email, CC contractor, add and remove. */}
            </TabsContent>


            <TabsContent value="funds" className="p-4 mt-0 space-y-4">
              {/* Claim Ledger — always visible so funds can be tracked accurately */}
              <ClaimLedgerCard
                checkIntakeItemId={checkId}
                claimId={check.claim_id ?? null}
                detectedClaimNumber={check.detected_claim_number ?? null}
                readOnly={isSharedView}
              />

              {/* Loss draft escrow: Total Escrowed, Released and Outstanding from loss_draft_tracking
                  (by this check, or its claim); shown only when the check has a loss draft. */}
              <ClaimCashFlowCard escrowOnly checkIntakeItemId={checkId} claimId={check.claim_id ?? null} />

              {(() => {
                const stage = (check as any).check_stage ?? null;
                const status = (check as any).status ?? null;
                // Released checks stay sendable: money can be sent from a check again after the
                // first disbursement moved it to Funds Released (owner request 2026-11-06).
                const isDeposited = stage === "deposited" || status === "deposited"
                  || stage === "funds_released" || stage === "disbursed_externally";
                const checkAmt = Number(check.amount ?? 0);

                if (!isOwner) {
                  return (
                    <IncomingFundsTab
                      checkIntakeItemId={checkId}
                      checkNumber={check.check_number ?? undefined}
                      carrierName={check.carrier_name ?? undefined}
                      claimId={check.claim_id ?? null}
                      detectedClaimNumber={check.detected_claim_number ?? null}
                      payoutEnabled={false}
                      readOnly
                    />

                  );
                }


                return (
                  <>
                    {contractorPartner ? (
                      <SendPaymentPanel
                        checkIntakeItemId={checkId}
                        checkAmount={checkAmt}
                        checkNumber={check.check_number ?? undefined}
                        carrierName={check.carrier_name ?? undefined}
                        contractorTenantId={contractorPartner.id}
                        contractorName={contractorPartner.name}
                      />
                    ) : null}

                    <IncomingFundsTab
                        checkIntakeItemId={checkId}
                        checkNumber={check.check_number ?? undefined}
                        carrierName={check.carrier_name ?? undefined}
                        claimId={check.claim_id ?? null}
                        detectedClaimNumber={check.detected_claim_number ?? null}
                        payoutEnabled={isDeposited}
                      />
                  </>
                );
              })()}
            </TabsContent>


            <TabsContent value="files" className="p-4 mt-0 space-y-4">
              <Suspense fallback={<TabLoader />}>
                <CheckFilesSection checkIntakeItemId={checkId} claimId={check?.claim_id ?? null} />
              </Suspense>
            </TabsContent>




            <TabsContent value="packet" className="p-4 mt-0">
              <Suspense fallback={<TabLoader />}>
                <DepositPacketGenerator checkId={checkId} />
              </Suspense>
            </TabsContent>

            {showAuditTab && (
              <TabsContent value="audit" className="p-4 space-y-3 mt-0">
                <div className="space-y-2">
                {auditLog.map((entry) => (
                  <div key={entry.id} className="flex gap-3 text-sm">
                    <div className="w-1 rounded-full bg-primary/30 shrink-0" />
                    <div>
                      <p className="font-medium">{entry.event_type.replace(/_/g, " ")}</p>
                      {entry.event_description && (
                        <p className="text-muted-foreground text-xs">{entry.event_description}</p>
                      )}
                      <p className="text-muted-foreground text-[10px]">
                        {format(new Date(entry.created_at), "MMM d, yyyy h:mm a")}
                      </p>
                    </div>
                  </div>
                ))}
                {auditLog.length === 0 && (
                  <p className="text-sm text-muted-foreground text-center py-4">No audit events</p>
                )}
                </div>
              </TabsContent>
            )}

            <TabsContent value="partners" className="p-4 mt-0 space-y-4">
              <div>
                <div className="text-[11px] font-medium tracking-wide text-muted-foreground mb-1.5">
                  Partner discussion
                </div>
                <Suspense fallback={<TabLoader />}>
                  <SharedCheckThread checkId={checkId} />
                </Suspense>
              </div>
              <div>
                <div className="text-[11px] font-medium tracking-wide text-muted-foreground mb-1.5">
                  Internal team notes
                </div>
                <Suspense fallback={<TabLoader />}>
                  <CheckMessageThread checkId={checkId} active={detailTab === "partners"} />
                </Suspense>
              </div>
            </TabsContent>

            <TabsContent value="schedule" className="p-4 mt-0 space-y-4">
              <CheckProjectScheduleTab
                claimId={check.claim_id ?? null}
                tenantId={checkOwnerTenantId ?? null}
                canEdit={isOwner}
              />
            </TabsContent>
          </ScrollArea>
        </Tabs>
        {/* Admin tools — hidden by default, available on every tab */}
        {!isSharedView && (
          <div className="border-t px-4 py-2 bg-muted/20">
            <details className="group">
              <summary className="text-[10px] text-muted-foreground hover:text-foreground cursor-pointer list-none flex justify-end select-none">
                <span className="underline underline-offset-2">Admin tools</span>
              </summary>
              <div className="mt-2 flex flex-col sm:flex-row sm:flex-wrap sm:justify-end gap-2 items-stretch sm:items-center">
                <ReuploadCheckImageButton
                  checkId={checkId}
                  side="front"
                  imagePath={check.front_image_path}
                  onUploaded={onRefresh}
                  size="sm"
                  variant="outline"
                  className="h-8 text-xs"
                />
                <ReuploadCheckImageButton
                  checkId={checkId}
                  side="back"
                  imagePath={check.back_image_path}
                  onUploaded={onRefresh}
                  size="sm"
                  variant="outline"
                  className="h-8 text-xs"
                />
                <AdminDeleteCheckButton
                  checkId={checkId}
                  checkNumber={check.check_number}
                  onDeleted={() => {
                    onRefresh();
                    qc.invalidateQueries({ queryKey: ["check-intake-items"] });
                    qc.invalidateQueries({ queryKey: ["check-dashboard-counts"] });
                    onDeleted?.();
                  }}
                  size="sm"
                  variant="outline"
                  className="h-8 text-xs"
                />
              </div>

            </details>
          </div>
        )}
      </CardContent>
    </Card>

    <DepositImageViewer
      open={depositViewerOpen}
      imageUrl={depositViewerUrl}
      title={`Mobile Deposit — Check #${check?.check_number ?? checkId.slice(0, 8)}`}
      onClose={() => {
        setDepositViewerOpen(false);
        setDepositViewerUrl(null);
      }}
    />
    <ShareCheckDialog
      checkId={checkId}
      open={detailShareOpen}
      onOpenChange={setDetailShareOpen}
    />
    </>
  );
}

/* ------------------------------------------------------------------ */
/*  Small sub-components                                               */
/* ------------------------------------------------------------------ */

function DetailRow({ label, value }: { label: string; value: string | null | undefined }) {
  return (
    <div className="flex justify-between gap-3 text-sm">
      <span className="text-muted-foreground shrink-0">{label}</span>
      <span className="font-medium text-right break-words min-w-0 flex-1">
        {label === "Issue Date" ? formatIssueDateDisplay(value) : (value ?? "—")}
      </span>

    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Editable Amount                                                    */
/* ------------------------------------------------------------------ */

function EditableAmount({ checkId, currentAmount, onSave, readOnly = false }: { checkId: string; currentAmount: number | null; onSave: () => void; readOnly?: boolean }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(currentAmount?.toString() ?? "");
  const [saving, setSaving] = useState(false);
  const { toast } = useToast();

  const handleSave = async () => {
    const cleaned = value.replace(/[$,\s]/g, "");
    const num = Number(cleaned);
    if (isNaN(num) || num < 0) {
      toast({ title: "Invalid amount", variant: "destructive" });
      return;
    }
    setSaving(true);
    try {
      const { error } = await supabase
        .from("check_intake_items")
        .update({ amount: num || null, updated_at: new Date().toISOString() })
        .eq("id", checkId);
      if (error) throw error;

      // Also update linked claim_checks if exists
      await supabase
        .from("claim_checks")
        .update({ amount: num, updated_at: new Date().toISOString() })
        .eq("check_intake_item_id", checkId);

      toast({ title: "Amount updated" });
      setEditing(false);
      onSave();
    } catch (e: any) {
      toast({ title: "Failed to update", description: e.message, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  if (editing) {
    return (
      <div className="flex items-center gap-2">
        <span className="text-xl font-bold">$</span>
        <Input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          className="h-8 text-lg font-bold w-32"
          autoFocus
          onKeyDown={(e) => { if (e.key === "Enter") handleSave(); if (e.key === "Escape") setEditing(false); }}
        />
        <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="Save amount" onClick={handleSave} disabled={saving}>
          <CheckIcon className="h-4 w-4 text-emerald-400" />
        </Button>
        <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="Cancel editing" onClick={() => setEditing(false)}>
          <X className="h-4 w-4 text-muted-foreground" />
        </Button>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2 group">
      <p className="text-xl font-bold tabular-nums">
        {currentAmount != null
          ? `$${currentAmount.toLocaleString("en-US", { minimumFractionDigits: 2 })}`
          : <span className="text-destructive">Amount missing</span>
        }
      </p>
      {!readOnly && (
        <Button
          size="icon"
          variant="ghost"
          className="h-6 w-6 opacity-0 group-hover:opacity-100 transition-opacity"
          aria-label="Edit amount"
          onClick={() => { setValue(currentAmount?.toString() ?? ""); setEditing(true); }}
        >
          <Pencil className="h-3 w-3" />
        </Button>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Editable Field — generic inline editor for any check_intake_items column */
/* ------------------------------------------------------------------ */

function EditableField({
  label,
  checkId,
  field,
  value,
  inputType = "text",
  multiline = false,
  displayFormatter,
  onSave,
  readOnly = false,
}: {
  label: string;
  checkId: string;
  field: string;
  value: string | null;
  inputType?: "text" | "date" | "boolean" | "number";
  multiline?: boolean;
  displayFormatter?: (v: string | null) => string | null;
  onSave: () => void;
  readOnly?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  // Date inputs need YYYY-MM-DD; the AWS API returns DATE columns as UTC midnight.
  const initialDraft = inputType === "date" ? toDateInputValue(value) : value ?? "";
  const [draft, setDraft] = useState<string>(initialDraft);
  const [saving, setSaving] = useState(false);
  const { toast } = useToast();

  useEffect(() => {
    if (!editing) setDraft(initialDraft);
  }, [initialDraft, editing]);

  const persist = async () => {
    setSaving(true);
    try {
      let outValue: any;
      if (inputType === "boolean") {
        outValue = draft === "true";
      } else if (inputType === "date") {
        outValue = toDateInputValue(draft) || null;
      } else if (inputType === "number") {
        const n = parseInt(draft, 10);
        outValue = isNaN(n) ? null : n;
      } else {
        const trimmed = draft.trim();
        outValue = trimmed === "" ? null : trimmed;
      }

      const { error } = await supabase
        .from("check_intake_items")
        .update({ [field]: outValue, updated_at: new Date().toISOString() })
        .eq("id", checkId);
      if (error) throw error;

      toast({ title: `${label} updated` });
      setEditing(false);
      onSave();
    } catch (e: any) {
      toast({ title: `Failed to update ${label}`, description: e.message, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const display = displayFormatter ? displayFormatter(value) : value;

  if (editing) {
    return (
      <div className="space-y-1.5">
        <span className="text-xs text-muted-foreground">{label}</span>
        <div className="flex items-start gap-1.5">
          {inputType === "boolean" ? (
            <Select value={draft || "false"} onValueChange={setDraft}>
              <SelectTrigger className="h-8 text-sm flex-1"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="true">Yes</SelectItem>
                <SelectItem value="false">No</SelectItem>
              </SelectContent>
            </Select>
          ) : multiline ? (
            <textarea
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              className="flex-1 min-h-[60px] rounded-md border border-input bg-background px-2 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          ) : (
            <Input
              autoFocus
              type={inputType === "date" ? "date" : inputType === "number" ? "number" : "text"}
              value={inputType === "date" && draft ? draft.slice(0, 10) : draft}
              onChange={(e) => setDraft(e.target.value)}
              className="h-8 text-sm flex-1"
              onKeyDown={(e) => {
                if (e.key === "Enter") persist();
                if (e.key === "Escape") setEditing(false);
              }}
            />
          )}
          <Button size="icon" variant="ghost" className="h-7 w-7 shrink-0" aria-label="Save field" onClick={persist} disabled={saving}>
            <CheckIcon className="h-4 w-4 text-emerald-400" />
          </Button>
          <Button size="icon" variant="ghost" className="h-7 w-7 shrink-0" aria-label="Cancel editing" onClick={() => { setDraft(value ?? ""); setEditing(false); }}>
            <X className="h-4 w-4 text-muted-foreground" />
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex justify-between gap-2 text-sm group items-start">
      <span className="text-muted-foreground shrink-0">{label}</span>
      <div className="flex items-start gap-1.5 min-w-0">
        <span className={`font-medium text-right break-words min-w-0 ${!display ? "text-destructive italic" : ""}`}>
          {display ?? "Missing"}
        </span>
        {!readOnly && (
          <Button
            size="icon"
            variant="ghost"
            className="h-5 w-5 opacity-0 group-hover:opacity-100 transition-opacity shrink-0"
            aria-label={`Edit ${label}`}
            onClick={() => setEditing(true)}
          >
            <Pencil className="h-3 w-3" />
          </Button>
        )}
      </div>
    </div>
  );
}


function FundsTypeField({
  checkId,
  value,
  readOnly = false,
  onSave,
}: {
  checkId: string;
  value: string | null;
  readOnly?: boolean;
  onSave: () => void;
}) {
  const { toast } = useToast();
  const [saving, setSaving] = useState(false);
  const display = FUNDS_TYPE_OPTIONS.find((o) => o.value === value)?.label ?? null;

  const persist = async (next: string | null) => {
    setSaving(true);
    try {
      const { error } = await supabase
        .from("check_intake_items")
        .update({ funds_type: next, updated_at: new Date().toISOString() })
        .eq("id", checkId);
      if (error) throw error;
      toast({ title: "Funds type updated" });
      onSave();
    } catch (e: any) {
      toast({ title: "Failed to update funds type", description: e.message, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  if (readOnly) {
    return (
      <div className="flex items-start justify-between gap-2 py-1.5 text-sm">
        <span className="text-xs text-muted-foreground shrink-0">Funds Type</span>
        <span className={`font-medium text-right ${!display ? "text-muted-foreground italic" : ""}`}>
          {display ?? "Not set"}
        </span>
      </div>
    );
  }

  return (
    <div className="flex items-start justify-between gap-2 py-1.5 text-sm">
      <span className="text-xs text-muted-foreground shrink-0 mt-2">Funds Type</span>
      <div className="min-w-0 flex-1 max-w-[60%]">
        <Select
          value={value ?? "__unset__"}
          onValueChange={(v) => persist(v === "__unset__" ? null : v)}
          disabled={saving}
        >
          <SelectTrigger className="h-8 text-sm">
            <SelectValue placeholder="Select…" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="__unset__" className="text-xs text-muted-foreground">Not set</SelectItem>
            {FUNDS_TYPE_OPTIONS.map((o) => (
              <SelectItem key={o.value} value={o.value} className="text-xs">{o.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Payee Manager — add / edit / remove                                */
/* ------------------------------------------------------------------ */

function PayeeManager({ checkId, payees, onRefresh, readOnly = false }: { checkId: string; payees: CheckPayee[]; onRefresh: () => void; readOnly?: boolean }) {
  const { toast } = useToast();
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");
  const [newType, setNewType] = useState("unknown");
  const [saving, setSaving] = useState(false);

  const addPayee = async () => {
    if (!newName.trim()) return;
    setSaving(true);
    try {
      const { error } = await supabase.from("check_payees").insert({
        check_id: checkId,
        payee_name: newName.trim(),
        payee_type: newType,
        endorsement_token: crypto.randomUUID(),
        endorsement_token_expires_at: new Date(Date.now() + 30 * 86400000).toISOString(),
      });
      if (error) throw error;
      toast({ title: "Payee added" });
      setNewName("");
      setNewType("unknown");
      setAdding(false);
      onRefresh();
    } catch (e: any) {
      toast({ title: "Failed to add payee", description: e.message, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const removePayee = async (payeeId: string) => {
    try {
      // Delete endorsements first
      await supabase.from("check_endorsement_events").delete().eq("payee_id", payeeId);
      await supabase.from("check_endorsements").delete().eq("payee_id", payeeId);
      const { error } = await supabase.from("check_payees").delete().eq("id", payeeId);
      if (error) throw error;
      toast({ title: "Payee removed" });
      onRefresh();
    } catch (e: any) {
      toast({ title: "Failed to remove", description: e.message, variant: "destructive" });
    }
  };

  return (
    <div className="space-y-3">
      {payees.map((payee) => (
        <EditablePayeeCard
          key={payee.id}
          payee={payee}
          checkId={checkId}
          onRefresh={onRefresh}
          onRemove={() => removePayee(payee.id)}
          readOnly={readOnly}
        />
      ))}
      {payees.length === 0 && !adding && (
        <p className="text-sm text-muted-foreground text-center py-4">No payees detected yet</p>
      )}

      {!readOnly && (adding ? (
        <Card className="p-3 space-y-2 border-dashed border-primary/50">
          <Input placeholder="Payee name" value={newName} onChange={(e) => setNewName(e.target.value)} className="h-8 text-sm" autoFocus />
          <Select value={newType} onValueChange={setNewType}>
            <SelectTrigger className="h-8 text-xs"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="insured">Insured</SelectItem>
              <SelectItem value="mortgage_company">Mortgage Company</SelectItem>
              <SelectItem value="contractor">Contractor</SelectItem>
              <SelectItem value="public_adjuster">Public Adjuster</SelectItem>
              <SelectItem value="unknown">Unknown</SelectItem>
            </SelectContent>
          </Select>
          <div className="flex gap-1">
            <Button size="sm" className="flex-1 text-xs h-7" onClick={addPayee} disabled={saving || !newName.trim()}>
              <Plus className="h-3 w-3 mr-1" />Add
            </Button>
            <Button size="sm" variant="ghost" className="text-xs h-7" onClick={() => setAdding(false)}>Cancel</Button>
          </div>
        </Card>
      ) : (
        <Button size="sm" variant="outline" className="w-full text-xs" onClick={() => setAdding(true)}>
          <Plus className="h-3 w-3 mr-1" />Add Payee
        </Button>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Editable Payee Card                                                */
/* ------------------------------------------------------------------ */

function EditablePayeeCard({
  payee,
  checkId,
  onRefresh,
  onRemove,
  readOnly = false,
}: {
  payee: CheckPayee;
  checkId: string;
  onRefresh: () => void;
  onRemove: () => void;
  readOnly?: boolean;
}) {
  const { toast } = useToast();
  const [editing, setEditing] = useState(false);
  const [editName, setEditName] = useState(payee.payee_name);
  const [editType, setEditType] = useState(payee.payee_type);
  const [email, setEmail] = useState(payee.contact_email ?? "");
  const [sending, setSending] = useState(false);
  const [saving, setSaving] = useState(false);
  const PayeeIcon = payeeTypeIcons[payee.payee_type] ?? AlertTriangle;

  const handleSaveEdit = async () => {
    if (!editName.trim()) return;
    setSaving(true);
    try {
      const { error } = await supabase
        .from("check_payees")
        .update({ payee_name: editName.trim(), payee_type: editType, updated_at: new Date().toISOString() })
        .eq("id", payee.id);
      if (error) throw error;
      toast({ title: "Payee updated" });
      setEditing(false);
      onRefresh();
    } catch (e: any) {
      toast({ title: "Failed to update", description: e.message, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const sendEndorsementRequest = async (method: "email") => {
    setSending(true);
    try {
      const normalizedEmail = email.trim();

      if (!normalizedEmail) {
        throw new Error("Please enter an email address for this payee");
      }

      const { error: updateError } = await supabase
        .from("check_payees")
        .update({ contact_email: normalizedEmail || null })
        .eq("id", payee.id);
      if (updateError) throw updateError;

      const { data: session } = await supabase.auth.getSession();
      if (!session.session?.access_token) throw new Error("Not authenticated");

      const { error } = await supabase.functions.invoke("check-endorsement", {
        body: { action: "send_endorsement_request", payeeId: payee.id, method, email: normalizedEmail },
        headers: { Authorization: `Bearer ${session.session.access_token}` },
      });

      if (error) throw new Error(await getFunctionErrorMessage(error, "Failed to send endorsement request"));
      toast({ title: `Endorsement request sent via ${method}` });
      onRefresh();
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : "Unknown error";
      toast({ title: "Failed to send", description: msg, variant: "destructive" });
    } finally {
      setSending(false);
    }
  };

  return (
    <Card className="p-3 space-y-2">
      <div className="flex items-center justify-between">
        {editing ? (
          <div className="flex-1 space-y-2 mr-2">
            <Input value={editName} onChange={(e) => setEditName(e.target.value)} className="h-7 text-sm" autoFocus />
            <Select value={editType} onValueChange={setEditType}>
              <SelectTrigger className="h-7 text-xs"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="insured">Insured</SelectItem>
                <SelectItem value="mortgage_company">Mortgage Company</SelectItem>
                <SelectItem value="contractor">Contractor</SelectItem>
                <SelectItem value="public_adjuster">Public Adjuster</SelectItem>
                <SelectItem value="unknown">Unknown</SelectItem>
              </SelectContent>
            </Select>
            <div className="flex gap-1">
              <Button size="sm" variant="default" className="h-6 text-xs" onClick={handleSaveEdit} disabled={saving}>
                <CheckIcon className="h-3 w-3 mr-1" />Save
              </Button>
              <Button size="sm" variant="ghost" className="h-6 text-xs" onClick={() => { setEditing(false); setEditName(payee.payee_name); setEditType(payee.payee_type); }}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <PayeeIcon className="h-4 w-4 text-muted-foreground" />
            <span className="font-medium text-sm">{displayCase(payee.payee_name)}</span>
          </div>
        )}
        <div className="flex items-center gap-1">
          <Badge className={`text-[10px] ${endorsementColors[payee.endorsement_status] ?? ""}`}>
            {endorsementStatusLabel(payee.endorsement_status)}
          </Badge>

          {!editing && !readOnly && (
            <>
              <Button size="icon" variant="ghost" className="h-6 w-6" aria-label="Edit payee" onClick={() => setEditing(true)}>
                <Pencil className="h-3 w-3" />
              </Button>
              <Button size="icon" variant="ghost" className="h-6 w-6 text-destructive hover:text-destructive" aria-label="Remove payee" onClick={onRemove}>
                <Trash2 className="h-3 w-3" />
              </Button>
            </>
          )}
        </div>
      </div>
      {!editing && (
        <p className="text-xs text-muted-foreground capitalize">
          {payee.payee_type.replace(/_/g, " ")}
        </p>
      )}

      {payee.endorsement_status !== "signed" && payee.endorsement_status !== "waived" && payee.endorsement_status !== "rejected" && !editing && !readOnly && (
        <div className="space-y-2 pt-1">
          <Input placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} className="h-8 text-xs" />
          <Button size="sm" variant="outline" className="w-full text-xs h-7" disabled={sending || !email} onClick={() => sendEndorsementRequest("email")}>
            <Send className="h-3 w-3 mr-1" />Email Endorsement Request
          </Button>
        </div>
      )}


      {payee.endorsed_at && (
        <p className="text-[10px] text-muted-foreground">
          Endorsed {format(new Date(payee.endorsed_at), "MMM d, yyyy h:mm a")}
        </p>
      )}
    </Card>
  );
}

function PayeeCard({
  payee,
  checkId,
  onRefresh,
}: {
  payee: CheckPayee;
  checkId: string;
  onRefresh: () => void;
}) {
  const { toast } = useToast();
  const [email, setEmail] = useState(payee.contact_email ?? "");
  const [sending, setSending] = useState(false);
  const PayeeIcon = payeeTypeIcons[payee.payee_type] ?? AlertTriangle;

  const sendEndorsementRequest = async (method: "email") => {
    setSending(true);
    try {
      const normalizedEmail = email.trim();

      if (!normalizedEmail) {
        throw new Error("Please enter an email address for this payee");
      }

      const { error: updateError } = await supabase
        .from("check_payees")
        .update({ contact_email: normalizedEmail || null })
        .eq("id", payee.id);

      if (updateError) throw updateError;

      const { data: session } = await supabase.auth.getSession();
      if (!session.session?.access_token) throw new Error("Not authenticated");

      const { error } = await supabase.functions.invoke("check-endorsement", {
        body: {
          action: "send_endorsement_request",
          payeeId: payee.id,
          method,
          email: normalizedEmail,
        },
        headers: { Authorization: `Bearer ${session.session.access_token}` },
      });

      if (error) throw new Error(await getFunctionErrorMessage(error, "Failed to send endorsement request"));
      toast({ title: `Endorsement request sent via ${method}` });
      onRefresh();
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : "Unknown error";
      toast({ title: "Failed to send", description: msg, variant: "destructive" });
    } finally {
      setSending(false);
    }
  };

  return (
    <Card className="p-3 space-y-2">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <PayeeIcon className="h-4 w-4 text-muted-foreground" />
          <span className="font-medium text-sm">{displayCase(payee.payee_name)}</span>
        </div>
        <Badge className={`text-[10px] ${endorsementColors[payee.endorsement_status] ?? ""}`}>
          {endorsementStatusLabel(payee.endorsement_status)}
        </Badge>
      </div>
      <p className="text-xs text-muted-foreground capitalize">
        {payee.payee_type.replace(/_/g, " ")}
      </p>

      {payee.endorsement_status !== "signed" && payee.endorsement_status !== "waived" && payee.endorsement_status !== "rejected" && (
        <div className="space-y-2 pt-1">
          <Input
            placeholder="Email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="h-8 text-xs"
          />
          <Button
            size="sm"
            variant="outline"
            className="w-full text-xs h-7"
            disabled={sending || !email}
            onClick={() => sendEndorsementRequest("email")}
          >
            <Send className="h-3 w-3 mr-1" />Email Endorsement Request
          </Button>
        </div>
      )}


      {payee.endorsed_at && (
        <p className="text-[10px] text-muted-foreground">
          Endorsed {format(new Date(payee.endorsed_at), "MMM d, yyyy h:mm a")}
        </p>
      )}
    </Card>
  );
}

/* ------------------------------------------------------------------ */
/*  Help Step                                                          */
/* ------------------------------------------------------------------ */

function HelpStep({ step, title, description }: { step: number; title: string; description: string }) {
  return (
    <div className="flex gap-3">
      <div className="flex-shrink-0 w-7 h-7 rounded-full bg-primary/20 text-primary flex items-center justify-center text-xs font-bold">
        {step}
      </div>
      <div>
        <p className="text-sm font-semibold">{title}</p>
        <p className="text-xs text-muted-foreground mt-1 leading-relaxed">{description}</p>
      </div>
    </div>
  );
}
