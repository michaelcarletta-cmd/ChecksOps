const { url } = require('../lib/api');
const { checkFields, checkOutputFields, statusName } = require('../lib/check');

const EVENT_TYPE = 'check.status_changed';

/** A Zap was turned on: ask ChecksOps to send this event to the address Zapier made for it. */
const performSubscribe = async (z, bundle) => {
  const { data } = await z.request({
    url: url('/partner/v1/hooks'),
    method: 'POST',
    body: { url: bundle.targetUrl, event_type: EVENT_TYPE },
  });
  return { id: data.hook.id };
};

/** A Zap was turned off. An alert ChecksOps no longer has is already off. */
const performUnsubscribe = async (z, bundle) => {
  const response = await z.request({
    url: url(`/partner/v1/hooks/${encodeURIComponent(bundle.subscribeData.id)}`),
    method: 'DELETE',
    skipThrowForStatus: true,
  });
  if (response.status >= 400 && response.data?.error !== 'hook_not_found') {
    throw new z.errors.Error(response.data?.message || 'ChecksOps could not turn the alert off.', response.data?.error || 'unavailable', response.status);
  }
  return { id: bundle.subscribeData.id };
};

/** One alert, as aws/functions/api/partner-webhook-sender.mjs sends it. */
const perform = (z, bundle) => {
  const event = bundle.cleanedRequest || {};
  const check = event.payload?.check;
  if (event.type !== EVENT_TYPE || !event.id || !check?.id) return [];
  const previous = event.payload.previous_status ?? null;
  return [{ id: event.id, changed_at: event.created_at, previous_status: previous, previous_status_name: statusName(previous), ...checkFields(check) }];
};

/** Real checks to set a Zap up with. They have not just changed, so there is no earlier status to show. */
const performList = async (z) => {
  const { data } = await z.request({ url: url('/partner/v1/checks'), params: { limit: 3 } });
  return data.checks.map((check) => ({ id: check.id, changed_at: check.updated_at, previous_status: null, previous_status_name: null, ...checkFields(check) }));
};

module.exports = {
  key: 'check_status_changed',
  noun: 'Check',
  display: {
    label: 'Check Status Changed',
    description: "Triggers when a check's status changes in ChecksOps.",
  },
  operation: {
    type: 'hook',
    performSubscribe,
    performUnsubscribe,
    perform,
    performList,
    sample: {
      id: '6c1d5a0e-1111-4111-8111-111111111111',
      changed_at: '2026-12-09T15:04:05.000Z',
      previous_status: 'uploaded',
      previous_status_name: 'Uploaded',
      check_id: '0b8f6c1e-1111-4111-8111-111111111111',
      status: 'endorsements_in_progress',
      status_name: 'Endorsements in progress',
      stage: 'endorsing',
      read_status: 'completed',
      claim_number: 'CLM-10492',
      carrier_name: 'Example Insurance',
      check_number: '100245',
      amount: 12450,
      issue_date: '2026-12-01',
      payee_line: 'Jane Example and Example Adjusting',
      is_multi_payee: true,
      deposited_at: null,
      check_created_at: '2026-12-08T14:02:11.000Z',
    },
    outputFields: [
      { key: 'id', label: 'Event ID' },
      { key: 'changed_at', label: 'Changed At', type: 'datetime' },
      { key: 'previous_status', label: 'Previous Status' },
      { key: 'previous_status_name', label: 'Previous Status (Plain Words)' },
      ...checkOutputFields,
    ],
  },
};
