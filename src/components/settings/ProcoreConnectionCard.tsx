import { useState } from "react";
import { HardHat, Loader2 } from "lucide-react";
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
import { useToast } from "@/hooks/use-toast";
import { useProcoreConnection } from "@/hooks/useProcoreConnection";
import { PROCORE_DESCRIPTION, PROCORE_TITLE, procoreConnectedLine } from "@/lib/procoreConnection";
import { SectionCard } from "./SectionCard";

/**
 * Settings → Partners card: connect this company's Procore account, see which Procore user it is
 * connected as, list its Procore projects (read-only), or disconnect. Any member of the company may
 * use it. Not shown where the server has no Procore app configured.
 */
export function ProcoreConnectionCard({ tenantId }: { tenantId: string }) {
  const { toast } = useToast();
  const { status, connect, disconnect, projects, connected, unavailable } = useProcoreConnection(tenantId);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);

  if (unavailable) return null;

  const fail = (title: string) => (error: unknown) => toast({
    title,
    description: error instanceof Error ? error.message : String(error),
    variant: "destructive",
  });

  const connectedLine = procoreConnectedLine(status.data);

  return (
    <SectionCard
      title={PROCORE_TITLE}
      icon={<HardHat className="h-4 w-4 text-primary" />}
      description={PROCORE_DESCRIPTION}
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
      ) : connected ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary">Connected</Badge>
            {connectedLine && <span className="text-sm text-muted-foreground">{connectedLine}</span>}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={projects.isFetching}
              onClick={() => projects.refetch().then((r) => { if (r.error) fail("We couldn't load your Procore projects")(r.error); })}
            >
              {projects.isFetching && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Show Procore projects
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={disconnect.isPending}
              onClick={() => setConfirmDisconnect(true)}
            >
              Disconnect
            </Button>
          </div>
          {projects.data && (
            projects.data.length === 0 ? (
              <p className="text-sm text-muted-foreground">This Procore user cannot see any companies.</p>
            ) : (
              <div className="space-y-3">
                {projects.data.map((company) => (
                  <div key={String(company.id)} className="rounded-lg border border-border/70 p-3">
                    <p className="text-sm font-medium">{company.name || `Company ${company.id}`}</p>
                    {company.projects_error ? (
                      <p className="text-xs text-destructive">Procore did not return this company's projects.</p>
                    ) : company.projects.length === 0 ? (
                      <p className="text-xs text-muted-foreground">No projects.</p>
                    ) : (
                      <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
                        {company.projects.map((p) => (
                          <li key={String(p.id)}>
                            {p.project_number ? `${p.project_number} · ` : ""}
                            {p.name || `Project ${p.id}`}
                            {p.city || p.state_code ? ` — ${[p.city, p.state_code].filter(Boolean).join(", ")}` : ""}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))}
              </div>
            )
          )}
        </div>
      ) : (
        <div className="space-y-2">
          <Button
            size="sm"
            disabled={connect.isPending}
            onClick={() => connect.mutate(undefined, { onError: fail("We couldn't start the Procore sign-in") })}
          >
            {connect.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Connect Procore
          </Button>
          <p className="text-xs text-muted-foreground">
            You will sign in to Procore and approve ChecksOps, then come back here.
          </p>
        </div>
      )}

      <AlertDialog open={confirmDisconnect} onOpenChange={setConfirmDisconnect}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect Procore?</AlertDialogTitle>
            <AlertDialogDescription>
              ChecksOps will stop reading from your Procore account. You can connect again any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it connected</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => disconnect.mutate(undefined, {
                onSuccess: () => toast({ title: "Procore is disconnected" }),
                onError: fail("We couldn't disconnect Procore"),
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
