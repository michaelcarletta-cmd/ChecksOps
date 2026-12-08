/**
 * Delete a cash job, any cash job of the tenant (owner 2026-12-06, SQL 184). The AWS API route
 * DELETE /workflow/cash-jobs/:id calls aws_delete_cash_job as the signed-in user: the job's payments, line items and
 * attachments are deleted with it (recorded in the audit log), its checks are kept and unlinked. AWS only.
 *
 * No "@/" imports: aws/tests load this file with --experimental-strip-types.
 */

export const DELETE_CASH_JOB_RPC = "delete_cash_job";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type CashJobDeleteResult = {
  ok?: boolean;
  cash_job_id?: string;
  job_name?: string;
  deleted_payments?: number;
  deleted_payments_total?: number | string;
  unlinked_checks?: number;
};

export type CashJobDeleteClient = {
  rpc: (name: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: { message?: string } | null }>;
};

/** The client's rpc("delete_cash_job") is routed to DELETE /workflow/cash-jobs/:id (src/integrations/aws/client.ts). */
export async function deleteCashJob(
  client: CashJobDeleteClient,
  aws: boolean,
  cashJobId: string,
): Promise<{ data: CashJobDeleteResult | null; error: { message: string } | null }> {
  if (!aws) return { data: null, error: { message: "Deleting a cash job is available on the AWS backend only." } };
  if (!UUID_RE.test(String(cashJobId || ""))) return { data: null, error: { message: "This cash job cannot be deleted." } };
  const { data, error } = await client.rpc(DELETE_CASH_JOB_RPC, { p_cash_job_id: cashJobId });
  if (error) return { data: null, error: { message: error.message || "The cash job was not deleted." } };
  return { data: (data ?? null) as CashJobDeleteResult | null, error: null };
}

/** What the confirm step says will happen, from the job as the screen has it. */
export function cashJobDeleteSummary(job: {
  job_name?: string | null;
  cash_job_payments?: ReadonlyArray<{ amount?: number | string | null }> | null;
  cash_job_line_items?: ReadonlyArray<unknown> | null;
}): string[] {
  const payments = job.cash_job_payments ?? [];
  const total = payments.reduce((sum, p) => sum + (Number(p?.amount) || 0), 0);
  const lines: string[] = [];
  if (payments.length) {
    lines.push(
      `${payments.length} payment${payments.length === 1 ? "" : "s"} ($${total.toFixed(2)}) will be deleted and no longer count on Tax & 1099.`,
    );
  }
  const items = job.cash_job_line_items?.length ?? 0;
  if (items) lines.push(`${items} line item${items === 1 ? "" : "s"} will be deleted.`);
  lines.push("Checks linked to this job are kept, with their images and history, but no longer belong to a job.");
  lines.push("This cannot be undone.");
  return lines;
}
