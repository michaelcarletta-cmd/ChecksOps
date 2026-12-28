/**
 * Calls of the public /unsubscribe page to POST/GET /functions/v1/handle-email-unsubscribe
 * (aws/functions/api/email.mjs handleEmailUnsubscribe). The route needs no sign-in: the link's token is the proof.
 * The server never returns the email address.
 */
export type UnsubscribeResult =
  | { kind: "valid" }
  | { kind: "done" }
  | { kind: "already" }
  | { kind: "invalid"; message: string }
  | { kind: "error"; message: string };

const INVALID = "This unsubscribe link is invalid or has expired.";

async function call(apiBase: string, token: string, method: "GET" | "POST", fetchImpl: typeof fetch) {
  const route = `${apiBase}/functions/v1/handle-email-unsubscribe`;
  const response = method === "GET"
    ? await fetchImpl(`${route}?token=${encodeURIComponent(token)}`)
    : await fetchImpl(route, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
  // An answer that is not JSON (a web page, a gateway error) throws here and is never read as a yes.
  const body = (await response.json()) as Record<string, unknown>;
  return { response, body };
}

export async function checkUnsubscribeLink(
  apiBase: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<UnsubscribeResult> {
  if (!token) return { kind: "invalid", message: INVALID };
  try {
    const { response, body } = await call(apiBase, token, "GET", fetchImpl);
    if (response.status === 400 || response.status === 404) return { kind: "invalid", message: INVALID };
    if (response.ok && body.reason === "already_unsubscribed") return { kind: "already" };
    if (response.ok && body.valid === true) return { kind: "valid" };
  } catch {
    // Reported below.
  }
  return { kind: "error", message: "We couldn't check this link. Open it again from your email." };
}

export async function confirmUnsubscribe(
  apiBase: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<UnsubscribeResult> {
  try {
    const { response, body } = await call(apiBase, token, "POST", fetchImpl);
    if (response.status === 400 || response.status === 404) return { kind: "invalid", message: INVALID };
    if (response.ok && body.reason === "already_unsubscribed") return { kind: "already" };
    if (response.ok && body.success === true) return { kind: "done" };
  } catch {
    // Reported below.
  }
  return { kind: "error", message: "We couldn't unsubscribe you. Open the link again from your email." };
}
