/**
 * ChecksOps for Zapier: the app a person connects in Zapier with a ChecksOps API key. It calls the partner API only
 * (docs/PARTNER_API.md) and only reads: it cannot send money, approve a payment or change a check or bank details.
 */
const { version, dependencies } = require('./package.json');
const authentication = require('./authentication');
const { addKey, readErrors } = require('./lib/api');
const checkStatusChanged = require('./triggers/check_status_changed');

module.exports = {
  version,
  platformVersion: dependencies['zapier-platform-core'],
  authentication,
  beforeRequest: [addKey],
  afterResponse: [readErrors],
  triggers: { [checkStatusChanged.key]: checkStatusChanged },
};
