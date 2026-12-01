import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { USAGE_STATS } from '../../src/pages/marketing/marketingProof.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const component = fs.readFileSync(path.join(ROOT, 'src/components/marketing/CountUpStat.tsx'), 'utf8');

test('a counted figure is the same number its published text states', () => {
  const counted = USAGE_STATS.filter((s) => s.countTo !== undefined);
  assert.ok(counted.length >= 1);
  for (const stat of counted) {
    assert.ok(Number.isInteger(stat.countTo) && stat.countTo > 0, stat.value);
    assert.ok(stat.value.includes(stat.countTo.toLocaleString('en-US')), `${stat.value} does not state ${stat.countTo}`);
  }
});

test('the count-up ends on the published figure and never passes it', () => {
  // The animation is a function of elapsed time capped at 1, floored, and replaced by the
  // published text when it finishes. Nothing in it reads a clock to grow the figure over days.
  assert.match(component, /Math\.min\(1, \(now - startedAt\) \/ DURATION_MS\)/);
  assert.match(component, /setShown\(t >= 1 \? null : Math\.floor\(countTo \* eased\)\)/);
  assert.doesNotMatch(component, /Date\.now|new Date|setInterval|localStorage|fetch\(/);
});

test('reduced-motion visitors and screen readers get the published text', () => {
  assert.match(component, /prefers-reduced-motion: reduce/);
  assert.match(component, /aria-label=\{value\}/);
});

test('the counted figure keeps the size of the other figures', () => {
  // The label rule once matched every span in a stat, so the counter's own spans (inside <b>)
  // were drawn at the label's smaller size and colour.
  const css = fs.readFileSync(path.join(ROOT, 'src/pages/marketing/CheckCenterMarketing.css'), 'utf8');
  assert.match(css, /\.co-landing \.stat > span \{[^}]*font-size: 0\.95rem/);
  assert.doesNotMatch(css, /\.co-landing \.stat span \{/);
});
