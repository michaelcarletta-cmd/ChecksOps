import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useStepUp } from "@/hooks/useStepUp";
import {
  AUTO_DEPOSIT_OPTIN_FUNCTION,
  AUTO_DEPOSIT_OPTIN_TOTP_ACTION,
  AutoDepositOptinError,
  autoDepositOptinErrorMessage,
  autoDepositOptinFromReply,
  autoDepositOptinUnavailable,
  type AutoDepositOptin,
  type AutoDepositOptinReply,
} from "@/lib/autoDepositOptin";

type InvokeError = { message?: string; context?: { status?: number; body?: unknown; json?: () => Promise<AutoDepositOptinReply> } };

/** The reply body of a refused call: Supabase puts a Response on `context`, AWS the parsed body on `context.body`. */
async function refusedReply(error: InvokeError, data: unknown): Promise<AutoDepositOptinReply | null> {
  if (typeof error.context?.json === "function") {
    try {
      return await error.context.json();
    } catch {
      /* fall through to data */
    }
  } else if (error.context?.body && typeof error.context.body === "object") {
    return error.context.body as AutoDepositOptinReply;
  }
  return data && typeof data === "object" ? (data as AutoDepositOptinReply) : null;
}

async function invokeOptin(tenantId: string, body: Record<string, unknown>, fallback: string): Promise<AutoDepositOptin> {
  const { data, error } = await supabase.functions.invoke(AUTO_DEPOSIT_OPTIN_FUNCTION, {
    body: { ...body, tenant_id: tenantId },
  });
  const refused = (reply: AutoDepositOptinReply | null, status: number | null) => {
    const code = typeof reply?.error === "string" ? reply.error : null;
    return new AutoDepositOptinError(autoDepositOptinErrorMessage(code, fallback), code, status);
  };
  if (error) {
    const invokeError = error as InvokeError;
    throw refused(await refusedReply(invokeError, data), invokeError.context?.status ?? null);
  }
  const reply = data as AutoDepositOptinReply | null;
  if (reply?.error || reply?.ok === false) throw refused(reply, null);
  return autoDepositOptinFromReply(reply, tenantId);
}

/**
 * A company's opt-in to automatic check deposits. Turning it on asks for the member's authenticator
 * code first (the existing step-up dialog, action deposit.auto_optin for this company), then calls
 * the server; turning it off calls the server with no code.
 */
export function useAutoDepositOptin(tenantId: string | null | undefined) {
  const qc = useQueryClient();
  const { requireStepUp } = useStepUp();
  const key = ["tenant-auto-deposit-optin", tenantId];

  const optin = useQuery<AutoDepositOptin>({
    queryKey: key,
    enabled: !!tenantId,
    staleTime: 30_000,
    retry: false,
    queryFn: () => invokeOptin(tenantId!, { action: "get" }, "We could not load this. Try again."),
  });

  const setEnabled = useMutation({
    mutationFn: async (enabled: boolean) => {
      if (!tenantId) throw new Error("Your company isn't loaded yet. Try again in a moment.");
      if (enabled) {
        // Always ask: the server only accepts a code entered for this, in the last few minutes.
        const passed = await requireStepUp(
          {
            actionKey: AUTO_DEPOSIT_OPTIN_TOTP_ACTION,
            checkId: null,
            tenantId,
            title: "Turn on automatic deposits",
            description: "Enter the 6-digit code from your authenticator app.",
          },
          { force: true },
        );
        if (!passed) {
          throw new AutoDepositOptinError(autoDepositOptinErrorMessage("step_up_cancelled", ""), "step_up_cancelled");
        }
      }
      return invokeOptin(tenantId, { action: "set", enabled }, "That did not save. Try again.");
    },
    onSuccess: (saved) => {
      qc.setQueryData(key, saved);
    },
  });

  return { optin, setEnabled, unavailable: autoDepositOptinUnavailable(optin.error) };
}
