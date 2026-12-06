// Monitored / Not monitored: the chosen option must look chosen in both themes.
// The Button `default` variant is a light button and `outline` a dark one, so in the light
// theme the unselected option looked selected. Both toggles now use choiceButtonClass.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { choiceButtonClass, CHOICE_SELECTED_CLASS, CHOICE_UNSELECTED_CLASS } from "../src/lib/ui/choiceButton.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

test("the selected choice is filled with the primary color and the unselected one is not", () => {
  assert.equal(choiceButtonClass(true), CHOICE_SELECTED_CLASS);
  assert.equal(choiceButtonClass(false), CHOICE_UNSELECTED_CLASS);
  assert.match(CHOICE_SELECTED_CLASS, /!bg-\[hsl\(var\(--primary\)\)\]/);
  assert.match(CHOICE_SELECTED_CLASS, /!text-\[hsl\(var\(--primary-foreground\)\)\]/);
  assert.match(CHOICE_SELECTED_CLASS, /\bring-2\b/);
  // A disabled current choice (the Mortgage Desk view) must not fade to half opacity.
  assert.match(CHOICE_SELECTED_CLASS, /disabled:!opacity-100/);
  assert.doesNotMatch(CHOICE_UNSELECTED_CLASS, /--primary\)/);
  assert.match(CHOICE_UNSELECTED_CLASS, /!bg-transparent/);
});

for (const rel of [
  "src/components/loss-draft/detail/LossDraftActionsTab.tsx",
  "src/pages/mortgage-ops/MortgageOpsRequestDetail.tsx",
]) {
  test(`${rel}: the monitoring toggle uses choiceButtonClass and a check mark, not default/outline variants`, () => {
    const src = read(rel);
    assert.match(src, /import \{ choiceButtonClass \} from "@\/lib\/ui\/choiceButton";/);
    assert.ok((src.match(/choiceButtonClass\(/g) ?? []).length >= 1);
    assert.match(src, /<Check className=/);
    assert.doesNotMatch(src, /variant=\{\s*!?isMonitored \? "default" : "outline"\s*\}/);
    assert.doesNotMatch(src, /variant=\{currentMonitoring === type \? "default" : "outline"\}/);
  });
}
