import { useState, useRef, useEffect } from "react";
import { useQuery, useQueryClient, useMutation } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import {
  PARTNER_CHECK_ENDORSEMENTS,
  PARTNER_CHECK_PAYEES,
  selectOwnerThenPartner,
} from "@/lib/partnerSafeReads";
import { compressCheckImage } from "@/lib/compressCheckImage";
import { CheckImageCropper } from "@/components/checks/CheckImageCropper";
import { endorsementOverrideForNewBackPhoto } from "@/lib/endorsementGuideSave";
import type { EndorsementPhotoGuideBox } from "@/lib/endorsementPhotoGuide";
import { displayCase } from "@/lib/displayCase";
import { getFunctionErrorDetails, getFunctionErrorMessage } from "@/lib/edgeFunctionError";
import { useToast } from "@/hooks/use-toast";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Send, CheckCircle2, Clock, AlertTriangle, XCircle,
  Users, Building2, Shield, FileCheck, Ban, RefreshCw,
  Landmark, PenTool, Eye, ShieldCheck, Loader2, Upload, FileImage,
  Plus, Trash2, MailCheck, MailOpen, MailWarning, MousePointerClick,
} from "lucide-react";
import { DepositImageViewer } from "@/components/checks/DepositImageViewer";
import { InPersonSignatureDialog } from "./InPersonSignatureDialog";

import { format } from "date-fns";
import { CheckStatusTimeline } from "./CheckStatusTimeline";
import { evaluateEndorsementMath } from "@/lib/endorsementCompletion";
import { endorsementEmailStatus, type EndorsementEmailFields } from "@/lib/endorsementEmailStatus";
import {
  FINISH_ENDORSEMENT_ACTION,
  describeFinishEndorsementResult,
  shouldShowFinishEndorsement,
  type FinishEndorsementCheck,
  type FinishEndorsementResult,
} from "@/lib/finishEndorsement";

// Hidden for now (owner 2026-11-18): "Mark All Endorsements Received" gives an error. The tenant marks each payee with
// "Endorsed on Check", which works. The button and its handler stay in the code so it can be switched back on once fixed.
const SHOW_MARK_ALL_ENDORSEMENTS = false;

interface CheckEndorsement extends EndorsementEmailFields {
  id: string;
  check_id: string;
  payee_id?: string | null;
  payee_name: string;
  payee_type: string;
  status: string;
  signature_method: string;
  signed_at: string | null;
  request_sent_at: string | null;
  last_reminder_at: string | null;
  reminder_count: number;
  contact_email: string | null;
  contact_phone: string | null;
  notes: string | null;
  /** SQL 194: the company's own words in this payee's email, resends and automatic reminders. */
  email_message?: string | null;
  loss_draft_task_created: boolean;
  created_at: string;
}

interface CheckPayee {
  id: string;
  payee_name: string;
  payee_type: string | null;
  endorsement_status: string | null;
  endorsed_at: string | null;
  contact_email: string | null;
  contact_phone: string | null;
  created_at: string;
}

const statusConfig: Record<string, { label: string; color: string; icon: typeof CheckCircle2 }> = {
  pending: { label: "Pending", color: "bg-muted text-muted-foreground", icon: Clock },
  sent: { label: "Sent", color: "bg-blue-500/20 text-blue-400", icon: Send },
  signed: { label: "Signed", color: "bg-emerald-500/20 text-emerald-400", icon: CheckCircle2 },
  waived: { label: "Endorsed", color: "bg-emerald-500/20 text-emerald-400", icon: ShieldCheck },
  manual_required: { label: "Manual Required", color: "bg-orange-500/20 text-orange-400", icon: AlertTriangle },
  rejected: { label: "Rejected", color: "bg-destructive/20 text-destructive", icon: XCircle },
  expired: { label: "Expired", color: "bg-muted text-muted-foreground line-through", icon: Ban },
};

const payeeTypeIcons: Record<string, typeof Users> = {
  insured: Users,
  mortgage_company: Building2,
  contractor: Shield,
  public_adjuster: FileCheck,
  other: AlertTriangle,
};

const normalizeName = (value?: string | null) => (value ?? "").trim().toLowerCase();
const normalizeType = (value?: string | null) => (value ?? "other").trim().toLowerCase();

const normalizeEndorsementStatus = (status?: string | null, signedAt?: string | null) => {
  if (signedAt) return "signed";

  const value = (status ?? "").trim().toLowerCase();
  if (["signed", "endorsed", "complete", "completed"].includes(value)) return "signed";
  if (value === "waived") return "waived";
  if (value === "manual_required") return "manual_required";
  if (["declined", "rejected"].includes(value)) return "rejected";
  if (["sent", "requested", "awaiting", "in_progress", "viewed", "opened"].includes(value)) return "sent";
  if (value === "expired") return "expired";
  return "pending";
};

function mergeEndorsementsWithPayees(checkId: string, endorsements: CheckEndorsement[], payees: CheckPayee[]): CheckEndorsement[] {
  if (payees.length === 0) return dedupeByName(endorsements);

  const usedEndorsementIds = new Set<string>();
  const byExactKey = new Map<string, CheckEndorsement[]>();
  const byName = new Map<string, CheckEndorsement[]>();

  for (const endorsement of endorsements) {
    const exactKey = `${normalizeName(endorsement.payee_name)}::${normalizeType(endorsement.payee_type)}`;
    const nameKey = normalizeName(endorsement.payee_name);
    byExactKey.set(exactKey, [...(byExactKey.get(exactKey) ?? []), endorsement]);
    byName.set(nameKey, [...(byName.get(nameKey) ?? []), endorsement]);
  }

  // The payee list is the source of truth for who appears on the check —
  // one row per payee, enriched with its matching endorsement record.
  const merged: CheckEndorsement[] = [];

  payees.forEach((payee) => {
    const exactKey = `${normalizeName(payee.payee_name)}::${normalizeType(payee.payee_type)}`;
    const nameKey = normalizeName(payee.payee_name);

    const match =
      byExactKey.get(exactKey)?.find((row) => !usedEndorsementIds.has(row.id)) ??
      byName.get(nameKey)?.find((row) => !usedEndorsementIds.has(row.id));

    if (match) {
      usedEndorsementIds.add(match.id);
      merged.push({
        ...match,
        payee_id: payee.id,
        payee_name: payee.payee_name,
        payee_type: match.payee_type ?? payee.payee_type ?? "other",
        contact_email: match.contact_email ?? payee.contact_email,
      });
    } else {
      merged.push({
        id: `payee-${payee.id}`,
        check_id: checkId,
        payee_id: payee.id,
        payee_name: payee.payee_name,
        payee_type: payee.payee_type ?? "other",
        status: normalizeEndorsementStatus(payee.endorsement_status, payee.endorsed_at),
        signature_method: "",
        signed_at: payee.endorsed_at,
        request_sent_at: null,
        last_reminder_at: null,
        reminder_count: 0,
        contact_email: payee.contact_email,
        contact_phone: payee.contact_phone,
        notes: null,
        loss_draft_task_created: false,
        created_at: payee.created_at,
      });
    }
  });

  // Orphan endorsements (no payee row) still need to show, but never as a
  // second copy of somebody already listed above.
  for (const endorsement of endorsements) {
    if (!usedEndorsementIds.has(endorsement.id)) {
      merged.push(endorsement);
    }
  }

  return dedupeByName(merged);
}

/** One row per person: dedupe on the normalized name only (ignoring payee
 *  type), preferring resolved rows and real endorsement records. */
function dedupeByName(rows: CheckEndorsement[]): CheckEndorsement[] {
  const rank = (e: CheckEndorsement) => {
    let score = 0;
    if (e.status === "signed" || e.signed_at) score += 100;
    else if (e.status === "waived") score += 80;
    else if (e.status === "sent") score += 40;
    if (!String(e.id).startsWith("payee-")) score += 10;
    if (e.payee_id) score += 5;
    if (e.contact_email) score += 2;
    return score;
  };
  const bestByKey = new Map<string, CheckEndorsement>();
  for (const e of rows) {
    const key = normalizeName(e.payee_name);
    const prev = bestByKey.get(key);
    if (!prev || rank(e) > rank(prev)) {
      bestByKey.set(key, prev ? { ...e, payee_id: e.payee_id ?? prev.payee_id } : e);
    } else if (!prev.payee_id && e.payee_id) {
      bestByKey.set(key, { ...prev, payee_id: e.payee_id });
    }
  }
  return Array.from(bestByKey.values());
}

interface EndorsementChecklistProps {
  checkId: string;
  onRefresh?: () => void;
  readOnly?: boolean;
  /** Partner-mode: hides send-request controls but keeps mark-signed/waive,
   *  performing them as direct DB updates (no staff-only edge function). */
  partnerMode?: boolean;
  /** The viewer's tenant owns the check (CheckCommandCenter's isOwner). Defaults to false, so
   *  the owner-only "Finish endorsement" button stays hidden unless the page says otherwise. */
  isOwner?: boolean;
  /** The check's workflow state, for "Finish endorsement": hidden once the check advanced. */
  checkWorkflow?: FinishEndorsementCheck | null;
}

export function EndorsementChecklist({
  checkId,
  onRefresh,
  readOnly = false,
  partnerMode = false,
  isOwner = false,
  checkWorkflow = null,
}: EndorsementChecklistProps) {

  const qc = useQueryClient();
  const { toast } = useToast();

  const { data: endorsements = [], isLoading } = useQuery({
    queryKey: ["check-endorsements", checkId],
    queryFn: async () => {
        const [{ data: endorsementData, error: endorsementError }, { data: payeeData, error: payeeError }] = await Promise.all([
        selectOwnerThenPartner("check_endorsements", PARTNER_CHECK_ENDORSEMENTS, (from) =>
          from
            .select("*")
            .eq("check_id", checkId)
            .order("created_at", { ascending: true }),
        ),
        selectOwnerThenPartner("check_payees", PARTNER_CHECK_PAYEES, (from) =>
          from
            .select("id, payee_name, payee_type, endorsement_status, endorsed_at, contact_email, contact_phone, created_at")
            .eq("check_id", checkId)
            .order("created_at", { ascending: true }),
        ),
      ]);

      if (endorsementError) throw endorsementError;
      if (payeeError) throw payeeError;

      const rawEndorsements = (endorsementData ?? []) as CheckEndorsement[];

      // Auto-waive duplicate endorsement rows in the DB so the backend stage
      // advance logic (which reads check_endorsements directly) doesn't wait
      // on a duplicate the user already resolved. A duplicate = same
      // normalized payee name (type is ignored — the same person listed as
      // "insured" and "unknown" is still one signer).
      const groups = new Map<string, CheckEndorsement[]>();
      for (const e of rawEndorsements) {
        const key = normalizeName(e.payee_name);
        groups.set(key, [...(groups.get(key) ?? []), e]);
      }
      const duplicatePendingIds: string[] = [];
      for (const rows of groups.values()) {
        if (rows.length < 2) continue;
        const hasResolved = rows.some(
          (r) => r.status === "signed" || r.status === "waived" || !!r.signed_at,
        );
        const rank = (r: CheckEndorsement) => {
          if (r.status === "signed" || r.signed_at) return 3;
          if (r.status === "waived") return 2;
          if (r.status === "sent") return 1;
          return 0;
        };
        const sorted = [...rows].sort((a, b) => {
          const diff = rank(b) - rank(a);
          if (diff !== 0) return diff;
          // Older row wins the "keep" slot so we don't churn IDs on refetch.
          return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
        });
        // Waive every pending/sent duplicate — whether a sibling is resolved
        // or not. Keeping the earliest row prevents dupe emails and dupe
        // signature holds.
        for (const r of sorted.slice(1)) {
          if (r.status === "pending" || r.status === "sent") {
            duplicatePendingIds.push(r.id);
          }
        }
        // Suppress unused warning if strict.
        void hasResolved;
      }
      if (duplicatePendingIds.length > 0) {
        const { error: waiveErr } = await supabase
          .from("check_endorsements")
          .delete()
          .in("id", duplicatePendingIds);
        if (!waiveErr) {
          // Filter them out of the local state immediately
          return mergeEndorsementsWithPayees(
            checkId,
            rawEndorsements.filter(e => !duplicatePendingIds.includes(e.id)),
            (payeeData ?? []) as CheckPayee[],
          );
        }
      }

      return mergeEndorsementsWithPayees(
        checkId,
        rawEndorsements,
        (payeeData ?? []) as CheckPayee[],
      );
    },
  });

  // Look up the assigned contractor's email (if any) for this check's claim,
  // so we can pre-fill a "CC contractor" field on the send form.
  const { data: contractorEmail } = useQuery({
    queryKey: ["check-claim-contractor-email", checkId],
    queryFn: async () => {
      const { data: check } = await supabase
        .from("check_intake_items")
        .select("claim_id")
        .eq("id", checkId)
        .maybeSingle();

      const claimId = check?.claim_id;
      if (!claimId) return { claimId: null, email: "" };

      // Prefer a previously-saved CC on the claim
      const { data: claim } = await supabase
        .from("claims")
        .select("signature_cc_email")
        .eq("id", claimId)
        .maybeSingle();

      return { claimId, email: ((claim as any)?.signature_cc_email as string) ?? "" };
    },
  });


  const { data: checkData } = useQuery({
    queryKey: ["endorsement-checklist-check-images", checkId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("check_intake_items")
        .select("front_image_path, back_image_path, check_number")
        .eq("id", checkId)
        .single();
      if (error) throw error;
      return data;
    },
  });

  const { data: frontImageUrl } = useQuery({
    queryKey: ["endorsement-check-front-img", checkData?.front_image_path],
    enabled: !!checkData?.front_image_path,
    queryFn: async () => {
      const { data } = await supabase.storage
        .from("claim-files")
        .createSignedUrl(checkData!.front_image_path!, 3600);
      return data?.signedUrl ?? null;
    },
  });

  const { data: backImageUrl } = useQuery({
    queryKey: ["endorsement-check-back-img", checkData?.back_image_path],
    enabled: !!checkData?.back_image_path,
    queryFn: async () => {
      const { data } = await supabase.storage
        .from("claim-files")
        .createSignedUrl(checkData!.back_image_path!, 3600);
      return data?.signedUrl ?? null;
    },
  });


  const [forceCompleting, setForceCompleting] = useState(false);
  const [finishingEndorsement, setFinishingEndorsement] = useState(false);


  const allComplete = evaluateEndorsementMath(endorsements).allRequiredSatisfied;

  const pendingCount = endorsements.filter(
    (e) => e.status === "pending" || e.status === "sent",
  ).length;

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["check-endorsements", checkId] });
    qc.invalidateQueries({ queryKey: ["check-endorsements-summary", checkId] });
    qc.invalidateQueries({ queryKey: ["check-detail", checkId] });
    qc.invalidateQueries({ queryKey: ["check-intake-items"] });
    onRefresh?.();
  };

  // ---- Payee management (merged in from the old separate "Payees" tab) ----
  const [addingPayee, setAddingPayee] = useState(false);
  const [newPayeeName, setNewPayeeName] = useState("");
  const [newPayeeType, setNewPayeeType] = useState("insured");
  const [newPayeeEmail, setNewPayeeEmail] = useState("");
  const [savingPayee, setSavingPayee] = useState(false);

  const addPayee = async () => {
    const name = newPayeeName.trim();
    if (!name) return;
    setSavingPayee(true);
    try {
      const { error } = await supabase.from("check_payees").insert({
        check_id: checkId,
        payee_name: name,
        payee_type: newPayeeType,
        contact_email: newPayeeEmail.trim() || null,
        endorsement_token: crypto.randomUUID(),
        endorsement_token_expires_at: new Date(Date.now() + 30 * 86400000).toISOString(),
      } as any);
      if (error) throw error;
      toast({ title: "Payee added" });
      setNewPayeeName("");
      setNewPayeeEmail("");
      setNewPayeeType("insured");
      setAddingPayee(false);
      refresh();
    } catch (e: unknown) {
      toast({
        title: "We couldn't add the payee. Try again.",
        description: e instanceof Error ? e.message : "Something went wrong.",
        variant: "destructive",
      });
    } finally {
      setSavingPayee(false);
    }
  };

  const removePayee = async (row: CheckEndorsement) => {
    try {
      if (row.payee_id) {
        await supabase.from("check_endorsement_events").delete().eq("payee_id", row.payee_id);
        await supabase.from("check_endorsements").delete().eq("payee_id", row.payee_id);
        const { error } = await supabase.from("check_payees").delete().eq("id", row.payee_id);
        if (error) throw error;
      }
      if (!String(row.id).startsWith("payee-")) {
        await (supabase.from("check_endorsement_events") as any).delete().eq("endorsement_id", row.id);
        await (supabase.from("check_endorsements") as any).delete().eq("id", row.id);
      }
      toast({ title: `${displayCase(row.payee_name)} removed` });
      refresh();
    } catch (e: unknown) {
      toast({
        title: "We couldn't remove the payee. Try again.",
        description: e instanceof Error ? e.message : "Something went wrong.",
        variant: "destructive",
      });
    }
  };

  const forceCompleteAll = async () => {
    setForceCompleting(true);
    try {
      const { data: session } = await supabase.auth.getSession();
      if (!session.session?.access_token) throw new Error("You're signed out. Sign in again to continue.");

      const { error } = await supabase.functions.invoke("check-endorsement", {
        body: { action: "force_complete_endorsements", checkId, check_id: checkId },
        headers: { Authorization: `Bearer ${session.session.access_token}` },
      });
      if (error) throw new Error(await getFunctionErrorMessage(error, "We couldn't mark the signatures as received."));

      toast({
        title: "Endorsements marked as complete",
        description: "Required endorsements were re-evaluated through the same completion path as signing.",
      });

      refresh();
    } catch (e: unknown) {
      console.error("Force complete endorsements failed:", e);
      toast({
        title: "We couldn't mark the signatures as complete. Try again.",
        description: e instanceof Error ? e.message : "Something went wrong.",
        variant: "destructive",
      });
    } finally {
      setForceCompleting(false);
    }
  };

  // "Finish endorsement" (owner 2026-11-24): every signature is in but the endorsed back image
  // was not made when the last payee signed, so the check never advanced. Re-runs the server's
  // completion path (composite the back, then advance to ready) through the authenticated
  // check-endorsement action finalize_existing_endorsements.
  const showFinishEndorsement = shouldShowFinishEndorsement({
    isOwner,
    readOnly,
    partnerMode,
    endorsements,
    check: checkWorkflow,
  });

  const finishEndorsement = async () => {
    setFinishingEndorsement(true);
    try {
      const { data: session } = await supabase.auth.getSession();
      if (!session.session?.access_token) throw new Error("You're signed out. Sign in again to continue.");

      const { data, error } = await supabase.functions.invoke("check-endorsement", {
        body: { action: FINISH_ENDORSEMENT_ACTION, checkId },
        headers: { Authorization: `Bearer ${session.session.access_token}` },
      });

      let result = (data ?? null) as FinishEndorsementResult | null;
      if (error) {
        const details = await getFunctionErrorDetails(error, "We couldn't finish the signatures.");
        const payload = details.payload;
        result = payload && typeof payload === "object"
          ? (payload as FinishEndorsementResult)
          : { ok: false, error: details.message };
      }

      const outcome = describeFinishEndorsementResult(result);
      toast({
        title: outcome.advanced ? outcome.message : outcome.title,
        description: outcome.advanced ? undefined : outcome.message,
        variant: outcome.advanced ? undefined : "destructive",
      });
    } catch (e: unknown) {
      console.error("Finish endorsement failed:", e);
      toast({
        title: "We couldn't finish the signatures. Try again.",
        description: e instanceof Error ? e.message : "Something went wrong.",
        variant: "destructive",
      });
    } finally {
      setFinishingEndorsement(false);
      refresh();
    }
  };

  if (isLoading) {
    return <div className="p-4 text-sm text-muted-foreground">Loading endorsements...</div>;
  }

  const addPayeeBlock = readOnly ? null : (
    addingPayee ? (
      <Card className="p-3 space-y-2 border-dashed border-primary/50">
        <Input
          placeholder="Payee name"
          value={newPayeeName}
          onChange={(e) => setNewPayeeName(e.target.value)}
          className="h-8 text-sm"
          autoFocus
        />
        <Input
          placeholder="Email (optional)"
          value={newPayeeEmail}
          onChange={(e) => setNewPayeeEmail(e.target.value)}
          className="h-8 text-xs"
        />
        <Select value={newPayeeType} onValueChange={setNewPayeeType}>
          <SelectTrigger className="h-8 text-xs"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="insured">Insured</SelectItem>
            <SelectItem value="mortgage_company">Mortgage Company</SelectItem>
            <SelectItem value="contractor">Contractor</SelectItem>
            <SelectItem value="public_adjuster">Public Adjuster</SelectItem>
            <SelectItem value="other">Other</SelectItem>
          </SelectContent>
        </Select>
        <div className="flex gap-1">
          <Button size="sm" className="flex-1 text-xs h-7" onClick={addPayee} disabled={savingPayee || !newPayeeName.trim()}>
            <Plus className="h-3 w-3 mr-1" />Add
          </Button>
          <Button size="sm" variant="ghost" className="text-xs h-7" onClick={() => setAddingPayee(false)}>Cancel</Button>
        </div>
      </Card>
    ) : (
      <Button size="sm" variant="outline" className="w-full text-xs" onClick={() => setAddingPayee(true)}>
        <Plus className="h-3 w-3 mr-1" />Add Payee
      </Button>
    )
  );

  if (endorsements.length === 0) {
    return (
      <div className="space-y-3">
        <div className="p-4 text-center text-sm text-muted-foreground">
          <PenTool className="h-8 w-8 mx-auto mb-2 opacity-30" />
          No payees on this check yet
        </div>
        {addPayeeBlock}
      </div>
    );
  }

  return (
    <>
    <div className="space-y-3">

      {/* Workflow timeline + 24h stale alert */}
      <CheckStatusTimeline checkId={checkId} />

      {/* Status summary */}
      <div className="flex items-center justify-between px-1">
        <div className="flex items-center gap-2">
          <PenTool className="h-4 w-4 text-primary" />
          <span className="text-sm font-semibold">Payees on this Check ({endorsements.length})</span>
        </div>
        {allComplete ? (
          <Badge className="bg-emerald-500/20 text-emerald-400 text-[10px]">
            <CheckCircle2 className="h-3 w-3 mr-1" />All Complete
          </Badge>
        ) : (
          <Badge className="bg-amber-500/20 text-amber-400 text-[10px]">
            <Clock className="h-3 w-3 mr-1" />{pendingCount} Pending
          </Badge>
        )}
        {/* View Check Images buttons removed — use the "View Check Images"
            button at the top of the check file instead. */}
      </div>


      {showFinishEndorsement && (
        <div className="px-1 space-y-1.5">
          <p className="text-[10px] text-muted-foreground">
            Every payee has signed. If the check did not move to Ready for Deposit, finish the endorsement here.
          </p>
          <Button
            size="sm"
            variant="outline"
            className="w-full text-xs h-8 border-emerald-500/30 text-emerald-400 hover:bg-emerald-500/10"
            onClick={finishEndorsement}
            disabled={finishingEndorsement}
          >
            {finishingEndorsement ? (
              <Loader2 className="h-3 w-3 mr-1.5 animate-spin" />
            ) : (
              <FileCheck className="h-3 w-3 mr-1.5" />
            )}
            {finishingEndorsement ? "Finishing endorsement..." : "Finish endorsement"}
          </Button>
        </div>
      )}

      {!allComplete && !readOnly && !partnerMode && (
        <div className="px-1 space-y-2">
          <div className="text-[10px] text-amber-400 bg-amber-500/10 border border-amber-500/20 rounded-md px-2.5 py-1.5 flex items-center gap-1.5">
            <AlertTriangle className="h-3 w-3 shrink-0" />
            Deposit blocked until all required endorsements are completed
          </div>

          {SHOW_MARK_ALL_ENDORSEMENTS && (
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button
                size="sm"
                variant="outline"
                className="w-full text-xs h-8 border-muted-foreground/30 text-muted-foreground hover:text-primary hover:border-primary"
                disabled={forceCompleting}
              >
                {forceCompleting ? (
                  <Loader2 className="h-3 w-3 mr-1.5 animate-spin" />
                ) : (
                  <CheckCircle2 className="h-3 w-3 mr-1.5" />
                )}
                Mark All Endorsements Received
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Force Complete Endorsements</AlertDialogTitle>
                <AlertDialogDescription>
                  Are you sure all endorsements have been received? This will mark {pendingCount} pending endorsement(s) as signed. This action will be logged and cannot be undone.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction onClick={forceCompleteAll}>
                  Confirm
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
          )}
        </div>
      )}

      {endorsements.map((endorsement) => (
        <EndorsementCard
          key={endorsement.id}
          endorsement={endorsement}
          onRefresh={refresh}
          readOnly={readOnly}
          partnerMode={partnerMode}
          defaultContractorCc={contractorEmail?.email ?? ""}
          claimId={contractorEmail?.claimId ?? null}
          onRemove={() => removePayee(endorsement)}
        />
      ))}

      {addPayeeBlock}

    </div>

    </>
  );
}



function EndorsementCard({
  endorsement,
  onRefresh,
  readOnly = false,
  partnerMode = false,
  defaultContractorCc = "",
  claimId = null,
  onRemove,
}: {
  endorsement: CheckEndorsement;
  onRefresh: () => void;
  readOnly?: boolean;
  partnerMode?: boolean;
  defaultContractorCc?: string;
  claimId?: string | null;
  onRemove?: () => void;
}) {

  const { toast } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [email, setEmail] = useState(endorsement.contact_email ?? "");
  // SMS removed from endorsements
  const [ccContractor, setCcContractor] = useState(defaultContractorCc);
  const [includeCc, setIncludeCc] = useState(Boolean(defaultContractorCc));

  // Sync state if defaultContractorCc changes (e.g. after first send)
  useEffect(() => {
    if (defaultContractorCc && !ccContractor) {
      setCcContractor(defaultContractorCc);
      setIncludeCc(true);
    }
  }, [defaultContractorCc]);
  const [sending, setSending] = useState(false);
  // Owner 2026-12-14: the email can be edited and resent sooner than the next automatic reminder.
  const savedMessage = endorsement.email_message ?? "";
  const [editingMessage, setEditingMessage] = useState(false);
  const [message, setMessage] = useState(savedMessage);
  useEffect(() => {
    if (!editingMessage) setMessage(endorsement.email_message ?? "");
  }, [endorsement.email_message, editingMessage]);
  const MESSAGE_MAX = 2000;
  const [markingInternal, setMarkingInternal] = useState(false);
  const [uploading, setUploading] = useState(false);
  // The back photo goes through the crop screen first, so its endorsement area lines up with the guide box every time.
  const [pendingBackCrop, setPendingBackCrop] = useState<File | null>(null);
  const [inPersonOpen, setInPersonOpen] = useState(false);



  const config = statusConfig[endorsement.status] ?? statusConfig.pending;
  const StatusIcon = config.icon;
  const PayeeIcon = payeeTypeIcons[endorsement.payee_type] ?? AlertTriangle;

  const isMortgage = endorsement.payee_type === "mortgage_company";
  const isSynthetic = endorsement.id.startsWith("payee-");
  const emailStatus = endorsementEmailStatus(endorsement);
  // Any tenant (including shared partners) may send or resend a pending endorsement request.
  const canSendRequest = !readOnly && !isMortgage &&
    endorsement.status !== "signed" &&
    endorsement.status !== "waived" &&
    endorsement.status !== "rejected";
  const canMarkInternal = !readOnly && !partnerMode && endorsement.status !== "signed" && endorsement.status !== "waived";
  const isResend = endorsement.request_sent_at != null;


  const sendRequest = async () => {
    setSending(true);
    try {
      const { data: session } = await supabase.auth.getSession();
      if (!session.session?.access_token) throw new Error("You're signed out. Sign in again to continue.");

      const ccEmail = includeCc ? ccContractor.trim() : "";
      const { error } = await supabase.functions.invoke("check-endorsement", {
        body: {
          action: "send_endorsement_request",
          endorsementId: endorsement.id.startsWith("payee-") ? undefined : endorsement.id,
          payeeId: endorsement.id.startsWith("payee-") ? endorsement.id.replace("payee-", "") : undefined,
          method: "email",
          email: email || undefined,
          cc: ccEmail ? [ccEmail] : undefined,
          // Only an edited message is sent (empty clears it); otherwise the saved one is used.
          message: editingMessage ? message.trim() : undefined,
        },
        headers: { Authorization: `Bearer ${session.session.access_token}` },
      });

      if (error) throw new Error(await getFunctionErrorMessage(error, "We couldn't send the signing request."));
      // Remember CC email on the claim so we don't re-enter it next time
      if (ccEmail && claimId) {
        await supabase
          .from("claims")
          .update({ signature_cc_email: ccEmail } as any)
          .eq("id", claimId);
      }

      toast({ title: `Endorsement request ${isResend ? "resent" : "sent"} via email` });
      setEditingMessage(false);
      onRefresh();

    } catch (e: unknown) {
      toast({
        title: "We couldn't send the signing request. Try again.",
        description: e instanceof Error ? e.message : "Something went wrong.",
        variant: "destructive",
      });
    } finally {
      setSending(false);
    }
  };

  const markInternalSigned = async () => {
    setMarkingInternal(true);
    try {
      {
        const { data: session } = await supabase.auth.getSession();
        if (!session.session?.access_token) throw new Error("You're signed out. Sign in again to continue.");
        const { error } = await supabase.functions.invoke("check-endorsement", {
          body: { 
            action: "mark_internal_signed", 
            endorsementId: endorsement.id.startsWith("payee-") ? undefined : endorsement.id,
            payeeId: endorsement.id.startsWith("payee-") ? endorsement.id.replace("payee-", "") : undefined
          },
          headers: { Authorization: `Bearer ${session.session.access_token}` },
        });
        if (error) throw new Error(error.message);
      }
      toast({ title: `${displayCase(endorsement.payee_name)} marked as endorsed` });
      onRefresh();
    } catch (e: unknown) {
      toast({
        title: "We couldn't mark this payee as signed. Try again.",
        description: e instanceof Error ? e.message : "Something went wrong.",
        variant: "destructive",
      });
    } finally {
      setMarkingInternal(false);
    }
  };

  const waiveEndorsement = async () => {
    try {
      {
        const { data: session } = await supabase.auth.getSession();
        if (!session.session?.access_token) throw new Error("You're signed out. Sign in again to continue.");
        const { error } = await supabase.functions.invoke("check-endorsement", {
          body: { 
            action: "waive_endorsement", 
            endorsementId: endorsement.id.startsWith("payee-") ? undefined : endorsement.id,
            payeeId: endorsement.id.startsWith("payee-") ? endorsement.id.replace("payee-", "") : undefined
          },
          headers: { Authorization: `Bearer ${session.session.access_token}` },
        });
        if (error) throw new Error(error.message);
      }
      toast({ title: `${displayCase(endorsement.payee_name)} marked endorsed on the check` });
      onRefresh();
    } catch (e: unknown) {
      toast({
        title: "We couldn't mark this payee as endorsed. Try again.",
        description: e instanceof Error ? e.message : "Something went wrong.",
        variant: "destructive",
      });
    }
  };


  const handleBackImageUpload = async (file: File, placement?: { endorsementBox: EndorsementPhotoGuideBox }) => {
    setUploading(true);
    try {
      // Where the person put the endorsement box on the crop screen; the stamp follows it.
      const movedOverride = await endorsementOverrideForNewBackPhoto(endorsement.check_id, placement);
      const compressed = await compressCheckImage(file);
      const ext = (compressed.name.split(".").pop() || "jpg").toLowerCase();
      const newPath = `checks/${endorsement.check_id}/back-${Date.now()}.${ext}`;

      const { error: uploadErr } = await supabase.storage
        .from("claim-files")
        .upload(newPath, compressed, {
          cacheControl: "31536000",
          upsert: false,
          contentType: compressed.type || "image/jpeg",
        });

      if (uploadErr) throw uploadErr;

      const { error: updateErr } = await supabase
        .from("check_intake_items")
        .update({
          // The returned mortgage-endorsed image is now the canonical base.
          // Clear every artifact derived from the prior back image so the
          // adjuster/deposit flow cannot silently reuse the stale upload.
          back_image_path: newPath,
          back_image_original_path: newPath,
          back_image_deposit_path: null,
          endorsement_render_status: "idle",
          endorsement_render_meta: null,
          ...(movedOverride ? { endorsement_override: { ...movedOverride } } : {}),
        })
        .eq("id", endorsement.check_id);

      if (updateErr) throw updateErr;

      // Track re-upload event
      const { data: session } = await supabase.auth.getSession();
      await supabase.from("check_audit_log").insert({
        check_id: endorsement.check_id,
        event_type: "back_image_reuploaded",
        actor_id: session.session?.user?.id ?? null,
        event_description: "Endorsed back of check uploaded from Endorsement Checklist",
        event_data: { new_path: newPath },
      });

      toast({
        title: "Back image uploaded",
        description: "The check's back image has been updated successfully.",
      });
      onRefresh();
    } catch (e: any) {
      toast({
        title: "We couldn't upload the back of the check. Try again.",
        description: e.message,
        variant: "destructive",
      });
    } finally {
      setUploading(false);
    }
  };

  return (
    <Card className="p-3 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <PayeeIcon className="h-4 w-4 text-muted-foreground shrink-0" />
          <span className="font-medium text-sm truncate">{displayCase(endorsement.payee_name)}</span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <Badge className={`text-[10px] ${config.color}`}>
            <StatusIcon className="h-3 w-3 mr-1" />
            {config.label}
          </Badge>
          {!readOnly && onRemove && (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-6 w-6 text-muted-foreground hover:text-destructive"
                  aria-label={`Remove ${displayCase(endorsement.payee_name)}`}
                >
                  <Trash2 className="h-3 w-3" />
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Remove {displayCase(endorsement.payee_name)}?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This removes the payee from this check along with any endorsement record for them. This cannot be undone.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction onClick={onRemove}>Remove Payee</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
        </div>
      </div>

      <p className="text-xs text-muted-foreground capitalize">
        {endorsement.payee_type.replace(/_/g, " ")}
        {endorsement.signature_method && endorsement.signature_method !== "portal" && (
          <span className="ml-1 text-[10px]">
            · {endorsement.signature_method}
          </span>
        )}
      </p>

      {/* Email on file (read-only summary; editable in the send box below) */}
      {endorsement.contact_email && (
        <p className="text-[11px] text-muted-foreground truncate">{endorsement.contact_email}</p>
      )}

      {/* Mortgage payee → loss draft routing */}
      {isMortgage && (
        <div className="space-y-2">
          <div className="text-[10px] text-blue-400 bg-blue-500/10 border border-blue-500/20 rounded px-2 py-1 flex items-center gap-1">
            <Landmark className="h-3 w-3 shrink-0" />
            Routed to Loss Draft workflow — requires manual endorsement
          </div>
          {!readOnly && !partnerMode && (
            <div className="pt-0.5">
              <CheckImageCropper
                open={!!pendingBackCrop}
                file={pendingBackCrop}
                title="Crop back of check"
                side="back"
                movableEndorsementGuide
                onCancel={() => setPendingBackCrop(null)}
                onConfirm={(cropped, placement) => { setPendingBackCrop(null); handleBackImageUpload(cropped, placement); }}
              />
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*,.pdf"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  // PDFs cannot be cropped; photos go through the crop screen and its endorsement guide.
                  if (f && f.type === "application/pdf") handleBackImageUpload(f);
                  else if (f) setPendingBackCrop(f);
                  e.target.value = "";
                }}
              />
              <Button
                size="sm"
                variant="outline"
                className="w-full text-[10px] h-7 border-blue-500/30 text-blue-400 hover:text-blue-300 hover:bg-blue-500/5"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
              >
                {uploading ? (
                  <RefreshCw className="h-3 w-3 mr-1.5 animate-spin" />
                ) : (
                  <Upload className="h-3 w-3 mr-1.5" />
                )}
                {uploading ? "Uploading..." : "Upload Back of Check"}
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Signed info */}
      {endorsement.signed_at && (
        <p className="text-[10px] text-emerald-400">
          ✓ Signed {format(new Date(endorsement.signed_at), "MMM d, yyyy h:mm a")}
        </p>
      )}

      {/* Request sent info */}
      {endorsement.request_sent_at && endorsement.status !== "signed" && (
        <p className="text-[10px] text-muted-foreground">
          Last sent {format(new Date(endorsement.request_sent_at), "MMM d h:mm a")}
          {endorsement.reminder_count > 0 && ` · ${endorsement.reminder_count} reminder(s)`}
        </p>
      )}

      {/* Email delivery and link opened (SQL 170), email opened and clicked (SQL 172). Absent columns: nothing more than the line above. */}
      {emailStatus.tracked && (emailStatus.delivery || emailStatus.linkOpenedAt || emailStatus.emailOpenedAt || emailStatus.emailClickedAt) && (
        <div data-endorsement-email-status="" className="space-y-0.5 text-[10px]">
          {emailStatus.delivery === "bounced" && endorsement.status !== "signed" && (
            <p className="flex items-start gap-1 text-red-400">
              <MailWarning className="mt-px h-3 w-3 shrink-0" />
              <span>
                Bounced{emailStatus.bounceReason ? ` — ${emailStatus.bounceReason}` : ""}. Check the email address and resend.
              </span>
            </p>
          )}
          {emailStatus.delivery === "complained" && endorsement.status !== "signed" && (
            <p className="flex items-center gap-1 text-amber-400">
              <MailWarning className="h-3 w-3 shrink-0" />
              Marked as spam by the recipient
            </p>
          )}
          {emailStatus.delivery === "delivered" && emailStatus.deliveredAt && endorsement.status !== "signed" && (
            <p className="flex items-center gap-1 text-muted-foreground">
              <MailCheck className="h-3 w-3 shrink-0 text-emerald-400" />
              Delivered {format(new Date(emailStatus.deliveredAt), "MMM d h:mm a")}
            </p>
          )}
          {emailStatus.delivery === "pending" && endorsement.status !== "signed" && (
            <p className="flex items-center gap-1 text-muted-foreground">
              <Clock className="h-3 w-3 shrink-0" />
              Delivery pending
            </p>
          )}
          {emailStatus.emailOpenedAt && endorsement.status !== "signed" && (
            <p className="flex items-center gap-1 text-muted-foreground" title="Reported by the email provider. Some mail apps open emails automatically, so this can show before the payee reads it.">
              <MailOpen className="h-3 w-3 shrink-0 text-sky-400" />
              Email opened {format(new Date(emailStatus.emailOpenedAt), "MMM d h:mm a")}
              {emailStatus.emailOpenCount > 1 && ` (${emailStatus.emailOpenCount}×)`}
            </p>
          )}
          {emailStatus.emailClickedAt && endorsement.status !== "signed" && (
            <p className="flex items-center gap-1 text-muted-foreground">
              <MousePointerClick className="h-3 w-3 shrink-0 text-violet-400" />
              Email link clicked {format(new Date(emailStatus.emailClickedAt), "MMM d h:mm a")}
              {emailStatus.emailClickCount > 1 && ` (${emailStatus.emailClickCount}×)`}
            </p>
          )}
          {emailStatus.linkOpenedAt && (
            <p className="flex items-center gap-1 text-muted-foreground">
              <MousePointerClick className="h-3 w-3 shrink-0 text-blue-400" />
              Link opened {format(new Date(emailStatus.linkOpenedAt), "MMM d h:mm a")}
              {emailStatus.linkOpenCount > 1 && ` (${emailStatus.linkOpenCount}×)`}
            </p>
          )}
        </div>
      )}

      {isSynthetic && (
        <p className="text-[10px] text-muted-foreground">
          Showing from payee record while endorsement tracking sync catches up
        </p>
      )}

      {/* Send/resend controls for non-mortgage payees */}
      {canSendRequest && (
        <div className="space-y-2 pt-1">
          <Input
            placeholder="Email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="h-8 text-xs"
          />
          {/* CC contractor on the endorsement email so they can follow up with the client */}
          <div className="space-y-1 rounded-md border border-muted-foreground/20 bg-muted/30 p-2">
            <label className="flex items-center gap-2 text-[11px] font-medium text-muted-foreground cursor-pointer">
              <input
                type="checkbox"
                checked={includeCc}
                onChange={(e) => setIncludeCc(e.target.checked)}
                className="h-3 w-3"
              />
              <Shield className="h-3 w-3" />
              CC contractor on email
            </label>
            {includeCc && (
              <Input
                placeholder="contractor@example.com"
                value={ccContractor}
                onChange={(e) => {
                  const val = e.target.value;
                  setCcContractor(val);
                  // Auto-save as the user types so it's not lost
                  if (claimId && val.includes("@")) {
                    supabase
                      .from("claims")
                      .update({ signature_cc_email: val } as any)
                      .eq("id", claimId)
                      .then(({ error }) => {
                        if (error) console.error("Error saving CC email:", error);
                      });
                  }
                }}
                className="h-7 text-xs"
              />
            )}
          </div>
          {/* The company's own words in the email (saved for resends and the automatic reminders). */}
          {editingMessage ? (
            <div className="space-y-1">
              <Textarea
                value={message}
                onChange={(e) => setMessage(e.target.value.slice(0, MESSAGE_MAX))}
                placeholder="Add a message to this payee (optional). It goes in this email and the automatic reminders."
                className="min-h-[72px] text-xs"
                aria-label="Message in the endorsement email"
              />
              <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                <span>{message.length}/{MESSAGE_MAX}</span>
                <button
                  type="button"
                  className="underline"
                  onClick={() => { setEditingMessage(false); setMessage(savedMessage); }}
                >
                  Cancel edit
                </button>
              </div>
            </div>
          ) : (
            <div className="flex items-start justify-between gap-2 text-[10px] text-muted-foreground">
              <span className="min-w-0 break-words">
                {savedMessage ? <>Message: “{savedMessage}”</> : "No custom message"}
              </span>
              <button type="button" className="shrink-0 underline" onClick={() => setEditingMessage(true)}>
                {savedMessage ? "Edit message" : "Add message"}
              </button>
            </div>
          )}
          {isResend && (
            <p className="text-[10px] text-muted-foreground">
              A few reminders go out automatically until they sign. Resend now to send one sooner.
            </p>
          )}
          <div className="flex gap-1">
            <Button
              size="sm"
              variant="outline"
              className="w-full text-xs h-7"
              disabled={sending || !email}
              onClick={() => sendRequest()}
            >
              {sending ? <RefreshCw className="h-3 w-3 mr-1 animate-spin" /> : <Send className="h-3 w-3 mr-1" />}
              {isResend ? "Resend Endorsement Request" : "Send Endorsement Request"}
            </Button>
          </div>

        </div>
      )}

      {/* Sign in Person — for insured, contractor, and public adjuster payees.
          Mortgage companies must sign via their own remote workflow. */}
      {!readOnly && (endorsement.payee_type === "insured" || endorsement.payee_type === "contractor" || endorsement.payee_type === "public_adjuster") && endorsement.status !== "signed" && endorsement.status !== "waived" && (
        <Button
          size="sm"
          variant="default"
          className="w-full text-xs h-7 mt-1"
          onClick={() => setInPersonOpen(true)}
        >
          <PenTool className="h-3 w-3 mr-1" />
          Sign in Person
        </Button>
      )}

      {/* Staff action buttons */}
      {canMarkInternal && (

        <>

          <div className="flex gap-1 pt-1">
            <Button
              size="sm"
              variant="outline"
              className="flex-1 text-xs h-7 text-emerald-400 hover:text-emerald-300"
              onClick={waiveEndorsement}
            >
              <CheckCircle2 className="h-3 w-3 mr-1" />
              Endorsed on Check
            </Button>
          </div>

        </>
      )}

      <InPersonSignatureDialog
        open={inPersonOpen}
        onOpenChange={setInPersonOpen}
        endorsementId={isSynthetic ? undefined : endorsement.id}
        payeeId={isSynthetic ? endorsement.id.replace("payee-", "") : undefined}
        payeeName={endorsement.payee_name}
        onComplete={onRefresh}
      />
    </Card>
  );
}

