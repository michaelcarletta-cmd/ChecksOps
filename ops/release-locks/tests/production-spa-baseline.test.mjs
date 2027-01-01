/**
 * Fail-closed production SPA baseline guards.
 * Synthetic local tests only. Does not write AWS or production.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  classificationErrors,
  isSpaOnlyProductionLock,
  loadJson,
  validateReleaseLocks,
} from '../../../scripts/lib/release-locks.mjs';
import { compareCandidate } from '../../../scripts/production-deploy-guard.mjs';
import { loadReleaseLockInputs } from '../../../scripts/validate-release-locks.mjs';
import {
  ACCEPTED_PRODUCTION_SPA,
  PRODUCTION_SPA_ID,
  SAFE_SPA_DEPLOY_MODE,
  compareProductionSpaCandidate,
} from '../../../scripts/lib/production-spa-baseline.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function lockedComponent() {
  return loadJson(path.join(ROOT, 'ops/release-locks/locked-components.json')).components[PRODUCTION_SPA_ID];
}

function currentPins(component = lockedComponent()) {
  const fp = component.deployment_fingerprint || {};
  return {
    spa_bundle: fp.spa_bundle,
    spa_sha256: fp.spa_sha256,
    index_html_sha256: fp.config_hash,
    s3_version: fp.cloudfront_deployment_fingerprint,
  };
}

function currentBaselineCandidate({ deploy = true } = {}) {
  const pins = currentPins();
  return {
    environment: 'production',
    approved: true,
    components: {
      [PRODUCTION_SPA_ID]: {
        deploy,
        hash: pins.spa_sha256,
        spa_bundle: pins.spa_bundle,
        index_html_sha256: pins.index_html_sha256,
        s3_version: pins.s3_version,
        based_on_baseline: { ...pins },
        preflight_production: { ...pins },
        live_production: { ...pins },
        deploy_mode: SAFE_SPA_DEPLOY_MODE,
        contains_accepted_baseline: true,
        reconciled_to_production_baseline: true,
      },
    },
  };
}

function writeCandidate(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prod-spa-candidate-'));
  const file = path.join(dir, 'candidate.json');
  fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
  return file;
}

test('production-spa lock records the accepted live baseline', () => {
  const component = lockedComponent();
  assert.equal(component.classification, 'PRODUCTION_LOCKED');
  assert.equal(component.production_active, true);
  assert.equal(component.artifact.type, 'spa');
  assert.equal(component.artifact.name, '/assets/index-DFydwkU_.js');
  assert.equal(component.artifact.hash, '82fba0cc76da725ceacd2a1bd61774f9a4014ae815f557a3c4cf2182eb0d4a49');
  assert.equal(component.artifact.version, 'JiOiAFenUIKwuC2YmpXcqv7..fdeLGx.');
  assert.equal(component.deployment_fingerprint.spa_bundle, '/assets/index-DFydwkU_.js');
  assert.equal(component.deployment_fingerprint.spa_sha256, '82fba0cc76da725ceacd2a1bd61774f9a4014ae815f557a3c4cf2182eb0d4a49');
  assert.equal(component.deployment_fingerprint.config_hash, 'f614ddb025a6f2142e22f41cc136c5f02c919c157084bbee0c4c4c81e95f7eac');
  assert.equal(component.deployment_fingerprint.cloudfront_deployment_fingerprint, 'JiOiAFenUIKwuC2YmpXcqv7..fdeLGx.');
  assert.equal(component.deployment_fingerprint.cloudfront_id, ACCEPTED_PRODUCTION_SPA.cloudfront_id);
  assert.notEqual(component.artifact.name, ACCEPTED_PRODUCTION_SPA.spa_bundle);
  assert.notEqual(component.artifact.name, '/assets/index-Bbftik1r.js');
  assert.notEqual(component.artifact.name, '/assets/index-DmV41U_z.js');
  assert.notEqual(component.artifact.name, '/assets/index-D56o3XJ6.js');
  assert.notEqual(component.artifact.name, '/assets/index-DgpcFKLi.js');
  assert.notEqual(component.artifact.name, '/assets/index-Bzx_QO9x.js');
  assert.notEqual(component.artifact.name, '/assets/index-5d2UPVCG.js');
  assert.notEqual(component.artifact.name, '/assets/index-BA1Yw3xn.js');
  assert.notEqual(component.artifact.name, '/assets/index-BOrdvozX.js');
  assert.notEqual(component.artifact.name, '/assets/index-B6te05iW.js');
  assert.notEqual(component.artifact.name, '/assets/index-CPu83wHJ.js');
  assert.notEqual(component.artifact.name, '/assets/index-DESkvZBG.js');
  assert.notEqual(component.artifact.name, '/assets/index-B6gCLwc1.js');
  assert.notEqual(component.artifact.name, '/assets/index-B8Oknfyx.js');
  assert.notEqual(component.artifact.name, '/assets/index-BlDszv2n.js');
  assert.notEqual(component.artifact.name, '/assets/index-Dr7_4U0c.js');
  assert.notEqual(component.artifact.name, '/assets/index-B5Uduq5j.js');
  assert.notEqual(component.artifact.name, '/assets/index-BIAg7sD_.js');
  assert.notEqual(component.artifact.name, '/assets/index-CZWWN8az.js');
  assert.notEqual(component.artifact.name, '/assets/index-D8m-BGUU.js');
  assert.notEqual(component.artifact.name, '/assets/index-Dig_HSk9.js');
  assert.notEqual(component.artifact.name, '/assets/index-CB5H3ewK.js');
  assert.notEqual(component.artifact.name, '/assets/index-XCVWkejn.js');
  assert.notEqual(component.artifact.name, '/assets/index-9AGBRC5D.js');
  assert.notEqual(component.artifact.name, '/assets/index-DD3cHcyu.js');
  assert.notEqual(component.artifact.name, '/assets/index-BgA34l0V.js');
  assert.notEqual(component.artifact.name, '/assets/index-BQTkXAwy.js');
  assert.notEqual(component.artifact.name, '/assets/index-BxHn6AKW.js');
  assert.notEqual(component.artifact.name, '/assets/index-ELEbFyH4.js');
  assert.notEqual(component.artifact.name, '/assets/index-D4H2RQjG.js');
  assert.notEqual(component.artifact.name, '/assets/index-CoGe4PVK.js');
  assert.notEqual(component.artifact.name, '/assets/index-ByxF_3jE.js');
  assert.notEqual(component.artifact.name, '/assets/index-DuWlFKq9.js');
  assert.notEqual(component.artifact.name, '/assets/index-9wmcw3M0.js');
  assert.notEqual(component.artifact.name, '/assets/index-2dZYxtuM.js');
  assert.notEqual(component.artifact.name, '/assets/index-CbyVwa5g.js');
  assert.notEqual(component.artifact.name, '/assets/index-C49w0BWU.js');
  assert.notEqual(component.artifact.name, '/assets/index-PNexKiv1.js');
  assert.notEqual(component.artifact.name, '/assets/index-6eURntiH.js');
  assert.notEqual(component.artifact.name, '/assets/index-B2IlK9fz.js');
  assert.notEqual(component.artifact.name, '/assets/index-C6zQuoSD.js');
  assert.notEqual(component.artifact.name, '/assets/index-noc-Nk4K.js');
  assert.notEqual(component.artifact.name, '/assets/index-Djmp7sym.js');
  assert.notEqual(component.artifact.name, '/assets/index-B8GMJEuR.js');
  assert.notEqual(component.artifact.name, '/assets/index-Ba_Ru95i.js');
  assert.notEqual(component.artifact.name, '/assets/index-daeUq0pk.js');
  assert.notEqual(component.artifact.name, '/assets/index-CHY_p4d4.js');
  assert.notEqual(component.artifact.name, '/assets/index-DL6TrXIq.js');
  assert.notEqual(component.artifact.name, '/assets/index-DMtlCIui.js');
  assert.notEqual(component.artifact.name, '/assets/index-C8nJpIN_.js');
  assert.notEqual(component.artifact.name, '/assets/index-BMlsQuA0.js');
  assert.notEqual(component.artifact.name, '/assets/index-CYd0V7H2.js');
  assert.notEqual(component.artifact.name, '/assets/index-xJlB2oRv.js');
  assert.notEqual(component.artifact.name, '/assets/index-BUyKqYhR.js');
  assert.notEqual(component.artifact.name, '/assets/index-C6V90YAZ.js');
  assert.notEqual(component.artifact.name, '/assets/index-CHN2oH2H.js');
  assert.notEqual(component.artifact.name, '/assets/index-cKv46ypQ.js');
  assert.notEqual(component.artifact.name, '/assets/index-B5zz1vmx.js');
  assert.notEqual(component.artifact.name, '/assets/index-BsoVtj3o.js');
  assert.notEqual(component.artifact.name, '/assets/index-BIzIBkyM.js');
  assert.notEqual(component.artifact.name, '/assets/index-DqAv0fU2.js');
  assert.notEqual(component.artifact.name, '/assets/index-DFza2aqg.js');
  assert.notEqual(component.artifact.name, '/assets/index-B2ROvpRY.js');
  assert.notEqual(component.artifact.name, '/assets/index-CraZiJF-.js');
  assert.notEqual(component.artifact.name, '/assets/index-BWVTPok1.js');
  assert.notEqual(component.artifact.name, '/assets/index-CSvTNGhp.js');
  assert.notEqual(component.artifact.name, '/assets/index-BZQpwS6H.js');
  assert.notEqual(component.artifact.name, '/assets/index-CEbo4Akx.js');
  assert.notEqual(component.artifact.name, '/assets/index-Dvi_Ghrs.js');
  assert.notEqual(component.artifact.name, '/assets/index-B9HOk4FW.js');
  assert.notEqual(component.artifact.name, '/assets/index-MhFPhxo6.js');
  assert.notEqual(component.artifact.name, '/assets/index-SX-pbtJf.js');
  assert.notEqual(component.artifact.name, '/assets/index-C6LiU5Pt.js');
  assert.notEqual(component.artifact.name, '/assets/index-C7zsbv9N.js');
  assert.notEqual(component.artifact.name, '/assets/index-CcDTLwU9.js');
  assert.notEqual(component.artifact.name, '/assets/index-Cp8cKgB3.js');
  assert.notEqual(component.artifact.name, '/assets/index-DNxl7rsn.js');
  assert.notEqual(component.artifact.name, '/assets/index-BzT1sbl6.js');
  assert.notEqual(component.artifact.name, '/assets/index-BUI0tRVn.js');
  assert.notEqual(component.artifact.name, '/assets/index-DbPmHDtk.js');
  assert.notEqual(component.artifact.name, '/assets/index-DewN8RMc.js');
  assert.notEqual(component.artifact.name, '/assets/index-De_WbM8A.js');
  assert.notEqual(component.artifact.name, '/assets/index-DMzWJZ4e.js');
  assert.notEqual(component.artifact.name, '/assets/index-Xz7QNU1R.js');
  assert.notEqual(component.artifact.name, '/assets/index-DxysoBKc.js');
  assert.notEqual(component.artifact.name, '/assets/index-DQqhEh8f.js');
  assert.notEqual(component.artifact.name, '/assets/index-DdV0DdKc.js');
  assert.notEqual(component.artifact.name, '/assets/index-DEbvEtwh.js');
  assert.notEqual(component.artifact.name, '/assets/index-DZpJSpjE.js');
  assert.notEqual(component.artifact.name, '/assets/index-DQ1-YFKI.js');
  assert.notEqual(component.artifact.name, '/assets/index-CyBpT2Li.js');
  assert.notEqual(component.artifact.name, '/assets/index-Waz0Ja4a.js');
  assert.notEqual(component.artifact.name, '/assets/index-CfXA_mVb.js');
  assert.notEqual(component.artifact.name, '/assets/index-EZQwSuwQ.js');
  assert.notEqual(component.artifact.name, '/assets/index-D733fm5r.js');
  assert.notEqual(component.artifact.name, '/assets/index-CEyauT5V.js');
  assert.notEqual(component.artifact.name, '/assets/index-BdvcIZLQ.js');
  assert.notEqual(component.artifact.name, '/assets/index-C1Jzt0Kc.js');
  assert.notEqual(component.artifact.name, '/assets/index-CkQ4hVtp.js');
  assert.notEqual(component.artifact.name, '/assets/index-BJgTme9Y.js');
  assert.notEqual(component.artifact.name, '/assets/index-CWWJASfO.js');
  assert.notEqual(component.artifact.name, '/assets/index-DExJPxuX.js');
  assert.notEqual(component.artifact.name, '/assets/index-B4MUOK6m.js');
  assert.notEqual(component.artifact.name, '/assets/index-Cvqifanx.js');
  assert.notEqual(component.artifact.name, '/assets/index-DUTJu-D4.js');
  assert.notEqual(component.artifact.name, '/assets/index-BpMeXWSA.js');
  assert.notEqual(component.artifact.name, '/assets/index-DTt9v449.js');
  assert.notEqual(component.artifact.name, '/assets/index-Bzpd8vrC.js');
  assert.notEqual(component.artifact.name, '/assets/index-DloYYEqV.js');
  assert.notEqual(component.artifact.name, '/assets/index-CTos34Yo.js');
  assert.notEqual(component.artifact.name, '/assets/index-DGEB2x3z.js');
  assert.notEqual(component.artifact.name, '/assets/index-DQk_S5Wt.js');
  assert.notEqual(component.artifact.name, '/assets/index-D5QBoorK.js');
  assert.notEqual(component.artifact.name, '/assets/index-Cb1_T1N6.js');
  assert.notEqual(component.artifact.name, '/assets/index-DkXXv_W7.js');
  assert.notEqual(component.artifact.name, '/assets/index-CFl-GikQ.js');
  assert.notEqual(component.artifact.name, '/assets/index-B2Z6Dk3H.js');
  assert.notEqual(component.artifact.name, '/assets/index-WPViFAzU.js');
  assert.notEqual(component.artifact.name, '/assets/index-BXQ67EDn.js');
  assert.notEqual(component.artifact.name, '/assets/index-BtyaEQ7-.js');
  assert.notEqual(component.artifact.name, '/assets/index-CifRnf_v.js');
  assert.notEqual(component.artifact.name, '/assets/index-kugOSjDo.js');
  assert.notEqual(component.artifact.name, '/assets/index-CFcLG-vA.js');
  assert.notEqual(component.artifact.name, '/assets/index-CH5Dcia5.js');
  assert.notEqual(component.artifact.name, '/assets/index-BpmSOfEe.js');
  assert.notEqual(component.artifact.name, '/assets/index-ClQZ4WRq.js');
  assert.notEqual(component.artifact.name, '/assets/index-KdN4pMMJ.js');
  assert.notEqual(component.artifact.name, '/assets/index-BTrD9fGM.js');
  assert.notEqual(component.artifact.name, '/assets/index-DGi8WOtW.js');
  assert.notEqual(component.artifact.name, '/assets/index-DzL_OXgE.js');
  assert.notEqual(component.artifact.name, '/assets/index-C6sG-UuZ.js');
  assert.notEqual(component.artifact.name, '/assets/index-DjlsfmkF.js');
  assert.notEqual(component.artifact.name, '/assets/index-CfJoAyTI.js');
  assert.notEqual(component.artifact.name, '/assets/index-7njxp75q.js');
  assert.notEqual(component.artifact.name, '/assets/index-MCVB_tVv.js');
  assert.notEqual(component.artifact.name, '/assets/index-tn_tAeR4.js');
  assert.notEqual(component.artifact.name, '/assets/index-CH6k6uXM.js');
  assert.notEqual(component.artifact.name, '/assets/index-D74D6Rht.js');
  assert.notEqual(component.artifact.name, '/assets/index-C9henET4.js');
  assert.equal(component.rollback.artifact, '/assets/index-C9henET4.js');
  assert.equal(isSpaOnlyProductionLock(component), true);
  assert.deepEqual(component.required_sql, []);
  assert.deepEqual(component.missing_evidence, []);
});

test('SPA-only PRODUCTION_LOCKED with empty SQL is allowed only with recorded spa identity', () => {
  const ok = classificationErrors({
    classification: 'PRODUCTION_LOCKED',
    production_active: true,
    source: { git_sha: 'a'.repeat(40), tree_hash: 'b'.repeat(64) },
    required_sql: [],
    artifact: { type: 'spa', hash: ACCEPTED_PRODUCTION_SPA.spa_sha256 },
    production_validation: {
      completed: true,
      environment: 'production',
      component: 'production-spa',
      git_sha: ACCEPTED_PRODUCTION_SPA.banner_overlay,
      artifact_identity: ACCEPTED_PRODUCTION_SPA.spa_bundle,
      recorded_at: ACCEPTED_PRODUCTION_SPA.accepted_at,
      evidence_producer: 'test',
      evidence_type: 'fixture',
      evidence_refs: ['ops/release-locks/proof/production-spa-baseline.md'],
    },
    deployment_fingerprint: {
      recorded: true,
      spa_bundle: ACCEPTED_PRODUCTION_SPA.spa_bundle,
      spa_sha256: ACCEPTED_PRODUCTION_SPA.spa_sha256,
    },
    rollback: { git_sha: ACCEPTED_PRODUCTION_SPA.source_lineage, artifact: '/assets/index-BPbQUNFr.js' },
    missing_evidence: [],
  }, 'production-spa', ROOT);
  assert.equal(ok.some((row) => /required_sql/.test(row)), false);

  const missingIdentity = classificationErrors({
    classification: 'PRODUCTION_LOCKED',
    production_active: true,
    source: { git_sha: 'a'.repeat(40), tree_hash: 'b'.repeat(64) },
    required_sql: [],
    artifact: { type: 'spa', hash: ACCEPTED_PRODUCTION_SPA.spa_sha256 },
    production_validation: { completed: false },
    deployment_fingerprint: { recorded: true },
    rollback: { git_sha: null, artifact: null, notes: 'none' },
    missing_evidence: ['artifact'],
  }, 'identity-cognito');
  assert.ok(missingIdentity.some((row) => /required_sql/.test(row)));
});

test('1. current accepted baseline passes production-spa preflight', () => {
  const manifest = { components: { [PRODUCTION_SPA_ID]: lockedComponent() } };
  const candidate = currentBaselineCandidate();
  assert.deepEqual(compareCandidate(manifest, candidate), []);
  assert.deepEqual(compareProductionSpaCandidate(lockedComponent(), candidate.components[PRODUCTION_SPA_ID]), []);
  const file = writeCandidate(candidate);
  assert.ok(fs.existsSync(file));
});

test('2. intentionally stale SPA candidate is rejected', () => {
  const manifest = { components: { [PRODUCTION_SPA_ID]: lockedComponent() } };
  const candidate = currentBaselineCandidate();
  candidate.components[PRODUCTION_SPA_ID] = {
    ...candidate.components[PRODUCTION_SPA_ID],
    hash: '0'.repeat(64),
    spa_bundle: '/assets/index-BAD1KYoF.js',
    based_on_baseline: {
      spa_bundle: '/assets/index-BAD1KYoF.js',
      spa_sha256: '0'.repeat(64),
      index_html_sha256: '1'.repeat(64),
      s3_version: 'stale-version',
    },
    contains_accepted_baseline: false,
    reconciled_to_production_baseline: false,
    source_branch: 'main',
  };
  const errors = compareCandidate(manifest, candidate);
  assert.ok(errors.some((row) => /stale SPA candidate/.test(row)));
  assert.ok(errors.some((row) => /based_on_baseline does not match/.test(row)));
  assert.ok(errors.some((row) => /unreconciled main/.test(row)));
});

test('3. production index.html/version change after preflight is rejected', () => {
  const manifest = { components: { [PRODUCTION_SPA_ID]: lockedComponent() } };
  const candidate = currentBaselineCandidate();
  const pins = currentPins();
  candidate.components[PRODUCTION_SPA_ID].live_production = {
    spa_bundle: pins.spa_bundle,
    spa_sha256: pins.spa_sha256,
    index_html_sha256: 'e'.repeat(64),
    s3_version: 'DRIFTED.VERSION',
  };
  const errors = compareCandidate(manifest, candidate);
  assert.ok(errors.some((row) => /TOCTOU/.test(row)));
  assert.ok(errors.some((row) => /does not match locked baseline/.test(row)));
});

test('4. candidate missing the accepted baseline is rejected', () => {
  const manifest = { components: { [PRODUCTION_SPA_ID]: lockedComponent() } };
  const candidate = {
    environment: 'production',
    approved: true,
    components: {
      [PRODUCTION_SPA_ID]: {
        deploy: true,
        hash: 'f'.repeat(64),
        spa_bundle: '/assets/index-FromMainOnly.js',
        source_branch: 'main',
        unreconciled_main: true,
        contains_accepted_baseline: false,
        reconciled_to_production_baseline: false,
        deploy_mode: SAFE_SPA_DEPLOY_MODE,
        preflight_production: currentPins(),
        live_production: currentPins(),
      },
    },
  };
  const errors = compareCandidate(manifest, candidate);
  assert.ok(errors.some((row) => /missing the accepted production baseline/.test(row)));
  assert.ok(errors.some((row) => /unreconciled main/.test(row)));
  assert.ok(errors.some((row) => /drops accepted production baseline/.test(row)));
});

test('5. current baseline plus a narrow future overlay is allowed through preflight', () => {
  const manifest = { components: { [PRODUCTION_SPA_ID]: lockedComponent() } };
  const candidate = currentBaselineCandidate();
  candidate.components[PRODUCTION_SPA_ID] = {
    ...candidate.components[PRODUCTION_SPA_ID],
    hash: 'a1'.repeat(32),
    spa_bundle: '/assets/index-FutureOverlay.js',
    contains_accepted_baseline: true,
    reconciled_to_production_baseline: true,
    source_branch: 'cursor/future-overlay',
  };
  assert.deepEqual(compareCandidate(manifest, candidate), []);
});

test('lock/live mismatch and destructive overwrite fail closed', () => {
  const manifest = { components: { [PRODUCTION_SPA_ID]: lockedComponent() } };
  const mismatch = currentBaselineCandidate();
  mismatch.components[PRODUCTION_SPA_ID].preflight_production = {
    spa_bundle: '/assets/index-Unexpected.js',
    spa_sha256: 'c'.repeat(64),
    index_html_sha256: 'd'.repeat(64),
    s3_version: 'OTHER',
  };
  mismatch.components[PRODUCTION_SPA_ID].live_production = {
    spa_bundle: '/assets/index-Unexpected.js',
    spa_sha256: 'c'.repeat(64),
    index_html_sha256: 'd'.repeat(64),
    s3_version: 'OTHER',
  };
  const mismatchErrors = compareCandidate(manifest, mismatch);
  assert.ok(mismatchErrors.some((row) => /does not match locked baseline/.test(row)));
  assert.equal(mismatchErrors.some((row) => /TOCTOU/.test(row)), false);

  const destructive = currentBaselineCandidate();
  destructive.components[PRODUCTION_SPA_ID].deploy_mode = 's3_sync_delete';
  const destructiveErrors = compareCandidate(manifest, destructive);
  assert.ok(destructiveErrors.some((row) => /destructive frontend deployment/.test(row)));
});

test('full release-lock manifest still validates after the SPA freeze', () => {
  const inputs = loadReleaseLockInputs(ROOT);
  const { errors } = validateReleaseLocks(inputs);
  assert.deepEqual(errors, []);
  assert.equal(inputs.manifest.components[PRODUCTION_SPA_ID].classification, 'PRODUCTION_LOCKED');
});
