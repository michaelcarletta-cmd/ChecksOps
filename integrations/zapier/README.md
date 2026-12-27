# ChecksOps for Zapier

The app people see inside Zapier. Version 1.0.0 is a private test version that talks to **staging**.
It is 1.0.0 because Zapier takes versions in order and only 1.0.0 needs no earlier one; the next is 1.0.1, then 1.0.2
or 1.1.0 (docs.zapier.com, "Pushing unlabelled semantic versions must be sequential").

It has one trigger, **Check Status Changed**, and a key test. It only reads. It uses the partner API
(`docs/PARTNER_API.md`): `GET /me`, `GET /checks`, `POST /hooks` and `DELETE /hooks/{id}`.

## The key

Tenant Management, Integrations, Partner API: create a key with "Can see all of this company's checks" ticked.
The app refuses any other key, because Zapier would never hear about a check.

## Good to know

- `status` and `previous_status` are ChecksOps's own codes, for filters. `status_name` and `previous_status_name` say the
  same in plain words, for emails and messages.
- ChecksOps sends alerts about once a minute, and tries again when Zapier does not answer. The same alert can
  therefore arrive twice; `id` is the same both times.
- Zapier does not check the `ChecksOps-Signature` header, because it does not have the signing secret. What protects
  an alert address is that Zapier makes it long, random and private to one Zap.

## Uploading it to Zapier

Run the GitHub workflow **Zapier app (check or upload)** (`.github/workflows/zapier-upload.yml`) from `main`:

- `check` only reads: is the app in the Zapier account, and which versions does it have.
- `upload` needs the approved commit. It creates the app the first time, as private, and uploads the version in
  `package.json`. It refuses a published app or a version that is no longer private, and it never makes the app public.

It needs one repository secret, `ZAPIER_DEPLOY_KEY`: a deploy key made in the Zapier developer platform by the
account that owns the app. Anyone with that key can change the app, so keep it only there.

Before a version is used with production, set its address: `env:set <version> BASE_URL=https://checksops.com/prep`.
Production does not serve alerts yet (SQL 209).

## Tests

`aws/tests/zapier-app.test.mjs` runs the app against the partner API's own code. The PostgreSQL test
`aws/tests/partner-api-company-hooks-pg.test.mjs` follows one alert from a Zap being turned on to turned off.
