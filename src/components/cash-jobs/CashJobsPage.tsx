import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { useTenant } from "@/contexts/TenantContext";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Plus, Search, Home, DollarSign, Clock, CheckCircle2, AlertCircle, Hammer } from "lucide-react";
import { format } from "date-fns";
import { CashJobDetail } from "./CashJobDetail";
import { CashJobForm } from "./CashJobForm";
import { SettingsPageShell } from "@/components/settings/SettingsPageShell";
import { PageHero, StatTile } from "@/components/shell";
import { SectionCard } from "@/components/settings/SectionCard";


const STATUS_CONFIG: Record<string, { label: string; color: string; icon: any }> = {
  estimate:          { label: "Estimate",           color: "text-muted-foreground border-border bg-muted/30",              icon: Clock },
  deposit_received:  { label: "Deposit Received",   color: "text-blue-600 border-blue-500/30 bg-blue-500/10",             icon: DollarSign },
  in_progress:       { label: "In Progress",        color: "text-amber-600 border-amber-500/30 bg-amber-500/10",          icon: Hammer },
  final_payment_due: { label: "Final Payment Due",  color: "text-orange-600 border-orange-500/30 bg-orange-500/10",       icon: AlertCircle },
  paid_in_full:      { label: "Paid in Full",       color: "text-emerald-600 border-emerald-500/30 bg-emerald-500/10",    icon: CheckCircle2 },
  cancelled:         { label: "Cancelled",          color: "text-red-600 border-red-500/30 bg-red-500/10",                icon: AlertCircle },
};

const WORK_TYPE_LABELS: Record<string, string> = {
  roof: "Roof", siding: "Siding", gutters: "Gutters", windows: "Windows",
  doors: "Doors", interior: "Interior", painting: "Painting", flooring: "Flooring",
  hvac: "HVAC", plumbing: "Plumbing", electrical: "Electrical",
  landscaping: "Landscaping", other: "Other",
};

export default function CashJobsPage() {
  const { user } = useAuth();
  const { tenant } = useTenant();
  const { toast } = useToast();
  const qc = useQueryClient();

  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  // Review links a cash-job check back to its job with ?job={id}.
  const [searchParams] = useSearchParams();
  const [selectedJobId, setSelectedJobId] = useState<string | null>(() => searchParams.get("job"));
  const [showForm, setShowForm] = useState(false);

  const { data: jobs = [], isLoading } = useQuery({
    queryKey: ["cash-jobs", tenant?.id],
    enabled: !!tenant?.id,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("cash_jobs")
        .select("*")
        .eq("tenant_id", tenant!.id)
        .order("created_at", { ascending: false });
      if (error) throw error;
      return data ?? [];
    },
  });

  const filteredJobs = jobs.filter((j: any) => {
    const matchSearch = !search ||
      j.customer_name?.toLowerCase().includes(search.toLowerCase()) ||
      j.job_name?.toLowerCase().includes(search.toLowerCase()) ||
      j.property_address?.toLowerCase().includes(search.toLowerCase());
    const matchStatus = statusFilter === "all" || j.status === statusFilter;
    return matchSearch && matchStatus;
  });

  // Summary stats. A job with no payment yet stays "estimate" (sync_cash_job_status),
  // so every job that is not paid in full or cancelled counts as active and outstanding.
  const openJobs = jobs.filter((j: any) => !["paid_in_full", "cancelled"].includes(j.status));

  const totalRevenue = jobs.reduce((s: number, j: any) => s + Number(j.total_paid ?? 0), 0);

  const outstanding = openJobs.reduce((s: number, j: any) => {
    const balance = j.balance_due ?? Number(j.contract_amount ?? 0) - Number(j.total_paid ?? 0);
    return s + Math.max(0, Number(balance));
  }, 0);

  const activeJobs = openJobs.length;

  if (showForm) {
    return (
      <CashJobForm
        onSave={() => {
          setShowForm(false);
          qc.invalidateQueries({ queryKey: ["cash-jobs"] });
        }}
        onCancel={() => setShowForm(false)}
      />
    );
  }

  if (selectedJobId) {
    return (
      <CashJobDetail
        jobId={selectedJobId}
        onBack={() => setSelectedJobId(null)}
      />
    );
  }

  return (
    <SettingsPageShell className="px-4">
      <PageHero
        eyebrow="Direct Pay Work"
        icon={<Hammer />}
        title="Cash Jobs"
        description="Track non-insurance work, contract amounts, and customer payments in one place."
        actions={
          <Button variant="success" className="h-10 gap-2 rounded-xl" onClick={() => setShowForm(true)}>
            <Plus className="h-4 w-4" />
            New job
          </Button>
        }
      >
        <div className="grid gap-3 sm:grid-cols-3">
          <StatTile
            label="Active Jobs"
            value={activeJobs}
            icon={<Hammer />}
          />
          <StatTile
            label="Outstanding"
            value={`$${outstanding.toLocaleString("en-US", { minimumFractionDigits: 0 })}`}
            icon={<AlertCircle />}
            tone="bg-amber-500/10 text-amber-600 dark:text-amber-400"
          />
          <StatTile
            label="Collected"
            value={`$${totalRevenue.toLocaleString("en-US", { minimumFractionDigits: 0 })}`}
            icon={<CheckCircle2 />}
            tone="bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
          />
        </div>
      </PageHero>

      <SectionCard
        title="All Jobs"
        accent="bg-gradient-to-r from-primary/60 to-primary/10"
        icon={<Home className="h-4 w-4 text-primary" />}
        description="Search, filter and open any cash job"
      >
        {/* Filters */}
        <div className="flex gap-2 flex-wrap rounded-xl border border-border/60 bg-muted/30 p-2">
          <div className="relative flex-1 min-w-48">
            <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              className="h-9 rounded-lg bg-background text-sm pl-8"
              placeholder="Search customer, job, address..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <Select value={statusFilter} onValueChange={setStatusFilter}>
            <SelectTrigger className="h-9 rounded-lg bg-background text-sm w-44"><SelectValue placeholder="All status" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all" className="text-xs">All status</SelectItem>
              {Object.entries(STATUS_CONFIG).map(([v, c]) => (
                <SelectItem key={v} value={v} className="text-xs">{c.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {/* Job list */}
        {isLoading ? (
          <div className="text-sm text-muted-foreground text-center py-8">Loading jobs...</div>
        ) : filteredJobs.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed p-10 text-center">
            <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-muted text-muted-foreground">
              <Hammer className="h-5 w-5" />
            </span>
            <p className="text-sm text-muted-foreground">No cash jobs yet.</p>
            <Button variant="success" size="sm" className="rounded-lg" onClick={() => setShowForm(true)}>
              <Plus className="h-3.5 w-3.5 mr-1" />
              Add your first job
            </Button>
          </div>
        ) : (
          <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/60">

          {filteredJobs.map((job: any) => {
            const cfg = STATUS_CONFIG[job.status] ?? STATUS_CONFIG.estimate;
            const StatusIcon = cfg.icon;
            const pctPaid = job.contract_amount > 0
              ? Math.min(100, (job.total_paid / job.contract_amount) * 100)
              : 0;

            return (
              <div
                role="button"
                tabIndex={0}
                key={job.id}
                className="cursor-pointer px-4 py-3 transition-colors hover:bg-muted/40 focus-visible:bg-muted/40 focus-visible:outline-none"
                onClick={() => setSelectedJobId(job.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setSelectedJobId(job.id);
                  }
                }}
              >
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="font-medium text-sm">{job.job_name}</p>
                        <Badge variant="outline" className={`rounded-full text-[10px] ${cfg.color}`}>
                          <StatusIcon className="h-2.5 w-2.5 mr-0.5" />
                          {cfg.label}
                        </Badge>
                        <Badge variant="outline" className="rounded-full text-[10px] text-muted-foreground">
                          {WORK_TYPE_LABELS[job.work_type] ?? job.work_type}
                        </Badge>
                      </div>
                      <div className="flex items-center gap-1.5 mt-0.5">
                        <Home className="h-3 w-3 text-muted-foreground flex-shrink-0" />
                        <p className="text-xs text-muted-foreground truncate">{job.customer_name}</p>
                        {job.property_address && (
                          <p className="text-xs text-muted-foreground truncate hidden sm:block">
                            · {job.property_address}
                          </p>
                        )}
                      </div>
                    </div>
                    <div className="text-right flex-shrink-0">
                      <p className="font-semibold text-sm tabular-nums">
                        ${Number(job.contract_amount).toLocaleString("en-US", { minimumFractionDigits: 0 })}
                      </p>
                      {job.balance_due > 0 && (
                        <p className="text-xs text-amber-500">
                          ${Number(job.balance_due).toLocaleString("en-US", { minimumFractionDigits: 0 })} due
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Progress bar */}
                  {job.contract_amount > 0 && job.status !== "estimate" && (
                    <div className="mt-2">
                      <div className="h-1.5 rounded-full bg-muted overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all ${
                            pctPaid >= 100 ? "bg-emerald-500" :
                            pctPaid >= 50 ? "bg-blue-500" : "bg-amber-500"
                          }`}
                          style={{ width: `${pctPaid}%` }}
                        />
                      </div>
                      <p className="text-[10px] text-muted-foreground mt-0.5">
                        ${Number(job.total_paid).toLocaleString("en-US", { minimumFractionDigits: 0 })} of ${Number(job.contract_amount).toLocaleString("en-US", { minimumFractionDigits: 0 })} paid ({Math.round(pctPaid)}%)
                      </p>
                    </div>
                  )}

                  {job.start_date && (
                    <p className="text-[10px] text-muted-foreground mt-1">
                      Started {format(new Date(job.start_date), "MMM d, yyyy")}
                    </p>
                  )}
                </div>
              </div>
            );
          })}
          </div>
        )}
      </SectionCard>
    </SettingsPageShell>
  );
}

