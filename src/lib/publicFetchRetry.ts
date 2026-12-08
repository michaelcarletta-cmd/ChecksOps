/**
 * Public Sign/Endorse pages are opened from email and text apps on phones, where a request can be
 * lost before it reaches the server (weak signal, an in-app browser waking up). The browser then
 * throws a TypeError ("Failed to fetch" / "Load failed"), which told the signer nothing.
 *
 * fetchReadWithRetry repeats a read that never got an answer. Use it only for requests that are
 * safe to repeat (loading the page's data), never for a submit.
 */
export const CONNECTION_HELP_MESSAGE =
  "We could not reach ChecksOps. Check your connection and try again. If this keeps happening, " +
  "open this link in Safari or Chrome instead of inside your email or text app.";

/** True when the request never got an answer (as opposed to an error answer from the server). */
export function isNetworkFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError") return false;
  return error instanceof TypeError || /failed to fetch|load failed|networkerror/i.test(error.message);
}

export function publicErrorMessage(error: unknown, fallback: string): string {
  if (isNetworkFailure(error)) return CONNECTION_HELP_MESSAGE;
  return error instanceof Error && error.message ? error.message : fallback;
}

export async function fetchReadWithRetry(
  input: RequestInfo | URL,
  init?: RequestInit,
  options: { delaysMs?: number[]; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {},
): Promise<Response> {
  const delays = options.delaysMs ?? [600, 1800];
  const doFetch = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await doFetch(input, init);
    } catch (error) {
      if (!isNetworkFailure(error) || attempt >= delays.length) throw error;
      await sleep(delays[attempt]);
    }
  }
}
