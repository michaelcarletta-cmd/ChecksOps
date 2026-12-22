import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { useToast } from "@/hooks/use-toast";
import { FileText, Link2, CheckCircle2, AlertCircle, Pencil, DollarSign } from "lucide-react";
import { ClaimSettlementEditor } from "./ClaimSettlementEditor";
import { getDepositLabel } from "@/lib/depositLabel";
import { fundsReceivedFromScopedIntakeRows } from "@/lib/claimLedgerSync";
import { claimLedgerExpected, claimLedgerRemaining } from "@/lib/claimLedgerTotals";
import { claimLedgerInsuranceExpected, claimLedgerReleasedPercent } from "@/lib/claimLedgerTotals";
import { claimLedgerOutstanding } from "@/lib/claimLedgerTotals";
import { outstandingDeductibleKey, outstandingShowDeductible, readOutstandingDeductibleChoice } from "@/lib/companyType";
import { useTenantCompanyType } from "@/lib/tenantCompanyType";
import { useTenantFilter } from "@/hooks/useTenantFilter";
import { useAuth } from "@/hooks/useAuth";
import {
  CLAIM_LEDGER_LINK_RPC,
  CLAIM_LEDGER_NOT_LINKED,
  CLAIM_LEDGER_RELINK_RPC,
  CLAIM_NUMBER_SAVE_SELECT,
  claimLedgerCreatedSummary,
  claimLedgerDiscoverySummary,
  claimLedgerLinkOrCreateArgs,
  claimLedgerRelinkArgs,
  claimLedgerRelinkConfirmCopy,
  claimLedgerRelinkedToast,
  claimLedgerRelinkNext,
  claimLedgerRelinkUserMessage,
  claimLedgerRenameWarning,
  claimLedgerUserMessage,
  claimLinkUserMessage,
  planClaimNumberSave,
  planLinkedClaimNumberSave,
  resolveAuthoritativeClaimId,
  type ClaimLedgerLinkAction,
  type ClaimLedgerRelinkAction,
  type ClaimLedgerRelinkResult,
} from "@/lib/checkClaimLinkGuard";
import { runtimeHostname, shouldUseAwsChecksOpsBackendFor } from "@/lib/backendMode";
import { formatIssueDateDisplay } from "@/lib/issueDate";
import { displayCase } from "@/lib/displayCase";

interface Props {
  checkIntakeItemId: string;
  claimId: string | null;
  detectedClaimNumber: string | null;
  readOnly?: boolean;
  onLinked?: (claimId: string) => void;
}

/**
 * Same backend decision as the data client (integrations/supabase/client): the AWS build, or a ChecksOps host with
 * Cognito. Only the AWS API has claim_ledger_relink_check (SQL 167); the legacy backend keeps today's rename.
 */
const usesAwsBackend = () => import.meta.env.MODE === "aws" || shouldUseAwsChecksOpsBackendFor({
  hostname: runtimeHostname(),
  authProvider: String(import.meta.env.VITE_AUTH_PROVIDER || ""),
});

type RelinkRpcClient = {
  rpc: (name: string, args: Record<string, unknown>) => Promise<{
    data: unknown;
    error: { message?: string; code?: string } | null;
  }>;
};

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

const fmt = (n: number) =>
  `$${(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function ClaimLedgerCard({ checkIntakeItemId, claimId, detectedClaimNumber, readOnly = false, onLinked }: Props) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [editing, setEditing] = useState(!claimId && !readOnly);
  const [input, setInput] = useState(detectedClaimNumber ?? "");
  const [saving, setSaving] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [inspectResult, setInspectResult] = useState<any>(null);
  // Outstanding follows the viewer's company, as the Checks "Outstanding" tab does: a public adjuster does
  // not collect the deductible, so it is not outstanding for them. The user's own switch on that tab wins.
  const { user } = useAuth();
  const { tenantId: viewerTenantId } = useTenantFilter();
  const { companyType, isLoading: companyTypeLoading } = useTenantCompanyType(viewerTenantId);
  const storedDeductible = readOutstandingDeductibleChoice(outstandingDeductibleKey(user?.id));
  const includeDeductible = outstandingShowDeductible(storedDeductible, companyType);
  const deductibleChoicePending = companyTypeLoading && storedDeductible !== "1" && storedDeductible !== "0";
  // Linked check Save on the AWS backend: the move the user is asked to confirm, or the rename warning.
  const [relinkPrompt, setRelinkPrompt] = useState<ClaimLedgerRelinkResult | null>(null);
  const [renamePrompt, setRenamePrompt] = useState<ReturnType<typeof claimLedgerRenameWarning>>(null);
  const awsBackend = usesAwsBackend();

  // Read-only mode (partner viewing a shared check): fetch via SECURITY
  // DEFINER RPC that validates access through shared_checks, so partner
  // tenants don't need direct RLS access to claims/claim_settlements.
  const { data: rpcData } = useQuery({
    queryKey: ["claim-ledger-rpc", checkIntakeItemId],
    enabled: readOnly,
    queryFn: async () => {
      const { data, error } = await (supabase as any).rpc("get_check_claim_settlement", {
        p_check_id: checkIntakeItemId,
      });
      if (error) throw error;
      return data as any;
    },
  });

  const { data: liveCheckLink, isFetched: liveLinkFetched } = useQuery({
    queryKey: ["claim-ledger-check-link", checkIntakeItemId],
    enabled: !!checkIntakeItemId && !readOnly,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("check_intake_items")
        .select("id, claim_id")
        .eq("id", checkIntakeItemId)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });

  const linkedClaimId = resolveAuthoritativeClaimId({
    liveCheckClaimId: liveCheckLink?.claim_id ?? null,
    loadedClaimId: null,
    claimIdProp: claimId,
  });

  const { data: ownerClaim } = useQuery({
    queryKey: ["claim-ledger", linkedClaimId],
    enabled: !!linkedClaimId && !readOnly,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("claims")
        .select("id, claim_number, policyholder_name, policyholder_address")
        .eq("id", linkedClaimId!)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });

  const { data: ownerSettlement } = useQuery({
    queryKey: ["claim-ledger-settlement", linkedClaimId],
    enabled: !!linkedClaimId && !readOnly,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("claim_settlements")
        .select("*")
        .eq("claim_id", linkedClaimId!)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });

  const { data: ownerSiblingChecks = [] } = useQuery({
    queryKey: ["claim-ledger-checks", linkedClaimId],
    enabled: !!linkedClaimId && !readOnly,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("check_intake_items")
        .select("id, check_number, amount, carrier_name, issue_date, status, check_stage, created_at")
        .eq("claim_id", linkedClaimId!)
        .order("issue_date", { ascending: false, nullsFirst: false });
      if (error) throw error;
      return data ?? [];
    },
  });

  const claim: any = readOnly ? rpcData?.claim : ownerClaim;
  const settlement: any = readOnly ? rpcData?.settlement : ownerSettlement;
  const siblingChecks: any[] = readOnly ? (rpcData?.sibling_checks ?? []) : ownerSiblingChecks;
  const effectiveClaimId = readOnly ? (rpcData?.claim?.id ?? null) : linkedClaimId;

  const resolveExistingClaimId = () => resolveAuthoritativeClaimId({
    liveCheckClaimId: liveCheckLink?.claim_id ?? null,
    loadedClaimId: claim?.id ?? null,
    claimIdProp: claimId,
  });

  const linkMutation = useMutation({
    mutationFn: async (vars: { claimNumber: string; existingClaimId?: string | null }) => {
      const plan = planClaimNumberSave({
        existingClaimId: vars.existingClaimId ?? null,
        claimNumber: vars.claimNumber,
      });

      if (plan.mode === "update_existing") {
        const { data: existing, error: existingErr } = await supabase
          .from("claims")
          .select(CLAIM_NUMBER_SAVE_SELECT)
          .eq("id", plan.claimId)
          .single();
        if (existingErr) throw existingErr;
        if (!existing?.id) throw new Error(claimLinkUserMessage("missing_claim"));

        const { data: updated, error: updateErr } = await supabase
          .from("claims")
          .update({ claim_number: plan.claimNumber })
          .eq("id", plan.claimId)
          .select(CLAIM_NUMBER_SAVE_SELECT)
          .single();
        if (updateErr) throw updateErr;
        if (!updated?.id || String(updated.id) !== String(plan.claimId)) {
          throw new Error("The claim number didn't save the way we expected. Refresh the page and check it.");
        }

        return {
          created: false,
          updatedExisting: true,
          claimNumber: updated.claim_number,
          claimId: updated.id,
          previousClaimId: plan.claimId,
          policyholderName: updated.policyholder_name,
        };
      }

      throw new Error(CLAIM_LEDGER_NOT_LINKED);
    },
    onSuccess: (res) => {
      if (onLinked) onLinked(res.claimId);
      qc.invalidateQueries({ queryKey: ["intake-check"] });
      qc.invalidateQueries({ queryKey: ["check-detail"] });
      qc.invalidateQueries({ queryKey: ["check-detail", checkIntakeItemId] });
      qc.invalidateQueries({ queryKey: ["claim-ledger"] });
      qc.invalidateQueries({ queryKey: ["claim-ledger-settlement"] });
      qc.invalidateQueries({ queryKey: ["claim-ledger-checks"] });
      qc.invalidateQueries({ queryKey: ["claim-ledger-check-link"] });
      qc.invalidateQueries({ queryKey: ["check-intake-items"] });
      qc.invalidateQueries({ queryKey: ["review-settlement-check"] });
      // Invalidate loss draft queries to ensure the UI updates with the new claim link
      qc.invalidateQueries({ queryKey: ["loss-draft"] });
      qc.invalidateQueries({ queryKey: ["loss-drafts"] });
      
      setEditing(false);
      
      // If a matching claim was found or a new one created, we have a claimId now.
      // We must ensure the UI shows the ledger and the editor can be opened.
      qc.invalidateQueries({ queryKey: ["claim-ledger", res.claimId] });
      qc.invalidateQueries({ queryKey: ["claim-ledger-settlement", res.claimId] });
      qc.invalidateQueries({ queryKey: ["claim-ledger-checks", res.claimId] });
      if (res.previousClaimId && res.previousClaimId !== res.claimId) {
        qc.invalidateQueries({ queryKey: ["claim-ledger-checks", res.previousClaimId] });
      }
      
      // Auto-open editor to allow entering amounts immediately
      setTimeout(() => {
        setEditorOpen(true);
      }, 100);

      toast({
        title: res.updatedExisting
          ? "Claim number updated"
          : res.created
            ? "Claim tracker created"
            : "Linked to claim",
        description: res.updatedExisting
          ? `${res.claimNumber}${res.policyholderName ? ` — ${displayCase(res.policyholderName)}` : ""}`
          : res.created
            ? `Now tracking funds for ${res.claimNumber}. Enter the settlement amounts to monitor releases.`
            : `${res.claimNumber}${res.policyholderName ? ` — ${displayCase(res.policyholderName)}` : ""}`,
      });
    },
    onError: (e: any) => {
      toast({ title: "We couldn't save the claim number. Try again.", description: e.message, variant: "destructive" });
    },
    onSettled: () => setSaving(false),
  });

  const handleLinkedSave = () => {
    const existingClaimId = resolveExistingClaimId();
    if (!existingClaimId) {
      toast({
        title: "We couldn't save the claim number. Try again.",
        description: CLAIM_LEDGER_NOT_LINKED,
        variant: "destructive",
      });
      return;
    }
    let savePlan;
    try {
      savePlan = planLinkedClaimNumberSave({ awsBackend, existingClaimId, claimNumber: input });
    } catch (e) {
      toast({ title: "We couldn't save the claim number. Try again.", description: errorMessage(e), variant: "destructive" });
      return;
    }
    setRelinkPrompt(null);
    setRenamePrompt(null);
    setSaving(true);
    if (savePlan.mode === "relink_inspect") {
      // AWS: does a claim of this tenant already have the corrected number? (claim_ledger_relink_check inspect)
      relinkRpc.mutate({ action: "inspect", claimNumber: savePlan.claimNumber });
      return;
    }
    linkMutation.mutate({ claimNumber: input, existingClaimId });
  };

  /** No claim has the corrected number: today's rename of the current claim. */
  const renameCurrentClaim = () => {
    const existingClaimId = resolveExistingClaimId();
    setRenamePrompt(null);
    if (!existingClaimId) return;
    setSaving(true);
    linkMutation.mutate({ claimNumber: input, existingClaimId });
  };

  const refreshAfterRelink = (newClaimId?: string | null, previousClaimId?: string | null) => {
    for (const key of [
      ["intake-check"], ["check-detail"], ["check-detail", checkIntakeItemId], ["claim-ledger"], ["claim-ledger-settlement"],
      ["claim-ledger-checks"], ["claim-ledger-check-link"], ["check-intake-items"], ["review-settlement-check"],
      ["loss-draft"], ["loss-drafts"], ["signature-requests"],
    ]) {
      qc.invalidateQueries({ queryKey: key });
    }
    for (const id of [newClaimId, previousClaimId]) {
      if (!id) continue;
      qc.invalidateQueries({ queryKey: ["claim-ledger", id] });
      qc.invalidateQueries({ queryKey: ["claim-ledger-settlement", id] });
      qc.invalidateQueries({ queryKey: ["claim-ledger-checks", id] });
    }
  };

  // Correct a linked check's claim number (owner 2026-11-14; SQL 167 through the API). inspect writes nothing; relink
  // moves this check, with its loss draft and signature requests, to the same-tenant claim the number names, before
  // deposit only. Refusals come back as errors whose code is SQL 167's (locked, ambiguous, cross_tenant, ...).
  const relinkRpc = useMutation({
    mutationFn: async (vars: { action: ClaimLedgerRelinkAction; claimNumber: string }) => {
      const args = vars.action === "relink"
        ? claimLedgerRelinkArgs({ checkId: checkIntakeItemId, claimNumber: vars.claimNumber, action: "relink" })
        : claimLedgerRelinkArgs({ checkId: checkIntakeItemId, claimNumber: vars.claimNumber, action: "inspect" });
      const { data, error } = await (supabase as unknown as RelinkRpcClient).rpc(CLAIM_LEDGER_RELINK_RPC, args);
      if (error) {
        const err = new Error(error.message || claimLedgerRelinkUserMessage(error.code));
        (err as Error & { code?: string }).code = error.code;
        throw err;
      }
      const result = (data || {}) as ClaimLedgerRelinkResult;
      if (vars.action === "inspect") return { action: "inspect" as const, result };
      if (result.ok === false) {
        const err = new Error(claimLedgerRelinkUserMessage(result.code));
        (err as Error & { code?: string }).code = result.code ?? undefined;
        throw err;
      }
      if (result.code === "unchanged") return { action: "relink" as const, result };
      if (result.code !== "relinked") throw new Error(claimLedgerRelinkUserMessage(result.code));
      const { data: proof, error: proofErr } = await supabase
        .from("check_intake_items")
        .select("id, claim_id")
        .eq("id", checkIntakeItemId)
        .maybeSingle();
      if (proofErr) throw proofErr;
      if (String(proof?.claim_id || "") !== String(result.claim_id || "")) {
        throw new Error("We couldn't confirm the claim number changed. Refresh the page and check it.");
      }
      return { action: "relink" as const, result };
    },
    onSuccess: (res) => {
      if (res.action === "inspect") {
        let next;
        try {
          next = claimLedgerRelinkNext(res.result);
        } catch (e) {
          toast({ title: "We couldn't change the claim number. Try again.", description: errorMessage(e), variant: "destructive" });
          return;
        }
        if (next.kind === "confirm_move") {
          setRelinkPrompt(next.result);
          return;
        }
        if (next.kind === "unchanged") {
          setEditing(false);
          toast({ title: "Claim number unchanged", description: `This check is already on claim #${next.claimNumber}.` });
          return;
        }
        // no_match: rename the current claim as before, after a warning when other checks share it.
        const warning = claimLedgerRenameWarning({
          otherCheckCount: siblingChecks.filter((c: { id?: string }) => c.id !== checkIntakeItemId).length,
          currentClaimNumber: claim?.claim_number ?? null,
          newClaimNumber: input,
        });
        if (warning) {
          setRenamePrompt(warning);
          return;
        }
        renameCurrentClaim();
        return;
      }
      setRelinkPrompt(null);
      setEditing(false);
      if (res.result.code === "unchanged") {
        toast({ title: "Claim number unchanged", description: `This check is already on claim #${res.result.claim_number ?? ""}.` });
        return;
      }
      refreshAfterRelink(res.result.claim_id, res.result.old_claim_id);
      if (res.result.claim_id && onLinked) onLinked(res.result.claim_id);
      toast(claimLedgerRelinkedToast(res.result));
    },
    onError: (e: Error & { code?: string }) => {
      toast({
        title: e.code === "locked" ? "This check is already deposited" : "We couldn't change the claim number. Try again.",
        description: e.message || claimLedgerRelinkUserMessage(e.code),
        variant: "destructive",
      });
    },
    onSettled: () => setSaving(false),
  });

  const handleConfirmRelink = () => {
    setSaving(true);
    relinkRpc.mutate({ action: "relink", claimNumber: input });
  };

  const busy = saving || relinkRpc.isPending || linkMutation.isPending;

  const ledgerRpc = useMutation({
    mutationFn: async (action: ClaimLedgerLinkAction) => {
      const args = claimLedgerLinkOrCreateArgs({
        checkId: checkIntakeItemId,
        claimNumber: input,
        action,
      });
      const { data, error } = await (supabase as any).rpc(CLAIM_LEDGER_LINK_RPC, args);
      if (error) throw error;
      const result = data || {};
      if (action === "inspect") return result;
      if (result.ok === false) {
        const err = new Error(claimLedgerUserMessage(result.code));
        (err as Error & { code?: string }).code = result.code;
        throw err;
      }
      if (result.code !== "linked" && result.code !== "created" && result.code !== "already_linked") {
        throw new Error(claimLedgerUserMessage(result.code));
      }
      const { data: proof, error: proofErr } = await supabase
        .from("check_intake_items")
        .select("id, claim_id")
        .eq("id", checkIntakeItemId)
        .maybeSingle();
      if (proofErr) throw proofErr;
      if (String(proof?.claim_id || "") !== String(result.claim_id || "")) {
        throw new Error("We couldn't confirm the claim was linked. Refresh the page and check it.");
      }
      return { ...result, check_claim_id: proof?.claim_id };
    },
    onSuccess: (res) => {
      if (
        res?.code === "existing_found"
        || res?.code === "no_match"
        || res?.code === "ambiguous"
        || res?.code === "cross_tenant"
        || res?.code === "claim_number_conflict"
        || (res?.ok === false && res?.code !== "already_linked")
      ) {
        setInspectResult(res);
        return;
      }
      if (res?.claim_id && onLinked) onLinked(res.claim_id);
      qc.invalidateQueries({ queryKey: ["intake-check"] });
      qc.invalidateQueries({ queryKey: ["check-detail"] });
      qc.invalidateQueries({ queryKey: ["check-detail", checkIntakeItemId] });
      qc.invalidateQueries({ queryKey: ["claim-ledger"] });
      qc.invalidateQueries({ queryKey: ["claim-ledger-settlement"] });
      qc.invalidateQueries({ queryKey: ["claim-ledger-checks"] });
      qc.invalidateQueries({ queryKey: ["claim-ledger-check-link"] });
      qc.invalidateQueries({ queryKey: ["check-intake-items"] });
      qc.invalidateQueries({ queryKey: ["review-settlement-check"] });
      qc.invalidateQueries({ queryKey: ["loss-draft"] });
      qc.invalidateQueries({ queryKey: ["loss-drafts"] });
      if (res?.claim_id) {
        qc.invalidateQueries({ queryKey: ["claim-ledger", res.claim_id] });
        qc.invalidateQueries({ queryKey: ["claim-ledger-settlement", res.claim_id] });
        qc.invalidateQueries({ queryKey: ["claim-ledger-checks", res.claim_id] });
      }
      setInspectResult(null);
      setEditing(false);
      if (res?.code === "linked" || res?.code === "created") {
        setTimeout(() => setEditorOpen(true), 100);
      }
      const created = res?.code === "created" ? claimLedgerCreatedSummary(res) : null;
      toast({
        title: res?.code === "created"
          ? "Claim Ledger created"
          : res?.code === "linked"
            ? "Linked to claim"
            : "Claim ledger ready",
        description: created
          ? created.lines.slice(1).join(" ") || created.headline
          : res?.claim_number
            ? `${res.claim_number}${res.policyholder_name ? ` — ${displayCase(res.policyholder_name)}` : ""}`
            : undefined,
      });
    },
    onError: (e: any) => {
      toast({
        title: "We couldn't update the Claim Ledger. Try again.",
        description: e.message || claimLedgerUserMessage(e.code),
        variant: "destructive",
      });
    },
    onSettled: () => setSaving(false),
  });

  const handleLedgerAction = (action: ClaimLedgerLinkAction) => {
    if (!input.trim()) {
      toast({ title: "Enter a claim number", variant: "destructive" });
      return;
    }
    setSaving(true);
    ledgerRpc.mutate(action);
  };

  // Read-only & no claim resolved → render a small placeholder so the
  // partner still sees the section but doesn't get a link/edit form.
  if (readOnly && !effectiveClaimId) {
    return (
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm flex items-center gap-2">
            <FileText className="h-4 w-4 text-muted-foreground" />
            Claim Ledger
          </CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-xs text-muted-foreground">
            The public adjuster hasn't entered settlement amounts for this claim yet. Once they do,
            you'll see the RCV, depreciation, deductible and remaining balance here.
          </p>
        </CardContent>
      </Card>
    );
  }

  // ─── Unlinked state ─────────────────────────────────────────────
  if (!readOnly && !linkedClaimId) {
    if (!liveLinkFetched) {
      return (
        <Card className="border-amber-500/30 bg-amber-500/5">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm flex items-center gap-2">
              <Link2 className="h-4 w-4 text-amber-600" />
              Claim Ledger
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-xs text-muted-foreground">Loading claim link…</p>
          </CardContent>
        </Card>
      );
    }
    return (
      <Card className="border-amber-500/30 bg-amber-500/5">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm flex items-center gap-2">
            <Link2 className="h-4 w-4 text-amber-600" />
            Claim Ledger
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-xs text-muted-foreground">
            This check is not linked to a claim yet. Find an existing ledger or
            deliberately start a new one. Typing a claim number does not create a claim.
          </p>
          {detectedClaimNumber ? (
            <p className="text-xs text-muted-foreground">
              Detected (OCR, not a link): <span className="font-medium text-foreground">{detectedClaimNumber}</span>
            </p>
          ) : null}
          <div className="space-y-2">
            <label className="text-[10px] tracking-wide text-muted-foreground">Claim #</label>
            <Input
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                setInspectResult(null);
              }}
              placeholder="Enter claim number"
              className="h-8 text-sm"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={saving || !input.trim()}
              onClick={() => handleLedgerAction("inspect")}
            >
              {saving ? "Looking…" : "Find Existing Claim"}
            </Button>
            {inspectResult?.code === "existing_found" && (
              <Button
                size="sm"
                disabled={saving}
                onClick={() => handleLedgerAction("link_existing")}
              >
                Link Existing Ledger
              </Button>
            )}
            {inspectResult?.code === "no_match" && inspectResult?.can_create !== false && (
              <Button
                size="sm"
                disabled={saving}
                onClick={() => handleLedgerAction("create_new")}
              >
                Start New Claim Ledger
              </Button>
            )}
          </div>
          {inspectResult?.code === "existing_found" && (
            <p className="text-xs">
              Existing claim found
              {inspectResult.claim_number ? ` — #${inspectResult.claim_number}` : ""}
              {inspectResult.policyholder_name ? ` · ${displayCase(inspectResult.policyholder_name)}` : ""}
            </p>
          )}
          {inspectResult?.code === "no_match" && inspectResult?.can_create === false && (
            <p className="text-xs text-destructive">{claimLedgerUserMessage("cross_tenant")}</p>
          )}
          {inspectResult?.code === "no_match" && inspectResult?.can_create !== false && (() => {
            const discovery = claimLedgerDiscoverySummary(inspectResult);
            if (!discovery) return null;
            return (
              <div className="space-y-1 text-xs text-muted-foreground">
                {discovery.kind === "ocr_group" ? (
                  <>
                    <p className="font-medium text-foreground">{discovery.headline}</p>
                    {discovery.lines.map((line) => (
                      <p key={line}>{line}</p>
                    ))}
                  </>
                ) : (
                  <p>{discovery.headline}</p>
                )}
              </div>
            );
          })()}
          {inspectResult?.code === "ambiguous" && (
            <p className="text-xs text-destructive">{claimLedgerUserMessage("ambiguous")}</p>
          )}
          {(inspectResult?.code === "cross_tenant" || inspectResult?.code === "claim_number_conflict") && (
            <p className="text-xs text-destructive">{claimLedgerUserMessage(inspectResult.code)}</p>
          )}
        </CardContent>
      </Card>
    );
  }

  // ─── Linked state ──────────────────────────────────────────────
  const s: any = settlement || {};
  const dwellingAcv = Math.max(0,
    Number(s.replacement_cost_value || 0)
    - Number(s.recoverable_depreciation || 0)
    - Number(s.non_recoverable_depreciation || 0)
    - Number(s.deductible || 0));
  const otherStructuresAcv = Math.max(0,
    Number(s.other_structures_rcv || 0)
    - Number(s.other_structures_recoverable_depreciation || 0)
    - Number(s.other_structures_non_recoverable_depreciation || 0)
    - Number(s.other_structures_deductible || 0));
  const ppAcv = Math.max(0,
    Number(s.personal_property_rcv || 0)
    - Number(s.personal_property_recoverable_depreciation || 0)
    - Number(s.personal_property_non_recoverable_depreciation || 0));
  const ordLawNet = Math.max(0,
    Number(s.pwi_rcv || 0)
    - Number(s.pwi_recoverable_depreciation || 0)
    - Number(s.pwi_non_recoverable_depreciation || 0));
  const aleAcv = Math.max(0,
    Number(s.ale_rcv || 0)
    - Number(s.ale_recoverable_depreciation || 0)
    - Number(s.ale_non_recoverable_depreciation || 0));
  // Expected funds = full RCV across every category, less non-recoverable
  // depreciation (+ any known supplement). Non-recoverable depreciation is never
  // released by the carrier, so it is not expected and not outstanding (owner
  // 2026-12-01); the entered amount stays in the breakdown. Deductible and
  // withheld amounts (e.g. Ordinance & Law paid when incurred) are shown in the
  // breakdown but must NOT reduce the target — otherwise a claim can look
  // "fully funded" while money is still outstanding.
  // The Checks "Outstanding" tab lists the same figures (claimLedgerTotals.ts).
  const { totalRecDep, totalRcv, totalNonRecDep, totalDeductible, totalExpected } = claimLedgerExpected(s);


  const totalReceived = fundsReceivedFromScopedIntakeRows(siblingChecks);
  const remaining = claimLedgerRemaining(totalExpected, totalReceived);
  // The bar measures what insurance releases: the deductible comes from the homeowner, so it is not
  // part of the bar's target. Outstanding includes it for a contractor and leaves it out for a public adjuster.
  const insuranceExpected = claimLedgerInsuranceExpected(totalExpected, totalDeductible);
  const outstanding = claimLedgerOutstanding(totalExpected, totalDeductible, totalReceived, includeDeductible);
  const deductibleLeftOut = !includeDeductible && totalDeductible > 0;
  const pct = claimLedgerReleasedPercent(insuranceExpected, totalReceived);

  type CatRow = {
    label: string;
    rcv: number;
    recDep: number;
    nonRecDep: number;
    deductible: number;
    acv: number;
  };
  const categories: CatRow[] = [
    {
      label: "Dwelling",
      rcv: Number(s.replacement_cost_value || 0),
      recDep: Number(s.recoverable_depreciation || 0),
      nonRecDep: Number(s.non_recoverable_depreciation || 0),
      deductible: Number(s.deductible || 0),
      acv: dwellingAcv,
    },
    {
      label: "Other Structures",
      rcv: Number(s.other_structures_rcv || 0),
      recDep: Number(s.other_structures_recoverable_depreciation || 0),
      nonRecDep: Number(s.other_structures_non_recoverable_depreciation || 0),
      deductible: Number(s.other_structures_deductible || 0),
      acv: otherStructuresAcv,
    },
    {
      label: "Ordinance & Law",
      rcv: Number(s.pwi_rcv || 0),
      recDep: Number(s.pwi_recoverable_depreciation || 0),
      nonRecDep: Number(s.pwi_non_recoverable_depreciation || 0),
      deductible: 0,
      acv: ordLawNet,
    },
    {
      label: "Personal Property",
      rcv: Number(s.personal_property_rcv || 0),
      recDep: Number(s.personal_property_recoverable_depreciation || 0),
      nonRecDep: Number(s.personal_property_non_recoverable_depreciation || 0),
      deductible: 0,
      acv: ppAcv,
    },
    {
      label: "Additional Living Exp.",
      rcv: Number(s.ale_rcv || 0),
      recDep: Number(s.ale_recoverable_depreciation || 0),
      nonRecDep: Number(s.ale_non_recoverable_depreciation || 0),
      deductible: 0,
      acv: aleAcv,
    },
  ].filter((c) => c.rcv > 0 || c.recDep > 0 || c.nonRecDep > 0 || c.deductible > 0);
  const supplementExpected = Number(s.supplement_expected || 0);
  const hasBreakdown = categories.length > 0 || supplementExpected > 0;

  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex items-start justify-between gap-2">
          <CardTitle className="text-sm flex items-center gap-2 min-w-0">
            <FileText className="h-4 w-4 text-primary shrink-0" />
            <span className="truncate">
              Claim Ledger — #{claim?.claim_number ?? "…"}
            </span>
          </CardTitle>
          {!readOnly && (
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-1 text-[10px]"
              onClick={() => { setInput(claim?.claim_number ?? ""); setEditing((v) => !v); }}
            >
              <Pencil className="h-3 w-3 mr-1" /> Change
            </Button>
          )}
        </div>
        {claim?.policyholder_name && (
          <p className="text-xs text-muted-foreground truncate">{displayCase(claim.policyholder_name)}</p>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        {!readOnly && editing && (
          <div className="space-y-2">
            <div className="flex gap-2">
              <Input
                value={input}
                onChange={(e) => {
                  setInput(e.target.value);
                  setRelinkPrompt(null);
                  setRenamePrompt(null);
                }}
                placeholder="Correct claim number"
                aria-label="Correct claim number"
                className="h-8 text-sm"
              />
              <Button size="sm" disabled={busy || !input.trim()} onClick={handleLinkedSave}>
                {busy ? "Saving..." : "Save"}
              </Button>
            </div>
            <p className="text-[10px] text-muted-foreground">
              {awsBackend
                ? "If another claim already has this number, this check moves to it (before deposit) with its loss draft and signature requests. Otherwise Saving renames this claim."
                : "Saving renames this claim for every check on it."}
            </p>
            {relinkPrompt && (() => {
              const copy = claimLedgerRelinkConfirmCopy({
                ...relinkPrompt,
                policyholder_name: relinkPrompt.policyholder_name ? displayCase(relinkPrompt.policyholder_name) : null,
              });
              return (
                <div className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/5 p-2 text-xs">
                  <p className="font-medium text-foreground">{copy.title}</p>
                  {copy.lines.map((line) => (
                    <p key={line} className="text-muted-foreground">{line}</p>
                  ))}
                  <div className="flex flex-wrap gap-2 pt-1">
                    <Button size="sm" disabled={busy} onClick={handleConfirmRelink}>
                      {copy.confirmLabel}
                    </Button>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRelinkPrompt(null)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              );
            })()}
            {renamePrompt && (
              <div className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/5 p-2 text-xs">
                <p className="font-medium text-foreground">{renamePrompt.title}</p>
                {renamePrompt.lines.map((line) => (
                  <p key={line} className="text-muted-foreground">{line}</p>
                ))}
                <div className="flex flex-wrap gap-2 pt-1">
                  <Button size="sm" disabled={busy} onClick={renameCurrentClaim}>
                    {renamePrompt.confirmLabel}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRenamePrompt(null)}>
                    Cancel
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Totals */}
        <div className="grid grid-cols-3 gap-2 text-center grid-cells-fit">
          <div className="rounded-md bg-muted/40 p-2">
            <p className="text-[10px] text-muted-foreground tracking-wide">Total RCV</p>
            <p className="text-sm font-bold">{fmt(totalRcv)}</p>
          </div>
          <div className="rounded-md bg-muted/40 p-2">
            <p className="text-[10px] text-muted-foreground tracking-wide">Received</p>
            <p className="text-sm font-bold text-primary">{fmt(totalReceived)}</p>
          </div>
          <div className="rounded-md bg-muted/40 p-2">
            <p className="text-[10px] text-muted-foreground tracking-wide">Outstanding</p>
            <p className={`text-sm font-bold ${outstanding === 0 && totalExpected > 0 ? "text-emerald-600" : "text-amber-600"}`}>
              {deductibleChoicePending ? "…" : fmt(outstanding)}
            </p>
            {deductibleLeftOut && !deductibleChoicePending && (
              <p className="text-[10px] text-muted-foreground">Deductible not included</p>
            )}
          </div>
        </div>

        {insuranceExpected > 0 && (
          <div className="space-y-1">
            <Progress value={pct} className="h-2" />
            <div className="flex justify-between text-[10px] text-muted-foreground">
              <span>{Math.round(pct)}% of insurance funds released</span>
              <span>Expected from insurance: {fmt(insuranceExpected)}</span>
            </div>
          </div>
        )}


        {/* Settlement breakdown */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <p className="text-[10px] font-medium text-muted-foreground tracking-wider">
              Settlement breakdown
            </p>
            {!readOnly && (
              <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setEditorOpen(true)}>
                <DollarSign className="h-3 w-3 mr-1" />
                {hasBreakdown ? "Edit amounts" : "Enter amounts"}
              </Button>
            )}
          </div>
          {hasBreakdown ? (
            <div className="space-y-2">
              {categories.map((c) => (
                <div key={c.label} className="rounded-md border border-border/50 overflow-hidden">
                  <div className="flex items-center justify-between bg-muted/40 px-2 py-1.5">
                    <span className="text-xs font-semibold">{c.label}</span>
                    <span className="text-xs font-bold tabular-nums text-primary">
                      ACV {fmt(c.acv)}
                    </span>
                  </div>
                  <div className="divide-y divide-border/50">
                    <Row label="Replacement Cost Value" amount={c.rcv} />
                    {c.recDep > 0 && <Row label="Recoverable Depreciation" amount={-c.recDep} />}
                    {c.nonRecDep > 0 && <Row label="Non-Recoverable Depreciation" amount={-c.nonRecDep} />}
                    {c.deductible > 0 && <Row label="Deductible" amount={-c.deductible} />}
                  </div>
                </div>
              ))}
              {supplementExpected > 0 && (
                <div className="flex justify-between rounded-md border border-border/50 px-2 py-1.5 text-xs">
                  <span className="text-muted-foreground">Supplements (expected)</span>
                  <span className="tabular-nums font-medium">{fmt(supplementExpected)}</span>
                </div>
              )}
            </div>
          ) : (
            <div className="rounded-md border border-dashed border-border/60 p-3 text-center text-xs text-muted-foreground">
              {readOnly
                ? "The public adjuster hasn't entered settlement amounts yet."
                : <>No settlement amounts entered yet. Click <span className="font-medium">Enter amounts</span> to add RCV, recoverable depreciation, deductible, ordinance &amp; law, other structures, personal property and ALE.</>}
            </div>
          )}
        </div>

        {!readOnly && linkedClaimId && (
          <ClaimSettlementEditor
            open={editorOpen}
            onOpenChange={setEditorOpen}
            claimId={linkedClaimId}
            settlement={settlement}
          />
        )}


        {/* Sibling checks */}
        <div>
          <p className="text-[10px] font-medium text-muted-foreground tracking-wider mb-1">
            All checks for this claim ({siblingChecks.length})
          </p>
          <div className="rounded-md border border-border/50 divide-y divide-border/50">
            {siblingChecks.map((c: any) => {
              const isCurrent = c.id === checkIntakeItemId;
              return (
                <div
                  key={c.id}
                  className={`flex items-center justify-between px-2 py-1.5 text-xs ${isCurrent ? "bg-primary/5" : ""}`}
                >
                  <div className="min-w-0 flex items-center gap-2">
                    {isCurrent ? (
                      <CheckCircle2 className="h-3 w-3 text-primary shrink-0" />
                    ) : (
                      <AlertCircle className="h-3 w-3 text-muted-foreground shrink-0" />
                    )}
                    <span className="truncate">
                      {c.check_number ? `#${c.check_number}` : "(no #)"}
                      {c.carrier_name && <span className="text-muted-foreground"> · {displayCase(c.carrier_name)}</span>}
                      {c.issue_date && (
                        <span className="text-muted-foreground"> · {formatIssueDateDisplay(c.issue_date)}</span>
                      )}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <Badge variant="outline" className="text-[9px] capitalize">
                      {getDepositLabel(c as any)}
                    </Badge>
                    <span className="tabular-nums font-medium">{fmt(Number(c.amount || 0))}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="flex items-center justify-between border-t pt-2 text-xs">
          <span className="font-medium">Running total released</span>
          <span className="font-bold text-primary tabular-nums">{fmt(totalReceived)}</span>
        </div>
      </CardContent>
    </Card>
  );
}

function Row({ label, amount }: { label: string; amount: number }) {
  const negative = amount < 0;
  return (
    <div className="flex justify-between px-2 py-1 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <span className={`tabular-nums font-medium ${negative ? "text-amber-600" : ""}`}>
        {negative ? "−" : ""}${Math.abs(amount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
      </span>
    </div>
  );
}
