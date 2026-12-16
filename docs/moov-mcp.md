# Moov MCP for Claude

`.mcp.json` at the repo root connects Claude Code to Moov through the MCP server that ships
inside Moov's official SDK (`@moovio/sdk`, pinned to 26.10.2).

## What it can do

Read-only for now. It can only look things up: accounts, bank accounts, payment methods,
transfers and wallets (plus `ping-ping` to test the connection). It cannot move money,
create accounts or change anything. To allow more, add `--tool <name>` lines to
`.mcp.json` in a reviewed PR. See the full list with:

```bash
npx -y --package @moovio/sdk@26.10.2 -- mcp start --help
```

## Setup

1. In the Moov dashboard, create a **sandbox** API key (public key + secret key).
2. Set them as environment variables before starting Claude Code. Never commit them.

   ```bash
   export MOOV_PUBLIC_KEY=...
   export MOOV_SECRET_KEY=...
   ```

3. Start Claude Code in this repo and approve the `moov` server when asked. Check it with `/mcp`.
4. Ask Claude: "Ping Moov" or "List my Moov accounts".

## Claude Code on the web (cloud sessions)

The keys are saved as a network secret for `api.moov.io` on the ChecksOps cloud environment.
The proxy adds them to each request, so leave `MOOV_PUBLIC_KEY` / `MOOV_SECRET_KEY` unset there:
`.mcp.json` then sends the placeholder `proxy-injected`, and `NODE_USE_ENV_PROXY=1` makes Node
use the proxy.

## Claude Desktop

Add the same server to `claude_desktop_config.json`, with the keys typed in place of the
`${...}` variables (Claude Desktop does not read them from the environment).

## Safety

- Use sandbox keys. Moov uses the same API address for sandbox and production; the key
  decides which one you reach.
- A production key with write tools turned on lets Claude move real money. Don't do that
  without the owner's explicit approval.
