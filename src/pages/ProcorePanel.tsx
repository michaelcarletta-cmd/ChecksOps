import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { Link2, Loader2, Search, Unlink } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAuth } from "@/hooks/useAuth";
import { usePanelMemberships, useProcorePanel } from "@/hooks/useProcorePanel";
import { isAwsStaging } from "@/lib/awsStaging";
import { clearPendingAwsEmailOtp, startAwsEmailOtp, verifyAwsEmailOtp } from "@/lib/awsPasswordless";
import {
  PROCORE_PANEL_TENANT_KEY,
  panelAmount,
  panelJobDetail,
  panelJobKind,
  panelTenantChoice,
  procorePanelParams,
  type PanelJob,
} from "@/lib/procorePanel";

const errorText = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

const readRemembered = () => {
  try {
    return localStorage.getItem(PROCORE_PANEL_TENANT_KEY);
  } catch {
    return null;
  }
};

/**
 * /integrations/procore/panel: ChecksOps in a Procore side panel next to a project. Shows the claim
 * or cash job the project is linked to and its checks; links or unlinks it. Procore puts the company
 * and project ids in the address. Sign-in happens inside the panel (email code), because a panel
 * cannot see a ChecksOps session from another browser tab.
 */
export default function ProcorePanel() {
  const location = useLocation();
  const params = procorePanelParams(location.search);
  const { user, loading } = useAuth();

  return (
    <div className="min-h-screen bg-background p-4 text-sm">
      <div className="mb-4 flex items-center justify-between">
        <h1 className="text-base font-semibold">ChecksOps</h1>
        {user ? <span className="truncate text-xs text-muted-foreground">{user.email}</span> : null}
      </div>
      {params.kind === "invalid" ? (
        <p className="text-muted-foreground">Open this panel from a project in Procore.</p>
      ) : loading ? (
        <Loader2 className="mx-auto h-5 w-5 animate-spin text-muted-foreground" />
      ) : !user ? (
        <PanelSignIn />
      ) : (
        <PanelForUser userId={user.id} companyId={params.companyId} projectId={params.projectId} />
      )}
    </div>
  );
}

function PanelSignIn() {
  const [email, setEmail] = useState("");
  const [session, setSession] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!isAwsStaging()) {
    return <p className="text-muted-foreground">The Procore panel is not available here yet.</p>;
  }

  const start = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const pending = await startAwsEmailOtp(email);
      setEmail(pending.email);
      setSession(pending.session);
    } catch (err) {
      setError(errorText(err, "We could not send a code. Try again."));
    } finally {
      setBusy(false);
    }
  };

  const verify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session) return;
    setBusy(true);
    setError(null);
    try {
      await verifyAwsEmailOtp(email, session, code, { authClient: supabase as never });
      clearPendingAwsEmailOtp();
      // Reload so the session is read before anything else runs, as the login page does.
      window.location.reload();
    } catch (err) {
      setError(errorText(err, "That code did not work. Request a new code and try again."));
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <p className="text-muted-foreground">Sign in to ChecksOps to see this project's job and checks.</p>
      {session ? (
        <form onSubmit={verify} className="space-y-2">
          <Label htmlFor="panel-code">Code sent to {email}</Label>
          <Input id="panel-code" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} />
          <Button type="submit" size="sm" disabled={busy || !code.trim()}>Sign in</Button>
        </form>
      ) : (
        <form onSubmit={start} className="space-y-2">
          <Label htmlFor="panel-email">Email</Label>
          <Input id="panel-email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          <Button type="submit" size="sm" disabled={busy || !email.trim()}>Email me a code</Button>
        </form>
      )}
      {error ? <p className="text-destructive">{error}</p> : null}
    </div>
  );
}

function PanelForUser({ userId, companyId, projectId }: { userId: string; companyId: string; projectId: string }) {
  const memberships = usePanelMemberships(userId);
  const [tenantId, setTenantId] = useState<string | null>(null);

  useEffect(() => {
    if (memberships.data) setTenantId((current) => current ?? panelTenantChoice(memberships.data, readRemembered()));
  }, [memberships.data]);

  if (memberships.isLoading) return <Loader2 className="mx-auto h-5 w-5 animate-spin text-muted-foreground" />;
  if (memberships.error) return <p className="text-destructive">{errorText(memberships.error, "We could not load your companies.")}</p>;
  const list = memberships.data ?? [];
  if (!list.length) return <p className="text-muted-foreground">This sign-in is not a member of any ChecksOps company.</p>;

  const choose = (id: string) => {
    setTenantId(id);
    try {
      localStorage.setItem(PROCORE_PANEL_TENANT_KEY, id);
    } catch {
      /* remembered for this visit only */
    }
  };

  return (
    <div className="space-y-4">
      {list.length > 1 ? (
        <div className="space-y-1">
          <Label htmlFor="panel-company">ChecksOps company</Label>
          <select
            id="panel-company"
            className="w-full rounded-md border border-input bg-background px-2 py-1.5"
            value={tenantId ?? ""}
            onChange={(e) => choose(e.target.value)}
          >
            <option value="" disabled>Choose a company</option>
            {list.map((m) => <option key={m.tenantId} value={m.tenantId}>{m.name}</option>)}
          </select>
        </div>
      ) : null}
      {tenantId ? <PanelProject tenantId={tenantId} companyId={companyId} projectId={projectId} /> : null}
    </div>
  );
}

function PanelProject({ tenantId, companyId, projectId }: { tenantId: string; companyId: string; projectId: string }) {
  const [search, setSearch] = useState("");
  const [typed, setTyped] = useState("");
  const { panel, jobs, link, unlink } = useProcorePanel(tenantId, companyId, projectId, search);

  useEffect(() => {
    const t = setTimeout(() => setSearch(typed), 300);
    return () => clearTimeout(t);
  }, [typed]);

  if (panel.isLoading) return <Loader2 className="mx-auto h-5 w-5 animate-spin text-muted-foreground" />;
  if (panel.error) return <p className="text-destructive">{errorText(panel.error, "We could not load this project.")}</p>;
  const state = panel.data!;
  const writeError = link.error || unlink.error;

  if (state.link && state.job) {
    const job = state.job;
    return (
      <div className="space-y-4">
        <div className="rounded-md border p-3">
          <div className="flex items-center gap-2">
            <Badge variant="secondary">{panelJobKind(job.type)}</Badge>
            {job.status ? <span className="text-xs text-muted-foreground">{job.status}</span> : null}
          </div>
          <p className="mt-2 font-medium">{job.title}</p>
          {panelJobDetail(job) ? <p className="text-xs text-muted-foreground">{panelJobDetail(job)}</p> : null}
          <Button className="mt-3" size="sm" variant="outline" disabled={unlink.isPending} onClick={() => unlink.mutate()}>
            <Unlink className="mr-1 h-3.5 w-3.5" /> Unlink
          </Button>
        </div>
        <div>
          <h2 className="mb-2 font-semibold">Checks</h2>
          {state.checks.length ? (
            <ul className="divide-y rounded-md border">
              {state.checks.map((c) => (
                <li key={c.id} className="flex items-center justify-between gap-2 p-2">
                  <div className="min-w-0">
                    <p className="truncate">{c.carrier_name || "Check"}{c.check_number ? ` #${c.check_number}` : ""}</p>
                    <p className="text-xs text-muted-foreground">{c.deposited_at ? "Deposited" : c.status || c.check_stage || ""}</p>
                  </div>
                  <span className="font-medium tabular-nums">{panelAmount(c.amount)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground">No checks on this job yet.</p>
          )}
        </div>
        {writeError ? <p className="text-destructive">{errorText(writeError, "That did not work. Try again.")}</p> : null}
      </div>
    );
  }

  const pick = (job: PanelJob) => link.mutate(job);
  return (
    <div className="space-y-3">
      <p className="text-muted-foreground">This Procore project is not linked to a ChecksOps claim or job yet. Pick one:</p>
      <div className="relative">
        <Search className="absolute left-2 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
        <Input className="pl-7" placeholder="Search claims and jobs" value={typed} onChange={(e) => setTyped(e.target.value)} />
      </div>
      {jobs.isLoading ? (
        <Loader2 className="mx-auto h-5 w-5 animate-spin text-muted-foreground" />
      ) : jobs.error ? (
        <p className="text-destructive">{errorText(jobs.error, "We could not load your claims and jobs.")}</p>
      ) : (jobs.data ?? []).length ? (
        <ul className="divide-y rounded-md border">
          {(jobs.data ?? []).map((job) => (
            <li key={`${job.type}:${job.id}`} className="flex items-center justify-between gap-2 p-2">
              <div className="min-w-0">
                <p className="truncate font-medium">{job.title}</p>
                <p className="truncate text-xs text-muted-foreground">{panelJobKind(job.type)}{panelJobDetail(job) ? ` · ${panelJobDetail(job)}` : ""}</p>
              </div>
              <Button size="sm" variant="outline" disabled={link.isPending} onClick={() => pick(job)}>
                <Link2 className="mr-1 h-3.5 w-3.5" /> Link
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground">No claims or jobs match.</p>
      )}
      {writeError ? <p className="text-destructive">{errorText(writeError, "That did not work. Try again.")}</p> : null}
    </div>
  );
}
