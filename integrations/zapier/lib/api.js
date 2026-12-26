/**
 * Where the partner API is, and how every request and answer is handled.
 *
 * BASE_URL is set for each version of the app in Zapier (zapier-platform env:set). Without it the app talks to staging:
 * this is a private test version, and production does not serve alerts yet. Only the two ChecksOps addresses are
 * accepted, so a key is never sent anywhere else.
 */
const STAGING = 'https://psr19uhop4.execute-api.us-east-1.amazonaws.com/staging';
const PRODUCTION = 'https://checksops.com/prep';

const baseUrl = () => {
  const base = process.env.BASE_URL || STAGING;
  if (base !== STAGING && base !== PRODUCTION) throw new Error('BASE_URL is not a ChecksOps address');
  return base;
};

const url = (path) => `${baseUrl()}${path}`;

/** Adds the key to requests to the partner API, and to no others. */
const addKey = (request, z, bundle) => {
  if (String(request.url).startsWith(`${baseUrl()}/partner/v1/`)) {
    request.headers = { ...request.headers, Authorization: `Bearer ${String(bundle.authData.api_key || '').trim()}` };
  }
  return request;
};

/** Turns a refusal into the message people see in Zapier. (Zapier itself waits and retries on 429, before this runs.) */
const readErrors = (response, z) => {
  if (response.status < 400 || response.skipThrowForStatus || response.request?.skipThrowForStatus) return response;
  const { error, message } = response.data || {};
  if (response.status === 401) {
    throw new z.errors.Error('ChecksOps does not know this API key. It may have been turned off or copied incompletely.', 'AuthenticationError', 401);
  }
  throw new z.errors.Error(message || 'ChecksOps could not complete the request. Try again shortly.', error || 'unavailable', response.status);
};

module.exports = { PRODUCTION, STAGING, addKey, baseUrl, readErrors, url };
