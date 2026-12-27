// Where plain spacing is not enough. The deposit names are the ones ChecksOps shows (prettifyStatus in
// src/features/check-command/status.ts).
const STATUS_NAMES = {
  approved_for_deposit: 'Ready for deposit',
  ready_for_deposit: 'Ready for deposit',
  ready: 'Ready for deposit',
  released: 'Deposited',
  ocr_complete: 'Check read',
};

/** A status for people to read: endorsements_in_progress is "Endorsements in progress". A new status still reads well. */
const statusName = (status) => {
  if (!status) return null;
  if (Object.hasOwn(STATUS_NAMES, status)) return STATUS_NAMES[status];
  const words = status.replace(/_/g, ' ');
  return words[0].toUpperCase() + words.slice(1);
};

/**
 * A check as a Zap sees it. Every field is named here, so nothing the API might add later reaches Zapier unnoticed. The
 * partner API carries no bank account numbers and no check images.
 */
const CHECK_FIELDS = [
  { key: 'check_id', from: 'id', label: 'Check ID' },
  { key: 'status', from: 'status', label: 'Status' },
  { key: 'status_name', from: 'status', label: 'Status (Plain Words)', as: statusName },
  { key: 'stage', from: 'stage', label: 'Stage' },
  { key: 'read_status', from: 'read_status', label: 'Read Status' },
  { key: 'claim_number', from: 'claim_number_on_check', label: 'Claim Number' },
  { key: 'carrier_name', from: 'carrier_name', label: 'Carrier' },
  { key: 'check_number', from: 'check_number', label: 'Check Number' },
  { key: 'amount', from: 'amount', label: 'Amount', type: 'number' },
  { key: 'issue_date', from: 'issue_date', label: 'Issue Date' },
  { key: 'payee_line', from: 'payee_line', label: 'Payees' },
  { key: 'is_multi_payee', from: 'is_multi_payee', label: 'More Than One Payee', type: 'boolean' },
  { key: 'deposited_at', from: 'deposited_at', label: 'Deposited At', type: 'datetime' },
  { key: 'check_created_at', from: 'created_at', label: 'Check Added At', type: 'datetime' },
];

const checkFields = (check) => Object.fromEntries(CHECK_FIELDS.map(({ key, from, as = (value) => value }) => [key, as(check[from] ?? null)]));

const checkOutputFields = CHECK_FIELDS.map(({ key, label, type }) => ({ key, label, ...(type ? { type } : {}) }));

module.exports = { CHECK_FIELDS, checkFields, checkOutputFields, statusName };
