import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useStepUp } from "@/hooks/useStepUp";
import {
  WALLET_TOPUP_FUNCTION,
  WALLET_TOPUP_TOTP_ACTION,
  WalletTopupError,
  walletTopupErrorMessage,
  walletTopupFromReply,
  walletTopupUnavailable,
  type WalletTopup,
  type WalletTopupKind,
  type WalletTopupReply,
} from "@/lib/payments/walletTopup";

type InvokeError = { message?: string; context?: { status?: number; body?: unknown; json?: () => Promise<WalletTopupReply> } };

/** The reply body of a refused call: Supabase puts a Response on `context`, AWS the parsed body on `context.body`. */
async function refusedReply(error: InvokeError, data: unknown): Promise<WalletTopupReply | null> {
  if (typeof error.context?.json === "function") {
    try {
      return await error.context.json();
    } catch {
      /* fall through to data */
    }
  } else if (error.context?.body && typeof error.context.body === "object") {
    return error.context.body as WalletTopupReply;
  }
  return data && typeof data === "object" ? (data as WalletTopupReply) : null;
}

async function invokeTopup(tenantId: string, body: Record<string, unknown>, fallback: string): Promise<WalletTopup> {
  const { data, error } = await supabase.functions.invoke(WALLET_TOPUP_FUNCTION, {
    body: { ...body, tenant_id: tenantId },
  });
  const refused = (reply: WalletTopupReply | null, status: number | null) => {
    const code = typeof reply?.error === "string" ? reply.error : null;
    return new WalletTopupError(walletTopupErrorMessage(code, fallback), code, status);
  };
  if (error) {
    const invokeError = error as InvokeError;
    throw refused(await refusedReply(invokeError, data), invokeError.context?.status ?? null);
  }
  const reply = data as WalletTopupReply | null;
  if (reply?.error || reply?.ok === false) throw refused(reply, null);
  return walletTopupFromReply(reply, tenantId);
}

/**
 * A company's wallet top-up robots (SQL 199). Turning one on asks for the member's authenticator
 * code first (the step-up dialog, action wallet.topup_authorize for this company); turning one off
 * calls the server with no code.
 */
export function useWalletTopup(tenantId: string | null | undefined) {
  const qc = useQueryClient();
  const { requireStepUp } = useStepUp();
  const key = ["tenant-wallet-topup", tenantId];

  const topup = useQuery<WalletTopup>({
    queryKey: key,
    enabled: !!tenantId,
    staleTime: 30_000,
    retry: false,
    queryFn: () => invokeTopup(tenantId!, { action: "get" }, "We could not load this. Try again."),
  });

  const setRobot = useMutation({
    mutationFn: async ({ kind, enabled }: { kind: WalletTopupKind; enabled: boolean }) => {
      if (!tenantId) throw new Error("Your company isn't loaded yet. Try again in a moment.");
      if (enabled) {
        // Always ask: the server only accepts a code entered for this, in the last few minutes.
        const passed = await requireStepUp(
          {
            actionKey: WALLET_TOPUP_TOTP_ACTION,
            checkId: null,
            tenantId,
            title: kind === "early" ? "Turn on pull early" : "Keep the extra in your ChecksOps balance",
            description: "Enter the 6-digit code from your authenticator app.",
          },
          { force: true },
        );
        if (!passed) {
          throw new WalletTopupError(walletTopupErrorMessage("step_up_cancelled", ""), "step_up_cancelled");
        }
      }
      return invokeTopup(tenantId, { action: "set", kind, enabled }, "That did not save. Try again.");
    },
    onSuccess: (saved) => {
      qc.setQueryData(key, saved);
    },
  });

  return { topup, setRobot, unavailable: walletTopupUnavailable(topup.error) };
}
