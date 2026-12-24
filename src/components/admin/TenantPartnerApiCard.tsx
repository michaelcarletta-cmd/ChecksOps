import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, KeyRound, Loader2, Webhook } from "lucide-react";
import { toast as sonnerToast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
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
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SectionCard } from "@/components/settings/SectionCard";
import {
  PARTNER_DEFAULT_NAME,
  PARTNER_LABEL_MAX,
  PARTNER_MAX_ACTIVE_CONNECTIONS,
  PARTNER_WEBHOOK_URL_MAX,
  createPartnerConnection,
  isActivePartnerConnection,
  listPartnerConnections,
  partnerConnectionInputError,
  partnerKeyHint,
  partnerWebhookUrlError,
  revealPartnerWebhookSecret,
  revokePartnerConnection,
  setPartnerWebhook,
  sortPartnerConnections,
  type PartnerConnection,
} from "@/lib/partnerApiConnections";

type Member = { user_id: string; email: string | null; full_name: string | null };

const memberName = (member: Member | undefined, userId: string | null) =>
  member?.full_name || member?.email || (userId ? `User ${userId.slice(0, 8)}` : "No user");

const day = (value: string | null | undefined) => (value ? new Date(value).toLocaleDateString() : null);

/**
 * Tenant Management > Integrations (platform owner only): the company's partner API keys (SQL 187),
 * through the partner-api-connections route. Creating one shows the full key once; the API keeps
 * only a hash of it. A key can be made to see all of the company's checks (SQL 209, for Zapier);
 * that is off unless chosen for that key. Revoking a key stops it at once and cannot be undone. Each active key can carry
 * one webhook address; its signing secret is fetched only when asked for and kept only while its
 * dialog is open.
 */
export function TenantPartnerApiCard({ tenantId, tenantName }: { tenantId: string; tenantName: string }) {
  const qc = useQueryClient();
  const queryKey = ["tenant-partner-api-connections", tenantId];
  const connections = useQuery({
    queryKey,
    enabled: !!tenantId,
    retry: false,
    queryFn: () => listPartnerConnections(supabase, tenantId),
  });
  const members = useQuery({
    queryKey: ["tenant-partner-api-members", tenantId],
    enabled: !!tenantId,
    queryFn: async (): Promise<Member[]> => {
      const { data: rows, error } = await supabase.from("tenant_users").select("user_id").eq("tenant_id", tenantId);
      if (error) throw error;
      const ids = Array.from(new Set((rows ?? []).map((row) => row.user_id).filter(Boolean)));
      if (!ids.length) return [];
      const { data: profiles } = await supabase.from("profiles").select("id, email, full_name").in("id", ids);
      const byId = new Map((profiles ?? []).map((p) => [p.id, p]));
      return ids.map((id) => ({ user_id: id, email: byId.get(id)?.email ?? null, full_name: byId.get(id)?.full_name ?? null }));
    },
  });

  const [partner, setPartner] = useState(PARTNER_DEFAULT_NAME);
  const [label, setLabel] = useState("");
  const [actingUserId, setActingUserId] = useState("");
  const [creating, setCreating] = useState(false);
  const [companyAccess, setCompanyAccess] = useState(false);
  const [newKey, setNewKey] = useState<{ apiKey: string; label: string; companyAccess: boolean } | null>(null);
  const [toRevoke, setToRevoke] = useState<PartnerConnection | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [hookFor, setHookFor] = useState<PartnerConnection | null>(null);
  const [hookAddress, setHookAddress] = useState("");
  const [savedAddress, setSavedAddress] = useState<string | null>(null);
  const [savingHook, setSavingHook] = useState(false);
  const [signingSecret, setSigningSecret] = useState<string | null>(null);
  const [revealing, setRevealing] = useState(false);

  const list = sortPartnerConnections(connections.data ?? []);
  const activeCount = list.filter(isActivePartnerConnection).length;
  const atLimit = activeCount >= PARTNER_MAX_ACTIVE_CONNECTIONS;
  const memberList = members.data ?? [];
  const memberById = new Map(memberList.map((m) => [m.user_id, m]));

  const create = async () => {
    if (creating) return;
    const problem = partnerConnectionInputError({ partner, label, actingUserId });
    if (problem) {
      sonnerToast.error(problem);
      return;
    }
    setCreating(true);
    try {
      const created = await createPartnerConnection(supabase, { tenantId, actingUserId, partner, label, companyAccess });
      setNewKey({ apiKey: created.apiKey, label: created.connection.label, companyAccess: created.companyAccess });
      setLabel("");
      setCompanyAccess(false);
      await qc.invalidateQueries({ queryKey });
    } catch (error) {
      sonnerToast.error((error as Error)?.message || "The API key was not created");
      await qc.invalidateQueries({ queryKey });
    } finally {
      setCreating(false);
    }
  };

  const revoke = async () => {
    if (!toRevoke || revoking) return;
    setRevoking(true);
    try {
      const changed = await revokePartnerConnection(supabase, toRevoke.connection_id);
      sonnerToast.success(changed ? `"${toRevoke.label}" is revoked. Its key no longer works.` : `"${toRevoke.label}" was already revoked.`);
      setToRevoke(null);
      await qc.invalidateQueries({ queryKey });
    } catch (error) {
      sonnerToast.error((error as Error)?.message || "The API key was not revoked");
    } finally {
      setRevoking(false);
    }
  };

  const openHook = (connection: PartnerConnection) => {
    setHookFor(connection);
    setHookAddress(connection.webhook_url ?? "");
    setSavedAddress(connection.webhook_url ?? null);
    setSigningSecret(null);
  };

  const closeHook = () => {
    if (savingHook) return;
    setHookFor(null);
    setHookAddress("");
    setSavedAddress(null);
    setSigningSecret(null);
  };

  const saveHook = async (address: string) => {
    if (!hookFor || savingHook) return;
    const problem = partnerWebhookUrlError(address);
    if (problem) {
      sonnerToast.error(problem);
      return;
    }
    setSavingHook(true);
    try {
      const saved = await setPartnerWebhook(supabase, hookFor.connection_id, address);
      setSavedAddress(saved.webhookUrl);
      setHookAddress(saved.webhookUrl ?? "");
      sonnerToast.success(saved.webhookUrl ? "Webhook address saved." : "Webhook address removed. No events are sent for this key.");
      await qc.invalidateQueries({ queryKey });
    } catch (error) {
      sonnerToast.error((error as Error)?.message || "The webhook address was not saved");
    } finally {
      setSavingHook(false);
    }
  };

  const reveal = async () => {
    if (!hookFor || revealing) return;
    setRevealing(true);
    try {
      setSigningSecret(await revealPartnerWebhookSecret(supabase, hookFor.connection_id));
    } catch (error) {
      sonnerToast.error((error as Error)?.message || "The signing secret could not be shown");
    } finally {
      setRevealing(false);
    }
  };

  const copySecret = async () => {
    if (!signingSecret) return;
    try {
      await navigator.clipboard.writeText(signingSecret);
      sonnerToast.success("Signing secret copied.");
    } catch {
      sonnerToast.error("The secret could not be copied. Select it and copy it by hand.");
    }
  };

  const hookChanged = hookAddress.trim() !== (savedAddress ?? "");

  const copyKey = async () => {
    if (!newKey) return;
    try {
      await navigator.clipboard.writeText(newKey.apiKey);
      sonnerToast.success("API key copied.");
    } catch {
      sonnerToast.error("The key could not be copied. Select it and copy it by hand.");
    }
  };

  return (
    <SectionCard
      title="Partner API"
      icon={<KeyRound className="h-4 w-4 text-primary" />}
      description={`API keys that let a partner system, such as ClaimTitan, file checks for ${tenantName} and read their status. Only the ChecksOps platform owner can create or revoke them.`}
    >
      <div className="space-y-5">
        {connections.isLoading ? (
          <p className="text-xs text-muted-foreground">Loading…</p>
        ) : connections.isError ? (
          <p className="text-xs text-destructive" data-testid="partner-api-load-error">
            {(connections.error as Error)?.message || "Partner API keys could not be loaded"}
          </p>
        ) : list.length === 0 ? (
          <p className="text-sm text-muted-foreground">No API keys yet.</p>
        ) : (
          <ul className="divide-y rounded-md border" data-testid="partner-api-connections">
            {list.map((connection) => {
              const active = isActivePartnerConnection(connection);
              const lastUsed = day(connection.last_used_at);
              return (
                <li key={connection.connection_id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium break-words">{connection.label}</span>
                      <Badge variant={active ? "default" : "secondary"}>{active ? "Active" : "Revoked"}</Badge>
                      <Badge variant="outline">{connection.partner}</Badge>
                    </div>
                    <p className="font-mono text-xs text-muted-foreground break-all">{partnerKeyHint(connection.key_id)}</p>
                    <p className="text-xs text-muted-foreground">
                      Acts as {memberName(memberById.get(connection.acting_user_id ?? ""), connection.acting_user_id)}
                      {day(connection.created_at) ? ` · Created ${day(connection.created_at)}` : ""}
                      {active
                        ? ` · ${lastUsed ? `Last used ${lastUsed}` : "Never used"}`
                        : day(connection.revoked_at) ? ` · Revoked ${day(connection.revoked_at)}` : ""}
                    </p>
                    {active && (
                      <p className="text-xs text-muted-foreground break-all" data-testid="partner-api-webhook-line">
                        {connection.webhook_url ? `Webhook: ${connection.webhook_url}` : "No webhook address"}
                      </p>
                    )}
                  </div>
                  {active && (
                    <div className="flex flex-wrap gap-2">
                      <Button type="button" variant="outline" size="sm" onClick={() => openHook(connection)}>
                        <Webhook className="mr-1 h-4 w-4" /> Webhook
                      </Button>
                      <Button type="button" variant="outline" size="sm" onClick={() => setToRevoke(connection)}>
                        Revoke
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        <div className="space-y-3 rounded-md border p-3">
          <p className="text-sm font-medium">Create an API key</p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor="partner-api-partner" className="text-xs">Partner</Label>
              <Input
                id="partner-api-partner"
                value={partner}
                disabled={creating}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => setPartner(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="partner-api-label" className="text-xs">Label</Label>
              <Input
                id="partner-api-label"
                value={label}
                maxLength={PARTNER_LABEL_MAX}
                placeholder="ClaimTitan production"
                disabled={creating}
                onChange={(e) => setLabel(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="partner-api-acting-user" className="text-xs">Acts as</Label>
              <Select value={actingUserId} onValueChange={setActingUserId} disabled={creating || memberList.length === 0}>
                <SelectTrigger id="partner-api-acting-user">
                  <SelectValue placeholder={members.isLoading ? "Loading…" : memberList.length ? "Choose a user" : "No users yet"} />
                </SelectTrigger>
                <SelectContent>
                  {memberList.map((member) => (
                    <SelectItem key={member.user_id} value={member.user_id}>{memberName(member, member.user_id)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="flex items-start gap-2">
            <Checkbox
              id="partner-api-company-access"
              className="mt-0.5"
              checked={companyAccess}
              disabled={creating}
              aria-describedby="partner-api-company-access-help"
              data-testid="partner-api-company-access"
              onCheckedChange={(checked) => setCompanyAccess(checked === true)}
            />
            <div className="space-y-1">
              <Label htmlFor="partner-api-company-access" className="text-xs">Can see all of this company's checks</Label>
              <p id="partner-api-company-access-help" className="text-xs text-muted-foreground">
                Zapier needs this. Leave it off and the key only sees the checks it files. It cannot be changed later: revoke the key and create another.
              </p>
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            Checks the partner files are recorded as filed by the user you choose, who must belong to this company.
            {atLimit ? ` This company has ${PARTNER_MAX_ACTIVE_CONNECTIONS} active keys, the most allowed. Revoke one first.` : ""}
          </p>
          <div className="flex justify-end">
            <Button type="button" size="sm" onClick={() => { void create(); }} disabled={creating || atLimit || connections.isError}>
              {creating ? <><Loader2 className="mr-1 h-4 w-4 animate-spin" /> Creating…</> : "Create API key"}
            </Button>
          </div>
        </div>
      </div>

      <Dialog open={!!newKey} onOpenChange={(open) => { if (!open) setNewKey(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Copy this API key now</DialogTitle>
            <DialogDescription>
              This is the only time the key for "{newKey?.label}" is shown. ChecksOps does not keep it. If it is lost, revoke it and create another.
            </DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2">
            <Input readOnly value={newKey?.apiKey ?? ""} className="font-mono text-xs" data-testid="partner-api-new-key" onFocus={(e) => e.currentTarget.select()} />
            <Button type="button" variant="outline" size="icon" aria-label="Copy API key" onClick={() => { void copyKey(); }}>
              <Copy className="h-4 w-4" />
            </Button>
          </div>
          <p className="text-xs text-muted-foreground" data-testid="partner-api-new-key-access">
            {newKey?.companyAccess ? `This key sees all of ${tenantName}'s checks.` : "This key only sees the checks it files."}
          </p>
          <p className="text-xs text-muted-foreground">
            The partner sends it with every request as: Authorization: Bearer followed by the key. Send it to the partner through a secure channel, not by email.
          </p>
          <DialogFooter>
            <Button type="button" onClick={() => setNewKey(null)}>I have copied it</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!hookFor} onOpenChange={(open) => { if (!open) closeHook(); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Webhook for "{hookFor?.label}"</DialogTitle>
            <DialogDescription>
              ChecksOps sends this key's events, such as a check changing status, to one address the partner gives you. Leave it empty to send nothing.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1">
            <Label htmlFor="partner-api-webhook-address" className="text-xs">Webhook address</Label>
            <Input
              id="partner-api-webhook-address"
              type="url"
              inputMode="url"
              value={hookAddress}
              maxLength={PARTNER_WEBHOOK_URL_MAX}
              placeholder="https://partner.example.com/checksops/events"
              disabled={savingHook}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              data-testid="partner-api-webhook-address"
              onChange={(e) => setHookAddress(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">It must start with https://.</p>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            {savedAddress && (
              <Button type="button" variant="outline" size="sm" disabled={savingHook} onClick={() => { void saveHook(""); }}>
                Remove address
              </Button>
            )}
            <Button type="button" size="sm" disabled={savingHook || !hookChanged} onClick={() => { void saveHook(hookAddress); }}>
              {savingHook ? <><Loader2 className="mr-1 h-4 w-4 animate-spin" /> Saving…</> : "Save address"}
            </Button>
          </div>
          <div className="space-y-2 rounded-md border p-3">
            <p className="text-sm font-medium">Signing secret</p>
            <p className="text-xs text-muted-foreground">
              The partner uses it to check that an event really came from ChecksOps (the ChecksOps-Signature header). It belongs to this key only. Send it to the partner through a secure channel, not by email.
            </p>
            {signingSecret ? (
              <div className="flex items-center gap-2">
                <Input readOnly value={signingSecret} className="font-mono text-xs" data-testid="partner-api-webhook-secret" onFocus={(e) => e.currentTarget.select()} />
                <Button type="button" variant="outline" size="icon" aria-label="Copy signing secret" onClick={() => { void copySecret(); }}>
                  <Copy className="h-4 w-4" />
                </Button>
              </div>
            ) : (
              <Button type="button" variant="outline" size="sm" disabled={revealing} onClick={() => { void reveal(); }}>
                {revealing ? <><Loader2 className="mr-1 h-4 w-4 animate-spin" /> Loading…</> : "Show signing secret"}
              </Button>
            )}
          </div>
          <DialogFooter>
            <Button type="button" disabled={savingHook} onClick={closeHook}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!toRevoke} onOpenChange={(open) => { if (!open && !revoking) setToRevoke(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke "{toRevoke?.label}"?</AlertDialogTitle>
            <AlertDialogDescription>
              The key stops working at once and {toRevoke?.partner} can no longer file or read checks for {tenantName} with it. This cannot be undone; checks already filed are kept.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revoking}>Keep key</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={revoking}
              onClick={(e) => { e.preventDefault(); void revoke(); }}
            >
              {revoking ? "Revoking…" : "Revoke key"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SectionCard>
  );
}
