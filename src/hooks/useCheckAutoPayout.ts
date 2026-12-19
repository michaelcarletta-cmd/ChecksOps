import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useStepUp } from "@/hooks/useStepUp";
import {
  CHECK_AUTO_PAYOUT_FUNCTION,
  CHECK_AUTO_PAYOUT_TOTP_ACTION,
  CheckAutoPayoutError,
  checkAutoPayoutErrorMessage,
  checkAutoPayoutFromReply,
  checkAutoPayoutQueryKey,
  checkAutoPayoutUnavailable,
  type CheckAutoPayout,
  type CheckAutoPayoutReply,
} from "@/lib/checkAutoPayout";

type InvokeError = { message?: string; context?: { status?: number; body?: unknown; json?: () => Promise<CheckAutoPayoutReply> } };

/** The reply body of a refused call: Supabase puts a Response on `context`, AWS the parsed body on `context.body`. */
async function refusedReply(error: InvokeError, data: unknown): Promise<CheckAutoPayoutReply | null> {
  if (typeof error.context?.json === "function") {
    try {
      return await error.context.json();
    } catch {
      /* fall through to data */
    }
  } else if (error.context?.body && typeof error.context.body === "object") {
    return error.context.body as CheckAutoPayoutReply;
  }
  return data && typeof data === "object" ? (data as CheckAutoPayoutReply) : null;
}

async function invokePayout(checkId: string, body: Record<string, unknown>, fallback: string): Promise<CheckAutoPayout> {
  const { data, error } = await supabase.functions.invoke(CHECK_AUTO_PAYOUT_FUNCTION, {
    body: { ...body, checkId },
  });
  const refused = (reply: CheckAutoPayoutReply | null, status: number | null) => {
    const code = typeof reply?.error === "string" ? reply.error : null;
    return new CheckAutoPayoutError(checkAutoPayoutErrorMessage(code, fallback), code, status);
  };
  if (error) {
    const invokeError = error as InvokeError;
    throw refused(await refusedReply(invokeError, data), invokeError.context?.status ?? null);
  }
  const reply = data as CheckAutoPayoutReply | null;
  if (reply?.error || reply?.ok === false) throw refused(reply, null);
  return checkAutoPayoutFromReply(reply, checkId);
}

/**
 * One check's automatic payout. Turning it on asks for the member's authenticator code first (the
 * existing step-up dialog, action payout.auto_arm for the check's company, as the server named it),
 * then calls the server; turning it off calls the server with no code.
 */
export function useCheckAutoPayout(checkId: string | null | undefined) {
  const qc = useQueryClient();
  const { requireStepUp } = useStepUp();
  const key = checkAutoPayoutQueryKey(checkId ?? "");

  const payout = useQuery<CheckAutoPayout>({
    queryKey: key,
    enabled: !!checkId,
    // The shares and the check amount change on other screens: read again each time this one opens.
    staleTime: 0,
    retry: false,
    queryFn: () => invokePayout(checkId!, { action: "get" }, "We could not load this. Try again."),
  });

  const setEnabled = useMutation({
    mutationFn: async (enabled: boolean) => {
      if (!checkId) throw new Error("This check isn't loaded yet. Try again in a moment.");
      if (enabled) {
        // The company that owns the check, as the server stated it (never the viewer's own company).
        const tenantId = payout.data?.tenant_id ?? null;
        if (!tenantId) throw new Error("This check isn't loaded yet. Try again in a moment.");
        // Always ask: the server only accepts a code entered for this, in the last few minutes.
        const passed = await requireStepUp(
          {
            actionKey: CHECK_AUTO_PAYOUT_TOTP_ACTION,
            checkId,
            tenantId,
            title: "Turn on automatic payment",
            description: "Enter the 6-digit code from your authenticator app.",
          },
          { force: true },
        );
        if (!passed) {
          throw new CheckAutoPayoutError(checkAutoPayoutErrorMessage("step_up_cancelled", ""), "step_up_cancelled");
        }
      }
      return invokePayout(checkId, { action: "set", enabled }, "That did not save. Try again.");
    },
    onSuccess: (saved) => {
      qc.setQueryData(key, saved);
    },
    onError: () => {
      // A refusal often means the check moved on (paid, shares changed): show what the server says now.
      void qc.invalidateQueries({ queryKey: key });
    },
  });

  return {
    payout,
    setEnabled,
    unavailable: checkAutoPayoutUnavailable(payout.error),
    /** The viewer is not a member of the check's company: there is nothing here for them. */
    notAllowed: payout.error instanceof CheckAutoPayoutError && payout.error.code === "not_authorized",
  };
}
