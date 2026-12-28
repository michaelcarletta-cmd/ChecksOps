#!/usr/bin/env node
/**
 * Supabase was retired 2026-11-06 (ops/supabase-project-shutdown.md). Fails when a root
 * .env file sets a Supabase value again, so no build can ship one.
 */
import fs from "node:fs";

const problems = [];
for (const file of fs.readdirSync(process.cwd()).filter((name) => name.startsWith(".env"))) {
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const match = line.match(/^\s*(?:export\s+)?(\w*SUPABASE\w*)\s*=\s*(.*)$/);
    if (match && match[2].trim().replace(/^["']|["']$/g, "")) problems.push(`${file} sets ${match[1]}`);
  }
}

if (problems.length) {
  console.error("[check-publish-keys] Supabase is retired; remove these values:");
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log("[check-publish-keys] No Supabase values in the root .env files.");
