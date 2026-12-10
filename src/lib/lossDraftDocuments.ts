/**
 * Loss draft Docs list writes (owner 2026-12-08, SQL 188).
 *
 * On AWS, "Add document" goes through the loss_draft_add_document RPC: aws_add_loss_draft_document (SECURITY
 * DEFINER) checks that the caller is a member of the check's tenant or the mortgage agent working the check,
 * inserts the (not required) row and writes one loss_draft_audit_log row. The table itself takes no client
 * insert on AWS.
 *
 * Later changes to a row go through the loss_draft_documents update route, which accepts only the columns in
 * LOSS_DRAFT_DOC_AWS_UPDATE_COLUMNS (aws/functions/api/write-allowlist.mjs) and refuses the whole write when
 * any other column is sent.
 */
export const LOSS_DRAFT_ADD_DOCUMENT_RPC = "loss_draft_add_document";
export const LOSS_DRAFT_DOCUMENT_TYPE_MAX = 100;
export const LOSS_DRAFT_DOCUMENT_LABEL_MAX = 200;

export const LOSS_DRAFT_DOC_AWS_UPDATE_COLUMNS: readonly string[] = Object.freeze([
  "file_path",
  "file_name",
  "document_label",
  "is_submitted",
  "submitted_at",
  "notes",
]);

type RpcResult = { data: unknown; error: { message?: string; code?: string } | null };
export type LossDraftDocumentRpcClient = {
  rpc: (name: string, args: Record<string, unknown>) => PromiseLike<RpcResult>;
};

export type AddedLossDraftDocument = {
  id?: string;
  loss_draft_id?: string;
  document_type?: string;
  document_label?: string;
};

export async function addLossDraftDocument(
  client: LossDraftDocumentRpcClient,
  params: { lossDraftId: string; documentType: string; documentLabel: string },
): Promise<{ data: AddedLossDraftDocument | null; error: { message?: string; code?: string } | null }> {
  const type = String(params.documentType ?? "").trim();
  const label = String(params.documentLabel ?? "").trim();
  if (!type || type.length > LOSS_DRAFT_DOCUMENT_TYPE_MAX) {
    return { data: null, error: { message: `The document type must be 1 to ${LOSS_DRAFT_DOCUMENT_TYPE_MAX} characters.`, code: "invalid_field" } };
  }
  if (!label || label.length > LOSS_DRAFT_DOCUMENT_LABEL_MAX) {
    return { data: null, error: { message: `Enter the document name (at most ${LOSS_DRAFT_DOCUMENT_LABEL_MAX} characters).`, code: "invalid_field" } };
  }
  const { data, error } = await client.rpc(LOSS_DRAFT_ADD_DOCUMENT_RPC, {
    p_loss_draft_id: params.lossDraftId,
    p_document_type: type,
    p_document_label: label,
  });
  if (error) return { data: null, error };
  return { data: (data as AddedLossDraftDocument) ?? null, error: null };
}

/** On AWS, keep only the columns the update route accepts; elsewhere pass the values through unchanged. */
export function lossDraftDocUpdateValues(
  values: Record<string, unknown>,
  aws: boolean,
): Record<string, unknown> {
  if (!aws) return values;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (LOSS_DRAFT_DOC_AWS_UPDATE_COLUMNS.includes(key)) out[key] = value;
  }
  return out;
}

/**
 * A ChecksOps template (generate-checksops-doc) is stored in claim-files under docs/<scope>/<claim>/ or
 * checks/<claim>/checksops-templates/; an upload is stored in loss-draft-documents. The path says which, so the
 * bucket does not depend on is_template_generated, which the AWS update route does not set.
 */
export function isTemplateFilePath(path: string | null | undefined): boolean {
  const p = String(path ?? "").replace(/^\/+/, "").toLowerCase();
  return p.startsWith("docs/") || /^checks\/[^/]+\/checksops-templates\//.test(p);
}

export function lossDraftDocBucket(doc: { file_path?: string | null; is_template_generated?: boolean | null }): string {
  return doc.is_template_generated || isTemplateFilePath(doc.file_path) ? "claim-files" : "loss-draft-documents";
}

/** The file name for a generated template: the generator returns only its path. */
export function fileNameFromPath(path: string | null | undefined, fallback = "document.pdf"): string {
  const last = String(path ?? "").split("/").filter(Boolean).pop();
  return last || fallback;
}

/** The Docs tab count: documents with a file attached (uploaded or generated), owner 2026-12-10. */
export function countUploadedLossDraftDocs(docs: ReadonlyArray<{ file_path?: string | null }>): number {
  return docs.filter((d) => typeof d.file_path === "string" && d.file_path.trim() !== "").length;
}
