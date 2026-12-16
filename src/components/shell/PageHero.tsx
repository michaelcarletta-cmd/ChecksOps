import React from "react";
import { cn } from "@/lib/utils";

interface PageHeroProps {
  /** Small label above the title, next to the icon chip (e.g. "Payments"). */
  eyebrow: React.ReactNode;
  /** Lucide icon element shown in the chip. */
  icon: React.ReactNode;
  title: React.ReactNode;
  description?: React.ReactNode;
  /** Buttons on the right (wrap under the text on small screens). */
  actions?: React.ReactNode;
  /** Optional row under the text: stats, badges, tabs. */
  children?: React.ReactNode;
  className?: string;
}

/**
 * The page header used by WalletOps: a soft gradient card with an icon chip,
 * a large title and an optional action row. Shared so every screen opens the same way.
 */
export function PageHero({ eyebrow, icon, title, description, actions, children, className }: PageHeroProps) {
  return (
    <section
      className={cn(
        "relative overflow-hidden rounded-2xl border border-border/60 bg-gradient-to-br from-primary/10 via-card to-card p-5 shadow-sm md:p-7",
        className,
      )}
    >
      <div
        aria-hidden
        className="pointer-events-none absolute -right-20 -top-24 h-64 w-64 rounded-full bg-primary/10 blur-3xl"
      />
      <div className="relative space-y-5">
        <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
          <div className="min-w-0 space-y-3">
            <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
              <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-primary/10 text-primary [&_svg]:h-3.5 [&_svg]:w-3.5">
                {icon}
              </span>
              {eyebrow}
            </div>
            <div className="space-y-1.5">
              <h1 className="text-fluid-2xl font-semibold tracking-tight">{title}</h1>
              {description && (
                <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">{description}</p>
              )}
            </div>
          </div>
          {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
        </div>
        {children}
      </div>
    </section>
  );
}

interface StatTileProps {
  label: React.ReactNode;
  value: React.ReactNode;
  icon?: React.ReactNode;
  /** Chip colour, e.g. "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400". */
  tone?: string;
  hint?: React.ReactNode;
  className?: string;
}

/** A WalletOps-style number tile: small label, big number, tinted icon chip. */
export function StatTile({ label, value, icon, tone = "bg-primary/10 text-primary", hint, className }: StatTileProps) {
  return (
    <div className={cn("min-w-0 rounded-xl border border-border/60 bg-background/60 p-4", className)}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-medium text-muted-foreground">{label}</p>
          <p className="mt-1 truncate text-2xl font-semibold tracking-tight tabular-nums">{value}</p>
          {hint && <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>}
        </div>
        {icon && (
          <span className={cn("flex h-9 w-9 shrink-0 items-center justify-center rounded-xl [&_svg]:h-4 [&_svg]:w-4", tone)}>
            {icon}
          </span>
        )}
      </div>
    </div>
  );
}
