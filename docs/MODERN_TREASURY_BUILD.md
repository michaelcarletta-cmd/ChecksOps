# Modern Treasury beside Moov

Owner, 2026-12-22: "I do not want to replace Moov yet". Moov stays the only live payment provider.

## Built (test mode only, not connected to anything)

- `aws/functions/api/providers/modern-treasury/`: the API client, the account and payout requests, and
  the webhook reader. No route, job or screen uses it. There is no production switch.
- `scripts/modern-treasury-sandbox-check.mjs`: opens a test account, simulates a CheckAlt deposit, and
  pays a test payee. The settings it needs are listed at the top of the file.

## Must be answered before real money

1. CheckAlt: will it approve a Modern Treasury sub-account? Does it pay by ACH or wire? Does it pull
   bounced checks back from that account, and under which ACH Company ID? Whether an account can be
   pulled from is fixed when the account is created, and Modern Treasury must turn the feature on.
2. Modern Treasury: does it accept insurance-check money from a check processor?
3. A payments lawyer: does holding customer balances there change ChecksOps' obligations?

## Next, one PR each

1. A new migration: which provider each company uses, default `moov`, changed only by the platform owner.
2. Company sign-up and the account, on staging.
3. Sending to stakeholders, then bounced payments, on staging.
4. Payroll, vendors and partners, wallet screens, invoices, monthly fees.
5. A small real-money test with Freedom Adjustment, after its own approval.

A payment always finishes with the provider that started it. Switching a company only affects new payments.
