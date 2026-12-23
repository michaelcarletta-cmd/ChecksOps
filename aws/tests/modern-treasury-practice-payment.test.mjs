/** The practice-payment button: staging only, by hand, test money only. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const at = (path) => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const yml = fs.readFileSync(at('.github/workflows/staging-modern-treasury-practice-payment.yml'), 'utf8');
const SCRIPT = at('scripts/modern-treasury-sandbox-check.mjs');
const run = (input, env = {}, args = ['--secret-stdin']) => spawnSync(process.execPath, [SCRIPT, ...args], { input, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });

test('it runs by hand, from main, on staging, with one secret', () => {
  assert.match(yml, /^on:\n {2}workflow_dispatch:/m);
  assert.doesNotMatch(yml, /^ {2}(push|pull_request|schedule|workflow_run):/m);
  assert.match(yml, /environment: staging/);
  assert.match(yml, /refs\/heads\/main/);
  assert.match(yml, /= "OWNER_AUTHORIZED_STAGING_MODERN_TREASURY_PRACTICE_PAYMENT"/);
  assert.deepEqual([...new Set(yml.match(/secret:checksops\/[^"',\s]+/g))], ['secret:checksops/staging/providers-W1DqaY']);
});

test('it deploys nothing and never names production', () => {
  assert.doesNotMatch(yml, /production/i);
  assert.doesNotMatch(yml, /update-function|lambda:|s3:|cloudfront|cloudformation|contents: write/i);
});

test('it stops before any call outside staging or without its switch, and never prints the key', () => {
  const secret = JSON.stringify({ MODERN_TREASURY_SANDBOX_ORGANIZATION_ID: 'org-x', MODERN_TREASURY_SANDBOX_API_KEY: 'very-secret-key' });
  for (const env of [{}, { CHECKSOPS_ENV: 'staging' }, { CHECKSOPS_ENV: 'production', AWS_MODERN_TREASURY_SANDBOX_ENABLED: 'true' }]) {
    const { status, stdout, stderr } = run(secret, env);
    assert.equal(status, 1);
    assert.match(stdout, /^Stopped:/);
    assert.doesNotMatch(stdout + stderr, /very-secret-key|org-x/);
  }
  assert.equal(run('', {}, []).status, 2);
});
