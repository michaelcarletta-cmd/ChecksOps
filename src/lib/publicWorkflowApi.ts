import { awsApiBaseUrl } from "@/lib/awsStaging";

const ROUTES = {
  "get-signature-document": "/public/signature-document",
  "submit-signature": "/public/signature-submit",
  "check-endorsement": "/public/endorsement",
} as const;

export type PublicWorkflowName = keyof typeof ROUTES;

/** Public Sign/Endorse requests always go to the ChecksOps AWS API. */
export function publicWorkflowRequest(name: PublicWorkflowName) {
  return {
    url: `${awsApiBaseUrl()}${ROUTES[name]}`,
    headers: { "Content-Type": "application/json" } as Record<string, string>,
  };
}
