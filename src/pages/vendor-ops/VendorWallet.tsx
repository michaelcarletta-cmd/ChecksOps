import { Link } from "react-router-dom";
import { AlertTriangle, FileSpreadsheet, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { usePaymentAccount } from "@/hooks/usePaymentAccount";
import {
  VENDOR_OPS_REQUEST_PATH,
  VENDOR_OPS_SEND_PATH,
  VENDOR_OPS_SETUP_PATH,
  vendorSetupNotice,
} from "@/lib/vendorOps";
import WalletOps from "@/pages/WalletOps";

/**
 * Vendor Portal home: what is left to set up, shortcuts to send or request money,
 * then the same wallet page as the main app. Nothing is paid from here.
 */
export default function VendorWallet() {
  const { account, isLoading, error } = usePaymentAccount();
  const notice = isLoading || error ? null : vendorSetupNotice(account?.onboardingStatus);

  return (
    <>
      {notice && (
        <div
          role="status"
          data-testid="vendor-setup-notice"
          className="flex flex-col gap-3 rounded-2xl border border-amber-500/40 bg-amber-500/5 p-4 sm:flex-row sm:items-center"
        >
          <AlertTriangle className="h-5 w-5 shrink-0 text-amber-500" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold">{notice.title}</p>
            <p className="text-sm text-muted-foreground">{notice.description}</p>
          </div>
          <Button asChild size="sm" className="shrink-0">
            <Link to={VENDOR_OPS_SETUP_PATH}>{notice.action}</Link>
          </Button>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button asChild variant="success" className="flex-1 gap-2 sm:flex-none">
          <Link to={VENDOR_OPS_SEND_PATH}><Send className="h-4 w-4" /> Send money</Link>
        </Button>
        <Button asChild variant="outline" className="flex-1 gap-2 sm:flex-none">
          <Link to={VENDOR_OPS_REQUEST_PATH}><FileSpreadsheet className="h-4 w-4" /> Request money</Link>
        </Button>
      </div>
      <WalletOps />
    </>
  );
}
