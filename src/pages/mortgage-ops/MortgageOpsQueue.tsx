import { useEffect, useState, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { mortgageSupabase as supabase, mortgageUsesAwsBackend } from "@/integrations/supabase/mortgageClient";
import { useMortgageAuth } from "@/hooks/useMortgageAuth";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "sonner";
import { Building2, LogOut, Inbox, CheckCircle2, Loader2, Clock, Eye, BookUser } from "lucide-react";
import { formatDistanceToNow } from "date-fns";
import { MortgageOpsRequestDetail } from "./MortgageOpsRequestDetail";
import { MortgageOpsDirectory } from "./MortgageOpsDirectory";
import mortgageOpsLogo from "@/assets/mortgage-ops-logo.png";
import { SettingsPageShell } from "@/components/settings/SettingsPageShell";
import { SettingsHero } from "@/components/settings/SettingsHero";
import { useAwsPollingFallback } from "@/hooks/useAwsPollingFallback";
import { ensureMortgageDeskReturnMessage } from "@/hooks/useMortgageDeskReturnAlert";
import { buildMortgageDeskCompletedMessage, mortgageDeskCompletionPostedByClient } from "@/lib/mortgageDeskReturn";
import { buildMortgageDeskNoteMessage } from "@/lib/mortgageDeskWrites";
import { fetchQueueList, MORTGAGE_QUEUE_COMPLETED_STEP, queueCountLabel, type QueueList, type QueuePage } from "@/lib/mortgageOpsQueuePaging";

interface Request {
  id: string;
  tenant_id: string;
  check_intake_item_id: string | null;
  claim_id: string | null;
  mortgage_company: string | null;
  mortgage_servicer: string | null;
  loan_number: string | null;
  status: string;
  assigned_employee_id: string | null;
  requested_by: string | null;
  flat_fee_cents: number | null;
  notes: string | null;
  work_notes: string | null;
  created_at: string;
  accepted_at: string | null;
  completed_at: string | null;
  homeowner_name: string | null;
  insurance_company: string | null;
  tenant_name?: string | null;
  check_amount?: number | null;
}

/** A row as the queue reads it, with its tenant name and check amount embedded. */
type RawRequest = Request & { tenants?: { name?: string | null } | null; check?: { amount?: number | null } | null };

export default function MortgageOpsQueue() {
  const { user, userRole, signOut, loading: authLoading } = useMortgageAuth();
  const navigate = useNavigate();
  const [available, setAvailable] = useState<Request[]>([]);
  const [mine, setMine] = useState<Request[]>([]);
  const [completed, setCompleted] = useState<Request[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notesById, setNotesById] = useState<Record<string, string>>({});
  const [detailId, setDetailId] = useState<string | null>(null);
  const [completedLimit, setCompletedLimit] = useState(MORTGAGE_QUEUE_COMPLETED_STEP);
  const emptyMeta = { total: null as number | null, incomplete: false };
  const [listMeta, setListMeta] = useState({ available: emptyMeta, mine: emptyMeta, completed: emptyMeta });

  useEffect(() => {
    if (authLoading) return;
    if (!user) {
      navigate("/mortgage-ops/login", { replace: true });
      return;
    }
    if (userRole !== "mortgage_agent" && userRole !== "admin") {
      navigate("/mortgage-ops/login", { replace: true });
    }
  }, [user, userRole, authLoading, navigate]);

  // Each list is read with its own server-side filter, page by page (the data API returns at most 500 rows a
  // read), and checked against an exact count, so nothing past one page disappears silently.
  const fetchQueues = useCallback(async () => {
    if (!user?.id) return;
    const base = () =>
      supabase.from("mortgage_handling_requests").select("*, tenants:tenant_id(name), check:check_intake_item_id(amount)", { count: "exact" });
    const page = (q: PromiseLike<unknown>) => q as PromiseLike<QueuePage<RawRequest>>;
    const [queued, inProgress, done] = await Promise.all([
      // Queued = every unassigned 'requested' row, oldest first.
      fetchQueueList<RawRequest>((from, to) => page(base().eq("status", "requested").is("assigned_employee_id", null).order("created_at", { ascending: true }).range(from, to))),
      // In progress = only rows I personally accepted (each request has exactly one handler).
      fetchQueueList<RawRequest>((from, to) => page(base().eq("status", "in_progress").eq("assigned_employee_id", user.id).order("accepted_at", { ascending: false }).range(from, to))),
      // Completed = only tasks I closed out, newest first, MORTGAGE_QUEUE_COMPLETED_STEP more per "Load more".
      fetchQueueList<RawRequest>((from, to) => page(base().eq("status", "completed").eq("assigned_employee_id", user.id).order("completed_at", { ascending: false }).range(from, to)), { maxRows: completedLimit }),
    ]);
    if (queued.error || inProgress.error || done.error) toast.error("Failed to load queue");
    const toRequests = (rows: RawRequest[]): Request[] => rows.map(({ tenants, check, ...r }) => ({
      ...r,
      tenant_name: tenants?.name ?? null,
      check_amount: check?.amount ?? null,
    }));
    const listOf = (l: QueueList<RawRequest>) => ({ total: l.total, incomplete: l.incomplete });
    if (!queued.error) {
      setAvailable(toRequests(queued.rows));
    }
    if (!inProgress.error) {
      setMine(toRequests(inProgress.rows));
    }
    if (!done.error) {
      setCompleted(toRequests(done.rows));
    }
    setListMeta({ available: listOf(queued), mine: listOf(inProgress), completed: listOf(done) });
    setLoading(false);
  }, [user?.id, completedLimit]);

  useEffect(() => {
    if (!user) return;
    void fetchQueues();
    const channel = supabase
      .channel("mortgage-ops-queue")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "mortgage_handling_requests" },
        () => void fetchQueues()
      )
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, [user, fetchQueues]);

  useAwsPollingFallback(!!user, fetchQueues, 15_000);

  const blurActive = () => {
    const el = document.activeElement;
    if (el instanceof HTMLElement) el.blur();
  };

  const handleAccept = async (id: string) => {
    setBusyId(id);
    const { error } = await supabase.rpc("accept_mortgage_handling_request", { _request_id: id });
    setBusyId(null);
    if (error) {
      if (error.message.includes("already_taken")) {
        toast.error("Already taken by another agent");
      } else if (error.message.includes("not_authorized")) {
        toast.error("Not authorized");
      } else {
        toast.error(error.message);
      }
      blurActive();
      void fetchQueues();
      return;
    }
    toast.success("Task accepted");
    blurActive();
    void fetchQueues();
  };

  const handleStatus = async (id: string, status: "completed" | "cancelled") => {
    setBusyId(id);
    const notes = notesById[id]?.trim() || null;
    const { data: updated, error } = await supabase.rpc("update_mortgage_handling_request_status", {
      _request_id: id,
      _status: status,
      _notes: notes,
    });
    if (error) {
      setBusyId(null);
      toast.error(error.message);
      return;
    }
    setNotesById((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });

    if (status === "completed") {
      // Notify the tenant thread + homeowner timeline (best-effort, never blocks)
      const row = [...mine, ...available, ...completed].find((r) => r.id === id);
      if (row?.check_intake_item_id) {
        // On the AWS backend the completed-work note and the return marker are
        // posted by the database in the same transaction as the status change
        // (SQL 99), so a successful status update already notified the tenant.
        let returnMarkerError: string | null = null;
        if (mortgageDeskCompletionPostedByClient(mortgageUsesAwsBackend)) {
          void supabase.from("check_messages").insert({
            check_id: row.check_intake_item_id,
            sender_id: user?.id ?? null,
            body: buildMortgageDeskCompletedMessage(row.mortgage_company || row.mortgage_servicer, notes),
          } as any);
          // Additive return-to-tenant marker (idempotent per request) that drives
          // the tenant "Returned from Mortgage Desk" banner. Awaited so a failed
          // insert is surfaced instead of silently hiding the return.
          try {
            const marker = await ensureMortgageDeskReturnMessage({
              checkId: row.check_intake_item_id,
              requestId: id,
              senderId: user?.id ?? null,
            });
            if (marker.error) returnMarkerError = marker.error.message || "unknown error";
          } catch (e) {
            returnMarkerError = e instanceof Error ? e.message : "unknown error";
          }
        }
        // Homeowner timeline row. On AWS the server posts it in the completion's
        // transaction (SQL 122 aws_mortgage_desk_completion_timeline): the agent
        // is not a member of the tenant. The Supabase backend posts it here, with
        // the table's own columns.
        if (!mortgageUsesAwsBackend && row.claim_id) {
          void supabase.from("homeowner_ledger_events").insert({
            tenant_id: row.tenant_id,
            claim_id: row.claim_id,
            check_id: row.check_intake_item_id,
            event_type: "mortgage_update",
            occurred_at: new Date().toISOString(),
            actor_label: "Mortgage Desk",
            payload_json: {
              title: "Mortgage company step complete",
              note: "Our mortgage team finished working with your mortgage company on this check.",
              mortgage_company: row.mortgage_company,
              mortgage_request_id: id,
            },
          } as any);
        }
        // On AWS the tenant is emailed once after the completion commits.
        const returnEmail = (updated as { return_email?: { emailed?: boolean; status?: string } } | null)?.return_email;
        if (mortgageUsesAwsBackend && returnEmail && !returnEmail.emailed
          && !["already_sent", "disabled"].includes(String(returnEmail.status || ""))) {
          toast.warning("Marked complete, but the tenant email was not sent", {
            description: String(returnEmail.status || "unknown"),
          });
        }
        if (returnMarkerError) {
          setBusyId(null);
          toast.error("Marked complete, but the tenant was not notified", {
            description: returnMarkerError,
          });
          blurActive();
          void fetchQueues();
          return;
        }
      }
      setBusyId(null);
      toast.success("Marked complete");
    } else {
      setBusyId(null);
      toast.success("Cancelled");
    }
    blurActive();
    void fetchQueues();
  };


  const handleAppendNote = async (id: string) => {
    const notes = notesById[id]?.trim();
    if (!notes) return;
    setBusyId(id);
    const { data: updated, error } = await supabase.rpc("update_mortgage_handling_request_status", {
      _request_id: id,
      _status: "in_progress",
      _notes: notes,
    });
    if (error) {
      setBusyId(null);
      toast.error(error.message);
      return;
    }
    // The tenant sees Desk notes on the check thread. On AWS the server posts
    // the note there in the same call (SQL 122); the Supabase backend posts it here.
    let tenantNotified = true;
    const row = [...mine, ...available, ...completed].find((r) => r.id === id);
    if (mortgageUsesAwsBackend) {
      tenantNotified = (updated as { tenant_message_posted?: boolean } | null)?.tenant_message_posted !== false;
    } else if (row?.check_intake_item_id && user?.id) {
      const body = buildMortgageDeskNoteMessage(notes);
      if (body) {
        const { error: msgErr } = await supabase.from("check_messages").insert({
          check_id: row.check_intake_item_id,
          sender_id: user.id,
          body,
        });
        tenantNotified = !msgErr;
      }
    }
    setBusyId(null);
    setNotesById((prev) => ({ ...prev, [id]: "" }));
    if (tenantNotified) {
      toast.success("Note added");
    } else {
      toast.warning("Note saved, but it was not posted to the tenant");
    }
    void fetchQueues();
  };

  const handleSignOut = async () => {
    await signOut();
    navigate("/mortgage-ops/login", { replace: true });
  };

  if (authLoading || !user) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background">
      <header className="sticky top-0 z-30 border-b border-border/60 bg-background/80 backdrop-blur supports-[backdrop-filter]:bg-background/70">
        <div className="max-w-6xl mx-auto px-4 py-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <img
              src={mortgageOpsLogo}
              alt="Mortgage Ops"
              className="h-12 sm:h-16 w-auto object-contain select-none"
              draggable={false}
            />
          </div>
          <div className="flex items-center gap-3 text-sm">
            <span className="text-muted-foreground hidden sm:inline">{user.email}</span>
            <Button variant="ghost" size="sm" onClick={handleSignOut}>
              <LogOut className="h-4 w-4 mr-1" /> Sign out
            </Button>
          </div>
        </div>
      </header>

      <main className="px-4">
        <SettingsPageShell className="max-w-6xl">
        <SettingsHero
          title="Mortgage Ops Desk"
          description="Accept queued loss draft tasks, track work in progress, and look up mortgage servicer contacts — all in one place."
          badge="Mortgage Ops"
          icon={<Building2 className="h-4 w-4 text-primary" />}
        />
        <Tabs defaultValue="mine">

          <TabsList className="h-auto flex-wrap justify-start gap-1 rounded-2xl bg-muted p-1">
            <TabsTrigger value="available" className="gap-2 rounded-xl">
              <Inbox className="h-4 w-4" /> Queued
              <Badge variant="secondary" className="ml-1">{queueCountLabel({ rows: available, total: listMeta.available.total })}</Badge>
            </TabsTrigger>
            <TabsTrigger value="mine" className="gap-2 rounded-xl">
              <Clock className="h-4 w-4" /> In progress
              <Badge variant="secondary" className="ml-1">{queueCountLabel({ rows: mine, total: listMeta.mine.total })}</Badge>
            </TabsTrigger>
            <TabsTrigger value="completed" className="gap-2 rounded-xl">
              <CheckCircle2 className="h-4 w-4" /> Completed
              <Badge variant="secondary" className="ml-1">{queueCountLabel({ rows: completed, total: listMeta.completed.total })}</Badge>
            </TabsTrigger>
            <TabsTrigger value="directory" className="gap-2 rounded-xl">
              <BookUser className="h-4 w-4" /> Directory
            </TabsTrigger>
          </TabsList>

          <TabsContent value="available" className="mt-4 space-y-3">
            {listMeta.available.incomplete && (
              <p className="text-xs text-destructive">
                Showing {available.length} of {listMeta.available.total ?? "more"} queued requests. Refresh to load the rest.
              </p>
            )}
            {loading ? (
              <p className="text-sm text-muted-foreground">Loading…</p>
            ) : available.length === 0 ? (
              <Card className="rounded-2xl border-dashed border-border/60"><CardContent className="py-10 text-center text-sm text-muted-foreground">
                No pending requests. New tasks appear here in real time.
              </CardContent></Card>
            ) : (
              available.map((r) => (
                <Card
                  key={r.id}
                  className="cursor-pointer rounded-2xl border-border/60 shadow-sm transition-colors hover:border-primary/50 hover:bg-muted/30"
                  onClick={() => setDetailId(r.id)}
                >
                  <CardHeader className="pb-2">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <CardTitle className="text-base">
                          {r.mortgage_company || r.mortgage_servicer || "Mortgage company"}
                        </CardTitle>
                        <p className="text-xs text-muted-foreground mt-0.5">
                          Tenant: <span className="font-medium">{r.tenant_name || r.tenant_id.slice(0, 8)}</span>
                          {" · "}
                          Requested {formatDistanceToNow(new Date(r.created_at), { addSuffix: true })}
                        </p>
                      </div>
                      <Badge>Requested</Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-3" onClick={(e) => e.stopPropagation()}>
                    <div className="text-sm grid grid-cols-2 gap-x-3 gap-y-1.5">
                      {r.loan_number && <div><span className="text-muted-foreground">Loan #:</span> {r.loan_number}</div>}
                      {r.check_amount != null && (
                        <div><span className="text-muted-foreground">Check:</span> ${Number(r.check_amount).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
                      )}
                      {r.homeowner_name && <div className="truncate"><span className="text-muted-foreground">Homeowner:</span> {r.homeowner_name}</div>}
                      {r.insurance_company && <div className="truncate"><span className="text-muted-foreground">Insurance:</span> {r.insurance_company}</div>}
                    </div>
                    {r.notes && (
                      <p className="text-xs bg-muted/40 rounded p-2 whitespace-pre-wrap">{r.notes}</p>
                    )}
                    <div className="flex gap-2 flex-wrap">
                      <Button
                        onClick={() => handleAccept(r.id)}
                        disabled={busyId === r.id}
                        size="sm"
                      >
                        {busyId === r.id ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : null}
                        Accept task
                      </Button>
                      <Button variant="outline" size="sm" onClick={() => setDetailId(r.id)}>
                        <Eye className="h-4 w-4 mr-1" /> View details
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              ))
            )}
          </TabsContent>

          <TabsContent value="mine" className="mt-4 space-y-3">
            {listMeta.mine.incomplete && (
              <p className="text-xs text-destructive">
                Showing {mine.length} of {listMeta.mine.total ?? "more"} requests in progress. Refresh to load the rest.
              </p>
            )}
            {mine.length === 0 ? (
              <Card className="rounded-2xl border-dashed border-border/60"><CardContent className="py-10 text-center text-sm text-muted-foreground">
                Nothing assigned to you yet.
              </CardContent></Card>
            ) : (
              mine.map((r) => (
                <Card
                  key={r.id}
                  className="cursor-pointer rounded-2xl border-border/60 shadow-sm transition-colors hover:border-primary/50 hover:bg-muted/30"
                  onClick={() => setDetailId(r.id)}
                >
                  <CardHeader className="pb-2">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <CardTitle className="text-base">
                          {r.mortgage_company || r.mortgage_servicer || "Mortgage company"}
                        </CardTitle>
                        <p className="text-xs text-muted-foreground mt-0.5">
                          Tenant: <span className="font-medium">{r.tenant_name || r.tenant_id.slice(0, 8)}</span>
                          {r.accepted_at && (
                            <> · accepted {formatDistanceToNow(new Date(r.accepted_at), { addSuffix: true })}</>
                          )}
                        </p>
                      </div>
                      <Badge variant="secondary">In progress</Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-3" onClick={(e) => e.stopPropagation()}>
                    <div className="text-sm grid grid-cols-2 gap-x-3 gap-y-1.5">
                      {r.loan_number && <div><span className="text-muted-foreground">Loan #:</span> {r.loan_number}</div>}
                      {r.check_amount != null && (
                        <div><span className="text-muted-foreground">Check:</span> ${Number(r.check_amount).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
                      )}
                      {r.homeowner_name && <div className="truncate"><span className="text-muted-foreground">Homeowner:</span> {r.homeowner_name}</div>}
                      {r.insurance_company && <div className="truncate"><span className="text-muted-foreground">Insurance:</span> {r.insurance_company}</div>}
                    </div>
                    {r.notes && (
                      <p className="text-xs bg-muted/40 rounded p-2 whitespace-pre-wrap">
                        <span className="font-medium text-muted-foreground">Tenant note: </span>{r.notes}
                      </p>
                    )}
                    {r.work_notes && (
                      <div className="text-xs bg-muted/60 rounded p-2 whitespace-pre-wrap max-h-40 overflow-auto">
                        {r.work_notes}
                      </div>
                    )}
                    <Textarea
                      placeholder="Add a work note…"
                      value={notesById[r.id] || ""}
                      onChange={(e) => setNotesById((prev) => ({ ...prev, [r.id]: e.target.value }))}
                      rows={2}
                    />
                    <div className="flex gap-2 flex-wrap">
                      <Button variant="outline" size="sm" onClick={() => setDetailId(r.id)}>
                        <Eye className="h-4 w-4 mr-1" /> View details
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busyId === r.id || !(notesById[r.id]?.trim())}
                        onClick={() => handleAppendNote(r.id)}
                      >
                        Add note
                      </Button>
                      <Button
                        size="sm"
                        disabled={busyId === r.id}
                        onClick={() => handleStatus(r.id, "completed")}
                      >
                        <CheckCircle2 className="h-4 w-4 mr-1" /> Complete & Return to Tenant
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busyId === r.id}
                        onClick={() => handleStatus(r.id, "cancelled")}
                      >
                        Cancel
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              ))
            )}
          </TabsContent>

          <TabsContent value="completed" className="mt-4 space-y-3">
            {completed.length === 0 ? (
              <Card className="rounded-2xl border-dashed border-border/60"><CardContent className="py-10 text-center text-sm text-muted-foreground">
                No completed tasks yet.
              </CardContent></Card>
            ) : (
              completed.map((r) => (
                <Card
                  key={r.id}
                  className="cursor-pointer rounded-2xl border-border/60 shadow-sm transition-colors hover:border-primary/50 hover:bg-muted/30"
                  onClick={() => setDetailId(r.id)}
                >
                  <CardHeader className="pb-2">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <CardTitle className="text-base">
                          {r.mortgage_company || r.mortgage_servicer || "Mortgage company"}
                        </CardTitle>
                        <p className="text-xs text-muted-foreground mt-0.5">
                          Tenant: <span className="font-medium">{r.tenant_name || r.tenant_id.slice(0, 8)}</span>
                          {r.completed_at && (
                            <> · completed {formatDistanceToNow(new Date(r.completed_at), { addSuffix: true })}</>
                          )}
                        </p>
                      </div>
                      <Badge variant="outline" className="gap-1">
                        <CheckCircle2 className="h-3 w-3" /> Completed
                      </Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-2" onClick={(e) => e.stopPropagation()}>
                    <div className="text-sm grid grid-cols-2 gap-x-3 gap-y-1.5">
                      {r.loan_number && <div><span className="text-muted-foreground">Loan #:</span> {r.loan_number}</div>}
                      {r.check_amount != null && (
                        <div><span className="text-muted-foreground">Check:</span> ${Number(r.check_amount).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
                      )}
                      {r.homeowner_name && <div className="truncate"><span className="text-muted-foreground">Homeowner:</span> {r.homeowner_name}</div>}
                      {r.insurance_company && <div className="truncate"><span className="text-muted-foreground">Insurance:</span> {r.insurance_company}</div>}
                    </div>
                    {r.work_notes && (
                      <div className="text-xs bg-muted/60 rounded p-2 whitespace-pre-wrap max-h-32 overflow-auto">
                        {r.work_notes}
                      </div>
                    )}
                    <Button variant="outline" size="sm" onClick={() => setDetailId(r.id)}>
                      <Eye className="h-4 w-4 mr-1" /> View details
                    </Button>
                  </CardContent>
                </Card>
              ))
            )}
            {listMeta.completed.incomplete && (
              <div className="flex items-center justify-center gap-3 pt-2">
                <span className="text-xs text-muted-foreground">
                  Showing {completed.length} of {listMeta.completed.total ?? "more"} completed
                </span>
                <Button variant="outline" size="sm" onClick={() => setCompletedLimit((n) => n + MORTGAGE_QUEUE_COMPLETED_STEP)}>
                  Load more
                </Button>
              </div>
            )}
          </TabsContent>

          <TabsContent value="directory" className="mt-4">
            <MortgageOpsDirectory />
          </TabsContent>
        </Tabs>
        </SettingsPageShell>
      </main>


      <MortgageOpsRequestDetail
        requestId={detailId}
        open={!!detailId}
        onOpenChange={(o) => { if (!o) setDetailId(null); }}
        onAction={fetchQueues}
      />
    </div>
  );
}
