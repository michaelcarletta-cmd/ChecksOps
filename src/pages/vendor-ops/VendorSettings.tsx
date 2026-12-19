import { Settings as SettingsIcon } from "lucide-react";
import { PasskeyManagerCard } from "@/components/auth/PasskeyManagerCard";
import { TotpManagerCard } from "@/components/auth/TotpManagerCard";
import { PageHero } from "@/components/shell";
import { PaymentSettingsTab } from "@/pages/payments/PaymentSettingsTab";

/**
 * Vendor Portal settings: sign-in security for the user, then the organization's
 * payment account, wallet and bank account (the same panels as the Check Center's
 * payment settings).
 */
export default function VendorSettings() {
  return (
    <div className="mx-auto w-full max-w-3xl space-y-6">
      <PageHero
        eyebrow="Vendor Portal"
        icon={<SettingsIcon />}
        title="Settings"
        description="Sign-in security, and your payment account, ChecksOps balance and bank account."
      />
      <section className="space-y-4">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">Security</h2>
        <PasskeyManagerCard />
        <TotpManagerCard />
      </section>
      <section className="space-y-3">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">Payments and bank account</h2>
        <PaymentSettingsTab />
      </section>
    </div>
  );
}
