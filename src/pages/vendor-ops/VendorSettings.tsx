import { useSearchParams } from "react-router-dom";
import { Settings as SettingsIcon } from "lucide-react";
import { PasskeyManagerCard } from "@/components/auth/PasskeyManagerCard";
import { TotpManagerCard } from "@/components/auth/TotpManagerCard";
import { StakeholderAccountSettings } from "@/components/disbursement/StakeholderAccountSettings";
import { VendorPayeesSettings } from "@/components/disbursement/VendorPayeesSettings";
import { ComplianceSettings } from "@/components/settings/ComplianceSettings";
import { PageHero } from "@/components/shell";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { TenantUserManager } from "@/components/white-label/TenantUserManager";
import { useTenant } from "@/contexts/TenantContext";
import { PAYMENT_FLAGS } from "@/lib/payments/featureFlags";
import { VENDOR_OPS_SETTINGS_TABS, vendorSettingsTab } from "@/lib/vendorOps";
import { PaymentSettingsTab } from "@/pages/payments/PaymentSettingsTab";
import { VendorPartnerCodeCard } from "./VendorPartnerCodeCard";

/**
 * Vendor Portal settings: everything a company needs to open an account, get paid and pay others
 * without the check screens. Every panel is the main app's own, so payment changes reach both.
 */
export default function VendorSettings() {
  const { tenant } = useTenant();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = vendorSettingsTab(searchParams.get("tab"));

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6">
      <PageHero
        eyebrow="Vendor Portal"
        icon={<SettingsIcon />}
        title="Settings"
        description="Open your account, connect your bank, choose who you pay and manage your team."
      />
      <Tabs value={activeTab} onValueChange={(tab) => setSearchParams({ tab }, { replace: true })} className="space-y-6">
        <TabsList className="h-auto w-full flex-wrap justify-start gap-1 rounded-2xl bg-muted p-1">
          {VENDOR_OPS_SETTINGS_TABS.map((t) => (
            <TabsTrigger key={t.value} value={t.value} className="rounded-xl px-3 py-1.5 text-xs">{t.label}</TabsTrigger>
          ))}
        </TabsList>

        <TabsContent value="compliance">
          <ComplianceSettings />
        </TabsContent>

        <TabsContent value="banking" className="space-y-6">
          <PaymentSettingsTab />
          <StakeholderAccountSettings />
          {PAYMENT_FLAGS.SHOW_VENDOR_PAYMENTS && <VendorPayeesSettings />}
        </TabsContent>

        <TabsContent value="get-paid">
          {tenant && <VendorPartnerCodeCard tenantId={tenant.id} />}
        </TabsContent>

        <TabsContent value="users">
          {tenant && <TenantUserManager tenantId={tenant.id} />}
        </TabsContent>

        <TabsContent value="security" className="space-y-4">
          <PasskeyManagerCard />
          <TotpManagerCard />
        </TabsContent>
      </Tabs>
    </div>
  );
}
