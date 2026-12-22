import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { run as preflight, validateApplyInputs, approvalPhrase } from '../../scripts/deployment-guard/github-lambda-config.mjs';
import { createLiveAwsAdapter } from '../../scripts/deployment-guard/lib/aws-adapter.mjs';
import { CODES } from '../../scripts/deployment-guard/lib/errors.mjs';
import { DEPLOYMENT_TYPES } from '../../scripts/deployment-guard/lib/identity.mjs';
import { applyLambdaConfig } from '../../scripts/deployment-guard/lib/lambda-config-apply.mjs';
import {
  CONFIG_DEPLOYMENT_TYPE,
  CONFIG_PLAN_REL,
  changeSha256,
  configurationSha256,
  environmentComponent,
  evaluateConfigChange,
  loadConfigPlan,
  parseEnvironmentComponent,
  planSection,
  targetVariables,
  valueSha256,
} from '../../scripts/deployment-guard/lib/lambda-config.mjs';
import { acquireLease } from '../../scripts/deployment-guard/lib/lease.mjs';
import { issueReceipt } from '../../scripts/deployment-guard/lib/receipt.mjs';
import { PAYEES_PRODUCTION_FLAG } from '../functions/api/providers/payees/flags.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHA = 'a'.repeat(40);
const NOW = Date.parse('2026-10-21T12:00:00.000Z');

const LIVE_VARS = { KEEP: '1', AWS_MOOV_ONBOARDING_PRODUCTION_ENABLED: 'false', OLD_FLAG: 'yes' };
const PLAN = {
  function_name: 'checksops-staging-api',
  status: 'accepted',
  set: { AWS_MOOV_ONBOARDING_PRODUCTION_ENABLED: { from: 'false', to: 'true' }, NEW_KEY: { from: null, to: 'v1' } },
  unset: { OLD_FLAG: 'yes' },
};
const EMPTY = { function_name: 'checksops-staging-api', status: 'pending_inspect', set: {}, unset: {} };
const planFor = (section) => ({ environments: { staging: section } });

function tmpRepo(plan = PLAN) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'checksops-config-'));
  fs.mkdirSync(path.join(root, 'ops/deployment-guard'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/accepted-contracts.json'), path.join(root, 'ops/deployment-guard/accepted-contracts.json'));
  fs.writeFileSync(path.join(root, CONFIG_PLAN_REL), JSON.stringify({ environments: { staging: plan, production: { ...plan, function_name: 'checksops-production-prep-api' } } }));
  return root;
}

test('lambda-config is a registered deployment type and the component carries the change hash', () => {
  assert.ok(DEPLOYMENT_TYPES.includes(CONFIG_DEPLOYMENT_TYPE));
  const hash = changeSha256(PLAN);
  assert.equal(parseEnvironmentComponent(environmentComponent(hash)), hash);
  assert.equal(parseEnvironmentComponent('write.mjs'), null);
  assert.equal(parseEnvironmentComponent('full-package@sha256:' + hash), null);
  // The hash covers the function, every key and both values, so a different plan is a different component.
  assert.notEqual(changeSha256({ ...PLAN, set: { ...PLAN.set, NEW_KEY: { from: null, to: 'v2' } } }), hash);
});

const PARTNER_WEBHOOK_KEYS = ['AWS_PARTNER_WEBHOOK_ENVIRONMENT', 'AWS_PARTNER_WEBHOOK_SENDER_ENABLED'];
// Staging's section records the ClaimTitan field updates flag apply (run 51113500210) and lists no change: the next one
// starts from a fresh inspect.
const assertStagingStartsTheNextChangeEmpty = () => {
  const staging = loadConfigPlan(REPO_ROOT, 'staging');
  assert.deepEqual(staging.set, {});
  assert.deepEqual(staging.unset, {});
};

test('the committed plan keeps the Moov onboarding flag applies (runs 39594167097, 39594352935) in history', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  const expected = {
    staging: { inspect: '39592453966', run: '39594167097', before: '8503779d-4d63-4448-b8d5-9ad258cd7475', after: 'b9c2981e-51f7-432b-a8e2-286e4bdaa9af', from: 'false' },
    production: { inspect: '39592458904', run: '39594352935', before: 'e7d6c9ec-d4f8-4f93-bdff-fb51c3284497', after: '58733b08-ef0a-4ab9-a47a-30fc15ebeafb', from: null },
  };
  for (const [environment, want] of Object.entries(expected)) {
    const row = raw.environments[environment].history[0];
    assert.equal(row.inspect.run_id, want.inspect);
    assert.equal(row.applied.run_id, want.run);
    assert.equal(row.applied.state, 'VERIFIED');
    assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
    assert.equal(row.applied.revision_id_before, want.before);
    assert.equal(row.applied.revision_id_after, want.after);
    assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
    const applied = { function_name: raw.environments[environment].function_name, ...row.applied.applied_change };
    assert.deepEqual(applied.set, { AWS_MOOV_ONBOARDING_PRODUCTION_ENABLED: { from: want.from, to: 'true' } });
    // The recorded change hash is the one the run's receipt owned.
    assert.equal(changeSha256(applied), row.applied.change_sha256);
  }
  assert.equal(raw.environments.production.history[0].applied.staging_acceptance, raw.environments.staging.history[0].applied.run_url);
});

test('the committed plan keeps the remaining-features applies (runs 39616453836, 39617806126) in history', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  const on = (from) => ({ from, to: 'true' });
  const providerFlags = { AWS_PLAID_ENABLED: 'false', AWS_ACTUM_ENABLED: 'false', AWS_QUICKBOOKS_ENABLED: 'false' };
  const expected = {
    staging: {
      inspect: '39613470170',
      run: '39616453836',
      revision: 'b9c2981e-51f7-432b-a8e2-286e4bdaa9af',
      after: 'b2e6a162-79ad-4c8e-9177-6f33080a9ded',
      set: {
        AWS_ENDORSEMENT_RESEND_ENABLED: on(null),
        AWS_CHECKALT_STATUS_RECONCILE_ENABLED: on(null),
        AWS_MOOV_BILLING_VERIFICATION_POST_ENABLED: on(null),
        AWS_MOOV_MONTHLY_BILLING_ENABLED: on(null),
      },
      unset: providerFlags,
    },
    production: {
      inspect: '39613475228',
      run: '39617806126',
      revision: '58733b08-ef0a-4ab9-a47a-30fc15ebeafb',
      after: '6cb46f3a-e10d-4645-b18d-6e5b156d65d9',
      set: {
        AWS_ENDORSEMENT_RESEND_ENABLED: on('false'),
        AWS_CHECKALT_STATUS_RECONCILE_ENABLED: on('false'),
        AWS_MOOV_BILLING_VERIFICATION_POST_ENABLED: on('false'),
        AWS_MOOV_MONTHLY_BILLING_PRODUCTION_POST: on('false'),
        AWS_TENANT_FEE_INVOICE_EMAIL_ENABLED: on(null),
      },
      unset: {
        AWS_PROVIDER_RECIPIENT_BANK_VERIFY_WRITES_ENABLED: 'false',
        AWS_PROVIDER_RECIPIENT_KYC_TOS_WRITES_ENABLED: 'false',
        ...providerFlags,
      },
    },
  };
  for (const [environment, want] of Object.entries(expected)) {
    const section = raw.environments[environment];
    const row = section.history[1];
    assert.equal(row.inspect.run_id, want.inspect);
    assert.equal(row.inspect.live_revision_id, want.revision);
    // The revision the change starts from is the one the previous apply left behind.
    assert.equal(row.inspect.live_revision_id, section.history[0].applied.revision_id_after);
    assert.equal(row.applied.run_id, want.run);
    assert.equal(row.applied.state, 'VERIFIED');
    assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
    assert.equal(row.applied.revision_id_after, want.after);
    assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
    assert.deepEqual(row.applied.applied_change, { set: want.set, unset: want.unset });
    // The recorded change hash is the one the run's receipt owned.
    assert.equal(changeSha256({ function_name: section.function_name, ...row.applied.applied_change }), row.applied.change_sha256);
    // Safety guards are not features: the change never opened them.
    for (const key of ['AWS_ENDORSEMENT_RESEND_ALLOW_ANY_RECIPIENT', 'AWS_MOOV_SANDBOX_TRANSFER_POST_ENABLED', 'AWS_FINANCIAL_SANDBOX_SIMULATION_ENABLED', 'AWS_PROVIDER_WEBHOOK_DRY_RUN']) {
      assert.equal(Object.hasOwn(want.set, key), false, key);
      assert.equal(Object.hasOwn(want.unset, key), false, key);
    }
  }
  assert.equal(raw.environments.production.history[1].applied.staging_acceptance, raw.environments.staging.history[1].applied.run_url);
});

test('the committed plan keeps the dead credential-key removals (runs 39658023037, 39658423786) in history', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  const expected = {
    staging: {
      inspect: '39654673295',
      run: '39658023037',
      revision: 'b317d571-f4ce-40d2-a180-e6a00f5a7185',
      after: '5a23bea9-731a-4dce-bff6-9a3238d54496',
      count: 45,
      unset: { AWS_PLAID_WEBHOOK_SECRET: { from_sha256: 'a4084a76e7c01b4719f2c6949825b02ec308d093242ebe7ad9397df55b0a6326' } },
    },
    production: {
      inspect: '39654936003',
      run: '39658423786',
      revision: '4945c256-37ff-49b1-b7d9-adffea1a51bf',
      after: 'e64c1ce8-2282-4011-8ced-bba5bcc93b91',
      count: 46,
      unset: { CHECKSOPS_DB_BRIDGE_TOKEN: { from_sha256: '2de2f69eb2c4890fdc3630f6ddc58865778cc0cd5c4a404f063d7898e3ae15ba' } },
    },
  };
  for (const [environment, want] of Object.entries(expected)) {
    const section = raw.environments[environment];
    // Both environments moved the removal to history when the next change was planned.
    const row = section.history[2];
    assert.equal(row.inspect.run_id, want.inspect);
    assert.equal(row.inspect.main_commit, '5e7b95838ea1beef93871e34d5ee6474c565612b');
    assert.equal(row.inspect.live_revision_id, want.revision);
    assert.equal(row.inspect.live_variable_count, want.count);
    // The earlier changes stay in history, oldest first.
    assert.deepEqual(section.history.map((entry) => entry.applied.run_id), environment === 'staging' ? ['39594167097', '39616453836', want.run, '40219217811', '42283026717', '48415859001', '49445452196', '49611429093', '49646007170', '49661153022', '49673578343', '49806584563', '50208335072', '50798361169', '50922214195'] : ['39594352935', '39617806126', want.run, '40148243435', '41106380051', '41953736410', '42293184319', '44447831441', '47245047934', '48606344958', '49792465608', '49818248843', '49876107894', '50856770238']);
    assert.equal(row.applied.run_id, want.run);
    assert.equal(row.applied.main_commit, 'fdde89459b5fb3a6669427677141ce955eaa9aac');
    assert.equal(row.applied.state, 'VERIFIED');
    assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
    assert.equal(row.applied.revision_id_after, want.after);
    assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
    assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
    assert.deepEqual(row.applied.applied_change, { set: {}, unset: want.unset });
    // The recorded change hash is the one the run's receipt owned.
    assert.equal(changeSha256({ function_name: section.function_name, ...row.applied.applied_change }), row.applied.change_sha256);
    // The record never carries a credential value: every entry is exactly { from_sha256 }.
    for (const entry of Object.values(row.applied.applied_change.unset)) assert.deepEqual(Object.keys(entry), ['from_sha256']);
  }
  assert.equal(raw.environments.production.history[2].applied.staging_acceptance, raw.environments.staging.history[2].applied.run_url);
});

test('the committed plan records production payees on (run 40148243435); production keeps it in history', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  const section = raw.environments.production;
  const row = section.history[3];
  assert.deepEqual(section.history.map((entry) => entry.applied.run_id), ['39594352935', '39617806126', '39658423786', '40148243435', '41106380051', '41953736410', '42293184319', '44447831441', '47245047934', '48606344958', '49792465608', '49818248843', '49876107894', '50856770238']);
  assert.equal(row.inspect.run_id, '40147060785');
  assert.equal(row.inspect.main_commit, '2670a22d3ff077b3dc199be30afe638429d44ad8');
  // The inspect starts from the revision the credential-key removal left behind.
  assert.equal(row.inspect.live_revision_id, 'df29f264-6872-42e1-9ac5-dd7366e3bb04');
  assert.equal(row.inspect.live_variable_count, 45);
  assert.equal(row.applied.run_id, '40148243435');
  assert.equal(row.applied.main_commit, '6079ad3a78d30b0f3f9ab00ad3d10973d0a3f35b');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, 'dc2e68ca-93ef-454e-909c-f56d12cd280f');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  // The flag is the only key the payee guard reads (flags.mjs).
  assert.deepEqual(row.applied.applied_change, { set: { [PAYEES_PRODUCTION_FLAG]: { from: null, to: 'true' } }, unset: {} });
  // The recorded change hash is the one the run's receipt owned.
  assert.equal(changeSha256({ function_name: section.function_name, ...row.applied.applied_change }), row.applied.change_sha256);
  assert.equal(row.applied.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/pull/1228');
});

test('the committed plan records the production onboarding keys config (run 41106380051); production keeps it in history', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  const documents = 'arn:aws:kms:us-east-1:806168576068:key/59d713da-72f3-43a6-8a48-a826d432d53f';
  const pii = 'arn:aws:kms:us-east-1:806168576068:key/30d2da88-e7bc-4280-a594-bcacf2a2a934';
  const section = raw.environments.production;
  const row = section.history[4];
  assert.equal(row.inspect.run_id, '41105016517');
  assert.equal(row.inspect.main_commit, '2ae712c6fec9fadc59bae563d2a7110c4c3fc279');
  assert.equal(row.inspect.live_revision_id, '71a89043-17b0-4ff7-bf76-31f518429e20');
  assert.equal(row.inspect.live_variable_count, 46);
  assert.equal(row.applied.run_id, '41106380051');
  assert.equal(row.applied.main_commit, '342eb3922289a5aa239b5d7633728cc2cc674ed5');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, '4015e4b6-6c4d-4840-bafc-67fe53123424');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  assert.deepEqual(row.applied.applied_change, {
    set: {
      COMPLIANCE_DOCUMENTS_KMS_KEY_ARN: { from: null, to: documents },
      MOOV_ONBOARDING_PII_KMS_KEY_ARN: { from: null, to: pii },
    },
    unset: {},
  });
  // The recorded change hash is the one the run's receipt owned.
  assert.equal(changeSha256({ function_name: section.function_name, ...row.applied.applied_change }), row.applied.change_sha256);
  assert.equal(row.applied.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/pull/1456');
  // The keys the code reads: documents.mjs (documentsKeyArn) and crypto.mjs (PII_KMS_KEY_ENV).
  const documentsSource = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/providers/onboarding/documents.mjs'), 'utf8');
  const cryptoSource = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/providers/onboarding/crypto.mjs'), 'utf8');
  assert.match(documentsSource, /export const DOCUMENTS_KMS_KEY_ENV = 'COMPLIANCE_DOCUMENTS_KMS_KEY_ARN';/);
  assert.match(cryptoSource, /export const PII_KMS_KEY_ENV = 'MOOV_ONBOARDING_PII_KMS_KEY_ARN';/);
  // Both values are production KMS key ARNs, never a staging key.
  for (const arn of [documents, pii]) assert.match(arn, /^arn:aws:kms:us-east-1:806168576068:key\/[0-9a-f-]{36}$/);
  // Staging needed no change for it (its login MFA change is recorded, its own test).
  // (Staging's section records the ClaimTitan field updates flag, apply 51113500210, and starts the next change empty.)
  assertStagingStartsTheNextChangeEmpty();
});

test('the committed plan records production sends on (run 41953736410); production keeps it in history', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  const section = raw.environments.production;
  const row = section.history[5];
  assert.equal(row.inspect.run_id, '41952626066');
  assert.equal(row.inspect.main_commit, 'a75c5ab6e6c7cfea5575b3e7721cb79ceb704f60');
  // The inspect starts from the revision the payroll overlay (run 41937571704) left behind.
  assert.equal(row.inspect.live_revision_id, '15005d35-03bd-4e8e-89f7-44d99762372f');
  assert.equal(row.inspect.live_code_sha256, 'D2Oydyt7kQ3yOYg62fxjdTEJWO1qrA1eIQCSznFZkEE=');
  assert.equal(row.inspect.live_configuration_sha256, '6f03a3d981be84749160a65df3fdd8f969fe1b564afc2887bed8527d7d825383');
  assert.equal(row.inspect.live_variable_count, 48);
  assert.equal(row.applied.run_id, '41953736410');
  assert.equal(row.applied.main_commit, '30b2909cbf4b9ba4117a9bd37e400550c9f1553e');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, '8686ad5f-369a-4a8d-9331-2a08326e50ea');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  // Only the send switch: every other variable was carried over untouched.
  assert.deepEqual(row.applied.applied_change, { set: { AWS_MOOV_SEND_POST_ENABLED: { from: null, to: 'true' } }, unset: {} });
  // The recorded change hash is the one the run's receipt owned.
  assert.equal(changeSha256({ function_name: section.function_name, ...row.applied.applied_change }), row.applied.change_sha256);
  assert.equal(row.applied.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/pull/1610');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO PRODUCTION');
  assert.match(row.applied.notes, /"Payroll worked"/);
  // The key the send route reads (moov-send.mjs), on top of the general transfer switch.
  const sendSource = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/providers/production/moov-send.mjs'), 'utf8');
  assert.match(sendSource, /export const sendPostEnabled = \(\) => transferPostEnabled\(\) && flagTrue\('AWS_MOOV_SEND_POST_ENABLED'\);/);
  // Staging needed no change for it (its login MFA change is recorded, its own test).
  // (Staging's section records the ClaimTitan field updates flag, apply 51113500210, and starts the next change empty.)
  assertStagingStartsTheNextChangeEmpty();
});

test('the committed plan records the staging financial TOTP wrap key (run 40219217811); staging keeps it in history', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  const section = raw.environments.staging;
  const arn = 'arn:aws:secretsmanager:us-east-1:806168576068:secret:checksops/staging/financial-totp-wrap-key-CAVZnt';
  const row = section.history[3];
  assert.equal(row.inspect.run_id, '40218256258');
  assert.equal(row.inspect.main_commit, 'c380e305c91b5ad9692abb47f1008407c924a79d');
  assert.equal(row.inspect.live_revision_id, '3fe1e7c6-dac5-4b94-bd29-d2bebec858cc');
  assert.equal(row.inspect.live_variable_count, 44);
  assert.equal(row.applied.run_id, '40219217811');
  assert.equal(row.applied.main_commit, '0dc2d08f7b09b1420187df3210c3f1fba27cf948');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, 'e3ab6d71-ca5d-4710-9619-ab85f5109f66');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  assert.deepEqual(row.applied.applied_change, { set: { FINANCIAL_TOTP_WRAP_KEY_ARN: { from: null, to: arn } }, unset: {} });
  // The recorded change hash is the one the run's receipt owned.
  assert.equal(changeSha256({ function_name: section.function_name, ...row.applied.applied_change }), row.applied.change_sha256);
  // The ARN names the staging secret; staging never points at the production key.
  assert.match(arn, /:secret:checksops\/staging\//);
  assert.doesNotMatch(arn, /production/);
  // The key the handler reads (auth-financial-totp.mjs loadFinancialTotpWrapKey).
  const handler = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/auth-financial-totp.mjs'), 'utf8');
  assert.match(handler, /process\.env\.FINANCIAL_TOTP_WRAP_KEY_ARN/);
});

test('the plan refuses credential-like keys in set or as a plain unset value, invalid keys, non-string values and no-op entries', () => {
  const bad = (section) => evaluateConfigChange({ plan: planFor({ ...EMPTY, ...section }), environment: 'staging', liveVariables: LIVE_VARS });
  assert.equal(bad({ set: { AWS_MOOV_WEBHOOK_SECRET: { from: 'a', to: 'b' } } }).code, CODES.UNRELATED_MUTATION);
  assert.equal(bad({ set: { DB_PASSWORD: { from: null, to: 'x' } } }).code, CODES.UNRELATED_MUTATION);
  assert.equal(bad({ unset: { SOME_API_TOKEN: 'x' } }).code, CODES.UNRELATED_MUTATION);
  assert.equal(bad({ set: { 'bad-key': { from: null, to: 'x' } } }).code, CODES.INVALID_MANIFEST);
  assert.equal(bad({ set: { FLAG: { from: 1, to: '2' } } }).code, CODES.INVALID_MANIFEST);
  assert.equal(bad({ set: { FLAG: { from: 'x', to: 'x' } } }).code, CODES.INVALID_MANIFEST);
  assert.equal(bad({ set: { FLAG: { from: 'x', to: 'y' } }, unset: { FLAG: 'x' } }).code, CODES.INVALID_MANIFEST);
  assert.equal(bad({}).code, CODES.INVALID_MANIFEST);
});

test('a plan is READY when every listed key holds its recorded live value, ALREADY_ACCEPTED when every key holds the intended one, and a collision otherwise', () => {
  const ready = evaluateConfigChange({ plan: planFor(PLAN), environment: 'staging', liveVariables: LIVE_VARS });
  assert.equal(ready.ok, true, ready.message);
  assert.equal(ready.details.state, 'READY');
  assert.deepEqual(ready.details.target, { KEEP: '1', AWS_MOOV_ONBOARDING_PRODUCTION_ENABLED: 'true', NEW_KEY: 'v1' });
  assert.deepEqual(ready.details.target, targetVariables(LIVE_VARS, PLAN));

  const done = evaluateConfigChange({ plan: planFor(PLAN), environment: 'staging', liveVariables: ready.details.target });
  assert.equal(done.details.state, 'ALREADY_ACCEPTED');

  const partial = evaluateConfigChange({ plan: planFor(PLAN), environment: 'staging', liveVariables: { ...LIVE_VARS, NEW_KEY: 'v1' } });
  assert.equal(partial.details.state, 'READY');

  const drifted = evaluateConfigChange({ plan: planFor(PLAN), environment: 'staging', liveVariables: { ...LIVE_VARS, AWS_MOOV_ONBOARDING_PRODUCTION_ENABLED: 'maybe' } });
  assert.equal(drifted.code, CODES.DEPLOYMENT_COLLISION);
  assert.deepEqual(drifted.details.problems.map((row) => row.key), ['AWS_MOOV_ONBOARDING_PRODUCTION_ENABLED']);
  const unsetDrift = evaluateConfigChange({ plan: planFor(PLAN), environment: 'staging', liveVariables: { ...LIVE_VARS, OLD_FLAG: 'no' } });
  assert.equal(unsetDrift.code, CODES.DEPLOYMENT_COLLISION);
  const absentFrom = evaluateConfigChange({ plan: planFor(PLAN), environment: 'staging', liveVariables: { KEEP: '1', OLD_FLAG: 'yes' } });
  assert.equal(absentFrom.code, CODES.DEPLOYMENT_COLLISION);
});

test('configurationSha256 ignores transient status fields and reacts to every other field', () => {
  const base = { FunctionName: 'f', Role: 'r', Runtime: 'nodejs22.x', Environment: { Variables: { A: '1' } }, RevisionId: 'x', LastModified: 't', LastUpdateStatus: 'Successful' };
  assert.equal(configurationSha256(base), configurationSha256({ ...base, RevisionId: 'y', LastModified: 'u', LastUpdateStatus: 'InProgress' }));
  assert.notEqual(configurationSha256(base), configurationSha256({ ...base, Environment: { Variables: { A: '2' } } }));
  assert.notEqual(configurationSha256(base), configurationSha256({ ...base, MemorySize: 2048 }));
});

function fakeLambda({ variables = LIVE_VARS, codeSha256 = 'live-code', revisionId = 'rev-1', updateStatus = 'Successful', mutateOnUpdate = null } = {}) {
  const state = { variables: { ...variables }, codeSha256, revisionId, memory: 1024, calls: [] };
  const configuration = () => ({
    FunctionName: 'checksops-staging-api', Role: 'arn:role', Runtime: 'nodejs22.x', Handler: 'index.handler', MemorySize: state.memory, Timeout: 30,
    Environment: { Variables: { ...state.variables } }, VpcConfig: { SubnetIds: ['a'], SecurityGroupIds: ['b'] },
    CodeSha256: state.codeSha256, RevisionId: state.revisionId, LastUpdateStatus: updateStatus, LastModified: 'now',
  });
  return {
    state,
    authorizeWrites: (details) => { state.calls.push(['authorizeWrites', details]); return { ok: true }; },
    getFunctionConfiguration: async () => ({ ok: true, details: { codeSha256: state.codeSha256, revisionId: state.revisionId, lastUpdateStatus: updateStatus, configuration: configuration() } }),
    updateFunctionConfiguration: async ({ environment, revisionId }) => {
      state.calls.push(['updateFunctionConfiguration', revisionId]);
      if (revisionId !== state.revisionId) return { ok: false, code: CODES.DEPLOYMENT_COLLISION, message: 'revision mismatch' };
      state.variables = { ...environment };
      state.revisionId = 'rev-2';
      if (mutateOnUpdate) mutateOnUpdate(state);
      return { ok: true, details: { codeSha256: state.codeSha256, revisionId: state.revisionId } };
    },
  };
}

function issueConfigReceipt(root, { section = PLAN, environment = 'staging', component = 'checksops-staging-api', fingerprint = { codeSha256: 'live-code', revisionId: 'rev-1' }, deployment_type = CONFIG_DEPLOYMENT_TYPE, owned = null }) {
  const lease = acquireLease(root, { workstream_id: 'ws-config', component, environment, commit: SHA, operator: 'tester' }, NOW);
  assert.equal(lease.ok, true, lease.message);
  const issued = issueReceipt(root, {
    workstream_id: 'ws-config',
    branch: 'main',
    commit: SHA,
    operator: 'tester',
    target_environment: environment,
    target_component: component,
    deployment_type,
    owned_components: owned || [environmentComponent(changeSha256(section))],
    preflight_live_fingerprint: fingerprint,
    lease: lease.details.lease,
  }, { now: NOW });
  assert.equal(issued.ok, true, issued.message);
  return issued.details;
}

const applyInput = (receipt, extra = {}) => ({
  apply: true,
  function_name: 'checksops-staging-api',
  target_environment: 'staging',
  workstream_id: 'ws-config',
  commit: SHA,
  receipt_path: receipt.file,
  ...extra,
});
const applyCtx = (root, aws, receiptFile = null) => ({
  env: { CHECKSOPS_DEPLOYMENT_GUARD_APPLY: '1', ...(receiptFile ? { CHECKSOPS_DEPLOYMENT_GUARD_RECEIPT: receiptFile } : {}) },
  guardRoot: root,
  repoRoot: root,
  aws,
  now: NOW,
});

test('the writer applies only the planned keys, verifies the result and keeps everything else', async () => {
  const root = tmpRepo();
  const aws = fakeLambda();
  const receipt = issueConfigReceipt(root, {});
  const result = await applyLambdaConfig(applyInput(receipt), applyCtx(root, aws, receipt.file));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(aws.state.variables, { KEEP: '1', AWS_MOOV_ONBOARDING_PRODUCTION_ENABLED: 'true', NEW_KEY: 'v1' });
  assert.equal(result.details.after.fingerprint.revisionId, 'rev-2');
  assert.equal(result.details.after.fingerprint.codeSha256, 'live-code');
  assert.deepEqual(result.details.changes.map((row) => [row.key, row.op, row.status]), [
    ['AWS_MOOV_ONBOARDING_PRODUCTION_ENABLED', 'set', 'ready'], ['NEW_KEY', 'set', 'ready'], ['OLD_FLAG', 'unset', 'ready'],
  ]);
  // The result never carries variable values, only key names.
  assert.ok(!JSON.stringify(result).includes('"v1"'));
  // The receipt is consumed: a second apply with the same receipt is refused.
  const again = await applyLambdaConfig(applyInput(receipt), applyCtx(root, fakeLambda(), receipt.file));
  assert.equal(again.ok, false);
});

test('the writer refuses a receipt for a different change, live drift, an already-applied plan, caller-supplied variables and a missing flag', async () => {
  const root = tmpRepo();
  const other = { ...PLAN, set: { AWS_MOOV_ONBOARDING_PRODUCTION_ENABLED: { from: 'false', to: 'TRUE' } } };
  const wrongReceipt = issueConfigReceipt(root, { section: other });
  const notOwned = await applyLambdaConfig(applyInput(wrongReceipt), applyCtx(root, fakeLambda(), wrongReceipt.file));
  assert.equal(notOwned.code, CODES.RECEIPT_MISMATCH);

  const receipt = issueConfigReceipt(root, {});
  const drifted = await applyLambdaConfig(applyInput(receipt), applyCtx(root, fakeLambda({ revisionId: 'rev-9' }), receipt.file));
  assert.equal(drifted.code, CODES.DEPLOYMENT_COLLISION);
  const valueDrift = await applyLambdaConfig(applyInput(receipt), applyCtx(root, fakeLambda({ variables: { ...LIVE_VARS, OLD_FLAG: 'no' } }), receipt.file));
  assert.equal(valueDrift.code, CODES.DEPLOYMENT_COLLISION);
  const done = await applyLambdaConfig(applyInput(receipt), applyCtx(root, fakeLambda({ variables: targetVariables(LIVE_VARS, PLAN) }), receipt.file));
  assert.equal(done.code, CODES.UNRELATED_MUTATION);
  const supplied = await applyLambdaConfig(applyInput(receipt, { variables: { X: '1' } }), applyCtx(root, fakeLambda(), receipt.file));
  assert.equal(supplied.code, CODES.UNRELATED_MUTATION);
  const noFlag = await applyLambdaConfig(applyInput(receipt), { ...applyCtx(root, fakeLambda(), receipt.file), env: { CHECKSOPS_DEPLOYMENT_GUARD_RECEIPT: receipt.file } });
  assert.equal(noFlag.code, CODES.GUARD_APPLY_FORBIDDEN);
  // A hand-built plan with a credential-like key cannot be slipped past the receipt.
  const secret = { ...PLAN, set: { ...PLAN.set, MOOV_SECRET: { from: null, to: 'x' } } };
  const secretReceipt = issueConfigReceipt(root, { section: secret });
  const leaked = await applyLambdaConfig(applyInput(secretReceipt, { plan: secret }), applyCtx(root, fakeLambda(), secretReceipt.file));
  assert.equal(leaked.code, CODES.UNRELATED_MUTATION);
});

test('the writer fails closed when the update changed something outside the environment or the code', async () => {
  const root = tmpRepo();
  const receipt = issueConfigReceipt(root, {});
  const memory = await applyLambdaConfig(applyInput(receipt), applyCtx(root, fakeLambda({ mutateOnUpdate: (state) => { state.memory = 2048; } }), receipt.file));
  assert.equal(memory.code, CODES.UNRELATED_MUTATION);
  const root2 = tmpRepo();
  const receipt2 = issueConfigReceipt(root2, {});
  const code = await applyLambdaConfig(applyInput(receipt2), applyCtx(root2, fakeLambda({ mutateOnUpdate: (state) => { state.codeSha256 = 'other'; } }), receipt2.file));
  assert.equal(code.code, CODES.DEPLOYMENT_COLLISION);
});

test('an overlay or rebuild receipt cannot authorize a configuration change', async () => {
  const root = tmpRepo();
  const overlay = issueConfigReceipt(root, { deployment_type: 'lambda-overlay', owned: ['write.mjs'] });
  const result = await applyLambdaConfig(applyInput(overlay), applyCtx(root, fakeLambda(), overlay.file));
  assert.equal(result.code, CODES.RECEIPT_MISMATCH);
  const root2 = tmpRepo();
  const rebuild = issueConfigReceipt(root2, { deployment_type: 'lambda-rebuild', owned: ['full-package@sha256:' + 'b'.repeat(64)] });
  const result2 = await applyLambdaConfig(applyInput(rebuild), applyCtx(root2, fakeLambda(), rebuild.file));
  assert.equal(result2.code, CODES.RECEIPT_MISMATCH);
});

test('the live adapter sends UpdateFunctionConfiguration only when opened for environment writes, with RevisionId and variables only', async () => {
  const sent = [];
  const lambda = { send: async ({ operation, input }) => { sent.push({ operation, input }); return { CodeSha256: 'c', RevisionId: 'r2', LastUpdateStatus: 'InProgress' }; } };
  const closed = createLiveAwsAdapter({ clients: { lambda }, authorized: true });
  const refused = await closed.updateFunctionConfiguration({ functionName: 'f', environment: { A: '1' }, revisionId: 'r1' });
  assert.equal(refused.code, CODES.UNRELATED_MUTATION);
  const open = createLiveAwsAdapter({ clients: { lambda }, environmentWrites: true });
  const unauthorized = await open.updateFunctionConfiguration({ functionName: 'f', environment: { A: '1' }, revisionId: 'r1' });
  assert.equal(unauthorized.code, CODES.GUARD_APPLY_FORBIDDEN);
  open.authorizeWrites({});
  assert.equal((await open.updateFunctionConfiguration({ functionName: 'f', environment: { A: '1' } })).code, CODES.DEPLOYMENT_COLLISION);
  assert.equal((await open.updateFunctionConfiguration({ functionName: 'f', environment: { A: 1 }, revisionId: 'r1' })).code, CODES.INVALID_MANIFEST);
  assert.equal((await open.updateFunctionConfiguration({ functionName: 'f', environment: { A: '1' }, revisionId: 'r1', memorySize: 2048 })).code, CODES.UNRELATED_MUTATION);
  assert.equal(sent.length, 0);
  const done = await open.updateFunctionConfiguration({ functionName: 'f', environment: { A: '1' }, revisionId: 'r1' });
  assert.equal(done.ok, true);
  assert.deepEqual(sent, [{ operation: 'UpdateFunctionConfiguration', input: { FunctionName: 'f', Environment: { Variables: { A: '1' } }, RevisionId: 'r1' } }]);
});

const ENV = { GITHUB_SHA: SHA, GITHUB_REF_NAME: 'main', GITHUB_ACTOR: 'owner', GITHUB_RUN_ID: '777', CHECKSOPS_CONFIG_ENVIRONMENT: 'staging' };
const liveDeps = (variables = LIVE_VARS, extra = {}) => ({
  inspectLive: async () => {
    const configuration = { FunctionName: 'checksops-staging-api', CodeSha256: 'live-code', RevisionId: 'rev-1', Environment: { Variables: { ...variables } } };
    return { functionName: 'checksops-staging-api', codeSha256: 'live-code', revisionId: 'rev-1', configuration, configurationSha256: configurationSha256(configuration), variables: { ...variables } };
  },
  signer: (unsigned) => unsigned,
  ...extra,
});

test('preflight inspect with an empty plan reports PENDING_PLAN with live key names only', async () => {
  const root = tmpRepo(EMPTY);
  const result = await preflight({ ...ENV, CHECKSOPS_CONFIG_MODE: 'inspect' }, { root, ...liveDeps() });
  assert.equal(result.state, 'PENDING_PLAN');
  assert.equal(result.mutation, false);
  assert.deepEqual(result.live_variable_names, ['AWS_MOOV_ONBOARDING_PRODUCTION_ENABLED', 'KEEP', 'OLD_FLAG']);
  const diff = fs.readFileSync(path.join(root, '.deployment-guard/config-diff-staging.json'), 'utf8');
  assert.ok(!diff.includes('"false"') && !diff.includes('"yes"'));
  await assert.rejects(preflight({ ...ENV, CHECKSOPS_CONFIG_MODE: 'apply', CHECKSOPS_EXPECTED_LIVE_REVISION_ID: 'rev-1', CHECKSOPS_CONFIG_APPROVAL: approvalPhrase('staging') }, { root, ...liveDeps() }), (error) => error.code === CODES.INVALID_MANIFEST);
});

test('preflight inspect with a filled plan reports READY, BLOCKED on drift, and ALREADY_ACCEPTED after the change', async () => {
  const root = tmpRepo();
  const ready = await preflight({ ...ENV, CHECKSOPS_CONFIG_MODE: 'inspect' }, { root, ...liveDeps() });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.change_sha256, changeSha256(PLAN));
  const blocked = await preflight({ ...ENV, CHECKSOPS_CONFIG_MODE: 'inspect' }, { root, ...liveDeps({ ...LIVE_VARS, OLD_FLAG: 'no' }) });
  assert.equal(blocked.state, 'BLOCKED');
  assert.equal(blocked.problems.length, 1);
  const done = await preflight({ ...ENV, CHECKSOPS_CONFIG_MODE: 'inspect' }, { root, ...liveDeps(targetVariables(LIVE_VARS, PLAN)) });
  assert.equal(done.state, 'ALREADY_ACCEPTED');
  await assert.rejects(preflight({ ...ENV, CHECKSOPS_CONFIG_MODE: 'apply', CHECKSOPS_EXPECTED_LIVE_REVISION_ID: 'rev-1', CHECKSOPS_CONFIG_APPROVAL: approvalPhrase('staging') }, { root, ...liveDeps(targetVariables(LIVE_VARS, PLAN)) }), (error) => error.code === CODES.UNRELATED_MUTATION);
});

test('preflight apply needs the inspect RevisionId and the exact phrase, then issues a config receipt the writer accepts', async () => {
  const root = tmpRepo();
  await assert.rejects(
    preflight({ ...ENV, CHECKSOPS_CONFIG_MODE: 'apply', CHECKSOPS_EXPECTED_LIVE_REVISION_ID: 'rev-1', CHECKSOPS_CONFIG_APPROVAL: 'apply please' }, { root, ...liveDeps() }),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED,
  );
  await assert.rejects(
    preflight({ ...ENV, CHECKSOPS_CONFIG_MODE: 'apply', CHECKSOPS_EXPECTED_LIVE_REVISION_ID: 'stale', CHECKSOPS_CONFIG_APPROVAL: approvalPhrase('staging') }, { root, ...liveDeps() }),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
  const result = await preflight({ ...ENV, CHECKSOPS_CONFIG_MODE: 'apply', CHECKSOPS_EXPECTED_LIVE_REVISION_ID: 'rev-1', CHECKSOPS_CONFIG_APPROVAL: approvalPhrase('staging') }, { root, ...liveDeps() });
  assert.equal(result.state, 'READY');
  const receipt = JSON.parse(fs.readFileSync(result.authorization.receiptFile, 'utf8'));
  assert.equal(receipt.deployment_type, CONFIG_DEPLOYMENT_TYPE);
  assert.deepEqual(receipt.owned_components, [environmentComponent(changeSha256(PLAN))]);
  const input = JSON.parse(fs.readFileSync(result.authorization.configInput, 'utf8'));
  assert.equal(input.change_sha256, changeSha256(PLAN));
  const aws = fakeLambda();
  const applied = await applyLambdaConfig({ ...input, apply: true }, { ...applyCtx(root, aws, input.receipt_path), now: Date.now() });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.deepEqual(aws.state.variables, targetVariables(LIVE_VARS, PLAN));
});

test('production apply needs a staging acceptance reference; verify passes only after the change', async () => {
  assert.throws(() => validateApplyInputs({ environment: 'production', approval: approvalPhrase('production'), stagingAcceptance: '', expectedLiveRevisionId: 'x', liveRevisionId: 'x' }), (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED);
  assert.doesNotThrow(() => validateApplyInputs({ environment: 'production', approval: approvalPhrase('production'), stagingAcceptance: 'https://github.com/michaelcarletta-cmd/ChecksOps/pull/1', expectedLiveRevisionId: 'x', liveRevisionId: 'x' }));
  assert.equal(approvalPhrase('production'), 'APPLY API CONFIGURATION TO PRODUCTION');
  const root = tmpRepo();
  await assert.rejects(preflight({ ...ENV, CHECKSOPS_CONFIG_MODE: 'verify' }, { root, ...liveDeps() }), (error) => error.code === CODES.DEPLOYMENT_COLLISION);
  const verified = await preflight({ ...ENV, CHECKSOPS_CONFIG_MODE: 'verify' }, { root, ...liveDeps(targetVariables(LIVE_VARS, PLAN)) });
  assert.equal(verified.state, 'VERIFIED');
});

// ---- Credential-like removal: the plan and every output carry hashes only. ----

const SECRET_VALUE = 'sekret-VALUE-123';
const OTHER_SECRET = 'other-KEEP-secret-456';
const SECRET_SHA = createHash('sha256').update(Buffer.from(SECRET_VALUE, 'utf8')).digest('hex');
const SECRET_LIVE = { ...LIVE_VARS, CHECKSOPS_DB_BRIDGE_TOKEN: SECRET_VALUE, OTHER_API_KEY: OTHER_SECRET };
const SECRET_PLAN = {
  function_name: 'checksops-staging-api',
  status: 'accepted',
  set: { AWS_MOOV_ONBOARDING_PRODUCTION_ENABLED: { from: 'false', to: 'true' } },
  unset: { OLD_FLAG: 'yes', CHECKSOPS_DB_BRIDGE_TOKEN: { from_sha256: SECRET_SHA } },
};
const leaks = (value) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.includes(SECRET_VALUE) || text.includes(OTHER_SECRET);
};
const CREDENTIAL_ROW_KEYS = ['credential', 'from_sha256', 'key', 'live_sha256', 'op', 'status'];

test('a credential-like unset with from_sha256 is READY on a matching live hash, ALREADY_ACCEPTED when absent, and a hash-only collision otherwise', () => {
  assert.equal(valueSha256(SECRET_VALUE), SECRET_SHA);
  const ready = evaluateConfigChange({ plan: planFor(SECRET_PLAN), environment: 'staging', liveVariables: SECRET_LIVE });
  assert.equal(ready.ok, true, ready.message);
  assert.equal(ready.details.state, 'READY');
  const row = ready.details.changes.find((change) => change.key === 'CHECKSOPS_DB_BRIDGE_TOKEN');
  assert.deepEqual(Object.keys(row).sort(), CREDENTIAL_ROW_KEYS);
  assert.deepEqual(row, { key: 'CHECKSOPS_DB_BRIDGE_TOKEN', op: 'unset', credential: true, from_sha256: SECRET_SHA, live_sha256: SECRET_SHA, status: 'ready' });
  // The writer still gets the full intended map: the token is gone, the unrelated credential is carried over.
  assert.equal(Object.hasOwn(ready.details.target, 'CHECKSOPS_DB_BRIDGE_TOKEN'), false);
  assert.equal(ready.details.target.OTHER_API_KEY, OTHER_SECRET);
  assert.deepEqual(ready.details.target, targetVariables(SECRET_LIVE, planSection(planFor(SECRET_PLAN), 'staging')));
  // ...but the map is not enumerable, so no serialization of the evaluation carries it.
  assert.equal(leaks(ready), false);
  assert.equal(leaks({ ...ready.details }), false);

  const done = evaluateConfigChange({ plan: planFor(SECRET_PLAN), environment: 'staging', liveVariables: ready.details.target });
  assert.equal(done.ok, true, done.message);
  assert.equal(done.details.state, 'ALREADY_ACCEPTED');
  assert.deepEqual(done.details.changes.find((change) => change.key === 'CHECKSOPS_DB_BRIDGE_TOKEN'),
    { key: 'CHECKSOPS_DB_BRIDGE_TOKEN', op: 'unset', credential: true, from_sha256: SECRET_SHA, live_sha256: null, status: 'already_accepted' });
  assert.equal(leaks(done), false);

  const rotated = evaluateConfigChange({ plan: planFor(SECRET_PLAN), environment: 'staging', liveVariables: { ...SECRET_LIVE, CHECKSOPS_DB_BRIDGE_TOKEN: 'sekret-ROTATED-999' } });
  assert.equal(rotated.code, CODES.DEPLOYMENT_COLLISION);
  assert.deepEqual(rotated.details.problems, [{
    code: CODES.DEPLOYMENT_COLLISION, reason: 'live_value_mismatch', key: 'CHECKSOPS_DB_BRIDGE_TOKEN', credential: true,
    expected_live_sha256: SECRET_SHA, live_sha256: valueSha256('sekret-ROTATED-999'),
  }]);
  assert.ok(!JSON.stringify(rotated).includes('sekret-ROTATED-999'));
  assert.equal(leaks(rotated), false);
});

test('a credential-like unset must be exactly { from_sha256 }: a plain value is refused without echoing it', () => {
  const evaluate = (unset) => evaluateConfigChange({ plan: planFor({ ...EMPTY, unset }), environment: 'staging', liveVariables: SECRET_LIVE });
  const plain = evaluate({ CHECKSOPS_DB_BRIDGE_TOKEN: SECRET_VALUE });
  assert.equal(plain.code, CODES.UNRELATED_MUTATION);
  assert.match(plain.message, /from_sha256/);
  assert.deepEqual(plain.details, { environment: 'staging', key: 'CHECKSOPS_DB_BRIDGE_TOKEN' });
  assert.equal(leaks(plain), false);
  assert.throws(() => planSection(planFor({ ...EMPTY, unset: { AWS_PLAID_WEBHOOK_SECRET: 'whsec' } }), 'staging'), (error) => error.code === CODES.UNRELATED_MUTATION && !JSON.stringify(error.details).includes('whsec'));
  for (const entry of [{ from_sha256: 'abc' }, { from_sha256: SECRET_SHA.toUpperCase() }, { from_sha256: SECRET_SHA, from: SECRET_VALUE }, {}, null, [SECRET_SHA], 7]) {
    const result = evaluate({ CHECKSOPS_DB_BRIDGE_TOKEN: entry });
    assert.equal(result.code, CODES.INVALID_MANIFEST, JSON.stringify(entry));
    assert.equal(leaks(result), false);
  }
  // The hashed form is for credential-like keys only; ordinary keys keep the exact string.
  assert.equal(evaluate({ OLD_FLAG: { from_sha256: SECRET_SHA } }).code, CODES.INVALID_MANIFEST);
  // set still refuses credential-like keys, with or without a hash.
  assert.equal(evaluateConfigChange({ plan: planFor({ ...EMPTY, set: { CHECKSOPS_DB_BRIDGE_TOKEN: { from: null, to: 'x' } } }), environment: 'staging', liveVariables: SECRET_LIVE }).code, CODES.UNRELATED_MUTATION);
});

test('the change SHA-256 the receipt owns covers from_sha256; ordinary unsets keep their exact-value form and hash', () => {
  const base = changeSha256(planSection(planFor(SECRET_PLAN), 'staging'));
  const other = { ...SECRET_PLAN, unset: { ...SECRET_PLAN.unset, CHECKSOPS_DB_BRIDGE_TOKEN: { from_sha256: 'f'.repeat(64) } } };
  assert.notEqual(changeSha256(planSection(planFor(other), 'staging')), base);
  const without = { ...SECRET_PLAN, unset: { OLD_FLAG: 'yes' } };
  assert.notEqual(changeSha256(planSection(planFor(without), 'staging')), base);
  // An ordinary unset row is unchanged: exact from and live, compared as strings.
  const plainRow = evaluateConfigChange({ plan: planFor(PLAN), environment: 'staging', liveVariables: LIVE_VARS }).details.changes.find((change) => change.key === 'OLD_FLAG');
  assert.deepEqual(plainRow, { key: 'OLD_FLAG', op: 'unset', from: 'yes', to: null, live: 'yes', status: 'ready' });
  assert.deepEqual(planSection(planFor(PLAN), 'staging').unset, { OLD_FLAG: 'yes' });
});

test('with a credential in the live environment, no inspect, diff file, apply, writer or verify output carries its value', async () => {
  // Empty plan: names, plus a SHA-256 per credential-like key for the plan author to copy.
  const emptyRoot = tmpRepo(EMPTY);
  const pending = await preflight({ ...ENV, CHECKSOPS_CONFIG_MODE: 'inspect' }, { root: emptyRoot, ...liveDeps(SECRET_LIVE) });
  assert.equal(pending.state, 'PENDING_PLAN');
  assert.deepEqual(pending.live_credential_sha256, { CHECKSOPS_DB_BRIDGE_TOKEN: SECRET_SHA, OTHER_API_KEY: valueSha256(OTHER_SECRET) });
  const pendingDiff = fs.readFileSync(path.join(emptyRoot, '.deployment-guard/config-diff-staging.json'), 'utf8');
  assert.ok(pendingDiff.includes(SECRET_SHA));
  assert.equal(leaks(pending), false);
  assert.equal(leaks(pendingDiff), false);

  // Filled plan: inspect READY, the diff file and the result carry hashes only.
  const root = tmpRepo(SECRET_PLAN);
  const inspected = await preflight({ ...ENV, CHECKSOPS_CONFIG_MODE: 'inspect' }, { root, ...liveDeps(SECRET_LIVE) });
  assert.equal(inspected.state, 'READY');
  assert.equal(inspected.live_credential_sha256.CHECKSOPS_DB_BRIDGE_TOKEN, SECRET_SHA);
  assert.deepEqual(Object.keys(inspected.changes.find((change) => change.key === 'CHECKSOPS_DB_BRIDGE_TOKEN')).sort(), CREDENTIAL_ROW_KEYS);
  assert.equal(leaks(inspected), false);
  assert.equal(leaks(fs.readFileSync(path.join(root, '.deployment-guard/config-diff-staging.json'), 'utf8')), false);

  // Drift: BLOCKED inspect and the collision diff carry hashes only.
  const drifted = await preflight({ ...ENV, CHECKSOPS_CONFIG_MODE: 'inspect' }, { root, ...liveDeps({ ...SECRET_LIVE, CHECKSOPS_DB_BRIDGE_TOKEN: 'sekret-VALUE-1234' }) });
  assert.equal(drifted.state, 'BLOCKED');
  assert.ok(!JSON.stringify(drifted).includes('sekret-VALUE-1234'));
  assert.equal(leaks(drifted), false);

  // Verify before the change: the thrown error's details are hash-only.
  await assert.rejects(preflight({ ...ENV, CHECKSOPS_CONFIG_MODE: 'verify' }, { root, ...liveDeps(SECRET_LIVE) }), (error) => {
    assert.equal(error.code, CODES.DEPLOYMENT_COLLISION);
    assert.equal(leaks({ message: error.message, details: error.details }), false);
    return true;
  });

  // Apply: receipt, config input and the writer's result never carry the value.
  const authorized = await preflight({ ...ENV, CHECKSOPS_CONFIG_MODE: 'apply', CHECKSOPS_EXPECTED_LIVE_REVISION_ID: 'rev-1', CHECKSOPS_CONFIG_APPROVAL: approvalPhrase('staging') }, { root, ...liveDeps(SECRET_LIVE) });
  assert.equal(authorized.state, 'READY');
  assert.equal(leaks(authorized), false);
  const input = JSON.parse(fs.readFileSync(authorized.authorization.configInput, 'utf8'));
  assert.equal(leaks(input), false);
  assert.equal(leaks(fs.readFileSync(authorized.authorization.receiptFile, 'utf8')), false);
  const aws = fakeLambda({ variables: SECRET_LIVE });
  const applied = await applyLambdaConfig({ ...input, apply: true }, { ...applyCtx(root, aws, input.receipt_path), now: Date.now() });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(Object.hasOwn(aws.state.variables, 'CHECKSOPS_DB_BRIDGE_TOKEN'), false);
  assert.equal(aws.state.variables.OTHER_API_KEY, OTHER_SECRET);
  assert.deepEqual(applied.details.changes.map((row) => [row.key, row.op, row.status]), [
    ['AWS_MOOV_ONBOARDING_PRODUCTION_ENABLED', 'set', 'ready'], ['OLD_FLAG', 'unset', 'ready'], ['CHECKSOPS_DB_BRIDGE_TOKEN', 'unset', 'ready'],
  ]);
  assert.equal(leaks(applied), false);

  // Verify after the change passes and carries hashes only.
  const verified = await preflight({ ...ENV, CHECKSOPS_CONFIG_MODE: 'verify' }, { root, ...liveDeps(aws.state.variables) });
  assert.equal(verified.state, 'VERIFIED');
  assert.equal(leaks(verified), false);
});

test('the writer refuses a credential that changed since the plan, and its failure carries hashes only', async () => {
  const root = tmpRepo(SECRET_PLAN);
  const receipt = issueConfigReceipt(root, { section: planSection(planFor(SECRET_PLAN), 'staging') });
  const aws = fakeLambda({ variables: { ...SECRET_LIVE, CHECKSOPS_DB_BRIDGE_TOKEN: 'sekret-ROTATED-999' } });
  const result = await applyLambdaConfig(applyInput(receipt), applyCtx(root, aws, receipt.file));
  assert.equal(result.code, CODES.DEPLOYMENT_COLLISION);
  assert.ok(!JSON.stringify(result).includes('sekret-ROTATED-999'));
  assert.equal(leaks(result), false);
  assert.equal(aws.state.calls.some(([name]) => name === 'updateFunctionConfiguration'), false);
  // A hand-built plan that carries the plain value is refused before anything is read or written.
  const plain = { ...SECRET_PLAN, unset: { ...SECRET_PLAN.unset, CHECKSOPS_DB_BRIDGE_TOKEN: SECRET_VALUE } };
  const plainResult = await applyLambdaConfig(applyInput(receipt, { plan: plain }), applyCtx(root, fakeLambda({ variables: SECRET_LIVE }), receipt.file));
  assert.equal(plainResult.code, CODES.UNRELATED_MUTATION);
  assert.equal(leaks(plainResult), false);
});

test('the committed plan records login MFA on in staging (run 42283026717); staging keeps it in history', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  // The partner webhook sender plan (inspect 48411665091) moved it into history[4] verbatim.
  const row = { function_name: raw.environments.staging.function_name, ...raw.environments.staging.history[4] };
  assert.deepEqual(Object.keys(raw.environments.staging.history[4]), ['inspect', 'applied']);
  assert.equal(row.function_name, 'checksops-staging-api');
  assert.equal(row.inspect.run_id, '42281613835');
  assert.equal(row.inspect.main_commit, '1965d9570aaa1ada0514aa74fcea1aa08a5767de');
  // The inspect read the package the three login MFA overlays left behind.
  assert.equal(row.inspect.live_revision_id, '9aa2fe96-ce60-49ff-9b9a-7ba7885b0f5d');
  assert.equal(row.inspect.live_code_sha256, '9rqeIav9wcbQOUVTJC/TOzianf9suunTmEmoZ6E+W9k=');
  assert.equal(row.inspect.live_configuration_sha256, '35be33d4fc4921a6dc1cdbdbdf6e90b2fcfd90d5114c4e8b86e56d5c3692b3ca');
  assert.equal(row.inspect.live_variable_count, 45);
  for (const evidence of ['42280564417', '42281031310', '42281420033', 'Login MFA - yes for everyone']) assert.ok(row.inspect.notes.includes(evidence), evidence);
  assert.equal(row.applied.run_id, '42283026717');
  assert.equal(row.applied.main_commit, 'fd0776924be2904f2c080989ec4cff6ae5d470ea');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO STAGING');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, '952b8357-228c-437c-944e-05bd3a7375df');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  assert.deepEqual(row.applied.applied_change, { set: { AWS_LOGIN_MFA_REQUIRED: { from: null, to: 'true' } }, unset: {} });
  // The recorded change hash is the one the run's receipt owned.
  assert.equal(changeSha256({ function_name: row.function_name, ...row.applied.applied_change }), row.applied.change_sha256);
  assert.match(row.applied.notes, /"staging MFA works"/);
  // The switch the gate reads, and only the string "true" turns it on.
  const source = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/login-mfa.mjs'), 'utf8');
  assert.match(source, /export const LOGIN_MFA_FLAG = 'AWS_LOGIN_MFA_REQUIRED';/);
  assert.match(source, /export const loginMfaRequired = \(\) => flagTrue\(LOGIN_MFA_FLAG\);/);
});

test('the committed plan records login MFA on in production (run 42293184319); production keeps it in history', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  // Moved to history when the sender change (2026-11-19) was planned.
  const row = { function_name: raw.environments.production.function_name, ...raw.environments.production.history[6] };
  assert.equal(row.function_name, 'checksops-production-prep-api');
  assert.equal(row.inspect.run_id, '42290357692');
  assert.equal(row.inspect.main_commit, '6c2f5a26552ec842ccd6da30eb127a74226f4f20');
  // The inspect read the package the three production login MFA overlays left behind.
  assert.equal(row.inspect.live_revision_id, '52828f5f-5a3d-460f-95e9-329cf723d3a1');
  assert.equal(row.inspect.live_code_sha256, '9rqeIav9wcbQOUVTJC/TOzianf9suunTmEmoZ6E+W9k=');
  assert.equal(row.inspect.live_configuration_sha256, '90840ecde7eefd92832068462bbf1db1c92c3a7bb4317281e246e12a1f2d7178');
  assert.equal(row.inspect.live_variable_count, 49);
  for (const evidence of ['42283495148', '42284228921', '42284721201', '42283026717', 'staging MFA works', 'Login MFA - yes for everyone']) assert.ok(row.inspect.notes.includes(evidence), evidence);
  assert.equal(row.applied.run_id, '42293184319');
  assert.equal(row.applied.main_commit, 'b83f21140881c5f0b7e79ecae58dc80cf7f85a09');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO PRODUCTION');
  assert.equal(row.applied.staging_acceptance, raw.environments.staging.history[4].applied.run_url);
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, 'eb9f5362-3171-41d0-9343-e6074c1885e9');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  // The same switch staging turned on, and nothing else.
  assert.deepEqual(row.applied.applied_change, raw.environments.staging.history[4].applied.applied_change);
  // The recorded change hash is the one the run's receipt owned.
  assert.equal(changeSha256({ function_name: row.function_name, ...row.applied.applied_change }), row.applied.change_sha256);
});

test('the committed plan records the platform sender notify@ with replies to support@ in production (run 44447831441); production keeps it in history', () => {
  // Owner, 2026-11-19: "Send everything from notify@, replies to support@", then "Merge 2012" and
  // "APPLY API CONFIGURATION TO PRODUCTION".
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  // Moved to history when the push sender change (2026-12-04) was planned.
  const row = { function_name: raw.environments.production.function_name, ...raw.environments.production.history[7] };
  assert.equal(row.inspect.run_id, '44445904800');
  assert.equal(row.inspect.main_commit, 'd8d24eea18012bea3974accf59910be05f6cac37');
  // The inspect read the package the endorsement copy notice overlay (run 44386297099) left behind.
  assert.equal(row.inspect.live_revision_id, '7879cc8a-b71d-4c57-9841-fe4c184a9246');
  assert.equal(row.inspect.live_code_sha256, 'RXdhPzXIvGDCBa4LWirOhn/m7Nrz23ZZpVUFR57wkcc=');
  assert.equal(row.inspect.live_configuration_sha256, 'c0dbeaa95f1395a172d56b542d945919e88d48c6c0a01dd1703c04937aeb2246');
  assert.equal(row.inspect.live_variable_count, 50);
  for (const evidence of ['Send everything from notify@, replies to support@', 'ProductionApiSesSend', '#1610']) assert.ok(row.inspect.notes.includes(evidence), evidence);
  assert.equal(row.applied.run_id, '44447831441');
  assert.equal(row.applied.main_commit, '8ef818eac1c4759bbc950c58fb0b892036f753b6');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO PRODUCTION');
  assert.equal(row.applied.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/pull/2012');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, '77244814-d877-4d09-b42f-1f2e8ad835c5');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.configuration_sha256_after, 'b6efe5a9b5a8ae9fb8e40b8b830d65aca660849649dfe40beb78396c8875d919');
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  assert.deepEqual(row.applied.applied_change, {
    set: {
      AWS_EMAIL_FROM: { from: 'ChecksOps <support@checksops.com>', to: 'ChecksOps <notify@checksops.com>' },
      AWS_EMAIL_REPLY_TO: { from: null, to: 'support@checksops.com' },
    },
    unset: {},
  });
  // The recorded change hash is the one the run's receipt owned.
  assert.equal(changeSha256({ function_name: row.function_name, ...row.applied.applied_change }), row.applied.change_sha256);
  for (const evidence of ['Merge 2012', '44447745350', 'LastUpdateStatus Successful']) assert.ok(row.applied.notes.includes(evidence), evidence);
  // The live values now equal the recorded targets: a re-run of the recorded change is ALREADY_ACCEPTED.
  const rerun = evaluateConfigChange({
    plan: { ...raw, environments: { ...raw.environments, production: { ...row, status: 'planned', ...row.applied.applied_change } } },
    environment: 'production',
    liveVariables: { AWS_EMAIL_FROM: 'ChecksOps <notify@checksops.com>', AWS_EMAIL_REPLY_TO: 'support@checksops.com', AWS_EMAIL_MODE: 'ses' },
  });
  assert.equal(rerun.ok, true);
  assert.equal(rerun.details.state, 'ALREADY_ACCEPTED');
  // The keys the mailer reads, and the fallback the reply-to keeps.
  const policy = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/email-policy.mjs'), 'utf8');
  assert.match(policy, /process\.env\.AWS_EMAIL_FROM/);
  assert.match(policy, /process\.env\.AWS_EMAIL_REPLY_TO \|\| 'support@checksops\.com'/);
  // Staging needed no change (it never delivers).
  // (Staging's section records the ClaimTitan field updates flag, apply 51113500210, and starts the next change empty.)
  assertStagingStartsTheNextChangeEmpty();
});

test('the committed plan records the push sender on in production (run 47245047934); production keeps it in history', () => {
  // Owner, 2026-12-03: "build the push sender"; 2026-12-04: "Done, I added the IAM policy", then "Merge 2172 when green"
  // and "APPLY API CONFIGURATION TO PRODUCTION".
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  // The partner webhook sender plan (inspect 48602243307) moved it into history[8] verbatim.
  const row = { function_name: raw.environments.production.function_name, ...raw.environments.production.history[8] };
  assert.deepEqual(Object.keys(raw.environments.production.history[8]), ['inspect', 'applied']);
  assert.equal(row.inspect.run_id, '47242806462');
  assert.equal(row.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47242806462');
  assert.equal(row.inspect.main_commit, '60eecede40a35ba6184de2c8fe836ed755c42d64');
  // The inspect read the package the twelfth production rebuild left behind (apply run 47216240312).
  assert.equal(row.inspect.live_revision_id, 'c13731c0-8498-4698-8a7e-fa89ad9a1707');
  assert.equal(row.inspect.live_code_sha256, '03/lTkHhU/+qZw/MZEAsJPbaY3eZ9opOCPrT29/j5Zk=');
  assert.equal(row.inspect.live_configuration_sha256, '019c2e3a6ee9dc49b9578c0148725c31cb3ad8e7f2acdd872781f578a2ba6ebd');
  assert.equal(row.inspect.live_variable_count, 51);
  // (The twelfth production rebuild section is history[11] since the thirteenth, inspect 47383818208.)
  const rebuild = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.production.history[11];
  assert.equal(rebuild.applied.run_id, '47216240312');
  assert.equal(rebuild.applied.revision_id_after, row.inspect.live_revision_id);
  assert.equal(rebuild.applied.code_sha256_after, row.inspect.live_code_sha256);
  for (const evidence of ['build the push sender', 'Done, I added the IAM policy', 'PushApnsProductionSecretRead', 'checksops/production/apns-9aGvKp', '47216240312', '#2167', '47240403003', 'staging acceptance is this plan PR', 'Rollback']) {
    assert.ok(row.inspect.notes.includes(evidence), evidence);
  }
  assert.equal(row.applied.run_id, '47245047934');
  assert.equal(row.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47245047934');
  assert.equal(row.applied.main_commit, 'c9af1b3e046ab1ee1c6b1851370bebadc9a59762');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO PRODUCTION');
  assert.equal(row.applied.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/pull/2172');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, '76fd8805-c516-4323-9e91-9209b4abafd5');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.configuration_sha256_after, 'ff148f163e0dbcc58f9779b47f085b50b6427ddbf2f8a488ec777f5f66e12f7d');
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  const appliedChange = {
    set: {
      AWS_PUSH_SENDER_ENABLED: { from: null, to: 'true' },
      AWS_PUSH_APNS_ENVIRONMENT: { from: null, to: 'production' },
    },
    unset: {},
  };
  assert.deepEqual(row.applied.applied_change, appliedChange);
  // The recorded change hash is the one the run's receipt owned.
  assert.equal(changeSha256({ function_name: row.function_name, ...row.applied.applied_change }), row.applied.change_sha256);
  for (const evidence of ['Merge 2172 when green', '47244802182', '53 variables', 'LastUpdateStatus Successful']) {
    assert.ok(row.applied.notes.includes(evidence), evidence);
  }
  // Re-running the recorded change: ALREADY_ACCEPTED on the live targets, a collision if either key drifted.
  const replay = { ...raw, environments: { ...raw.environments, production: { ...row, status: 'planned', ...appliedChange } } };
  const ready = evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: { AWS_EMAIL_MODE: 'ses' } });
  assert.equal(ready.ok, true);
  assert.equal(ready.details.state, 'READY');
  const done = evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: { AWS_PUSH_SENDER_ENABLED: 'true', AWS_PUSH_APNS_ENVIRONMENT: 'production' } });
  assert.equal(done.ok, true);
  assert.equal(done.details.state, 'ALREADY_ACCEPTED');
  const drifted = evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: { AWS_PUSH_SENDER_ENABLED: 'false' } });
  assert.equal(drifted.ok, false);
  // The keys the sender reads, and the secret the production environment name picks.
  const sender = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/push-sender.mjs'), 'utf8');
  assert.match(sender, /process\.env\.AWS_PUSH_SENDER_ENABLED \|\| ''\) === 'true'/);
  assert.match(sender, /APNS_SECRET_IDS\[String\(process\.env\.AWS_PUSH_APNS_ENVIRONMENT \|\| ''\)\]/);
  const apns = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/apns.mjs'), 'utf8');
  assert.match(apns, /production: 'checksops\/production\/apns'/);
  // Neither key is credential-like, and staging needed no change (no APNs secret; the app's aps-environment is production).
  for (const key of Object.keys(appliedChange.set)) assert.doesNotMatch(key, /SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|TOKEN|CREDENTIAL/);
  // (Staging's section records the ClaimTitan field updates flag, apply 51113500210, and starts the next change empty.)
  assertStagingStartsTheNextChangeEmpty();
});

test('the committed plan records the partner webhook sender flags on in staging (inspect 48411665091, apply 48415859001); staging keeps it in history', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  // The auto-deposit dry run flag plan (inspect 49440808476) moved it into history[5] verbatim.
  const row = { function_name: raw.environments.staging.function_name, ...raw.environments.staging.history[5] };
  assert.deepEqual(Object.keys(raw.environments.staging.history[5]), ['inspect', 'applied']);
  assert.equal(row.function_name, 'checksops-staging-api');
  assert.equal(raw.environments.staging.history.length, 15);
  assert.equal(row.inspect.run_id, '48411665091');
  assert.equal(row.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/48411665091');
  assert.equal(row.inspect.main_commit, '338e3d1ef7f1f4a1b3852f899cc39b937c0d9063');
  assert.equal(row.inspect.live_revision_id, 'e541441d-2efe-4a01-930b-eeb96a3bcc02');
  assert.equal(row.inspect.live_code_sha256, 'VvBVrNFLXgcJsip5yc4fFlsRmD24MSJYO9ql4TBT0GY=');
  assert.equal(row.inspect.live_configuration_sha256, '784750fbeaacddd60d2eb415a96be96871b279cf39f4ecb35b6df6808108fc03');
  assert.equal(row.inspect.live_variable_count, 46);
  for (const evidence of ['Build the webhook sender next', 'If that\'s next then yes', 'Start enable flag', '148688664587', 'PENDING_PLAN', '48383258836', '#2318', '#2319', '2901c9da-46b6-4f57-a0e2-bc5109503054', 'partner_webhook_sender_disabled', 'does not trace', 'APPLY API CONFIGURATION TO STAGING', 'Planning only until applied', 'Not verified by this record', 'Production is not touched', 'history[4]']) {
    assert.ok(row.inspect.notes.includes(evidence), evidence);
  }
  // The apply: the same RevisionId and configuration the inspect read, the code untouched.
  assert.equal(row.applied.run_id, '48415859001');
  assert.equal(row.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/48415859001');
  assert.equal(row.applied.main_commit, '12d3c001cfe417a67a307299daa78147cc97a2d5');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO STAGING');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, 'af5994aa-e9b7-43c6-82ad-fd8d3c3d872b');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.configuration_sha256_after, '37d4adc451fd112ac0a12276c4336254dc4079c2bddac2495311d7566e6a2f8b');
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  assert.equal(row.applied.applied_at, '2026-12-09T22:03:03.519Z');
  assert.deepEqual(row.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  assert.deepEqual(row.applied.applied_change, {
    set: {
      AWS_PARTNER_WEBHOOK_ENVIRONMENT: { from: null, to: 'staging' },
      AWS_PARTNER_WEBHOOK_SENDER_ENABLED: { from: null, to: 'true' },
    },
    unset: {},
  });
  assert.deepEqual(Object.keys(row.applied.applied_change.set), PARTNER_WEBHOOK_KEYS);
  // The recorded change hash is the one the repo's own function derives from the applied change.
  assert.equal(row.applied.change_sha256, changeSha256({ function_name: row.function_name, ...row.applied.applied_change }));
  for (const evidence of ['Should I merge PR 2320 now?', '48415255004', '148703620405', '66ea38d7d99ae1b247caecb492913f56ac89369b8cae2b0a29954e06fd868630', '48 variables', 'Not verified by this record', 'Production is not touched']) {
    assert.ok(row.applied.notes.includes(evidence), evidence);
  }
  // The live package is the one the sixteenth staging rebuild's apply recorded (history[15] since the seventeenth section,
  // inspect 49187725360).
  const rebuild = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.staging.history[15];
  assert.equal(rebuild.applied.run_id, '48383258836');
  assert.equal(row.inspect.live_code_sha256, rebuild.applied.code_sha256_after);
  assert.equal(row.inspect.live_revision_id, rebuild.applied.revision_id_after);
  // The switches the sender reads: only the string "true" turns it on, and "staging" names the staging secret.
  const source = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/partner-webhook-sender.mjs'), 'utf8');
  assert.match(source, /export const partnerWebhookSenderEnabled = \(\) => String\(process\.env\.AWS_PARTNER_WEBHOOK_SENDER_ENABLED \|\| ''\) === 'true';/);
  assert.match(source, /export const partnerWebhookSecretId = \(\) => PARTNER_WEBHOOK_SECRET_IDS\[String\(process\.env\.AWS_PARTNER_WEBHOOK_ENVIRONMENT \|\| ''\)\] \|\| null;/);
  // The applied change, replayed: READY with neither key live, ALREADY_ACCEPTED with both, a collision on another value.
  const replay = { ...raw, environments: { ...raw.environments, staging: { ...row, ...row.applied.applied_change } } };
  const ready = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: { KEEP: '1' } });
  assert.equal(ready.ok, true, ready.message);
  assert.equal(ready.details.state, 'READY');
  assert.deepEqual(ready.details.target, { KEEP: '1', AWS_PARTNER_WEBHOOK_ENVIRONMENT: 'staging', AWS_PARTNER_WEBHOOK_SENDER_ENABLED: 'true' });
  assert.equal(evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: ready.details.target }).details.state, 'ALREADY_ACCEPTED');
  const collision = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: { KEEP: '1', AWS_PARTNER_WEBHOOK_ENVIRONMENT: 'production' } });
  assert.equal(collision.ok, false);
  assert.equal(collision.code, CODES.DEPLOYMENT_COLLISION);
  // Production's section records the same two keys with its own environment name (apply 48606344958), checked below
  // (history[9] since the production practice-run flags plan, inspect 49789450235).
  const production = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8')).environments.production;
  assert.deepEqual(Object.keys(production.history[9].applied.applied_change.set), PARTNER_WEBHOOK_KEYS);
});

test('the committed plan records the auto-deposit dry run flag on in staging (inspect 49440808476, apply 49445452196); staging keeps it in history', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  // The auto-payout dry run flag plan (inspect 49607748729) moved it into history[6] verbatim.
  const row = { function_name: raw.environments.staging.function_name, ...raw.environments.staging.history[6] };
  assert.deepEqual(Object.keys(raw.environments.staging.history[6]), ['inspect', 'applied']);
  assert.equal(row.function_name, 'checksops-staging-api');
  assert.doesNotMatch('AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED', /SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|TOKEN|CREDENTIAL/);
  assert.equal(raw.environments.staging.history.length, 15);
  assert.equal(raw.environments.staging.history[5].applied.run_id, '48415859001');
  assert.equal(row.inspect.run_id, '49440808476');
  assert.equal(row.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49440808476');
  assert.equal(row.inspect.main_commit, 'e1ca97d5f84720bfd3282eb728e13240c2d6def8');
  assert.equal(row.inspect.live_configuration_sha256, '7b467c68c1a12c464059000ba83157d823b3fce52224f864511403d81923ada4');
  assert.equal(row.inspect.live_variable_count, 48);
  // The apply: the same RevisionId and configuration the inspect read, the code untouched.
  assert.equal(row.applied.run_id, '49445452196');
  assert.equal(row.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49445452196');
  assert.equal(row.applied.main_commit, '3514de6b6c3fefa11621b0e4c3a348416027f65b');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO STAGING');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, '954daf6e-b3c8-4492-869d-5f10557ef31d');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.configuration_sha256_after, '6d279d61b589556624d5fce31d5ac404ea31dae7de612737affc350319889ff6');
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  assert.equal(row.applied.applied_at, '2026-12-15T02:17:40.549Z');
  assert.deepEqual(row.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  assert.deepEqual(row.applied.applied_change, { set: { AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED: { from: null, to: 'true' } }, unset: {} });
  // The recorded change hash is the one the repo's own function derives from the applied change.
  assert.equal(row.applied.change_sha256, changeSha256({ function_name: row.function_name, ...row.applied.applied_change }));
  for (const evidence of ['APPLY API CONFIGURATION TO STAGING', 'Merge 2412 when green', '49445358921', '152205318191', '1ce98f56251f3b335fc2b8306fda94d89eecd328aeff7118d3ec912cb7922fdf', '49 variables', 'Not verified by this record', 'Production is not touched', 'Rollback']) {
    assert.ok(row.applied.notes.includes(evidence), evidence);
  }
  for (const evidence of ['Yes build dry-run auto-deposit job next', 'Then turn on the dry-run job on staging', '152189470753', 'PENDING_PLAN', '49439797541', 'auto_deposit_dry_run_disabled', 'READ ONLY', 'does not trace', 'platform-owner actor', 'APPLY API CONFIGURATION TO STAGING', 'Planning only until applied', 'Not verified by this record', 'Production is not touched', 'Rollback', 'history[5]']) {
    assert.ok(row.inspect.notes.includes(evidence), evidence);
  }
  // The live package is the one the twentieth staging rebuild put live (its plan section's candidate ZIP; a Lambda
  // CodeSha256 is the base64 of the package's SHA-256).
  const rebuild = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.staging;
  const twentieth = [rebuild, ...rebuild.history].find((entry) => entry.inspect?.run_id === '49437482411');
  assert.equal(Buffer.from(row.inspect.live_code_sha256, 'base64').toString('hex'), twentieth.inspect.candidate_zip_sha256);
  assert.equal(twentieth.added['auto-deposit-dry-run.mjs'].length, 64);
  // The switch the job reads: only "true" turns it on.
  const source = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/auto-deposit-dry-run.mjs'), 'utf8');
  assert.match(source, /String\(process\.env\.AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED \|\| ''\)\.trim\(\)\.toLowerCase\(\) === 'true'/);
  // The applied change, replayed: READY while the key is absent, ALREADY_ACCEPTED once it is "true", a collision on another value.
  const replay = { ...raw, environments: { ...raw.environments, staging: { ...row, ...row.applied.applied_change } } };
  const ready = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: { KEEP: '1' } });
  assert.equal(ready.ok, true, ready.message);
  assert.equal(ready.details.state, 'READY');
  assert.deepEqual(ready.details.target, { KEEP: '1', AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED: 'true' });
  assert.equal(evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: ready.details.target }).details.state, 'ALREADY_ACCEPTED');
  const collision = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: { KEEP: '1', AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED: 'false' } });
  assert.equal(collision.ok, false);
  assert.equal(collision.code, CODES.DEPLOYMENT_COLLISION);
  // Production applied the same key on (inspect 49789450235, apply 49792465608; history[10]), checked below.
  assert.deepEqual(raw.environments.production.history[10].applied.applied_change.set.AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED, { from: null, to: 'true' });
});

test('the committed plan records the auto-payout dry run flag on in staging (inspect 49607748729, apply 49611429093); staging keeps it in history', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  // The automatic check deposit flag plan (inspect 49635660460) moved it into history[7] verbatim.
  const row = { function_name: raw.environments.staging.function_name, ...raw.environments.staging.history[7] };
  assert.deepEqual(Object.keys(raw.environments.staging.history[7]), ['inspect', 'applied']);
  assert.equal(row.function_name, 'checksops-staging-api');
  assert.doesNotMatch('AWS_AUTO_PAYOUT_DRY_RUN_ENABLED', /SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|TOKEN|CREDENTIAL/);
  assert.equal(raw.environments.staging.history.length, 15);
  assert.equal(raw.environments.staging.history[6].applied.run_id, '49445452196');
  assert.equal(row.inspect.run_id, '49607748729');
  assert.equal(row.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49607748729');
  assert.equal(row.inspect.main_commit, 'a1a9bfb97935734f20227ed18b17c08a02d61518');
  assert.equal(row.inspect.live_revision_id, 'f1d5a6ed-7710-4433-9f5a-cff26da51364');
  assert.equal(row.inspect.live_configuration_sha256, 'e5ccbc0b2dcbe07e4404df812dc70ea5ca43f1f77cc2cd91dfe497b21b417ce4');
  assert.equal(row.inspect.live_variable_count, 49);
  // The apply: the same RevisionId and configuration the inspect read, the code untouched.
  assert.equal(row.applied.run_id, '49611429093');
  assert.equal(row.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49611429093');
  assert.equal(row.applied.main_commit, 'c34b839b011b67b66e27bbf8dfbcd64fe8fad31e');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO STAGING');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, '6fc296fe-f163-4a62-a244-268e90520fe4');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.configuration_sha256_after, '111bed35e516c0950a8b539870526112d67705c95edbc1ce27df8a38940ed406');
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  assert.equal(row.applied.applied_at, '2026-12-15T18:10:08.119Z');
  assert.deepEqual(row.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  assert.deepEqual(row.applied.applied_change, { set: { AWS_AUTO_PAYOUT_DRY_RUN_ENABLED: { from: null, to: 'true' } }, unset: {} });
  // The recorded change hash is the one the repo's own function derives from the applied change (and the one the runs printed).
  assert.equal(row.applied.change_sha256, 'eab197c0e69070602f35badb6c1fe66266a97c390449eb7f3423f3b66622cc1a');
  assert.equal(row.applied.change_sha256, changeSha256({ function_name: row.function_name, ...row.applied.applied_change }));
  // The owner's phrase came after the plan was written: the inspect notes keep what was true then, the apply notes say so.
  for (const evidence of ['Yes to merging the flag plan Pr and APPLY API CONFIGURATION TO STAGING', 'given after the plan was written', '#2443', 'c34b839', '7c09576', '49611263095', '152780927834', '152781529238', 'github-staging-config-49611429093', 'ba131080936b3c3de8ecd412a31ceddbaf885471304ec7908680c8bb1c747e4e', 'ced83e66-4f24-4bff-8cde-2d22b46508e4', '50 variables', 'has not yet been seen to run with the flag on', '18:30 UTC', 'Not verified by this record', 'Production is not touched', 'Rollback']) {
    assert.ok(row.applied.notes.includes(evidence), evidence);
  }
  for (const evidence of ['Then deploy the practice-mode job to staging', 'CREATE AUTO PAYOUT DRY RUN SCHEDULE IN STAGING', 'The owner has not yet given the apply phrase APPLY API CONFIGURATION TO STAGING', 'the apply waits for it', '152768304085', 'PENDING_PLAN', '49606788394', '49607252640', 'ops/auto-payout-dry-run-schedule.md', 'auto_payout_dry_run_disabled', 'READ ONLY', 'aws_auto_payouts_claim', 'does not trace', 'platform-owner actor', '2eff5f1a-929d-4ce3-9a8b-cd96b98df42a', 'cron(0/30 * * * ? *)', 'Planning only until applied', 'Not verified by this record', 'Production is not touched', 'Rollback', 'history[6]']) {
    assert.ok(row.inspect.notes.includes(evidence), evidence);
  }
  // The live package is the one the twenty-fifth staging rebuild put live (its plan section's candidate ZIP and its
  // apply's after state; a Lambda CodeSha256 is the base64 of the package's SHA-256).
  const rebuild = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.staging;
  const twentyFifth = [rebuild, ...rebuild.history].find((entry) => entry.inspect?.run_id === '49603094722');
  assert.equal(Buffer.from(row.inspect.live_code_sha256, 'base64').toString('hex'), twentyFifth.inspect.candidate_zip_sha256);
  assert.equal(twentyFifth.added['auto-payout-dry-run.mjs'].length, 64);
  // The switch the job reads: only the exact string "true" turns it on.
  const source = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/auto-payout-dry-run.mjs'), 'utf8');
  assert.match(source, /export const autoPayoutDryRunEnabled = \(\) => process\.env\.AWS_AUTO_PAYOUT_DRY_RUN_ENABLED === 'true';/);
  assert.match(source, /if \(!autoPayoutDryRunEnabled\(\)\) return refused\(403, 'auto_payout_dry_run_disabled'\);/);
  // The applied change, replayed: READY while the key is absent, ALREADY_ACCEPTED once it is "true", a collision on another value.
  const replay = { ...raw, environments: { ...raw.environments, staging: { ...row, ...row.applied.applied_change } } };
  const ready = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: { KEEP: '1', AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED: 'true' } });
  assert.equal(ready.ok, true, ready.message);
  assert.equal(ready.details.state, 'READY');
  assert.deepEqual(ready.details.target, { KEEP: '1', AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED: 'true', AWS_AUTO_PAYOUT_DRY_RUN_ENABLED: 'true' });
  assert.equal(evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: ready.details.target }).details.state, 'ALREADY_ACCEPTED');
  const collision = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: { KEEP: '1', AWS_AUTO_PAYOUT_DRY_RUN_ENABLED: 'false' } });
  assert.equal(collision.ok, false);
  assert.equal(collision.code, CODES.DEPLOYMENT_COLLISION);
  // Production applied the same key on (inspect 49789450235, apply 49792465608; history[10]), checked below.
  assert.deepEqual(raw.environments.production.history[10].applied.applied_change.set.AWS_AUTO_PAYOUT_DRY_RUN_ENABLED, { from: null, to: 'true' });
});

test('the committed plan records the automatic check deposit flag on in staging (inspect 49635660460, apply 49646007170); staging keeps it in history', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  // The automatic payout flag plan (inspect 49651649489) moved it into history[8] verbatim.
  const row = { function_name: raw.environments.staging.function_name, ...raw.environments.staging.history[8] };
  assert.deepEqual(Object.keys(raw.environments.staging.history[8]), ['inspect', 'applied']);
  assert.equal(row.function_name, 'checksops-staging-api');
  assert.doesNotMatch('AWS_AUTO_DEPOSIT_ENABLED', /SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|TOKEN|CREDENTIAL/);
  assert.equal(raw.environments.staging.history.length, 15);
  assert.equal(raw.environments.staging.history[7].applied.run_id, '49611429093');
  assert.equal(row.inspect.run_id, '49635660460');
  assert.equal(row.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49635660460');
  assert.equal(row.inspect.main_commit, '5a6b86f24ea2d595005263237ecb3ebbb4cfd9bc');
  assert.equal(row.inspect.live_revision_id, '4d147efd-bf9b-4d67-b94c-58f8fedecd86');
  assert.equal(row.inspect.live_configuration_sha256, 'e291e0c36f456029d93aeb9c10f51cd4360ad42c2c9e668f5f02bac3cd14bb56');
  assert.equal(row.inspect.live_variable_count, 50);
  // One more variable than nothing: the previous section's apply left 50, and this key is not among them.
  assert.notEqual(row.inspect.live_configuration_sha256, raw.environments.staging.history[7].applied.configuration_sha256_after);
  // The apply: the same RevisionId and configuration the inspect read, the code untouched.
  assert.equal(row.applied.run_id, '49646007170');
  assert.equal(row.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49646007170');
  assert.equal(row.applied.main_commit, '3891611eabc8c4f915f40a752b7dd299269852c4');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO STAGING');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, '5419df5c-b98c-4caf-91d4-3e8a8f195832');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.configuration_sha256_after, 'e3ca01c973d3fe9816f4fe50c11b10239359d3b21394b9561b469a955c6a2fc4');
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  assert.equal(row.applied.applied_at, '2026-12-15T20:59:50.270Z');
  assert.deepEqual(row.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  assert.deepEqual(row.applied.applied_change, { set: { AWS_AUTO_DEPOSIT_ENABLED: { from: null, to: 'true' } }, unset: {} });
  // The recorded change hash is the one the repo's own function derives from the applied change (and the one the runs printed).
  assert.equal(row.applied.change_sha256, 'e96114e8fbc2b1fa0c7311a92b29e06584d5e44973b7ba5e43742d4df9a7d9a1');
  assert.equal(row.applied.change_sha256, changeSha256({ function_name: row.function_name, ...row.applied.applied_change }));
  for (const evidence of ['"APPLY API CONFIGURATION TO STAGING" and "Yes, merge the switch plan and record PRs when green"', '#2451', '3891611', '44723df', '49645868792', '152905070594', '152905575925', 'github-staging-config-49646007170', 'f3607f2e6fda4960d8d3c58689ea8d4e10f4c24d71872326a1551998b14082d5', '297bb11e-8406-4379-9e4f-1bbad2da1252', '51 variables', 'at most one per run', 'The kill switches are this flag and pausing the schedule', 'not_opted_in', 'was not read for this record', 'ops/auto-deposit-schedule.md step 4', 'Not verified by this record', 'Production is not touched', 'Rollback']) {
    assert.ok(row.applied.notes.includes(evidence), evidence);
  }
  for (const evidence of ['Then build the switch and timer for the auto-deposit job', 'the apply phrase "APPLY API CONFIGURATION TO STAGING"', 'Yes, merge the switch plan and record PRs when green', 'CREATE AUTO DEPOSIT SCHEDULE IN STAGING', '152868499131', 'PENDING_PLAN', '49634774076', '49639336154', '152881643104', 'ops/auto-deposit-schedule.md', 'This is not a practice job', 'submits check deposits with no person pressing the Deposit button', 'opt-in is on (SQL 195)', 'deposit.auto_authorize', 'at most one submit that reached the provider per run', 'provider sandbox', 'two kill switches', 'auto_deposit_disabled', 'does not trace', '2eff5f1a-929d-4ce3-9a8b-cd96b98df42a', 'cron(0/10 * * * ? *)', 'Planning only until applied', 'Not verified by this record', 'not yet recorded on main', 'Production is not touched', 'Rollback', 'history[7]']) {
    assert.ok(row.inspect.notes.includes(evidence), evidence);
  }
  // The live package is the one the twenty-sixth staging rebuild put live (its plan section's candidate ZIP and its
  // apply's after state; a Lambda CodeSha256 is the base64 of the package's SHA-256), and it carries the job.
  const rebuild = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.staging;
  const twentySixth = [rebuild, ...rebuild.history].find((entry) => entry.inspect?.run_id === '49629913566');
  assert.equal(Buffer.from(row.inspect.live_code_sha256, 'base64').toString('hex'), twentySixth.inspect.candidate_zip_sha256);
  assert.equal(row.inspect.live_code_sha256, twentySixth.applied.code_sha256_after);
  assert.equal(row.inspect.live_revision_id, twentySixth.applied.revision_id_after);
  assert.equal(twentySixth.applied.run_id, '49634774076');
  assert.equal(twentySixth.added['auto-deposit.mjs'].length, 64);
  // The switch the job reads: only "true" (trimmed, any letter case) turns it on; off answers 403 before anything else.
  const source = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/auto-deposit.mjs'), 'utf8');
  assert.match(source, /export const autoDepositEnabled = \(\) => \(\n  String\(process\.env\.AWS_AUTO_DEPOSIT_ENABLED \|\| ''\)\.trim\(\)\.toLowerCase\(\) === 'true'\n\);/);
  assert.match(source, /if \(!autoDepositEnabled\(\)\) return refused\(403, 'auto_deposit_disabled'\);/);
  // The runbook names this flag as its own step and as one of the two kill switches.
  const runbook = fs.readFileSync(path.join(REPO_ROOT, 'ops/auto-deposit-schedule.md'), 'utf8');
  assert.match(runbook, /4\. \*\*The flag\*\*: `AWS_AUTO_DEPOSIT_ENABLED=true` on `checksops-staging-api`/);
  assert.ok(runbook.includes('### The two kill switches'));
  // The applied change, replayed: READY while the key is absent, ALREADY_ACCEPTED once it is "true", a collision on another value.
  const replay = { ...raw, environments: { ...raw.environments, staging: { ...row, ...row.applied.applied_change } } };
  const before = { KEEP: '1', AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED: 'true', AWS_AUTO_PAYOUT_DRY_RUN_ENABLED: 'true' };
  const ready = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: before });
  assert.equal(ready.ok, true, ready.message);
  assert.equal(ready.details.state, 'READY');
  assert.deepEqual(ready.details.target, { ...before, AWS_AUTO_DEPOSIT_ENABLED: 'true' });
  assert.equal(evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: ready.details.target }).details.state, 'ALREADY_ACCEPTED');
  const collision = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: { ...before, AWS_AUTO_DEPOSIT_ENABLED: 'false' } });
  assert.equal(collision.ok, false);
  assert.equal(collision.code, CODES.DEPLOYMENT_COLLISION);
  // Production recorded the same key on (inspect 49812802753, apply 49818248843; history[11]), checked in its own test.
  assert.deepEqual(raw.environments.production.history[11].applied.applied_change.set.AWS_AUTO_DEPOSIT_ENABLED, { from: null, to: 'true' });
  assert.equal(raw.environments.production.history[11].applied.applied_change.unset.AWS_AUTO_DEPOSIT_ENABLED, undefined);
});

test('the committed plan records the automatic payout flag on in staging (inspect 49651649489, apply 49661153022); staging keeps it in history', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  // The endorsement auto-advance flag plan (inspect 49669505619) moved it into history[9] verbatim.
  const row = { function_name: raw.environments.staging.function_name, ...raw.environments.staging.history[9] };
  assert.deepEqual(Object.keys(raw.environments.staging.history[9]), ['inspect', 'applied']);
  assert.equal(row.function_name, 'checksops-staging-api');
  assert.doesNotMatch('AWS_AUTO_PAYOUT_ENABLED', /SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|TOKEN|CREDENTIAL/);
  assert.equal(raw.environments.staging.history.length, 15);
  assert.equal(raw.environments.staging.history[8].applied.run_id, '49646007170');
  assert.equal(row.inspect.run_id, '49651649489');
  assert.equal(row.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49651649489');
  assert.equal(row.inspect.main_commit, 'ddea20f0fff772d9ae94eeb5a8c4270226b4a299');
  assert.equal(row.inspect.live_revision_id, '7e3ee9cb-daab-45a3-8999-596c19bf0285');
  assert.equal(row.inspect.live_configuration_sha256, '30eba6a39c8bd87e2c275b9c5f205674b6d21aaa43b80ef39367b9427957b150');
  assert.equal(row.inspect.live_variable_count, 51);
  // Not the configuration the previous section's apply left: a full-package rebuild ran in between.
  assert.notEqual(row.inspect.live_configuration_sha256, raw.environments.staging.history[8].applied.configuration_sha256_after);
  assert.notEqual(row.inspect.live_revision_id, raw.environments.staging.history[8].applied.revision_id_after);
  // The apply: the same RevisionId and configuration the inspect read, the code untouched.
  assert.equal(row.applied.run_id, '49661153022');
  assert.equal(row.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49661153022');
  assert.equal(row.applied.main_commit, 'd8d1219c23552f09876398f800abe61081e9917f');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO STAGING');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, '04dfb66d-ca30-46b8-840a-b15a4e71fbee');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.configuration_sha256_after, '1b2a948c65ee3df75adea74055b4106ccf00d5813ca3eaa1311c828304398267');
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  assert.equal(row.applied.applied_at, '2026-12-15T22:16:31.093Z');
  assert.deepEqual(row.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  assert.deepEqual(row.applied.applied_change, { set: { AWS_AUTO_PAYOUT_ENABLED: { from: null, to: 'true' } }, unset: {} });
  // The recorded change hash is the one the repo's own function derives from the applied change (and the one the runs printed).
  assert.equal(row.applied.change_sha256, 'bf63b988ea607070b03d7d06ce10983463d4cf13cb9356c6ab5621d2096daf42');
  assert.equal(row.applied.change_sha256, changeSha256({ function_name: row.function_name, ...row.applied.applied_change }));
  for (const evidence of ['"Yes, build the timer and switch for the auto payout job"', '"Yes" when asked whether to merge the switch plan and record PRs when green', 'the phrase "APPLY API CONFIGURATION TO STAGING" for this change', '#2457', 'd8d1219', 'bcbb05e', '49661023465', '152959372011', '152959809529', 'github-staging-config-49661153022', '3c61d525e156f29fe217ebb8c13eca12253b57bb1d76f1eae764613e2b014635', 'e99132e8-17b5-4e7d-a356-2756d86b29fa', '52 variables', 'this one pays', 'at most one check', 'The kill switches are this flag and pausing the schedule', 'Reported, not read for this record', '49658717353', 'cron(5/10 * * * ? *)', 'ChecksOpsStagingAutoPayoutScheduleDeploy', 'no run of the job with the flag on was read', 'ops/auto-payout-schedule.md step 4', 'Not verified by this record', 'Production is not touched', 'Rollback']) {
    assert.ok(row.applied.notes.includes(evidence), evidence);
  }
  for (const evidence of ['Yes, build the timer and switch for the auto payout job', 'and "Yes" when asked whether to merge the switch plan and record PRs when green', 'The owner gave the apply phrase APPLY API CONFIGURATION TO STAGING for this change on 2026-12-15', 'the apply waits for this plan to merge', '152925796749', 'PENDING_PLAN', '49651323633', 'This is not the practice job', 'this one pays', 'claims at most one check', 'SQL 196', 'One check claimed and one payment that reached the provider per run', 'sandbox send', 'ambiguous_execution_mode', 'The flag alone runs nothing', 'no schedule for the live job existed on main when this plan was written', 'auto_payout_disabled', 'does not trace', 'Planning only until applied', 'Not verified by this record', 'Production is not touched', 'Rollback', 'history[8]']) {
    assert.ok(row.inspect.notes.includes(evidence), evidence);
  }
  // The live package is the candidate of the twenty-seventh staging rebuild section (a Lambda CodeSha256 is the base64 of
  // the package's SHA-256), which carries the job; once that section's apply is recorded, its after state is this one.
  const rebuild = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.staging;
  const twentySeventh = [rebuild, ...rebuild.history].find((entry) => entry.inspect?.run_id === '49648041013');
  assert.equal(Buffer.from(row.inspect.live_code_sha256, 'base64').toString('hex'), twentySeventh.inspect.candidate_zip_sha256);
  assert.equal(twentySeventh.added['auto-payout.mjs'].length, 64);
  if (twentySeventh.applied) {
    assert.equal(twentySeventh.applied.run_id, '49651323633');
    assert.equal(twentySeventh.applied.code_sha256_after, row.inspect.live_code_sha256);
    assert.equal(twentySeventh.applied.revision_id_after, row.inspect.live_revision_id);
  }
  // The switch the job reads: only the exact string "true" turns it on; off answers 403 before anything else.
  const source = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/auto-payout.mjs'), 'utf8');
  assert.match(source, /export const autoPayoutEnabled = \(\) => process\.env\.AWS_AUTO_PAYOUT_ENABLED === 'true';/);
  assert.match(source, /if \(!autoPayoutEnabled\(\)\) return refused\(403, 'auto_payout_disabled'\);/);
  assert.match(source, /if \(mode === 'ambiguous'\) return refused\(409, 'ambiguous_execution_mode'\);/);
  assert.match(source, /if \(!mode\) return refused\(403, 'auto_payout_no_execution_mode'\);/);
  // The applied change, replayed: READY while the key is absent, ALREADY_ACCEPTED once it is "true", a collision on another value.
  const replay = { ...raw, environments: { ...raw.environments, staging: { ...row, ...row.applied.applied_change } } };
  const before = { KEEP: '1', AWS_AUTO_DEPOSIT_ENABLED: 'true', AWS_AUTO_PAYOUT_DRY_RUN_ENABLED: 'true' };
  const ready = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: before });
  assert.equal(ready.ok, true, ready.message);
  assert.equal(ready.details.state, 'READY');
  assert.deepEqual(ready.details.target, { ...before, AWS_AUTO_PAYOUT_ENABLED: 'true' });
  assert.equal(evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: ready.details.target }).details.state, 'ALREADY_ACCEPTED');
  const collision = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: { ...before, AWS_AUTO_PAYOUT_ENABLED: 'false' } });
  assert.equal(collision.ok, false);
  assert.equal(collision.code, CODES.DEPLOYMENT_COLLISION);
  // Production recorded the same key on (inspect 49812802753, apply 49818248843; history[11]), checked in its own test.
  assert.deepEqual(raw.environments.production.history[11].applied.applied_change.set.AWS_AUTO_PAYOUT_ENABLED, { from: null, to: 'true' });
  assert.equal(raw.environments.production.history[11].applied.applied_change.unset.AWS_AUTO_PAYOUT_ENABLED, undefined);
});

test('the committed plan records the endorsement auto-advance flag on in staging (inspect 49669505619, apply 49673578343) ; staging keeps it in history', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  // The endorsement reminders flag plan (inspect 49803619671) moved it into history[10] verbatim.
  const staging = raw.environments.staging;
  const row = { function_name: staging.function_name, ...staging.history[10] };
  assert.deepEqual(Object.keys(staging.history[10]), ['inspect', 'applied']);
  assert.equal(row.function_name, 'checksops-staging-api');
  assert.doesNotMatch('AWS_ENDORSEMENT_AUTO_ADVANCE', /SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|TOKEN|CREDENTIAL/);
  assert.equal(staging.history.length, 15);
  assert.equal(staging.history[9].applied.run_id, '49661153022');
  assert.equal(row.inspect.run_id, '49669505619');
  assert.equal(row.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49669505619');
  assert.equal(row.inspect.main_commit, '4cbf37bc8410c943a259fda29e9c631d41542d32');
  assert.equal(row.inspect.live_variable_count, 52);
  // The live state is the one the previous section's apply left: nothing moved in between.
  assert.equal(row.inspect.live_revision_id, staging.history[9].applied.revision_id_after);
  assert.equal(row.inspect.live_configuration_sha256, staging.history[9].applied.configuration_sha256_after);
  assert.equal(row.inspect.live_code_sha256, staging.history[9].applied.code_sha256);
  assert.equal(row.inspect.live_revision_id, '04dfb66d-ca30-46b8-840a-b15a4e71fbee');
  assert.equal(row.inspect.live_configuration_sha256, '1b2a948c65ee3df75adea74055b4106ccf00d5813ca3eaa1311c828304398267');
  // The apply: the same RevisionId and configuration the inspect read, the code untouched.
  assert.equal(row.applied.run_id, '49673578343');
  assert.equal(row.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49673578343');
  assert.equal(row.applied.main_commit, '11c26450f0e155033a2a863a44439036d582c005');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO STAGING');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, '1b412dcd-d60f-43bf-ae1a-103c21122c08');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.configuration_sha256_after, 'ce5d249748afa279f412294ef630a1c927ee225bfe36f292f1578a052b6b552b');
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  assert.equal(row.applied.applied_at, '2026-12-15T23:25:49.459Z');
  assert.deepEqual(row.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  assert.deepEqual(row.applied.applied_change, { set: { AWS_ENDORSEMENT_AUTO_ADVANCE: { from: null, to: 'true' } }, unset: {} });
  // The recorded change hash is the one the repo's own function derives from the applied change (and the one the runs printed).
  assert.equal(row.applied.change_sha256, '5aea57c4f08f1a3280fd81ad894bac2d31eea56469b25552b5a58c940d81152f');
  assert.equal(row.applied.change_sha256, changeSha256({ function_name: row.function_name, ...row.applied.applied_change }));
  for (const evidence of ['"Yes" when asked whether to open the plan', '"Yes merge it when green, APPLY API CONFIGURATION TO STAGING"', '#2461', '11c2645', '2424e78', '49673464670', '153003487504', '153003889909', 'github-staging-config-49673578343', '27585d794e0dee664967da5adf244bae80dc32ccba1de99f3af1df35db5e3b21', 'e5f31b61-8ade-438f-9064-6b0be0879727', '53 variables', 'for every company on staging', 'deposits nothing and pays nothing', 'does not move a check that finished signing while the flag was off', 'Reported by the owner, not read for this record', 'the owner does not want that changed', 'it has not happened yet', 'Not verified by this record', 'Production is not touched', 'Rollback']) {
    assert.ok(row.applied.notes.includes(evidence), evidence);
  }
  for (const evidence of ['"I created a new check and sent it out in staging. Check that it works"', '"Yes" when asked whether to open this plan', 'The owner approved merging this plan and gave the apply phrase for it on 2026-12-15', 'Yes merge it when green, APPLY API CONFIGURATION TO STAGING', '152989529225', 'PENDING_PLAN', 'applyAutoAdvanceIfEligible', 'every company on staging, not only the one the automatic deposit schedule lists', 'approved_for_deposit', 'branch_deposit_required', 'held_loss_draft', 'skipped_ineligible', 'blocked_official_rear_missing', 'does not depend on this flag', 'It deposits nothing and pays nothing by itself', 'trimmed and lower-cased', 'ops/production-check-endorsement-state-inspect.md', 'does not move a check that finished signing while the flag was off', 'Planning only until applied', 'Not verified by this record', 'Production is not touched', 'Rollback', 'history[9]']) {
    assert.ok(row.inspect.notes.includes(evidence), evidence);
  }
  // The switch the code reads, and the one place it gates: a fully signed check returns unmoved while it is off.
  const parity = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/endorsement-parity.mjs'), 'utf8');
  assert.ok(parity.includes("export const endorsementAutoAdvanceEnabled = () => (\n  String(process.env.AWS_ENDORSEMENT_AUTO_ADVANCE || '').trim().toLowerCase() === 'true'\n);"));
  const source = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/check-endorsement.mjs'), 'utf8');
  assert.ok(source.includes("  if (!result.allSigned || !endorsementAutoAdvanceEnabled()) {\n    return result;\n  }"));
  assert.equal(source.split('endorsementAutoAdvanceEnabled()').length - 1, 1);
  // The rejection path is decided before the flag is read.
  assert.ok(source.indexOf('if (result.anyRejected) {\n    return applyRejectedWorkflow(client, checkId, result);') < source.indexOf('!endorsementAutoAdvanceEnabled()'));
  for (const hold of ["'held_loss_draft'", "'skipped_ineligible'", "'blocked_official_rear_missing'", "SET status = 'branch_deposit_required'", "SET status = 'approved_for_deposit',"]) {
    assert.ok(source.indexOf(hold) > source.indexOf('!endorsementAutoAdvanceEnabled()'), hold);
  }
  // The states the advance writes are the ones the automatic deposit jobs select.
  const dryRun = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/auto-deposit-dry-run.mjs'), 'utf8');
  assert.match(dryRun, /export const AUTO_DEPOSIT_READY_STATUS = 'approved_for_deposit';/);
  assert.match(dryRun, /export const AUTO_DEPOSIT_READY_STAGE = 'ready_for_deposit';/);
  // The applied change, replayed: READY while the key is absent, ALREADY_ACCEPTED once it is "true", a collision on another value.
  const replay = { ...raw, environments: { ...raw.environments, staging: { ...row, ...row.applied.applied_change } } };
  const before = { KEEP: '1', AWS_AUTO_DEPOSIT_ENABLED: 'true', AWS_AUTO_PAYOUT_ENABLED: 'true' };
  const ready = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: before });
  assert.equal(ready.ok, true, ready.message);
  assert.equal(ready.details.state, 'READY');
  assert.deepEqual(ready.details.target, { ...before, AWS_ENDORSEMENT_AUTO_ADVANCE: 'true' });
  assert.equal(evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: ready.details.target }).details.state, 'ALREADY_ACCEPTED');
  const collision = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: { ...before, AWS_ENDORSEMENT_AUTO_ADVANCE: 'false' } });
  assert.equal(collision.ok, false);
  assert.equal(collision.code, CODES.DEPLOYMENT_COLLISION);
  // Production's section does not list the key.
  assert.equal(raw.environments.production.set.AWS_ENDORSEMENT_AUTO_ADVANCE, undefined);
  assert.equal(raw.environments.production.unset.AWS_ENDORSEMENT_AUTO_ADVANCE, undefined);
});

test('the committed plan records the endorsement reminders flag on in staging (inspect 49803619671, apply 49806584563); staging keeps it in history', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  // The wallet top-up dry run flag plan (inspect 50206370755) moved it into history[11] verbatim.
  const staging = raw.environments.staging;
  assert.deepEqual(Object.keys(staging.history[11]), ['inspect', 'applied']);
  const row = { function_name: staging.function_name, history: staging.history.slice(0, 11), ...staging.history[11] };
  assert.equal(row.function_name, 'checksops-staging-api');
  assert.equal(staging.history.length, 15);
  assert.doesNotMatch('AWS_ENDORSEMENT_REMINDERS_ENABLED', /SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|TOKEN|CREDENTIAL/);
  assert.equal(row.history.length, 11);
  assert.equal(row.history[10].applied.run_id, '49673578343');
  assert.equal(row.inspect.run_id, '49803619671');
  assert.equal(row.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49803619671');
  assert.equal(row.inspect.main_commit, '1a31f3dd0293774b449572809b0ad62a442bfbab');
  assert.equal(row.inspect.live_variable_count, 53);
  assert.equal(row.inspect.live_code_sha256, 'eeAS+XMVdr6ac04qEvvKa5Njhkgcug5boFxdhYRGYHo=');
  assert.equal(row.inspect.live_revision_id, '8ddfde57-47af-4445-b365-9bbc600bd9f0');
  assert.equal(row.inspect.live_configuration_sha256, 'fade591c7fa29a9e350b09dc3c17022148a14e7ef1e4eab4c21bc0ff329b2f49');
  // Not the state the previous section's apply left: a full-package rebuild ran in between.
  assert.notEqual(row.inspect.live_revision_id, row.history[10].applied.revision_id_after);
  assert.notEqual(row.inspect.live_code_sha256, row.history[10].applied.code_sha256);
  // The apply: the same RevisionId and configuration the inspect read, the code untouched.
  assert.equal(row.applied.run_id, '49806584563');
  assert.equal(row.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49806584563');
  assert.equal(row.applied.main_commit, '5c5001a5c566abd6f4680b1d8056fa996a05ed19');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO STAGING');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, 'e3684a92-f8b9-4ac1-9c36-194b1116a52a');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.configuration_sha256_after, '1ed1179c4930b3ae73526256b94da6849d7364482c3aa53b25192a0f8678fba7');
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  assert.equal(row.applied.applied_at, '2026-12-16T13:22:14.585Z');
  assert.deepEqual(row.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  assert.deepEqual(row.applied.applied_change, { set: { AWS_ENDORSEMENT_REMINDERS_ENABLED: { from: null, to: 'true' } }, unset: {} });
  // The recorded change hash is the one the repo's own function derives from the applied change (and the one the runs printed).
  assert.equal(row.applied.change_sha256, 'd8f0ad8a4458a4d920b852f1bde971e2195684a4ddd407e50c25cf4b31d27ed3');
  assert.equal(row.applied.change_sha256, changeSha256({ function_name: row.function_name, ...row.applied.applied_change }));
  for (const evidence of ['"merge it when green, APPLY API CONFIGURATION TO STAGING"', '#2480', '5c5001a', '972926f', '49806458078', '153451749770', '153452198742', 'github-staging-config-49806584563', 'd5fefa9faaf4a9c788c58788c6473ea18b5ee6a2121df4fec92adfabb5f6d737', 'bef813f1-ecd4-4194-b754-1aee9179661f', '54 variables', 'GetFunctionConfiguration', 'for every company on staging', 'it moves no money', 'no run of the schedule has happened yet', 'Not verified by this record', 'Production is not touched', 'Rollback']) {
    assert.ok(row.applied.notes.includes(evidence), evidence);
  }
  for (const evidence of ['"Start the 24-hour reminders in staging"', 'CREATE ENDORSEMENT REMINDER SCHEDULE IN STAGING', '153441855048', 'PENDING_PLAN', 'runEndorsementReminders', '49803226225', '49798052817', '#2479', 'ChecksOpsStagingEndorsementRemindersScheduleDeploy', '10240-byte limit', 'every company on staging', 'It moves no money', 'trimmed and lower-cased', 'APPLY API CONFIGURATION TO STAGING', 'Planning only until applied', 'Not verified by this record', 'Production is not touched', 'Rollback', 'history[10]']) {
    assert.ok(row.inspect.notes.includes(evidence), evidence);
  }
  // The switch the code reads: off unless exactly "true" (trimmed, lower-cased).
  const sender = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/endorsement-reminder-sender.mjs'), 'utf8');
  assert.ok(sender.includes("export const endorsementRemindersEnabled = () => (\n  String(process.env.AWS_ENDORSEMENT_REMINDERS_ENABLED || '').trim().toLowerCase() === 'true'\n);"));
  assert.ok(sender.includes('export async function runEndorsementReminders('));
  // The applied change, replayed: READY while the key is absent, ALREADY_ACCEPTED once it is "true", a collision on another value.
  const replay = { ...raw, environments: { ...raw.environments, staging: { ...row, ...row.applied.applied_change } } };
  const before = { KEEP: '1', AWS_ENDORSEMENT_AUTO_ADVANCE: 'true', AWS_AUTO_DEPOSIT_ENABLED: 'true' };
  const ready = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: before });
  assert.equal(ready.ok, true, ready.message);
  assert.equal(ready.details.state, 'READY');
  assert.deepEqual(ready.details.target, { ...before, AWS_ENDORSEMENT_REMINDERS_ENABLED: 'true' });
  assert.equal(evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: ready.details.target }).details.state, 'ALREADY_ACCEPTED');
  const collision = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: { ...before, AWS_ENDORSEMENT_REMINDERS_ENABLED: 'false' } });
  assert.equal(collision.ok, false);
  assert.equal(collision.code, CODES.DEPLOYMENT_COLLISION);
  // Production recorded the same key on (inspect 49812802753, apply 49818248843; history[11]), checked in its own test.
  assert.deepEqual(raw.environments.production.history[11].applied.applied_change.set.AWS_ENDORSEMENT_REMINDERS_ENABLED, { from: null, to: 'true' });
  assert.equal(raw.environments.production.history[11].applied.applied_change.unset.AWS_ENDORSEMENT_REMINDERS_ENABLED, undefined);
});

test('the committed plan records the wallet top-up dry run flag on in staging (inspect 50206370755, apply 50208335072); staging keeps it in history', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  // The ClaimTitan sync flag plan (inspect 50794042494) moved it into history[12] verbatim.
  const staging = raw.environments.staging;
  assert.deepEqual(Object.keys(staging.history[12]), ['inspect', 'applied']);
  const row = { function_name: staging.function_name, history: staging.history.slice(0, 12), ...staging.history[12] };
  assert.equal(row.function_name, 'checksops-staging-api');
  assert.equal(staging.history.length, 15);
  assert.doesNotMatch('AWS_WALLET_TOPUP_DRY_RUN_ENABLED', /SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|TOKEN|CREDENTIAL/);
  // The applied change is the practice flag alone; the pulling job's flag was not part of it.
  assert.deepEqual(row.applied.applied_change, { set: { AWS_WALLET_TOPUP_DRY_RUN_ENABLED: { from: null, to: 'true' } }, unset: {} });
  // The apply: the same RevisionId and configuration the inspect read, the code untouched.
  assert.equal(row.applied.run_id, '50208335072');
  assert.equal(row.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50208335072');
  assert.equal(row.applied.main_commit, 'cec89d4ad3d44ae29724c023a29cf0c9b9b43b51');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO STAGING');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, '6c722574-c875-4744-8721-1cbe317bdae9');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.configuration_sha256_after, 'c24b504e65645ba8f7a54245101a8894ca7226b19700b40b25c81a97d74afc0f');
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  assert.equal(row.applied.applied_at, '2026-12-18T02:19:08.610Z');
  assert.deepEqual(row.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // The recorded change hash is the one the repo's own function derives from the applied change (and the one the runs printed).
  assert.equal(row.applied.change_sha256, '1bdb61f485d8400c461d3c309d3e00455636a30d88cf747884ba4e7336790cd1');
  assert.equal(row.applied.change_sha256, changeSha256({ function_name: row.function_name, ...row.applied.applied_change }));
  for (const evidence of ['"APPLY API CONFIGURATION TO STAGING"', '#2563', 'cec89d4', '7fd2a66', '50208189821', '154845826895', '154846315178', 'github-staging-config-50208335072', 'c8d286e0eb2a2f5b05d3715f5bab4b376f4d85cca28dc0c6e07d5bf80bb84632', '55 variables', 'GetFunctionConfiguration', 'AWS_WALLET_TOPUP_ENABLED absent', 'It moves no money', 'wallet_topup_dry_run_disabled', 'moneyMoved false', 'robots 0', 'Not verified by this record', 'Production is not touched', 'Rollback']) {
    assert.ok(row.applied.notes.includes(evidence), evidence);
  }
  assert.equal(row.history.length, 12);
  assert.equal(row.history[11].applied.run_id, '49806584563');
  assert.equal(row.inspect.run_id, '50206370755');
  assert.equal(row.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50206370755');
  assert.equal(row.inspect.main_commit, '98d4f5a1ad2bc242b41ce64a0236effa020cb687');
  assert.equal(row.inspect.live_variable_count, 54);
  assert.equal(row.inspect.live_revision_id, 'bbe4daed-86d0-4242-b6a7-dc62aa080219');
  assert.equal(row.inspect.live_configuration_sha256, '1f99e01d6545262adc792e4249f5d0d75f15b4bda73ddc31912244ea803369b6');
  // The live package is the one the thirty-third staging rebuild's apply recorded (run 50156700910).
  assert.equal(row.inspect.live_code_sha256, '8BqBvLT1Tq9o6tVb+Otu5DYy15A6URjbJ1DYb97kaew=');
  // (Found by its apply run id: the thirty-fourth staging section, inspect 50352441705, moved it into history[32].)
  const rebuildPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.staging;
  const rebuilds = [...rebuildPlan.history, rebuildPlan].filter((section) => section.applied?.run_id === '50156700910');
  assert.equal(rebuilds.length, 1);
  const rebuild = rebuilds[0];
  assert.equal(rebuild.applied.code_sha256_after, row.inspect.live_code_sha256);
  assert.equal(rebuild.applied.revision_id_after, row.inspect.live_revision_id);
  for (const evidence of ['"Yes"', 'PENDING_PLAN', 'runWalletTopupDryRun', 'wallet_topup_dry_run_disabled', '50203964846', '#2561', '#2558', 'ChecksOpsStagingWalletTopupDryRunScheduleDeploy', 'READ ONLY', 'moves no money', 'AWS_WALLET_TOPUP_ENABLED is not set by this plan', 'APPLY API CONFIGURATION TO STAGING', 'Planning only until applied', 'Production is not touched', 'history[11]']) {
    assert.ok(row.inspect.notes.includes(evidence), evidence);
  }
  // The switch the code reads: off unless exactly "true".
  const job = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/wallet-topup.mjs'), 'utf8');
  assert.ok(job.includes("export const walletTopupDryRunEnabled = () => process.env.AWS_WALLET_TOPUP_DRY_RUN_ENABLED === 'true';"));
  // The applied change, replayed: READY while the key is absent, ALREADY_ACCEPTED once it is "true", a collision on another value.
  const replay = { ...raw, environments: { ...raw.environments, staging: { ...row, ...row.applied.applied_change } } };
  const before = { KEEP: '1', AWS_AUTO_PAYOUT_DRY_RUN_ENABLED: 'true' };
  const ready = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: before });
  assert.equal(ready.ok, true, ready.message);
  assert.equal(ready.details.state, 'READY');
  assert.deepEqual(ready.details.target, { ...before, AWS_WALLET_TOPUP_DRY_RUN_ENABLED: 'true' });
  assert.equal(evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: ready.details.target }).details.state, 'ALREADY_ACCEPTED');
  const collision = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: { ...before, AWS_WALLET_TOPUP_DRY_RUN_ENABLED: 'false' } });
  assert.equal(collision.ok, false);
  assert.equal(collision.code, CODES.DEPLOYMENT_COLLISION);
});

test('the committed plan records the ClaimTitan sync flag on in staging (inspect 50794042494, apply 50798361169); staging keeps it in history', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  // The ClaimTitan claim refresh flag plan (inspect 50917977478) moved it into history[13] verbatim.
  const staging = raw.environments.staging;
  assert.deepEqual(Object.keys(staging.history[13]), ['inspect', 'applied']);
  const row = { function_name: staging.function_name, history: staging.history.slice(0, 13), ...staging.history[13] };
  assert.equal(row.function_name, 'checksops-staging-api');
  assert.equal(staging.history.length, 15);
  // The applied change is the sync flag alone.
  assert.deepEqual(row.applied.applied_change, { set: { AWS_CLAIMTITAN_SYNC_ENABLED: { from: null, to: 'true' } }, unset: {} });
  // The apply: the same RevisionId and configuration the inspect read, the code untouched.
  assert.equal(row.applied.run_id, '50798361169');
  assert.equal(row.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50798361169');
  assert.equal(row.applied.main_commit, '396f550d7c6779fc0f0ff519b12f29349f7f5ad5');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO STAGING');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, '5b69f2bb-07bd-4fbe-9af1-69e1e63bc400');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.configuration_sha256_after, '3afca5e5c151a87eb2525612c995a668ce6fbf7a597c6348c6594198ebcee85a');
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  assert.equal(row.applied.applied_at, '2026-12-21T12:15:53.843Z');
  assert.deepEqual(row.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // The recorded change hash is the one the repo's own function derives from the applied change (and the one the runs printed).
  assert.equal(row.applied.change_sha256, '1c9dfd1f2879c0a935eccbc2868934d3a0d014fb224e0e28d4db9cb9b1f729e2');
  assert.equal(row.applied.change_sha256, changeSha256({ function_name: row.function_name, ...row.applied.applied_change }));
  for (const evidence of ['"APPLY API CONFIGURATION TO STAGING"', '#2671', '396f550', '6731094', '50797785590', '156763938861', '156765894509', 'github-staging-config-50798361169', '02f31e198f4b7620ec0803a79a35389ab3a4ada058c8b6e6b5efdd6f12b0f8d4', '56 variables', 'GetFunctionConfiguration', 'CHECKSOPS_ENV staging', 'moves no money', 'no note has been seen arriving in ClaimTitan', 'Production is not touched', 'PAUSE CLAIMTITAN SYNC SCHEDULE IN STAGING']) {
    assert.ok(row.applied.notes.includes(evidence), evidence);
  }
  assert.doesNotMatch('AWS_CLAIMTITAN_SYNC_ENABLED', /SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|TOKEN|CREDENTIAL/);
  assert.equal(row.history.length, 13);
  assert.equal(row.history[12].applied.run_id, '50208335072');
  assert.equal(row.inspect.run_id, '50794042494');
  assert.equal(row.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50794042494');
  assert.equal(row.inspect.main_commit, '93a395068fec1b86de5df83c679a1657cce5d35e');
  assert.equal(row.inspect.live_variable_count, 55);
  assert.equal(row.inspect.live_revision_id, '34a8345d-7791-41b4-8fe9-a79cbb1a91df');
  assert.equal(row.inspect.live_configuration_sha256, '1b237a28d3375af1ce7c4dfb0e22f5f4cb6ac3f3de17d43f6f14b87a35ba9284');
  // The live package is the one the forty-third staging rebuild's apply recorded (run 50686024143).
  assert.equal(row.inspect.live_code_sha256, 'D9B/0eAp0eTRaiKTXqzbCVnUDtxgDcucS6q6Czm3j0M=');
  const rebuildPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.staging;
  const rebuilds = [...rebuildPlan.history, rebuildPlan].filter((entry) => entry.applied?.run_id === '50686024143');
  assert.equal(rebuilds.length, 1);
  assert.equal(rebuilds[0].applied.code_sha256_after, row.inspect.live_code_sha256);
  assert.equal(rebuilds[0].applied.revision_id_after, row.inspect.live_revision_id);
  for (const evidence of ['"Yes"', 'PENDING_PLAN', 'handleClaimTitanSyncJob', 'claimtitan_sync_disabled', '50721329799', '#2670', '#2657', 'ChecksOpsStagingClaimTitanSyncScheduleDeploy', 'moves no money', 'checksops-staging was stopped', 'claimtitan_sync_failed', 'APPLY API CONFIGURATION TO STAGING', 'Production is not touched', 'no note has been sent to ClaimTitan', 'history[12]']) {
    assert.ok(row.inspect.notes.includes(evidence), evidence);
  }
  // The switch the code reads: off unless exactly "true".
  const job = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/claimtitan-sync.mjs'), 'utf8');
  assert.ok(job.includes("export const claimTitanSyncEnabled = (env = process.env) => String(env.AWS_CLAIMTITAN_SYNC_ENABLED || '') === 'true';"));
  // The applied change, replayed: READY while the key is absent, ALREADY_ACCEPTED once it is "true", a collision on another value.
  const replay = { ...raw, environments: { ...raw.environments, staging: { ...row, ...row.applied.applied_change } } };
  const before = { KEEP: '1', AWS_PARTNER_WEBHOOK_SENDER_ENABLED: 'true' };
  const ready = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: before });
  assert.equal(ready.ok, true, ready.message);
  assert.equal(ready.details.state, 'READY');
  assert.deepEqual(ready.details.target, { ...before, AWS_CLAIMTITAN_SYNC_ENABLED: 'true' });
  assert.equal(evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: ready.details.target }).details.state, 'ALREADY_ACCEPTED');
  const collision = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: { ...before, AWS_CLAIMTITAN_SYNC_ENABLED: 'false' } });
  assert.equal(collision.ok, false);
  assert.equal(collision.code, CODES.DEPLOYMENT_COLLISION);
});

test('the committed plan records the ClaimTitan claim refresh flag on in staging (inspect 50917977478, apply 50922214195); staging keeps it in history', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  // The ClaimTitan field updates flag plan (inspect 51102363709) moved it into history[14] verbatim.
  const staging = raw.environments.staging;
  assert.deepEqual(Object.keys(staging.history[14]), ['inspect', 'applied']);
  const row = { function_name: staging.function_name, history: staging.history.slice(0, 14), ...staging.history[14] };
  assert.equal(row.function_name, 'checksops-staging-api');
  assert.equal(staging.history.length, 15);
  // The applied change is the refresh flag alone.
  assert.deepEqual(row.applied.applied_change, { set: { AWS_CLAIMTITAN_REFRESH_ENABLED: { from: null, to: 'true' } }, unset: {} });
  // The apply: the same RevisionId and configuration the inspect read, the code untouched.
  assert.equal(row.applied.run_id, '50922214195');
  assert.equal(row.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50922214195');
  assert.equal(row.applied.main_commit, '4558ea61da21ba3d9106a6663d69d7c1475ead98');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO STAGING');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, 'c00dfd19-e526-4c5b-82da-1e575efde9d6');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.configuration_sha256_after, 'a9ff43bd723e6cf5d03027441be2fe8dc7f03a2811e35fdf4fef936a1e792e25');
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  assert.equal(row.applied.applied_at, '2026-12-21T23:11:15.540Z');
  assert.deepEqual(row.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // The recorded change hash is the one the repo's own function derives from the applied change (and the one the runs printed).
  assert.equal(row.applied.change_sha256, '00fe93b53d41ce2a2a6e19a04464e58612a033616d595cacee77a0781a32f655');
  assert.equal(row.applied.change_sha256, changeSha256({ function_name: row.function_name, ...row.applied.applied_change }));
  for (const evidence of ['"APPLY API CONFIGURATION TO STAGING"', '#2698', '4558ea6', '0a12873', '50921950687', '157192632743', '157193506391', 'github-staging-config-50922214195', '3e71d8fa61e885cd37c70ed24e5a4385caea2db1415ff743dd56331a90bd63ce', '1ff103bb-e041-41e9-b22b-a1acc6367cd2', '57 variables', 'GetFunctionConfiguration', 'CHECKSOPS_ENV staging', 'never creates a ChecksOps claim', 'moves no money', 'whether any claim was linked by refresh', 'Production is not touched', 'unsets AWS_CLAIMTITAN_REFRESH_ENABLED']) {
    assert.ok(row.applied.notes.includes(evidence), evidence);
  }
  assert.doesNotMatch('AWS_CLAIMTITAN_REFRESH_ENABLED', /SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|TOKEN|CREDENTIAL/);
  assert.equal(row.history.length, 14);
  assert.equal(row.history[13].applied.run_id, '50798361169');
  assert.equal(row.inspect.run_id, '50917977478');
  assert.equal(row.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50917977478');
  assert.equal(row.inspect.main_commit, 'e8bbe40b140271bb5b153e39de33e1f559a35255');
  assert.equal(row.inspect.live_variable_count, 56);
  assert.equal(row.inspect.live_revision_id, '0cc1a316-9954-4161-a274-0a4944a67fe1');
  assert.equal(row.inspect.live_configuration_sha256, 'a5bbb9f90e541e7badd6a6f7fa78265f12760034bbde4989245455f77694da08');
  // The live package is the one the forty-fourth staging rebuild's apply recorded (run 50914577098), which carries the refresh step.
  assert.equal(row.inspect.live_code_sha256, 'aKaAj162yvZWhWvAgJFLa/5IfvB7XD34UbT29ZPdz/k=');
  const rebuildPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.staging;
  const rebuilds = [...rebuildPlan.history, rebuildPlan].filter((entry) => entry.applied?.run_id === '50914577098');
  assert.equal(rebuilds.length, 1);
  assert.equal(rebuilds[0].applied.code_sha256_after, row.inspect.live_code_sha256);
  assert.equal(rebuilds[0].applied.revision_id_after, row.inspect.live_revision_id);
  // The sync flag the refresh step rides on is on: the previous section's applied change, now history[13].
  assert.deepEqual(row.history[13].applied.applied_change, { set: { AWS_CLAIMTITAN_SYNC_ENABLED: { from: null, to: 'true' } }, unset: {} });
  for (const evidence of ['"Yes"', 'PENDING_PLAN', 'runClaimTitanRefresh', '56 variables', 'AWS_CLAIMTITAN_REFRESH_ENABLED absent', 'SQL 205', '50914577098', '50721329799',
    'never creates a ChecksOps claim', 'never rewrites an existing link', 'at most 20 ClaimTitan requests per connection per run', 'writes no token anywhere',
    'moves no money', 'APPLY API CONFIGURATION TO STAGING', 'Production is not touched', 'no claim refresh has run against ClaimTitan', 'history[13]']) {
    assert.ok(row.inspect.notes.includes(evidence), evidence);
  }
  // The switch the code reads: off unless exactly "true".
  const job = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/claimtitan-sync.mjs'), 'utf8');
  assert.ok(job.includes("export const claimTitanRefreshEnabled = (env = process.env) => String(env.AWS_CLAIMTITAN_REFRESH_ENABLED || '') === 'true';"));
  // Production did not list the key when this was applied. (The production refresh flag plan, inspect 50950520134, then
  // production apply 50954254859 cited this apply as its staging acceptance: its own test is at the end.)
  assert.equal(raw.environments.production.history[13].applied.applied_change.set.AWS_CLAIMTITAN_REFRESH_ENABLED, undefined);
  assert.equal(raw.environments.production.inspect.run_id, '50950520134');
  assert.equal(raw.environments.production.applied.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50922214195');
  // The applied change, replayed: READY while the key is absent, ALREADY_ACCEPTED once it is "true", a collision on another value.
  const replay = { ...raw, environments: { ...raw.environments, staging: { ...row, ...row.applied.applied_change } } };
  const before = { KEEP: '1', AWS_CLAIMTITAN_SYNC_ENABLED: 'true' };
  const ready = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: before });
  assert.equal(ready.ok, true, ready.message);
  assert.equal(ready.details.state, 'READY');
  assert.deepEqual(ready.details.target, { ...before, AWS_CLAIMTITAN_REFRESH_ENABLED: 'true' });
  assert.equal(evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: ready.details.target }).details.state, 'ALREADY_ACCEPTED');
  const collision = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: { ...before, AWS_CLAIMTITAN_REFRESH_ENABLED: 'false' } });
  assert.equal(collision.ok, false);
  assert.equal(collision.code, CODES.DEPLOYMENT_COLLISION);
});

test('the committed plan records the partner webhook sender flags on in production (inspect 48602243307, apply 48606344958); production keeps it in history', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  // The production practice-run flags plan (inspect 49789450235) moved it into history[9] verbatim.
  assert.deepEqual(Object.keys(raw.environments.production.history[9]), ['inspect', 'applied']);
  const row = { function_name: raw.environments.production.function_name, ...raw.environments.production.history[9] };
  assert.equal(row.function_name, 'checksops-production-prep-api');
  // The apply: the same RevisionId and configuration the inspect read, the code untouched.
  assert.equal(row.applied.run_id, '48606344958');
  assert.equal(row.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/48606344958');
  assert.equal(row.applied.main_commit, 'e39b04b18ec1649994edcdc6e252b66aa0de65b0');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO PRODUCTION');
  // (Staging's apply of the same keys is history[5] since the auto-deposit dry run flag plan, inspect 49440808476.)
  assert.equal(row.applied.staging_acceptance, raw.environments.staging.history[5].applied.run_url);
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, '0cf485ad-ce49-44f5-9eba-180ce41259ff');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.configuration_sha256_after, '0fcb992ba1f355aafc0cbfe411b2575776fdaa2f0470414ebddc98c8cc33d268');
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  assert.equal(row.applied.applied_at, '2026-12-10T17:37:31.844Z');
  assert.deepEqual(row.applied.smoke, ['/health', '/db-health']);
  assert.deepEqual(row.applied.applied_change, {
    set: {
      AWS_PARTNER_WEBHOOK_ENVIRONMENT: { from: null, to: 'production' },
      AWS_PARTNER_WEBHOOK_SENDER_ENABLED: { from: null, to: 'true' },
    },
    unset: {},
  });
  // The recorded change hash is the one the repo's own function derives from the applied change.
  assert.equal(row.applied.change_sha256, changeSha256({ function_name: row.function_name, ...row.applied.applied_change }));
  for (const evidence of ['Merge 2335', '48605979801', '149366238660', '4a5f82da637689b800e228c2665c99d71b8ad6008ab299828035f43aedd4603d', '55 variables', 'LastUpdateStatus Successful', 'Not verified by this record', 'Rollback']) {
    assert.ok(row.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.production.history.length, 14);
  assert.equal(row.inspect.run_id, '48602243307');
  assert.equal(row.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/48602243307');
  assert.equal(row.inspect.main_commit, '56e128d47b650903350f881389a8d0b2c3b999da');
  assert.equal(row.inspect.live_revision_id, '0bb2bf47-d7c7-4afd-9160-9ee2bd9338a5');
  assert.equal(row.inspect.live_code_sha256, '2Xaxxhjo94iFwXjrTOShRyhM27aB1pp6xjhTI6rEeNk=');
  assert.equal(row.inspect.live_configuration_sha256, '06c270a22571cfb52904e7065ba22e3ac8418e8417a76bb860205557a2c0dc75');
  assert.equal(row.inspect.live_variable_count, 53);
  for (const evidence of ['the same four steps we did on staging', 'Create production secret', 'Policy applied', '149351619080', 'PENDING_PLAN', '48590589163', '#2332', '#2333', '746273f7-3558-49e4-a608-2e0e3018fdac', 'partner_webhook_sender_disabled', '48415859001', 'webhook_secret', 'APPLY API CONFIGURATION TO PRODUCTION', 'Rollback', 'Planning only until applied', 'Not verified by this record', 'history[8]']) {
    assert.ok(row.inspect.notes.includes(evidence), evidence);
  }
  // The staging acceptance the notes name is the green staging apply of the same two keys.
  // (history[5] since the auto-deposit dry run flag plan, inspect 49440808476.)
  const staging = raw.environments.staging.history[5];
  assert.equal(staging.applied.run_id, '48415859001');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(Object.keys(staging.applied.applied_change.set), PARTNER_WEBHOOK_KEYS);
  // The live package is the one the fifteenth production rebuild's apply recorded (history[14] since the sixteenth
  // production section, inspect 49693064485).
  const rebuild = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.production.history[14];
  assert.equal(rebuild.applied.run_id, '48590589163');
  assert.equal(row.inspect.live_code_sha256, rebuild.applied.code_sha256_after);
  assert.equal(row.inspect.live_revision_id, rebuild.applied.revision_id_after);
  // "production" names the production signing secret, which the production policy file grants.
  const source = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/partner-webhook-sender.mjs'), 'utf8');
  assert.match(source, /production: 'checksops\/production\/partner-webhook-signing'/);
  const policy = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/partner-webhook-signing-iam/production-after.json'), 'utf8'));
  assert.match(policy.Statement[0].Resource, /:secret:checksops\/production\/partner-webhook-signing-/);
  for (const key of PARTNER_WEBHOOK_KEYS) assert.doesNotMatch(key, /SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|TOKEN|CREDENTIAL/);
  // The applied change, replayed: READY with neither key live, ALREADY_ACCEPTED with both, a collision on another value.
  const replay = { ...raw, environments: { ...raw.environments, production: { ...row, ...row.applied.applied_change } } };
  const ready = evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: { KEEP: '1' } });
  assert.equal(ready.ok, true, ready.message);
  assert.equal(ready.details.state, 'READY');
  assert.deepEqual(ready.details.target, { KEEP: '1', AWS_PARTNER_WEBHOOK_ENVIRONMENT: 'production', AWS_PARTNER_WEBHOOK_SENDER_ENABLED: 'true' });
  assert.equal(evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: ready.details.target }).details.state, 'ALREADY_ACCEPTED');
  const collision = evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: { KEEP: '1', AWS_PARTNER_WEBHOOK_ENVIRONMENT: 'staging' } });
  assert.equal(collision.ok, false);
  assert.equal(collision.code, CODES.DEPLOYMENT_COLLISION);
});

test('the committed plan turns both practice-run flags on in production (inspect 49789450235) and records the apply (run 49792465608); production keeps it in history', () => {
  // Owner, 2026-12-16: "Then start turning on the robot in production", "CREATE AUTO DEPOSIT DRY RUN SCHEDULE IN PRODUCTION",
  // "CREATE AUTO PAYOUT DRY RUN SCHEDULE IN PRODUCTION", then "Yes, prepare both PRs and merge when green".
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  // The production automatic flags plan (inspect 49812802753) moved it into history[10] verbatim.
  assert.deepEqual(Object.keys(raw.environments.production.history[10]), ['inspect', 'applied']);
  const row = { function_name: raw.environments.production.function_name, ...raw.environments.production.history[10] };
  assert.equal(row.function_name, 'checksops-production-prep-api');
  const KEYS = ['AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED', 'AWS_AUTO_PAYOUT_DRY_RUN_ENABLED'];
  assert.deepEqual(row.applied.applied_change, {
    set: {
      AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED: { from: null, to: 'true' },
      AWS_AUTO_PAYOUT_DRY_RUN_ENABLED: { from: null, to: 'true' },
    },
    unset: {},
  });
  assert.equal(row.applied.run_id, '49792465608');
  assert.equal(row.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49792465608');
  assert.equal(row.applied.main_commit, 'f342bc8498b05ccd0aefaaf3c5d13cfca83417ef');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO PRODUCTION');
  assert.equal(row.applied.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/pull/2476');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, '63f91dd0-8cfb-4077-912b-520b65f0fffc');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.configuration_sha256_after, 'c039b90716baf6832abccc525dbb35c9f9b6ca8546b40f4f430277649e094f26');
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  assert.equal(row.applied.applied_at, '2026-12-16T12:06:09.113Z');
  assert.deepEqual(row.applied.smoke, ['/health', '/db-health']);
  // The recorded change hash is the one the repo's own function derives from the applied change.
  assert.equal(row.applied.change_sha256, changeSha256({ function_name: row.function_name, ...row.applied.applied_change }));
  for (const evidence of ['49792306364', '153402754884', 'READY', '57 variables', 'LastUpdateStatus Successful', 'AWS_ENDORSEMENT_AUTO_ADVANCE "true" (unchanged)', 'Not verified by this record', 'Rollback']) {
    assert.ok(row.applied.notes.includes(evidence), evidence);
  }
  assert.doesNotMatch(row.applied.notes, /2eff5f1a|435fecdf|f56ed221/);
  for (const key of KEYS) assert.doesNotMatch(key, /SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|TOKEN|CREDENTIAL/);
  // Auto-advance is live and stays as it is: this change neither set nor unset it.
  assert.equal(row.applied.applied_change.set.AWS_ENDORSEMENT_AUTO_ADVANCE, undefined);
  assert.equal(row.applied.applied_change.unset.AWS_ENDORSEMENT_AUTO_ADVANCE, undefined);
  assert.equal(row.inspect.run_id, '49789450235');
  assert.equal(row.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49789450235');
  assert.equal(row.inspect.main_commit, '075677e8e923f3e35576bd30c66424d504d4d943');
  assert.equal(row.inspect.live_revision_id, '890b9f97-59c2-4489-9cbf-2e4a0103fba8');
  assert.equal(row.inspect.live_code_sha256, 'eeAS+XMVdr6ac04qEvvKa5Njhkgcug5boFxdhYRGYHo=');
  assert.equal(row.inspect.live_configuration_sha256, 'fa539bae66916e55d88744046c73120603e17e6df255037f2804f593a326962f');
  assert.equal(row.inspect.live_variable_count, 55);
  for (const evidence of ['Keep auto advance on', 'CREATE AUTO DEPOSIT DRY RUN SCHEDULE IN PRODUCTION', 'CREATE AUTO PAYOUT DRY RUN SCHEDULE IN PRODUCTION',
    '49788637421', '49789135425', '3a0be570-143e-4306-9cfc-05cf76a9a22a', '153392979466', 'PENDING_PLAN', '49445452196', '49611429093',
    'They deposit nothing and pay nothing', 'APPLY API CONFIGURATION TO PRODUCTION', 'Planning only until applied', 'Not verified by this plan',
    'Rollback', 'history[9]']) {
    assert.ok(row.inspect.notes.includes(evidence), evidence);
  }
  // No tenant or actor id is committed: the schedule run inputs stay out of the plan.
  assert.doesNotMatch(row.inspect.notes, /2eff5f1a|435fecdf|f56ed221/);
  // The live package is the one the sixteenth production rebuild's apply recorded.
  const rebuild = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.production;
  const sixteenth = rebuild.applied?.run_id === '49696437587' ? rebuild.applied : rebuild.history.find((h) => h.applied?.run_id === '49696437587')?.applied;
  assert.ok(sixteenth, 'the sixteenth production rebuild apply is recorded');
  assert.equal(row.inspect.live_code_sha256, sixteenth.code_sha256_after);
  assert.equal(row.inspect.live_revision_id, sixteenth.revision_id_after);
  // The staging acceptance: the green staging applies of the same two keys.
  assert.deepEqual(Object.keys(raw.environments.staging.history[6].applied.applied_change.set), ['AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED']);
  assert.equal(raw.environments.staging.history[6].applied.run_id, '49445452196');
  assert.deepEqual(Object.keys(raw.environments.staging.history[7].applied.applied_change.set), ['AWS_AUTO_PAYOUT_DRY_RUN_ENABLED']);
  assert.equal(raw.environments.staging.history[7].applied.run_id, '49611429093');
  // Both jobs read exactly these keys.
  const deposit = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/auto-deposit-dry-run.mjs'), 'utf8');
  assert.ok(deposit.includes("String(process.env.AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED || '').trim().toLowerCase() === 'true'"));
  const payout = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/auto-payout-dry-run.mjs'), 'utf8');
  assert.ok(payout.includes("export const autoPayoutDryRunEnabled = () => process.env.AWS_AUTO_PAYOUT_DRY_RUN_ENABLED === 'true';"));
  // The applied change, replayed: READY with neither key live, ALREADY_ACCEPTED with both, a collision on another value.
  const replay = { ...raw, environments: { ...raw.environments, production: { ...row, ...row.applied.applied_change } } };
  const ready = evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: { KEEP: '1' } });
  assert.equal(ready.ok, true, ready.message);
  assert.equal(ready.details.state, 'READY');
  assert.deepEqual(ready.details.target, { KEEP: '1', AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED: 'true', AWS_AUTO_PAYOUT_DRY_RUN_ENABLED: 'true' });
  assert.equal(evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: ready.details.target }).details.state, 'ALREADY_ACCEPTED');
  const collision = evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: { KEEP: '1', AWS_AUTO_PAYOUT_DRY_RUN_ENABLED: 'false' } });
  assert.equal(collision.ok, false);
  assert.equal(collision.code, CODES.DEPLOYMENT_COLLISION);
});

test('the committed plan records the automatic deposit, automatic payout and endorsement reminders flags on in production (inspect 49812802753, apply 49818248843); production keeps it in history', () => {
  // Owner, 2026-12-16: "I wanna start testing it now in production", then "Yes" with the three production schedule phrases.
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  // The production sweep write flag plan (inspect 49872072547) moved it into history[11] verbatim.
  assert.deepEqual(Object.keys(raw.environments.production.history[11]), ['inspect', 'applied']);
  const row = { function_name: raw.environments.production.function_name, history: raw.environments.production.history.slice(0, 11), ...raw.environments.production.history[11] };
  assert.equal(row.function_name, 'checksops-production-prep-api');
  const KEYS = ['AWS_AUTO_DEPOSIT_ENABLED', 'AWS_AUTO_PAYOUT_ENABLED', 'AWS_ENDORSEMENT_REMINDERS_ENABLED'];
  assert.deepEqual(row.applied.applied_change, { set: Object.fromEntries(KEYS.map((key) => [key, { from: null, to: 'true' }])), unset: {} });
  for (const key of KEYS) assert.doesNotMatch(key, /SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|TOKEN|CREDENTIAL/);
  // Auto-advance and the practice-run flags stay as they are.
  for (const key of ['AWS_ENDORSEMENT_AUTO_ADVANCE', 'AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED', 'AWS_AUTO_PAYOUT_DRY_RUN_ENABLED']) {
    assert.equal(row.applied.applied_change.set[key], undefined, key);
    assert.equal(row.applied.applied_change.unset[key], undefined, key);
  }
  assert.equal(row.history.length, 11);
  assert.equal(row.history[10].applied.run_id, '49792465608');
  assert.equal(row.inspect.run_id, '49812802753');
  assert.equal(row.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49812802753');
  assert.equal(row.inspect.main_commit, '59e40c99ef571dc5ec53da832139d47107280d06');
  assert.equal(row.inspect.live_variable_count, 57);
  // The live state is the one the previous section's apply left: nothing moved in between.
  assert.equal(row.inspect.live_revision_id, row.history[10].applied.revision_id_after);
  assert.equal(row.inspect.live_configuration_sha256, row.history[10].applied.configuration_sha256_after);
  assert.equal(row.inspect.live_code_sha256, row.history[10].applied.code_sha256);
  for (const evidence of ['I wanna start testing it now in production"', 'CREATE AUTO DEPOSIT SCHEDULE IN PRODUCTION', 'CREATE AUTO PAYOUT SCHEDULE IN PRODUCTION',
    'CREATE ENDORSEMENT REMINDER SCHEDULE IN PRODUCTION', '49812092680', '49812421455', '153474062973', 'PENDING_PLAN', 'deposit.auto_authorize', 'payout.auto_arm',
    'production email is real', 'claim nothing', 'APPLY API CONFIGURATION TO PRODUCTION', 'Planning only until applied', 'Not verified by this record', 'Rollback', 'history[10]']) {
    assert.ok(row.inspect.notes.includes(evidence), evidence);
  }
  // The apply: the same RevisionId and configuration the inspect read, the code untouched.
  assert.equal(row.applied.run_id, '49818248843');
  assert.equal(row.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49818248843');
  assert.equal(row.applied.main_commit, '1f145cabe54971b799237a95ee1d270e500fbd19');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO PRODUCTION');
  assert.equal(row.applied.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/pull/2482');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, 'b6736996-8d92-4a9c-8c29-e8594442ee66');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.configuration_sha256_after, '3ef0cd42ece72051267a2abb45c0a27ed9ea909ee3b785abade4b2c4f19ee0a4');
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  assert.equal(row.applied.applied_at, '2026-12-16T14:20:47.169Z');
  assert.deepEqual(row.applied.smoke, ['/health', '/db-health']);
  // The recorded change hash is the one the repo's own function derives from the applied change (and the one the runs printed).
  assert.equal(row.applied.change_sha256, '66272786d9d80801d11d0db37f8660edfbdfc35e0992fa59e4dce04f46e4be0b');
  assert.equal(row.applied.change_sha256, changeSha256({ function_name: row.function_name, ...row.applied.applied_change }));
  for (const evidence of ['"APPLY API CONFIGURATION TO PRODUCTION"', '#2482', '1f145ca', '6470b3b', '49816885956', '153488462908', '153493295884', 'github-production-config-49818248843',
    'f269147ce1b893a342d42210d168b832553cdfe12339e45be4e5028b97faa100', 'd5aeb359-1022-482c-b4a6-c85c2c635c56', '60 variables', 'GetFunctionConfiguration', 'AWS_ENDORSEMENT_AUTO_ADVANCE still "true"',
    '49812092680', '49812421455', '49814797924', 'moved no money', 'Not verified by this record', 'Rollback']) {
    assert.ok(row.applied.notes.includes(evidence), evidence);
  }
  // No tenant or actor id is committed.
  assert.doesNotMatch(row.inspect.notes, /2eff5f1a|435fecdf|f56ed221/);
  assert.doesNotMatch(row.applied.notes, /2eff5f1a|435fecdf|f56ed221/);
  // The three jobs read exactly these keys.
  const deposit = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/auto-deposit.mjs'), 'utf8');
  assert.ok(deposit.includes("String(process.env.AWS_AUTO_DEPOSIT_ENABLED || '').trim().toLowerCase() === 'true'"));
  const payout = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/auto-payout.mjs'), 'utf8');
  assert.ok(payout.includes("export const autoPayoutEnabled = () => process.env.AWS_AUTO_PAYOUT_ENABLED === 'true';"));
  const reminders = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/endorsement-reminder-sender.mjs'), 'utf8');
  assert.ok(reminders.includes("String(process.env.AWS_ENDORSEMENT_REMINDERS_ENABLED || '').trim().toLowerCase() === 'true'"));
  // The applied change, replayed: READY with none of the keys live, ALREADY_ACCEPTED with all three, a collision on another value.
  const replay = { ...raw, environments: { ...raw.environments, production: { ...row, status: 'planned', ...row.applied.applied_change } } };
  const before = { KEEP: '1', AWS_ENDORSEMENT_AUTO_ADVANCE: 'true' };
  const ready = evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: before });
  assert.equal(ready.ok, true, ready.message);
  assert.equal(ready.details.state, 'READY');
  assert.deepEqual(ready.details.target, { ...before, ...Object.fromEntries(KEYS.map((key) => [key, 'true'])) });
  assert.equal(evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: ready.details.target }).details.state, 'ALREADY_ACCEPTED');
  const collision = evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: { ...before, AWS_AUTO_PAYOUT_ENABLED: 'false' } });
  assert.equal(collision.ok, false);
  assert.equal(collision.code, CODES.DEPLOYMENT_COLLISION);
});

test('the committed plan turns the automatic payout sweep save on in production (inspect 49872072547) and records the apply (run 49876107894); production keeps it in history', () => {
  // Owner, 2026-12-16: "DEPLOY providers/parity/moov-onboard.mjs TO PRODUCTION", "DEPLOY providers.mjs TO PRODUCTION", then "Turn on the switch".
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  const section = loadConfigPlan(REPO_ROOT, 'production');
  // The ClaimTitan sync flag plan (inspect 50853652274) moved it into history[12] verbatim.
  const production = raw.environments.production;
  assert.deepEqual(Object.keys(production.history[12]), ['inspect', 'applied']);
  const row = { function_name: production.function_name, history: production.history.slice(0, 12), ...production.history[12] };
  assert.equal(row.function_name, 'checksops-production-prep-api');
  assert.equal(production.history.length, 14);
  const KEY = 'AWS_MOOV_SWEEP_WRITE_PRODUCTION_ENABLED';
  assert.deepEqual(row.applied.applied_change, { set: { [KEY]: { from: null, to: 'true' } }, unset: {} });
  // The apply: the RevisionId and configuration the inspect read, the code untouched.
  assert.equal(row.applied.run_id, '49876107894');
  assert.equal(row.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49876107894');
  assert.equal(row.applied.main_commit, 'cd0c7153f524244a08e298c60d1ce7b6092596b9');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO PRODUCTION');
  assert.equal(row.applied.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/pull/2497');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, '60da76bc-f8ee-4f86-81ef-7522c48c98eb');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.configuration_sha256_after, 'cc0db78a25699383e2da867b2806f127c27bff6f2c47479f5757f7cc7e935032');
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  assert.equal(row.applied.applied_at, '2026-12-16T18:47:41.502Z');
  assert.deepEqual(row.applied.smoke, ['/health', '/db-health']);
  // The recorded change hash is the one the repo's own function derives from the applied change (and the one the runs printed).
  assert.equal(row.applied.change_sha256, 'b090341670f1f83edadabc45b27949ac3e4dc789985193d02ef9d941483e258a');
  assert.equal(row.applied.change_sha256, changeSha256({ function_name: row.function_name, ...row.applied.applied_change }));
  for (const evidence of ['"Merge both when green"', '"APPLY API CONFIGURATION TO PRODUCTION"', '#2497', 'cd0c715', '57dd7ff', '49875493685', '153696880291', '153699049740',
    'github-production-config-49876107894', 'ab85bb33821ad83972c599f615677edb13329edf03fa4a6768b7d94028eaacba', '4a2d8d67-df36-44b4-8491-0f0bad2864b3', '61 variables',
    '"Moov shows the sweep"', 'sandbox accounts only', 'Not verified by this record', 'Rollback']) {
    assert.ok(row.applied.notes.includes(evidence), evidence);
  }
  assert.doesNotMatch(row.applied.notes, /2eff5f1a|435fecdf|f56ed221|e06ce502/);
  assert.doesNotMatch(KEY, /SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|TOKEN|CREDENTIAL/);
  // The flags already on stay as they are.
  for (const key of ['AWS_AUTO_DEPOSIT_ENABLED', 'AWS_AUTO_PAYOUT_ENABLED', 'AWS_ENDORSEMENT_REMINDERS_ENABLED', 'AWS_MOOV_ONBOARDING_PRODUCTION_ENABLED']) {
    assert.equal(section.set[key], undefined, key);
    assert.equal(section.unset[key], undefined, key);
  }
  assert.equal(row.history.length, 12);
  assert.equal(row.history[11].applied.run_id, '49818248843');
  assert.equal(row.inspect.run_id, '49872072547');
  assert.equal(row.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49872072547');
  assert.equal(row.inspect.main_commit, 'a3cb647b599651e39dab1a6c8ff0cae9bffb41df');
  assert.equal(row.inspect.live_variable_count, 60);
  assert.equal(row.inspect.live_revision_id, '2b7662f6-d12d-44e9-8f15-2eabdf9e8a23');
  assert.equal(row.inspect.live_code_sha256, 'Eb7ed3akQD0pvb1G7yIhutewVXIPl1Vy/LVaQKl0QCY=');
  assert.equal(row.inspect.live_configuration_sha256, '156bd9adea04b5830ef44202abfc50a900b8d5a1ffdecb002c243dbe1260d8f0');
  // The variable count is the previous apply's 60: nothing was added or removed in between.
  assert.ok(row.history[11].applied.notes.includes('60 variables'));
  for (const evidence of ['"Turn on the switch"', 'DEPLOY providers.mjs TO PRODUCTION', '49867491435', '49867840925', '49864019372', '49864288861',
    '153684679979', 'PENDING_PLAN', 'production_execution_blocked', 'money-write flag', 'never creates a provider wallet', 'Staging needs no change',
    'APPLY API CONFIGURATION TO PRODUCTION', 'Planning only until applied', 'Not verified by this record', 'Rollback', 'history[11]']) {
    assert.ok(row.inspect.notes.includes(evidence), evidence);
  }
  // No tenant or actor id is committed.
  assert.doesNotMatch(row.inspect.notes, /2eff5f1a|435fecdf|f56ed221|e06ce502/);
  // The production sweep save reads exactly this key, compared with "true".
  const onboard = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/providers/parity/moov-onboard.mjs'), 'utf8');
  assert.ok(onboard.includes(`export const SWEEP_WRITE_PRODUCTION_FLAG = '${KEY}';`));
  assert.ok(onboard.includes("String(process.env[SWEEP_WRITE_PRODUCTION_FLAG] || '') === 'true'"));
  // The applied change, replayed: READY with the key absent, ALREADY_ACCEPTED with it on, a collision on another value.
  const replay = { ...raw, environments: { ...raw.environments, production: { ...row, status: 'planned', ...row.applied.applied_change } } };
  const before = { KEEP: '1', AWS_AUTO_PAYOUT_ENABLED: 'true' };
  const ready = evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: before });
  assert.equal(ready.ok, true, ready.message);
  assert.equal(ready.details.state, 'READY');
  assert.deepEqual(ready.details.target, { ...before, [KEY]: 'true' });
  assert.equal(evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: ready.details.target }).details.state, 'ALREADY_ACCEPTED');
  const collision = evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: { ...before, [KEY]: 'false' } });
  assert.equal(collision.ok, false);
  assert.equal(collision.code, CODES.DEPLOYMENT_COLLISION);
});

test('the committed plan records the ClaimTitan sync flag on in production (inspect 50853652274, apply 50856770238); production keeps it in history', () => {
  // Owner, 2026-12-21: "1 then 2", "CREATE CLAIMTITAN SYNC SCHEDULE IN PRODUCTION" (run 50849573769, #2680), "Start flag plan PR",
  // "Merge 2681 when green", then "APPLY API CONFIGURATION TO PRODUCTION".
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  // The ClaimTitan claim refresh flag plan (inspect 50950520134) moved it into history[13] verbatim.
  const production = raw.environments.production;
  assert.deepEqual(Object.keys(production.history[13]), ['inspect', 'applied']);
  const row = { function_name: production.function_name, history: production.history.slice(0, 13), status: 'applied', ...production.history[13] };
  assert.equal(production.history.length, 14);
  const KEY = 'AWS_CLAIMTITAN_SYNC_ENABLED';
  assert.equal(row.function_name, 'checksops-production-prep-api');
  // Record-and-retire: the applied change is the planned one, the sync flag from absent.
  assert.deepEqual(row.applied.applied_change, { set: { [KEY]: { from: null, to: 'true' } }, unset: {} });
  // The apply: the RevisionId and configuration the inspect read, the code untouched.
  assert.equal(row.applied.run_id, '50856770238');
  assert.equal(row.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50856770238');
  assert.equal(row.applied.main_commit, '47197568810559d244a1a04b77e0f4851ba237a7');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO PRODUCTION');
  assert.equal(row.applied.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50798361169');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, '0b0c3023-a48c-476e-98d4-a61031428298');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.configuration_sha256_after, '321837c32cbc71df38312232be4e69fbb9d96a20998d5d456333bb1b1bd95c6b');
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  assert.equal(row.applied.applied_at, '2026-12-21T17:21:46.567Z');
  assert.deepEqual(row.applied.smoke, ['/health', '/db-health']);
  // The recorded change hash is the one the repo's own function derives from the applied change (and the one the runs printed).
  assert.equal(row.applied.change_sha256, 'ff5a8d65823a2c3c2aa23bd18e2e32c8646de9af33e157b48fae5fe637d2c31c');
  assert.equal(row.applied.change_sha256, changeSha256({ function_name: row.function_name, ...row.applied.applied_change }));
  for (const evidence of ['"Merge 2681 when green"', '"APPLY API CONFIGURATION TO PRODUCTION"', '#2681', '4719756', '52f0487', '50856476220', '156966670635', '156967678131',
    'github-production-config-50856770238', 'c868251fc06b9651dff2fae7c2e415a17acfe852f40f00ccfbcd0ef2dd71f6b5', '72b20321-1cea-4b44-be0a-d7ddfd448270', '62 variables',
    'moves no money', 'no note has been seen arriving in ClaimTitan from production', 'Not verified by this record', 'PAUSE CLAIMTITAN SYNC SCHEDULE IN PRODUCTION', 'Rollback']) {
    assert.ok(row.applied.notes.includes(evidence), evidence);
  }
  assert.doesNotMatch(KEY, /SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|TOKEN|CREDENTIAL/);
  // It is the key staging applied (run 50798361169), the change replayed against production's function.
  const staging = raw.environments.staging;
  const stagingApply = [...staging.history, staging].filter((entry) => entry.applied?.run_id === '50798361169');
  assert.equal(stagingApply.length, 1);
  assert.deepEqual(stagingApply[0].applied.applied_change, { set: { [KEY]: { from: null, to: 'true' } }, unset: {} });
  assert.equal(row.history.length, 13);
  assert.equal(row.history[12].applied.run_id, '49876107894');
  assert.equal(row.inspect.run_id, '50853652274');
  assert.equal(row.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50853652274');
  assert.equal(row.inspect.main_commit, 'd8149dc0f934870055db3231f4a263e0fc3bda78');
  assert.equal(row.inspect.live_variable_count, 61);
  assert.equal(row.inspect.live_revision_id, '9fd28689-704a-4dab-a175-e1371047716e');
  assert.equal(row.inspect.live_configuration_sha256, '19111e65d3455e7137c70d061e755add3522db10b97f660ab0543d06d2b26a69');
  assert.equal(row.inspect.live_code_sha256, 'VLnpu9jgeSIiM0ZO9xHN05muwF0FTgHpnhVRpPuzdSI=');
  // The variable count is the previous apply's 61: nothing was added or removed in between.
  assert.ok(row.history[12].applied.notes.includes('61 variables'));
  // The live package: the twenty-sixth production rebuild (apply 50710323132) carried claimtitan-sync.mjs, and production
  // overlay apply 50815385778 then replaced one Check Alt member, leaving this CodeSha256 and RevisionId.
  const rebuildPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.production;
  const rebuilds = [...rebuildPlan.history, rebuildPlan].filter((entry) => entry.applied?.run_id === '50710323132');
  assert.equal(rebuilds.length, 1);
  assert.equal(rebuilds[0].applied.code_sha256_after, 'D9B/0eAp0eTRaiKTXqzbCVnUDtxgDcucS6q6Czm3j0M=');
  const overlay = fs.readFileSync(path.join(REPO_ROOT, 'aws/tests/fixtures/production-checkalt-scheduled-time-budget-applied-manifest-2026-12-21.json'), 'utf8');
  assert.ok(overlay.includes(`50815385778`));
  assert.ok(overlay.includes(`D9B/0eAp0eTRaiKTXqzbCVnUDtxgDcucS6q6Czm3j0M= (RevisionId ${rebuilds[0].applied.revision_id_after}) -> ${row.inspect.live_code_sha256} (RevisionId ${row.inspect.live_revision_id})`));
  for (const evidence of ['"1 then 2"', '"CREATE CLAIMTITAN SYNC SCHEDULE IN PRODUCTION"', '"Start flag plan PR"', '50849573769', '#2680', '#2657', '#2667', '#2672',
    '156956896729', 'PENDING_PLAN', 'handleClaimTitanSyncJob', 'claimtitan_sync_disabled', 'ChecksOpsProductionClaimTitanSyncScheduleDeploy', 'moves no money',
    'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50798361169', 'APPLY API CONFIGURATION TO PRODUCTION', 'Planning only until applied',
    'no note has been sent to ClaimTitan from production', 'PAUSE CLAIMTITAN SYNC SCHEDULE IN PRODUCTION', 'Rollback', 'history[12]']) {
    assert.ok(row.inspect.notes.includes(evidence), evidence);
  }
  // The switch the code reads: off unless exactly "true".
  const job = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/claimtitan-sync.mjs'), 'utf8');
  assert.ok(job.includes("export const claimTitanSyncEnabled = (env = process.env) => String(env.AWS_CLAIMTITAN_SYNC_ENABLED || '') === 'true';"));
  // The applied change, replayed: READY while the key is absent, ALREADY_ACCEPTED once it is "true", a collision on another value.
  const replay = { ...raw, environments: { ...raw.environments, production: { ...row, status: 'planned', ...row.applied.applied_change } } };
  const before = { KEEP: '1', AWS_MOOV_SWEEP_WRITE_PRODUCTION_ENABLED: 'true' };
  const ready = evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: before });
  assert.equal(ready.ok, true, ready.message);
  assert.equal(ready.details.state, 'READY');
  assert.deepEqual(ready.details.target, { ...before, [KEY]: 'true' });
  assert.equal(evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: ready.details.target }).details.state, 'ALREADY_ACCEPTED');
  const collision = evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: { ...before, [KEY]: 'false' } });
  assert.equal(collision.ok, false);
  assert.equal(collision.code, CODES.DEPLOYMENT_COLLISION);
});

test('the committed plan records the ClaimTitan claim refresh flag on in production (inspect 50950520134, apply 50954254859) and starts the next change empty', () => {
  // Owner, 2026-12-22: "Card looks right, start the production rebuild inspect", "DEPLOY FULL API PACKAGE TO PRODUCTION" (apply
  // 50942136088, #2701, #2702), "Yes" to the production config inspect and the plan (#2703), "Yes" to merging it, then
  // "APPLY API CONFIGURATION TO PRODUCTION".
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  const section = loadConfigPlan(REPO_ROOT, 'production');
  const row = raw.environments.production;
  const KEY = 'AWS_CLAIMTITAN_REFRESH_ENABLED';
  assert.equal(row.function_name, 'checksops-production-prep-api');
  // Record-and-retire: the section is applied and lists no change; the applied change is the planned one, the refresh flag from absent.
  assert.equal(section.status, 'applied');
  assert.deepEqual(section.set, {});
  assert.deepEqual(section.unset, {});
  assert.deepEqual(row.applied.applied_change, { set: { [KEY]: { from: null, to: 'true' } }, unset: {} });
  // The apply: the RevisionId and configuration the inspect read, the code untouched.
  assert.equal(row.applied.run_id, '50954254859');
  assert.equal(row.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50954254859');
  assert.equal(row.applied.main_commit, 'c419b6124807c4f3027160912694d2f709dee0af');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO PRODUCTION');
  assert.equal(row.applied.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50922214195');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, '7448ba3a-6929-43c1-803e-7e36600fc7db');
  assert.equal(row.applied.configuration_sha256_before, row.inspect.live_configuration_sha256);
  assert.equal(row.applied.configuration_sha256_after, '99c772886ad38331dae06334d1bdd2c63e1cb7b8758dc5422974e3bd083f33ab');
  assert.equal(row.applied.code_sha256, row.inspect.live_code_sha256);
  assert.equal(row.applied.applied_at, '2026-12-22T02:28:50.943Z');
  assert.deepEqual(row.applied.smoke, ['/health', '/db-health']);
  // The recorded change hash is the one the repo's own function derives from the applied change (and the one the runs printed).
  assert.equal(row.applied.change_sha256, '12effdf45fcb38e92480fc54b128dadba5439e287615934a57795532a8bf3686');
  assert.equal(row.applied.change_sha256, changeSha256({ function_name: row.function_name, ...row.applied.applied_change }));
  for (const evidence of ['"APPLY API CONFIGURATION TO PRODUCTION"', '#2703', 'c419b61', '588e659', '50954127215', '157300558144', '157300974993',
    'github-production-config-50954254859', 'fd1b969a81e53430e4aa63ecdffff7bb881ced90d2882e6b47100edbfbab869e', '2b3a98ce-da25-410e-a427-2790d6f14129', '63 variables',
    'production-prep', 'never creates a ChecksOps claim', 'moves no money', 'no refresh run had happened at the read-back', 'Not verified by this record',
    'PAUSE CLAIMTITAN SYNC SCHEDULE IN PRODUCTION', 'Rollback']) {
    assert.ok(row.applied.notes.includes(evidence), evidence);
  }
  assert.doesNotMatch(KEY, /SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|TOKEN|CREDENTIAL/);
  // It is the key staging applied (run 50922214195), the change replayed against production's function.
  const staging = raw.environments.staging;
  const stagingApply = [...staging.history, staging].filter((entry) => entry.applied?.run_id === '50922214195');
  assert.equal(stagingApply.length, 1);
  assert.deepEqual(stagingApply[0].applied.applied_change, { set: { [KEY]: { from: null, to: 'true' } }, unset: {} });
  assert.equal(row.history.length, 14);
  assert.equal(row.history[13].applied.run_id, '50856770238');
  assert.equal(row.inspect.run_id, '50950520134');
  assert.equal(row.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50950520134');
  assert.equal(row.inspect.main_commit, 'c51e0a6725a54b5e59501b7d03739a06c65e670f');
  assert.equal(row.inspect.live_variable_count, 62);
  assert.equal(row.inspect.live_revision_id, '655e08c6-2168-450b-87b8-80ecfdf30097');
  assert.equal(row.inspect.live_configuration_sha256, '72e17a641776389d0375072aa3abfddd6c585e2290785b2a7f1bd5cd229166cb');
  assert.equal(row.inspect.live_code_sha256, 'aKaAj162yvZWhWvAgJFLa/5IfvB7XD34UbT29ZPdz/k=');
  // The variable count is the previous apply's 62: nothing was added or removed in between.
  assert.ok(row.history[13].applied.notes.includes('62 variables'));
  // The live package and RevisionId are the ones the twenty-seventh production rebuild (apply 50942136088) left; that rebuild
  // changed only the code (its variables hash read the same before and after), which is why the configuration hash moved on
  // from the previous apply's configuration_sha256_after.
  const rebuildPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.production;
  const rebuilds = [...rebuildPlan.history, rebuildPlan].filter((entry) => entry.applied?.run_id === '50942136088');
  assert.equal(rebuilds.length, 1);
  assert.equal(rebuilds[0].applied.code_sha256_after, row.inspect.live_code_sha256);
  assert.equal(rebuilds[0].applied.revision_id_after, row.inspect.live_revision_id);
  assert.equal(rebuilds[0].applied.revision_id_before, row.history[13].applied.revision_id_after);
  assert.ok(rebuilds[0].applied.notes.includes('b9453cfaaf998cd087864d6d0a36a4ae62aa7e41cc2a7956813ca615cbff8cf4 before and after'));
  assert.notEqual(row.inspect.live_configuration_sha256, row.history[13].applied.configuration_sha256_after);
  // The sync flag the refresh step rides on is on: the previous section's applied change, now history[13].
  assert.deepEqual(row.history[13].applied.applied_change, { set: { AWS_CLAIMTITAN_SYNC_ENABLED: { from: null, to: 'true' } }, unset: {} });
  for (const evidence of ['"Card looks right, start the production rebuild inspect"', '"DEPLOY FULL API PACKAGE TO PRODUCTION"', '"Yes"', '#2701', '#2702', '#2693', '#2680', '#2699',
    '157288484303', 'PENDING_PLAN', 'runClaimTitanRefresh', '62 variables', 'AWS_CLAIMTITAN_REFRESH_ENABLED absent', 'SQL 205', '50849573769', 'Not drift',
    'never creates a ChecksOps claim', 'never rewrites an existing link', 'at most 20 ClaimTitan requests per connection per run', 'writes no token anywhere', 'moves no money',
    'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50922214195', '"Card looks right"', 'APPLY API CONFIGURATION TO PRODUCTION', 'Planning only until applied',
    'no claim refresh has run against ClaimTitan from production', 'PAUSE CLAIMTITAN SYNC SCHEDULE IN PRODUCTION', 'Rollback', 'history[13]']) {
    assert.ok(row.inspect.notes.includes(evidence), evidence);
  }
  // The switch the code reads: off unless exactly "true".
  const job = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/claimtitan-sync.mjs'), 'utf8');
  assert.ok(job.includes("export const claimTitanRefreshEnabled = (env = process.env) => String(env.AWS_CLAIMTITAN_REFRESH_ENABLED || '') === 'true';"));
  // The applied change, replayed: READY while the key is absent, ALREADY_ACCEPTED once it is "true", a collision on another value.
  const replay = { ...raw, environments: { ...raw.environments, production: { ...row, status: 'planned', ...row.applied.applied_change } } };
  const before = { KEEP: '1', AWS_CLAIMTITAN_SYNC_ENABLED: 'true' };
  const ready = evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: before });
  assert.equal(ready.ok, true, ready.message);
  assert.equal(ready.details.state, 'READY');
  assert.deepEqual(ready.details.target, { ...before, [KEY]: 'true' });
  assert.equal(evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: ready.details.target }).details.state, 'ALREADY_ACCEPTED');
  const collision = evaluateConfigChange({ plan: replay, environment: 'production', liveVariables: { ...before, [KEY]: 'false' } });
  assert.equal(collision.ok, false);
  assert.equal(collision.code, CODES.DEPLOYMENT_COLLISION);
});

test('the committed plan holds the ClaimTitan field updates flag on in staging (inspect 51102363709, apply 51113500210) and starts the next change empty', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CONFIG_PLAN_REL), 'utf8'));
  const section = loadConfigPlan(REPO_ROOT, 'staging');
  const row = raw.environments.staging;
  assert.equal(section.status, 'applied');
  assert.equal(row.function_name, 'checksops-staging-api');
  assertStagingStartsTheNextChangeEmpty();
  // The applied change is the field updates flag alone.
  assert.deepEqual(row.applied.applied_change, { set: { AWS_CLAIMTITAN_FIELD_UPDATES_ENABLED: { from: null, to: 'true' } }, unset: {} });
  // The apply ran on a fresh inspect (51112578364), not the plan's: another workstream's forty-seventh staging rebuild
  // (apply 51108866737) moved the code and RevisionId in between, not the variables. The code was untouched by the apply.
  assert.equal(row.applied.run_id, '51113500210');
  assert.equal(row.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/51113500210');
  assert.equal(row.applied.main_commit, '6b74af48ab6f06c5ea8e4d86836e01f9f659cfcd');
  assert.equal(row.applied.approval_phrase, 'APPLY API CONFIGURATION TO STAGING');
  assert.equal(row.applied.state, 'VERIFIED');
  assert.equal(row.applied.revision_id_before, '01f02bbf-61a4-43d7-af97-4e73a0ae3dbe');
  assert.notEqual(row.applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(row.applied.revision_id_after, '1a867f14-e956-4da4-aabb-5aad19b28aa7');
  assert.equal(row.applied.configuration_sha256_before, '082b3ec7a17034a577c83b595cd0dacdaec46cfafa6f9b9e160f397165a34155');
  assert.equal(row.applied.configuration_sha256_after, '60763a5d9c1267e846b85a8d3e67a38f364d54b9aaa1ff5262066ef2c7f7d1d1');
  assert.equal(row.applied.code_sha256, 'JKRPf8Ml0faXM5m/bsjEXl0sGRwLzS8L94cp08B+oLo=');
  // That rebuild's own record: it started from the plan inspect's RevisionId and left the one the apply started from.
  const stagingRebuilds = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.staging;
  const between = [...stagingRebuilds.history, stagingRebuilds].filter((entry) => entry.applied?.run_id === '51108866737');
  assert.equal(between.length, 1);
  assert.equal(between[0].applied.revision_id_before, row.inspect.live_revision_id);
  assert.equal(between[0].applied.revision_id_after, row.applied.revision_id_before);
  assert.equal(between[0].applied.code_sha256_after, row.applied.code_sha256);
  assert.equal(Object.keys({ ...between[0].members, ...between[0].added, ...between[0].removed }).includes('claimtitan-sync.mjs'), false);
  assert.equal(row.applied.applied_at, '2026-12-22T16:45:39.551Z');
  assert.deepEqual(row.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // The recorded change hash is the one the repo's own function derives from the applied change (and the one the runs printed).
  assert.equal(row.applied.change_sha256, '05dc6ed4b661428ac7a0ecce5e5080fead4c789a57cd14c14948803a04dee431');
  assert.equal(row.applied.change_sha256, changeSha256({ function_name: row.function_name, ...row.applied.applied_change }));
  for (const evidence of ['"APPLY API CONFIGURATION TO STAGING"', '"Merge 2719 when green"', '#2719', '6b74af48', 'ffd38cca', '#2720', '51108866737', '51112578364', '157836566043',
    '157839897077', 'github-staging-config-51113500210', 'cc547c94b40ccb25b2881a6c7663865d988fd1f14a51020000d5238278d35097', 'cb496de6-3774-443d-8cf5-a3848615a61a',
    '58 variables', 'GetFunctionConfiguration', 'CHECKSOPS_ENV staging', 'claimtitan-sync.mjs b861d8b3 stayed live', 'never clears a value', 'moves no money',
    'whether any claim field was updated', 'Production is not touched', 'unsets AWS_CLAIMTITAN_FIELD_UPDATES_ENABLED']) {
    assert.ok(row.applied.notes.includes(evidence), evidence);
  }
  assert.doesNotMatch('AWS_CLAIMTITAN_FIELD_UPDATES_ENABLED', /SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|TOKEN|CREDENTIAL/);
  assert.equal(row.history.length, 15);
  assert.equal(row.history[14].applied.run_id, '50922214195');
  assert.equal(row.inspect.run_id, '51102363709');
  assert.equal(row.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/51102363709');
  assert.equal(row.inspect.main_commit, '23cdd137119540af47961aa9c7d60bc93bf4b2f8');
  assert.equal(row.inspect.live_variable_count, 57);
  assert.equal(row.inspect.live_revision_id, '9cd620e1-8314-4cd4-8e31-4fd7f1568ed9');
  assert.equal(row.inspect.live_configuration_sha256, '8aeb442911ab71fc52718abf86c71ef9402749f34d164055c90ec97015b5d828');
  // The live package is the one the forty-sixth staging rebuild's apply recorded (run 51098858947), which carries the
  // field-update step; that rebuild changed only the code (its variables hash read the same before and after), which is
  // why the configuration hash moved on from the previous apply's configuration_sha256_after.
  assert.equal(row.inspect.live_code_sha256, 'GFzTcyrqb2eeL2on98ESuIKXzouCgM54BcludKYynrs=');
  const rebuildPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.staging;
  const rebuilds = [...rebuildPlan.history, rebuildPlan].filter((entry) => entry.applied?.run_id === '51098858947');
  assert.equal(rebuilds.length, 1);
  assert.equal(rebuilds[0].applied.code_sha256_after, row.inspect.live_code_sha256);
  assert.equal(rebuilds[0].applied.revision_id_after, row.inspect.live_revision_id);
  assert.ok(rebuilds[0].applied.notes.includes('21d03c58b100e409d896f5713b89dd988aceb1b853fbbda00acf8e8e9692bd8e before and after'));
  assert.ok(rebuilds[0].applied.notes.includes('claimtitan-sync.mjs changed a17afd28... -> b861d8b3...'));
  assert.notEqual(row.inspect.live_configuration_sha256, row.history[14].applied.configuration_sha256_after);
  // The refresh flag the field-update step rides on is on: the previous section's applied change, now history[14].
  assert.deepEqual(row.history[14].applied.applied_change, { set: { AWS_CLAIMTITAN_REFRESH_ENABLED: { from: null, to: 'true' } }, unset: {} });
  for (const evidence of ['"Start the staging config plan"', '"Record PR merged, start the staging config plan"', 'PENDING_PLAN', 'claimTitanFieldUpdatesEnabled',
    '57 variables', 'AWS_CLAIMTITAN_FIELD_UPDATES_ENABLED absent', 'SQL 207', '51098858947', '#2716', '#2717', '50721329799',
    'never changes the claim number, claim amount, email, phone, mortgage company or status', 'never clears a value', 'At most 100 claims per connection per run',
    'writes no token anywhere', 'moves no money', 'APPLY API CONFIGURATION TO STAGING', 'Production is not touched', 'no field update has run against ClaimTitan', 'history[14]']) {
    assert.ok(row.inspect.notes.includes(evidence), evidence);
  }
  // The switch the code reads: off unless exactly "true".
  const job = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/claimtitan-sync.mjs'), 'utf8');
  assert.ok(job.includes("export const claimTitanFieldUpdatesEnabled = (env = process.env) => String(env.AWS_CLAIMTITAN_FIELD_UPDATES_ENABLED || '') === 'true';"));
  // Production does not list the key, and no earlier staging section does.
  assert.equal(JSON.stringify(raw.environments.production).includes('AWS_CLAIMTITAN_FIELD_UPDATES_ENABLED'), false);
  assert.equal(JSON.stringify(row.history).includes('AWS_CLAIMTITAN_FIELD_UPDATES_ENABLED'), false);
  // The applied change, replayed: READY while the key is absent, ALREADY_ACCEPTED once it is "true", a collision on another value.
  const replay = { ...raw, environments: { ...raw.environments, staging: { ...row, ...row.applied.applied_change } } };
  const before = { KEEP: '1', AWS_CLAIMTITAN_SYNC_ENABLED: 'true', AWS_CLAIMTITAN_REFRESH_ENABLED: 'true' };
  const ready = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: before });
  assert.equal(ready.ok, true, ready.message);
  assert.equal(ready.details.state, 'READY');
  assert.deepEqual(ready.details.target, { ...before, AWS_CLAIMTITAN_FIELD_UPDATES_ENABLED: 'true' });
  assert.equal(evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: ready.details.target }).details.state, 'ALREADY_ACCEPTED');
  const collision = evaluateConfigChange({ plan: replay, environment: 'staging', liveVariables: { ...before, AWS_CLAIMTITAN_FIELD_UPDATES_ENABLED: 'false' } });
  assert.equal(collision.ok, false);
  assert.equal(collision.code, CODES.DEPLOYMENT_COLLISION);
});
