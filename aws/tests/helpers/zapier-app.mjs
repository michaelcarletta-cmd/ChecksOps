/**
 * Runs integrations/zapier without Zapier's packages: a small stand-in for the `z` object that applies the app's own
 * beforeRequest and afterResponse and hands each request to `send` ({ method, path, headers, query, body }).
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
export const app = require('../../../integrations/zapier/index.js');
export const api = require('../../../integrations/zapier/lib/api.js');

class ZapierError extends Error {
  constructor(message, code, status) { super(message); this.name = 'AppError'; this.code = code; this.status = status; }
}

export const zapier = (apiKey, send) => {
  const bundle = { authData: { api_key: apiKey } };
  const z = { errors: { Error: ZapierError } };
  z.request = async (options) => {
    let request = { method: 'GET', headers: {}, ...options };
    for (const before of app.beforeRequest) request = await before(request, z, bundle);
    if (!request.url.startsWith(`${api.baseUrl()}/`)) throw new Error(`request to another host: ${request.url}`);
    const data = await send({
      method: request.method,
      path: request.url.slice(api.baseUrl().length),
      headers: request.headers,
      query: request.params && Object.fromEntries(Object.entries(request.params).map(([k, v]) => [k, String(v)])),
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
    });
    let response = { status: data.statusCode, data, request, skipThrowForStatus: request.skipThrowForStatus };
    for (const after of app.afterResponse) response = await after(response, z, bundle);
    return response;
  };
  return { z, bundle: (extra = {}) => ({ ...bundle, ...extra }) };
};
