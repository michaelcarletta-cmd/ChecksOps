/**
 * Dual-provider check OCR: Textract (descriptive fallback + printed/claim)
 * + Azure (structured MICR and Azure-native descriptive fields).
 */
import {
  carrierNameIsStrong,
  cleanPayeeLine,
  digitsOnly,
  parseCheckFields,
  sanitizeCarrierName,
  separatePayeeAddress,
  splitPayees,
} from './ocr-parse.mjs';
import { runTextract } from './textract-check-ocr.mjs';
import { analyzeAzureCheck, redactOcrLog } from './azure-check-ocr.mjs';
import { emptyAzureMicr, normalizeAzureMicr } from './ocr-normalize-azure.mjs';
import { prepareAzureOcrImage } from './ocr-azure-image.mjs';

/** Azure wins these when present. Printed check + claim stay Textract-only. */
const AZURE_PREFERRED_DESCRIPTIVE = [
  'carrier_name',
  'issue_date',
  'amount',
  'payee_line',
  'bank_name',
  'memo',
];

const nameKey = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const carrierPayeeText = (...lines) => lines.map((l) => nameKey(l)).filter(Boolean).join(' | ');
const nameInText = (name, text) => {
  const key = nameKey(name);
  return Boolean(key) && Boolean(text) && ` ${text} `.includes(` ${key} `);
};

const present = (value) => {
  if (value == null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'string') return value.trim() !== '';
  return true;
};

const textractSourceLabel = (engine) => {
  if (engine === 'aws_textract_detect') return 'aws_textract_detect';
  if (engine === 'aws_textract_analyze') return 'aws_textract_analyze';
  return 'aws_textract_analyze';
};

const parseMoney = (value) => {
  if (!present(value)) return null;
  const n = Number(String(value).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};

const amountsDiffer = (left, right) => {
  const a = parseMoney(left);
  const b = parseMoney(right);
  if (a == null || b == null) return false;
  return Math.abs(a - b) >= 0.01;
};

const normalizeDateKey = (value) => {
  if (!present(value)) return '';
  const s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const mdy = s.match(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})\b/);
  if (mdy) {
    let [, mm, dd, yy] = mdy.map((part, i) => (i === 0 ? part : Number(part)));
    if (yy < 100) yy = yy >= 70 ? 1900 + yy : 2000 + yy;
    return `${String(yy).padStart(4, '0')}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  }
  const parsed = Date.parse(s);
  if (Number.isFinite(parsed)) {
    const d = new Date(parsed);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  }
  return s.toLowerCase().replace(/[^0-9]/g, '');
};

const datesDiffer = (left, right) => {
  const a = normalizeDateKey(left);
  const b = normalizeDateKey(right);
  return Boolean(a && b && a !== b);
};

const normalizeName = (value) => {
  if (!present(value)) return '';
  return String(value).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
};

const namesDiffer = (left, right) => {
  const a = normalizeName(left);
  const b = normalizeName(right);
  return Boolean(a && b && a !== b);
};

const snapshotTextract = (textractParsed = {}) => ({
  carrier_name: textractParsed.carrier_name ?? null,
  issue_date: textractParsed.issue_date ?? null,
  amount: textractParsed.amount ?? null,
  written_amount: textractParsed.written_amount ?? null,
  payee_line: textractParsed.payee_line ?? null,
  payees: Array.isArray(textractParsed.payees) ? textractParsed.payees : [],
  bank_name: textractParsed.bank_name ?? null,
  memo: textractParsed.memo ?? null,
  check_number: textractParsed.check_number ?? null,
  claim_number: textractParsed.claim_number ?? null,
  detected_claim_number: textractParsed.detected_claim_number ?? textractParsed.claim_number ?? null,
});

export const mergeCheckExtraction = ({
  textractParsed = {},
  azureMicr = emptyAzureMicr(),
  descriptiveEngine = 'aws_textract',
  azureRan = false,
  azureOk = false,
} = {}) => {
  const textractSnap = snapshotTextract(textractParsed);
  const supp = azureMicr.supplemental || {};
  const texLabel = textractSourceLabel(descriptiveEngine);
  const descriptive_sources = {};

  const canonical = {
    carrier_name: textractSnap.carrier_name,
    check_number: textractSnap.check_number,
    amount: textractSnap.amount,
    written_amount: textractSnap.written_amount,
    issue_date: textractSnap.issue_date,
    claim_number: textractSnap.claim_number,
    detected_claim_number: textractSnap.detected_claim_number,
    payee_line: textractSnap.payee_line,
    payee_address: null,
    payees: textractSnap.payees,
    bank_name: textractSnap.bank_name,
    memo: textractSnap.memo,
    routing_number: null,
    account_number: null,
    micr_check_number: null,
    confidence: textractParsed.confidence ?? null,
    field_confidence: { ...(textractParsed.field_confidence || {}) },
    low_confidence_fields: Array.isArray(textractParsed.low_confidence_fields)
      ? [...textractParsed.low_confidence_fields]
      : [],
    needs_manual_review: Boolean(textractParsed.needs_manual_review),
    diagnostic: {
      ...(textractParsed.diagnostic || {}),
      textract_micr_heuristic: {
        routing_present: Boolean(textractParsed.routing_number),
        account_present: Boolean(textractParsed.account_number),
        micr_check_present: Boolean(textractParsed.micr_check_number),
        routing_number: textractParsed.routing_number || null,
        account_number: textractParsed.account_number || null,
        micr_check_number: textractParsed.micr_check_number || null,
      },
      textract_descriptive: textractSnap,
      descriptive_comparison: {},
      printed_vs_micr_check: { both_present: false, differs: false },
    },
    masked: textractParsed.masked || {},
    descriptive_engine: descriptiveEngine,
    micr_engine: azureOk ? 'azure_prebuilt_check_us' : 'none',
    micr_routing_state: azureMicr.micr_routing_state,
    micr_account_state: azureMicr.micr_account_state,
    micr_check_state: azureMicr.micr_check_state,
    azure_descriptive: supp,
    textract_descriptive: textractSnap,
    filled_from_azure: [],
    descriptive_sources,
  };

  for (const key of AZURE_PREFERRED_DESCRIPTIVE) {
    if (key === 'carrier_name') {
      let azureCarrier = sanitizeCarrierName(supp.carrier_name);
      let textractCarrier = sanitizeCarrierName(textractSnap.carrier_name);
      // A weak carrier (a bare person-like name, e.g. the insured "John J
      // Flood") that is also a payee, or that a strong carrier contradicts, is
      // not the carrier (owner 2026-12-12, Allstate check 143106724).
      const payeeText = carrierPayeeText(supp.payee_line, textractSnap.payee_line);
      if (textractCarrier && !carrierNameIsStrong(textractSnap.carrier_name) && nameInText(textractCarrier, payeeText)) {
        textractCarrier = null;
      }
      if (azureCarrier && !carrierNameIsStrong(supp.carrier_name)) {
        const textractStrong = Boolean(textractCarrier) && carrierNameIsStrong(textractSnap.carrier_name);
        if (textractStrong || nameInText(azureCarrier, payeeText)) azureCarrier = null;
      }
      if (azureCarrier) {
        canonical.carrier_name = azureCarrier;
        canonical.filled_from_azure.push(key);
        descriptive_sources[key] = 'azure_prebuilt_check_us';
        if (azureMicr.field_confidence && azureMicr.field_confidence[key] != null) {
          canonical.field_confidence[key] = azureMicr.field_confidence[key];
        }
      } else if (textractCarrier) {
        canonical.carrier_name = textractCarrier;
        descriptive_sources[key] = texLabel;
      } else {
        canonical.carrier_name = null;
        descriptive_sources[key] = 'none';
      }
      continue;
    }
    if (key === 'payee_line') {
      const azurePayee = cleanPayeeLine(supp.payee_line);
      const textractPayee = cleanPayeeLine(textractSnap.payee_line);
      if (azurePayee) {
        // Store only the names on payee_line; the mailing address scanned
        // after them goes to payee_address.
        const split = separatePayeeAddress(azurePayee);
        canonical.payee_line = split.names;
        canonical.payee_address = split.address;
        canonical.payees = splitPayees(azurePayee);
        canonical.filled_from_azure.push(key);
        if (!canonical.filled_from_azure.includes('payees')) canonical.filled_from_azure.push('payees');
        descriptive_sources[key] = 'azure_prebuilt_check_us';
        descriptive_sources.payees = 'azure_prebuilt_check_us';
        if (azureMicr.field_confidence && azureMicr.field_confidence[key] != null) {
          canonical.field_confidence[key] = azureMicr.field_confidence[key];
        }
      } else if (textractPayee) {
        const split = separatePayeeAddress(textractPayee);
        canonical.payee_line = split.names;
        canonical.payee_address = split.address;
        canonical.payees = splitPayees(textractPayee);
        descriptive_sources[key] = texLabel;
      } else {
        canonical.payee_line = null;
        canonical.payee_address = null;
        descriptive_sources[key] = 'none';
      }
      continue;
    }
    if (present(supp[key])) {
      canonical[key] = supp[key];
      canonical.filled_from_azure.push(key);
      descriptive_sources[key] = 'azure_prebuilt_check_us';
      if (azureMicr.field_confidence && azureMicr.field_confidence[key] != null) {
        canonical.field_confidence[key] = azureMicr.field_confidence[key];
      }
    } else {
      descriptive_sources[key] = present(canonical[key]) ? texLabel : 'none';
    }
  }

  if (canonical.filled_from_azure.includes('payees')) {
    descriptive_sources.payees = 'azure_prebuilt_check_us';
  } else if (present(supp.payees) && !canonical.filled_from_azure.includes('payee_line')) {
    const cleanedPayees = (Array.isArray(supp.payees) ? supp.payees : [])
      .map((row) => ({ ...row, name: cleanPayeeLine(row?.name) }))
      .filter((row) => row.name);
    if (cleanedPayees.length) {
      canonical.payees = cleanedPayees;
      canonical.filled_from_azure.push('payees');
      descriptive_sources.payees = 'azure_prebuilt_check_us';
    } else {
      descriptive_sources.payees = present(canonical.payees) ? texLabel : 'none';
    }
  } else {
    descriptive_sources.payees = present(canonical.payees) ? texLabel : 'none';
  }

  if (!present(canonical.written_amount) && present(supp.written_amount)) {
    canonical.written_amount = supp.written_amount;
    canonical.filled_from_azure.push('written_amount');
    descriptive_sources.written_amount = 'azure_prebuilt_check_us';
  } else {
    descriptive_sources.written_amount = present(canonical.written_amount) ? texLabel : 'none';
  }

  // Printed check + claim identifiers stay Textract/deterministic-only.
  descriptive_sources.check_number = present(canonical.check_number) ? texLabel : 'none';
  descriptive_sources.claim_number = present(canonical.claim_number) ? texLabel : 'none';
  descriptive_sources.detected_claim_number = present(canonical.detected_claim_number)
    ? texLabel
    : 'none';

  if (!present(canonical.detected_claim_number) && present(canonical.claim_number)) {
    canonical.detected_claim_number = canonical.claim_number;
    descriptive_sources.detected_claim_number = descriptive_sources.claim_number;
  }

  const comparison = {
    amount: {
      both_present: present(textractSnap.amount) && present(supp.amount),
      differs: amountsDiffer(textractSnap.amount, supp.amount),
    },
    issue_date: {
      both_present: present(textractSnap.issue_date) && present(supp.issue_date),
      differs: datesDiffer(textractSnap.issue_date, supp.issue_date),
    },
    payee_line: {
      both_present: present(textractSnap.payee_line) && present(supp.payee_line),
      differs: namesDiffer(textractSnap.payee_line, supp.payee_line),
    },
    carrier_name: {
      both_present: present(textractSnap.carrier_name) && present(supp.carrier_name),
      differs: namesDiffer(textractSnap.carrier_name, supp.carrier_name),
    },
    bank_name: {
      both_present: present(textractSnap.bank_name) && present(supp.bank_name),
      differs: namesDiffer(textractSnap.bank_name, supp.bank_name),
    },
  };
  if (azureOk) {
    canonical.routing_number = azureMicr.routing_number;
    canonical.account_number = azureMicr.account_number;
    canonical.micr_check_number = azureMicr.micr_check_number;
    canonical.field_confidence.routing_number = azureMicr.field_confidence?.routing_number ?? null;
    canonical.field_confidence.account_number = azureMicr.field_confidence?.account_number ?? null;
    canonical.field_confidence.micr_check_number = azureMicr.field_confidence?.micr_check_number ?? null;
  }

  const printedDigits = present(canonical.check_number) ? digitsOnly(canonical.check_number) : '';
  const micrCheckDigits = present(canonical.micr_check_number) ? digitsOnly(canonical.micr_check_number) : '';
  const printedVsMicr = {
    both_present: Boolean(printedDigits && micrCheckDigits),
    differs: Boolean(printedDigits && micrCheckDigits && printedDigits !== micrCheckDigits),
  };
  comparison.printed_check_vs_micr_check = printedVsMicr;
  canonical.diagnostic.descriptive_comparison = comparison;
  canonical.diagnostic.printed_vs_micr_check = printedVsMicr;

  const micrReview = ['micr_routing_state', 'micr_account_state', 'micr_check_state']
    .some((k) => canonical[k] === 'REVIEW_REQUIRED');
  const micrMissingCritical = azureRan && (
    canonical.micr_routing_state === 'MISSING' || canonical.micr_account_state === 'MISSING'
  );
  const descriptiveReview = Boolean(
    (comparison.amount.both_present && comparison.amount.differs)
    || (comparison.issue_date.both_present && comparison.issue_date.differs)
    || (comparison.payee_line.both_present && comparison.payee_line.differs),
  );
  canonical.needs_manual_review = Boolean(
    textractParsed.needs_manual_review || micrReview || micrMissingCritical || descriptiveReview,
  );

  return canonical;
};

export const extractCheck = async ({
  imageBytes,
  contentType: _contentType,
  secretLoader = async () => null,
  textractSend,
  fetchImpl,
  sleep,
  now,
  log,
  prepareImage,
  prepareOpts,
} = {}) => {
  const tex = imageBytes && imageBytes.length
    ? await runTextract(imageBytes, { textractSend })
    : { blocks: [], lines: [], engine: 'aws_textract', error: 'empty_image' };

  const textractParsed = (tex.blocks && tex.blocks.length)
    ? parseCheckFields(tex.blocks)
    : (tex.lines && tex.lines.length ? parseCheckFields(tex.lines) : {});

  let azure = { ok: false, code: 'azure_not_configured', deleteConfirmed: false };
  let prepared = {
    ok: true,
    bytes: imageBytes,
    transformed: false,
    code: 'passthrough',
    input_bytes: imageBytes?.length || 0,
    output_bytes: imageBytes?.length || 0,
  };
  const transport = typeof fetchImpl === 'function'
    ? fetchImpl
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (typeof secretLoader === 'function' && typeof transport === 'function') {
    const prepare = typeof prepareImage === 'function' ? prepareImage : prepareAzureOcrImage;
    prepared = await prepare(imageBytes, { now, log, ...(prepareOpts || {}) });
    if (!prepared?.ok || !prepared.bytes) {
      azure = {
        ok: false,
        code: prepared?.code || 'azure_image_unusable',
        deleteConfirmed: false,
      };
    } else {
      try {
        azure = await analyzeAzureCheck({
          imageBytes: prepared.bytes,
          secretLoader,
          fetchImpl: transport,
          sleep,
          now,
          log,
        });
      } finally {
        if (
          prepared.transformed
          && prepared.bytes
          && prepared.bytes !== imageBytes
          && Buffer.isBuffer(prepared.bytes)
        ) {
          prepared.bytes.fill(0);
        }
      }
    }
  }

  const azureMicr = azure.ok
    ? normalizeAzureMicr(azure.document, { printedCheckNumber: textractParsed.check_number })
    : emptyAzureMicr();

  const canonical = mergeCheckExtraction({
    textractParsed,
    azureMicr,
    descriptiveEngine: tex.engine,
    azureRan: azure.code !== 'azure_not_configured',
    azureOk: azure.ok,
  });

  return {
    canonical,
    textract_error: tex.error || null,
    azure_error: azure.ok ? null : (azure.code || null),
    azure_delete_confirmed: Boolean(azure.deleteConfirmed),
    logs: redactOcrLog({
      descriptive_engine: canonical.descriptive_engine,
      micr_engine: canonical.micr_engine,
      micr_routing_state: canonical.micr_routing_state,
      micr_account_state: canonical.micr_account_state,
      micr_check_state: canonical.micr_check_state,
      azure_code: azure.code || null,
      azure_image_transformed: Boolean(prepared.transformed),
      azure_image_input_bytes: Number.isFinite(prepared.input_bytes)
        ? prepared.input_bytes
        : (imageBytes?.length || 0),
      azure_image_output_bytes: Number.isFinite(prepared.output_bytes)
        ? prepared.output_bytes
        : null,
    }),
  };
};

export const ocrInProgress = (row, now = Date.now(), windowMs = 60_000) => {
  if (!row || row.ocr_status !== 'processing') return false;
  const t = new Date(row.updated_at).getTime();
  if (!Number.isFinite(t)) return false;
  return (now - t) < windowMs;
};
