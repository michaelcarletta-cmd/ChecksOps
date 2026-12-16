import { useTenant } from "@/contexts/TenantContext";
import { useAuth } from "@/hooks/useAuth";
import { Navigate, useNavigate, useLocation, Link } from "react-router-dom";
import { lazy, Suspense, useCallback } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ThemeToggle } from "@/components/ThemeToggle";
import { LogOut, Settings, BadgeCheck, Banknote, Receipt, Hammer, Wallet } from "lucide-react";
import { isCheckOpsHost } from "@/lib/checkopsHost";
import { TenantLogo } from "@/components/branding/TenantLogo";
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
      <header className="h-14 border-b border-border/40 bg-background/95 backdrop-blur flex items-center px-3 md:px-5 sticky top-0 z-10">
        <div className="flex items-center gap-2 md:gap-3 min-w-0">
          <TenantLogo
            src={tenant?.logo_url}
            alt={tenant?.name || "Tenant logo"}
            className="h-7 md:h-8 object-contain flex-shrink-0"
            fallback={(
              <div className="min-w-0">
                <span className="text-sm font-semibold truncate block">{tenant?.name || "Check Center"}</span>
                <span className="hidden sm:flex items-center gap-1 text-[10px] text-muted-foreground leading-none">
                  <Banknote className="h-3 w-3" /> ChecksOps command center
                </span>
              </div>
            )}
          />
          <div className="flex items-center gap-2 min-w-0">
            {tenant && !tenant.is_system_tenant && tenant.subscription_status === "active" && (
              <Badge
                variant="outline"
                className="text-[9px] px-1.5 py-0 h-4 border-primary/40 text-primary bg-primary/5 hidden sm:inline-flex gap-0.5 flex-shrink-0"
                title="Verified by ChecksOps"
              >
                <BadgeCheck className="h-2.5 w-2.5" />
                ChecksOps Verified
              </Badge>
            )}
          </div>
        </div>
        <div className="ml-auto flex items-center gap-1 md:gap-2 flex-shrink-0">
          <span className="text-[11px] text-muted-foreground hidden xl:block truncate max-w-[180px]">
            {user.email}
          </span>
          {tenant && (
            <nav
              aria-label="Workspace"
              className="flex items-center gap-0.5 rounded-full border border-border/60 bg-muted/60 p-1"
            >
              {[
                { to: "checks", label: "Checks", Icon: Banknote },
                { to: "cash-jobs", label: "Cash Jobs", Icon: Hammer },
                { to: "wallet-ops", label: "Wallet", Icon: Wallet },
                { to: "payments", label: "Payments", Icon: Receipt },
                { to: "settings", label: "Settings", Icon: Settings },
              ].map(({ to, label, Icon }) => {
                const href = `${resolveTenantBase() ?? `/wl/${tenant.slug}`}/${to}`;
                const active = to === "checks";
                return (
                  <Link
                    key={to}
                    to={href}
                    title={label}
                    aria-label={label}
                    aria-current={active ? "page" : undefined}
                    className={`flex h-8 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors lg:px-3 ${
                      active
                        ? "bg-background text-foreground shadow-sm"
                        : "text-muted-foreground hover:bg-background/60 hover:text-foreground"
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span className="hidden lg:inline">{label}</span>
                  </Link>
                );
              })}
            </nav>
          )}
          <ThemeToggle />
          <Button variant="ghost" size="icon" className="h-8 w-8" onClick={handleSignOut} title="Sign Out">
            <LogOut className="h-4 w-4" />
          </Button>
        </div>
      </header>
      <main className="p-2 sm:p-3 md:p-6 max-w-full overflow-x-clip">
        <Suspense fallback={<PageLoader />}>
          <CheckCommandCenter />
        </Suspense>
      </main>
    </div>
  );
}
