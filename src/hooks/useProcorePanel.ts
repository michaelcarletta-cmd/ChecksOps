import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { invokeProcore } from "@/hooks/useProcoreConnection";
import {
  panelJobsFrom,
  panelLinkBody,
  panelMembershipsFrom,
  panelSearchText,
  panelStateFrom,
  type PanelJob,
  type PanelMembership,
  type PanelState,
} from "@/lib/procorePanel";

/** The signed-in person's companies, for the panel's company choice. */
export function usePanelMemberships(userId: string | null | undefined) {
  return useQuery<PanelMembership[]>({
    queryKey: ["procore-panel-memberships", userId],
    enabled: !!userId,
    staleTime: 60_000,
    retry: false,
    queryFn: async () => {
      const { data, error } = await supabase.from("tenant_users").select("tenant_id, tenants(name)").eq("user_id", userId!);
      if (error) throw new Error("We could not load your companies. Try again.");
      return panelMembershipsFrom(data);
    },
  });
}

/** One Procore project's panel for one company: the link, its job and checks; jobs to pick; link and unlink. */
export function useProcorePanel(tenantId: string | null, companyId: string, projectId: string, search: string) {
  const qc = useQueryClient();
  const ids = { procore_company_id: companyId, procore_project_id: projectId };
  const key = ["procore-panel", tenantId, companyId, projectId];

  const panel = useQuery<PanelState>({
    queryKey: key,
    enabled: !!tenantId,
    staleTime: 15_000,
    retry: false,
    queryFn: async () => panelStateFrom(
      await invokeProcore(tenantId!, { action: "panel", ...ids }, "We could not load this project's ChecksOps job. Try again."),
    ),
  });

  const text = panelSearchText(search);
  const jobs = useQuery<PanelJob[]>({
    queryKey: ["procore-panel-jobs", tenantId, text],
    enabled: !!tenantId && panel.isSuccess && !panel.data.link,
    staleTime: 15_000,
    retry: false,
    queryFn: async () => panelJobsFrom(
      await invokeProcore(tenantId!, { action: "jobs", ...ids, query: text }, "We could not load your claims and jobs. Try again."),
    ),
  });

  const link = useMutation({
    mutationFn: async (job: PanelJob) => panelStateFrom(
      await invokeProcore(tenantId!, { ...panelLinkBody(job), ...ids }, "We could not link this project. Try again."),
    ),
    onSuccess: (state) => qc.setQueryData(key, state),
  });

  const unlink = useMutation({
    mutationFn: async () => panelStateFrom(
      await invokeProcore(tenantId!, { action: "unlink", ...ids }, "We could not unlink this project. Try again."),
    ),
    onSuccess: (state) => qc.setQueryData(key, state),
  });

  return { panel, jobs, link, unlink };
}
