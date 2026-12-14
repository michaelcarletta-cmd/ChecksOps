import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/useAuth";
import { useTenant } from "@/contexts/TenantContext";
import { awsApiBaseUrl } from "@/lib/awsStaging";
import {
  checkAltProviderUserMessage,
  invokeAwsCheckAltProviderFunction,
  requireAwsCheckAltProviderPath,
} from "@/lib/awsCheckAltMoneyPath";
import { isPlatformOwner } from "@/lib/masterMerchant";
import {
  CHECKALT_BUS_UNIT_NAME_MAX,
  buildSetBusinessUnitBody,
  businessUnitChanged,
  businessUnitForm,
  businessUnitFromStatus,
  statusHasBusinessUnit,
  validateBusinessUnit,
} from "@/lib/payments/checkAltBusinessUnit";
import {
  CHECKALT_FI_KEY_MAX,
  buildSetFiKeyBody,
  fiKeyDisplay,
  fiKeyFromStatus,
  statusHasFiKey,
  tenantFiKeyReady,
  validateTenantFiKey,
} from "@/lib/payments/checkAltTenantFiKey";
import {
  type CheckAltProviderAnswer,
  checkAltProviderAnswer,
  checkAltProviderMessage,
  checkAltProviderSummary,
} from "@/lib/payments/checkAltProviderAnswer";
import { AlertTriangle, Building2, KeyRound, Landmark, Loader2, Save, ShieldCheck, UserCheck, UserPlus } from "lucide-react";

/** Digits only, 5-17. No routing number: Check Alt binds the bank through the platform FI key. */
export const CHECKALT_ACCOUNT_NUMBER_PATTERN = /^\d{5,17}$/;

/** A plain email shape check before Register is enabled; the server still validates. */
export const CHECKALT_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Six digits from the authenticator app. */
export const CHECKALT_TOTP_CODE_PATTERN = /^\d{6}$/;

/**
 * Readable text for a refused Check Alt call: the reviewed provider sentences
 * (checkAltProviderUserMessage) when the code maps, else the server's
 * `message`, else the error text.
 */
const checkAltErrorText = (data: unknown, error: unknown): string => {
  const mapped = checkAltProviderUserMessage(error);
  const raw = error instanceof Error ? error.message : String(error || "");
  if (mapped !== raw) return mapped;
  const message = (data as { message?: unknown } | null)?.message;
  return typeof message === "string" && message.trim() ? message : mapped;
};

/** What checkalt-verify-account { action: "status" } returns. Account number is last four only. */
type CheckAltRegistrationStatus = {
  status?: "registered" | "not_registered";
  registered?: boolean;
  enabled?: boolean;
  registered_at?: string | null;
  sso_user_id?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  email?: string | null;
  account_last4?: string | null;
  environment?: string;
  /** SQL 179: present (possibly null) only when the server supports the business unit. */
  bus_unit_id?: string | null;
  bus_unit_name?: string | null;
  /** The tenant's own FI key: whether one is set and when, never the value. Absent on a server without it. */
  fi_key?: { configured?: boolean; updated_at?: string | null; source?: string; readable?: boolean };
};

const invokeCheckAlt = async (name: string, body: Record<string, unknown>) => {
  requireAwsCheckAltProviderPath({ apiBaseUrl: awsApiBaseUrl(), functionName: name });
  return invokeAwsCheckAltProviderFunction(name, { body }, { apiBaseUrl: awsApiBaseUrl() });
};

/**
 * Tenant-scoped Check Alt depositor registration (platform owner only).
 * Production: registers with Check Alt's live API and saves the tenant's
 * production checkalt_tenant_accounts row. Staging: the isolated UAT row.
 * Status and responses come from the server with the account number masked
 * to the last four digits; the full number is only ever typed, never read back.
 */
export function CheckAltTenantAccountCard({ tenantId: tenantIdProp, tenantName }: { tenantId?: string; tenantName?: string } = {}) {
  const { user } = useAuth();
  const { tenant: contextTenant } = useTenant();
  // Tenant Management passes the tenant being viewed; elsewhere it is the signed-in tenant.
  const tenantId = tenantIdProp ?? contextTenant?.id ?? null;
  const { toast } = useToast();
  const qc = useQueryClient();
  const canManage = isPlatformOwner(user?.email);
  const queryKey = ["checkalt-tenant-registration", tenantId];

  const { data: status, isLoading: statusLoading, error: statusError } = useQuery({
    queryKey,
    enabled: canManage && !!tenantId,
    queryFn: async (): Promise<CheckAltRegistrationStatus> => {
      const { data, error } = await invokeCheckAlt("checkalt-verify-account", {
        tenant_id: tenantId!,
        action: "status",
      });
      if (error) throw new Error(checkAltErrorText(data, error));
      return (data ?? {}) as CheckAltRegistrationStatus;
    },
  });

  const registered = status?.registered === true;

  const [reg, setReg] = useState({
    sso_user_id: "",
    first_name: "",
    last_name: "",
    email: "",
    deposit_account_number: "",
  });

  useEffect(() => {
    if (status) {
      setReg((prev) => ({
        sso_user_id: status.sso_user_id ?? "",
        first_name: status.first_name ?? "",
        last_name: status.last_name ?? "",
        email: status.email ?? "",
        // Never prefilled: the browser does not receive the stored number.
        deposit_account_number: prev.deposit_account_number,
      }));
    }
  }, [status]);

  const accountNumberValid = CHECKALT_ACCOUNT_NUMBER_PATTERN.test(reg.deposit_account_number.trim());
  const emailValid = CHECKALT_EMAIL_PATTERN.test(reg.email.trim());

  // Changing a registered deposit account needs a fresh authenticator code (the server decides;
  // a different last four, or the server asking for one, shows the field here).
  const [serverAskedForCode, setServerAskedForCode] = useState(false);
  const [totpCode, setTotpCode] = useState("");
  const typedLast4 = reg.deposit_account_number.trim().slice(-4);
  const changingAccount = registered && accountNumberValid && Boolean(status?.account_last4) && typedLast4 !== status?.account_last4;
  const codeNeeded = serverAskedForCode || changingAccount;
  const codeValid = CHECKALT_TOTP_CODE_PATTERN.test(totpCode.trim());

  const registerReady = Boolean(
    reg.sso_user_id.trim()
    && reg.first_name.trim()
    && reg.last_name.trim()
    && emailValid
    && accountNumberValid
    && (!codeNeeded || codeValid)
    && tenantId,
  );

  // Check Alt's own answer when it refused the last Register / Re-register (masked by the server).
  const [registerRefusal, setRegisterRefusal] = useState<CheckAltProviderAnswer | null>(null);

  const registerMutation = useMutation({
    mutationFn: async () => {
      if (!tenantId) throw new Error("No tenant selected");
      setRegisterRefusal(null);
      const { data, error } = await invokeCheckAlt("checkalt-register-account", {
        tenant_id: tenantId,
        sso_user_id: reg.sso_user_id.trim(),
        first_name: reg.first_name.trim(),
        last_name: reg.last_name.trim(),
        email: reg.email.trim(),
        deposit_account_number: reg.deposit_account_number.trim(),
        ...(codeNeeded ? { totp_code: totpCode.trim() } : {}),
      });
      if (error) {
        if ((data as { code_required?: unknown } | null)?.code_required === true) setServerAskedForCode(true);
        setTotpCode("");
        const answer = checkAltProviderAnswer(data);
        setRegisterRefusal(answer);
        const text = checkAltErrorText(data, error);
        throw new Error(answer ? `${text} ${checkAltProviderSummary(answer)}` : text);
      }
      return data as CheckAltRegistrationStatus & { warning?: string; account_changed?: boolean };
    },
    onSuccess: (data) => {
      setReg((prev) => ({ ...prev, deposit_account_number: "" }));
      setServerAskedForCode(false);
      setTotpCode("");
      toast({
        title: data?.account_changed ? "Deposit account changed" : "Account registered with Check Alt",
        description: data?.warning || (data?.account_last4
          ? `Deposit account ending ${data.account_last4}${data?.account_changed ? ". The company has been emailed about the change." : ""}`
          : undefined),
      });
      qc.invalidateQueries({ queryKey: ["checkalt-tenant-registration"] });
    },
    onError: (e: unknown) =>
      toast({
        title: "Registration failed",
        description: e instanceof Error ? e.message : "Unknown error",
        variant: "destructive",
      }),
  });

  // Check Alt business unit (SQL 179): saved on the existing registration; never sent to Check Alt here.
  const businessUnitSupported = statusHasBusinessUnit(status);
  const storedBusinessUnit = businessUnitFromStatus(status);
  const [busUnit, setBusUnit] = useState(() => businessUnitForm(null));
  useEffect(() => {
    if (status) setBusUnit(businessUnitForm(status));
  }, [status]);
  const busUnitErrors = validateBusinessUnit(busUnit);
  const busUnitReady = Boolean(
    tenantId
    && registered
    && businessUnitSupported
    && Object.keys(busUnitErrors).length === 0
    && businessUnitChanged(busUnit, storedBusinessUnit),
  );

  const businessUnitMutation = useMutation({
    mutationFn: async () => {
      if (!tenantId) throw new Error("No tenant selected");
      const { data, error } = await invokeCheckAlt("checkalt-register-account", buildSetBusinessUnitBody(tenantId, busUnit));
      if (error) throw new Error(checkAltErrorText(data, error));
      return businessUnitFromStatus(data);
    },
    onSuccess: (saved) => {
      toast({
        title: "Business unit saved",
        description: saved.bus_unit_id || saved.bus_unit_name
          ? [saved.bus_unit_id ? `ID ${saved.bus_unit_id}` : null, saved.bus_unit_name].filter(Boolean).join(" · ")
          : "The business unit was cleared.",
      });
      qc.invalidateQueries({ queryKey: ["checkalt-tenant-registration"] });
    },
    onError: (e: unknown) =>
      toast({
        title: "Couldn't save the business unit",
        description: e instanceof Error ? e.message : "Unknown error",
        variant: "destructive",
      }),
  });

  // The tenant's own Check Alt FI key: write-only. The browser types it once; the server keeps it in Secrets Manager
  // and only ever says whether one is set. Saving needs an authenticator code. No registration needed, no delete.
  const fiKeySupported = statusHasFiKey(status);
  const fiKeyState = fiKeyFromStatus(status);
  const fiKeyShown = fiKeyDisplay(fiKeyState);
  const [fiKeyInput, setFiKeyInput] = useState("");
  const [fiKeyCode, setFiKeyCode] = useState("");
  const fiKeyError = validateTenantFiKey(fiKeyInput);
  const fiKeyCodeValid = CHECKALT_TOTP_CODE_PATTERN.test(fiKeyCode.trim());
  const fiKeySaveReady = Boolean(tenantId && fiKeySupported && tenantFiKeyReady(fiKeyInput) && fiKeyCodeValid);

  const fiKeyMutation = useMutation({
    mutationFn: async () => {
      if (!tenantId) throw new Error("No tenant selected");
      const { data, error } = await invokeCheckAlt("checkalt-register-account", buildSetFiKeyBody(tenantId, fiKeyInput, fiKeyCode));
      // Whatever happens, the typed key and the code leave the page.
      setFiKeyInput("");
      setFiKeyCode("");
      if (error) throw new Error(checkAltErrorText(data, error));
      return fiKeyFromStatus(data);
    },
    onSuccess: (saved) => {
      toast({
        title: "FI key saved",
        description: saved?.updated_at
          ? `This tenant now uses its own FI key (updated ${new Date(saved.updated_at).toLocaleString()}).`
          : "This tenant now uses its own FI key.",
      });
      qc.invalidateQueries({ queryKey: ["checkalt-tenant-registration"] });
    },
    onError: (e: unknown) =>
      toast({
        title: "Couldn't save the FI key",
        description: e instanceof Error ? e.message : "Unknown error",
        variant: "destructive",
      }),
  });

  const [verifyResult, setVerifyResult] = useState<{ action: string; ok: boolean; payload: unknown } | null>(null);

  const verifyMutation = useMutation({
    mutationFn: async (action: "user" | "account") => {
      if (!tenantId) throw new Error("No tenant selected");
      const { data, error } = await invokeCheckAlt("checkalt-verify-account", { tenant_id: tenantId, action });
      // Server responses are already masked to the last four digits.
      const payload = (data as { data?: unknown; details?: unknown } | null)?.data
        ?? (data as { details?: unknown } | null)?.details
        ?? null;
      if (error) {
        setVerifyResult({ action, ok: false, payload });
        throw new Error(checkAltErrorText(data, error));
      }
      return { action, payload };
    },
    onSuccess: ({ action, payload }) => {
      setVerifyResult({ action, ok: true, payload });
      toast({
        title: action === "user" ? "Check Alt found this user" : "Check Alt found this deposit account",
        description: "This is Check Alt's live answer right now. Nothing was saved.",
      });
    },
    onError: (e: unknown) =>
      toast({
        title: "Check Alt verification failed",
        description: e instanceof Error ? e.message : "Unknown error",
        variant: "destructive",
      }),
  });

  if (!canManage) {
    return (
      <Card>
        <CardContent className="py-8 text-center text-sm text-muted-foreground">
          Tenant CheckAlt account settings are restricted to the platform owner.
        </CardContent>
      </Card>
    );
  }

  const environmentLabel = status?.environment === "production" ? "Production" : status?.environment === "uat" ? "UAT" : null;

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2 text-sm">
              <UserPlus className="h-4 w-4 text-primary" />
              Register Tenant Account with CheckAlt
            </CardTitle>
            <CardDescription>
              Registers {tenantName ? <strong>{tenantName}</strong> : "this tenant"}'s depositor with Check Alt
              (<code>/fincapture/useraccount/register</code>). The User ID becomes the
              <code className="ml-1">ssoKey</code> used on every deposit submitted for this tenant, and deposits
              are credited to the account number registered here.
            </CardDescription>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            {registered ? (
              <Badge variant="default">
                <ShieldCheck className="h-3 w-3 mr-1" /> Registered
              </Badge>
            ) : (
              <Badge variant="outline">
                <AlertTriangle className="h-3 w-3 mr-1" /> Not registered
              </Badge>
            )}
            {environmentLabel ? (
              <span className="text-[10px] text-muted-foreground">{environmentLabel}</span>
            ) : null}
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {statusLoading ? (
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        ) : (
          <>
            {statusError ? (
              <p className="text-xs text-destructive">
                Could not load the Check Alt registration: {statusError instanceof Error ? statusError.message : "unknown error"}
              </p>
            ) : null}
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="sso_user_id">User ID (ssoKey)</Label>
                <Input
                  id="sso_user_id"
                  placeholder="e.g. mcarletta"
                  value={reg.sso_user_id}
                  onChange={(e) => setReg({ ...reg, sso_user_id: e.target.value })}
                />
                <p className="text-xs text-muted-foreground">
                  Unique identifier for this depositor. Becomes the <code>ssoKey</code> on all deposits.
                </p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="reg_email">Email address</Label>
                <Input
                  id="reg_email"
                  type="email"
                  placeholder="user@company.com"
                  value={reg.email}
                  onChange={(e) => setReg({ ...reg, email: e.target.value })}
                />
                {reg.email.trim() && !emailValid ? (
                  <p className="text-xs text-destructive">Enter a valid email address, like name@company.com.</p>
                ) : null}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="reg_first">First name</Label>
                <Input
                  id="reg_first"
                  value={reg.first_name}
                  onChange={(e) => setReg({ ...reg, first_name: e.target.value })}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="reg_last">Last name</Label>
                <Input
                  id="reg_last"
                  value={reg.last_name}
                  onChange={(e) => setReg({ ...reg, last_name: e.target.value })}
                />
              </div>
              <div className="space-y-1.5 md:col-span-2">
                <Label htmlFor="reg_acct">Deposit account number</Label>
                <Input
                  id="reg_acct"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder={
                    status?.account_last4
                      ? `On file: ending ${status.account_last4}. Enter the full number to re-register.`
                      : "Bank account number (digits only)"
                  }
                  value={reg.deposit_account_number}
                  onChange={(e) => setReg({ ...reg, deposit_account_number: e.target.value })}
                />
                {reg.deposit_account_number && !accountNumberValid ? (
                  <p className="text-xs text-destructive">Digits only, 5 to 17 digits.</p>
                ) : null}
              </div>
              {codeNeeded ? (
                <div className="space-y-1.5 md:col-span-2">
                  <Label htmlFor="reg_totp">Authenticator code</Label>
                  <Input
                    id="reg_totp"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    placeholder="6-digit code"
                    value={totpCode}
                    onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, ""))}
                  />
                  <p className="text-xs text-muted-foreground">
                    Changing the deposit account needs a new code from your authenticator app. The company is
                    emailed about the change.
                  </p>
                </div>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {registered ? (
                <>
                  <Landmark className="h-3 w-3" />
                  <span>Deposit account ending {status?.account_last4 ?? "----"}</span>
                  <Badge variant={status?.enabled ? "default" : "outline"} className="text-[10px]">
                    {status?.enabled ? "Enabled" : "Disabled"}
                  </Badge>
                  {status?.registered_at ? (
                    <span>Registered {new Date(status.registered_at).toLocaleString()}</span>
                  ) : null}
                </>
              ) : (
                <span>Not registered</span>
              )}
            </div>

            <div className="space-y-3 rounded-md border border-border/60 p-3" data-testid="checkalt-business-unit">
              <div className="flex items-center gap-2">
                <Building2 className="h-4 w-4 text-primary" />
                <p className="text-sm font-medium">Check Alt business unit</p>
              </div>
              {!businessUnitSupported && !statusError ? (
                <p className="text-xs text-muted-foreground">
                  The business unit fields appear here once the server update for them is live.
                </p>
              ) : (
                <>
                  <p className="text-xs text-muted-foreground">
                    The busUnitId and busUnitName Check Alt gave you for this company. Saved with this tenant's
                    registration; nothing is sent to Check Alt when you save.
                    {!registered ? " Register the account first." : ""}
                  </p>
                  <div className="grid gap-4 md:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="bus_unit_id">Business unit ID (busUnitId)</Label>
                      <Input
                        id="bus_unit_id"
                        inputMode="numeric"
                        autoComplete="off"
                        placeholder="e.g. 207841"
                        value={busUnit.bus_unit_id}
                        disabled={!registered}
                        onChange={(e) => setBusUnit({ ...busUnit, bus_unit_id: e.target.value })}
                      />
                      {busUnitErrors.bus_unit_id ? (
                        <p className="text-xs text-destructive">{busUnitErrors.bus_unit_id}</p>
                      ) : null}
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="bus_unit_name">Business unit name (busUnitName)</Label>
                      <Input
                        id="bus_unit_name"
                        autoComplete="off"
                        maxLength={CHECKALT_BUS_UNIT_NAME_MAX}
                        value={busUnit.bus_unit_name}
                        disabled={!registered}
                        onChange={(e) => setBusUnit({ ...busUnit, bus_unit_name: e.target.value })}
                      />
                      {busUnitErrors.bus_unit_name ? (
                        <p className="text-xs text-destructive">{busUnitErrors.bus_unit_name}</p>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex justify-end">
                    <Button
                      variant="outline"
                      onClick={() => businessUnitMutation.mutate()}
                      disabled={businessUnitMutation.isPending || !busUnitReady}
                    >
                      {businessUnitMutation.isPending
                        ? <Loader2 className="h-4 w-4 mr-1 animate-spin" />
                        : <Save className="h-4 w-4 mr-1" />}
                      Save business unit
                    </Button>
                  </div>
                </>
              )}
            </div>

            <div className="space-y-3 rounded-md border border-border/60 p-3" data-testid="checkalt-tenant-fi-key">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <KeyRound className="h-4 w-4 text-primary" />
                  <p className="text-sm font-medium">Check Alt FI key</p>
                </div>
                {fiKeySupported ? (
                  fiKeyShown === "tenant" ? (
                    <Badge variant="default" className="text-[10px]">
                      Tenant key set{fiKeyState?.updated_at ? ` (updated ${new Date(fiKeyState.updated_at).toLocaleString()})` : ""}
                    </Badge>
                  ) : fiKeyShown === "platform" ? (
                    <Badge variant="outline" className="text-[10px]">No FI key set</Badge>
                  ) : (
                    <Badge variant="outline" className="text-[10px]">Couldn't check</Badge>
                  )
                ) : null}
              </div>
              {!fiKeySupported && !statusError ? (
                <p className="text-xs text-muted-foreground">
                  The FI key field appears here once the server update for it is live.
                </p>
              ) : fiKeySupported ? (
                <>
                  <p className="text-xs text-muted-foreground">
                    The FI key Check Alt issued for this company. It is stored only in AWS Secrets Manager and is never
                    shown again; this tenant's registration, deposits and status checks use it. Until it is entered,
                    this company cannot register a depositor or send deposits to Check Alt (only the platform's own
                    company uses the platform key). Saving a new key replaces the old one and needs a code from your
                    authenticator app.
                    {fiKeyShown === "unknown" ? " The server could not check whether this tenant has its own key right now." : ""}
                  </p>
                  <div className="grid gap-4 md:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="tenant_fi_key">{fiKeyShown === "tenant" ? "Replace FI key" : "FI key"}</Label>
                      <Input
                        id="tenant_fi_key"
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        maxLength={CHECKALT_FI_KEY_MAX}
                        placeholder={fiKeyShown === "tenant" ? "Enter a new key to replace the current one" : "Paste the FI key from Check Alt"}
                        value={fiKeyInput}
                        onChange={(e) => setFiKeyInput(e.target.value)}
                      />
                      {fiKeyError ? <p className="text-xs text-destructive">{fiKeyError}</p> : null}
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="fi_key_totp">Authenticator code</Label>
                      <Input
                        id="fi_key_totp"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        maxLength={6}
                        placeholder="6-digit code"
                        value={fiKeyCode}
                        onChange={(e) => setFiKeyCode(e.target.value.replace(/\D/g, ""))}
                      />
                    </div>
                  </div>
                  <div className="flex justify-end">
                    <Button
                      variant="outline"
                      onClick={() => fiKeyMutation.mutate()}
                      disabled={fiKeyMutation.isPending || !fiKeySaveReady}
                    >
                      {fiKeyMutation.isPending
                        ? <Loader2 className="h-4 w-4 mr-1 animate-spin" />
                        : <Save className="h-4 w-4 mr-1" />}
                      Save FI key
                    </Button>
                  </div>
                </>
              ) : null}
            </div>

            {registerRefusal ? (
              <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3">
                <p className="text-xs font-medium mb-1">
                  {checkAltProviderSummary(registerRefusal)}
                </p>
                <p className="text-[11px] text-muted-foreground mb-1">
                  Check Alt's answer to the registration. Account numbers are masked; nothing was saved.
                </p>
                {registerRefusal.payload !== null && registerRefusal.payload !== undefined ? (
                  <pre className="text-[11px] overflow-x-auto whitespace-pre-wrap break-all text-muted-foreground">
                    {JSON.stringify(registerRefusal.payload, null, 2)}
                  </pre>
                ) : null}
              </div>
            ) : null}

            {verifyResult ? (
              <div className="rounded-md border border-border/60 bg-muted/30 p-3">
                <p className="text-xs font-medium mb-1">
                  Check Alt's live answer for the {verifyResult.action === "user" ? "user" : "deposit account"}
                  {verifyResult.ok ? "" : " (failed)"}. Account numbers are masked; nothing was saved.
                </p>
                {!verifyResult.ok ? (
                  <p className="text-xs mb-1">
                    {checkAltProviderSummary({ status: null, message: checkAltProviderMessage(verifyResult.payload), payload: verifyResult.payload })}
                  </p>
                ) : null}
                <pre className="text-[11px] overflow-x-auto whitespace-pre-wrap break-all text-muted-foreground">
                  {JSON.stringify(verifyResult.payload, null, 2)}
                </pre>
              </div>
            ) : null}

            {!registered || !registerReady ? (
              <p className="text-right text-xs text-muted-foreground">
                {[
                  !registerReady
                    ? (codeNeeded && !codeValid && accountNumberValid
                      ? "Enter the 6-digit code from your authenticator app to change the deposit account."
                      : "Fill in every field with valid values to register.")
                    : null,
                  !registered ? "Verify is available once the account is registered." : null,
                ].filter(Boolean).join(" ")}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                variant="outline"
                onClick={() => verifyMutation.mutate("user")}
                disabled={verifyMutation.isPending || !registered}
              >
                {verifyMutation.isPending && verifyMutation.variables === "user"
                  ? <Loader2 className="h-4 w-4 mr-1 animate-spin" />
                  : <UserCheck className="h-4 w-4 mr-1" />}
                Verify user
              </Button>
              <Button
                variant="outline"
                onClick={() => verifyMutation.mutate("account")}
                disabled={verifyMutation.isPending || !registered}
              >
                {verifyMutation.isPending && verifyMutation.variables === "account"
                  ? <Loader2 className="h-4 w-4 mr-1 animate-spin" />
                  : <Landmark className="h-4 w-4 mr-1" />}
                Verify account
              </Button>
              <Button
                onClick={() => registerMutation.mutate()}
                disabled={registerMutation.isPending || !registerReady}
              >
                {registerMutation.isPending
                  ? <Loader2 className="h-4 w-4 mr-1 animate-spin" />
                  : <UserPlus className="h-4 w-4 mr-1" />}
                {registered ? "Re-register account" : "Register account"}
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
