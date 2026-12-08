// A check made out to two mortgage companies (owner 2026-12-07, SQL 186): the loss draft screen's
// "2nd mortgage company" area, with its own Monitored / Not Monitored choice, and the link between the two.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const card = read('src/components/loss-draft/detail/AddSecondMortgageCompanyCard.tsx');
const panel = read('src/components/loss-draft/LossDraftDetailPanel.tsx');

test('the card saves through the SQL 186 client write and is shown on the AWS backend only', () => {
  assert.match(card, /import \{[^}]*addSecondLossDraft[^}]*\} from "@\/lib\/mortgageDeskWrites"/s);
  assert.match(card, /addSecondLossDraft\(\s*supabase as unknown as Pick<MortgageDeskWriteClient, "rpc">,\s*aws,\s*\{ firstLossDraftId: lossDraftId, mortgageServicer: trimmed, loanNumber \}/);
  assert.match(card, /const aws = isAwsStaging\(\);/);
  assert.match(card, /if \(!aws\) return null;/);
  // No direct table write: the DEFINER is the only writer of the 2nd loss draft.
  assert.doesNotMatch(card, /\.from\("loss_draft_tracking"\)/);
});

test('Monitored / Not Monitored is chosen on the card; Not Monitored is saved through set_monitoring_type on the 2nd', () => {
  assert.match(card, /useState<LossDraftMonitoringType>\("monitored"\)/);
  assert.match(card, /aria-pressed=\{monitoring === "monitored"\}/);
  assert.match(card, /aria-pressed=\{monitoring === "not_monitored"\}/);
  assert.match(card, /if \(secondId && monitoring === "not_monitored"\) \{\s*const saved = await saveLossDraftMonitoringType\(\{/);
  assert.match(card, /lossDraftId: secondId,[\s\S]*?current: "monitored",\s*next: "not_monitored",/);
  // A failed Not Monitored save is said plainly, not hidden behind a success.
  assert.match(card, /title: "2nd mortgage company added as Monitored"/);
});

test('the panel offers the card on a 1st loss draft with a check and no 2nd, and links the two loss drafts', () => {
  assert.match(panel, /import \{ AddSecondMortgageCompanyCard \} from "\.\/detail\/AddSecondMortgageCompanyCard";/);
  assert.match(panel, /const addSecond = !predId && \(order == null \|\| order === 1\) && !successor && draft\.check_intake_item_id \?/);
  assert.match(panel, /if \(!order\) return addSecond;/);
  assert.match(panel, /\{openOther\(predecessor\)\}/);
  assert.match(panel, /\{openOther\(successor\)\}\s*\{addSecond\}/);
  assert.match(panel, /onClick=\{\(\) => onSelectId\(other\.id\)\}/);
});
