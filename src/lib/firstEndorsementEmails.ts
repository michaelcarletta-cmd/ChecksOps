/**
 * The first signing-request emails the server sends when a check moves into Endorsing (the Review
 * decision "Endorsing" and the loss draft's "Send for Endorsements"). The response carries counts only,
 * as data.first_endorsement_emails; this turns them into one small toast.
 */
export type FirstEndorsementEmails = {
  sent?: number;
  failed?: number;
  skipped?: Partial<Record<"signed" | "already_sent" | "mortgage_company" | "no_email", number>>;
  status?: string;
};

export type FirstEndorsementEmailsToast = {
  title: string;
  description?: string;
  variant?: "destructive";
};

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

/** The toast for the counts, or null when there is nothing to report (no counts, or nobody to email). */
export function describeFirstEndorsementEmails(value: unknown): FirstEndorsementEmailsToast | null {
  if (!value || typeof value !== "object") return null;
  const summary = value as FirstEndorsementEmails;
  if (summary.status === "failed" || summary.status === "plan_not_read") {
    return {
      title: "Signing emails were not sent",
      description: "Open the check in Endorsing to send them.",
      variant: "destructive",
    };
  }
  const sent = count(summary.sent);
  const failed = count(summary.failed);
  const noEmail = count(summary.skipped?.no_email);
  if (!sent && !failed && !noEmail) return null;
  const parts: string[] = [];
  if (failed) parts.push(`${failed} failed (open the check to send ${failed === 1 ? "it" : "them"})`);
  if (noEmail) parts.push(`${noEmail} with no email on file`);
  return {
    title: `Signing emails sent: ${sent}`,
    ...(parts.length ? { description: parts.join(" · ") } : {}),
    ...(failed ? { variant: "destructive" as const } : {}),
  };
}
