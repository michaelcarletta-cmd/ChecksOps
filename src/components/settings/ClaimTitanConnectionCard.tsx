import { useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { FileStack, Loader2 } from "lucide-react";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { useClaimTitanConnection } from "@/hooks/useClaimTitanConnection";
import {
  CLAIMTITAN_DESCRIPTION,
  CLAIMTITAN_NOTES_LABEL,
  CLAIMTITAN_TITLE,
  CLAIMTITAN_USER_ADVICE,
  claimTitanClaimLine,
  claimTitanConnectedLine,
  claimTitanImportLine,
  claimTitanLinkLine,
  claimTitanNotesAdvice,
  claimTitanNotesLines,
  claimTitanReviewReason,
  claimTitanState,
  type ClaimTitanClaim,
  type ClaimTitanTeam,
} from "@/lib/claimTitanConnection";
import { SectionCard } from "./SectionCard";

/** At most this many claims are listed per group; the counts cover them all. */
const LIST_LIMIT = 25;

/**
 * Settings → Partners card: connect one ClaimTitan team (a ClaimTitan user's email and password; the password is sent
 * once and kept nowhere), see the connection, preview how ClaimTitan's open claims match this company's claims, link the
 * exact matches (the preview also lists the claims already linked, each with a link to its ChecksOps claim), link a needs-review claim to one of its candidates, turn check-update notes on or off (Phase B, shown
 * only where the server reports notes), or disconnect. Any member of the company may use it.
 * Not shown where the server has no ClaimTitan configuration.
 */
export function ClaimTitanConnectionCard({ tenantId }: { tenantId: string }) {
  const { toast } = useToast();
  const { status, connect, selectTeam, disconnect, preview, runImport, link, setNotes, unavailable } = useClaimTitanConnection(tenantId);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [teams, setTeams] = useState<ClaimTitanTeam[] | null>(null);
  const [teamId, setTeamId] = useState<string>("");
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);

  if (unavailable) return null;

  const fail = (title: string) => (error: unknown) => toast({
    title,
    description: error instanceof Error ? error.message : String(error),
    variant: "destructive",
  });

  const submitLogin = (event: FormEvent) => {
    event.preventDefault();
    const sent = { email: email.trim(), password };
    // The password leaves this form with the one request and is cleared at once, whatever the answer.
    setPassword("");
    connect.mutate(sent, {
      onSuccess: (result) => {
        if (result.kind === "pick_team") {
          setTeams(result.teams);
          setTeamId(String(result.teams[0]?.id ?? ""));
          return;
        }
        setEmail("");
        toast({ title: "ClaimTitan is connected" });
      },
      onError: fail("We couldn't connect ClaimTitan"),
    });
  };

  const submitTeam = (event: FormEvent) => {
    event.preventDefault();
    const id = Number(teamId);
    if (!Number.isSafeInteger(id) || id <= 0) return;
    selectTeam.mutate(id, {
      onSuccess: () => {
        setTeams(null);
        setEmail("");
        toast({ title: "ClaimTitan is connected" });
      },
      onError: (error) => {
        setTeams(null);
        fail("We couldn't finish connecting ClaimTitan")(error);
      },
    });
  };

  const state = claimTitanState(status.data);
  const connectedLine = claimTitanConnectedLine(status.data);
  const links = status.data?.links;
  const notes = status.data?.notes ?? null;
  const notesLines = claimTitanNotesLines(notes);

  const loginForm = teams ? (
    <form className="space-y-3" onSubmit={submitTeam}>
      <p className="text-sm">This ClaimTitan user is on more than one team. Pick the team to connect.</p>
      <RadioGroup value={teamId} onValueChange={setTeamId}>
        {teams.map((team) => (
          <div key={team.id} className="flex items-center gap-2">
            <RadioGroupItem value={String(team.id)} id={`claimtitan-team-${team.id}`} />
            <Label htmlFor={`claimtitan-team-${team.id}`}>{team.name}</Label>
          </div>
        ))}
      </RadioGroup>
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={selectTeam.isPending || !teamId}>
          {selectTeam.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          Connect this team
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={selectTeam.isPending} onClick={() => setTeams(null)}>
          Cancel
        </Button>
      </div>
    </form>
  ) : (
    <form className="space-y-3" onSubmit={submitLogin} autoComplete="off">
      <p className="text-xs text-muted-foreground">{CLAIMTITAN_USER_ADVICE}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="claimtitan-email">ClaimTitan email</Label>
          <Input
            id="claimtitan-email"
            type="email"
            autoComplete="off"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="claimtitan-password">ClaimTitan password</Label>
          <Input
            id="claimtitan-password"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </div>
      </div>
      <Button type="submit" size="sm" disabled={connect.isPending || !email.trim() || !password}>
        {connect.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
        {state === "needs_reconnect" ? "Reconnect ClaimTitan" : "Connect ClaimTitan"}
      </Button>
    </form>
  );

  const group = (title: string, items: ClaimTitanClaim[], render: (claim: ClaimTitanClaim) => ReactNode) => (
    items.length === 0 ? null : (
      <div className="space-y-1">
        <p className="text-sm font-medium">{title} ({items.length})</p>
        <ul className="space-y-1 text-xs text-muted-foreground">
          {items.slice(0, LIST_LIMIT).map((claim) => (
            <li key={claim.ct_claim_id} className="rounded-md border border-border/60 px-2 py-1">
              <span className="font-medium text-foreground">{claim.claim_number || `ClaimTitan claim ${claim.ct_claim_id}`}</span>
              {claimTitanClaimLine(claim) && <span> · {claimTitanClaimLine(claim)}</span>}
              {render(claim)}
            </li>
          ))}
        </ul>
        {items.length > LIST_LIMIT && <p className="text-xs text-muted-foreground">And {items.length - LIST_LIMIT} more.</p>}
      </div>
    )
  );

  const previewData = preview.data;
  const byCategory = (category: ClaimTitanClaim["category"]) => (previewData?.claims || []).filter((c) => c.category === category);

  return (
    <SectionCard
      title={CLAIMTITAN_TITLE}
      icon={<FileStack className="h-4 w-4 text-primary" />}
      description={CLAIMTITAN_DESCRIPTION}
    >
      {status.isLoading ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading…
        </div>
      ) : status.isError ? (
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm text-destructive">
            {status.error instanceof Error ? status.error.message : "We could not load this. Try again."}
          </p>
          <Button variant="outline" size="sm" onClick={() => status.refetch()}>Try again</Button>
        </div>
      ) : state === "connected" ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary">Connected</Badge>
            {connectedLine && <span className="text-sm text-muted-foreground">{connectedLine}</span>}
            {links && <span className="text-sm text-muted-foreground">· {links.linked} linked {links.linked === 1 ? "claim" : "claims"}</span>}
          </div>
          {notes && (
            <div className="space-y-2 rounded-lg border border-border/70 p-3">
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor="claimtitan-notes" className="text-sm font-medium">{CLAIMTITAN_NOTES_LABEL}</Label>
                <Switch
                  id="claimtitan-notes"
                  checked={notes.enabled}
                  disabled={setNotes.isPending}
                  onCheckedChange={(enabled) => setNotes.mutate(enabled, {
                    onSuccess: () => toast({ title: enabled ? "ClaimTitan notes are on" : "ClaimTitan notes are off" }),
                    onError: fail("We couldn't change ClaimTitan notes"),
                  })}
                />
              </div>
              <p className="text-xs text-muted-foreground">{claimTitanNotesAdvice(status.data?.connection?.ct_user_email)}</p>
              {notesLines.map((line) => (
                <p key={line} className="text-xs text-muted-foreground">{line}</p>
              ))}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={preview.isFetching}
              onClick={() => preview.refetch().then((r) => { if (r.error) fail("We couldn't read your ClaimTitan claims")(r.error); })}
            >
              {preview.isFetching && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Preview import
            </Button>
            <Button variant="ghost" size="sm" disabled={disconnect.isPending} onClick={() => setConfirmDisconnect(true)}>
              Disconnect
            </Button>
          </div>

          {previewData && (
            <div className="space-y-3 rounded-lg border border-border/70 p-3">
              <p className="text-sm">
                {previewData.summary.match} to link · {previewData.summary.needs_review} need review · {previewData.summary.new} not in
                ChecksOps · {previewData.summary.linked} already linked
              </p>
              {previewData.more && (
                <p className="text-xs text-muted-foreground">
                  ClaimTitan has more open claims than one preview reads. Import these, then preview again for the rest.
                </p>
              )}
              {group("Already linked", byCategory("linked"), (claim) => (
                <p className="mt-1">
                  {claimTitanLinkLine(claim)}
                  {claim.claim_id && (
                    <>
                      {" · "}
                      <Link to={`/claims/${claim.claim_id}`} className="underline underline-offset-2">Open the ChecksOps claim</Link>
                    </>
                  )}
                </p>
              ))}
              {group("Will be linked", byCategory("match"), () => null)}
              {group("Needs review", byCategory("needs_review"), (claim) => (
                <div className="mt-1 space-y-1">
                  <p>{claimTitanReviewReason(claim.reason)}</p>
                  {claim.reason === "several_claims_match" && claim.candidates.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {claim.candidates.map((candidate) => (
                        <Button
                          key={candidate.claim_id}
                          variant="outline"
                          size="sm"
                          className="h-7 text-xs"
                          disabled={link.isPending}
                          onClick={() => link.mutate({ ctClaimId: claim.ct_claim_id, claimId: candidate.claim_id }, {
                            onSuccess: () => {
                              toast({ title: "Claim linked" });
                              preview.refetch();
                            },
                            onError: fail("We couldn't link that claim"),
                          })}
                        >
                          Link to {candidate.claim_number || "this claim"}
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
              ))}
              {group("Not in ChecksOps yet", byCategory("new"), () => (
                <p className="mt-1">ChecksOps cannot create claims from ClaimTitan yet. Add the claim in ChecksOps and preview again.</p>
              ))}
              {previewData.summary.match > 0 ? (
                <Button
                  size="sm"
                  disabled={runImport.isPending}
                  onClick={() => runImport.mutate(undefined, {
                    onSuccess: (result) => toast({ title: "ClaimTitan claims linked", description: claimTitanImportLine(result) }),
                    onError: fail("We couldn't link your ClaimTitan claims"),
                  })}
                >
                  {runImport.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  Link {previewData.summary.match} matching {previewData.summary.match === 1 ? "claim" : "claims"}
                </Button>
              ) : (
                <p className="text-xs text-muted-foreground">Nothing to link right now.</p>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {state === "needs_reconnect" && (
            <div className="space-y-1">
              <Badge variant="destructive">Needs reconnect</Badge>
              <p className="text-sm text-muted-foreground">
                ClaimTitan no longer accepts the saved sign-in{connectedLine ? ` for ${connectedLine}` : ""}. Sign in again to reconnect.
              </p>
            </div>
          )}
          {loginForm}
        </div>
      )}

      <AlertDialog open={confirmDisconnect} onOpenChange={setConfirmDisconnect}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect ClaimTitan?</AlertDialogTitle>
            <AlertDialogDescription>
              ChecksOps will sign out of ClaimTitan and stop reading from it. Your claims and their links stay. You can connect
              again any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it connected</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => disconnect.mutate(undefined, {
                onSuccess: () => toast({ title: "ClaimTitan is disconnected" }),
                onError: fail("We couldn't disconnect ClaimTitan"),
              })}
            >
              Disconnect
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SectionCard>
  );
}
