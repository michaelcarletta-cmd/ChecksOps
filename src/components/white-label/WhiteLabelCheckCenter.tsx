import { useTenant } from "@/contexts/TenantContext";
import { useAuth } from "@/hooks/useAuth";
import { Navigate, useNavigate, useLocation } from "react-router-dom";
import { lazy, Suspense, useCallback } from "react";
import { supabase } from "@/integrations/supabase/client";
import { WorkspaceHeader } from "@/components/white-label/WorkspaceHeader";
import { isCheckOpsHost } from "@/lib/checkopsHost";
import { loginPathWithNext } from "@/lib/loginReturnPath";

const CheckCommandCenter = lazy(() => import("@/pages/CheckCommandCenter"));

const PageLoader = () => (
  <div className="min-h-screen flex items-center justify-center">
    <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
  </div>
);

/**
 * `basePath` is set by the tenant custom-domain app (""), where tenant routes
 * live at the domain root. Without it the header links fell back to
 * `/wl/{slug}/...`, which a custom domain does not route, so they (and a
 * refresh on those pages) landed back on /checks.
 */
export function WhiteLabelCheckCenter({ basePath }: { basePath?: string } = {}) {
  const { tenant } = useTenant();
  const { user, loading } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  const resolveTenantBase = useCallback((): string | null => {
    if (basePath !== undefined) return basePath;
    if (!tenant?.slug) return null;
    if (isCheckOpsHost()) return `/${tenant.slug}`;
    if (window.location.pathname.startsWith("/wl/")) return `/wl/${tenant.slug}`;
    return null;
  }, [tenant, basePath]);

  const handleSignOut = useCallback(async () => {
    await supabase.auth.signOut();
    const tenantBase = resolveTenantBase();
    const loginPath = tenantBase ? `${tenantBase}/login` : "/login";
    navigate(loginPath, { replace: true });
  }, [resolveTenantBase, navigate]);

  if (loading) return <PageLoader />;
  if (!user) {
    const tenantBase = resolveTenantBase();
    return <Navigate to={loginPathWithNext(tenantBase ?? "", location)} replace />;
  }

  return (
    <div className="min-h-screen bg-background">
      <WorkspaceHeader basePath={resolveTenantBase() ?? `/wl/${tenant?.slug ?? ""}`} onSignOut={handleSignOut} />
      <main className="p-2 sm:p-3 md:p-6 max-w-full overflow-x-clip">
        <Suspense fallback={<PageLoader />}>
          <CheckCommandCenter />
        </Suspense>
      </main>
    </div>
  );
}
