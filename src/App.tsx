import { lazy, Suspense, useEffect } from "react";
import { OfflineIndicator } from "@/components/OfflineIndicator";
import { PlatformAnnouncementBanner } from "@/components/platform/PlatformAnnouncementBanner";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Routes, Route, Navigate, useNavigate } from "react-router-dom";
import { supabase } from "@/integrations/supabase/client";
import { useCustomDomainTenant } from "./hooks/useCustomDomainTenant";
import { AuthProvider } from "./hooks/useAuth";
import { StepUpProvider } from "./hooks/useStepUp";
import { LoginMfaGate, MortgageLoginMfaGate } from "./components/auth/LoginMfaGate";
import { ThemeProvider, ThemeScope } from "./hooks/useTheme";
import { AwsStagingBanner } from "./components/AwsStagingBanner";
import { LiveDataRefresh } from "./hooks/useLiveDataRefresh";
import { RemoteChangeCursor } from "./hooks/useRemoteChangeCursor";
import { NativePushRegistration } from "./components/NativePushRegistration";
import { NativeAppGate } from "./components/NativeAppGate";


import { isPublicTokenRoute } from "./lib/publicTokenRoutes";
import { isNativeApp } from "./lib/nativeApp";

// ChecksOps-only route tree
const Sign = lazy(() => import("./pages/Sign"));
const Endorse = lazy(() => import("./pages/Endorse"));
const PaymentDirectionPage = lazy(() => import("./pages/PaymentDirectionPage"));
const WhiteLabelApp = lazy(() => import("./pages/WhiteLabelApp"));
const ProcoreCallback = lazy(() => import("./pages/ProcoreCallback"));
const ProcorePanel = lazy(() => import("./pages/ProcorePanel"));
// Tenant custom domains only: kept out of the main bundle, loaded when a custom domain resolves.
const CustomDomainWhiteLabelApp = lazy(() =>
  import("./components/white-label/CustomDomainWhiteLabelApp").then((m) => ({ default: m.CustomDomainWhiteLabelApp })),
);
const CheckOpsLanding = lazy(() => import("./pages/checkops/CheckOpsLanding"));
const ChecksOpsVsIink = lazy(() => import("./pages/marketing/ChecksOpsVsIink"));
const ClaimCheckTracking = lazy(() => import("./pages/marketing/ClaimCheckTracking"));
const MarketingAbout = lazy(() => import("./pages/marketing/MarketingAbout"));
const BlogIndex = lazy(() => import("./pages/marketing/BlogIndex"));
const BlogPost = lazy(() => import("./pages/marketing/BlogPost"));
const CheckOpsSecurity = lazy(() => import("./pages/checkops/CheckOpsSecurity"));
const CheckOpsLogin = lazy(() => import("./pages/checkops/CheckOpsLogin"));
const CheckOpsSignup = lazy(() => import("./pages/checkops/CheckOpsSignup"));
const AccountSecurity = lazy(() => import("./pages/AccountSecurity"));
const CheckOpsResetPassword = lazy(() => import("./pages/checkops/CheckOpsResetPassword"));
const NotFound = lazy(() => import("./pages/NotFound"));
const Unsubscribe = lazy(() => import("./pages/Unsubscribe"));
const RecipientPaymentSetup = lazy(() => import("./pages/RecipientPaymentSetup"));
const AdminTenants = lazy(() => import("./pages/admin/AdminTenants"));
const AdminDbValidator = lazy(() => import("./pages/admin/AdminDbValidator"));
const AdminMortgageOps = lazy(() => import("./pages/admin/AdminMortgageOps"));
const AdminFinancialModel = lazy(() => import("./pages/admin/AdminFinancialModel"));
const VerifyAccountStart = lazy(() => import("./pages/VerifyAccountStart"));
const PrivacyNotice = lazy(() => import("./pages/PrivacyNotice"));
const Terms = lazy(() => import("./pages/Terms"));
const FindAPro = lazy(() => import("./pages/FindAPro"));
const HomeownerCheckUpload = lazy(() => import("./pages/HomeownerCheckUpload"));
const HomeownerClaimPortal = lazy(() => import("./pages/HomeownerClaimPortal"));
const HomeownerLedger = lazy(() => import("./pages/HomeownerLedger"));
const PublicInvoicePage = lazy(() => import("./pages/PublicInvoicePage"));
const MortgageOpsLogin = lazy(() => import("./pages/mortgage-ops/MortgageOpsLogin"));
const MortgageOpsQueue = lazy(() => import("./pages/mortgage-ops/MortgageOpsQueue"));
const VendorOpsLogin = lazy(() => import("./pages/vendor-ops/VendorOpsLogin"));
const VendorOpsLayout = lazy(() => import("./pages/vendor-ops/VendorOpsLayout"));
const VendorSettings = lazy(() => import("./pages/vendor-ops/VendorSettings"));
const VendorWallet = lazy(() => import("./pages/vendor-ops/VendorWallet"));
const VendorPayments = lazy(() => import("./pages/Payments"));


export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 1000 * 60 * 5,
      gcTime: 1000 * 60 * 30,
      retry: 1,
      // Live updates: a query marked stale by a save (useLiveDataRefresh) or older than
      // staleTime refetches when its screen opens or the tab regains focus. Fresh ones do not.
      refetchOnWindowFocus: true,
      refetchOnReconnect: false,
      refetchOnMount: true,
    },
  },
});

const PageLoader = () => (
  <div className="min-h-screen flex items-center justify-center">
    <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
  </div>
);

/**
 * ChecksOps-only route tree.
 * - /             → ChecksOps marketing landing (with Sign In CTA); in the iOS/Android app, /login
 * - /login        → ChecksOps login (resolves tenant, redirects to /{slug}/checks)
 * - /sign         → Document signing flow (public token-based)
 * - /endorse      → Check endorsement flow (public token-based)
 * - /payment-direction/:token → Payment direction flow (public token-based)
 * - /h/ledger/:token → Homeowner tracking ledger (AWS send URL; not a tenant slug)
 * - /blog, /blog/:slug → HeyCatch blog (articles read live from the HeyCatch API)
 * - /:slug/*      → Tenant Check Center (white-label)
 * - /wl/:slug/*   → Legacy redirect to /:slug/*
 */
function CheckOpsRoutes() {
  return (
    <Routes>
      <Route
        path="/"
        element={isNativeApp() ? <Navigate to="/login" replace /> : <Suspense fallback={<PageLoader />}><CheckOpsLanding /></Suspense>}
      />
      <Route path="/login" element={<Suspense fallback={<PageLoader />}><CheckOpsLogin /></Suspense>} />
      <Route path="/signup" element={isNativeApp() ? <Navigate to="/login" replace /> : <Suspense fallback={<PageLoader />}><CheckOpsSignup /></Suspense>} />
      <Route path="/account/security" element={<Suspense fallback={<PageLoader />}><AccountSecurity /></Suspense>} />
      <Route path="/forgot-password" element={<Navigate to="/login" replace />} />
      <Route path="/reset-password" element={<Suspense fallback={<PageLoader />}><CheckOpsResetPassword /></Suspense>} />
      <Route path="/auth" element={<Navigate to="/login" replace />} />
      <Route path="/sign" element={<Suspense fallback={<PageLoader />}><Sign /></Suspense>} />
      <Route path="/endorse" element={<Suspense fallback={<PageLoader />}><Endorse /></Suspense>} />
      <Route path="/payment-direction/:token" element={<Suspense fallback={<PageLoader />}><PaymentDirectionPage /></Suspense>} />
      <Route path="/verify-account/complete" element={<Suspense fallback={<PageLoader />}><VerifyAccountStart /></Suspense>} />
      <Route path="/verify-account/:token" element={<Suspense fallback={<PageLoader />}><VerifyAccountStart /></Suspense>} />
      <Route path="/pay-setup/:token" element={<Suspense fallback={<PageLoader />}><RecipientPaymentSetup /></Suspense>} />
      <Route path="/unsubscribe" element={<Suspense fallback={<PageLoader />}><Unsubscribe /></Suspense>} />
      {/* Public pricing retired 2026-11-09 (owner): old /pricing links land on the home page. */}
      <Route path="/pricing" element={<Navigate to="/" replace />} />
      <Route path="/vs/checksops-vs-iink-payments" element={<Suspense fallback={<PageLoader />}><ChecksOpsVsIink /></Suspense>} />
      {/* Carrier-system comparisons retired 2026-11-10 (owner): old links land on the home page. */}
      <Route path="/vs/checksops-vs-snapsheet" element={<Navigate to="/" replace />} />
      <Route path="/vs/checksops-vs-guidewire-claimcenter" element={<Navigate to="/" replace />} />
      <Route path="/claim-check-tracking" element={<Suspense fallback={<PageLoader />}><ClaimCheckTracking /></Suspense>} />
      {/* /about shows the founder page once marketingProof.ts FOUNDER is filled in, and sends
          visitors home until then. Paths people guess (/customers, /features) go home instead of
          letting /:slug/* render "Organization Not Found". */}
      <Route path="/about" element={<Suspense fallback={<PageLoader />}><MarketingAbout /></Suspense>} />
      {/* HeyCatch blog: must stay above /:slug/* so "blog" is never read as a tenant slug. */}
      <Route path="/blog" element={<Suspense fallback={<PageLoader />}><BlogIndex /></Suspense>} />
      <Route path="/blog/:slug" element={<Suspense fallback={<PageLoader />}><BlogPost /></Suspense>} />
      <Route path="/customers" element={<Navigate to="/" replace />} />
      <Route path="/features" element={<Navigate to="/#capabilities" replace />} />
      <Route path="/security" element={<Suspense fallback={<PageLoader />}><CheckOpsSecurity /></Suspense>} />
      <Route path="/privacy-notice" element={<Suspense fallback={<PageLoader />}><PrivacyNotice /></Suspense>} />
      <Route path="/terms" element={<Suspense fallback={<PageLoader />}><Terms /></Suspense>} />
      <Route path="/terms-of-service" element={<Navigate to="/terms" replace />} />
      <Route path="/admin/tenants" element={<Suspense fallback={<PageLoader />}><AdminTenants /></Suspense>} />
      <Route path="/admin/db-validator" element={<Suspense fallback={<PageLoader />}><AdminDbValidator /></Suspense>} />
      <Route path="/admin/mortgage-ops" element={<Suspense fallback={<PageLoader />}><AdminMortgageOps /></Suspense>} />
      <Route path="/admin/financial-model" element={<Suspense fallback={<PageLoader />}><AdminFinancialModel /></Suspense>} />
      <Route path="/find-a-pro" element={<Suspense fallback={<PageLoader />}><FindAPro /></Suspense>} />

      <Route path="/pros" element={<Navigate to="/find-a-pro" replace />} />
      <Route path="/h/upload" element={<Suspense fallback={<PageLoader />}><HomeownerCheckUpload /></Suspense>} />
      <Route path="/h/claim/:token" element={<Suspense fallback={<PageLoader />}><HomeownerClaimPortal /></Suspense>} />
      <Route path="/h/ledger/:token" element={<Suspense fallback={<PageLoader />}><HomeownerLedger /></Suspense>} />
      <Route path="/ledger/:token" element={<Suspense fallback={<PageLoader />}><HomeownerLedger /></Suspense>} />
      <Route path="/start-claim/:token" element={<Suspense fallback={<PageLoader />}><HomeownerLedger preClaim /></Suspense>} />
      <Route path="/mortgage-ops/login" element={<Suspense fallback={<PageLoader />}><MortgageOpsLogin /></Suspense>} />
      <Route path="/mortgage-ops/queue" element={<Suspense fallback={<PageLoader />}><MortgageLoginMfaGate><MortgageOpsQueue /></MortgageLoginMfaGate></Suspense>} />
      <Route path="/mortgage-ops" element={<Navigate to="/mortgage-ops/login" replace />} />
      {/* Vendor Portal: finance view of the signed-in member's organization. Declared as
          static /vendor-ops routes so /:slug/* (TenantContext) never treats it as a slug. */}
      <Route path="/vendor-ops/login" element={<Suspense fallback={<PageLoader />}><VendorOpsLogin /></Suspense>} />
      <Route path="/vendor-ops" element={<Suspense fallback={<PageLoader />}><VendorOpsLayout /></Suspense>}>
        <Route index element={<Navigate to="/vendor-ops/wallet" replace />} />
        <Route path="wallet" element={<Suspense fallback={<PageLoader />}><VendorWallet /></Suspense>} />
        <Route path="payments" element={<Suspense fallback={<PageLoader />}><VendorPayments /></Suspense>} />
        <Route path="settings" element={<Suspense fallback={<PageLoader />}><VendorSettings /></Suspense>} />
        <Route path="*" element={<Navigate to="/vendor-ops/wallet" replace />} />
      </Route>
      <Route path="/invoice/:token" element={<Suspense fallback={<PageLoader />}><PublicInvoicePage /></Suspense>} />
      {/* Procore sends the person back here after they approve ChecksOps (procore-connection, Settings → Partners). */}
      <Route path="/integrations/procore/callback" element={<Suspense fallback={<PageLoader />}><ProcoreCallback /></Suspense>} />
      {/* ChecksOps in a Procore side panel next to a project (procore-connection actions panel, jobs, link, unlink). */}
      <Route path="/integrations/procore/panel" element={<Suspense fallback={<PageLoader />}><ProcorePanel /></Suspense>} />
      <Route path="/wl/:slug/*" element={<LegacyWlRedirect />} />
      <Route path="/:slug/*" element={<Suspense fallback={<PageLoader />}><WhiteLabelApp /></Suspense>} />
      <Route path="*" element={<Suspense fallback={<PageLoader />}><NotFound /></Suspense>} />
    </Routes>
  );
}

function LegacyWlRedirect() {
  const pathname = window.location.pathname;
  const rest = pathname.replace(/^\/wl\//, "/");
  return <Navigate to={rest || "/"} replace />;
}

/**
 * Password-recovery links can land on ANY path (site root, login, etc.)
 * depending on which redirect URL the email used. Wherever one lands,
 * route it to the reset form so the user always sees "Set a new password".
 */
function RecoveryHashRedirect() {
  const navigate = useNavigate();

  useEffect(() => {
    const goToReset = () => {
      if (window.location.pathname !== "/reset-password") {
        navigate(
          { pathname: "/reset-password", hash: window.location.hash },
          { replace: true }
        );
      }
    };

    // Hash still present (client hasn't consumed it yet)
    if (window.location.hash.includes("type=recovery")) {
      goToReset();
    }

    // Fired once the Supabase client exchanges the recovery token
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event) => {
      if (event === "PASSWORD_RECOVERY") goToReset();
    });

    return () => subscription.unsubscribe();
  }, [navigate]);

  return null;
}

function AppRoutes() {
  const { tenantSlug, loading } = useCustomDomainTenant();
  const pathname = window.location.pathname;

  if (loading) {
    return <PageLoader />;
  }

  // Public token links must work on any host, including tenant custom domains.
  // Otherwise emailed homeowner links can be caught by the tenant app and redirected to login.
  if (isPublicTokenRoute(pathname)) {
    return <CheckOpsRoutes />;
  }

  // Tenant-owned custom domain (e.g. acme-inspections.com) → that tenant's Check Center
  if (tenantSlug) {
    return (
      <Suspense fallback={<PageLoader />}>
        <CustomDomainWhiteLabelApp slug={tenantSlug} />
      </Suspense>
    );
  }

  // Everything else (checkops.com, checksops.com, lovable previews, localhost)
  // serves the ChecksOps marketing + platform.
  return <CheckOpsRoutes />;
}

const App = () => (
  <QueryClientProvider client={queryClient}>
    <LiveDataRefresh />
    <ThemeProvider>
      <TooltipProvider>
        <Sonner />
        <OfflineIndicator />
        <BrowserRouter>
          <AuthProvider>
            <RemoteChangeCursor />
            <NativePushRegistration />
            <NativeAppGate />
            <StepUpProvider>
              <ThemeScope className="app-shell">
                <AwsStagingBanner />
                <RecoveryHashRedirect />
                <PlatformAnnouncementBanner />
                <LoginMfaGate>
                  <AppRoutes />
                </LoginMfaGate>
              </ThemeScope>
            </StepUpProvider>
          </AuthProvider>
        </BrowserRouter>
      </TooltipProvider>
    </ThemeProvider>
  </QueryClientProvider>
);

export default App;
