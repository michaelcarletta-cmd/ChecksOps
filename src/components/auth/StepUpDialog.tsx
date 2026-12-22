import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Loader2, ShieldCheck, RefreshCw } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import type { StepUpRequest } from "@/hooks/useStepUp";
import {
  associateAwsTotp,
  awsMfaAvailable,
  getAwsMfaStatus,
  normalizeEmailSetupCode,
  stepUpAwsTotp,
  verifyAwsTotp,
  LOGIN_MFA_ACTION,
  type AwsTotpAssociation,
} from "@/lib/awsMfa";
import { AUTO_DEPOSIT_OPTIN_TOTP_ACTION } from "@/lib/autoDepositOptin";
import { CHECK_AUTO_PAYOUT_TOTP_ACTION } from "@/lib/checkAutoPayout";
import { AUTO_DEPOSIT_CHECK_ACTION, isCheckBoundAction } from "@/lib/financialStepUp";
import { TOTP_BOUNDARY_MESSAGE, normalizeTotpCode, totpUserFailureMessage } from "@/lib/totpCode";
import { resolveTotpOtpauthUri, totpQrDataUrl } from "@/lib/totpQr";
import { TotpQrDisplay } from "@/components/auth/TotpQrDisplay";

interface Props {
  request: StepUpRequest | null;
  onResolved: (ok: boolean) => void;
  onFactorsChanged: () => Promise<void> | void;
}

type Mode = "loading" | "verify" | "email-code" | "enroll" | "setup-error";

/**
 * Blocking two-factor challenge shown before any money-movement action.
 * If the user has no TOTP authenticator yet, it enrolls one inline — there is
 * no path to a financial action that skips this dialog.
 */
export function StepUpDialog({ request, onResolved, onFactorsChanged }: Props) {
  const { toast } = useToast();
  const open = request !== null;

  const [mode, setMode] = useState<Mode>("loading");
  const [factorId, setFactorId] = useState<string | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [setupAttempt, setSetupAttempt] = useState(0);
  // First-time setup (finding 8): the API emails a code before it issues the secret.
  const [emailChallenge, setEmailChallenge] = useState<string | null>(null);
  const [emailHint, setEmailHint] = useState<string | null>(null);
  const [stagingEmailCode, setStagingEmailCode] = useState<string | null>(null);
  const [enrollmentTicket, setEnrollmentTicket] = useState<string | null>(null);

  const showEnrollment = async (associated: AwsTotpAssociation) => {
    const uri = resolveTotpOtpauthUri({
      otpauthUri: associated.otpauthUri,
      secret: associated.secret,
    });
    const qrUrl = await totpQrDataUrl(uri);
    setFactorId("software-token");
    setSecret(associated.secret);
    setQr(qrUrl);
    setEnrollmentTicket(associated.enrollmentTicket);
    setEmailChallenge(null);
    setStagingEmailCode(null);
    setCode("");
    setMode("enroll");
  };

  useEffect(() => {
    if (!open) {
      setMode("loading");
      setCode("");
      setError(null);
      setQr(null);
      setSecret(null);
      setFactorId(null);
      setSetupAttempt(0);
      setEmailChallenge(null);
      setEmailHint(null);
      setStagingEmailCode(null);
      setEnrollmentTicket(null);
      return;
    }

    let cancelled = false;

    (async () => {
      if (awsMfaAvailable()) {
        try {
          const status = await getAwsMfaStatus();
          if (cancelled) return;
          if (status.totpEnrolled) {
            setFactorId("software-token");
            setMode("verify");
            return;
          }
          const associated = await associateAwsTotp();
          if (cancelled) return;
          if (associated.emailCodeRequired) {
            setFactorId("software-token");
            setEmailChallenge(associated.emailChallenge);
            setEmailHint(associated.emailHint);
            setStagingEmailCode(associated.stagingDebugCode);
            setCode("");
            setMode("email-code");
            return;
          }
          await showEnrollment(associated);
        } catch (err: unknown) {
          if (cancelled) return;
          setError(`We couldn't check your two-factor setup. Close this and try again. (${err instanceof Error ? err.message : String(err)})`);
          setMode("setup-error");
        }
        return;
      }

      const { data, error: listError } = await supabase.auth.mfa.listFactors();
      if (cancelled) return;
      if (listError) {
        setError(`We couldn't check your two-factor setup. Close this and try again. (${listError.message})`);
        setMode("setup-error");
        return;
      }

      const verifiedFactor = (data?.totp ?? []).find((f) => f.status === "verified");
      if (verifiedFactor) {
        setFactorId(verifiedFactor.id);
        setMode("verify");
        return;
      }

      // Clean up any half-finished enrollment so we can start fresh.
      for (const stale of (data?.totp ?? []).filter((f) => f.status !== "verified")) {
        const { error: cleanupError } = await supabase.auth.mfa.unenroll({ factorId: stale.id });
        if (cleanupError) {
          setError("We couldn't restart the unfinished setup. Select Restart setup to try again.");
          setMode("setup-error");
          return;
        }
      }

      const { data: enrolled, error: enrollError } = await supabase.auth.mfa.enroll({
        factorType: "totp",
        friendlyName: `ChecksOps ${new Date().toISOString().slice(0, 10)}`,
      });
      if (cancelled) return;
      if (enrollError || !enrolled) {
        setError(enrollError?.message ?? "We couldn't start two-factor setup. Close this and try again.");
        setMode("setup-error");
        return;
      }
      setFactorId(enrolled.id);
      setQr(enrolled.totp.qr_code);
      setSecret(enrolled.totp.secret);
      setMode("enroll");
    })();

    return () => {
      cancelled = true;
    };
  }, [open, setupAttempt]);

  const submitEmailCode = async () => {
    const emailCode = normalizeEmailSetupCode(code);
    if (!emailCode || !emailChallenge) {
      setError("Enter the 6-digit code from the setup email.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const associated = await associateAwsTotp(undefined, { challenge: emailChallenge, code: emailCode });
      if (associated.emailCodeRequired || !associated.secret) throw new Error("Request a new setup code and try again.");
      await showEnrollment(associated);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    if (!factorId) {
      setError("Two-factor is not ready yet. Close and try again.");
      return;
    }
    if (mode === "email-code") {
      await submitEmailCode();
      return;
    }
    const normalized = normalizeTotpCode(code);
    if (!normalized.ok) {
      setError("Enter the 6-digit code from your authenticator app.");
      return;
    }

    setBusy(true);
    setError(null);
    try {
      if (awsMfaAvailable()) {
        try {
          await supabase.auth.refreshSession();
        } catch {
          /* continue with the current access token */
        }
        if (mode === "enroll") {
          const enrolled = await verifyAwsTotp(normalized.code, {
            actionKey: request?.actionKey,
            tenantId: request?.tenantId,
            checkId: request?.checkId,
            enrollmentTicket,
          });
          if (!enrolled) throw new Error(TOTP_BOUNDARY_MESSAGE);
          if (
            request?.actionKey === "wallet.fund" ||
            request?.actionKey === "team.reset_totp" ||
            request?.actionKey === AUTO_DEPOSIT_OPTIN_TOTP_ACTION ||
            request?.actionKey === CHECK_AUTO_PAYOUT_TOTP_ACTION ||
            request?.actionKey === LOGIN_MFA_ACTION ||
            isCheckBoundAction(request?.actionKey)
          ) {
            // Setup checks the code without using it up, so the same code also
            // records this login's funding, Check Alt, teammate-reset,
            // automatic-deposit opt-in or automatic-payout confirmation on
            // the server.
            const stepped = await stepUpAwsTotp({
              code: normalized.code,
              actionKey: request.actionKey,
              tenantId: request.tenantId,
              checkId: request.actionKey === "wallet.fund" ? null : request.checkId,
            });
            if (!stepped) throw new Error(TOTP_BOUNDARY_MESSAGE);
          }
        } else {
          const stepped = await stepUpAwsTotp({
            code: normalized.code,
            actionKey: request?.actionKey,
            tenantId: request?.tenantId,
            checkId: request?.checkId,
          });
          if (!stepped) throw new Error(TOTP_BOUNDARY_MESSAGE);
        }
        await onFactorsChanged();
        toast({
          title: "Verified",
          description: request?.actionKey === AUTO_DEPOSIT_CHECK_ACTION
            || request?.actionKey === CHECK_AUTO_PAYOUT_TOTP_ACTION
            || request?.actionKey === AUTO_DEPOSIT_OPTIN_TOTP_ACTION
            ? "Your code was accepted."
            : request?.actionKey === "wallet.fund"
            || request?.actionKey === LOGIN_MFA_ACTION
            || isCheckBoundAction(request?.actionKey)
            ? "Two-factor confirmed until you sign out."
            : "Two-factor confirmed for this session. Production CheckAlt still requires membership of the check's company server-side.",
        });
        onResolved(true);
        return;
      }

      const { data: challenge, error: challengeError } =
        await supabase.auth.mfa.challenge({ factorId });
      if (challengeError || !challenge) throw challengeError ?? new Error("Challenge failed");

      const { error: verifyError } = await supabase.auth.mfa.verify({
        factorId,
        challengeId: challenge.id,
        code: normalized.code,
      });
      if (verifyError) throw verifyError;

      const { data: userData } = await supabase.auth.getUser();
      if (userData.user) {
        // Step-ups are recorded only by the server after it verifies the code
        // (auth-financial-totp insertAppStepUpLog). The browser never writes
        // financial_stepup_log: that table is not in the write allowlist.
        if (mode === "enroll") {
          await supabase
            .from("profiles")
            .update({ totp_enrolled_at: new Date().toISOString() })
            .eq("id", userData.user.id)
            .is("totp_enrolled_at", null);
        }
      }

      await onFactorsChanged();
      toast({
        title: "Verified",
        description: "Two-factor confirmed for this session.",
      });
      onResolved(true);
    } catch (err: unknown) {
      setError(totpUserFailureMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) onResolved(false); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-primary" />
            {request?.title
              ?? (request?.actionKey === "deposit.submit"
                ? "Deposit Verification"
                : request?.actionKey === "deposit.approve"
                  ? "Approval Verification"
                  : "Confirm with two-factor")}
          </DialogTitle>
          <DialogDescription>
            {request?.description
              ?? (isCheckBoundAction(request?.actionKey)
                ? "Enter the 6-digit code from your authenticator app. You'll only be asked once until you sign out."
                : "Money movement requires two-factor verification. Enter the 6-digit code from your authenticator app.")}
          </DialogDescription>
        </DialogHeader>

        {mode === "loading" && (
          <div className="flex items-center justify-center py-10">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        )}

        {mode === "email-code" && (
          <div className="space-y-2">
            <Alert>
              <AlertDescription className="text-xs space-y-2">
                <p className="font-medium">First, confirm it's you.</p>
                <p>
                  We emailed a 6-digit setup code to {emailHint ?? "your account email"}. Enter it below to
                  continue. The code expires in 10 minutes.
                </p>
                {stagingEmailCode && <p>Staging email is not delivered. Setup code: {stagingEmailCode}</p>}
              </AlertDescription>
            </Alert>
            <Label htmlFor="stepup-email-code">Email setup code</Label>
            <Input
              id="stepup-email-code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="000000"
              value={code}
              autoFocus
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
              onKeyDown={(e) => {
                if (e.key === "Enter") void submit();
              }}
            />
            <Button
              type="button"
              variant="link"
              size="sm"
              className="h-auto p-0 text-xs"
              disabled={busy}
              onClick={() => {
                setError(null);
                setMode("loading");
                setSetupAttempt((attempt) => attempt + 1);
              }}
            >
              Send a new code
            </Button>
            {error && <p className="text-xs text-destructive">{error}</p>}
          </div>
        )}

        {mode === "enroll" && (
          <div className="space-y-3">
            <Alert>
              <AlertDescription className="text-xs space-y-2">
                <p className="font-medium">Set this up once — it takes about a minute.</p>
                <ol className="list-decimal pl-4 space-y-1">
                  <li>
                    Install a free authenticator app on your phone:{" "}
                    <a href="https://apps.apple.com/app/google-authenticator/id388497605" target="_blank" rel="noreferrer" className="underline">Google Authenticator (iPhone)</a>,{" "}
                    <a href="https://play.google.com/store/apps/details?id=com.google.android.apps.authenticator2" target="_blank" rel="noreferrer" className="underline">Google Authenticator (Android)</a>,{" "}
                    <a href="https://apps.apple.com/app/microsoft-authenticator/id983156458" target="_blank" rel="noreferrer" className="underline">Microsoft Authenticator</a>, Authy, or 1Password.
                    On iPhone you can also use the built-in Passwords app.
                  </li>
                  <li>In the app, tap the “+” and choose Scan a QR code, then scan the square below. Can't scan? Choose “Enter a setup key” and paste the key underneath.</li>
                  <li>The app shows a 6-digit number that changes every 30 seconds. Type the current one below and press Verify.</li>
                </ol>
              </AlertDescription>
            </Alert>

            <TotpQrDisplay qr={qr} secret={secret} />
          </div>
        )}

        {mode === "setup-error" && (
          <Alert variant="destructive">
            <AlertDescription className="space-y-3 text-xs">
              <p>{error ?? "Two-factor setup could not be started."}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setError(null);
                  setMode("loading");
                  setSetupAttempt((attempt) => attempt + 1);
                }}
              >
                <RefreshCw className="mr-2 h-4 w-4" />
                Restart setup
              </Button>
            </AlertDescription>
          </Alert>
        )}

        {(mode === "verify" || mode === "enroll") && (
          <div className="space-y-2">
            <Label htmlFor="stepup-code">Authentication code</Label>
            <Input
              id="stepup-code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="000000"
              value={code}
              autoFocus
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
              onKeyDown={(e) => {
                if (e.key === "Enter") void submit();
              }}
            />
            {mode === "verify" && (
              <div className="space-y-2 text-xs text-muted-foreground">
                <p>
                  This account already has an authenticator linked. Open Google Authenticator,
                  Microsoft Authenticator, Authy, 1Password, or iPhone Passwords and enter the
                  current 6-digit number listed for ChecksOps.
                </p>
                <p>
                  Installing a new app will not recreate an existing code. If you no longer have
                  access to the linked app, an administrator must reset two-factor authentication
                  before you can set it up again.
                </p>
              </div>
            )}
            {error && <p className="text-xs text-destructive">{error}</p>}
          </div>
        )}


        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" disabled={busy} onClick={() => onResolved(false)}>
            Cancel
          </Button>
          <Button
            disabled={busy || mode === "loading" || mode === "setup-error" || !factorId}
            onClick={() => void submit()}
          >
            {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {mode === "email-code" ? "Continue" : "Verify"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
