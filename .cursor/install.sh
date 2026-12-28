#!/usr/bin/env bash
# Idempotent Cloud Agent bootstrap for the ChecksOps app.
# Safe to run repeatedly and against cached/partially-prepared state.
set -euo pipefail

cd "$(dirname "$0")/.."

# Bun is the authoritative package manager for this project
# (bun.lock / bun.lockb are committed; package-lock.json is stale). Install it
# if the base image does not already provide it.
export BUN_INSTALL="${BUN_INSTALL:-$HOME/.bun}"
export PATH="$BUN_INSTALL/bin:$PATH"
if ! command -v bun >/dev/null 2>&1; then
  curl -fsSL https://bun.sh/install | bash
fi

# Install dependencies exactly as pinned by the committed bun lockfile.
bun install --frozen-lockfile

# Provide the public staging settings for `npm run dev:aws` when none exist.
# (.env.aws is gitignored; .env.aws.example holds public identifiers only.)
if [ ! -f .env.aws ]; then
  cp .env.aws.example .env.aws
fi
