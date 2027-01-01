/**
 * The name tag: which payment provider the current work belongs to.
 *
 * Every saved company account, wallet, bank, payee and payment has a `provider` column. The code that picks or saves one
 * asks here for the word instead of typing it. The answer is 'moov' unless the work was started with Modern Treasury's
 * stand-in plugged in (withMoovContext in parity/moov-client.mjs), and nothing in the app does that.
 *
 * Two rules:
 *   - "Which wallet, bank or payee do I use?" always checks the tag.
 *   - "Was this already paid?" never does. A payment is found by its own key whichever provider started it, or a company
 *     that changes provider could pay twice.
 *
 * Queries that are about Moov itself keep the word 'moov': its webhook and catch-up jobs, its fee plan, and its top-ups.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export const PAYMENT_PROVIDERS = Object.freeze(['moov', 'modern_treasury']);
const store = new AsyncLocalStorage();

/** One of PAYMENT_PROVIDERS and never anything else, so it is safe inside SQL text. */
export const paymentProvider = () => store.getStore() ?? 'moov';

export function withPaymentProvider(provider, run) {
  if (!PAYMENT_PROVIDERS.includes(provider)) throw new Error('unknown_payment_provider');
  return store.run(provider, run);
}

/** Stops a request before it leaves when `send`, the function that would make it, belongs to the other provider. */
export function assertRightProvider(send) {
  if ((send?.paymentProvider ?? 'moov') !== paymentProvider()) throw new Error('wrong_payment_provider');
}

/** For a function that wraps `send` (a time limit, a counter): it still says whose it is. */
export const sameProvider = (send, wrapper) => (send?.paymentProvider ? Object.assign(wrapper, { paymentProvider: send.paymentProvider }) : wrapper);
