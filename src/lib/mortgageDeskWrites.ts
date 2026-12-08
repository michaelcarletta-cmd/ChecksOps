/**
 * Mortgage Desk writes that reach the tenant: messages on the check thread,
 * documents on the check, and the shipping / mail-to / sent-date details.
 *
 * On the AWS backend the Desk agent is not a member of the requesting tenant,
 * so it cannot insert check_messages or check_files or update those request
 * columns itself. There every write goes through the agent-gated RPCs
 * (aws/functions/api/mortgage-desk-return.mjs, SQL 122), which check on the
 * server that the caller is the agent assigned to the in-progress request and
 * take the check and tenant from the request row. The Supabase backend keeps
 * its direct writes.
 *
 * No "@/" imports: aws/tests load this file with --experimental-strip-types.
 */

export const MORTGAGE_DESK_FILE_SOURCE = "mortgage_ops";
export const MORTGAGE_DESK_NOTE_PREFIX = "📝 ChecksOps Mortgage Desk note: ";

export const MORTGAGE_DESK_RPC = Object.freeze({
  postMessage: "mortgage_desk_post_message",
  attachFile: "mortgage_desk_attach_file",
  updateShipping: "mortgage_desk_update_shipping",
  setMonitoring: "mortgage_desk_set_monitoring",
});

export type MortgageDeskFileCategory =
  | "mortgage_ops"
  | "mortgage_ops_signature"
  | "mortgage_ops_shipping_label";

export type MortgageDeskShippingFields = Partial<{
  mail_to_name: string | null;
  mail_to_address: string | null;
  shipping_label_carrier: string | null;
  shipping_label_tracking: string | null;
  shipping_label_name: string | null;
  shipping_label_path: string | null;
  check_sent_date: string | null;
  check_received_back_date: string | null;
}>;

type WriteResult = { data?: unknown; error: { message?: string } | null };

/** Structural view of the Supabase client / AWS adapter used here (tests pass a fake). */
export type MortgageDeskWriteClient = {
  rpc: (name: string, args: Record<string, unknown>) => PromiseLike<WriteResult>;
  from: (table: string) => {
    insert: (values: Record<string, unknown>) => PromiseLike<WriteResult>;
    update: (values: Record<string, unknown>) => {
      eq: (column: string, value: unknown) => PromiseLike<WriteResult>;
    };
  };
};

/** The note posted on the check thread when the Desk adds a mid-work note. */
export function buildMortgageDeskNoteMessage(note: string | null | undefined): string | null {
  const text = String(note ?? "").trim();
  if (!text) return null;
  return `${MORTGAGE_DESK_NOTE_PREFIX}${text}`.slice(0, 5000);
}

/** checks/<checkId>/mortgage-ops/<stamp>-<safe name>: the only prefix the Desk may upload to. */
export function mortgageDeskFilePath(checkId: string, fileName: string, prefix = "", now: number = Date.now()): string {
  const safe = String(fileName || "file").replace(/[^a-z0-9.\-_]/gi, "_").replace(/\.{2,}/g, "_");
  return `checks/${checkId}/mortgage-ops/${prefix}${now}-${safe}`;
}

export async function postMortgageDeskMessage(
  client: MortgageDeskWriteClient,
  usesAwsBackend: boolean,
  params: { requestId: string; checkId: string; senderId: string | null; body: string },
): Promise<WriteResult> {
  if (usesAwsBackend) {
    return client.rpc(MORTGAGE_DESK_RPC.postMessage, { _request_id: params.requestId, _body: params.body });
  }
  return client.from("check_messages").insert({
    check_id: params.checkId,
    sender_id: params.senderId,
    body: params.body,
  });
}

export async function attachMortgageDeskFile(
  client: MortgageDeskWriteClient,
  usesAwsBackend: boolean,
  params: {
    requestId: string;
    checkId: string;
    senderId: string | null;
    fileName: string;
    filePath: string;
    fileType: string | null;
    fileSize: number | null;
    category: MortgageDeskFileCategory;
    description: string | null;
  },
): Promise<WriteResult> {
  if (usesAwsBackend) {
    return client.rpc(MORTGAGE_DESK_RPC.attachFile, {
      _request_id: params.requestId,
      _file_name: params.fileName,
      _file_path: params.filePath,
      _file_type: params.fileType,
      _file_size: params.fileSize,
      _category: params.category,
      _description: params.description,
    });
  }
  return client.from("check_files").insert({
    check_intake_item_id: params.checkId,
    file_name: params.fileName,
    file_path: params.filePath,
    file_type: params.fileType,
    file_size: params.fileSize,
    category: params.category,
    source: MORTGAGE_DESK_FILE_SOURCE,
    uploaded_by: params.senderId,
    description: params.description,
  });
}

export async function updateMortgageDeskShipping(
  client: MortgageDeskWriteClient,
  usesAwsBackend: boolean,
  params: { requestId: string; senderId: string | null; fields: MortgageDeskShippingFields },
): Promise<WriteResult> {
  if (usesAwsBackend) {
    return client.rpc(MORTGAGE_DESK_RPC.updateShipping, { _request_id: params.requestId, _fields: params.fields });
  }
  const legacy: Record<string, unknown> = { ...params.fields };
  if (params.fields.shipping_label_path) {
    legacy.shipping_label_uploaded_at = new Date().toISOString();
    legacy.shipping_label_uploaded_by = params.senderId;
  }
  return client.from("mortgage_handling_requests").update(legacy).eq("id", params.requestId);
}

/**
 * SQL 166 (owner 2026-11-14: "Mortgage agent needs to be able to change the claim from monitor to not monitored, so the
 * tenants see that type of update"): the agent assigned to the in-progress request (or the platform owner) switches the
 * request's loss draft between Monitored and Not Monitored through mortgage_desk_set_monitoring. AWS only: the legacy
 * backend has no such path, so the control is hidden there. The tenant sees a check-thread message the server posts.
 */
export type MortgageDeskMonitoringType = "monitored" | "not_monitored";

export const MORTGAGE_DESK_MONITORING_LABEL: Readonly<Record<MortgageDeskMonitoringType, string>> = Object.freeze({
  monitored: "Monitored",
  not_monitored: "Not Monitored",
});

/** The loss draft escrow statuses SQL 166 refuses to change (CLOSED_LOSS_DRAFT_STATUSES in workflow-rpc.mjs). */
export const MORTGAGE_DESK_CLOSED_LOSS_DRAFT_STATUSES = Object.freeze(["endorsing", "final_release_complete"]);

/** The loss-draft fields the request page reads for the monitoring control. */
export type MortgageDeskLossDraft = {
  id: string;
  monitoring_type?: string | null;
  escrow_status?: string | null;
  total_escrowed?: number | string | null;
  draw_amount_requested?: number | string | null;
  draw_amount_released?: number | string | null;
  holdback_amount?: number | string | null;
  draw_stage?: number | string | null;
};

export const MORTGAGE_DESK_LOSS_DRAFT_SELECT =
  "id,monitoring_type,escrow_status,total_escrowed,draw_amount_requested,draw_amount_released,holdback_amount,draw_stage";

/** The loss draft's current type (SQL 166 reads a missing one as monitored). */
export function mortgageDeskMonitoringType(ld: MortgageDeskLossDraft | null | undefined): MortgageDeskMonitoringType {
  return ld?.monitoring_type === "not_monitored" ? "not_monitored" : "monitored";
}

const positive = (value: unknown): boolean => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0;
};

/**
 * Escrow or draws already recorded, by SQL 166's own rule (d): an amount or draw stage above 0, or an escrowed / draw
 * status. Used only to warn before the switch; the server's escrow_or_draws_recorded is what the toast reports.
 */
export function mortgageDeskEscrowOrDrawsRecorded(ld: MortgageDeskLossDraft | null | undefined): boolean {
  if (!ld) return false;
  return positive(ld.total_escrowed)
    || positive(ld.draw_amount_requested)
    || positive(ld.draw_amount_released)
    || positive(ld.holdback_amount)
    || positive(ld.draw_stage)
    || ["escrowed", "first_draw_requested", "partial_release"].includes(String(ld.escrow_status || ""));
}

export function mortgageDeskLossDraftClosed(ld: MortgageDeskLossDraft | null | undefined): boolean {
  return MORTGAGE_DESK_CLOSED_LOSS_DRAFT_STATUSES.includes(String(ld?.escrow_status || ""));
}

/**
 * Show the control: AWS backend, a request the caller may work (canWork: in progress, the assigned agent or the platform
 * owner, as the server's gate), and a loss draft on the request's check.
 */
export function showMortgageDeskMonitoringControl(
  usesAwsBackend: boolean,
  canWork: boolean,
  ld: MortgageDeskLossDraft | null | undefined,
): boolean {
  return usesAwsBackend && canWork && !!ld?.id;
}

/** The confirm dialog's text for a switch to `target`; the escrow warning when switching to Not Monitored with records. */
export function mortgageDeskMonitoringConfirm(
  target: MortgageDeskMonitoringType,
  ld: MortgageDeskLossDraft | null | undefined,
): { title: string; description: string; warning: string | null } {
  const label = MORTGAGE_DESK_MONITORING_LABEL[target];
  return {
    title: `Set this loss draft to ${label}?`,
    description: `The tenant will see "ChecksOps Mortgage Desk changed this loss draft to ${label}." on the check.`,
    warning: target === "not_monitored" && mortgageDeskEscrowOrDrawsRecorded(ld)
      ? "Escrow or draws are already recorded on this loss draft. They stay recorded; the loss draft will no longer be monitored."
      : null,
  };
}

export type MortgageDeskSetMonitoringResult = {
  ok?: boolean;
  changed?: boolean;
  monitoring_type?: string;
  previous_monitoring_type?: string;
  escrow_or_draws_recorded?: boolean;
};

/** The toast after a successful call, from the server's result. */
export function mortgageDeskMonitoringToast(result: MortgageDeskSetMonitoringResult | null | undefined): {
  title: string;
  description: string | null;
} {
  const type: MortgageDeskMonitoringType = result?.monitoring_type === "not_monitored" ? "not_monitored" : "monitored";
  const label = MORTGAGE_DESK_MONITORING_LABEL[type];
  if (result?.changed === false) return { title: `Already ${label}`, description: "Nothing changed; no message was posted." };
  return {
    title: `Loss draft set to ${label}; the tenant sees it on the check`,
    description: result?.escrow_or_draws_recorded ? "Escrow or draws were already recorded on this loss draft." : null,
  };
}

export async function setMortgageDeskMonitoring(
  client: Pick<MortgageDeskWriteClient, "rpc">,
  usesAwsBackend: boolean,
  params: { requestId: string; monitoringType: MortgageDeskMonitoringType },
): Promise<{ data: MortgageDeskSetMonitoringResult | null; error: { message?: string; code?: string } | null }> {
  if (!usesAwsBackend) {
    return { data: null, error: { message: "Changing monitoring from the Desk is available on AWS only" } };
  }
  const { data, error } = await client.rpc(MORTGAGE_DESK_RPC.setMonitoring, {
    _request_id: params.requestId,
    _monitoring_type: params.monitoringType,
  });
  if (error) return { data: null, error };
  return { data: (data as MortgageDeskSetMonitoringResult) ?? null, error: null };
}

/**
 * Monitored Claims (owner 2026-12-05, SQL 185): the tenant sends the loss draft's completed Desk request
 * back to the agent who completed it. aws_loss_draft_return_to_mortgage_agent checks membership on the
 * server, reopens the request with the same agent and audits it. AWS only.
 */
export const LOSS_DRAFT_RETURN_TO_AGENT_RPC = "loss_draft_return_to_mortgage_agent";
export const LOSS_DRAFT_RETURN_NOTE_MAX = 2000;

export type LossDraftReturnToAgentResult = {
  ok?: boolean;
  changed?: boolean;
  request_id?: string;
  status?: string;
  assigned_employee_id?: string | null;
};

export async function returnLossDraftToMortgageAgent(
  client: Pick<MortgageDeskWriteClient, "rpc">,
  usesAwsBackend: boolean,
  params: { lossDraftId: string; note?: string | null },
): Promise<{ data: LossDraftReturnToAgentResult | null; error: { message?: string; code?: string } | null }> {
  if (!usesAwsBackend) {
    return { data: null, error: { message: "Sending back to the agent is available on AWS only" } };
  }
  const note = String(params.note ?? "").trim();
  if (note.length > LOSS_DRAFT_RETURN_NOTE_MAX) {
    return { data: null, error: { message: `The note can be at most ${LOSS_DRAFT_RETURN_NOTE_MAX} characters.`, code: "invalid_field" } };
  }
  const { data, error } = await client.rpc(LOSS_DRAFT_RETURN_TO_AGENT_RPC, {
    p_loss_draft_id: params.lossDraftId,
    p_note: note,
  });
  if (error) return { data: null, error };
  return { data: (data as LossDraftReturnToAgentResult) ?? null, error: null };
}

/**
 * A check made out to two mortgage companies (owner 2026-12-07, SQL 186): the tenant adds the 2nd mortgage
 * company's loss draft to the check's 1st. aws_add_second_loss_draft checks membership on the server, takes
 * the tenant and check from the 1st loss draft, marks it 1 of 2 and inserts the 2nd as 2 of 2 (monitored,
 * pending send). AWS only.
 */
export const LOSS_DRAFT_ADD_SECOND_RPC = "loss_draft_add_second";
export const LOSS_DRAFT_SERVICER_MAX = 200;
export const LOSS_DRAFT_LOAN_NUMBER_MAX = 80;

export type LossDraftAddSecondResult = {
  ok?: boolean;
  first_loss_draft_id?: string;
  second_loss_draft_id?: string;
  check_intake_item_id?: string;
  claim_id?: string | null;
  mortgage_servicer?: string;
  loan_number?: string | null;
  first_order_set?: boolean;
};

export async function addSecondLossDraft(
  client: Pick<MortgageDeskWriteClient, "rpc">,
  usesAwsBackend: boolean,
  params: { firstLossDraftId: string; mortgageServicer: string; loanNumber?: string | null },
): Promise<{ data: LossDraftAddSecondResult | null; error: { message?: string; code?: string } | null }> {
  if (!usesAwsBackend) {
    return { data: null, error: { message: "Adding a 2nd mortgage company here is available on AWS only" } };
  }
  const servicer = String(params.mortgageServicer ?? "").trim();
  if (!servicer || servicer.length > LOSS_DRAFT_SERVICER_MAX) {
    return { data: null, error: { message: `Enter the 2nd mortgage company's name (at most ${LOSS_DRAFT_SERVICER_MAX} characters).`, code: "invalid_field" } };
  }
  const loan = String(params.loanNumber ?? "").trim();
  if (loan.length > LOSS_DRAFT_LOAN_NUMBER_MAX) {
    return { data: null, error: { message: `The loan number can be at most ${LOSS_DRAFT_LOAN_NUMBER_MAX} characters.`, code: "invalid_field" } };
  }
  const { data, error } = await client.rpc(LOSS_DRAFT_ADD_SECOND_RPC, {
    p_first_loss_draft_id: params.firstLossDraftId,
    p_mortgage_servicer: servicer,
    p_loan_number: loan,
  });
  if (error) return { data: null, error };
  return { data: (data as LossDraftAddSecondResult) ?? null, error: null };
}
