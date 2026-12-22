import { useState, lazy, Suspense, useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { useTenant } from "@/contexts/TenantContext";
import { useAuth } from "@/hooks/useAuth";
import { supabase } from "@/integrations/supabase/client";
import { Navigate, Link, useLocation, useNavigate } from "react-router-dom";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { 
  LogOut, Building2, Users, Link2, CreditCard, Palette,
  Loader2, Save, Trash2, Receipt, Banknote, HelpCircle,
  ArrowDownToLine, FileBarChart, Gift, Shield, ShieldCheck, FileText
} from "lucide-react";
import { ReferralSettings } from "@/components/settings/ReferralSettings";
import { CheckCenterHelpPanel } from "@/components/check-review/CheckCenterHelp";
import { StakeholderAccountSettings } from "@/components/disbursement/StakeholderAccountSettings";
import { VendorPayeesSettings } from "@/components/disbursement/VendorPayeesSettings";
import { PAYMENT_FLAGS } from "@/lib/payments/featureFlags";
import { TenantBankAccountSettings } from "@/components/settings/TenantBankAccountSettings";
import { AutoDepositOptinCard } from "@/components/settings/AutoDepositOptinCard";
import { ProcoreConnectionCard } from "@/components/settings/ProcoreConnectionCard";
import { ClaimTitanConnectionCard } from "@/components/settings/ClaimTitanConnectionCard";
import { TenantUserManager } from "./TenantUserManager";
import { TenantDocumentLibrary } from "@/components/settings/TenantDocumentLibrary";
import { TenantPartnerManager } from "./TenantPartnerManager";
import { ManagerPanel } from "@/components/settings/ManagerPanel";
import { useCanMoveChecks } from "@/hooks/useCanMoveChecks";
import { ComplianceSettings } from "@/components/settings/ComplianceSettings";
import { isPlatformOwner } from "@/lib/masterMerchant";
import { CompanyBrandingSettings } from "@/components/settings/CompanyBrandingSettings";
import { EmailSenderSettings } from "@/components/settings/EmailSenderSettings";
import { SettingsHero } from "@/components/settings/SettingsHero";
import { SectionCard } from "@/components/settings/SectionCard";

import { ContractorServiceAreaCard } from "@/components/networking/ContractorServiceAreaCard";
import { ContractorLeadsCard } from "@/components/networking/ContractorLeadsCard";
import { ContractorVerificationStatusCard } from "@/components/networking/ContractorVerificationStatusCard";
import { Search as SearchIcon } from "lucide-react";
import { Settings as SettingsIcon } from "lucide-react";
import { PageHero } from "@/components/shell";
import { WorkspaceMessagesLink, WorkspaceNav } from "@/components/white-label/WorkspaceHeader";


import { PasskeyManagerCard } from "@/components/auth/PasskeyManagerCard";
import { TotpManagerCard } from "@/components/auth/TotpManagerCard";
import { FinancialTotpOnlyTestCard } from "@/components/auth/FinancialTotpOnlyTestCard";
import { CheckUsageCard } from "@/components/billing/CheckUsageCard";
import { TenantUsageTracker } from "@/components/billing/TenantUsageTracker";
import { BillingConfigPanel } from "@/components/billing/BillingConfigPanel";
import { TenantBillingAccountPanel } from "@/components/settings/TenantBillingAccountPanel";
import { useToast } from "@/hooks/use-toast";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isCheckOpsHost } from "@/lib/checkopsHost";
import { displayCase } from "@/lib/displayCase";


const DepositReports = lazy(() =>
  import("@/components/deposit-ops/DepositReports").then(m => ({ default: m.DepositReports }))
);
const MortgageCompaniesDirectory = lazy(() =>
  import("@/components/checks/MortgageCompaniesDirectory").then(m => ({ default: m.MortgageCompaniesDirectory }))
);

function resolveTenantBase(slug?: string | null): string {
  if (!slug) return "";
  if (isCheckOpsHost()) return `/${slug}`;
  return `/wl/${slug}`;
}

const TabLoader = () => (
  <div className="flex items-center justify-center py-12">
    <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
  </div>
);

const PageLoader = () => (
  <div className="min-h-screen flex items-center justify-center">
    <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
  </div>
);

function MyVerificationStatus() {
  const { user } = useAuth();
  const { data: profileId } = useQuery({
    queryKey: ["my-contractor-profile-id", user?.id],
    enabled: !!user?.id,
    queryFn: async () => {
      const { data } = await supabase
        .from("contractor_profiles")
        .select("id")
        .eq("user_id", user!.id)
        .maybeSingle();
      return data?.id ?? null;
    },
  });
  if (!profileId) return null;
  return <ContractorVerificationStatusCard contractorId={profileId} />;
}


export function WhiteLabelSettings() {
  const { tenant } = useTenant();
  const { user, loading } = useAuth();
  const canAccessManager = useCanMoveChecks();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const [activeTab, setActiveTab] = useState(() => {
    const tab = searchParams.get("tab");
    return !tab || tab === "ai-key" ? "profile" : tab;
  });

  useEffect(() => {
    const tab = searchParams.get("tab");
    if (tab && tab !== "ai-key") {
      setActiveTab(tab);
    } else if (tab === "ai-key") {
      setActiveTab("profile");
    }
  }, [searchParams]);

  const { data: tenantRole } = useQuery({
    queryKey: ["tenant-user-role", tenant?.id, user?.id],
    enabled: !!tenant?.id && !!user?.id,
    queryFn: async () => {
      const { data } = await supabase
        .from("tenant_users")
        .select("role")
        .eq("tenant_id", tenant!.id)
        .eq("user_id", user!.id)
        .maybeSingle();
      // Membership is the row itself; the role value is ignored (a member with
      // an empty role is still a member).
      return (data ? (data.role ?? "member") : null) as string | null;
    },
  });
  // Owner policy: every member of the tenant is a user with the same rights;
  // platform roles give no shortcut.
  const canManageTenant = Boolean(tenantRole);
  // Compliance & Docs is open to every member of the tenant (no role tiers); the
  // server's can_submit decides editing. The platform owner (by email) keeps access too.
  const isTenantMember = !!tenantRole;
  const canViewCompliance = isTenantMember || isPlatformOwner(user?.email);

  if (loading) return <PageLoader />;
  if (!user) return <Navigate to={tenant?.slug ? `${resolveTenantBase(tenant.slug)}/login` : "/login"} replace />;
  // Where this page is mounted (/{slug}, /wl/{slug}, or the root on a company's own domain).
  const tenantBase = location.pathname.replace(/\/settings\/?$/, "");


  return (
    <div className="min-h-screen bg-background">
      <header className="h-14 border-b border-border/70 bg-background/95 backdrop-blur flex items-center px-3 md:px-4 sticky top-0 z-40">
        <div className="flex flex-1 items-center gap-3 min-w-0 overflow-hidden">
          {tenant?.logo_url ? (
            <img src={tenant.logo_url} alt={tenant.name} className="h-7 md:h-8 w-auto max-w-full sm:max-w-[200px] object-contain object-left min-w-0" />
          ) : (
            <span className="text-sm font-medium truncate">{tenant?.name || "Settings"}</span>
          )}
        </div>
        <div className="ml-2 flex shrink-0 items-center gap-1 md:gap-2">
          <Dialog>
            <DialogTrigger asChild>
              <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0" title="ChecksOps Guide" aria-label="Open ChecksOps Guide">
                <HelpCircle className="h-4 w-4" />
              </Button>
            </DialogTrigger>
            <DialogContent className="max-w-3xl max-h-[85dvh] overflow-y-auto">
              <CheckCenterHelpPanel />
            </DialogContent>
          </Dialog>
          {tenant && <WorkspaceNav basePath={tenantBase} />}
          {tenant && <WorkspaceMessagesLink basePath={tenantBase} />}
        </div>
      </header>

      <main className="max-w-5xl mx-auto space-y-6 p-4 md:p-8">
        <PageHero
          eyebrow={tenant?.name || "Your organization"}
          icon={<SettingsIcon />}
          title="Settings"
          description="Your company profile, team, bank account, branding and compliance in one place."
        />

        <Tabs
          value={activeTab}
          onValueChange={(tab) => {
            setActiveTab(tab);
            // Keep the tab in ?tab= so a refresh stays on it.
            setSearchParams((prev) => {
              const next = new URLSearchParams(prev);
              if (tab === "profile") next.delete("tab");
              else next.set("tab", tab);
              return next;
            }, { replace: true });
          }}
          className="space-y-6"
        >
          <TabsList className="h-auto w-full flex-wrap justify-start gap-1 rounded-2xl bg-muted p-1">
            <TabsTrigger value="profile" className="gap-1.5 rounded-xl px-3 py-1.5 text-xs"><Building2 className="h-3 w-3" />Profile</TabsTrigger>
            <TabsTrigger value="usage" className="gap-1.5 rounded-xl px-3 py-1.5 text-xs"><Receipt className="h-3 w-3" />Usage</TabsTrigger>
            {canAccessManager && <TabsTrigger value="manager" className="gap-1.5 rounded-xl px-3 py-1.5 text-xs"><Shield className="h-3 w-3" />Manager</TabsTrigger>}
            {canManageTenant && <TabsTrigger value="users" className="gap-1.5 rounded-xl px-3 py-1.5 text-xs"><Users className="h-3 w-3" />Users</TabsTrigger>}
            {canManageTenant && <TabsTrigger value="partners" className="gap-1.5 rounded-xl px-3 py-1.5 text-xs"><Link2 className="h-3 w-3" />Partners</TabsTrigger>}
            {canManageTenant && <TabsTrigger value="banking" className="gap-1.5 rounded-xl px-3 py-1.5 text-xs"><Banknote className="h-3 w-3" />Bank Account/Payees</TabsTrigger>}
            {canManageTenant && <TabsTrigger value="branding" className="gap-1.5 rounded-xl px-3 py-1.5 text-xs"><Palette className="h-3 w-3" />Branding</TabsTrigger>}
            <TabsTrigger value="referrals" className="gap-1.5 rounded-xl px-3 py-1.5 text-xs"><Gift className="h-3 w-3" />Referrals</TabsTrigger>
            {canViewCompliance && <TabsTrigger value="compliance" className="gap-1.5 rounded-xl px-3 py-1.5 text-xs"><ShieldCheck className="h-3 w-3" />Compliance & Docs</TabsTrigger>}
            <TabsTrigger value="directory" className="gap-1.5 rounded-xl px-3 py-1.5 text-xs"><SearchIcon className="h-3 w-3" />Find-a-Pro Directory</TabsTrigger>
          </TabsList>


          <TabsContent value="profile" className="space-y-6">
            {tenant && <ProfileSettings tenant={tenant} />}
            <PasskeyManagerCard />
            <TotpManagerCard />
            <FinancialTotpOnlyTestCard />
            <SignOutCard loginPath={`${tenantBase}/login`} />
          </TabsContent>

          {canAccessManager && tenant && (
            <TabsContent value="manager">
              <ManagerPanel tenantId={tenant.id} basePath={tenantBase} />
            </TabsContent>
          )}



          <TabsContent value="usage" className="space-y-4">
            <TenantUsageTracker />
            <TenantBillingAccountPanel />
          </TabsContent>

          {canManageTenant && (
            <>
              <TabsContent value="users">
                {tenant && <TenantUserManager tenantId={tenant.id} />}
              </TabsContent>

              <TabsContent value="partners" className="space-y-6">
                <TenantPartnerManager />
                {tenant && <ProcoreConnectionCard tenantId={tenant.id} />}
                {tenant && <ClaimTitanConnectionCard tenantId={tenant.id} />}
              </TabsContent>

              <TabsContent value="banking" className="space-y-6">
                <TenantBankAccountSettings />
                {tenant && <AutoDepositOptinCard tenantId={tenant.id} />}
                <StakeholderAccountSettings />
                {PAYMENT_FLAGS.SHOW_VENDOR_PAYMENTS && <VendorPayeesSettings />}
              </TabsContent>

              <TabsContent value="branding" className="space-y-6">
                <CompanyBrandingSettings />
                <EmailSenderSettings showSendingDomain={false} />
              </TabsContent>
            </>
          )}

          <TabsContent value="referrals">
            <ReferralSettings />
          </TabsContent>


          {canViewCompliance && (
            <TabsContent value="compliance" className="space-y-8">
              <ComplianceSettings />
              {tenant && (
                <div className="pt-6 border-t border-border/60">
                  <TenantDocumentLibrary tenantId={tenant.id} />
                </div>
              )}
            </TabsContent>
          )}




          <TabsContent value="directory" className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle className="text-base flex items-center gap-2">
                  <SearchIcon className="h-4 w-4" /> How homeowners find you
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3 text-sm text-muted-foreground">
                <p>
                  Verified ChecksOps contractors are listed on the public{" "}
                  <a href="/find-a-pro" target="_blank" rel="noreferrer" className="text-primary underline">
                    Find a Pro directory
                  </a>{" "}
                  at <code>checksops.com/find-a-pro</code>. Homeowners enter their ZIP to see contractors whose service
                  area covers them, sorted by distance from your home base.
                </p>
                <p>
                  Set your <strong>ZIP prefixes</strong> (broad coverage), <strong>home-base ZIP</strong> (auto-fills
                  lat/lng), and <strong>service radius</strong> below. A homeowner match happens when either their ZIP
                  starts with one of your prefixes <em>or</em> they fall inside your radius.
                </p>
              </CardContent>
            </Card>
            <MyVerificationStatus />
            <ContractorServiceAreaCard />
            <ContractorLeadsCard />
          </TabsContent>
        </Tabs>


      </main>
    </div>
  );
}

/** The workspace's only sign-out button (owner 2026-12-22: moved here from the top bar). */
function SignOutCard({ loginPath }: { loginPath: string }) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const handleSignOut = async () => {
    setBusy(true);
    try {
      await supabase.auth.signOut();
      navigate(loginPath, { replace: true });
    } finally {
      setBusy(false);
    }
  };
  return (
    <SectionCard
      title="Sign out"
      icon={<LogOut className="h-4 w-4" />}
      accent="bg-muted"
      description={user?.email ? `Signed in as ${user.email}` : undefined}
    >
      <Button variant="outline" onClick={() => void handleSignOut()} disabled={busy}>
        {busy ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <LogOut className="h-4 w-4 mr-2" />}
        Sign out
      </Button>
    </SectionCard>
  );
}

/* ------------------------------------------------------------------ */
/*  Profile Settings                                                    */
/* ------------------------------------------------------------------ */

function ProfileSettings({ tenant }: { tenant: any }) {
  const { toast } = useToast();
  const [name, setName] = useState(tenant.name || "");
  const [saving, setSaving] = useState(false);
  const tenantUrl = isCheckOpsHost() ? `/${tenant.slug}/checks` : `/wl/${tenant.slug}/checks`;

  const handleSave = async () => {
    setSaving(true);
    const { error } = await supabase
      .from("tenants")
      .update({ name })
      .eq("id", tenant.id);
    setSaving(false);
    if (error) {
      toast({ title: "We couldn't save the company name. Try again.", description: error.message, variant: "destructive" });
    } else {
      toast({ title: "Profile updated" });
    }
  };

  return (
    <div className="space-y-6">
      <SettingsHero
        title="Company Profile"
        description="Your company identity and workspace URL."
        badge="Personal Settings"
        icon={<Building2 className="h-4 w-4 text-primary" />}
      />

      <SectionCard
        title="Company Information"
        icon={<Building2 className="h-4 w-4 text-sky-500" />}
        accent="bg-gradient-to-r from-sky-500/60 to-sky-500/10"
        description="Update how your company appears across ChecksOps"
      >
        <div className="space-y-2">
          <Label className="text-[11px] tracking-wide text-muted-foreground">Company Name</Label>
          <Input value={name} onChange={(e) => setName(e.target.value)} className="h-9" />
        </div>
        <div className="space-y-2">
          <Label className="text-[11px] tracking-wide text-muted-foreground">Slug (URL path)</Label>
          <Input value={tenant.slug} disabled className="h-9 opacity-60" />
          <p className="text-xs text-muted-foreground">Workspace URL: {tenantUrl}</p>
        </div>
        <div className="flex justify-end">
          <Button onClick={handleSave} disabled={saving} size="sm">
            {saving ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <Save className="h-4 w-4 mr-1" />}
            Save Changes
          </Button>
        </div>
      </SectionCard>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Banking Settings                                                    */
/* ------------------------------------------------------------------ */

function BankingSettings({ tenantId }: { tenantId: string }) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [showForm, setShowForm] = useState(false);
  const [bankName, setBankName] = useState("");
  const [holderName, setHolderName] = useState("");
  const [routingNumber, setRoutingNumber] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [accountType, setAccountType] = useState("checking");

  const { data: accounts = [], isLoading } = useQuery({
    queryKey: ["tenant-bank-accounts", tenantId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("tenant_bank_accounts")
        .select("*")
        .eq("tenant_id", tenantId)
        .order("created_at", { ascending: false });
      if (error) throw error;
      return data ?? [];
    },
  });

  const addMutation = useMutation({
    mutationFn: async () => {
      if (!bankName || !holderName || !routingNumber || !accountNumber) {
        throw new Error("Fill in every field.");
      }
      const last4 = accountNumber.slice(-4);
      const { error } = await supabase.from("tenant_bank_accounts").insert({
        tenant_id: tenantId,
        bank_name: bankName,
        account_holder_name: holderName,
        routing_number: routingNumber,
        account_number_last4: last4,
        account_type: accountType,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      toast({ title: "Bank account added" });
      setShowForm(false);
      setBankName("");
      setHolderName("");
      setRoutingNumber("");
      setAccountNumber("");
      qc.invalidateQueries({ queryKey: ["tenant-bank-accounts", tenantId] });
    },
    onError: (e: any) => {
      toast({ title: "We couldn't add the bank account. Try again.", description: e.message, variant: "destructive" });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.from("tenant_bank_accounts").delete().eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => {
      toast({ title: "Bank account removed" });
      qc.invalidateQueries({ queryKey: ["tenant-bank-accounts", tenantId] });
    },
  });

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-sm flex items-center justify-between">
            <span>Bank Accounts</span>
            {!showForm && (
              <Button size="sm" variant="outline" onClick={() => setShowForm(true)}>
                Add Account
              </Button>
            )}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-xs text-muted-foreground mb-4">
            Bank account information for receiving digital deposits. Full account numbers are never stored — only the last 4 digits are saved for identification.
          </p>

          {isLoading ? (
            <div className="text-sm text-muted-foreground">Loading...</div>
          ) : accounts.length === 0 && !showForm ? (
            <div className="text-sm text-muted-foreground">No bank accounts configured yet.</div>
          ) : (
            <div className="space-y-3">
              {accounts.map((acct: any) => (
                <div key={acct.id} className="flex items-center justify-between rounded-md border border-border/60 px-4 py-3">
                  <div>
                    <div className="text-sm font-medium">{displayCase(acct.bank_name)}</div>
                    <div className="text-xs text-muted-foreground">
                      {acct.account_holder_name} · {acct.account_type} · ••••{acct.account_number_last4}
                    </div>
                    <div className="text-xs text-muted-foreground">Routing: {acct.routing_number}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    {acct.is_primary && <Badge variant="outline" className="text-[10px]">Primary</Badge>}
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7 text-destructive"
                      onClick={() => {
                        if (confirm("Remove this bank account?")) deleteMutation.mutate(acct.id);
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {showForm && (
            <div className="mt-4 space-y-3 border border-border/60 rounded-lg p-4">
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs">Bank Name</Label>
                  <Input value={bankName} onChange={(e) => setBankName(e.target.value)} placeholder="e.g. Chase" />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Account Holder Name</Label>
                  <Input value={holderName} onChange={(e) => setHolderName(e.target.value)} placeholder="Company LLC" />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs">Routing Number</Label>
                  <Input value={routingNumber} onChange={(e) => setRoutingNumber(e.target.value.replace(/\D/g, ""))} maxLength={9} placeholder="9 digits" />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Account Number</Label>
                  <Input value={accountNumber} onChange={(e) => setAccountNumber(e.target.value.replace(/\D/g, ""))} placeholder="Full account number" type="password" />
                </div>
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Account Type</Label>
                <Select value={accountType} onValueChange={setAccountType}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="checking">Checking</SelectItem>
                    <SelectItem value="savings">Savings</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="flex gap-2 pt-2">
                <Button size="sm" onClick={() => addMutation.mutate()} disabled={addMutation.isPending}>
                  {addMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : null}
                  Save Account
                </Button>
                <Button size="sm" variant="outline" onClick={() => setShowForm(false)}>Cancel</Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Branding Settings                                                   */
/* ------------------------------------------------------------------ */

function BrandingSettings({ tenant }: { tenant: any }) {
  const { toast } = useToast();
  const [primaryColor, setPrimaryColor] = useState(tenant.primary_color || "#3B82F6");
  const [secondaryColor, setSecondaryColor] = useState(tenant.secondary_color || "#1E40AF");
  const [logoUrl, setLogoUrl] = useState(tenant.logo_url || "");
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);

  const handleLogoUpload = async (file: File) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      toast({ title: "We can't use that file", description: "Choose a picture file (PNG, JPG or SVG).", variant: "destructive" });
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      toast({ title: "That file is too big", description: "Choose a logo file under 5 MB.", variant: "destructive" });
      return;
    }
    setUploading(true);
    try {
      const ext = file.name.split(".").pop() || "png";
      const path = `${tenant.id}/logo-${Date.now()}.${ext}`;
      const { error: upErr } = await supabase.storage
        .from("tenant-logos")
        .upload(path, file, { upsert: true, contentType: file.type });
      if (upErr) throw upErr;
      const { data } = supabase.storage.from("tenant-logos").getPublicUrl(path);
      setLogoUrl(data.publicUrl);
      toast({ title: "Logo uploaded", description: "Click Save to apply." });
    } catch (e: any) {
      toast({ title: "We couldn't upload the logo. Try again.", description: e.message, variant: "destructive" });
    } finally {
      setUploading(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    const { error } = await supabase
      .from("tenants")
      .update({
        primary_color: primaryColor,
        secondary_color: secondaryColor,
        logo_url: logoUrl || null,
      })
      .eq("id", tenant.id);
    setSaving(false);
    if (error) {
      toast({ title: "We couldn't save your branding. Try again.", description: error.message, variant: "destructive" });
    } else {
      toast({ title: "Branding updated", description: "Refresh to see changes." });
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm">Branding & Appearance</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2">
          <Label className="text-xs">Logo</Label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              id="logo-upload-input"
              type="file"
              accept="image/png,image/jpeg,image/svg+xml,image/webp"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) handleLogoUpload(f);
                e.target.value = "";
              }}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={uploading}
              onClick={() => document.getElementById("logo-upload-input")?.click()}
            >
              {uploading ? "Uploading..." : logoUrl ? "Replace logo" : "Upload logo"}
            </Button>
            {logoUrl && (
              <Button type="button" variant="ghost" size="sm" onClick={() => setLogoUrl("")}>
                Remove
              </Button>
            )}
          </div>
          <div className="space-y-1">
            <Label className="text-[10px] text-muted-foreground">Or paste a URL</Label>
            <Input value={logoUrl} onChange={(e) => setLogoUrl(e.target.value)} placeholder="https://..." />
          </div>
          {logoUrl && (
            <div className="mt-2 p-3 border border-border/60 rounded-md inline-block bg-white">
              <img src={logoUrl} alt="Logo preview" className="h-10 object-contain" />
            </div>
          )}
        </div>
        <div className="grid grid-cols-2 gap-4">
          <div className="space-y-2">
            <Label className="text-xs">Primary Color</Label>
            <div className="flex items-center gap-2">
              <input type="color" value={primaryColor} onChange={(e) => setPrimaryColor(e.target.value)} className="h-8 w-8 rounded cursor-pointer" />
              <Input value={primaryColor} onChange={(e) => setPrimaryColor(e.target.value)} className="font-mono text-xs" />
            </div>
          </div>
          <div className="space-y-2">
            <Label className="text-xs">Secondary Color</Label>
            <div className="flex items-center gap-2">
              <input type="color" value={secondaryColor} onChange={(e) => setSecondaryColor(e.target.value)} className="h-8 w-8 rounded cursor-pointer" />
              <Input value={secondaryColor} onChange={(e) => setSecondaryColor(e.target.value)} className="font-mono text-xs" />
            </div>
          </div>
        </div>
        <Button onClick={handleSave} disabled={saving} size="sm">
          {saving ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <Save className="h-4 w-4 mr-1" />}
          Save Branding
        </Button>
      </CardContent>
    </Card>
  );
}
