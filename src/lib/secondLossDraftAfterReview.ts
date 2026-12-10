/**
 * Owner 2026-12-10: "when a check is in review and we have identified two mortgage companies while in review, when
 * the check is sent to loss draft, those two mortgage companies should show up ... I should not need to [enter the
 * 2nd]."
 *
 * Routing a check to Loss Draft creates one loss draft (trg_auto_create_loss_draft, from one mortgage_company payee).
 * Right after review routes the check, this adds the other mortgage company's loss draft (2 of 2) through
 * loss_draft_add_second (aws_add_second_loss_draft, SQL 186), the same call the loss draft screen's "Add 2nd mortgage
 * company" card makes. Nothing is added when the check names one mortgage company or already has a 2nd loss draft.
 * A failure never undoes the routing: the card stays on the 1st loss draft as the way to add it by hand.
 *
 * AWS only. No "@/" imports: aws/tests load this file with --experimental-strip-types.
 */
import {
  MORTGAGE_COMPANY_PAYEE_TYPE,
  secondMortgageCompanyToAdd,
  type CheckLossDraftRow,
  type CheckPayeeRow,
} from "./mortgageCompaniesOnCheck.ts";
import { addSecondLossDraft, type MortgageDeskWriteClient } from "./mortgageDeskWrites.ts";

type ReadResult<T> = PromiseLike<{ data: T[] | null; error: { message?: string } | null }>;

export type SecondLossDraftReadClient = {
  from: (table: string) => {
    select: (columns: string) => {
      eq: (column: string, value: unknown) => ReadResult<unknown> & {
        eq: (column: string, value: unknown) => ReadResult<unknown>;
      };
    };
  };
};

export type SecondLossDraftOutcome =
  | { kind: "not_needed" }
  | { kind: "added"; mortgageServicer: string; secondLossDraftId: string | null }
  | { kind: "failed"; mortgageServicer: string | null; message: string };

export async function addSecondLossDraftAfterReview(
  client: SecondLossDraftReadClient & Pick<MortgageDeskWriteClient, "rpc">,
  usesAwsBackend: boolean,
  checkId: string,
): Promise<SecondLossDraftOutcome> {
  if (!usesAwsBackend || !checkId) return { kind: "not_needed" };

  const drafts = await client
    .from("loss_draft_tracking")
    .select("id, mortgage_servicer, endorsement_order, predecessor_loss_draft_id")
    .eq("check_intake_item_id", checkId);
  if (drafts.error) return { kind: "failed", mortgageServicer: null, message: drafts.error.message || "Loss drafts could not be read." };

  const payees = await client
    .from("check_payees")
    .select("payee_name, payee_type, created_at")
    .eq("check_id", checkId)
    .eq("payee_type", MORTGAGE_COMPANY_PAYEE_TYPE);
  if (payees.error) return { kind: "failed", mortgageServicer: null, message: payees.error.message || "Mortgage companies could not be read." };

  const toAdd = secondMortgageCompanyToAdd(
    (drafts.data ?? []) as CheckLossDraftRow[],
    (payees.data ?? []) as CheckPayeeRow[],
  );
  if (!toAdd) return { kind: "not_needed" };

  const { data, error } = await addSecondLossDraft(client, true, {
    firstLossDraftId: toAdd.firstLossDraftId,
    mortgageServicer: toAdd.mortgageServicer,
    loanNumber: "",
  });
  if (error) {
    return { kind: "failed", mortgageServicer: toAdd.mortgageServicer, message: error.message || "Nothing was saved." };
  }
  return { kind: "added", mortgageServicer: toAdd.mortgageServicer, secondLossDraftId: data?.second_loss_draft_id ?? null };
}

export type SecondLossDraftAfterReviewClient = SecondLossDraftReadClient & Pick<MortgageDeskWriteClient, "rpc">;
