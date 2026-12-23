# ChecksOps Partner API, version 1

For developers of a partner system (ClaimTitan first) that files insurance claim checks into ChecksOps for a
company and follows what happens to them.

Status: available on **staging** and **production**. Webhook delivery is switched on in both (since
2026-12-10); the events route always works, with or without a webhook. Build and test against staging
first: each environment has its own keys, checks and signing secrets, and a staging key does not work in
production.

Not switched on yet: alert addresses you set yourself (`/partner/v1/hooks`) and keys that read a whole company.

## What it does

1. Your system files a check for a claim and receives upload addresses for the check images.
2. Your system uploads the front image (and the back, if there is one) straight to storage.
3. Your system submits the check. ChecksOps reads it (carrier, number, amount, payees) and it enters the
   company's normal ChecksOps review, exactly like a check a person uploaded.
4. Your system reads the check or the event list to follow its progress.

A key works for one company. Checks are recorded as filed by the ChecksOps user that the key acts as. A key
sees only the checks it filed, unless ChecksOps has given it company access: then it reads every check of its
own company, and gets events for them. A key never sees another company's checks.

## Base address

| Environment | Base address |
|---|---|
| Staging | `https://psr19uhop4.execute-api.us-east-1.amazonaws.com/staging` |
| Production | `https://checksops.com/prep` |

Every route below is relative to the base address, for example
`https://psr19uhop4.execute-api.us-east-1.amazonaws.com/staging/partner/v1/checks`.

## Authentication

Send the key on every request:

```
Authorization: Bearer cops_<key id>_<secret>
```

- ChecksOps creates the key for a company and shows it once. It cannot be read again. If it is lost, ChecksOps
  revokes it and creates another.
- Keep the key on your servers. Never put it in a browser, a mobile app or a log.
- A missing, malformed, unknown or revoked key is answered `401 invalid_key`, with no further detail.
- A company can have at most 10 active keys.

## Rate limit

120 requests per minute per key. Over the limit the answer is `429 rate_limited` with
`retry_after_seconds` in the body; wait that long before the next request. A request that fails still counts.

## Responses

Every answer is JSON and carries `ok` and `statusCode`, along with `service` and `environment`. A refusal also
carries `error` (a stable code to branch on) and `message` (text for a developer, which may change), and where
it applies `field`, the name of the request field that was refused.

```json
{ "ok": false, "statusCode": 400, "error": "invalid_field", "message": "external_claim_id is required (1 to 200 characters)", "field": "external_claim_id" }
```

## The check object

Every route that returns a check returns this shape.

| Field | Meaning |
|---|---|
| `id` | The ChecksOps id of the check. Use it in the routes below. |
| `external_claim_id` | Your claim id, as you sent it. `null` on a check your key did not file. |
| `external_reference` | Your optional reference, as you sent it, or `null`. |
| `status` | Where the check is in ChecksOps. Starts as `uploaded`. Treat values you do not know as "in progress"; more may be added. |
| `stage` | The ChecksOps workflow stage. Starts as `review`. |
| `read_status` | `pending` until the check is submitted, then `completed` when it was read or `failed` when it could not be. |
| `carrier_name`, `check_number`, `amount`, `issue_date`, `payee_line` | What was read from the check. `null` until it is read. `amount` is in dollars. |
| `is_multi_payee` | `true` when the check names more than one payee. |
| `claim_number_on_check` | The claim number printed on the check, when one was read. |
| `deposited_at` | When the check was deposited, or `null`. |
| `created_at`, `updated_at` | Timestamps (ISO 8601, UTC). |

## Routes

### Test the key: `GET /partner/v1/me`

Says which company the key works for. Use it to check a key when a customer connects, and show `company.name`
so they can see that they connected the right one. It counts against the rate limit like any other request.

Answer, `200`:

```json
{ "ok": true, "statusCode": 200, "connection": { "id": "…", "partner": "zapier", "reads": "company" }, "company": { "id": "…", "name": "Example Adjusting" } }
```

`connection.reads` is `company` when the key reads every check of the company, and `filed` when it reads only the
checks it filed. `company.name` is `null` when the name could not be read; the key still works. A bad key is answered
`401 invalid_key`.

### File a check: `POST /partner/v1/checks`

Headers: `Authorization`, `Content-Type: application/json`, and `Idempotency-Key` (1 to 200 characters, one
new value per check you file; a UUID is a good choice).

Body:

| Field | Required | Meaning |
|---|---|---|
| `external_claim_id` | yes | Your id for the claim, 1 to 200 characters. |
| `external_reference` | no | Any reference of yours for this check, at most 200 characters. |
| `front` | yes | `{ "content_type": "...", "size": <bytes> }` for the front image. |
| `back` | no | The same for the back image. |

Accepted `content_type` values: `image/jpeg`, `image/png`, `image/webp`, `image/heic`, `image/heif`,
`application/pdf`. `size` is the exact size of the file in bytes, at most 26,214,400 (25 MB).

```bash
curl -X POST "$BASE/partner/v1/checks" \
  -H "Authorization: Bearer $CHECKSOPS_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: 7f1c1e0e-5a53-4d0b-9a55-2f6f3c0f8a11" \
  -d '{"external_claim_id":"CT-10492","front":{"content_type":"image/jpeg","size":482113}}'
```

Answer, `201`:

```json
{
  "ok": true,
  "statusCode": 201,
  "replayed": false,
  "check": { "id": "0b8f6c1e-…", "external_claim_id": "CT-10492", "status": "uploaded", "stage": "review", "read_status": "pending", "amount": null },
  "uploads": {
    "front": { "method": "PUT", "url": "https://…", "headers": { "content-type": "image/jpeg" }, "size": 482113, "expires_in_seconds": 900 }
  }
}
```

`uploads.back` is present when you sent `back`.

**Repeating a request.** Sending the same `Idempotency-Key` with the same body again files nothing new: the
answer is `200` with `"replayed": true` and the same check, with fresh upload addresses while the check is
still waiting for its images. Use this to retry safely after a timeout. The same key with a different body is
refused with `409 idempotency_key_reused`.

### Upload the images

For each entry in `uploads`, send the file with the given method, address and headers:

```bash
curl -X PUT "<uploads.front.url>" -H "content-type: image/jpeg" --data-binary @front.jpg
```

- Send exactly the `content-type` header given and a body of exactly `size` bytes; storage refuses anything else.
- Do not send the `Authorization` header to the upload address.
- The address expires after 15 minutes. If it has, repeat the file request with the same `Idempotency-Key`
  to get a new one.

### Submit the check: `POST /partner/v1/checks/{id}/submit`

Call this after the uploads have finished. No body. ChecksOps reads the check.

Answer, `200`:

```json
{ "ok": true, "statusCode": 200, "already_submitted": false, "read": "completed", "check": { "id": "0b8f6c1e-…", "read_status": "completed", "carrier_name": "…", "amount": 12450.00 } }
```

`read` is one of:

| Value | Meaning |
|---|---|
| `completed` | The check was read; its fields are filled in. |
| `processing` | Reading is taking longer than the request allows (about 18 seconds). Read the check or the events again shortly. |
| `not_read` | The check could not be read automatically. It stays in the company's review queue, where a person can complete it. |

Submitting a check that was already submitted is safe: the answer is `200` with `"already_submitted": true`.
If an image has not arrived, the answer is `409 images_missing` with `missing` listing `front`, `back` or both.

### Read one check: `GET /partner/v1/checks/{id}`

Answers `{ "ok": true, "check": { … } }`, or `404 check_not_found` when this key can read no
check with that id.

### List checks: `GET /partner/v1/checks`

Query: `external_claim_id` (optional, only that claim's checks) and `limit` (1 to 100, default 50). Newest
first. Answers `{ "ok": true, "checks": [ … ] }`.

A key with company access gets the company's newest checks. It can also send `claim_number` (the number printed
on the check) instead of `external_claim_id`; any other key is answered `403 company_access_required` for it.
`external_claim_id` only ever finds checks your key filed.

### List events: `GET /partner/v1/events`

The record of what happened to the checks this key filed, in order.

Query: `after` (a sequence number; only later events are returned) and `limit` (1 to 200, default 50).

```json
{
  "ok": true,
  "statusCode": 200,
  "events": [
    { "id": "…", "sequence": 41, "type": "check.created", "created_at": "2026-12-09T14:02:11Z", "delivery_status": "…", "payload": { "type": "check.created", "check": { "id": "0b8f6c1e-…" } } }
  ],
  "last_sequence": 41
}
```

Event types:

| Type | When |
|---|---|
| `check.created` | A check was filed. |
| `check.read` | The check was read; `payload.check` carries the fields. |
| `check.read_failed` | The check could not be read automatically. |
| `check.status_changed` | The check's `status` changed; `payload.previous_status` is the earlier value. |

**To follow checks:** store `last_sequence` from each answer and pass it as `after` on the next request. When
an answer has fewer events than `limit`, you are up to date; poll again later (once a minute is plenty). Each
event has a unique `id`; an event is never changed after it is written. `delivery_status` concerns webhook
delivery and can be ignored if you have not given us a webhook address.

### Turn an alert on: `POST /partner/v1/hooks`

Asks for one event type to be sent to one address of yours, for example one Zapier automation. A key can have 50
active addresses.

| Field | Required | Meaning |
|---|---|---|
| `url` | yes | An `https://` address, at most 2000 characters, without a username or password. |
| `event_type` | yes | `check.created`, `check.read`, `check.read_failed` or `check.status_changed`. |

Answer, `201`:

```json
{ "ok": true, "statusCode": 201, "hook": { "id": "5d0c…", "event_type": "check.read" } }
```

Asking again with the same address and event type answers the same `id`. Each alert is the request described
under Webhooks below, signed the same way. Only events after the address was added are sent. If your address
answers `410`, the alert is turned off.

### Turn an alert off: `DELETE /partner/v1/hooks/{id}`

Answers `{ "ok": true, "hook": { "id": "5d0c…", "removed": true } }`. Alerts still waiting for that address are
dropped. Turning it off again is fine. `404 hook_not_found` when this key has no such alert.

## Webhooks (on in staging and production)

Webhook delivery runs in staging and in production: events are sent about once a minute. To receive
webhooks, give us one `https://` address for each key (a staging address for your staging key, a
production address for your production key); we set it and give you that key's signing secret. Without an
address nothing is sent and the events route is the only record.

When a connection has a webhook address (an `https://` address you give us; we set it on your key), each
event is sent to it as one request:

```http
POST <your webhook address>
Content-Type: application/json
User-Agent: ChecksOps-Webhooks/1
ChecksOps-Signature: t=1796817600,v1=5f2b…
ChecksOps-Event-Id: 6c1d5a0e-…
ChecksOps-Event-Type: check.read
ChecksOps-Delivery-Attempt: 1

{"id":"6c1d5a0e-…","sequence":42,"type":"check.read","created_at":"2026-12-09T15:04:05.000Z","payload":{…}}
```

The body is the event exactly as `GET /partner/v1/events` lists it, without `delivery_status`.

**Answer with any 2xx status within 8 seconds** to accept the event. Anything else (another status, a
redirect, a timeout, a connection error) counts as not delivered, and the event is sent again after 1, 5 and
30 minutes, then 2, 6, 12 and 24 hours: 8 attempts in all. After that it is marked failed and is not sent
again; it stays in the events route. Redirects are not followed.

**Verify the signature.** With your key we give you a webhook signing secret (it starts with `whsec_`).
`ChecksOps-Signature` carries `t`, the time of sending in Unix seconds, and `v1`, the hex HMAC-SHA256 of
`<t>.<raw request body>` keyed with that secret. Compute it over the body bytes as received, compare in
constant time, and refuse a request whose `t` is more than five minutes from your clock.

```js
const [t, v1] = header.split(',').map((part) => part.split('=')[1]);
const expected = crypto.createHmac('sha256', signingSecret).update(`${t}.${rawBody}`).digest('hex');
const ok = v1.length === expected.length && crypto.timingSafeEqual(Buffer.from(v1), Buffer.from(expected));
```

**Expect repeats and reordering.** An event can arrive more than once (use `id` to ignore one you have
already handled) and a retried event can arrive after a later one (use `sequence` for the order). The events
route remains the complete record: after an outage, read it from your last `sequence`.

**Your address must be reachable from the public internet.** A host that resolves to a private, loopback or
link-local address is refused, and the address must not carry a username or password.

## Errors

| HTTP | `error` | Meaning | What to do |
|---|---|---|---|
| 400 | `invalid_json` | The body is not a JSON object. | Fix the request. |
| 400 | `invalid_idempotency_key` | The `Idempotency-Key` header is missing or too long. | Fix the request. |
| 400 | `invalid_field` | A field was refused; see `field`. | Fix the request. |
| 401 | `invalid_key` | The key is missing, malformed, unknown or revoked. | Check the header; ask ChecksOps for a new key. |
| 403 | `connection_suspended` | The ChecksOps user the key acts as is no longer a member of the company. | Contact ChecksOps. |
| 403 | `company_access_required` | `claim_number` needs a key with company access. | Use `external_claim_id`, or ask ChecksOps. |
| 403 | `not_authorized` | The key may not do this for the company. | Contact ChecksOps. |
| 404 | `not_found` | No such route. | Check the address. |
| 404 | `check_not_found` | This key can read no check with that id. | Check the id. |
| 404 | `hook_not_found` | This key has no alert with that id. | Nothing to turn off. |
| 405 | `method_not_allowed` | The route does not take that method. | Check the method. |
| 409 | `idempotency_key_reused` | The `Idempotency-Key` was used for a different request. | Use a new key for a new check. |
| 409 | `images_missing` | Submit was called before the uploads finished; see `missing`. | Upload, then submit again. |
| 409 | `too_many_hooks` | The key has 50 active alert addresses. | Turn one off first. |
| 409 | `conflict` | The request conflicts with one already made. | Read the check; do not retry unchanged. |
| 413 | `file_too_large` | An image is over 25 MB; see `max_bytes`. | Send a smaller file. |
| 415 | `unsupported_type` | The `content_type` is not accepted. | Send one of the accepted types. |
| 429 | `rate_limited` | Over 120 requests in the minute. | Wait `retry_after_seconds`. |
| 503 | `uploads_unavailable` | Check uploads are switched off in this environment. | Retry later; contact ChecksOps if it lasts. |
| 503 | `not_filed` | The check could not be filed. Nothing was saved. | Retry with the same `Idempotency-Key`. |
| 503 | `hooks_unavailable` | Alert addresses are switched off in this environment. | Contact ChecksOps. |
| 503 | `unavailable` | A temporary failure. | Safe to retry; for filing, use the same `Idempotency-Key`. |

## A complete example

```bash
BASE="https://psr19uhop4.execute-api.us-east-1.amazonaws.com/staging"

# 1. File the check.
curl -X POST "$BASE/partner/v1/checks" \
  -H "Authorization: Bearer $CHECKSOPS_KEY" -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(uuidgen)" \
  -d "{\"external_claim_id\":\"CT-10492\",\"front\":{\"content_type\":\"image/jpeg\",\"size\":$(wc -c < front.jpg)}}"

# 2. Upload the front image to uploads.front.url from the answer.
curl -X PUT "$UPLOAD_URL" -H "content-type: image/jpeg" --data-binary @front.jpg

# 3. Submit the check (id from the answer to step 1).
curl -X POST "$BASE/partner/v1/checks/$CHECK_ID/submit" -H "Authorization: Bearer $CHECKSOPS_KEY"

# 4. Follow it.
curl "$BASE/partner/v1/events?after=0" -H "Authorization: Bearer $CHECKSOPS_KEY"
```

## Not in version 1

- Changing or deleting a check, or attaching other documents to it.
- Reading checks that were not filed with the key, without company access.
