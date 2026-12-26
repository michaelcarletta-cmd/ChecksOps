# Modern Treasury beside Moov

Owner, 2026-12-22: "I do not want to replace Moov yet". Owner, 2026-12-23: "Keep going with modern treasury but no
deployment. We should just be able to plug modern into everything moov does so it's a simple replace". Moov stays the
only live payment provider.

## How it plugs in

Every Moov call goes through `moovFetch`, which already takes a replaceable `fetchImpl`.
`aws/functions/api/providers/modern-treasury/moov-adapter.mjs` is that `fetchImpl`: ChecksOps asks in Moov's format,
Modern Treasury does the job, and the answer comes back in Moov's format. The existing payment code does not change.

It is test mode only and not connected to anything: no route, job or screen imports it, and there is no production switch.

| What Moov does | Through the adapter |
|---|---|
| Balance; send to stakeholders (standard, next day, same day); partners and vendors; payroll | Built. ChecksOps' own send code runs on it in tests |
| Add funds from the bank; transfer to bank | Built. ChecksOps' own code runs on it in tests |
| Payment updates, bounced payments with return codes | Built |
| Create a payee; add, read and remove a bank; verify it with two deposit amounts | Built |
| Open the company's wallet | Built; needs an approved business first |
| Company sign-up: business, people, documents, monthly volume, terms, review result | Built. ChecksOps' own sign-up code runs on it in tests. Cannot finish until the questions below are on the screen |
| Payee terms, identity checks, review result, disconnect | Built. ChecksOps' own payee code runs on it in tests. A person can finish; a business payee waits for the same missing answers as a company |
| Linking a bank by login | Not built |
| Invoices: create, send, resend, sync, cancel, delete, recover | Built. ChecksOps' own invoice code runs on it in tests. An invoice needs a due date |
| ChecksOps' monthly fee and the $1 bank check | Built. ChecksOps' own fee code runs on it in tests |
| Fee plans | None there. Modern Treasury bills ChecksOps, not its companies, so the list is empty |
| Automatic sweeps: settings, history and the daily run | Built. ChecksOps' own sweep code runs on it in tests. Cannot be turned on until a daily job runs it |
| Platform Finance screens and wallet history | Built, read only. ChecksOps' own code runs on it in tests |
| Older staging-only calls: onboarding invites, transfer schedules, listing uploaded files or all accounts | Not built |

A job that is not built answers `not_supported_by_modern_treasury`. It is never skipped quietly.

## What cannot be identical

- **Short balance.** Moov can pull the shortfall from the company's bank straight to the recipient. Modern Treasury
  cannot, so a send the balance does not cover is refused before any part goes out (use `bankPulls: false` for sends
  and payroll). The screen needs its own wording: today it would say the bank is not verified.
- **Bank verification.** Two small deposit amounts, not Moov's 4-digit code. The screens need a second box.

## Company sign-up

Modern Treasury keeps a company as a draft while ChecksOps saves it piece by piece. It goes for review once, by itself,
when nothing on this list is missing; after that the details are locked, as at Moov. The adapter's list of what is
missing comes back as each capability's `requirements`.

ChecksOps does not ask for these today. Until a screen does, a company stays a draft:

- the date the business was formed;
- what the company will use payments for;
- a proof of address document (a new document choice, `proof_of_address`);
- Modern Treasury's own terms. Agreeing to Moov's terms is never counted (`termsShown` is off by default);
- an industry from Modern Treasury's kind of list (NAICS codes). The seven offered are a starting list to confirm;
- an exact monthly amount, for a company that picks "over $5 million".

"Unincorporated association" has no match there and is refused. The review result arrives by webhook;
see "Update listener".

The missing-answer list is ours, from their guide. Their program for ChecksOps may ask for more or less.

## Payees: a choice to make

Through Moov, every payee accepts terms and gives an SSN or EIN. The adapter does the same, so nothing is less checked
than today. Modern Treasury does not appear to require it: its terms page says people who are only paid do not accept
its terms, and its onboarding page requires checks for account holders (read 2026-12-23).

- **Keep the check:** same safety as today. Payees must be shown Modern Treasury's terms, and business payees need the
  extra answers above.
- **Drop it:** payees give only their bank, and ChecksOps stops collecting their SSNs. Nobody then checks who the payee
  is. This needs a change to the pay-setup page and its database rules, and a yes from Modern Treasury and the lawyer.

Two things to know while the check stays:

- The pay-setup page asks for Moov's 4-digit code. Modern Treasury needs two deposit amounts, so the page needs a second box.
- Once a payee is sent for review the details are locked. Sending the same name, birth date and address again is accepted,
  but a corrected SSN cannot be noticed or applied: Modern Treasury does not give the SSN back to compare.

## One record per SSN or EIN

Modern Treasury does not allow the same SSN or EIN on two records (their release note of 2026-04-10). Moov is not known
to refuse this today. ChecksOps makes a separate payee record for each company that pays someone, so:

- a contractor paid by two companies is refused at the second one (the same case was refused in run 51576151349);
- so would a company owner who is also set up as a payee.

A refusal is now named on the screen ("Check: Social Security number", or "EIN"). The full sentence, that the number may
already be in use, is in the plug's answer but the screens do not show it yet. **The two-companies case is not solved.** If payees need no
check, dropping it removes most of the problem. If they do, records would have to be shared between companies, which is a
bigger change and a privacy question. Ask Modern Treasury first.

SSNs and EINs are changed through their own request (`/api/identifications`), as their guide says.

## Invoices and monthly fees

- **Due date.** Optional on ChecksOps' invoice form, required at Modern Treasury. Without one the invoice is refused with
  "Add a due date"; none is made up. The form should require it before a switch.
- **Paying online** pulls the money from the customer's bank. Their guide says the company's account must have ACH debits
  turned on for that, so ask Modern Treasury.
- **Emails.** Modern Treasury is asked to email the customer when an invoice is sent, as Moov does. Its page, sender name
  and wording are theirs; not seen yet.
- **Canceling.** An invoice with money paid or on its way cannot be canceled. ChecksOps' cancel button still marks its own
  copy canceled when the provider says no, and later syncs skip canceled invoices. It does the same with Moov today.
- **Monthly fee.** Pulled from the company's own bank into one ChecksOps account (`platformWalletId`) and nowhere else.
  Before real use, the fee destination pinned in `tenant-collection-v2.mjs` (a Moov account) must be replaced.
- An unclear answer to a fee pull is held as "reconciliation required", and the same month always uses the same key.

## Automatic sweeps

Moov runs sweeps itself. Modern Treasury's guide describes its sweep rules only as something set up by hand in its
dashboard, and does not say an outside bank can be used (read 2026-12-23). So ChecksOps does the sweep.

- The settings are saved on the wallet's own account at Modern Treasury. No new database table.
- `runDailySweep` handles one wallet for one day: the extra goes to the company's bank, a shortfall comes from it.
- **A daily job must call it**, and it is a money job, so it needs its own approval. Until then `sweepsRun` stays off, a
  sweep cannot be turned on, and the screen shows it as off.
- Safety: one payment per wallet per day; nothing while the last one is unfinished; money still held counts as arrived;
  a pull the bank sent back is not tried again until the settings are saved again; trust wallets never sweep.
- Next day and same day only. Moov's instant speeds are not offered.

## Platform Finance

`platformWalletId` is ChecksOps' own account. Its balance and recent lines show on the owner's screens. Modern Treasury
gives no balance per line, so each line's balance is worked back from today's. The provider cost rates on the profit
screen are Moov's and need Modern Treasury's prices before a switch. An outside bank cannot be linked to it here.

## Not proven yet

Proven in the real Sandbox on 2026-12-23 (run 51436218697): opening an account, finding it by tag, a deposit, and a
payout. Same day (run 51486114220), through the plug: bank verification, a repeated request paid once, and
wallet-to-wallet (`book`) payments. On 2026-12-24
(run 51576151349), check `signup`: company sign-up through to its wallet, payees approved, waiting, denied and paused, a
second payee with the same SSN refused, and invoices drafted once, sent, given a pay link and canceled.

The same day (run 51622802119), check `money`: the monthly fee taken once, a sweep to the bank, a sweep from the bank, a
pull the bank sent back (R01) that was not tried again, and wallet history that adds up. Everything else is tested against a pretend Modern Treasury only. Still without
a Sandbox check: the invoice emails, the pay page and a customer's payment, and a fee the bank sends back.

In the Sandbox companies and people are approved by themselves; a birth date of 1900-01-01 keeps a person waiting (their
"Simulate Onboarding" guide, read 2026-12-23). So the check proves our steps, not how strict their real review is. Their
guide also says an uploaded file must be 10 KB to 15 MB, so a very small proof of address may be refused.

The checks run by hand from `staging-modern-treasury-practice-payment.yml`. It uses test money and deploys nothing.

Full account numbers are hidden from ChecksOps by a privacy setting at Modern Treasury (only the last four come back), so
the number for CheckAlt must be copied from their dashboard by hand unless that setting is changed.

## Repeated payments

Modern Treasury remembers a request's key for 24 hours only (their "Idempotent requests" page, read 2026-12-23). Later,
the same request could pay again. So before every payment the adapter looks for one already made with the same ChecksOps
row id (`external_id`), and returns that one. If it finds a different payment, or more than one, it pays nothing and
reports the result as unknown. Two copies sent at the same moment are still stopped by the key.
In the Sandbox (run 51486114220) Modern Treasury itself also refused, with a 409, a second payment with the same
`external_id` under a new key. Seen once, seconds after the first; their rule for it was not found in their pages.

## Name tags

Every saved company account, wallet, bank, payee and payment already has a `provider` column. The code now asks one place
for that word (`providers/payment-provider.mjs`) instead of typing "moov".

- The answer is "moov" unless Modern Treasury is plugged in, and nothing in the app plugs it in. The tag follows the plug.
- "Which wallet, bank or payee do I use?" checks the tag. Four lookups did not check it before and now do: a payee's
  bank, a payee with the same email, the fee bank, and a bank found by its last four digits.
- "Was this already paid?" never checks the tag, or a company that changes provider could pay twice. A test holds this.
- A request whose tag and provider do not match is stopped before it leaves (`wrong_payment_provider`).

**Still to do in the database, before Modern Treasury can be used.** These functions have "moov" typed inside them:

- payment updates (SQL 109, replaced by 164) and the catch-up writes (SQL 146): an update for a payment tagged Modern
  Treasury would not find it;
- payee setup (SQL 113, 138), and a partner's payment account (SQL 203).

These tables hold a provider's ids and have no tag: sign-up answers, their people and documents, invoices and invoice
customers, the fee destination, disbursement batches and their parts, funding requests and automatic top-ups.

**Before this code is merged**, it needs a release plan: it changes 20 files the live API runs, and the release records
list the exact accepted version of each. Once merged, the next full API rebuild would carry it live.

**Before this code is deployed**, check (read only) that every live row in the tables the four lookups read says "moov".
A row with anything else would no longer be found.

## Update listener

`webhook-receiver.mjs` takes Modern Treasury's messages and records what changed. It never moves money. **It is off and not
connected**: no route calls it, and it answers 404 unless `AWS_MODERN_TREASURY_WEBHOOK_ENABLED` and the Sandbox switch are
both on (staging only).

- A wrong signature is refused. The message is only a hint: the record is read back from Modern Treasury first.
- Sends and added funds: completed, failed, canceled, or sent back with the bank's code. Written by the function the Moov
  listener uses (SQL 109), so a repeat changes nothing and a payment never goes backwards. No new database change.
- Companies: approved, denied or paused, with what they may do.
- They want an answer in 5 seconds, try a failed delivery again, and pause the address after 15 failures (their Webhooks
  page, read 2026-12-24). So only failures that another try can fix are answered as failures.

Not recorded by it: monthly fee results, sweeps, linked banks, payee reviews and deposits coming in. The screens that read
the provider live still show them. With Moov, fee results do come through its listener, so that needs building before a
switch. Moov also has a catch-up job for messages that never arrive; there is none here yet.

To connect it: a route that keeps the raw body, the webhook key in the provider secret, the address entered at Modern
Treasury, and the switch. Each needs its own approval.

## Must be answered before real money

1. CheckAlt: will it approve a Modern Treasury sub-account? Does it pay by ACH or wire? Does it pull bounced checks back
   from that account, and under which ACH Company ID? Whether an account can be pulled from is fixed when the account is
   created, and Modern Treasury must turn the feature on.
2. Modern Treasury: does it accept insurance-check money from a check processor?
3. A payments lawyer: does holding customer balances there change ChecksOps' obligations?

## Before it is switched on for any company

- Connect it to the per-company provider setting (SQL 208, not applied). Moov stays the default.
- Saved wallets, banks and payees belong to one provider. A company that switches needs its own set-up there, and the
  saved rows must say which provider they came from. See "Name tags".
- A payment always finishes with the provider that started it.
