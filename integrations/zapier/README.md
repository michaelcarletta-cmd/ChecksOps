# ChecksOps for Zapier

The app people see inside Zapier. Version 0.1.0 is a private test version that talks to **staging**.

It has one trigger, **Check Status Changed**, and a key test. It only reads. It uses the partner API
(`docs/PARTNER_API.md`): `GET /me`, `GET /checks`, `POST /hooks` and `DELETE /hooks/{id}`.

## The key

Tenant Management, Integrations, Partner API: create a key with "Can see all of this company's checks" ticked.
The app refuses any other key, because Zapier would never hear about a check.

## Good to know

- ChecksOps sends alerts about once a minute, and tries again when Zapier does not answer. The same alert can
  therefore arrive twice; `id` is the same both times.
- Zapier does not check the `ChecksOps-Signature` header, because it does not have the signing secret. What protects
  an alert address is that Zapier makes it long, random and private to one Zap.

## Uploading it to Zapier

Not done yet. It needs a Zapier account:

```bash
cd integrations/zapier
npm ci
npx zapier-platform-cli@19.4.0 login
npx zapier-platform-cli@19.4.0 register "ChecksOps"   # once; writes .zapierapprc
npx zapier-platform-cli@19.4.0 push
```

Before a version is used with production, set its address: `env:set <version> BASE_URL=https://checksops.com/prep`.
Production does not serve alerts yet (SQL 209).

## Tests

`aws/tests/zapier-app.test.mjs` runs the app against the partner API's own code. The PostgreSQL test
`aws/tests/partner-api-company-hooks-pg.test.mjs` follows one alert from a Zap being turned on to turned off.
