const { url } = require('./lib/api');

/** Checks the key and names the company it works for, so people see that they connected the right one. */
const test = async (z) => {
  const { data } = await z.request({ url: url('/partner/v1/me') });
  if (data.connection?.reads !== 'company') {
    // Such a key only hears about checks it filed itself, and Zapier files none: the Zap would never run.
    throw new z.errors.Error(
      'This key only sees the checks it files. Create a key with "Can see all of this company\'s checks" ticked and use that one.',
      'AuthenticationError',
      403,
    );
  }
  return { company_id: data.company.id, company_name: data.company.name || 'ChecksOps' };
};

module.exports = {
  type: 'custom',
  fields: [
    {
      key: 'api_key',
      label: 'ChecksOps API key',
      type: 'password',
      required: true,
      helpText: 'Starts with `cops_`. ChecksOps shows it once, when the key is created.',
    },
  ],
  test,
  connectionLabel: '{{company_name}}',
};
