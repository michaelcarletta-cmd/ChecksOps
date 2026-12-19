import { useState, useMemo, useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { useTenant } from "@/contexts/TenantContext";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Plus, X, Users, Handshake, ShieldCheck, MailCheck, Lock, Home, Search, UserPlus, Send } from "lucide-react";
import { VERIFICATION_BADGE_CLASS, VERIFICATION_LABEL, type VerificationStatus } from "@/lib/banking";
import { SendHomeownerBankLinkDialog } from "./SendHomeownerBankLinkDialog";
import { AddExternalStakeholderDialog } from "./AddExternalStakeholderDialog";
import { SendCheckTrackingLinkButton } from "@/components/homeowner-ledger/SendCheckTrackingLinkButton";
import { displayCaseOrNull } from "@/lib/displayCase";
import { useSelectedPartners } from "@/lib/payments/selectedPartners";
import { useCheckStakeholderList } from "@/hooks/useCheckStakeholderList";
import { formatUsdCents, releasedForRow, type CheckStakeholderRow } from "@/lib/payments/checkStakeholderList";
import { useCheckStakeholderFees } from "@/lib/payments/stakeholderFees";
import { StakeholderFeeEditor } from "./StakeholderFeeEditor";
import { checkAutoPayoutQueryKey } from "@/lib/checkAutoPayout";


interface Props {
  checkIntakeItemId: string;
  /** Focus this recipient in the payment screen's amounts (no money moves here). */
  onPay?: (key: string) => void;
  /** Row keys (lower case) the payment screen can allocate to. */
  payableKeys?: Set<string>;
}

const TYPE_LABELS: Record<string, string> = {
  operating: "Operating", vendor: "Vendor", subcontractor: "Subcontractor",
  overhead: "Overhead", insured: "Insured", contractor: "Contractor",
  supplier: "Supplier", other: "Other",
};

export function CheckStakeholdersManager({ checkIntakeItemId, onPay, payableKeys }: Props) {
  const { user } = useAuth();
  const { tenant } = useTenant();
  const { toast } = useToast();
  const qc = useQueryClient();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [homeownerDialogOpen, setHomeownerDialogOpen] = useState(false);
  const [externalDialogOpen, setExternalDialogOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [pendingRemoval, setPendingRemoval] = useState<CheckStakeholderRow | null>(null);
  // SQL 194: each saved stakeholder's fee on this check (none before SQL 194).
  const fees = useCheckStakeholderFees(checkIntakeItemId);


  const { data: checkMeta } = useQuery({
    queryKey: ["check-meta-for-stakeholders", checkIntakeItemId],
    enabled: !!checkIntakeItemId,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("check_intake_items")
        .select(`
          id, 
          claim_id,
          claims:claim_id (
            id,
            policyholder_name
          )
        `)
        .eq("id", checkIntakeItemId)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });

  // One list: saved stakeholders, partners the check is shared with, and
  // partners chosen in the picker, with what each was sent so far. A partner
  // the check is shared with stays listed until the check is unshared.
  const { rows, released } = useCheckStakeholderList(checkIntakeItemId, tenant?.id);
  const activeRows = rows.filter((r) => r.status === "active");
  const listedKeys = useMemo(() => new Set(rows.map((r) => r.key)), [rows]);

  const { data: allAccounts = [] } = useQuery({
    queryKey: ["stakeholder-accounts-all", tenant?.id],
    enabled: !!tenant?.id,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("stakeholder_accounts")
        .select("id, nickname, account_type, chk_acct, custname, homeowner_name, verification_status, verification_recipient_email, homeowner_email")
        .eq("tenant_id", tenant!.id)
        .eq("is_active", true)
        .order("nickname");
      if (error) throw error;
      return data ?? [];
    },
  });

  // Partner organizations of this tenant, with whether their bank account is
  // approved and ready to receive money.
  const { data: partnerOptions = [], isSuccess: partnerOptionsLoaded } = useQuery({
    queryKey: ["partner-payout-options", checkIntakeItemId],
    enabled: !!checkIntakeItemId && !!tenant?.id,
    queryFn: async () => {
      const { data, error } = await (supabase as any).rpc("list_partner_payout_options", {
        _check_intake_item_id: checkIntakeItemId,
      });
      if (error) throw error;
      return (data ?? []) as any[];
    },
  });


  const selectedIds = useMemo(
    () => new Set(rows.filter((r) => r.kind === "stakeholder").map((r) => r.stakeholderAccountId)),
    [rows],
  );
  
  const currentClaimHomeowner = (checkMeta?.claims as any)?.policyholder_name;

  const availableToAdd = useMemo(() => {
    const query = searchQuery.toLowerCase().trim();
    
    return allAccounts.filter((a: any) => {
      if (selectedIds.has(a.id)) return false;

      const holderName = (a.custname || a.homeowner_name || a.nickname || "").toLowerCase();
      const matchesSearch = !query || holderName.includes(query);
      
      // If it's a homeowner account, it MUST match the current claim's homeowner
      if (a.homeowner_name) {
        const isCurrentOwner = currentClaimHomeowner && 
          a.homeowner_name.toLowerCase().trim() === currentClaimHomeowner.toLowerCase().trim();
        return matchesSearch && isCurrentOwner;
      }
      
      // Otherwise it's a regular stakeholder (vendor, contractor, etc.) from settings
      return matchesSearch;
    });
  }, [allAccounts, selectedIds, searchQuery, currentClaimHomeowner]);

  // Choosing a partner adds them to this check's payment list without sharing the
  // check or writing anything; the payment server checks the partnership on send.
  const { partners: selectedPartners, add: selectPartner, remove: unselectPartner, keepOnly } = useSelectedPartners(checkIntakeItemId);

  // A chosen partner whose partnership has ended drops out of the payment list.
  useEffect(() => {
    if (!partnerOptionsLoaded || selectedPartners.length === 0) return;
    keepOnly(new Set((partnerOptions as any[]).map((p) => p.partner_tenant_id)));
  }, [partnerOptionsLoaded, partnerOptions, selectedPartners.length, keepOnly]);

  const visiblePartners = useMemo(() => {
    const query = searchQuery.toLowerCase().trim();
    const chosen = new Set(selectedPartners.map((p) => p.partner_tenant_id));
    return (partnerOptions as any[]).filter(
      (p) => !p.already_added
        && !chosen.has(p.partner_tenant_id)
        && !listedKeys.has(`partner:${String(p.partner_tenant_id).toLowerCase()}`)
        && (!query || String(p.partner_name ?? "").toLowerCase().includes(query)),
    );
  }, [partnerOptions, searchQuery, selectedPartners, listedKeys]);

  const choosePartner = (p: any) => {
    selectPartner({ partner_tenant_id: p.partner_tenant_id, partner_name: p.partner_name || "Partner organization" });
    setPickerOpen(false);
    toast({ title: "Partner added", description: `${p.partner_name || "This partner"} is in the payment list for this check.` });
  };


  const addMut = useMutation({
    mutationFn: async (accountId: string) => {
      const { error } = await supabase.from("check_stakeholders").insert({
        check_intake_item_id: checkIntakeItemId,
        stakeholder_account_id: accountId,
        tenant_id: tenant!.id,
        added_via: "manual",
        added_by: user?.id ?? null,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["check-stakeholders", checkIntakeItemId] });
      qc.invalidateQueries({ queryKey: ["disbursement-accounts", checkIntakeItemId] });
      qc.invalidateQueries({ queryKey: checkAutoPayoutQueryKey(checkIntakeItemId) });
      setPickerOpen(false);
    },
    onError: (e: any) => toast({ title: "We couldn't add the payee. Try again.", description: e.message, variant: "destructive" }),
  });

  const removeMut = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.from("check_stakeholders").delete().eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["check-stakeholders", checkIntakeItemId] });
      qc.invalidateQueries({ queryKey: ["disbursement-accounts", checkIntakeItemId] });
      qc.invalidateQueries({ queryKey: checkAutoPayoutQueryKey(checkIntakeItemId) });
    },
    onError: (e: any) => toast({ title: "We couldn't remove the payee. Try again.", description: e.message, variant: "destructive" }),
  });

  const confirmRemoval = () => {
    const row = pendingRemoval;
    setPendingRemoval(null);
    if (!row) return;
    if (row.kind === "partner") {
      // Shared partners are never offered for removal; unsharing removes them.
      if (row.sharedLive) return;
      if (row.checkStakeholderId) removeMut.mutate(row.checkStakeholderId);
      else if (row.partnerTenantId) unselectPartner(row.partnerTenantId);
      return;
    }
    if (row.checkStakeholderId) removeMut.mutate(row.checkStakeholderId);
  };

  const removing = removeMut.isPending;


  return (
    <div className="space-y-2">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-xs font-medium text-muted-foreground flex items-center gap-1">
          <Users className="h-3 w-3" /> Payees on this check
        </p>
        <div className="flex items-center gap-1.5 flex-wrap sm:justify-end">
          <SendCheckTrackingLinkButton
            claimId={(checkMeta?.claim_id as string | null) ?? null}
            checkIntakeItemId={checkIntakeItemId}
            tenantId={tenant?.id ?? null}
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            label="Tracking link"
          />
          <Button
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            onClick={() => setHomeownerDialogOpen(true)}
            title="Send the homeowner a secure link to link their bank account"
          >
            <Home className="h-3 w-3 mr-1" /> Bank link
          </Button>
          <Popover open={pickerOpen} onOpenChange={(open) => {
            setPickerOpen(open);
            if (!open) setSearchQuery("");
          }}>
            <PopoverTrigger asChild>
              <Button size="sm" variant="outline" className="h-7 text-xs">
                <Plus className="h-3 w-3 mr-1" /> Add
              </Button>
            </PopoverTrigger>
          <PopoverContent className="w-72 p-2" align="end">
            <div className="space-y-2">
              <div className="relative">
                <Search className="absolute left-2 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
                <Input
                  placeholder="Search payees..."
                  className="h-8 pl-8 text-xs"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  autoFocus
                />
              </div>

              {visiblePartners.length > 0 && (
                <div className="space-y-1">
                  <p className="text-[10px] tracking-wide text-muted-foreground px-1">Partner organizations</p>
                  <div className="space-y-1 max-h-40 overflow-y-auto pr-1">
                    {visiblePartners.map((p: any) => (
                      <button
                        key={p.partner_tenant_id}
                        className="w-full text-left p-2 rounded hover:bg-accent text-xs flex items-center justify-between group transition-colors disabled:opacity-50"
                        onClick={() => choosePartner(p)}
                        title={p.payout_ready ? "Add this partner to the payment list" : "Add this partner to the payment list (they may still need to finish payment setup)"}
                      >
                        <span className="min-w-0">
                          <span className="font-medium block truncate group-hover:text-accent-foreground">{p.partner_name}</span>
                          <span className="text-muted-foreground text-[10px]">
                            {p.payout_ready
                              ? `Bank approved${p.last_four ? ` · ${displayCaseOrNull(p.bank_name) ?? "Bank"} ••${p.last_four}` : ""}`
                              : "Bank not verified yet"}
                          </span>
                        </span>
                        <Badge
                          variant="outline"
                          className={`text-[9px] ml-2 shrink-0 ${p.payout_ready ? "border-purple-500/30 text-purple-600 bg-purple-500/10" : ""}`}
                        >
                          <Handshake className="h-2.5 w-2.5 mr-0.5" /> Partner
                        </Badge>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {availableToAdd.length > 0 && (
                <div className="space-y-1">
                  {visiblePartners.length > 0 && (
                    <p className="text-[10px] tracking-wide text-muted-foreground px-1">Saved payees</p>
                  )}
                  <div className="space-y-1 max-h-64 overflow-y-auto pr-1">
                    {availableToAdd.map((a: any) => {
                      const holder = a.custname || a.homeowner_name || a.nickname;
                      // Same-name stakeholders (a payee re-invited, say) are told apart by
                      // their email and whether they finished verification.
                      const email = a.verification_recipient_email || a.homeowner_email || null;
                      const vStatus = (a.verification_status ?? "unverified") as VerificationStatus;
                      return (
                        <button
                          key={a.id}
                          className="w-full text-left p-2 rounded hover:bg-accent text-xs flex items-center justify-between group transition-colors"
                          onClick={() => addMut.mutate(a.id)}
                          disabled={addMut.isPending}
                        >
                          <span className="min-w-0">
                            <span className="font-medium block truncate group-hover:text-accent-foreground">{holder}</span>
                            <span className="text-muted-foreground text-[10px] block truncate">
                              {email ?? "Payment account connected"}
                            </span>
                          </span>
                          <span className="flex flex-col items-end gap-1 ml-2 shrink-0">
                            <Badge variant="outline" className={`text-[9px] ${VERIFICATION_BADGE_CLASS[vStatus]}`} title={VERIFICATION_LABEL[vStatus]}>
                              {VERIFICATION_LABEL[vStatus]}
                            </Badge>
                            <Badge variant="outline" className="text-[9px]">{TYPE_LABELS[a.account_type] ?? a.account_type}</Badge>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {availableToAdd.length === 0 && visiblePartners.length === 0 && (
                <p className="text-xs text-muted-foreground p-2 text-center">
                  {searchQuery ? "No matches found." : "Everyone available is already added."}
                </p>
              )}

              <Button
                size="sm"
                variant="secondary"
                className="w-full h-8 text-xs"
                onClick={() => { setPickerOpen(false); setExternalDialogOpen(true); }}
              >
                <UserPlus className="h-3 w-3 mr-1" /> Add someone new
              </Button>
            </div>
          </PopoverContent>
        </Popover>
        </div>
      </div>

      <SendHomeownerBankLinkDialog
        open={homeownerDialogOpen}
        onOpenChange={setHomeownerDialogOpen}
        checkIntakeItemId={checkIntakeItemId}
        claimId={(checkMeta?.claim_id as string | null) ?? null}
      />

      <AddExternalStakeholderDialog
        open={externalDialogOpen}
        onOpenChange={setExternalDialogOpen}
        checkIntakeItemId={checkIntakeItemId}
        claimId={(checkMeta?.claim_id as string | null) ?? null}
      />



      {activeRows.length === 0 ? (
        <div className="rounded-md border border-dashed p-3 text-xs text-muted-foreground text-center">
          No payees yet. Add one to start sending payments.
        </div>
      ) : (
        <div className="space-y-2">
          {activeRows.map((row) => {
            const acct = row.account;
            const vStatus = (acct?.verification_status ?? "unverified") as VerificationStatus;
            const canPay = !!onPay && (!payableKeys || payableKeys.has(row.key.toLowerCase()));
            return (
              <div key={row.key} data-stakeholder-card className="space-y-2 rounded-2xl border border-border/60 bg-card p-3 text-xs shadow-sm">
                {/* Name and status on top, what was sent under it, the buttons on their own row:
                    nothing overlaps on a phone (owner 2026-12-17). */}
                <div className="flex items-start gap-2">
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                    <span className="font-medium text-sm text-foreground break-words">{row.name}</span>
                    {row.kind === "partner" ? (
                      <Badge variant="outline" className="rounded-full text-[10px] border-purple-500/30 text-purple-600 bg-purple-500/10"
                        title={row.sharedLive ? "Shared on this check; paid as a partner" : "Paid as a partner"}>
                        <Handshake className="h-2.5 w-2.5 mr-0.5" /> Partner
                      </Badge>
                    ) : acct ? (
                      <Badge variant="outline" className={`rounded-full text-[10px] px-1.5 ${VERIFICATION_BADGE_CLASS[vStatus]}`} title={VERIFICATION_LABEL[vStatus]}>
                        {vStatus === "verified" ? <><ShieldCheck className="h-2.5 w-2.5 mr-0.5 inline" /> Verified</> :
                         vStatus === "pending" ? <><MailCheck className="h-2.5 w-2.5 mr-0.5 inline" /> Awaiting</> :
                         vStatus === "locked" ? <><Lock className="h-2.5 w-2.5 mr-0.5 inline" /> Locked</> :
                         vStatus === "admin_override" ? "Override" :
                         "Unverified"}
                      </Badge>
                    ) : null}
                  </div>
                  {!(row.kind === "partner" && row.sharedLive) && (
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-7 w-7 shrink-0 rounded-full"
                      onClick={() => setPendingRemoval(row)}
                      disabled={removing}
                      title="Remove from this check's payees"
                      aria-label={`Remove ${row.name}`}
                    >
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                  {row.kind !== "partner" && (
                    <span>{acct ? "Payment account connected" : "Account details unavailable"}</span>
                  )}
                  <span title="Sent to them on this check so far">
                    Released <span className="font-medium text-foreground">{formatUsdCents(releasedForRow(released, row))}</span>
                  </span>
                </div>
                {((row.checkStakeholderId && fees.available) || canPay || (row.kind === "partner" && row.sharedLive)) && (
                  <div className="flex flex-wrap items-center gap-2">
                    {row.checkStakeholderId && fees.available && (
                      <StakeholderFeeEditor
                        checkId={checkIntakeItemId}
                        checkStakeholderId={row.checkStakeholderId}
                        name={row.name}
                        fee={fees.byId.get(row.checkStakeholderId) ?? null}
                      />
                    )}
                    {canPay && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 rounded-full px-3 text-xs"
                        onClick={() => onPay!(row.key)}
                        title="Enter an amount for them below, then send with the normal confirmation"
                      >
                        <Send className="h-3.5 w-3.5 mr-1" /> Pay
                      </Button>
                    )}
                    {row.kind === "partner" && row.sharedLive && (
                      <span className="basis-full text-[11px] text-muted-foreground" title="Unshare the check to remove them">
                        Shared — unshare to remove
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <AlertDialog open={!!pendingRemoval} onOpenChange={(open) => { if (!open) setPendingRemoval(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {pendingRemoval?.name ?? "this payee"}?</AlertDialogTitle>
            <AlertDialogDescription>
              They are taken off this check's payees and payment list. Payments already sent are not affected.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmRemoval}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
