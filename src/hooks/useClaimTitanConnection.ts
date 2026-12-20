import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import {
  CLAIMTITAN_FUNCTION,
  ClaimTitanError,
  claimTitanErrorMessage,
  claimTitanImportFrom,
  claimTitanPreviewFrom,
  claimTitanStatusFrom,
  claimTitanRouteMissing,
  claimTitanTeamsFrom,
  type ClaimTitanImportResult,
  type ClaimTitanPreview,
  type ClaimTitanReply,
  type ClaimTitanStatus,
  type ClaimTitanTeam,
} from "@/lib/claimTitanConnection";

type InvokeError = { message?: string; context?: { status?: number; body?: unknown; json?: () => Promise<ClaimTitanReply> } };

/** The reply body of a refused call: Supabase puts a Response on `context`, AWS the parsed body on `context.body`. */
async function refusedReply(error: InvokeError, data: unknown): Promise<ClaimTitanReply | null> {
  if (typeof error.context?.json === "function") {
    try {
      return await error.context.json();
    } catch {
      /* fall through to data */
    }
  } else if (error.context?.body && typeof error.context.body === "object") {
    return error.context.body as ClaimTitanReply;
  }
  return data && typeof data === "object" ? (data as ClaimTitanReply) : null;
}

/** Calls claimtitan-connection for a company; throws ClaimTitanError on any refusal. */
export async function invokeClaimTitan(
  tenantId: string,
  body: Record<string, unknown>,
  fallback: string,
): Promise<ClaimTitanReply> {
  const { data, error } = await supabase.functions.invoke(CLAIMTITAN_FUNCTION, {
    body: { ...body, tenant_id: tenantId },
  });
  const refused = (reply: ClaimTitanReply | null, status: number | null) => {
    const code = typeof reply?.error === "string" ? reply.error : null;
    return new ClaimTitanError(claimTitanErrorMessage(code, fallback), code, status);
  };
  if (error) {
    const invokeError = error as InvokeError;
    throw refused(await refusedReply(invokeError, data), invokeError.context?.status ?? null);
  }
  const reply = data as ClaimTitanReply | null;
  if (reply?.error || reply?.ok === false) throw refused(reply, null);
  // Import and link answer ok with this outcome when ClaimTitan refused the saved sign-in: the server has marked the
  // connection needs_reconnect, and the member must connect again.
  if (reply?.outcome === "reconnect_required") throw refused({ error: "reconnect_required" }, null);
  return reply || {};
}

export type ClaimTitanConnectResult = { kind: "connected"; status: ClaimTitanStatus } | { kind: "pick_team"; teams: ClaimTitanTeam[] };

/**
 * A company's ClaimTitan connection: status, connect (email and password, then a team when the user has several),
 * disconnect, preview, import, a manual link and the check-update notes switch. The password goes into one request and is kept nowhere here.
 */
export function useClaimTitanConnection(tenantId: string | null | undefined) {
  const qc = useQueryClient();
  const key = ["claimtitan-connection", tenantId];
  const previewKey = ["claimtitan-preview", tenantId];
  const need = () => {
    if (!tenantId) throw new Error("Your company isn't loaded yet. Try again in a moment.");
    return tenantId;
  };
  const afterChange = (next?: ClaimTitanStatus) => {
    if (next) qc.setQueryData(key, next);
    else qc.invalidateQueries({ queryKey: key });
    qc.removeQueries({ queryKey: previewKey });
  };
  const onRefused = (error: unknown) => {
    // A refused saved sign-in changes the status the card shows.
    if (error instanceof ClaimTitanError && error.code === "reconnect_required") afterChange();
  };

  const status = useQuery<ClaimTitanStatus>({
    queryKey: key,
    enabled: !!tenantId,
    staleTime: 30_000,
    retry: false,
    queryFn: async () => claimTitanStatusFrom(
      await invokeClaimTitan(tenantId!, { action: "status" }, "We could not load the ClaimTitan connection. Try again."),
    ),
  });

  const connect = useMutation({
    mutationFn: async ({ email, password }: { email: string; password: string }): Promise<ClaimTitanConnectResult> => {
      const reply = await invokeClaimTitan(need(), { action: "connect", email, password }, "We could not connect ClaimTitan. Try again.");
      const teams = claimTitanTeamsFrom(reply);
      return teams ? { kind: "pick_team", teams } : { kind: "connected", status: claimTitanStatusFrom(reply) };
    },
    onSuccess: (result) => {
      if (result.kind === "connected") afterChange(result.status);
    },
  });

  const selectTeam = useMutation({
    mutationFn: async (teamId: number) => claimTitanStatusFrom(
      await invokeClaimTitan(need(), { action: "select_team", team_id: teamId }, "We could not finish connecting ClaimTitan. Try again."),
    ),
    onSuccess: (next) => afterChange(next),
  });

  const disconnect = useMutation({
    mutationFn: async () => claimTitanStatusFrom(
      await invokeClaimTitan(need(), { action: "disconnect" }, "We could not disconnect ClaimTitan. Try again."),
    ),
    onSuccess: (next) => afterChange(next),
  });

  const preview = useQuery<ClaimTitanPreview>({
    queryKey: previewKey,
    enabled: false,
    retry: false,
    queryFn: async () => {
      try {
        return claimTitanPreviewFrom(
          await invokeClaimTitan(tenantId!, { action: "preview" }, "We could not read your ClaimTitan claims. Try again."),
        );
      } catch (error) {
        onRefused(error);
        throw error;
      }
    },
  });

  const runImport = useMutation({
    mutationFn: async (): Promise<ClaimTitanImportResult> => claimTitanImportFrom(
      await invokeClaimTitan(need(), { action: "import" }, "We could not link your ClaimTitan claims. Try again."),
    ),
    onSuccess: () => afterChange(),
    onError: onRefused,
  });

  const link = useMutation({
    mutationFn: async ({ ctClaimId, claimId }: { ctClaimId: number; claimId: string }) => invokeClaimTitan(
      need(),
      { action: "link", ct_claim_id: ctClaimId, claim_id: claimId },
      "We could not link that claim. Try again.",
    ),
    onSuccess: () => afterChange(),
    onError: onRefused,
  });

  // Phase B: turn check-update notes on or off for the company's connection. Turning them off drops notes not sent yet.
  const setNotes = useMutation({
    mutationFn: async (enabled: boolean) => claimTitanStatusFrom(
      await invokeClaimTitan(need(), { action: "set_notes", enabled }, "We could not change ClaimTitan notes. Try again."),
    ),
    // The links do not change, so an open preview stays.
    onSuccess: (next) => qc.setQueryData(key, next),
  });

  return {
    status,
    connect,
    selectTeam,
    disconnect,
    preview,
    runImport,
    link,
    setNotes,
    unavailable: status.data?.available === false || claimTitanRouteMissing(status.error),
  };
}
