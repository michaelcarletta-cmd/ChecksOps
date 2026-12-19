import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { formatIssueDateDisplay } from "@/lib/issueDate";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CheckCircle2, ChevronDown, Landmark, MoreHorizontal, Pencil, Share2, MessageSquare } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { isPlatformOwner } from "@/lib/masterMerchant";
import { useToast } from "@/hooks/use-toast";
import { escrowStatusConfig } from "./LossDraftDashboard";
import {
  useLossDraftAudit,
  useLossDraftDetail,
  useLossDraftDocs,
  useLossDraftReleases,
  useInvalidateLossDraft,
  useRelatedLossDrafts,
} from "@/hooks/queries/useLossDraft";
import { LossDraftActionsTab } from "./detail/LossDraftActionsTab";
import { LossDraftDocsTab } from "./detail/LossDraftDocsTab";
import { LossDraftReleasesTab } from "./detail/LossDraftReleasesTab";
import { LossDraftAuditTab } from "./detail/LossDraftAuditTab";
import { ViewCheckImageButton } from "@/components/checks/ViewCheckImageButton";
import { AdminDeleteCheckButton } from "@/components/checks/AdminDeleteCheckButton";
import { countUploadedLossDraftDocs } from "@/lib/lossDraftDocuments";
import { ReuploadCheckImageButton } from "@/components/checks/ReuploadCheckImageButton";
import { ShareCheckDialog } from "@/components/check-review/ShareCheckDialog";
import { CheckMessageThread } from "@/components/check-messages/CheckMessageThread";
import { SendToMortgageDeskButton } from "./SendToMortgageDeskButton";
import { AddSecondMortgageCompanyCard } from "./detail/AddSecondMortgageCompanyCard";
import {
  MORTGAGE_COMPANY_PAYEE_TYPE,
  suggestedSecondMortgageCompany,
  type CheckPayeeRow,
} from "@/lib/mortgageCompaniesOnCheck";
import { MortgageDeskShippingCard } from "./MortgageDeskShippingCard";
import { MortgageDeskReturnedBanner } from "./MortgageDeskReturnedBanner";
import { MortgageDeskReturnedWork } from "./MortgageDeskReturnedWork";
import { scrollToMortgageDeskReturnedWork } from "@/lib/mortgageDeskReturn";
import { useAcknowledgeMortgageDeskReturn, useMortgageDeskReturnAlert } from "@/hooks/useMortgageDeskReturnAlert";

import { useTenantFilter } from "@/hooks/useTenantFilter";
import { ScrollArea } from "@/components/ui/scroll-area";
import { displayCase } from "@/lib/displayCase";
import { extractInsuredName } from "@/features/check-command/status";

const isUnknownServicer = (value?: string | null) =>
  !value || value.trim().toLowerCase().includes("unknown");

/**
 * Thin orchestrator for the Loss Draft detail panel.
 *
 * Responsibilities:
 * - Fetches the 4 data slices via shared query hooks (single source of truth in queryKeys.ts)
 * - Renders the panel header + tab shell
 * - Delegates each tab's logic to a focused subcomponent
 *
 * No business logic lives here on purpose — keeps re-renders cheap and
 * makes each tab independently testable.
 */
export function LossDraftDetailPanel({
  lossDraftId,
  onUpdate,
  onSelectId,
  onClosed,
}: {
  lossDraftId: string;
  onUpdate: () => void;
  onSelectId?: (id: string) => void;
  /** The file was closed (Endorsing or Review): the list clears the selection. */
  onClosed?: () => void;
}) {
  const { user } = useAuth();
  // The Audit tab is for management (the platform owner), also when viewing a tenant; tenants do not see it.
  const showAuditTab = isPlatformOwner(user?.email, user?.id);
  const { toast } = useToast();
  const { tenantId } = useTenantFilter();
  const { data: draft } = useLossDraftDetail(lossDraftId);
  const { data: releases = [] } = useLossDraftReleases(lossDraftId);
  const { data: docs = [] } = useLossDraftDocs(lossDraftId);
  const { data: audit = [] } = useLossDraftAudit(lossDraftId);
  const { data: related = [] } = useRelatedLossDrafts(lossDraftId);
  // The check's mortgage companies (the upload form saves them as mortgage_company payees): the one this loss draft
  // does not carry is offered as the 2nd mortgage company (SQL 186).
  const { data: checkMortgageCompanies = [] } = useQuery({
    queryKey: ["check-mortgage-company-payees", draft?.check_intake_item_id],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("check_payees")
        .select("payee_name, payee_type, created_at")
        .eq("check_id", draft!.check_intake_item_id as string)
        .eq("payee_type", MORTGAGE_COMPANY_PAYEE_TYPE);
      if (error) throw error;
      return (data ?? []) as CheckPayeeRow[];
    },
    enabled: !!draft?.check_intake_item_id,
  });
  const invalidateAll = useInvalidateLossDraft(lossDraftId);

  const [editingLender, setEditingLender] = useState(false);
  const [lenderName, setLenderName] = useState("");
  const [savingLender, setSavingLender] = useState(false);
  const [shareDialogOpen, setShareDialogOpen] = useState(false);
  // Owner 2026-11-15: only Share stays in view; the other check actions sit behind "More".
  const [checkActionsOpen, setCheckActionsOpen] = useState(false);
  const [activeTab, setActiveTab] = useState("actions");
  const [ackBusy, setAckBusy] = useState(false);
  const { data: returnAlert } = useMortgageDeskReturnAlert(draft?.check_intake_item_id);
  const acknowledgeReturn = useAcknowledgeMortgageDeskReturn();

  const handleChanged = () => {
    invalidateAll();
    onUpdate();
  };

  const saveLender = async () => {
    if (!user?.id || !lenderName.trim()) return;
    setSavingLender(true);
    try {
      const { error } = await supabase.rpc("loss_draft_set_lender" as any, {
        p_loss_draft_id: lossDraftId,
        p_lender_name: lenderName.trim(),
        p_actor_id: user.id,
      });
      if (error) throw error;
      toast({ title: "Servicer updated", description: "Loss Draft servicer has been corrected." });
      setEditingLender(false);
      setLenderName("");
      handleChanged();
    } catch (e: any) {
      toast({ title: "We couldn't change the mortgage company. Try again.", description: e.message, variant: "destructive" });
    } finally {
      setSavingLender(false);
    }
  };

  if (!draft) return null;

  const sc = escrowStatusConfig[draft.escrow_status] ?? {
    label: draft.escrow_status,
    color: "",
  };
  const isMonitored = draft.monitoring_type !== "not_monitored";
  const fmtMoney = (v: number) =>
    `$${(v ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;

  return (
    // The card grows with its content at every width and the page (or the dialog) scrolls. A fixed
    // height with overflow-hidden clipped the header (check, actions, Mortgage Desk notes and
    // documents, the returned box) once it outgrew the panel: on phones first (owner 2026-11-15),
    // then on desktop as notes and updates were added (owner 2026-11-16: "When these notes and
    // updates are completed, the tenant needs to be able to see everything still").
    <Card className="flex min-w-0 flex-col">
      <CardHeader className="shrink-0 pb-2">
        <div className="flex min-w-0 items-start justify-between gap-2">
          <CardTitle className="min-w-0 text-sm flex items-center gap-2 leading-snug">
            <Landmark className="h-4 w-4 text-amber-400 shrink-0" />
            <span className="min-w-0 break-words">{draft.mortgage_servicer}</span>
          </CardTitle>
          <Badge className={`shrink-0 text-[10px] ${sc.color}`}>{sc.label}</Badge>
        </div>

        <div className="pt-1">
          {editingLender ? (
            <div className="space-y-2 rounded-md border border-input p-2">
              <Label className="text-xs">Set mortgage servicer</Label>
              <Input
                value={lenderName}
                onChange={(e) => setLenderName(e.target.value)}
                placeholder="Enter mortgage servicer"
                className="h-8 min-w-0 text-xs"
              />
              <div className="flex gap-2">
                <Button
                  size="sm"
                  className="h-7 text-xs"
                  disabled={savingLender || !lenderName.trim()}
                  onClick={saveLender}
                >
                  {savingLender ? "Saving..." : "Save"}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 text-xs"
                  onClick={() => setEditingLender(false)}
                >
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              className={`h-6 px-1 text-[10px] ${
                isUnknownServicer(draft.mortgage_servicer) ? "text-primary" : "text-muted-foreground"
              }`}
              onClick={() => {
                setLenderName(
                  isUnknownServicer(draft.mortgage_servicer) ? "" : draft.mortgage_servicer
                );
                setEditingLender(true);
              }}
            >
              <Pencil className="mr-1 h-3 w-3" />
              {isUnknownServicer(draft.mortgage_servicer) ? "Add servicer" : "Correct servicer"}
            </Button>
          )}
        </div>

        {/* Two-mortgagee endorsement sequencing */}
        {(() => {
          const d = draft as any;
          const order: number | null = d.endorsement_order ?? null;
          const predId: string | null = d.predecessor_loss_draft_id ?? null;
          const predecessor = predId ? (related as any[]).find((r) => r.id === predId) : null;
          const successor = !predId && (order == null || order === 1)
            ? (related as any[]).find((r) => r.predecessor_loss_draft_id === lossDraftId)
            : null;
          // SQL 186: a 1st loss draft with a check and no 2nd yet can add the check's 2nd mortgage company.
          const addSecond = !predId && (order == null || order === 1) && !successor && draft.check_intake_item_id ? (
            <AddSecondMortgageCompanyCard
              lossDraftId={lossDraftId}
              firstMortgageServicer={isUnknownServicer(draft.mortgage_servicer) ? null : draft.mortgage_servicer}
              suggestedMortgageServicer={suggestedSecondMortgageCompany(checkMortgageCompanies, draft.mortgage_servicer)}
              onAdded={() => handleChanged()}
            />
          ) : null;
          const openOther = (other: { id: string; mortgage_servicer: string | null } | null | undefined) =>
            other && onSelectId ? (
              <Button
                type="button"
                variant="link"
                size="sm"
                className="h-auto p-0 text-[11px]"
                onClick={() => onSelectId(other.id)}
              >
                Open {other.mortgage_servicer || "the other mortgage company"}'s loss draft
              </Button>
            ) : null;
          if (!order) return addSecond;

          if (order === 2 && predecessor) {
            const returned = !!predecessor.check_received_back_date;
            return (
              <div className={`mt-2 rounded-md border p-2 text-xs ${returned ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200" : "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200"}`}>
                <div className="font-medium">
                  {returned ? "Ready to send" : "Waiting on 1st mortgagee"}
                </div>
                <div className="text-[11px] opacity-90">
                  {returned
                    ? `${predecessor.mortgage_servicer} returned the endorsed check. This is the 2nd mortgagee — send now.`
                    : `Do not send yet. ${predecessor.mortgage_servicer} must endorse and return the check first.`}
                </div>
                {openOther(predecessor)}
              </div>
            );
          }
          if (order === 1) {
            const returned = !!d.check_received_back_date;
            return (
              <div className="mt-2 rounded-md border border-primary/40 bg-primary/10 p-2 text-xs">
                <div className="font-medium">1st of 2 mortgagees on this check</div>
                <div className="text-[11px] text-muted-foreground">
                  {successor
                    ? returned
                      ? `Endorsed check received — forward to ${successor.mortgage_servicer} next.`
                      : `After ${draft.mortgage_servicer} endorses and returns the check, send to ${successor.mortgage_servicer}.`
                    : "2nd mortgagee not yet configured."}
                </div>
                {openOther(successor)}
                {addSecond}
              </div>
            );
          }
          return null;
        })()}


        {draft.check_intake_items && (
          <div className="rounded-md border border-border/60 bg-muted/30 p-2 text-xs space-y-0.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium">
                {draft.check_intake_items.check_number
                  ? `Check #${draft.check_intake_items.check_number}`
                  : "Check"}
              </span>
              {draft.check_intake_items.amount != null && (
                <span className="tabular-nums">
                  ${Number(draft.check_intake_items.amount).toLocaleString("en-US", { minimumFractionDigits: 2 })}
                </span>
              )}
            </div>
            {draft.check_intake_items.payee_line && (
              <div className="text-muted-foreground truncate">
                {displayCase(extractInsuredName(draft.check_intake_items.payee_line) || draft.check_intake_items.payee_line)}
              </div>
            )}
            {draft.check_intake_items.carrier_name && (
              <div className="text-muted-foreground truncate">{displayCase(draft.check_intake_items.carrier_name)}</div>
            )}
            {!draft.claim_id && (
              <div className="text-[10px] text-amber-400 pt-0.5">No claim linked — managing from check intake</div>
            )}
          </div>
        )}

        {isMonitored ? (
          <div className="text-xs text-muted-foreground">
            Draw #{draft.draw_stage} · Holdback {fmtMoney(draft.holdback_amount)}
            {draft.inspection_date && <> · Inspection {formatIssueDateDisplay(draft.inspection_date)}</>}
            {draft.work_complete_pct != null && <> · {draft.work_complete_pct}% complete</>}
          </div>
        ) : (
          <div className="text-xs text-muted-foreground">
            Not Monitored — Mortgage endorses &amp; returns check
            {draft.check_received_back_date && " · Received back"}
          </div>
        )}

        {draft.check_intake_item_id && (
          <div className="flex flex-wrap gap-2 pt-2">
            <Button
              variant="outline"
              size="sm"
              className="h-7 text-xs gap-1"
              onClick={() => setShareDialogOpen(true)}
              title="Share with partner"
            >
              <Share2 className="h-3 w-3" /> Share
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-7 text-xs gap-1"
              onClick={() => setCheckActionsOpen((open) => !open)}
              aria-expanded={checkActionsOpen}
              aria-controls="loss-draft-check-actions"
              title="Check images, replace and delete"
            >
              <MoreHorizontal className="h-3 w-3" /> More
              <ChevronDown className={`h-3 w-3 transition-transform ${checkActionsOpen ? "rotate-180" : ""}`} />
            </Button>
            {checkActionsOpen && (
              <div id="loss-draft-check-actions" className="flex w-full flex-wrap gap-2 rounded-md border border-dashed p-2">
                <ViewCheckImageButton
                  checkId={draft.check_intake_item_id}
                  frontImagePath={draft.check_intake_items?.front_image_path ?? null}
                  backImagePath={draft.check_intake_items?.back_image_path ?? null}
                  backImageOriginalPath={(draft.check_intake_items as any)?.back_image_original_path ?? null}
                  backImageDepositPath={(draft.check_intake_items as any)?.back_image_deposit_path ?? null}
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs"
                />
                <ReuploadCheckImageButton
                  checkId={draft.check_intake_item_id}
                  side="front"
                  imagePath={draft.check_intake_items?.front_image_path}
                  onUploaded={handleChanged}
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs"
                />
                <ReuploadCheckImageButton
                  checkId={draft.check_intake_item_id}
                  side="back"
                  imagePath={draft.check_intake_items?.back_image_path}
                  onUploaded={handleChanged}
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs"
                />
                <AdminDeleteCheckButton
                  checkId={draft.check_intake_item_id}
                  onDeleted={handleChanged}
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs"
                />
              </div>
            )}
            {tenantId && (
              <SendToMortgageDeskButton
                checkIntakeItemId={draft.check_intake_item_id}
                tenantId={tenantId}
                claimId={draft.claim_id}
                lossDraftId={draft.id}
                defaultMortgageCompany={
                  isUnknownServicer(draft.mortgage_servicer) ? "" : draft.mortgage_servicer
                }
              />
            )}

            {draft.check_intake_item_id && (
              <MortgageDeskShippingCard checkIntakeItemId={draft.check_intake_item_id} />
            )}

            {/* Everything the Desk returned on this check: its notes and documents. */}
            {draft.check_intake_item_id && (
              <MortgageDeskReturnedWork checkId={draft.check_intake_item_id} />
            )}




          </div>
        )}
      </CardHeader>
      
      {related.length > 0 && (
        <div className="px-4 pb-2 flex items-center gap-2 overflow-x-auto no-scrollbar">
          <Button
            size="sm"
            variant="default"
            className="h-7 text-[10px] shrink-0"
            disabled
          >
            {draft.mortgage_servicer}
          </Button>
          {related.map(r => (
            <Button
              key={r.id}
              size="sm"
              variant="outline"
              className="h-7 text-[10px] shrink-0"
              onClick={() => onSelectId?.(r.id)}
            >
              {r.mortgage_servicer}
            </Button>
          ))}
        </div>
      )}
      
      <Separator />

      {returnAlert?.actionRequired && draft.check_intake_item_id && (
        <div className="mx-4 my-3 shrink-0">
          <MortgageDeskReturnedBanner
            compact
            completedAt={returnAlert.completedAt}
            returnedAt={returnAlert.returnedAt}
            acknowledging={ackBusy}
            onReview={() => {
              // The Desk's notes and documents; the loss-draft docs tab when the
              // Desk returned none on this check.
              if (!draft.check_intake_item_id || !scrollToMortgageDeskReturnedWork(draft.check_intake_item_id)) {
                setActiveTab("docs");
              }
            }}
            onAcknowledge={async () => {
              if (!user?.id || !draft.check_intake_item_id) return;
              setAckBusy(true);
              try {
                const result = await acknowledgeReturn({
                  checkId: draft.check_intake_item_id,
                  requestIds: returnAlert.unackedRequestIds,
                  senderId: user.id,
                });
                if (result.error) {
                  toast({
                    title: "We couldn't mark the return as seen. Try again.",
                    description: result.error.message || "Please try again.",
                    variant: "destructive",
                  });
                }
              } catch (e) {
                toast({
                  title: "We couldn't mark the return as seen. Try again.",
                  description: e instanceof Error ? e.message : "Please try again.",
                  variant: "destructive",
                });
              } finally {
                setAckBusy(false);
              }
            }}
          />
        </div>
      )}

      {draft.escrow_status === "final_release_complete" && (
        <div className="mx-4 my-3 p-3 bg-emerald-500/10 border border-emerald-500/30 rounded-lg flex items-start gap-3 shrink-0">
          <CheckCircle2 className="h-5 w-5 text-emerald-400 shrink-0 mt-0.5" />
          <div className="space-y-1 min-w-0">
            <p className="text-sm font-medium text-emerald-500">
              Return to Deposit Flow Complete
            </p>
            <p className="text-xs text-emerald-400/80">
              The final release has been recorded and the check has been unblocked.
              It is now approved for deposit in the main orchestrator.
            </p>
          </div>
        </div>
      )}

      <Tabs value={activeTab} onValueChange={setActiveTab} className="flex flex-col">
        <TabsList className="w-full rounded-none shrink-0">
          <TabsTrigger value="actions" className="flex-1 text-xs">
            Actions
          </TabsTrigger>
          <TabsTrigger value="docs" className="flex-1 text-xs">
            Docs ({countUploadedLossDraftDocs(docs)})
          </TabsTrigger>
          {/* The claim ledger lives on this tab, so every file has it; only monitored files have draws. */}
          <TabsTrigger value="releases" className="flex-1 text-xs">
            {isMonitored ? `Draws (${releases.length})` : "Ledger"}
          </TabsTrigger>
          <TabsTrigger value="partners" className="flex-1 text-xs gap-1">
            <Share2 className="h-3 w-3" /> Partners
          </TabsTrigger>
          {showAuditTab && (
            <TabsTrigger value="audit" className="flex-1 text-xs">
              Audit
            </TabsTrigger>
          )}
        </TabsList>

        <TabsContent
          value="actions"
          className="mt-0 data-[state=inactive]:hidden"
        >
          <LossDraftActionsTab
            lossDraftId={lossDraftId}
            draft={draft}
            onChanged={handleChanged}
            onClosed={onClosed}
          />
        </TabsContent>

        <TabsContent
          value="docs"
          className="mt-0 data-[state=inactive]:hidden"
        >
          <LossDraftDocsTab
            lossDraftId={lossDraftId}
            claimId={draft.claim_id}
            checkIntakeItemId={draft.check_intake_item_id}
            docs={docs}
            onChanged={handleChanged}
          />
        </TabsContent>

        <TabsContent
          value="releases"
          className="mt-0 data-[state=inactive]:hidden"
        >
          <LossDraftReleasesTab
            releases={releases}
            draft={draft}
            onChanged={handleChanged}
            showDraws={isMonitored}
          />
        </TabsContent>

        <TabsContent
          value="partners"
          className="mt-0 data-[state=inactive]:hidden"
        >
          <div className="flex h-full flex-col p-4">
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-sm font-medium flex items-center gap-2">
                <MessageSquare className="h-4 w-4" /> Partner Discussion
              </h3>
            </div>
            <ScrollArea className="flex-1 pr-3">
              {draft.check_intake_item_id && (
                <CheckMessageThread 
                  checkId={draft.check_intake_item_id} 
                  active={activeTab === "partners"} 
                />
              )}
            </ScrollArea>
          </div>
        </TabsContent>

        {showAuditTab && (
          <TabsContent
            value="audit"
            className="mt-0 data-[state=inactive]:hidden"
          >
            <LossDraftAuditTab audit={audit} />
          </TabsContent>
        )}
      </Tabs>

      {draft.check_intake_item_id && (
        <ShareCheckDialog
          checkId={draft.check_intake_item_id}
          open={shareDialogOpen}
          onOpenChange={setShareDialogOpen}
        />
      )}
    </Card>
  );
}
