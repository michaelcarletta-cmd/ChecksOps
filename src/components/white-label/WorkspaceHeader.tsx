import { Link, useLocation } from "react-router-dom";
import { Badge } from "@/components/ui/badge";
import { ThemeToggle } from "@/components/ThemeToggle";
import { TenantLogo } from "@/components/branding/TenantLogo";
import { useTenant } from "@/contexts/TenantContext";
import { useAuth } from "@/hooks/useAuth";
import { MessageSquare, Settings, BadgeCheck, Banknote, Receipt, Hammer, Wallet } from "lucide-react";

const WORKSPACE_NAV = [
  { to: "checks", label: "Checks", Icon: Banknote },
  { to: "cash-jobs", label: "Cash Jobs", Icon: Hammer },
  { to: "wallet-ops", label: "ChecksOps Wallet", Icon: Wallet },
  { to: "payments", label: "Payments", Icon: Receipt },
  { to: "settings", label: "Settings", Icon: Settings },
] as const;

/**
 * The workspace tabs (Checks, Cash Jobs, ChecksOps Wallet, Payments, Settings). The tab for
 * the current page is lit. Hover colours apply only on devices with a real
 * pointer, so a tapped tab on a phone does not stay lit after the tap.
 */
export function WorkspaceNav({ basePath }: { basePath: string }) {
  const { pathname } = useLocation();
  return (
    <nav
      aria-label="Workspace"
      className="flex min-w-0 items-center gap-0.5 rounded-full border border-border/60 bg-muted/60 p-1"
    >
      {WORKSPACE_NAV.map(({ to, label, Icon }) => {
        const href = `${basePath}/${to}`;
        const active = pathname === href || pathname.startsWith(`${href}/`);
        return (
          <Link
            key={to}
            to={href}
            title={label}
            aria-label={label}
            aria-current={active ? "page" : undefined}
            className={`flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2 text-xs sm:px-2.5 font-medium transition-colors lg:px-3 ${
              active
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground [@media(hover:hover)]:hover:bg-background/60 [@media(hover:hover)]:hover:text-foreground"
            }`}
          >
            <Icon className="h-4 w-4 shrink-0" />
            <span className="hidden lg:inline">{label}</span>
          </Link>
        );
      })}
    </nav>
  );
}

/**
 * Messages, in the top right corner of every workspace page. Opens the messages on the Checks page.
 */
export function WorkspaceMessagesLink({ basePath }: { basePath: string }) {
  const { pathname, search } = useLocation();
  const active = pathname === `${basePath}/checks` && new URLSearchParams(search).get("tab") === "messages";
  return (
    <Link
      to={`${basePath}/checks?tab=messages`}
      title="Messages"
      aria-label="Messages"
      aria-current={active ? "page" : undefined}
      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors ${
        active ? "bg-primary/15 text-primary" : "text-foreground [@media(hover:hover)]:hover:bg-muted"
      }`}
    >
      <MessageSquare className="h-4 w-4" />
    </Link>
  );
}

/**
 * The top bar of every workspace page: logo, workspace tabs, theme and messages.
 * Sign out is in Settings → Profile.
 * Shown on Checks, Cash Jobs, Wallet, Payments and Settings so every page can
 * reach the others. It stays pinned to the top while the page scrolls (above page
 * content, below dialogs), so switching pages never needs a scroll back up.
 */
export function WorkspaceHeader({ basePath }: { basePath: string }) {
  const { tenant } = useTenant();
  const { user } = useAuth();
  return (
    <header className="h-14 border-b border-border/40 bg-background/95 backdrop-blur flex items-center px-3 md:px-5 sticky top-0 z-40">
      <div className="flex flex-1 items-center gap-2 md:gap-3 min-w-0 overflow-hidden">
        <TenantLogo
          src={tenant?.logo_url}
          alt={tenant?.name || "Company logo"}
          className="h-7 md:h-8 w-auto max-w-full sm:max-w-[200px] object-contain object-left min-w-0"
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
      <div className="ml-2 flex items-center gap-1 md:gap-2 flex-shrink-0">
        <span className="text-[11px] text-muted-foreground hidden xl:block truncate max-w-[180px]">
          {user?.email}
        </span>
        {tenant && <WorkspaceNav basePath={basePath} />}
        <ThemeToggle />
        {tenant && <WorkspaceMessagesLink basePath={basePath} />}
      </div>
    </header>
  );
}
