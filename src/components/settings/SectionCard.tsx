import React from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { CollapsibleTrigger } from "@/components/ui/collapsible";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

interface SectionCardProps {
  title: string;
  icon: React.ReactNode;
  /** Picks the colour of the icon chip (e.g. "bg-gradient-to-r from-sky-500/60 …"). No stripe is drawn. */
  accent?: string;
  description?: string;
  /** Optional control on the right of the header (filter pills, a button). */
  action?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  collapsible?: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
  };
}

// Static class names so Tailwind keeps them in the build.
const CHIP_TONES: Record<string, string> = {
  primary: "bg-primary/10 text-primary",
  emerald: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  amber: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
  sky: "bg-sky-500/10 text-sky-600 dark:text-sky-400",
  blue: "bg-blue-500/10 text-blue-600 dark:text-blue-400",
  violet: "bg-violet-500/10 text-violet-600 dark:text-violet-400",
  purple: "bg-purple-500/10 text-purple-600 dark:text-purple-400",
  rose: "bg-rose-500/10 text-rose-600 dark:text-rose-400",
  orange: "bg-orange-500/10 text-orange-600 dark:text-orange-400",
  muted: "bg-muted text-muted-foreground",
};

function chipTone(accent?: string): string {
  const name = accent?.match(/(?:from|bg)-(primary|emerald|amber|sky|blue|violet|purple|rose|orange|muted)\b/)?.[1];
  return CHIP_TONES[name ?? "primary"];
}

export function SectionCard({
  title,
  icon,
  accent,
  description,
  action,
  children,
  className,
  collapsible,
}: SectionCardProps) {
  const HeaderContent = (
    <div className="flex items-center justify-between w-full gap-3">
      <div className="flex min-w-0 items-center gap-3">
        <span
          className={cn(
            "flex h-9 w-9 shrink-0 items-center justify-center rounded-xl [&_svg]:h-4 [&_svg]:w-4 [&_svg]:text-current",
            chipTone(accent),
          )}
          aria-hidden="true"
        >
          {icon}
        </span>
        <div className="flex min-w-0 flex-col gap-0.5">
          <CardTitle className="text-base font-semibold">{title}</CardTitle>
          {description && <CardDescription className="text-xs">{description}</CardDescription>}
        </div>
      </div>
      {action && <div className="shrink-0">{action}</div>}
      {collapsible && (
        <ChevronDown
          className={`h-5 w-5 shrink-0 text-muted-foreground transition-transform duration-200 ${
            collapsible.open ? 'rotate-180' : ''
          }`}
        />
      )}
    </div>
  );

  return (
    <Card className={cn("min-w-0 overflow-hidden rounded-2xl border-border/60 shadow-sm", className)}>
      <CardHeader className={`p-4 pb-2 ${collapsible ? 'cursor-pointer hover:bg-muted/50 transition-colors' : ''}`}>
        {collapsible ? (
          <CollapsibleTrigger asChild>
            {HeaderContent}
          </CollapsibleTrigger>
        ) : (
          HeaderContent
        )}
      </CardHeader>
      <CardContent className="space-y-4 p-4 pt-2">{children}</CardContent>
    </Card>
  );
}
