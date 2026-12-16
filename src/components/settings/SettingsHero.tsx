import React from "react";

interface SettingsHeroProps {
  title: string;
  description: string;
  badge: string;
  icon?: React.ReactNode;
  /** Optional buttons on the right of the header. */
  actions?: React.ReactNode;
}

/**
 * Section header inside Settings and admin pages, in the WalletOps style: a tinted
 * icon chip, a small label, the title and one line of help. Pages open with PageHero;
 * this stays compact so it does not stack a second banner under it.
 */
export function SettingsHero({ title, description, badge, icon, actions }: SettingsHeroProps) {
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 items-center gap-3">
        {icon && (
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-primary/10 text-primary [&_svg]:h-5 [&_svg]:w-5">
            {icon}
          </span>
        )}
        <div className="min-w-0">
          <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{badge}</p>
          <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          <p className="max-w-2xl text-sm text-muted-foreground">{description}</p>
        </div>
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}
