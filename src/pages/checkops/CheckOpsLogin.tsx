import { useState, useEffect } from "react";
import { Link, useNavigate } from "react-router-dom";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { useToast } from "@/hooks/use-toast";
import { Loader2, ArrowLeft, KeyRound, Mail, CheckCircle2 } from "lucide-react";
import { CheckOpsLogo } from "@/components/marketing/CheckOpsLogo";
import { useAuth } from "@/hooks/useAuth";
import { isPlatformOwner } from "@/lib/masterMerchant";
import { isAwsStaging, isAwsStagingHttpsPasskeysEnabled } from "@/lib/awsStaging";
import { isAwsStagingSite } from "@/lib/awsStagingSite";
import { signInWithAwsPasskey } from "@/lib/awsPasskeys";
import { passkeysSupported, sendMagicLink, signInWithPasskey } from "@/lib/passkeys";
import { classifyLoginMemberships, INACTIVE_ORG_LOGIN_MESSAGE, membershipLookupFailureMessage, NO_MEMBERSHIP_LOGIN_MESSAGE, type LoginMembershipRow } from "@/lib/loginMembership";
import { readPendingAwsEmailOtp, startAwsEmailOtp, verifyAwsEmailOtp } from "@/lib/awsPasswordless";
import { isNativeApp } from "@/lib/nativeApp";

/** Passwordless ChecksOps sign-in. AWS staging: Cognito WebAuthn + EMAIL_OTP only. No password path. */
export default function CheckOpsLogin() {
  const navigate = useNavigate();
  const { toast } = useToast();
  const { user, loading: authLoading } = useAuth();
  const awsStaging = isAwsStaging();
  const awsHttpsPasskeys = isAwsStagingHttpsPasskeysEnabled();
  const stagingSite = isAwsStagingSite();
  const pendingAws = awsStaging ? readPendingAwsEmailOtp() : null;
  const [email, setEmail] = useState(pendingAws?.email || "");
  const [loading, setLoading] = useState(false);
  const [linkSent, setLinkSent] = useState(Boolean(pendingAws));
  const [awsSession, setAwsSession] = useState(pendingAws?.session || "");
  // App Store review demo account: no email is sent and its demo code may contain letters.
  const [appReview, setAppReview] = useState(pendingAws?.appReview === true);
  const [code, setCode] = useState("");
  // Production: Supabase SimpleWebAuthn. AWS staging: Cognito WebAuthn only on https://staging.checksops.com.
  const supportsPasskeys = awsStaging
    ? awsHttpsPasskeys && passkeysSupported()
    : passkeysSupported();

  useEffect(() => {
    if (authLoading || !user) return;
    void resolveAndRedirect(user.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id, authLoading]);

  const resolveAndRedirect = async (userId: string, emailHint?: string | null) => {
    let resolvedUserId = userId;
    let emailLc = (emailHint ?? user?.email ?? "").trim().toLowerCase();
    if (!isPlatformOwner(emailLc, resolvedUserId)) {
      const { data: fresh } = await supabase.auth.getUser();
      emailLc = (fresh.user?.email ?? emailLc).trim().toLowerCase();
      resolvedUserId = fresh.user?.id || resolvedUserId;
    }
    if (isPlatformOwner(emailLc, resolvedUserId)) {
      navigate(`/admin/tenants`, { replace: true });
      return;
    }
    const { data: roleRows, error: roleError } = await supabase.from("user_roles").select("role").eq("user_id", resolvedUserId);
    const roles = new Set((roleRows ?? []).map((r) => r.role));
    const hasChecksOpsRole = roles.has("admin") || roles.has("staff") || roles.has("read_only") || roles.has("guided") || roles.has("contractor") || roles.has("client");
    if (!hasChecksOpsRole && roles.has("mortgage_agent")) {
      await supabase.auth.signOut();
      toast({ title: "This is the wrong sign-in page for your account", description: "Your account is for the Mortgage Desk. Sign in at /mortgage-ops/login instead.", variant: "destructive" });
      return;
    }
    // No `!inner`: keep membership rows whose tenant is inactive (AWS embeds read the active-only tenants_public view).
    const { data, error } = await supabase.from("tenant_users").select("tenant_id, tenants(slug, subscription_status)").eq("user_id", resolvedUserId);
    // A refused lookup (login MFA not finished, session not bound, network) returns no rows: say why
    // instead of "not a member of any organization".
    const lookupFailure = membershipLookupFailureMessage(error ?? roleError);
    if (lookupFailure) {
      await supabase.auth.signOut();
      toast({ ...lookupFailure, variant: "destructive" });
      return;
    }
    const membership = classifyLoginMemberships(data as LoginMembershipRow[] | null);
    if (membership.kind !== "active") {
      await supabase.auth.signOut();
      const message = membership.kind === "inactive" ? INACTIVE_ORG_LOGIN_MESSAGE : NO_MEMBERSHIP_LOGIN_MESSAGE;
      toast({ ...message, variant: "destructive" });
      return;
    }
    navigate(`/${membership.slug}/checks`, { replace: true });
  };

  const handlePasskey = async () => {
    setLoading(true);
    try {
      if (awsStaging) {
        if (!awsHttpsPasskeys) {
          throw new Error("Passkeys only work on staging.checksops.com. Use the email code to sign in here.");
        }
        // Persist Cognito tokens + emit SIGNED_IN, then full reload so useAuth()
        // hydrates before route guards run (same pattern as EMAIL_OTP verify).
        await signInWithAwsPasskey(email);
        window.location.assign("/login");
        return;
      }
      const result = await signInWithPasskey(email || undefined);
      const authedId = result.user?.id;
      if (!authedId) throw new Error("We couldn't sign you in. Try again.");
      await resolveAndRedirect(authedId, result.user?.email ?? email);
    } catch (err: any) {
      toast({ title: "We couldn't sign you in with your passkey", description: err.message || "Try the email link instead.", variant: "destructive" });
    } finally { setLoading(false); }
  };

  const handleMagicLink = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim()) { toast({ title: "Enter your email", variant: "destructive" }); return; }
    setLoading(true);
    try {
      if (awsStaging) {
        const pending = await startAwsEmailOtp(email);
        setEmail(pending.email);
        setAwsSession(pending.session);
        setAppReview(pending.appReview === true);
        setLinkSent(true);
      } else {
        await sendMagicLink(email, `${window.location.origin}/login`);
        setLinkSent(true);
      }
    } catch (err: any) {
      toast({ title: awsStaging ? "Could not send verification code" : "Could not send sign-in link", description: err.message, variant: "destructive" });
    } finally { setLoading(false); }
  };

  const handleAwsVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    try {
      await verifyAwsEmailOtp(email, awsSession, code, {
        authClient: supabase as any,
        appReview,
      });
      window.location.assign("/login");
    } catch (err: any) {
      toast({ title: "That code didn't work", description: err.message || "Request a new code and try again.", variant: "destructive" });
    } finally { setLoading(false); }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-primary/10 via-background to-background p-4">
      <Card className="w-full max-w-md rounded-2xl border-border/60 shadow-sm">
        <CardHeader className="text-center space-y-3 pb-2">
          <div className="mx-auto"><CheckOpsLogo className="h-16 md:h-20" /></div>
          <CardTitle className="text-xl md:text-2xl">Sign in to ChecksOps</CardTitle>
          <p className="text-xs text-muted-foreground">Access your organization's check workflows.{stagingSite ? " AWS staging." : ""}</p>
        </CardHeader>
        <CardContent className="pt-2 space-y-4">
          {linkSent ? (
            <>
              <Alert>
                <CheckCircle2 className="h-4 w-4" />
                <AlertDescription className="text-sm">
                  {awsStaging ? (appReview ? <>Enter the sign-in code for <span className="font-medium">{email}</span>.</> : <>Check <span className="font-medium">{email}</span> for your one-time verification code.</>) : <>Check <span className="font-medium">{email}</span> for your one-time sign-in link. It expires shortly.</>}
                </AlertDescription>
              </Alert>
              {awsStaging && (
                <form onSubmit={handleAwsVerify} className="space-y-3">
                  <div className="space-y-2">
                    <Label htmlFor="email-code">{appReview ? "Sign-in code" : "Email verification code"}</Label>
                    <Input id="email-code" inputMode={appReview ? "text" : "numeric"} autoComplete={appReview ? "off" : "one-time-code"} autoCapitalize="none" autoCorrect="off" spellCheck={false} value={code} onChange={(e) => setCode(e.target.value)} required autoFocus />
                  </div>
                  <Button type="submit" className="w-full" disabled={loading || !code.trim()}>{loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Verify and sign in</Button>
                  <Button type="button" variant="ghost" className="w-full" disabled={loading} onClick={() => { setLinkSent(false); setAwsSession(""); setAppReview(false); setCode(""); }}>Request a new code</Button>
                </form>
              )}
            </>
          ) : (
            <form onSubmit={handleMagicLink} className="space-y-4">
              <div className="space-y-2"><Label htmlFor="email">Email</Label><Input id="email" type="email" autoComplete="username webauthn" value={email} onChange={(e) => setEmail(e.target.value)} required /></div>
              {supportsPasskeys && <div className="space-y-1.5"><Button type="button" className="w-full" disabled={loading} onClick={() => void handlePasskey()}>{loading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <KeyRound className="mr-2 h-4 w-4" />}Sign in with a passkey<Badge variant="secondary" className="ml-2">Recommended</Badge></Button><p className="text-center text-[11px] text-muted-foreground">Fastest and most secure — Face ID, Touch ID or Windows Hello.</p></div>}
              {supportsPasskeys && <div className="relative py-1"><div className="absolute inset-0 flex items-center"><span className="w-full border-t border-border/60" /></div><div className="relative flex justify-center"><span className="bg-card px-2 text-[11px] tracking-wide text-muted-foreground">or</span></div></div>}
              <Button type="submit" variant="outline" className="w-full" disabled={loading}>{loading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Mail className="mr-2 h-4 w-4" />}{awsStaging ? "Email me a verification code" : "Email me a sign-in link"}</Button>
              <p className="text-center text-[11px] text-muted-foreground">{stagingSite
                ? (awsHttpsPasskeys
                  ? "AWS staging: passkeys use Cognito WebAuthn; email verification remains available. Password sign-in is disabled."
                  : "AWS staging passkeys require https://staging.checksops.com. Use email verification on this origin. Password sign-in is disabled.")
                : "Two-factor verification is still required before any money moves."}</p>
            </form>
          )}
          <div className="mt-6 pt-4 border-t border-border/40 flex flex-col items-center gap-1">{/* No sign-up in the app: accounts are created on the website, so the App Store's in-app account deletion rule (5.1.1(v)) does not apply to the app. */}{!isNativeApp() && <Button variant="ghost" size="sm" asChild className="text-xs text-muted-foreground"><Link to="/signup">Need an account? Create one</Link></Button>}{/* In the app, / is this login screen, so there is no website to go back to. */}{!isNativeApp() && <Button variant="ghost" size="sm" asChild className="text-xs text-muted-foreground"><Link to="/"><ArrowLeft className="h-3 w-3 mr-1" /> Back to checksops.com</Link></Button>}</div>
        </CardContent>
      </Card>
    </div>
  );
}
