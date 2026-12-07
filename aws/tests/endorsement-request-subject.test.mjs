/**
 * The signature request subject (owner 2026-12-07): "Endorsement Required - Check # - Client Name" looked like a scam to
 * some recipients. The subject now says who received what from whom: "<tenant> received a Check from <carrier> for your
 * Claim - Your Signature is Required - <payee>".
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { endorsementRequestSubject } from '../functions/api/check-endorsement.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('tenant, carrier and payee, in the owner\'s words', () => {
  assert.equal(
    endorsementRequestSubject({ companyName: 'Freedom Adjustment', carrier: 'State Farm', payeeName: 'Jane Smith' }),
    'Freedom Adjustment received a Check from State Farm for your Claim - Your Signature is Required - Jane Smith',
  );
});

test('missing or unknown values fall back to plain words, never a placeholder or "Endorsement Required"', () => {
  assert.equal(endorsementRequestSubject({}), 'ChecksOps received a Check from your insurance company for your Claim - Your Signature is Required');
  assert.equal(
    endorsementRequestSubject({ companyName: '  Freedom   Adjustment ', carrier: 'Unknown', payeeName: '  ' }),
    'Freedom Adjustment received a Check from your insurance company for your Claim - Your Signature is Required',
  );
  for (const s of [endorsementRequestSubject({}), endorsementRequestSubject({ companyName: 'A', carrier: 'B', payeeName: 'C' })]) {
    assert.doesNotMatch(s, /Endorsement Required|Check #|\{|\}/);
  }
});

test('the request email uses it; the global company_branding subject no longer sets it', () => {
  const src = fs.readFileSync(path.join(ROOT, 'aws/functions/api/check-endorsement.mjs'), 'utf8');
  assert.match(src, /const subject = endorsementRequestSubject\(\{\n\s+companyName: branding\.company_name,\n\s+carrier: check\.carrier_name,\n\s+payeeName: endorsement\.payee_name,\n\s+\}\);/);
  assert.doesNotMatch(src, /Endorsement Required — Check #/);
  assert.doesNotMatch(src, /subjectBase/);
});
