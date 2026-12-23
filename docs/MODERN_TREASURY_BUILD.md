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
| Company sign-up and identity checks, documents, payee terms | Not built |
| Linking a bank by login | Not built |
| Invoices, monthly fees and fee plans, automatic sweeps, platform finance screens | Not built |

A job that is not built answers `not_supported_by_modern_treasury`. It is never skipped quietly.

## What cannot be identical

- **Short balance.** Moov can pull the shortfall from the company's bank straight to the recipient. Modern Treasury
  cannot, so a send the balance does not cover is refused before any part goes out (use `bankPulls: false` for sends
  and payroll). The screen needs its own wording: today it would say the bank is not verified.
- **Bank verification.** Two small deposit amounts, not Moov's 4-digit code. The screens need a second box.

## Not proven yet

All of this is tested against a pretend Modern Treasury. Still to check in the real Sandbox: wallet-to-wallet (`book`)
payments, finding accounts by tag, bank verification, and that a repeated request is not paid twice.
`scripts/modern-treasury-sandbox-check.mjs` covers only opening an account, a deposit and one payout.

## Must be answered before real money

1. CheckAlt: will it approve a Modern Treasury sub-account? Does it pay by ACH or wire? Does it pull bounced checks back
   from that account, and under which ACH Company ID? Whether an account can be pulled from is fixed when the account is
   created, and Modern Treasury must turn the feature on.
2. Modern Treasury: does it accept insurance-check money from a check processor?
3. A payments lawyer: does holding customer balances there change ChecksOps' obligations?

## Before it is switched on for any company

- Connect it to the per-company provider setting (SQL 208, not applied). Moov stays the default.
- Saved wallets, banks and payees belong to one provider. A company that switches needs its own set-up there, and the
  saved rows must say which provider they came from: today they all say `moov`.
- A payment always finishes with the provider that started it.
