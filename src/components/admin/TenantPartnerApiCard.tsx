import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, KeyRound, Loader2 } from "lucide-react";
import { toast as sonnerToast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
  createPartnerConnection,
  isActivePartnerConnection,
  listPartnerConnections,
  partnerConnectionInputError,
  partnerKeyHint,
  revokePartnerConnection,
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
 * only a hash of it. Revoking a key stops it at once and cannot be undone.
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
  const [newKey, setNewKey] = useState<{ apiKey: string; label: string } | null>(null);
  const [toRevoke, setToRevoke] = useState<PartnerConnection | null>(null);
  const [revoking, setRevoking] = useState(false);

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
      const created = await createPartnerConnection(supabase, { tenantId, actingUserId, partner, label });
      setNewKey({ apiKey: created.apiKey, label: created.connection.label });
      setLabel("");
      await qc.invalidateQueries({ queryKey });
    } catch (error) {
      sonnerToast.error((error as Error)?.message || "The API key was not created");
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
                  </div>
                  {active && (
                    <Button type="button" variant="outline" size="sm" onClick={() => setToRevoke(connection)}>
                      Revoke
                    </Button>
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
          <p className="text-xs text-muted-foreground">
            The partner sends it with every request as: Authorization: Bearer followed by the key. Send it to the partner through a secure channel, not by email.
          </p>
          <DialogFooter>
            <Button type="button" onClick={() => setNewKey(null)}>I have copied it</Button>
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
