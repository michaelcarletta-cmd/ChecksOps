# Guarded staging Procore panel framing

`.github/workflows/guarded-staging-procore-panel-frame.yml` lets Procore show the ChecksOps side
panel page (`/integrations/procore/panel`, `src/pages/ProcorePanel.tsx`) in a frame, on staging
only (distribution `E1CG52WRQZI7X1`, staging.checksops.com).

Owner 2026-12-17: "side panel next to projects", then "yes start the panel page", then, asked whether
to allow framing for the panel page only or for the whole site: "Panel only".

## Why a behavior of its own

Every staging page gets the default behavior's response headers policy
`checksops-staging-browser-security-headers` (`staging-csp-headers.mjs`, enforcing since rollout
step 3). It sends `frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN`, so a browser refuses
to show any page inside Procore. Those stay on every other page.

The panel page gets its own cache behavior, `/integrations/procore/panel*`, a copy of the default
behavior with two differences:

| piece | name | what it does |
|---|---|---|
| response headers policy | `checksops-staging-procore-panel-headers` | the staging template's security headers (`aws/staging/cloudfront-security-headers.yaml`) **without** X-Frame-Options (it cannot name another site), plus the enforcing CSP that `spa-csp.mjs` builds from the live `index.html`, with `frame-ancestors 'self' https://*.procore.com` |
| CloudFront Function (viewer request) | `checksops-staging-procore-panel-rewrite` | `aws/cloudfront/procore-panel-rewrite.js`: `/integrations/procore/panel` and `/integrations/procore/panel/` become `/index.html`; anything else under the pattern is passed on unchanged |

Why the function: the panel page has no S3 object of its own. Without the function, S3 answers 403
and the distribution's custom error response serves `/index.html`. The documentation does not
settle whose response headers then apply. With the function the request is a plain 200 for
`/index.html` on the panel's own behavior, so its policy is the one the browser gets. The workflow
checks that with `curl` after every change.

## What each mode does

- **inspect** reads the distribution, the panel policy (by name), the function's LIVE stage and the
  live `index.html`. It reports:
  - `READY`: no cache behavior.
  - `ATTACHED_CURRENT`: the panel behavior is in place, equal to the copy of the default behavior, with the policy current for `index.html` and the function LIVE with the repository's code.
  - `ATTACHED_STALE`: the panel behavior is in place, but something above is out of date.
  - `BLOCKED`: any other behavior, a production id, a duplicate policy name, a policy or function this tool does not own, a Lambda@Edge, or the distribution not `Deployed`.

  It prints the snapshot SHA-256 and the exact panel CSP. It never writes.
- **apply** ("ALLOW PROCORE TO FRAME THE PANEL ON STAGING"):
  - From `READY`: create or bring the function current and publish it LIVE, create or bring the policy current, then add the one behavior.
  - From `ATTACHED_STALE`: bring the policy and the function current, and rewrite the behavior only if the copy changed.
- **rollback** ("REMOVE PROCORE PANEL FRAMING FROM STAGING") removes the panel behavior. The policy
  and the function stay, unattached. The panel page then gets the default behavior's headers again.

The writer refuses the production distribution `E1B0ZWWO5559U5`, the production policy
`756a8f23-…` and the function `checksops-production-spa-fallback`. It CAS-checks the signed snapshot
before and immediately before the first write, sends If-Match ETags, and after the write checks
that the distribution config changed only in `CacheBehaviors`.

## Keeping it current

The panel CSP carries the `sha256-…` of `index.html`'s inline scripts, like the default policy. When
a staging upload changes an inline script:
1. Run `guarded-staging-csp-headers.yml` `enforce` for the default policy, as before.
2. Run this workflow's `inspect`. It reports `ATTACHED_STALE`.
3. Run `apply` with the new snapshot.

The staging CSP tool accepts exactly this one cache behavior and nothing else
(`PROCORE_PANEL_PATH_PATTERN` in `staging-csp-headers.mjs`).

## One-time setup (owner)

1. Create IAM role `ChecksOpsGitHubStagingProcorePanelFrame` in account `806168576068`:
   - Trust policy: `aws/staging-procore-panel-frame/policies/trust-policy.json`. This is GitHub OIDC from this repository's `staging` environment only, the same as the staging CSP role.
   - Permissions: `aws/staging-procore-panel-frame/policies/permissions-policy.json`. It allows:
     - Get/Update on `E1CG52WRQZI7X1`.
     - List/Create/Get/Update of response headers policies.
     - Describe/Get/Create/Update/Publish of the one function `checksops-staging-procore-panel-rewrite`.
     - `s3:GetObject` on staging `index.html`.
     - Signing staging guard receipts with the staging key.

     It denies everything on the production distribution and the production function, and any update or delete of the production policy. No IAM, no other distribution, no S3 write, no function delete.
2. Set the `staging` environment variable `CHECKSOPS_STAGING_PROCORE_PANEL_FRAME_ROLE_ARN` to
   `arn:aws:iam::806168576068:role/ChecksOpsGitHubStagingProcorePanelFrame`.

## Running it

1. Run `inspect` from `main`. The state should be `READY`. Keep the snapshot SHA-256.
2. With the owner's approval of that run, run `apply` from `main` with:
   - `approved_commit`: the workflow's main SHA.
   - The snapshot SHA-256.
   - The phrase `ALLOW PROCORE TO FRAME THE PANEL ON STAGING`.

   The run fails closed if anything changed since the inspect (`DEPLOYMENT_COLLISION`).
3. The run waits until the distribution is `Deployed` again (a cache behavior change takes a few
   minutes; apply run 50150522565 failed its check by reading it `InProgress`). Then it checks:
   - The state reads back as `ATTACHED_CURRENT`.
   - Public staging serves the panel page with `frame-ancestors 'self' https://*.procore.com` and no X-Frame-Options.
   - The home page still has `frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN`.

Production is not covered: there is no production Procore app yet. A production version needs its
own tool and its own approval.
