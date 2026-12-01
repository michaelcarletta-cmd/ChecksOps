import { cn } from "@/lib/utils";
import { useTheme } from "@/hooks/useTheme";
import logoDark from "@/assets/checksops-logo-dark.png";
import logoLight from "@/assets/checksops-logo-light.png";

interface CheckOpsLogoProps {
  className?: string;
  /**
   * Which surface the logo sits on. "dark" is the white-lettered mark, "light" the dark-lettered
   * one. Left out, it follows the active theme; pass it only where the surface is fixed, such as
   * the dark green bar on the marketing home page.
   */
  variant?: "dark" | "light";
  /** Kept for backwards compatibility — wordmark is part of the image, this prop is ignored. */
  showWordmark?: boolean;
  /** Kept for backwards compatibility (ignored — image is pre-colored to brand palette). */
  accentClassName?: string;
  checkClassName?: string;
  ringClassName?: string;
}

/**
 * ChecksOps brand mark — image-based wordmark with crosshair "O".
 * "PS" is white on dark surfaces and dark grey on light surfaces.
 */
export function CheckOpsLogo({
  className,
  variant,
}: CheckOpsLogoProps) {
  const { theme } = useTheme();
  const src = (variant ?? theme) === "light" ? logoLight : logoDark;
  return (
    <img
      src={src}
      alt="ChecksOps"
      className={cn("inline-block w-auto h-[6em] select-none", className)}
      draggable={false}
    />
  );
}
