/**
 * Styles for a pair (or row) of buttons where exactly one option is the current choice,
 * such as Monitored / Not monitored.
 *
 * The Button variants cannot express this: `default` is a light button and `outline` a dark
 * one, so in the light theme the unselected option looked like the selected one. The chosen
 * option here is filled with the brand primary color and ringed; the others are plain and
 * muted, in both themes. The variant styles use `!important`, so these do too.
 */
export const CHOICE_SELECTED_CLASS =
  "!border-[hsl(var(--primary))] !bg-[hsl(var(--primary))] !text-[hsl(var(--primary-foreground))] hover:!bg-[hsl(var(--primary))] hover:!text-[hsl(var(--primary-foreground))] ring-2 ring-[hsl(var(--primary)/0.35)] ring-offset-1 ring-offset-background font-semibold disabled:!opacity-100";

export const CHOICE_UNSELECTED_CLASS =
  "!border-[hsl(var(--border))] !bg-transparent !text-muted-foreground hover:!bg-[hsl(var(--muted))] hover:!text-foreground shadow-none";

export function choiceButtonClass(selected: boolean): string {
  return selected ? CHOICE_SELECTED_CLASS : CHOICE_UNSELECTED_CLASS;
}
