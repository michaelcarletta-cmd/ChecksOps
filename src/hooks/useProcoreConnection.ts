import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import {
  PROCORE_FUNCTION,
  PROCORE_PENDING_TENANT_KEY,
  ProcoreError,
  isProcoreAuthorizeUrl,
  procoreCompaniesFrom,
  procoreErrorMessage,
  procoreStatusFrom,
  type ProcoreCompany,
  type ProcoreReply,
  type ProcoreStatus,
} from "@/lib/procoreConnection";

type InvokeError = { message?: string; context?: { status?: number; body?: unknown; json?: () => Promise<ProcoreReply> } };

/** The reply body of a refused call: Supabase puts a Response on `context`, AWS the parsed body on `context.body`. */
async function refusedReply(error: InvokeError, data: unknown): Promise<ProcoreReply | null> {
  if (typeof error.context?.json === "function") {
    try {
      return await error.context.json();
    } catch {
      /* fall through to data */
    }
  } else if (error.context?.body && typeof error.context.body === "object") {
    return error.context.body as ProcoreReply;
  }
  return data && typeof data === "object" ? (data as ProcoreReply) : null;
}

/** Calls procore-connection for a company; throws ProcoreError on any refusal. */
export async function invokeProcore(
  tenantId: string,
  body: Record<string, unknown>,
  fallback: string,
): Promise<ProcoreReply> {
  const { data, error } = await supabase.functions.invoke(PROCORE_FUNCTION, {
    body: { ...body, tenant_id: tenantId },
  });
  const refused = (reply: ProcoreReply | null, status: number | null) => {
    const code = typeof reply?.error === "string" ? reply.error : null;
    return new ProcoreError(procoreErrorMessage(code, fallback), code, status);
  };
  if (error) {
    const invokeError = error as InvokeError;
    throw refused(await refusedReply(invokeError, data), invokeError.context?.status ?? null);
  }
  const reply = data as ProcoreReply | null;
  if (reply?.error || reply?.ok === false) throw refused(reply, null);
  return reply || {};
}

/** A company's Procore connection: status, connect (leaves for Procore), disconnect, and its projects. */
export function useProcoreConnection(tenantId: string | null | undefined) {
  const qc = useQueryClient();
  const key = ["procore-connection", tenantId];

  const status = useQuery<ProcoreStatus>({
    queryKey: key,
    enabled: !!tenantId,
    staleTime: 30_000,
    retry: false,
    queryFn: async () => procoreStatusFrom(
      await invokeProcore(tenantId!, { action: "status" }, "We could not load the Procore connection. Try again."),
    ),
  });

  const connect = useMutation({
    mutationFn: async () => {
      if (!tenantId) throw new Error("Your company isn't loaded yet. Try again in a moment.");
      const reply = await invokeProcore(tenantId, { action: "start" }, "We could not start the Procore sign-in. Try again.");
      if (!isProcoreAuthorizeUrl(reply.authorize_url)) {
        throw new ProcoreError("We could not start the Procore sign-in. Try again.", "invalid_authorize_url");
      }
      try {
        sessionStorage.setItem(PROCORE_PENDING_TENANT_KEY, tenantId);
      } catch {
        /* the callback can read the company from the state */
      }
      window.location.assign(reply.authorize_url);
    },
  });

  const disconnect = useMutation({
    mutationFn: async () => {
      if (!tenantId) throw new Error("Your company isn't loaded yet. Try again in a moment.");
      return procoreStatusFrom(
        await invokeProcore(tenantId, { action: "disconnect" }, "We could not disconnect Procore. Try again."),
      );
    },
    onSuccess: (next) => {
      qc.setQueryData(key, next);
      qc.removeQueries({ queryKey: ["procore-projects", tenantId] });
    },
  });

  const connected = status.data?.connected === true;
  const projects = useQuery<ProcoreCompany[]>({
    queryKey: ["procore-projects", tenantId],
    enabled: false,
    retry: false,
    queryFn: async () => procoreCompaniesFrom(
      await invokeProcore(tenantId!, { action: "projects" }, "We could not load your Procore projects. Try again."),
    ),
  });

  return { status, connect, disconnect, projects, connected, unavailable: status.data?.available === false };
}
