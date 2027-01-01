import { Fragment, memo, useState, useEffect, useRef, useCallback, useMemo } from "react";

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { supabase } from "@/integrations/supabase/client";
import { isAwsStaging } from "@/lib/awsStaging";
import { addSecondLossDraftAfterReview, type SecondLossDraftAfterReviewClient } from "@/lib/secondLossDraftAfterReview";
import { pickAwsSafeIntakeUpdates } from "@/integrations/aws/safeIntakeFields";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/useAuth";
import { useTenantFilter } from "@/hooks/useTenantFilter";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Checkbox } from "@/components/ui/checkbox";
import {
  AlertTriangle, CheckCircle2, Building2, Edit3, Save,
  RotateCcw, Shield, Users, FileCheck, Loader2, Merge,
  Trash2, Plus, FileImage, Share2, ShieldAlert,
} from "lucide-react";
import { useCanMoveChecks } from "@/hooks/useCanMoveChecks";
import { useAutoDepositOptin } from "@/hooks/useAutoDepositOptin";
import { useStepUp } from "@/hooks/useStepUp";
import {
  autoDepositCodeOutcome,
  autoDepositCodeStepUpRequest,
  shouldAskAutoDepositCode,
} from "@/lib/autoDepositCheckCode";
import { DepositImageViewer } from "@/components/checks/DepositImageViewer";
import { checkValidityWarning } from "@/lib/checkValidity";
import { CashJobReviewLink } from "@/components/cash-jobs/CashJobReviewLink";
import { REVIEW_QUEUE_SELECT, isInReviewQueue, reviewQueuePayeeReasons } from "@/lib/reviewQueueQuery";
import { formatIssueDateDisplay, toDateInputValue } from "@/lib/issueDate";
import { displayCase } from "@/lib/displayCase";
import { ShareCheckDialog } from "@/components/check-review/ShareCheckDialog";
import {
  COMPACT_LIST_SCROLL_CLASS,
  CompactCheckListBody,
  CompactCheckRow,
  CompactClaimGroupHeader,
} from "@/components/check-review/CompactCheckList";
import { ReuploadCheckImageButton } from "@/components/checks/ReuploadCheckImageButton";
import { AdminDeleteCheckButton } from "@/components/checks/AdminDeleteCheckButton";
import { SendCheckTrackingLinkButton } from "@/components/homeowner-ledger/SendCheckTrackingLinkButton";
import { PostHomeownerUpdateCard } from "@/components/homeowner-ledger/PostHomeownerUpdateCard";
import { describeFirstEndorsementEmails } from "@/lib/firstEndorsementEmails";


/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

interface CheckPayee {
  id: string;
  payee_name: string;
  payee_type: string;
  endorsement_status: string;
  endorsed_at: string | null;
  endorsement_token: string | null;
  contact_email?: string | null;
}

/** A payee email typed in Review: empty is none; otherwise it must look like an address. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function reviewPayeeEmail(value: string): { email: string | null; error?: string } {
  const email = value.trim();
  if (!email) return { email: null };
  if (email.length > 254 || !EMAIL_RE.test(email)) return { email: null, error: "Enter a valid email address" };
  return { email };
}

const REVIEW_FUNDS_TYPE_OPTIONS: { value: string; label: string }[] = [
  { value: "acv", label: "ACV" },
  { value: "rcv", label: "RCV" },
  { value: "depreciation", label: "Depreciation / Recoverable" },
  { value: "supplement", label: "Supplement" },
  { value: "deductible", label: "Deductible" },
  { value: "ale", label: "ALE" },
  { value: "contents", label: "Contents" },
  { value: "emergency", label: "Emergency Services" },
  { value: "final", label: "Final Payment" },
  { value: "other", label: "Other" },
];


interface ReviewCheck {
  id: string;
  front_image_path: string | null;
  back_image_path: string | null;
  carrier_name: string | null;
  check_number: string | null;
  amount: number | null;
  issue_date: string | null;
  routing_number: string | null;
  account_number: string | null;
  payee_line: string | null;
  is_multi_payee: boolean;
  ocr_status: string;
  ocr_needs_verification?: boolean | null;
  status: string;
  check_stage?: string | null;
  deposit_recommendation: string | null;
  deposit_recommendation_reasons: string[] | null;
  detected_claim_number: string | null;
  claim_id: string | null;
  created_at: string;
  partner_status?: string | null;
  partner_status_label?: string | null;
  external_origin?: Record<string, unknown> | null;
  check_payees?: CheckPayee[];
  funds_type?: string | null;
  check_source?: string | null;
  cash_job_id?: string | null;
  cash_job_payment_class?: string | null;
}

type ReviewCashJob = { id: string; job_name: string | null; customer_name: string | null };

const CASH_JOB_PAYMENT_LABELS: Record<string, string> = {
  initial_deposit: "Initial Deposit",
  progress_payment: "Progress Payment",
  final_payment: "Final Payment",
  other: "Other",
};

const isCashJobCheck = (check: Pick<ReviewCheck, "check_source" | "cash_job_id">) =>
  check.check_source === "cash_job" && !!check.cash_job_id;

interface ReviewCheckGroup {
  key: string;
  claimNumber: string;
  policyholderName: string;
  cashJob?: { id: string; name: string } | null;
  checks: ReviewCheck[];
  totalAmount: number;
  latestCreatedAt: string;
}

type ReviewFieldChange = {
  field: string;
  old_value: string | null;
  new_value: string | null;
};

interface ReviewFieldDraft {
  carrierName: string;
  checkNumber: string;
  amount: string;
  payeeLine: string;
  issueDate: string;
  routingNumber: string;
  accountNumber: string;
}

function buildReviewDraftCheck(check: ReviewCheck, draft: ReviewFieldDraft): ReviewCheck {
  const parsedAmount = draft.amount.trim() ? Number(draft.amount) : null;

  return {
    ...check,
    carrier_name: draft.carrierName.trim() || null,
    check_number: draft.checkNumber.trim() || null,
    amount: Number.isFinite(parsedAmount) ? parsedAmount : null,
    payee_line: draft.payeeLine.trim() || null,
    issue_date: draft.issueDate.trim() || null,
    routing_number: draft.routingNumber.replace(/\D/g, "").slice(0, 9) || null,
    account_number: draft.accountNumber.replace(/\D/g, "").slice(0, 20) || null,
  };
}

function buildReviewFieldUpdatePayload(
  check: ReviewCheck,
  draft: ReviewFieldDraft,
): { updates: Record<string, string | number | null>; fieldChanges: ReviewFieldChange[] } {
  const parsedAmount = draft.amount.trim() ? Number(draft.amount) : null;
  const nextCarrierName = draft.carrierName.trim() || null;
  const nextCheckNumber = draft.checkNumber.trim() || null;
  const nextAmount = draft.amount.trim() ? parsedAmount : null;
  const nextPayeeLine = draft.payeeLine.trim() || null;
  const nextIssueDate = draft.issueDate.trim() || null;
  const nextRoutingNumber = draft.routingNumber.replace(/\D/g, "").slice(0, 9) || null;
  const nextAccountNumber = draft.accountNumber.replace(/\D/g, "").slice(0, 20) || null;

  const updates: Record<string, string | number | null> = {};
  const fieldChanges: ReviewFieldChange[] = [];

  if (nextCarrierName !== (check.carrier_name ?? null)) {
    updates.carrier_name = nextCarrierName;
    fieldChanges.push({ field: "carrier_name", old_value: check.carrier_name, new_value: nextCarrierName });
  }
  if (nextCheckNumber !== (check.check_number ?? null)) {
    updates.check_number = nextCheckNumber;
    fieldChanges.push({ field: "check_number", old_value: check.check_number, new_value: nextCheckNumber });
  }
  const currentAmount = check.amount != null ? Number(check.amount) : null;
  if (nextAmount !== currentAmount) {
    updates.amount = nextAmount;
    fieldChanges.push({ field: "amount", old_value: check.amount?.toString() ?? null, new_value: draft.amount.trim() || null });
  }
  if (nextPayeeLine !== (check.payee_line ?? null)) {
    updates.payee_line = nextPayeeLine;
    fieldChanges.push({ field: "payee_line", old_value: check.payee_line, new_value: nextPayeeLine });
  }
  if (nextIssueDate !== (toDateInputValue(check.issue_date) || null)) {
    updates.issue_date = nextIssueDate;
    fieldChanges.push({ field: "issue_date", old_value: check.issue_date, new_value: nextIssueDate });
  }
  if (nextRoutingNumber !== (check.routing_number ?? null)) {
    updates.routing_number = nextRoutingNumber;
    fieldChanges.push({ field: "routing_number", old_value: check.routing_number, new_value: nextRoutingNumber });
  }
  if (nextAccountNumber !== (check.account_number ?? null)) {
    updates.account_number = nextAccountNumber;
    fieldChanges.push({ field: "account_number", old_value: check.account_number, new_value: nextAccountNumber });
  }

  return { updates, fieldChanges };
}

/**
 * Extract a clean insured/policyholder name from a raw check payee_line.
 * Filters out co-payees like banks, mortgage companies, public adjusters,
 * and strips trailing address tokens.
 */
const extractInsuredName = (payeeLine: string | null | undefined): string | null => {
  if (!payeeLine) return null;
  let line = payeeLine.replace(/^\s*(pay\s+to\s+the\s+order\s+of[:\s]*|of[:\s]+)/i, "").trim();
  // Cut off address: anything from the first digit onward (street numbers, zip)
  const digitIdx = line.search(/\d/);
  if (digitIdx > 0) line = line.slice(0, digitIdx).trim();
  // Split co-payees
  const parts = line.split(/\s*(?:&|\band\b|,|\/)\s*/i).map((p) => p.trim()).filter(Boolean);
  const EXCLUDE = /freedom\s+adjust|adjuster|bank|mortgage|loan\s*depot|loandepot|isaoa|atima|its\s+successors|n\.?a\.?$|llc$|inc\.?$|corp|company|servicing|trust|holdings|public\s+adjust/i;
  const insured = parts.find((p) => !EXCLUDE.test(p)) || parts[0] || null;
  if (!insured) return null;
  // Title case-ish: keep as-is but collapse whitespace
  return insured.replace(/\s+/g, " ").trim();
};

const DEPOSIT_PATHS = [
  { value: "endorsements_in_progress", label: "Endorsing", icon: Users, color: "text-amber-400" },
  { value: "loss_draft_required", label: "Loss Draft", icon: Building2, color: "text-purple-400" },
  { value: "needs_review", label: "Review", icon: Building2, color: "text-blue-400" },
  { value: "reissue_requested", label: "Reissue", icon: RotateCcw, color: "text-orange-400" },
  { value: "voided", label: "Void", icon: AlertTriangle, color: "text-red-400" },
];

// The types a reviewer can pick. "other" is not offered, but payees already saved with it still show.
const PAYEE_TYPES = ["insured", "mortgage_company", "contractor", "public_adjuster"];

const REISSUE_REASON_CATEGORIES = [
  { value: "payee_error", label: "Payee Error" },
  { value: "amount_mismatch", label: "Amount Mismatch" },
  { value: "stale_dated", label: "Stale Dated" },
  { value: "damaged_check", label: "Damaged Check" },
  { value: "wrong_claim", label: "Wrong Claim" },
  { value: "missing_payee", label: "Missing Payee" },
  { value: "other", label: "Other" },
];

const payeeTypeIcons: Record<string, typeof Users> = {
  insured: Users,
  mortgage_company: Building2,
  contractor: Shield,
  public_adjuster: FileCheck,
  other: AlertTriangle,
};

/* ------------------------------------------------------------------ */
/*  Review Queue                                                       */
/* ------------------------------------------------------------------ */

function CheckReviewQueueInner({
  onSelectCheck,
  selectedCheckId,
  searchQuery = "",
}: {
  onSelectCheck: (id: string) => void;
  selectedCheckId: string | null;
  searchQuery?: string;
}) {
  const [classFilter, setClassFilter] = useState<string>("all");
  const { tenantId } = useTenantFilter();
  const { toast } = useToast();
  const qc = useQueryClient();
  const [shareCheckId, setShareCheckId] = useState<string | null>(null);
  const [claimEdits, setClaimEdits] = useState<Record<string, string>>({});
  const [savingClaimId, setSavingClaimId] = useState<string | null>(null);

  const saveClaimNumber = useCallback(async (checkId: string, value: string) => {
    setSavingClaimId(checkId);
    const { error } = await supabase
      .from("check_intake_items")
      .update({ detected_claim_number: value.trim() || null })
      .eq("id", checkId);
    setSavingClaimId(null);
    if (error) {
      toast({ title: "We couldn't save the claim number. Try again.", description: error.message, variant: "destructive" });
      return;
    }
    setClaimEdits((prev) => {
      const next = { ...prev };
      delete next[checkId];
      return next;
    });
    toast({ title: "Claim # updated" });
    qc.invalidateQueries({ queryKey: ["check-review-queue", tenantId] });
    qc.invalidateQueries({ queryKey: ["review-check-detail", checkId] });
  }, [qc, tenantId, toast]);

  const { data: reviewChecks = [], isLoading } = useQuery({
    queryKey: ["check-review-queue", tenantId],
    queryFn: async () => {
      // 1. Tenant's own checks
      const { data: ownChecks, error } = await supabase
        .from("check_intake_items")
        .select(REVIEW_QUEUE_SELECT)
        .eq("tenant_id", tenantId!)
        .order("created_at", { ascending: false });
      if (error) throw error;

      // 2. Also include partner-shared checks (different tenant_id)
      const { data: shareRows } = await supabase
        .from("shared_checks")
        .select("check_id")
        .eq("target_tenant_id", tenantId!)
        .is("revoked_at", null);
      const sharedIds = (shareRows ?? []).map((r: any) => r.check_id);

      let sharedChecks: any[] = [];
      if (sharedIds.length > 0) {
        const { data: sc } = await supabase
          .from("check_intake_items")
          .select(REVIEW_QUEUE_SELECT)
          .in("id", sharedIds)
          .order("created_at", { ascending: false });
        sharedChecks = sc ?? [];
      }

      // Merge & deduplicate
      const seen = new Set<string>();
      return [...(ownChecks ?? []), ...sharedChecks]
        .filter((c) => {
          if (seen.has(c.id)) return false;
          seen.add(c.id);
          return true;
        })
        .filter((c) => isInReviewQueue(c as ReviewCheck)) as ReviewCheck[];
    },
    enabled: !!tenantId,
    refetchInterval: 15000,
    refetchOnWindowFocus: false, // Prevent page jump when switching tabs
  });

  const linkedClaimIds = useMemo(() => Array.from(new Set(reviewChecks.map((check) => check.claim_id).filter(Boolean))) as string[], [reviewChecks]);

  const { data: linkedClaims = [] } = useQuery({
    queryKey: ["check-review-linked-claims", linkedClaimIds],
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

  const linkedCashJobIds = useMemo(() => Array.from(new Set(reviewChecks.filter(isCashJobCheck).map((check) => check.cash_job_id))) as string[], [reviewChecks]);

  const { data: linkedCashJobs = [] } = useQuery({
    queryKey: ["check-review-linked-cash-jobs", linkedCashJobIds],
    queryFn: async () => {
      if (linkedCashJobIds.length === 0) return [];
      const { data, error } = await supabase
        .from("cash_jobs")
        .select("id, job_name, customer_name")
        .in("id", linkedCashJobIds);
      if (error) throw error;
      return (data ?? []) as ReviewCashJob[];
    },
    enabled: linkedCashJobIds.length > 0,
    staleTime: 60_000,
  });

  const cashJobLookup = useMemo(() => new Map(linkedCashJobs.map((job) => [job.id, job])), [linkedCashJobs]);

  const groupedReviewChecks = useMemo<ReviewCheckGroup[]>(() => {
    const claimLookup = new Map(linkedClaims.map((claim: any) => [claim.id, claim]));
    const groups = new Map<string, ReviewCheckGroup>();

    const q = searchQuery.toLowerCase().trim();

    reviewChecks.forEach((check) => {
      if (classFilter !== "all") {
        const ft = (check.funds_type ?? "unclassified");
        if (ft !== classFilter) return;
      }
      const linked = check.claim_id ? claimLookup.get(check.claim_id) : null;
      const claimNumber = linked?.claim_number || check.detected_claim_number || "Unlinked claim";
      const insuredPayee = check.check_payees?.find((payee) => payee.payee_type === "insured")?.payee_name;
      const parsedInsured = extractInsuredName(check.payee_line);
      const cashJobRow = isCashJobCheck(check) ? cashJobLookup.get(check.cash_job_id!) : null;
      const cashJob = isCashJobCheck(check)
        ? { id: check.cash_job_id!, name: cashJobRow?.job_name || cashJobRow?.customer_name || "Cash job" }
        : null;
      const policyholderName = (cashJob && cashJobRow?.customer_name) || linked?.policyholder_name || insuredPayee || parsedInsured || "Unknown insured";

      if (q) {
        const matches =
          (cashJob?.name || "").toLowerCase().includes(q) ||
          claimNumber.toLowerCase().includes(q) ||
          policyholderName.toLowerCase().includes(q) ||
          (check.check_number || "").toLowerCase().includes(q) ||
          (check.carrier_name || "").toLowerCase().includes(q) ||
          (check.payee_line || "").toLowerCase().includes(q);

        if (!matches) return;
      }

      // Group strictly by claim # so every check tied to the same claim appears
      // under one file; cash job checks group by their job instead. Unlinked
      // checks stay separate (keyed by check id).
      const hasClaim = !!(linked?.claim_number || check.detected_claim_number);
      const key = cashJob
        ? `cashjob::${cashJob.id}`
        : hasClaim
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
        groups.set(key, { key, claimNumber, policyholderName, cashJob, checks: [check], totalAmount: check.amount ?? 0, latestCreatedAt: check.created_at });
      }
    });

    return Array.from(groups.values()).sort((a, b) => new Date(b.latestCreatedAt).getTime() - new Date(a.latestCreatedAt).getTime());
  }, [linkedClaims, cashJobLookup, reviewChecks, searchQuery, classFilter]);

  // Duplicate detection: same check_number + amount + carrier_name (all present).
  // The earliest-created check keeps "original"; later ones are flagged duplicates.
  const duplicateInfo = useMemo(() => {
    const groups = new Map<string, ReviewCheck[]>();
    const claimLookup = new Map(linkedClaims.map((claim: any) => [claim.id, claim]));

    reviewChecks.forEach((c) => {
      const linked = c.claim_id ? claimLookup.get(c.claim_id) : null;
      const claimNumber = (linked?.claim_number || c.detected_claim_number || "").trim().toLowerCase();
      const amt = c.amount != null ? String(c.amount) : "";
      const carrier = (c.carrier_name || "").trim().toLowerCase();
      const payee = (c.payee_line || "").trim().toLowerCase();
      
      // Expanded criteria: Claim #, Amount, and Names (Carrier or Payee Line)
      if (!claimNumber || !amt || (!carrier && !payee)) return;
      
      const key = `${claimNumber}|${amt}|${carrier}|${payee}`;
      const arr = groups.get(key) ?? [];
      arr.push(c);
      groups.set(key, arr);
    });

    const duplicateIds = new Set<string>();
    const originalIds = new Set<string>();
    groups.forEach((arr) => {
      if (arr.length < 2) return;
      // Sort by creation date: oldest is "original", others are "duplicates"
      const sorted = [...arr].sort(
        (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
      );
      
      // Check for overrides in metadata
      const originals = sorted.filter(c => !(c.external_origin as any)?.duplicate_override);
      if (originals.length > 0) {
        originalIds.add(originals[0].id);
        sorted.forEach(c => {
          if (c.id !== originals[0].id && !(c.external_origin as any)?.duplicate_override) {
            duplicateIds.add(c.id);
          }
        });
      }
    });
    return { duplicateIds, originalIds };
  }, [reviewChecks, linkedClaims]);

  function getReviewReason(check: ReviewCheck): string {
    const reasons: string[] = [];
    if (check.ocr_needs_verification) reasons.push("Needs Verification");
    if (check.ocr_status === "failed") reasons.push("OCR failed");
    if (check.deposit_recommendation === "manual_review_required") reasons.push("Manual review required");
    reasons.push(...reviewQueuePayeeReasons(check.check_payees));
    if (reasons.length === 0) reasons.push("Awaiting routing");
    return reasons.join(" · ");
  }

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-12 text-muted-foreground">
        <Loader2 className="h-5 w-5 animate-spin mr-2" />Loading review queue...
      </div>
    );
  }

  // Class filter counts & total (computed from full reviewChecks list)
  const classCounts = new Map<string, number>();
  reviewChecks.forEach((c) => {
    const k = c.funds_type ?? "unclassified";
    classCounts.set(k, (classCounts.get(k) ?? 0) + 1);
  });
  const visibleChecks = classFilter === "all"
    ? reviewChecks
    : reviewChecks.filter((c) => (c.funds_type ?? "unclassified") === classFilter);
  const visibleTotal = visibleChecks.reduce((s, c) => s + (c.amount ?? 0), 0);

  const filterBar = (
    <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2 bg-muted/30">
      <span className="text-[11px] font-medium text-muted-foreground tracking-wide">Class</span>
      <Select value={classFilter} onValueChange={setClassFilter}>
        <SelectTrigger className="h-7 w-[220px] text-xs">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">All classes ({reviewChecks.length})</SelectItem>
          {REVIEW_FUNDS_TYPE_OPTIONS.map((o) => {
            const c = classCounts.get(o.value);
            if (!c) return null;
            return <SelectItem key={o.value} value={o.value}>{o.label} ({c})</SelectItem>;
          })}
          {classCounts.has("unclassified") && (
            <SelectItem value="unclassified">Unclassified ({classCounts.get("unclassified")})</SelectItem>
          )}
        </SelectContent>
      </Select>
      {classFilter !== "all" && (
        <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setClassFilter("all")}>Clear</Button>
      )}
      <div className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <span className="text-muted-foreground">{visibleChecks.length} check{visibleChecks.length === 1 ? "" : "s"}</span>
        <span className="font-semibold tabular-nums text-foreground">
          Total: ${visibleTotal.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
        </span>
      </div>
    </div>
  );

  if (reviewChecks.length === 0) {
    return (
      <div className="py-12 text-center text-muted-foreground">
        <CheckCircle2 className="h-8 w-8 mx-auto mb-2 opacity-30" />
        <p className="text-sm">No checks pending review</p>
      </div>
    );
  }

  return (
    <>
    {filterBar}
    <ScrollArea className={COMPACT_LIST_SCROLL_CLASS}>
      <CompactCheckListBody>
        {groupedReviewChecks.map((group) => (
          <Fragment key={group.key}>
            <CompactClaimGroupHeader
              policyholderName={group.policyholderName}
              claimNumber={group.claimNumber}
              cashJob={group.cashJob}
              count={group.checks.length}
              details={["Awaiting routing"]}
            />
            {group.checks.map((check) => (
              <CompactCheckRow
                key={check.id}
                checkNumber={check.check_number}
                amount={check.amount}
                selected={selectedCheckId === check.id}
                className="review-queue-row"
                onClick={() => onSelectCheck(check.id)}
                subtitle={displayCase(check.carrier_name) || "Unknown carrier"}
                pills={
                  <>
                {check.ocr_needs_verification ? (
                  <Badge variant="outline" className="text-[10px] bg-amber-500/15 text-amber-500 border-amber-500/30">
                    <AlertTriangle className="h-2.5 w-2.5 mr-1" />
                    Needs Verification
                  </Badge>
                ) : (
                  <Badge variant="outline" className="text-[10px] bg-blue-500/10 text-blue-400 border-blue-500/20">
                    {getReviewReason(check).split(" · ")[0]}
                  </Badge>
                )}
                {check.check_payees && check.check_payees.length > 0 && (
                  <Badge variant="outline" className="text-[10px]">
                    {check.check_payees.length} payee{check.check_payees.length > 1 ? "s" : ""}
                  </Badge>
                )}
                {duplicateInfo.duplicateIds.has(check.id) && (
                  <Badge variant="outline" className="text-[10px] bg-destructive/15 text-destructive border-destructive/30">
                    <AlertTriangle className="h-2.5 w-2.5 mr-1" />
                    Duplicate
                  </Badge>
                )}
                {duplicateInfo.originalIds.has(check.id) && (
                  <Badge variant="outline" className="text-[10px] bg-amber-500/10 text-amber-500 border-amber-500/30">
                    Has duplicates
                  </Badge>
                )}
                  </>
                }
                footer={
                  <>
                {group.cashJob ? (
                  <>
                    <Label className="text-[10px] text-muted-foreground shrink-0">Cash job</Label>
                    <Link
                      to={`../cash-jobs?job=${encodeURIComponent(group.cashJob.id)}`}
                      relative="path"
                      className="flex-1 min-w-0 truncate text-xs font-medium text-primary hover:underline"
                    >
                      {group.cashJob.name}
                      {check.cash_job_payment_class && CASH_JOB_PAYMENT_LABELS[check.cash_job_payment_class]
                        ? ` · ${CASH_JOB_PAYMENT_LABELS[check.cash_job_payment_class]}`
                        : ""}
                    </Link>
                  </>
                ) : (
                  <>
                  <Label className="text-[10px] text-muted-foreground shrink-0">Claim #</Label>
                  <Input
                    value={claimEdits[check.id] ?? check.detected_claim_number ?? ""}
                    onChange={(e) => setClaimEdits((p) => ({ ...p, [check.id]: e.target.value }))}
                    placeholder="Add claim #"
                    className="h-7 text-xs font-mono"
                    disabled={savingClaimId === check.id}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        const v = claimEdits[check.id] ?? check.detected_claim_number ?? "";
                        saveClaimNumber(check.id, v);
                      }
                    }}
                  />
                  {claimEdits[check.id] !== undefined &&
                    claimEdits[check.id] !== (check.detected_claim_number ?? "") && (
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-7 w-7 shrink-0"
                      disabled={savingClaimId === check.id}
                      onClick={() => saveClaimNumber(check.id, claimEdits[check.id] ?? "")}
                      title="Save claim #"
                    >
                      {savingClaimId === check.id
                        ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        : <Save className="h-3.5 w-3.5" />}
                    </Button>
                  )}
                  </>
                )}
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
                  onClick={() => setShareCheckId(check.id)}
                  title="Share with partner"
                >
                  <Share2 className="h-3.5 w-3.5" />
                </Button>
                <AdminDeleteCheckButton
                  checkId={check.id}
                  checkNumber={check.check_number}
                  size="icon"
                  variant="ghost"
                  label=""
                  className="h-7 w-7 shrink-0 p-0"
                  onDeleted={() => {
                    qc.invalidateQueries({ queryKey: ["check-review-queue", tenantId] });
                  }}
                />
                  </>
                }
              />
            ))}
          </Fragment>
        ))}
      </CompactCheckListBody>
      <ShareCheckDialog
        checkId={shareCheckId ?? ""}
        open={!!shareCheckId}
        onOpenChange={(open) => { if (!open) setShareCheckId(null); }}
      />
    </ScrollArea>
    </>
  );
}

/** Re-renders only when its props change: opening a check in the panel beside it does not redraw
 *  every row (the page passes the highlighted check a moment later, as a deferred value). */
export const CheckReviewQueue = memo(CheckReviewQueueInner);

/* ------------------------------------------------------------------ */
/*  Review Decision Panel — uses transactional RPC                     */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/*  Required-field checker                                             */
/* ------------------------------------------------------------------ */

function getMissingFields(check: ReviewCheck): string[] {
  const missing: string[] = [];
  if (!check.check_number?.trim()) missing.push("Check #");
  if (!check.amount || check.amount <= 0) missing.push("Amount");
  if (!check.issue_date) missing.push("Issue date");
  if (!check.carrier_name?.trim()) missing.push("Carrier name");
  if (!check.payee_line?.trim()) missing.push("Payee line");
  if ((check.check_payees?.length ?? 0) === 0) missing.push("At least one payee");
  return missing;
}

function getMissingFieldsForLossDraft(check: ReviewCheck): string[] {
  // Claim link is no longer required — checks can be moved between stages
  // even when no claim is linked (cross-tenant / unlinked workflows).
  return getMissingFields(check);
}

export function ReviewDecisionPanel({
  checkId,
  onComplete,
  duplicateInfo,
}: {
  checkId: string;
  onComplete: () => void;
  duplicateInfo?: { duplicateIds: Set<string>; originalIds: Set<string> };
}) {
  const { toast } = useToast();
  const { user } = useAuth();
  const qc = useQueryClient();

  const canMoveChecks = useCanMoveChecks();
  const formDirtyRef = useRef(false);

  const { data: check } = useQuery({
    queryKey: ["review-check-detail", checkId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("check_intake_items")
        .select("*, check_payees(*)")
        .eq("id", checkId)
        .single();
      if (error) throw error;
      return data as ReviewCheck;
    },
    refetchInterval: false,
    refetchOnWindowFocus: false,
  });

  // Automatic deposits (owner 2026-12-15, "Code per check"): the opt-in of the check's own company.
  // Off, or not readable (another company's check, route not live): nothing below changes.
  const checkTenantId = ((check as { tenant_id?: string | null } | undefined)?.tenant_id) ?? null;
  const { optin: autoDepositOptin } = useAutoDepositOptin(checkTenantId);
  const { requireStepUp } = useStepUp();

  const [editing, setEditing] = useState(false);
  const [carrierName, setCarrierName] = useState("");
  const [checkNumber, setCheckNumber] = useState("");
  const [amount, setAmount] = useState("");
  const [payeeLine, setPayeeLine] = useState("");
  const [issueDate, setIssueDate] = useState("");
  const [routingNumber, setRoutingNumber] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [fundsType, setFundsType] = useState<string>("");
  const [propertyAddress, setPropertyAddress] = useState<string>("");
  // SQL 194: days the payees' signing links work ("" = the standard 30).
  const [linkDays, setLinkDays] = useState<string>("");
  const [savingMeta, setSavingMeta] = useState(false);
  const [depositPath, setDepositPath] = useState("");
  const [notes, setNotes] = useState("");
  const [reissueCategory, setReissueCategory] = useState("other");
  const [frontViewerOpen, setFrontViewerOpen] = useState(false);
  const [backViewerOpen, setBackViewerOpen] = useState(false);

  useEffect(() => {
    if (check && !formDirtyRef.current) {
      setCarrierName(check.carrier_name ?? "");
      setCheckNumber(check.check_number ?? "");
      setAmount(check.amount?.toString() ?? "");
      setPayeeLine(check.payee_line ?? "");
      setIssueDate(toDateInputValue(check.issue_date));
      setRoutingNumber(check.routing_number ?? "");
      setAccountNumber(check.account_number ?? "");
      setFundsType(((check as any).funds_type as string) ?? "");
      setPropertyAddress(((check as any).property_address as string) ?? "");
      const savedDays = (check as { endorsement_link_days?: number | null }).endorsement_link_days;
      setLinkDays(savedDays != null ? String(savedDays) : "");
    }
  }, [check]);

  const persistMeta = async (next: { funds_type?: string | null; property_address?: string | null; endorsement_link_days?: number | null }) => {
    setSavingMeta(true);
    try {
      const { error } = await supabase
        .from("check_intake_items")
        .update({ ...next, updated_at: new Date().toISOString() })
        .eq("id", checkId);
      if (error) throw error;
      qc.invalidateQueries({ queryKey: ["review-check-detail", checkId] });
      qc.invalidateQueries({ queryKey: ["check-detail", checkId] });
    } catch (e: any) {
      toast({ title: "We couldn't save your changes. Try again.", description: e.message, variant: "destructive" });
    } finally {
      setSavingMeta(false);
    }
  };

  useEffect(() => {
    formDirtyRef.current = false;
    setEditing(false);
    setDepositPath("");
    setNotes("");
    setReissueCategory("other");
  }, [checkId]);

  const markDirty = useCallback(() => { formDirtyRef.current = true; }, []);

  const saveFieldEdits = useMutation({
    mutationFn: async () => {
      if (!check) throw new Error("The check hasn't loaded yet. Wait a moment and try again.");
      const parsedAmount = amount.trim() ? Number(amount) : null;
      if (amount.trim() && !Number.isFinite(parsedAmount)) throw new Error("Enter the amount as a number, like 1250.00.");

      const { updates, fieldChanges } = buildReviewFieldUpdatePayload(check, {
        carrierName,
        checkNumber,
        amount,
        payeeLine,
        issueDate,
        routingNumber,
        accountNumber,
      });

      if (Object.keys(updates).length === 0) throw new Error("Nothing changed, so there is nothing to save.");

      const persist = isAwsStaging() ? pickAwsSafeIntakeUpdates(updates) : { safe: updates, skipped: [] };
      if (Object.keys(persist.safe).length === 0) {
        throw new Error("These changes can't be saved on this screen.");
      }

      const { error } = await supabase
        .from("check_intake_items")
        .update({ ...persist.safe, updated_at: new Date().toISOString() })
        .eq("id", checkId);
      if (error) throw error;

      const persistedChanges = fieldChanges.filter((change) => change.field in persist.safe);
      await supabase.from("check_audit_log").insert({
        check_id: checkId,
        event_type: "review_fields_saved",
        event_description: persist.skipped.length
          ? "Review fields updated without moving workflow status (AWS staging skipped financial fields)"
          : "Review fields updated without moving workflow status",
        event_data: {
          field_changes: persistedChanges,
          skipped_fields: persist.skipped,
        },
        actor_id: user?.id ?? null,
      });
    },
    onSuccess: () => {
      formDirtyRef.current = false;
      setEditing(false);
      toast({ title: "Field changes saved" });
      qc.invalidateQueries({ queryKey: ["review-check-detail", checkId] });
      qc.invalidateQueries({ queryKey: ["check-review-queue"] });
      qc.invalidateQueries({ queryKey: ["check-intake-items"] });
    },
    onError: (err) => {
      toast({ title: "We couldn't save the check details. Try again.", description: err.message, variant: "destructive" });
    },
  });

  const skippedDecisionFieldsRef = useRef<string[]>([]);
  const submitDecision = useMutation({
    mutationFn: async () => {
      if (!user?.id) throw new Error("You're signed out. Sign in again to continue.");
      if (!depositPath) throw new Error("Choose where this check goes next.");
      if (!check) throw new Error("The check hasn't loaded yet. Wait a moment and try again.");

      const parsedAmount = amount.trim() ? Number(amount) : null;
      if (amount.trim() && !Number.isFinite(parsedAmount)) throw new Error("Enter the amount as a number, like 1250.00.");

      const { updates, fieldChanges } = buildReviewFieldUpdatePayload(check, {
        carrierName,
        checkNumber,
        amount,
        payeeLine,
        issueDate,
        routingNumber,
        accountNumber,
      });

      const effectiveCheck = buildReviewDraftCheck(check, {
        carrierName,
        checkNumber,
        amount,
        payeeLine,
        issueDate,
        routingNumber,
        accountNumber,
      });

      // AWS rejects the whole write if it carries a prohibited column, which used to
      // block routing; save what AWS accepts and report what it did not.
      const persist = isAwsStaging() ? pickAwsSafeIntakeUpdates(updates) : { safe: updates, skipped: [] as string[] };
      if (Object.keys(persist.safe).length > 0) {
        const { error: updateError } = await supabase
          .from("check_intake_items")
          .update({ ...persist.safe, updated_at: new Date().toISOString() })
          .eq("id", checkId);
        if (updateError) throw updateError;
      }
      skippedDecisionFieldsRef.current = persist.skipped;

      const { data, error } = await supabase.rpc("submit_check_review_decision_safe", {
        p_check_id: checkId,
        p_reviewer_id: user.id,
        p_deposit_path: depositPath,
        p_reviewer_notes: notes || null,
        p_confirmed_carrier_name: effectiveCheck.carrier_name,
        p_confirmed_check_number: effectiveCheck.check_number,
        p_confirmed_amount: effectiveCheck.amount,
        p_confirmed_payee_line: effectiveCheck.payee_line,
        p_field_changes: fieldChanges,
        p_reissue_reason: depositPath === "reissue_requested" ? (notes || "Check not practically depositable") : null,
        p_reissue_reason_category: depositPath === "reissue_requested" ? reissueCategory : "other",
      });

      if (error) throw error;
      const result = data as { new_stage?: string; first_endorsement_emails?: unknown } | null;
      // Guard: RPC must return a stage — if not, something went silently wrong
      if (!result?.new_stage) {
        throw new Error(
          "We couldn't move the check. It is still where it was. Try again, or contact support if it keeps happening.",
        );
      }
      // Two mortgage companies named in review (owner 2026-12-10): the 2nd gets its own loss draft (2 of 2) now, so
      // it is not typed again on the loss draft screen. A failure is reported but never undoes the routing.
      const secondLossDraft = depositPath === "loss_draft_required"
        ? await addSecondLossDraftAfterReview(
          supabase as unknown as SecondLossDraftAfterReviewClient,
          isAwsStaging(),
          checkId,
        ).catch((err: unknown) => ({
          kind: "failed" as const,
          mortgageServicer: null,
          message: err instanceof Error ? err.message : "Nothing was saved.",
        }))
        : { kind: "not_needed" as const };
      return { ...result, secondLossDraft, decidedPath: depositPath };
    },
    onSuccess: (data) => {
      formDirtyRef.current = false;
      const skipped = skippedDecisionFieldsRef.current;
      skippedDecisionFieldsRef.current = [];
      if (skipped.length > 0) {
        toast({
          title: "Some field changes were not saved",
          description: `These changes were not saved: ${skipped.join(", ")}. The check still moved to the next step.`,
        });
      }
      const stageLabel: Record<string, string> = {
        loss_draft: "Loss Draft",
        endorsing: "Endorsing",
        ready_for_deposit: "Ready for Deposit",
        review: "Review",
      };
      toast({
        title: "Check routed successfully",
        description: `Moved to: ${stageLabel[data?.new_stage] ?? data?.new_stage}`,
      });
      // Moving into Endorsing sends the first signing-request emails on the server (counts only).
      const firstEmails = describeFirstEndorsementEmails(data?.first_endorsement_emails);
      if (firstEmails) toast(firstEmails);
      const second = data?.secondLossDraft;
      if (second?.kind === "added") {
        toast({
          title: "2nd mortgage company added",
          description: `${second.mortgageServicer} has its own loss draft (Monitored), 2 of 2 on this check.`,
        });
        qc.invalidateQueries({ queryKey: ["related-loss-drafts"] });
        qc.invalidateQueries({ queryKey: ["loss-draft-dashboard"] });
      } else if (second?.kind === "failed") {
        toast({
          title: "We couldn't add the 2nd mortgage company",
          description: `${second.message} Add ${second.mortgageServicer ?? "it"} from the check's loss draft (Add 2nd mortgage company).`,
          variant: "destructive",
        });
      }
      qc.invalidateQueries({ queryKey: ["check-review-queue"] });
      qc.invalidateQueries({ queryKey: ["review-check-detail", checkId] });
      qc.invalidateQueries({ queryKey: ["check-intake-items"] });
      qc.invalidateQueries({ queryKey: ["check-dashboard-counts"] });
      onComplete();
      // The decision is saved and the check has moved; the code is asked for afterwards and never
      // undoes it. Always asked (force): the server takes one code per check. A cancelled dialog
      // or a refused code only means this check is not deposited automatically.
      if (
        checkTenantId
        && shouldAskAutoDepositCode({
          depositPath: data?.decidedPath,
          newStage: data?.new_stage,
          checkId,
          checkTenantId,
          optin: autoDepositOptin.data,
        })
      ) {
        void requireStepUp(autoDepositCodeStepUpRequest(checkId, checkTenantId), { force: true })
          .catch(() => false)
          .then((accepted) => toast(autoDepositCodeOutcome(accepted)));
      }
    },
    onError: (err) => {
      toast({ title: "We couldn't save your decision. Try again.", description: err.message, variant: "destructive" });
    },
  });

  const { data: frontImageUrl } = useQuery({
    queryKey: ["review-check-front-img", check?.front_image_path],
    enabled: !!check?.front_image_path,
    queryFn: async () => {
      const { data } = await supabase.storage
        .from("claim-files")
        .createSignedUrl(check!.front_image_path!, 3600);
      return data?.signedUrl ?? null;
    },
  });

  const { data: backImageUrl } = useQuery({
    queryKey: ["review-check-back-img", check?.back_image_path],
    enabled: !!check?.back_image_path,
    queryFn: async () => {
      const { data } = await supabase.storage
        .from("claim-files")
        .createSignedUrl(check!.back_image_path!, 3600);
      return data?.signedUrl ?? null;
    },
  });

  if (!check) {
    return (
      <div className="flex items-center justify-center py-12 text-muted-foreground">
        <Loader2 className="h-5 w-5 animate-spin mr-2" />Loading...
      </div>
    );
  }

  return (
    <>
    <ScrollArea className="max-h-none lg:h-[calc(100vh-400px)]">
      <div className="p-4 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-base font-semibold">Review Check #{check.check_number || "—"}</h3>
          <div className="flex items-center gap-2 flex-wrap">
            {frontImageUrl && (
              <Button size="sm" variant="outline" onClick={() => setFrontViewerOpen(true)}>
                <FileImage className="h-3 w-3 mr-1" /> Front
              </Button>
            )}
            {backImageUrl && (
              <Button size="sm" variant="outline" onClick={() => setBackViewerOpen(true)}>
                <FileImage className="h-3 w-3 mr-1" /> Back
              </Button>
            )}
            <Button
              size="sm"
              variant={editing ? "default" : "outline"}
              onClick={() => {
                if (!editing) {
                  setCarrierName(check.carrier_name ?? "");
                  setCheckNumber(check.check_number ?? "");
                  setAmount(check.amount?.toString() ?? "");
                  setPayeeLine(check.payee_line ?? "");
                  setIssueDate(toDateInputValue(check.issue_date));
                  setRoutingNumber(check.routing_number ?? "");
                  setAccountNumber(check.account_number ?? "");
                  markDirty();
                }
                setEditing(!editing);
              }}
            >
              <Edit3 className="h-3 w-3 mr-1" />
              {editing ? "Cancel Edit" : "Edit Fields"}
            </Button>
          </div>
        </div>




        {isCashJobCheck(check) && (
          <Card className="border-amber-500/40 bg-amber-500/10">
            <CardContent className="p-3 space-y-1">
              <div className="flex items-center gap-2 text-xs font-semibold text-amber-500">
                <Badge variant="secondary" className="text-[10px] tracking-wide border-amber-500/40 text-amber-500">Cash Job</Badge>
                Cash job payment, not an insurance claim check
              </div>
              <CashJobReviewLink cashJobId={check.cash_job_id!} />
              {check.cash_job_payment_class && CASH_JOB_PAYMENT_LABELS[check.cash_job_payment_class] && (
                <div className="flex justify-between gap-2 text-sm py-1">
                  <span className="text-muted-foreground">Payment</span>
                  <span className="font-medium">{CASH_JOB_PAYMENT_LABELS[check.cash_job_payment_class]}</span>
                </div>
              )}
              <p className="text-[11px] text-muted-foreground">
                The payment is added to the job when this check's deposit is submitted.
              </p>
            </CardContent>
          </Card>
        )}

        {/* Duplicate Warning */}
        {(() => {
          const isDuplicate = duplicateInfo ? Array.from(duplicateInfo.duplicateIds).includes(checkId) : false;
          const hasDuplicates = duplicateInfo ? Array.from(duplicateInfo.originalIds).includes(checkId) : false;
          const isOverridden = !!(check.external_origin as any)?.duplicate_override;
          
          if ((!isDuplicate && !hasDuplicates) || isOverridden) return null;

          return (
            <Card className="border-red-500/40 bg-red-500/10 text-red-400">
              <CardContent className="p-3 space-y-2">
                <div className="flex items-center gap-2 text-xs font-semibold">
                  <ShieldAlert className="h-4 w-4 shrink-0" />
                  {isDuplicate ? "Potential Duplicate Check Detected" : "Original Check (has duplicates)"}
                </div>
                <p className="text-[11px] opacity-80 pl-6">
                  {isDuplicate 
                    ? "This check matches another one in the system (Claim #, Amount, and Names match). Please verify if this is a duplicate before proceeding." 
                    : "There are other checks in the system that match this one's details."}
                </p>
                <div className="flex gap-2 pl-6">
                  {isDuplicate && (
                    <Button 
                      size="sm" 
                      variant="destructive" 
                      className="h-7 text-[10px]"
                      onClick={async () => {
                        const { error } = await supabase
                          .from("check_intake_items")
                          .update({ status: "voided", updated_at: new Date().toISOString() })
                          .eq("id", checkId);
                        if (error) {
                          toast({ title: "We couldn't mark this check as a duplicate. Try again.", description: error.message, variant: "destructive" });
                        } else {
                          toast({ title: "Check voided as duplicate" });
                          qc.invalidateQueries({ queryKey: ["review-check-detail", checkId] });
                          qc.invalidateQueries({ queryKey: ["check-review-queue"] });
                          qc.invalidateQueries({ queryKey: ["check-intake-items"] });
                        }
                      }}
                    >
                      Confirm Duplicate (Void)
                    </Button>
                  )}
                  <Button 
                    size="sm" 
                    variant="outline" 
                    className="h-7 text-[10px] border-red-500/30 hover:bg-red-500/20"
                    onClick={async () => {
                      const newOrigin = { ...(check.external_origin || {}), duplicate_override: true };
                      const { error } = await supabase
                        .from("check_intake_items")
                        .update({ external_origin: newOrigin, updated_at: new Date().toISOString() })
                        .eq("id", checkId);
                      if (error) {
                        toast({ title: "We couldn't clear the duplicate warning. Try again.", description: error.message, variant: "destructive" });
                      } else {
                        toast({ title: "Duplicate warning overridden" });
                        qc.invalidateQueries({ queryKey: ["review-check-detail", checkId] });
                        qc.invalidateQueries({ queryKey: ["check-review-queue"] });
                        qc.invalidateQueries({ queryKey: ["check-intake-items"] });
                      }
                    }}
                  >
                    Override / Not a Duplicate
                  </Button>
                </div>
              </CardContent>
            </Card>
          );
        })()}

        {check.deposit_recommendation_reasons && check.deposit_recommendation_reasons.length > 0 && (
          <Card className="border-orange-500/20 bg-orange-500/5">
            <CardContent className="p-3">
              <p className="text-xs font-medium text-orange-400 mb-1">Why this needs review:</p>
              {(check.deposit_recommendation_reasons as string[]).map((r, i) => (
                <p key={i} className="text-xs text-muted-foreground flex items-start gap-1.5">
                  <AlertTriangle className="h-3 w-3 mt-0.5 text-orange-400 shrink-0" />
                  {r}
                </p>
              ))}
            </CardContent>
          </Card>
        )}

        {(() => {
          // None once the check is deposited (owner 2026-11-14, isCheckDeposited).
          const v = checkValidityWarning(check, {
            expirationThresholdDays: (check as any).expiration_days
          });

          if (!v) return null;
          const tone =
            v.risk === "expired"
              ? "border-red-500/40 bg-red-500/10 text-red-400"
              : v.risk === "stale"
              ? "border-orange-500/40 bg-orange-500/10 text-orange-400"
              : "border-amber-500/40 bg-amber-500/10 text-amber-400";
          return (
            <Card className={`border ${tone}`}>
              <CardContent className="p-3 space-y-1">
                <div className="flex items-center gap-2 text-xs font-semibold">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  Check validity: {v.label}
                </div>
                <p className="text-[11px] opacity-80 pl-5">{v.detail}</p>
              </CardContent>
            </Card>
          );
        })()}

        <div className="space-y-3">
          <h4 className="text-xs font-medium text-muted-foreground tracking-wider">Check Details</h4>
          {editing ? (
            <>
              <div>
                <Label className="text-xs">Carrier Name</Label>
                <Input value={carrierName} onChange={(e) => { setCarrierName(e.target.value); markDirty(); }} className="h-8 text-sm" />
              </div>
              <div>
                <Label className="text-xs">Check Number</Label>
                <Input value={checkNumber} onChange={(e) => { setCheckNumber(e.target.value); markDirty(); }} className="h-8 text-sm" />
              </div>
              <div>
                <Label className="text-xs">Amount</Label>
                <Input type="number" step="0.01" value={amount} onChange={(e) => { setAmount(e.target.value); markDirty(); }} className="h-8 text-sm" />
              </div>
              <div>
                <Label className="text-xs">Payee Line</Label>
                <Input value={payeeLine} onChange={(e) => { setPayeeLine(e.target.value); markDirty(); }} className="h-8 text-sm" />
              </div>
              <div>
                <Label className="text-xs">Issue Date</Label>
                <Input
                  type="date"
                  value={issueDate}
                  onChange={(e) => { setIssueDate(e.target.value); markDirty(); }}
                  className="h-8 text-sm"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <Label className="text-xs">Routing #</Label>
                  <Input
                    inputMode="numeric"
                    maxLength={9}
                    placeholder="9 digits"
                    value={routingNumber}
                    onChange={(e) => { setRoutingNumber(e.target.value.replace(/\D/g, "").slice(0, 9)); markDirty(); }}
                    className="h-8 text-sm font-mono"
                  />
                </div>
                <div>
                  <Label className="text-xs">Account #</Label>
                  <Input
                    inputMode="numeric"
                    maxLength={20}
                    value={accountNumber}
                    onChange={(e) => { setAccountNumber(e.target.value.replace(/\D/g, "").slice(0, 20)); markDirty(); }}
                    className="h-8 text-sm font-mono"
                  />
                </div>
              </div>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => saveFieldEdits.mutate()}
                disabled={saveFieldEdits.isPending}
                className="w-full"
              >
                {saveFieldEdits.isPending ? (
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                ) : (
                  <Save className="h-4 w-4 mr-2" />
                )}
                Save Field Changes
              </Button>
            </>
          ) : (
            <div className="grid grid-cols-2 gap-2 text-sm">
              <div>
                <p className="text-xs text-muted-foreground">Carrier</p>
                <p className="font-medium">{displayCase(check.carrier_name) || "—"}</p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">Check #</p>
                <p className="font-mono font-medium">{check.check_number || "—"}</p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">Amount</p>
                <p className="font-bold tabular-nums">
                  {check.amount != null ? `$${check.amount.toLocaleString("en-US", { minimumFractionDigits: 2 })}` : "—"}
                </p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">Payee Line</p>
                <p className="text-xs break-words">{displayCase(check.payee_line) || "—"}</p>
              </div>
              {check.issue_date && (
                <div>
                  <p className="text-xs text-muted-foreground">Issue Date</p>
                  <p className="font-medium">
                    {formatIssueDateDisplay(check.issue_date)}
                  </p>
                </div>
              )}
            </div>

          )}

          <div className="pt-1 space-y-2">
            <SendCheckTrackingLinkButton
              claimId={check.claim_id}
              checkIntakeItemId={check.id}
              tenantId={(check as any).tenant_id}
              className="w-full"
              label="Send tracking link to homeowner"
            />
            <PostHomeownerUpdateCard
              claimId={check.claim_id}
              tenantId={(check as any).tenant_id}
              compact
            />
          </div>
        </div>



        {/* Funds type + property address — visible to all partners with shared access */}
        <div className="space-y-3">
          <h4 className="text-xs font-medium text-muted-foreground tracking-wider">Check Classification</h4>
          <div>
            <Label className="text-xs">Funds Type</Label>
            <Select
              value={fundsType || "__unset__"}
              onValueChange={(v) => {
                const next = v === "__unset__" ? "" : v;
                setFundsType(next);
                markDirty();
                persistMeta({ funds_type: next || null });
              }}
              disabled={savingMeta}
            >
              <SelectTrigger className="h-8 text-sm">
                <SelectValue placeholder="Select funds type…" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__unset__" className="text-xs text-muted-foreground">Not set</SelectItem>
                <SelectItem value="acv" className="text-xs">ACV (Actual Cash Value)</SelectItem>
                <SelectItem value="rcv" className="text-xs">RCV (Replacement Cost Value)</SelectItem>
                <SelectItem value="recoverable_depreciation" className="text-xs">Recoverable Depreciation</SelectItem>
                <SelectItem value="supplement" className="text-xs">Supplement</SelectItem>
                <SelectItem value="overhead_and_profit" className="text-xs">Overhead &amp; Profit (O&amp;P)</SelectItem>
                <SelectItem value="deductible" className="text-xs">Deductible</SelectItem>
                <SelectItem value="other_structures" className="text-xs">Other Structures</SelectItem>
                <SelectItem value="personal_property" className="text-xs">Personal Property</SelectItem>
                <SelectItem value="additional_living_expenses" className="text-xs">Additional Living Expenses (ALE)</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div>
            <Label className="text-xs">Property Address</Label>
            <Input
              value={propertyAddress}
              onChange={(e) => { setPropertyAddress(e.target.value); markDirty(); }}
              onBlur={() => persistMeta({ property_address: propertyAddress.trim() || null })}
              placeholder="Address this check is for…"
              className="h-8 text-sm"
              disabled={savingMeta}
            />
          </div>
        </div>

        {/* SQL 194: shown once the column exists (the check row carries it). */}
        {check && "endorsement_link_days" in check && (
          <div className="max-w-[16rem]">
            <Label className="text-xs">Signing link expires after (days)</Label>
            <Input
              type="number"
              inputMode="numeric"
              min={1}
              max={365}
              value={linkDays}
              onChange={(e) => { setLinkDays(e.target.value); markDirty(); }}
              onBlur={() => {
                const text = linkDays.trim();
                const current = (check as { endorsement_link_days?: number | null }).endorsement_link_days ?? null;
                if (!text) {
                  if (current !== null) void persistMeta({ endorsement_link_days: null });
                  return;
                }
                const n = Number(text);
                if (!Number.isInteger(n) || n < 1 || n > 365) {
                  toast({ title: "That number of days won't work", description: "Enter a whole number from 1 to 365, or leave it empty to use 30.", variant: "destructive" });
                  return;
                }
                if (n !== current) void persistMeta({ endorsement_link_days: n });
              }}
              placeholder="30"
              className="h-8 text-sm"
              disabled={savingMeta}
            />
            <p className="text-[10px] text-muted-foreground mt-0.5">Applies to links sent from now on. Empty uses 30 days.</p>
          </div>
        )}

        <Separator />

        <PayeeReconciliation checkId={checkId} payees={check.check_payees ?? []} />

        <Separator />

        {/* Owner 2026-12-15: stakeholders and their shares moved to the Claim Ledger (Settlement tab). */}
        <p className="text-xs text-muted-foreground">Payees are in the Claim Ledger, on the Settlement tab.</p>

        <Separator />

        {/* ── Routing Decision ─────────────────────────────────────── */}
        {(() => {
          const effectiveCheck = buildReviewDraftCheck(check, {
            carrierName,
            checkNumber,
            amount,
            payeeLine,
            issueDate,
            routingNumber,
            accountNumber,
          });
          const hasMortgage = (check.check_payees ?? []).some(
            (p) => p.payee_type === "mortgage_company",
          );
          const missingFields = hasMortgage
            ? getMissingFieldsForLossDraft(effectiveCheck)
            : getMissingFields(effectiveCheck);
          const allEndorsed =
            (check.check_payees ?? []).length > 0 &&
            (check.check_payees ?? []).every(
              (p) =>
                p.endorsement_status === "signed" ||
                p.endorsement_status === "waived" ||
                (p.payee_type === "mortgage_company" &&
                  p.endorsement_status === "manual_required"),
            );

          return (
            <div className="space-y-3">
              <h4 className="text-xs font-medium text-muted-foreground tracking-wider">
                Routing Decision
              </h4>

              {/* ── Missing fields warning ── */}
              {missingFields.length > 0 && (
                <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 space-y-1">
                  <p className="text-xs font-semibold text-amber-400 flex items-center gap-1">
                    <AlertTriangle className="h-3.5 w-3.5" />
                    Complete these fields before routing:
                  </p>
                  <ul className="text-xs text-amber-300 list-disc list-inside">
                    {missingFields.map((f) => (
                      <li key={f}>{f}</li>
                    ))}
                  </ul>
                </div>
              )}

              {/* ── Mortgage detected — force loss draft ── */}
              {hasMortgage ? (
                <div className="space-y-2">
                  <div className="rounded-md border border-purple-500/40 bg-purple-500/10 p-2.5">
                    <p className="text-xs font-semibold text-purple-300 flex items-center gap-1">
                      <Building2 className="h-3.5 w-3.5" />
                      Mortgage payee detected — this check must go to Loss Draft
                    </p>
                  </div>
                  <Card
                    className={`cursor-pointer transition-all p-2.5 text-center hover:bg-accent/30 ${
                      depositPath === "loss_draft_required"
                        ? "ring-1 ring-purple-500 bg-purple-500/10"
                        : ""
                    }`}
                    onClick={() => {
                      setDepositPath("loss_draft_required");
                      markDirty();
                    }}
                  >
                    <Building2 className="h-5 w-5 mx-auto mb-1 text-purple-400" />
                    <p className="text-[11px] font-medium leading-tight">
                      Loss Draft
                    </p>
                  </Card>
                </div>
              ) : (
                /* ── No mortgage — show endorsing + other options ── */
                <div className="grid grid-cols-2 gap-2">
                  {DEPOSIT_PATHS.filter(
                    (p) => p.value !== "loss_draft_required",
                  ).map((path) => {
                    const PathIcon = path.icon;
                    /* Approved-for-deposit requires all endorsements complete */
                    const isApprove = path.value === "approved_for_deposit";
                    const blocked = isApprove && !allEndorsed;
                    return (
                      <Card
                        key={path.value}
                        className={`transition-all p-2.5 text-center ${
                          blocked
                            ? "opacity-40 cursor-not-allowed"
                            : "cursor-pointer hover:bg-accent/30"
                        } ${
                          depositPath === path.value
                            ? "ring-1 ring-primary bg-accent/50"
                            : ""
                        }`}
                        onClick={() => {
                          if (blocked) {
                            toast({
                              title: "Signatures still needed",
                              description:
                                "Every payee must sign or be waived before this check can be deposited.",
                              variant: "destructive",
                            });
                            return;
                          }
                          setDepositPath(path.value);
                          markDirty();
                        }}
                      >
                        <PathIcon
                          className={`h-5 w-5 mx-auto mb-1 ${path.color}`}
                        />
                        <p className="text-[11px] font-medium leading-tight">
                          {path.label}
                        </p>
                        {blocked && (
                          <p className="text-[9px] text-muted-foreground mt-0.5">
                            Needs signatures
                          </p>
                        )}
                      </Card>
                    );
                  })}
                </div>
              )}

              {depositPath === "reissue_requested" && (
                <div>
                  <Label className="text-xs">Reissue Reason Category</Label>
                  <Select
                    value={reissueCategory}
                    onValueChange={(v) => {
                      setReissueCategory(v);
                      markDirty();
                    }}
                  >
                    <SelectTrigger className="h-8 text-sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {REISSUE_REASON_CATEGORIES.map((c) => (
                        <SelectItem key={c.value} value={c.value} className="text-xs">
                          {c.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}

              <div className="pt-2">
                <Label className="text-xs font-semibold flex items-center gap-1.5 mb-1.5">
                  <ShieldAlert className="h-3.5 w-3.5 text-amber-500" />
                  Reviewer Notes
                </Label>
                <Textarea
                  value={notes}
                  onChange={(e) => {
                    setNotes(e.target.value);
                    markDirty();
                  }}
                  placeholder="Optional notes about this decision..."
                  className="text-sm min-h-[60px]"
                />
              </div>

              <Button
                onClick={() => {
                  /* Hard block: required fields missing */
                  if (missingFields.length > 0) {
                    toast({
                      title: "Some required details are missing",
                      description: `Fill in: ${missingFields.join(", ")}`,
                      variant: "destructive",
                    });
                    return;
                  }
                  /* Hard block: no routing chosen */
                  if (!depositPath) {
                    toast({
                      title: "Choose where this check goes next",
                      variant: "destructive",
                    });
                    return;
                  }
                  /* Stale-date soft warning; none once the check is deposited
                     (owner 2026-11-14, isCheckDeposited). */
                  const v = checkValidityWarning(effectiveCheck, {
                    staleThresholdDays: (effectiveCheck as any).expiration_days,
                    expirationThresholdDays: (effectiveCheck as any).expiration_days
                  });
                  if (
                    v &&
                    depositPath !== "reissue_requested" &&
                    depositPath !== "hold_for_claim_review"
                  ) {
                    const proceed = window.confirm(
                      `Check validity warning\n\n${v.label}\n${v.detail}\n\nThis check may be rejected at deposit. Consider 'Request Reissue' instead.\n\nProceed anyway?`,
                    );
                    if (!proceed) return;
                  }
                  submitDecision.mutate();
                }}
                disabled={!depositPath || submitDecision.isPending}
                className="w-full"
              >
                {submitDecision.isPending ? (
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                ) : (
                  <Save className="h-4 w-4 mr-2" />
                )}
                Submit Review Decision
              </Button>
            </div>
          );
        })()}

        {/* Admin tools — collapsed by default, at bottom of panel */}
        <details className="group border-t pt-2 mt-4">
          <summary className="text-[10px] text-muted-foreground hover:text-foreground cursor-pointer list-none flex justify-end select-none">
            <span className="underline underline-offset-2">Admin tools</span>
          </summary>
          <div className="mt-2 flex flex-col sm:flex-row sm:flex-wrap sm:justify-end gap-2 items-stretch sm:items-center">
            <ReuploadCheckImageButton
              checkId={checkId}
              side="front"
              imagePath={check.front_image_path}
              onUploaded={() => {
                qc.invalidateQueries({ queryKey: ["review-check-detail", checkId] });
                qc.invalidateQueries({ queryKey: ["review-check-front-img"] });
              }}
              size="sm"
              variant="outline"
              className="h-8 text-xs"
            />
            <ReuploadCheckImageButton
              checkId={checkId}
              side="back"
              imagePath={check.back_image_path}
              onUploaded={() => {
                qc.invalidateQueries({ queryKey: ["review-check-detail", checkId] });
                qc.invalidateQueries({ queryKey: ["review-check-back-img"] });
              }}
              size="sm"
              variant="outline"
              className="h-8 text-xs"
            />
            <AdminDeleteCheckButton
              checkId={checkId}
              checkNumber={check.check_number}
              onDeleted={() => {
                qc.invalidateQueries({ queryKey: ["check-review-queue"] });
              }}
              size="sm"
              variant="outline"
              className="h-8 text-xs"
            />
          </div>
        </details>
      </div>
    </ScrollArea>
    <DepositImageViewer
      open={frontViewerOpen}
      imageUrl={frontImageUrl ?? null}
      title={`Front of Check #${check.check_number || checkId.slice(0, 8)}`}
      onClose={() => setFrontViewerOpen(false)}
    />
    <DepositImageViewer
      open={backViewerOpen}
      imageUrl={backImageUrl ?? null}
      title={`Back of Check #${check.check_number || checkId.slice(0, 8)}`}
      onClose={() => setBackViewerOpen(false)}
    />
    </>
  );
}

/* ------------------------------------------------------------------ */
/*  Payee Reconciliation with merge support                            */
/* ------------------------------------------------------------------ */

function PayeeReconciliation({
  checkId,
  payees,
}: {
  checkId: string;
  payees: CheckPayee[];
}) {
  const { toast } = useToast();
  const { user } = useAuth();
  const qc = useQueryClient();
  const [editingPayee, setEditingPayee] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editType, setEditType] = useState("");
  const [editEmail, setEditEmail] = useState("");
  const [mergeMode, setMergeMode] = useState(false);
  const [mergeSelection, setMergeSelection] = useState<string[]>([]);
  const [mergedName, setMergedName] = useState("");
  const [addingPayee, setAddingPayee] = useState(false);
  const [newPayeeName, setNewPayeeName] = useState("");
  const [newPayeeType, setNewPayeeType] = useState("insured"); // Phone/SMS removed from endorsements
  const [newPayeeEmail, setNewPayeeEmail] = useState("");

  const updatePayee = useMutation({
    mutationFn: async ({ payeeId, name, type, email }: { payeeId: string; name: string; type: string; email: string }) => {
      const original = payees.find((p) => p.id === payeeId);
      if (!original) throw new Error("We couldn't find that payee. Refresh the page and try again.");
      const parsed = reviewPayeeEmail(email);
      if (parsed.error) throw new Error(parsed.error);

      const { error } = await supabase
        .from("check_payees")
        .update({ payee_name: name, payee_type: type, contact_email: parsed.email })
        .eq("id", payeeId);
      if (error) throw error;

      const changes: string[] = [];
      if (name !== original.payee_name) changes.push(`name: "${original.payee_name}" → "${name}"`);
      if (type !== original.payee_type) changes.push(`type: "${original.payee_type}" → "${type}"`);
      if (parsed.email !== (original.contact_email ?? null)) changes.push("email updated");

      if (changes.length > 0) {
        await supabase.from("check_audit_log").insert({
          check_id: checkId,
          event_type: "payee_corrected",
          event_description: `Payee corrected: ${changes.join(", ")}`,
          event_data: {
            payee_id: payeeId,
            old_name: original.payee_name,
            new_name: name,
            old_type: original.payee_type,
            new_type: type,
            token_preserved: true,
          },
          actor_id: user?.id ?? null,
        });
      }
    },
    onSuccess: () => {
      toast({ title: "Payee updated" });
      setEditingPayee(null);
      qc.invalidateQueries({ queryKey: ["review-check-detail", checkId] });
    },
    onError: (err) => {
      toast({ title: "We couldn't update the payee. Try again.", description: err.message, variant: "destructive" });
    },
  });

  const deletePayee = useMutation({
    mutationFn: async (payeeId: string) => {
      const original = payees.find((p) => p.id === payeeId);
      if (!original) throw new Error("We couldn't find that payee. Refresh the page and try again.");
      if (original.endorsement_status !== "pending") {
        throw new Error("This payee has already started signing, so they can't be removed.");
      }

      await supabase.from("check_endorsement_events").delete().eq("payee_id", payeeId);
      await supabase.from("check_endorsements").delete().eq("payee_id", payeeId);

      const { error } = await supabase.from("check_payees").delete().eq("id", payeeId);
      if (error) throw error;

      await supabase.from("check_audit_log").insert({
        check_id: checkId,
        event_type: "payee_deleted",
        event_description: `Payee removed: "${original.payee_name}" (${original.payee_type})`,
        event_data: { payee_id: payeeId, payee_name: original.payee_name, payee_type: original.payee_type },
        actor_id: user?.id ?? null,
      });
    },
    onSuccess: () => {
      toast({ title: "Payee removed" });
      qc.invalidateQueries({ queryKey: ["review-check-detail", checkId] });
    },
    onError: (err) => {
      toast({ title: "We couldn't remove the payee. Try again.", description: err.message, variant: "destructive" });
    },
  });

  const addPayee = useMutation({
    mutationFn: async ({ name, type, email }: { name: string; type: string; email: string }) => {
      if (!name.trim()) throw new Error("Enter the payee's name.");
      const parsed = reviewPayeeEmail(email);
      if (parsed.error) throw new Error(parsed.error);
      const { error } = await supabase.from("check_payees").insert({
        check_id: checkId,
        payee_name: name.trim(),
        payee_type: type,
        contact_email: parsed.email,
        endorsement_status: "pending",
        endorsement_token: crypto.randomUUID(),
        endorsement_token_expires_at: new Date(Date.now() + 30 * 86400000).toISOString(),
      });
      if (error) throw error;

      await supabase.from("check_audit_log").insert({
        check_id: checkId,
        event_type: "payee_added",
        event_description: `Payee added: "${name.trim()}" (${type})`,
        event_data: { payee_name: name.trim(), payee_type: type },
        actor_id: user?.id ?? null,
      });
    },
    onSuccess: () => {
      toast({ title: "Payee added" });
      setAddingPayee(false);
      setNewPayeeName("");
      setNewPayeeType("insured");
      setNewPayeeEmail("");
      qc.invalidateQueries({ queryKey: ["review-check-detail", checkId] });
    },
    onError: (err) => {
      toast({ title: "We couldn't add the payee. Try again.", description: err.message, variant: "destructive" });
    },
  });

  const mergePayees = useMutation({
    mutationFn: async () => {
      if (mergeSelection.length < 2) throw new Error("Pick at least 2 payees to combine.");
      if (!user?.id) throw new Error("You're signed out. Sign in again to continue.");

      const sorted = [...mergeSelection].sort((a, b) => {
        const pa = payees.find((p) => p.id === a);
        const pb = payees.find((p) => p.id === b);
        const aActive = pa && pa.endorsement_status !== "pending" ? 0 : 1;
        const bActive = pb && pb.endorsement_status !== "pending" ? 0 : 1;
        return aActive - bActive;
      });

      const targetId = sorted[0];
      const sourceIds = sorted.slice(1);

      const mergeable = sourceIds.filter((id) => {
        const p = payees.find((py) => py.id === id);
        return p?.endorsement_status === "pending";
      });

      if (mergeable.length === 0) {
        throw new Error("These payees can't be combined because they have already started signing.");
      }

      const mergeOps = mergeable.map((sourceId) => ({
        source_payee_id: sourceId,
        target_payee_id: targetId,
        merged_name: mergedName || null,
      }));

      const { error } = await supabase.rpc("submit_check_review_decision_safe", {
        p_check_id: checkId,
        p_reviewer_id: user.id,
        p_deposit_path: "merge_only",
        p_reviewer_notes: `Merged ${mergeable.length} duplicate payee(s)`,
        p_merge_payees: mergeOps,
        p_field_changes: [],
      });
      if (error) throw error;
    },
    onSuccess: () => {
      toast({ title: "Payees merged" });
      setMergeMode(false);
      setMergeSelection([]);
      setMergedName("");
      qc.invalidateQueries({ queryKey: ["review-check-detail", checkId] });
    },
    onError: (err) => {
      toast({ title: "We couldn't combine the payees. Try again.", description: err.message, variant: "destructive" });
    },
  });

  const toggleMergeSelection = (id: string) => {
    setMergeSelection((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <h4 className="text-xs font-medium text-muted-foreground tracking-wider">
          Payee Reconciliation
        </h4>
        <div className="flex gap-1">
          <Button
            size="sm"
            variant="ghost"
            className="h-6 text-[10px]"
            onClick={() => setAddingPayee(!addingPayee)}
          >
            <Plus className="h-3 w-3 mr-1" />Add
          </Button>
          {payees.length >= 2 && (
            <Button
              size="sm"
              variant={mergeMode ? "default" : "ghost"}
              className="h-6 text-[10px]"
              onClick={() => { setMergeMode(!mergeMode); setMergeSelection([]); setMergedName(""); }}
            >
              <Merge className="h-3 w-3 mr-1" />
              {mergeMode ? "Cancel" : "Merge"}
            </Button>
          )}
        </div>
      </div>

      {addingPayee && (
        <Card className="p-2.5 border-primary/30 bg-primary/5 space-y-2">
          <Input
            value={newPayeeName}
            onChange={(e) => setNewPayeeName(e.target.value)}
            placeholder="Payee name"
            className="h-7 text-xs"
          />
          <Input
            type="email"
            value={newPayeeEmail}
            onChange={(e) => setNewPayeeEmail(e.target.value)}
            placeholder="Payee email (for the signing request)"
            className="h-7 text-xs"
          />
          <Select value={newPayeeType} onValueChange={setNewPayeeType}>
            <SelectTrigger className="h-7 text-xs"><SelectValue /></SelectTrigger>
            <SelectContent>
              {PAYEE_TYPES.map((t) => (
                <SelectItem key={t} value={t} className="text-xs">{t.replace(/_/g, " ")}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <div className="flex gap-1">
            <Button
              size="sm"
              className="flex-1 h-6 text-[10px]"
              disabled={addPayee.isPending || !newPayeeName.trim()}
              onClick={() => addPayee.mutate({ name: newPayeeName, type: newPayeeType, email: newPayeeEmail })}
            >
              <Plus className="h-3 w-3 mr-1" />Add Payee
            </Button>
            <Button size="sm" variant="outline" className="h-6 text-[10px]" onClick={() => { setAddingPayee(false); setNewPayeeName(""); setNewPayeeEmail(""); }}>
              Cancel
            </Button>
          </div>
        </Card>
      )}

      {mergeMode && mergeSelection.length >= 2 && (
        <Card className="p-2.5 border-primary/30 bg-primary/5 space-y-2">
          <p className="text-[10px] text-muted-foreground">
            {mergeSelection.length} payees selected. Payees with active endorsements will be kept as the target.
          </p>
          <Input
            value={mergedName}
            onChange={(e) => setMergedName(e.target.value)}
            placeholder="Merged payee name (optional)"
            className="h-7 text-xs"
          />
          <Button
            size="sm"
            className="w-full h-6 text-[10px]"
            disabled={mergePayees.isPending}
            onClick={() => mergePayees.mutate()}
          >
            <Merge className="h-3 w-3 mr-1" />Merge Selected
          </Button>
        </Card>
      )}

      {payees.length === 0 ? (
        <p className="text-xs text-muted-foreground">No payees detected</p>
      ) : (
        payees.map((payee) => {
          const PayeeIcon = payeeTypeIcons[payee.payee_type] ?? AlertTriangle;
          const isEditing = editingPayee === payee.id;
          const hasActivity = payee.endorsement_status !== "pending";

          return (
            <Card key={payee.id} className="p-2.5">
              {isEditing ? (
                <div className="space-y-2">
                  <Input
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    className="h-7 text-xs"
                    placeholder="Payee name"
                  />
                  <Input
                    type="email"
                    value={editEmail}
                    onChange={(e) => setEditEmail(e.target.value)}
                    className="h-7 text-xs"
                    placeholder="Payee email (for the signing request)"
                  />
                  {/* A saved type that is no longer offered shows the prompt; saving without a pick keeps it. */}
                  <Select value={PAYEE_TYPES.includes(editType) ? editType : ""} onValueChange={setEditType}>
                    <SelectTrigger className="h-7 text-xs"><SelectValue placeholder="Choose a payee type" /></SelectTrigger>
                    <SelectContent>
                      {PAYEE_TYPES.map((t) => (
                        <SelectItem key={t} value={t} className="text-xs">{t.replace(/_/g, " ")}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {hasActivity && (
                    <p className="text-[10px] text-amber-400 flex items-center gap-1">
                      <AlertTriangle className="h-3 w-3" />
                      Endorsement token preserved — only name, type and email updated
                    </p>
                  )}
                  <div className="flex gap-1">
                    <Button
                      size="sm"
                      className="flex-1 h-6 text-[10px]"
                      disabled={updatePayee.isPending}
                      onClick={() => updatePayee.mutate({ payeeId: payee.id, name: editName, type: editType, email: editEmail })}
                    >
                      <Save className="h-3 w-3 mr-1" />Save
                    </Button>
                    <Button size="sm" variant="outline" className="h-6 text-[10px]" onClick={() => setEditingPayee(null)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 min-w-0">
                    {mergeMode && (
                      <Checkbox
                        checked={mergeSelection.includes(payee.id)}
                        onCheckedChange={() => toggleMergeSelection(payee.id)}
                        className="shrink-0"
                      />
                    )}
                    <PayeeIcon className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    <div className="min-w-0">
                      <p className="text-xs font-medium truncate">{displayCase(payee.payee_name)}</p>
                      <p className="text-[10px] text-muted-foreground capitalize">
                        {payee.payee_type.replace(/_/g, " ")}
                        {payee.contact_email && <span className="normal-case"> · {payee.contact_email}</span>}
                        {hasActivity && (
                          <span className="ml-1.5">
                            · <span className={
                              payee.endorsement_status === "signed" ? "text-emerald-400" :
                              payee.endorsement_status === "rejected" ? "text-red-400" :
                              "text-amber-400"
                            }>{payee.endorsement_status}</span>
                          </span>
                        )}
                      </p>
                    </div>
                  </div>
                  {!mergeMode && (
                    <div className="flex gap-0.5 shrink-0">
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-6 w-6 p-0"
                        onClick={() => {
                          setEditingPayee(payee.id);
                          setEditName(payee.payee_name);
                          setEditType(payee.payee_type);
                          setEditEmail(payee.contact_email ?? "");
                        }}
                      >
                        <Edit3 className="h-3 w-3" />
                      </Button>
                      {!hasActivity && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-6 w-6 p-0 text-destructive hover:text-destructive"
                          onClick={() => {
                            if (confirm(`Remove payee "${displayCase(payee.payee_name)}"?`)) {
                              deletePayee.mutate(payee.id);
                            }
                          }}
                        >
                          <Trash2 className="h-3 w-3" />
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </Card>
          );
        })
      )}
    </div>
  );
}
