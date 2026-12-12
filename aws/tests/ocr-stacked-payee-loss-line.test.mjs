// OCR on an Allstate letter-style check (owner 2026-12-12, check 143106724): the payees sit in a
// stacked "TO THE / ORDER / OF" box, "IN PAYMENT OF: WINDSTORM AND HAIL LOSS" is not a payee, and
// the insured's name ("INSURED: JOHN J FLOOD") is not the carrier.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { mergeCheckExtraction } from '../functions/api/check-ocr-provider.mjs';
import { normalizeAzureMicr } from '../functions/api/ocr-normalize-azure.mjs';
import {
  carrierNameIsStrong,
  cleanPayeeLine,
  collectStackedOrderPayee,
  looksLikeLossDescription,
  parseCheckFields,
  sanitizeCarrierName,
  splitPayees,
} from '../functions/api/ocr-parse.mjs';

const CHECK_LINES = [
  'Allstate Insurance Company - Claims Payment Processing',
  'P.O. Box 660636 , Dallas, TX 75265 , United States',
  'FREEDOM ADJUSTMENT', '865 ROUTE 33 STE 3 # 231', 'FREEHOLD NJ 07728-8475',
  '12/01/2026', 'FREEDOM ADJUSTMENT,',
  'ENCLOSED PLEASE FIND PAYMENT IN THE AMOUNT OF $22,945.63 FOR YOUR WINDSTORM AND HAIL LOSS', 'ON 7/18/2026.',
  'CLAIM NUMBER: 0835918095', 'DATE OF LOSS: 07/18/2026', 'INSURED:', 'JOHN J FLOOD',
  'ALLSTATE NEW JERSEY PROPERTY AND CASUALTY INS CO', 'INSURED: JOHN J FLOOD', 'CLAIM NUMBER', '143106724', '0835918095',
  'IN PAYMENT OF: WINDSTORM AND HAIL LOSS ON 7/18/2026.', 'Bank of America NA',
  'PAY: TWENTY-TWO THOUSAND NINE HUNDRED FORTY-FIVE DOLLARS AND', 'SIXTY-THREE CENTS', '$ 22,945.63',
  'TO THE', 'FREEDOM ADJUSTMENT AND JOHN J FLOOD &', 'ORDER', 'ANNA FLOOD AND NEWREZ LLC ISAOA ATIMA', 'OF',
  '4 CARLETON DR', 'FREEHOLD NJ 07728-9261',
  'COMPANY: ALLSTATE NEW JERSEY PROPERTY AND CASUALTY INS CO',
  'VOID IF NOT PRESENTED WITHIN THREE HUNDRED, SIXTY-FIVE DAYS OF DATE OF ISSUE', 'AUTHORIZED SIGNATURES',
];
const NAMES = ['Freedom Adjustment', 'John J Flood', 'Anna Flood', 'Newrez LLC ISAOA ATIMA'];

const blocksFrom = (lines) => lines.map((text, i) => ({
  BlockType: 'LINE', Id: `l${i}`, Text: text, Confidence: 95,
  Geometry: { BoundingBox: { Top: 0.02 + i * 0.022, Left: 0.1, Width: 0.5, Height: 0.015 } },
}));

const field = (value, confidence = 0.9) => ({ valueString: value, content: value, confidence });

test('a loss or payment description is not a payee', () => {
  for (const s of ['Windstorm and Hail Loss', 'WINDSTORM AND HAIL LOSS ON 7/18/2026.', 'IN PAYMENT OF: WINDSTORM AND HAIL LOSS', 'Water Damage', 'Date of Loss 07/18/2026']) {
    assert.equal(looksLikeLossDescription(s), true, s);
    assert.equal(cleanPayeeLine(s), null, s);
  }
  for (const s of ['Fire Loss Restoration LLC', 'John J Flood & Anna Flood', 'Freedom Adjustment And Karen Lovett', 'Storm Damage Contractors Inc']) {
    assert.equal(looksLikeLossDescription(s), false, s);
    assert.equal(cleanPayeeLine(s), s, s);
  }
});

test('the stacked TO THE / ORDER / OF box gives every payee and the address', () => {
  const stacked = collectStackedOrderPayee(CHECK_LINES.slice(CHECK_LINES.indexOf('TO THE')));
  assert.deepEqual(stacked, {
    names: 'FREEDOM ADJUSTMENT AND JOHN J FLOOD & ANNA FLOOD AND NEWREZ LLC ISAOA ATIMA',
    address: '4 CARLETON DR FREEHOLD NJ 07728-9261',
    lineCount: 2,
  });
  // The label merged onto the name lines reads the same.
  const merged = collectStackedOrderPayee(['TO THE FREEDOM ADJUSTMENT AND JOHN J FLOOD &', 'ORDER ANNA FLOOD AND NEWREZ LLC ISAOA ATIMA', 'OF 4 CARLETON DR', 'FREEHOLD NJ 07728-9261']);
  assert.equal(merged.names, 'FREEDOM ADJUSTMENT AND JOHN J FLOOD & ANNA FLOOD AND NEWREZ LLC ISAOA ATIMA');
  assert.equal(merged.address, '4 CARLETON DR FREEHOLD NJ 07728-9261');
  assert.equal(collectStackedOrderPayee(['PAY TO THE ORDER OF', 'Jane Doe']), null);
});

for (const [label, input] of [['text lines', CHECK_LINES], ['Textract blocks', blocksFrom(CHECK_LINES)]]) {
  test(`Textract parse of the Allstate check (${label}) finds the payees and the carrier`, () => {
    const r = parseCheckFields(input);
    assert.equal(r.carrier_name, 'Allstate');
    assert.deepEqual(r.payees.map((p) => p.name), NAMES);
    assert.match(r.payee_line, /^Freedom Adjustment And John J Flood & Anna Flood And Newrez LLC ISAOA ATIMA\b/);
  });
}

test('the insured name is weak as a carrier; the company line is strong', () => {
  assert.equal(sanitizeCarrierName('John J Flood'), 'John J Flood');
  assert.equal(carrierNameIsStrong('John J Flood'), false);
  assert.equal(carrierNameIsStrong('ALLSTATE NEW JERSEY PROPERTY AND CASUALTY INS CO'), true);
  assert.equal(carrierNameIsStrong('Acme Ins Co'), true);
});

test('merge: Azure loss line and insured name give way to the Textract payees and carrier', () => {
  const textract = parseCheckFields(CHECK_LINES);
  const azureMicr = normalizeAzureMicr({
    fields: {
      PayerName: field('John J Flood'),
      PayTo: field('Windstorm and Hail Loss'),
      NumberAmount: { valueNumber: 22945.63, confidence: 0.9 },
    },
  }, { printedCheckNumber: '143106724' });
  const merged = mergeCheckExtraction({ textractParsed: textract, azureMicr, azureRan: true, azureOk: true });
  assert.equal(merged.carrier_name, 'Allstate');
  assert.equal(merged.payee_line, 'Freedom Adjustment And John J Flood & Anna Flood And Newrez LLC ISAOA ATIMA');
  assert.match(merged.payee_address || '', /4 Carleton Dr/i);
  assert.deepEqual(merged.payees.map((p) => p.name), NAMES);
  assert.deepEqual(splitPayees(merged.payee_line).map((p) => p.name), NAMES);
});

test('merge: a weak Azure carrier that is also a payee is dropped even with no Textract carrier', () => {
  const textract = { ...parseCheckFields(CHECK_LINES), carrier_name: null };
  const azureMicr = normalizeAzureMicr({ fields: { PayerName: field('John J Flood'), PayTo: field('John J Flood & Anna Flood') } });
  const merged = mergeCheckExtraction({ textractParsed: textract, azureMicr, azureRan: true, azureOk: true });
  assert.equal(merged.carrier_name, null);
  // A strong Azure carrier still wins.
  const strong = normalizeAzureMicr({ fields: { PayerName: field('Allstate New Jersey Property And Casualty Ins Co'), PayTo: field('Jane Doe') } });
  assert.equal(mergeCheckExtraction({ textractParsed: textract, azureMicr: strong, azureRan: true, azureOk: true }).carrier_name, 'Allstate');
});
