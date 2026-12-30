/**
 * Production apply tools for SQL 90 to SQL 97
 * (scripts/deployment-guard/sql9x-*-production-apply.mjs; lib release-sql-production-apply.mjs
 * and release-sql-production-cli.mjs), mirroring the SQL 29 / 30 / 88 / 89 tool tests:
 *
 *   - the committed pins are pending (authorization "pending", execute false, no pre-state,
 *     no staging acceptance; SQL 103's is applied and retired (execute false, applied
 *     recorded), and its locked-state checks run on an explicit pre-authorization copy), bound to the staging pins, the predecessors and the production
 *     RDS, and name the built tooling; the tools are inventoried and registered in the one-shot;
 *   - evaluate / precheck / apply refuse before connecting (no pre-state, no approval, the
 *     staging acceptance, execute false, the phrase, the single-use id, replay, binding);
 *   - the CLI refuses credential flags and arbitrary SQL, and never spends a receipt or
 *     connects on a refusal; a staging receipt cannot authorize production;
 *   - on PostgreSQL 16: --inspect is BEGIN READ ONLY ... ROLLBACK, prints no row data and
 *     changes nothing; execute-authorized copies apply once each as checksops_admin in the
 *     release order; the superuser login is refused; a file that changes anything outside
 *     its scope rolls back.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CODES } from '../../scripts/deployment-guard/lib/errors.mjs';
import { acquireLease } from '../../scripts/deployment-guard/lib/lease.mjs';
import { issueReceipt } from '../../scripts/deployment-guard/lib/receipt.mjs';
import { ONE_SHOT_TOOLS } from '../../scripts/deployment-guard/lib/production-sql-one-shot.mjs';
import { refuseUnguardedDeploy } from '../../scripts/deployment-guard/require-guard.mjs';
import { RELEASE_2026_10_17_PENDING_SQL_PINS as STAGING } from '../../scripts/deployment-guard/lib/sql-executor-auth.mjs';
import { RELEASE_SQL_KEYS, RELEASE_SQL_SPECS } from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import {
  RELEASE_PRODUCTION,
  evaluateReleaseProductionApply,
  executeReleaseProductionApply,
  inspectReleaseProduction,
  loadReleaseProductionPin,
  precheckReleaseProductionApply,
  readPinnedReleaseSql,
} from '../../scripts/deployment-guard/lib/release-sql-production-apply.mjs';
import { pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLIS = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, RELEASE_PRODUCTION[key].cli)])));
const MAINS = Object.freeze(Object.fromEntries(await Promise.all(RELEASE_SQL_KEYS.map(async (key) => [key, (await import(CLIS[key])).main]))));
const COMMITTED = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, loadReleaseProductionPin(key, ROOT)])));
// SQL 106's production pin was execute-authorized (owner-approved pin change of 2026-10-21, #1120, on
// owner-accepted substitute staging evidence, checked in release-sql106-production-apply.test.mjs)
// until its record-and-retire change after its 2026-10-21 apply.
// SQL 97's production pin was execute-authorized (owner approved 2026-10-21, #1112, "Everything else
// should be pushed live no exceptions") until its record-and-retire change: its first pre-apply
// inspect of 2026-10-21 reported other_write_grants [checksops DELETE, checksops UPDATE] on
// financial_stepup_log, so it was not applied then; it was applied later on 2026-10-21, after SQL 106
// (its one-shot inspect then reported other_write_grants []). SQL 95's and
// SQL 99's production pins were (owner approved 2026-10-21) until their record-and-retire change
// after their 2026-10-21 applies (SQL 99's own checks are in release-sql98-100-production-apply.test.mjs).
// SQL 105's production pin was (owner approved 2026-10-20
// on owner-accepted substitute staging evidence, checked in release-sql105-production-apply.test.mjs)
// until its record-and-retire change after its 2026-10-20 apply. SQL 102's production pin was (owner approved 2026-10-19,
// #1078, on its guarded staging apply from the same pre-state) until its record-and-retire change
// after its 2026-10-20 apply. SQL 90's, SQL 91's, SQL 92's, SQL 93's, SQL 94's, SQL 96's,
// SQL 101's, SQL 103's and SQL 104's production pins were (owner approved 2026-10-19) until their record-and-retire changes
// after their 2026-10-19 applies: they record the apply in applied and are execute false again
// (SQL 101's, SQL 103's and SQL 104's own checks are in release-sql101-production-apply.test.mjs,
// release-sql103-production-apply.test.mjs and release-sql104-production-apply.test.mjs). Every other release pin is pending. The
// locked-state checks below run on an explicit pre-authorization copy of an applied pin.
// SQL 98's production pin was execute-authorized (owner approved 2026-10-19, owner-accepted
// substitute staging evidence) until its record-and-retire change after its 2026-10-19 apply; its
// own checks are in release-sql98-100-production-apply.test.mjs.
// SQL 108's production pin was execute-authorized (owner-approved pin change of 2026-10-21, #1132,
// "apply SQL 108 in production then ...", on its guarded staging apply from the same pre-state,
// checked in release-sql108-production-apply.test.mjs) until its record-and-retire change after its
// 2026-10-21 apply.
// SQL 109's production pin was execute-authorized (owner-approved pin change of 2026-10-21, #1143,
// "apply SQL 109 in production", on its guarded staging apply from the same pre-state, checked in
// release-sql109-production-apply.test.mjs) until its record-and-retire change after its 2026-10-21
// apply.
// SQL 110's production pin was execute-authorized (owner-approved pin change of 2026-10-22, #1167,
// "apply SQL 110 in production", on its guarded staging apply from the same pre-state, checked in
// release-sql110-production-apply.test.mjs) until its record-and-retire change after its 2026-10-22
// apply.
// SQL 111's production pin was execute-authorized (owner-approved pin change of 2026-10-23, #1177,
// "Run production", on its guarded staging apply from the same pre-state, checked in
// release-sql111-production-apply.test.mjs) until its record-and-retire change after its 2026-10-23
// apply.
// SQL 112's production pin was execute-authorized (owner-approved pin change of 2026-10-23, #1190,
// "applying SQL 112 for parity.", on its guarded staging apply from a different pre-state,
// owner-accepted as substitute evidence, checked in release-sql112-production-apply.test.mjs) until
// its record-and-retire change after its 2026-10-23 apply.
// SQL 113's production pin was execute-authorized (owner-approved pin change of 2026-10-23, #1208,
// "Approve SQL 113 for production", on its guarded staging apply from the same pre-state, checked in
// release-sql113-production-apply.test.mjs) until its record-and-retire change after its 2026-10-23
// apply.
// SQL 114's production pin was execute-authorized (owner-approved pin change of 2026-10-25, #1234,
// "approve SQL 114 production apply", on its guarded staging apply from the same pre-state, checked in
// release-sql114-production-apply.test.mjs) until its record-and-retire change after its 2026-10-25
// apply.
// SQL 116's production pin was execute-authorized (owner-approved pin change of 2026-10-26, #1266,
// "build the SQL 116 pin PR", on its guarded staging apply from the same pre-state, checked in
// release-sql116-production-apply.test.mjs) until its record-and-retire change after its 2026-10-26
// apply.
// SQL 118's production pin was execute-authorized (owner-approved pin change of 2026-10-27, #1283, on
// its guarded staging apply from the same pre-state, checked in release-sql118-production-apply.test.mjs)
// until its record-and-retire change after its 2026-10-27 apply.
// SQL 119's production pin was execute-authorized (owner-approved pin change of 2026-10-27, #1289, on its
// guarded staging read-live, already in the intended state there, checked in
// release-sql119-production-apply.test.mjs) until its record-and-retire change after its 2026-10-27 apply.
// SQL 115's production pin was execute-authorized (owner-approved pin change of 2026-10-27, #1290, after
// SQL 119, on its guarded staging apply whose pre-state differs only in the EXECUTE ACL, checked in
// release-sql115-production-apply.test.mjs) until its record-and-retire change after its 2026-10-27 apply.
// SQL 120's production pin was execute-authorized (owner-approved bundle of 2026-10-27, #1303, on its guarded
// staging apply from the same pre-state, checked in release-sql120-production-apply.test.mjs) until its
// record-and-retire change after its 2026-10-27 apply.
// SQL 121's production pin was execute-authorized (owner-approved pin change of 2026-10-27, #1320, on its
// guarded staging apply) until its record-and-retire change after its 2026-10-27 apply.
// SQL 122's production pin was execute-authorized (owner-approved pin change of 2026-10-27, #1323, on its
// guarded staging apply from the same pre-state) until its record-and-retire change after its 2026-10-28 apply.
// SQL 123's production pin was execute-authorized (owner-approved pin change of 2026-10-28, #1335, on its
// guarded staging apply from the same pre-state) until its record-and-retire change after its 2026-10-28 apply.
// SQL 124's production pin was execute-authorized (owner-approved pin change of 2026-10-28, #1350, on its
// guarded staging apply from the same pre-state) until its record-and-retire change after its 2026-10-28 apply.
// SQL 125's production pin was execute-authorized (owner-approved pin change of 2026-10-29, #1382, on its
// guarded staging apply from the same pre-state) until its record-and-retire change after its 2026-10-29 apply.
// SQL 126's production pin was execute-authorized (owner-approved pin change of 2026-10-29, #1394, on its
// guarded staging apply from staging's pre-state, which lacks production's checksops EXECUTE grant) until its
// record-and-retire change after its 2026-10-29 apply.
// SQL 127's production pin was execute-authorized (owner-approved pin change of 2026-10-29, #1410, on its
// guarded staging apply from the same pre-state) until its record-and-retire change after its 2026-10-29 apply.
// SQL 128's production pin was execute-authorized (owner-approved pin change of 2026-10-30, #1437, on its
// guarded staging apply, production's own pre-state) until its record-and-retire change after its 2026-10-30 apply.
// SQL 130's production pin was execute-authorized (owner-approved pin change of 2026-10-30, #1452, on its
// guarded staging apply, production's own pre-state) until its record-and-retire change after its 2026-10-30 apply.
// SQL 131's production pin was execute-authorized (owner-approved pin change of 2026-10-30, #1460, on its guarded
// staging read-live, already in the intended state there, production's own pre-state) until its record-and-retire
// change after its 2026-10-30 apply.
// SQL 132's production pin was execute-authorized (owner-approved pin change of 2026-10-30, #1467, on its guarded
// staging apply from the same pre-state, production's own pre-state) until its record-and-retire change after its
// 2026-10-30 apply.
// SQL 133's production pin was execute-authorized (owner-approved pin change of 2026-10-30, #1472, on its guarded
// staging apply from the same pre-state, production's own pre-state) until its record-and-retire change after its
// 2026-10-31 apply.
// SQL 134's production pin was execute-authorized (owner-approved pin change of 2026-10-31, #1473, on its guarded
// staging apply from the same pre-state, production's own pre-state) until its record-and-retire change after its
// 2026-10-31 apply.
// SQL 137's production pin was execute-authorized (owner-approved pin change of 2026-11-01, #1502, on its guarded
// staging apply; production's own pre-state, which differs from staging's) until its record-and-retire change after
// its 2026-11-01 apply.
// SQL 138's production pin was execute-authorized (owner-approved pin change of 2026-11-01, #1505, on its guarded
// staging apply from the same pre-state, production's own pre-state) until its record-and-retire change after its
// 2026-11-01 apply.
// SQL 139's production pin was execute-authorized (owner-approved pin change of 2026-11-02, #1519, on its guarded
// staging apply from the same pre-state, production's own pre-state) until its record-and-retire change after its
// 2026-11-02 apply.
// SQL 140's production pin was execute-authorized (owner-approved pin change of 2026-11-02, #1532, on its guarded
// staging apply from the same pre-state, production's own pre-state) until its record-and-retire change after its
// 2026-11-02 apply.
// SQL 136's production pin was execute-authorized (owner-approved pin change of 2026-11-02, #1536, on its guarded staging
// apply from the same pre-state, production's own pre-state, after #1498's API went live in production by rebuild run
// 41469896446) until its record-and-retire change after its 2026-11-02 apply.
// SQL 142's production pin was execute-authorized (owner-approved pin change of 2026-11-05, #1614, on its guarded
// staging apply from the same pre-state, production's own pre-state) until its record-and-retire change after its
// 2026-11-05 apply.
// SQL 143's production pin was execute-authorized (owner-approved pin change of 2026-11-05, #1624, on its guarded
// staging apply from the same pre-state, production's own pre-state) until its record-and-retire change after its
// 2026-11-05 apply.
// SQL 144's production pin was execute-authorized (owner-approved pin change of 2026-11-06, #1674, on its guarded
// staging apply from the same pre-state, production's own pre-state) until its record-and-retire change after its
// 2026-11-07 apply.
// SQL 145's production pin was execute-authorized (owner-approved pin change of 2026-11-07, #1685, on its guarded
// staging apply from the same pre-state, production's own pre-state) until its record-and-retire change after its
// 2026-11-07 apply.
// SQL 146's production pin was execute-authorized (owner-approved pin change of 2026-11-07, #1694, on its guarded
// staging apply from the same pre-state, production's own pre-state) until its record-and-retire change after its
// 2026-11-07 apply.
// SQL 147's production pin was execute-authorized (owner-approved pin change of 2026-11-10, #1736, on its guarded
// staging apply from the same pre-state, production's own pre-state) until its record-and-retire change after its
// 2026-11-10 apply.
// SQL 148's production pin was execute-authorized (owner-approved pin change of 2026-11-10, #1748, on its guarded
// staging apply from the same pre-state, production's own pre-state) until its record-and-retire change after its
// 2026-11-10 apply.
// SQL 150's production pin was execute-authorized (owner-approved pin change of 2026-11-11, #1756, on its guarded
// staging apply from the same pre-state, production's own pre-state) until its record-and-retire change after its
// 2026-11-11 apply.
// SQL 152's production pin was execute-authorized (owner-approved pin change of 2026-11-11, #1763, on its guarded
// staging apply from the same pre-state, production's own pre-state) until its record-and-retire change after its
// 2026-11-11 apply.
// SQL 76's production pin was execute-authorized (owner-approved pin change of 2026-11-11, #1775, "record the SQL 76
// production pin": the read-only production inspect SSM 3ba99c60 recorded as its pre-state, staging applied 2026-10-14 by
// run 38553052449 from the same pre-state) until its record-and-retire change after its 2026-11-11 apply.
// SQL 154's production pin was execute-authorized (owner-approved pin change of 2026-11-11, #1780, on its guarded
// staging apply from the same pre-state, production's own pre-state) until its record-and-retire change after its
// 2026-11-11 apply.
// SQL 156's production pin was execute-authorized (owner-approved pin change of 2026-11-11, #1791, on its guarded staging apply
// from the same pre-state, production's own pre-state) until its record-and-retire change after its 2026-11-11 apply.
// SQL 153's production pin was execute-authorized (owner-approved pin change of 2026-11-11, #1795, on its guarded staging
// apply from the same pre-state, production's own pre-state) until its record-and-retire change after its 2026-11-12 apply.
// SQL 158's production pin was execute-authorized (owner-approved pin change of 2026-11-12, #1814, on its guarded staging apply
// from the same pre-state, production's own pre-state) until its record-and-retire change after its 2026-11-12 apply.
// SQL 159's production pin was execute-authorized (owner-approved pin change of 2026-11-12, #1815, on its guarded staging read-live,
// already in the intended state there, production's own pre-state) until its record-and-retire change after its 2026-11-12 apply.
// SQL 162's production pin was execute-authorized (owner-approved pin change of 2026-11-13, #1847, on its guarded staging apply
// from the same pre-state, production's own pre-state) until its record-and-retire change after its 2026-11-13 apply.
// SQL 160's production pin was execute-authorized (owner-approved pin change of 2026-11-13, "Yes" to "Shall I open the pin PR?",
// #1855: the read-only production inspect SSM 4a5e9028 recorded as its pre-state, the guarded staging apply run 43353383753 from the
// same pre-state) until its record-and-retire change after its 2026-11-14 apply.
// SQL 163's pin was execute-authorized (owner-approved pin change of 2026-11-13, "Open the SQL 163 production pin PR", #1859: the
// read-only production inspect SSM 51819aad recorded as its pre-state, the guarded staging apply run 43361518188 from the same
// pre-state) until its record-and-retire change after its 2026-11-13 apply.
// SQL 164's pin was execute-authorized (owner-approved pin change of 2026-11-13, "Open the SQL 164 production pin PR", #1874: the
// read-only production inspect SSM ff99d916 recorded as its pre-state, the guarded staging apply run 43446058463 from the same
// pre-state) until its record-and-retire change after its 2026-11-13 apply.
// SQL 141's pin was execute-authorized (owner-approved pin change of 2026-11-13, "Open the SQL 141 production pin PR", #1883: the
// read-only production inspect SSM 5f545550 recorded as its pre-state, the guarded staging apply run 43479218106 from the same
// pre-state) until its record-and-retire change after its 2026-11-13 apply.
// SQL 165's pin was execute-authorized (owner-approved pin change of 2026-11-13, "Open the SQL 165 production pin PR", #1888: the
// read-only production inspect SSM 55b0c2ac recorded as its pre-state, the guarded staging apply run 43510673897 from the same
// pre-state) until its record-and-retire change after its 2026-11-13 apply.
// SQL 166's and SQL 167's production pins were execute-authorized (owner-approved pin change of 2026-11-14, "Yes" to "Shall I open
// the pin PR?", #1909: the read-only production inspect SSM 6b4e6de5 recorded as their pre-states, the guarded staging apply runs
// 43627727453 and 43628481801 from the same pre-states) until their record-and-retire change after their 2026-11-14 applies.
// SQL 168's production pin was execute-authorized (owner-approved pin change of 2026-11-16, "open the SQL 168 production pin PR",
// #1939: the read-only production inspect SSM 64f2c1ff recorded as its pre-state, the guarded staging apply run 43882991880 from the
// same pre-state) until its record-and-retire change after its 2026-11-16 apply.
// SQL 169's production pin was execute-authorized (owner-approved pin change of 2026-11-16, "open the SQL 169 production pin PR",
// #1949: the read-only production inspect SSM 29ddf3f2 recorded as its pre-state, the guarded staging apply run 43923431127 from the
// same pre-state) until its record-and-retire change after its 2026-11-16 apply.
// SQL 170's production pin was execute-authorized (owner-approved pin change of 2026-11-19, "open the SQL 170 production pin PR",
// #2022: the read-only production inspect SSM 67613a6c recorded as its pre-state, the guarded staging apply run 44576208345 from the
// same pre-state) until its record-and-retire change after its 2026-11-19 apply.
// SQL 171's production pin was execute-authorized (owner-approved pin change of 2026-11-19, "approve the SQL 171 production pin",
// #2027: the read-only production inspect SSM ffa9f784 recorded as its pre-state, the guarded staging apply run 44614240107 from the
// same pre-state) until its record-and-retire change after its 2026-11-19 apply.
// SQL 172's production pin was execute-authorized (owner-approved pin change of 2026-11-23, "Open the SQL 172 production pin PR",
// #2049: the read-only production inspect SSM 03050f81 recorded as its pre-state, the guarded staging apply run 45276313813 from the
// same pre-state) until its record-and-retire change after its 2026-11-23 apply.
// SQL 174's production pin was execute-authorized (owner-approved pin change of 2026-11-24, "open the SQL 174 pin PR", #2072:
// the read-only production inspect SSM c67d45d5 recorded as its pre-state, the guarded staging apply run 45500686914 from the same
// catalog pre-state) until its record-and-retire change after its 2026-11-24 apply.
// SQL 175's production pin was execute-authorized (owner-approved pin change of 2026-12-02, #2138: the read-only production
// inspect SSM 1766ba87 recorded as its pre-state, the guarded staging apply run 46881135966 from the same pre-state) until its
// record-and-retire change after its 2026-12-02 apply.
// SQL 176's production pin was execute-authorized (owner-approved pin change of 2026-12-03, #2159: the read-only production
// inspect SSM 8b709132 recorded as its pre-state, the guarded staging apply run 47102815772 from the same pre-state) until its
// record-and-retire change after its 2026-12-03 apply.
// SQL 177's production pin was execute-authorized (owner-approved pin change of 2026-12-04, #2171: the read-only production
// inspect SSM b53d9356 recorded as its pre-state, the guarded staging apply run 47235838216 from the same pre-state) until its
// record-and-retire change after its 2026-12-04 apply.
// SQL 178's production pin was execute-authorized (owner-approved pin change of 2026-12-04, #2179: the read-only production
// inspect SSM 0e4f5679 recorded as its pre-state, the guarded staging apply run 47348466917 from the same pre-state) until its
// record-and-retire change after its 2026-12-04 apply.
// SQL 179's production pin was execute-authorized (owner-approved pin change of 2026-12-04, #2196: the read-only production
// inspect SSM d2052322 recorded as its pre-state, the guarded staging apply run 47427754483 from the same pre-state) until its
// record-and-retire change after its 2026-12-04 apply.
// SQL 180's production pin was execute-authorized (owner-approved pin change of 2026-12-05, #2208: the read-only production
// inspect SSM d17e9aed recorded as its pre-state, the guarded staging apply run 47526366357 from the same pre-state) until its
// record-and-retire change after its 2026-12-05 apply.
// SQL 182's production pin was execute-authorized (owner-approved pin change of 2026-12-05, #2213: the read-only production
// inspect SSM 365184d6 recorded as its pre-state, the guarded staging apply run 47545906639 from the same pre-state) until its
// record-and-retire change after its 2026-12-05 apply.
// SQL 181's production pin was execute-authorized (owner-approved pin change of 2026-12-05, #2216: the read-only production
// inspect SSM e3b01e1a recorded as its pre-state, the guarded staging apply run 47548632881 from the same pre-state) until its
// record-and-retire change after its 2026-12-05 apply.
// SQL 185's production pin was execute-authorized (owner-approved pin change of 2026-12-07, #2237: the read-only production
// inspect SSM 5b9a734a recorded as its pre-state, the guarded staging apply run 47733993178) until its record-and-retire change
// after its 2026-12-07 apply.
// SQL 184's production pin was execute-authorized (owner-approved pin change of 2026-12-07, #2248: the read-only production inspect
// SSM 417867fa recorded as its pre-state, the guarded staging apply run 47835261974) until its record-and-retire change after its
// 2026-12-07 apply.
// SQL 186's production pin was execute-authorized (owner-approved pin change of 2026-12-08, #2261: the read-only production inspect
// SSM bb97f4be recorded as its pre-state, the guarded staging apply run 47957183511) until its record-and-retire change after its
// 2026-12-08 apply.
// SQL 187's production pin was execute-authorized (owner-approved pin change of 2026-12-08, #2267: the read-only production inspect
// SSM d670653f recorded as its pre-state, the guarded staging apply run 47923346574) until its record-and-retire change after its
// 2026-12-08 apply.
// SQL 188's production pin was execute-authorized (owner-approved pin change of 2026-12-08, #2279: the read-only production inspect
// SSM 17e22f62 recorded as its pre-state, the guarded staging apply run 48148194716) until its record-and-retire change after its
// 2026-12-08 apply.
// SQL 190's production pin was execute-authorized (owner-approved pin change of 2026-12-09, #2296: the read-only production inspect
// SSM 6a26d2bb recorded as its pre-state, the guarded staging apply run 48211686473) until its record-and-retire change after its
// 2026-12-09 apply.
// SQL 191's production pin was execute-authorized (owner-approved pin change of 2026-12-13, #2371: the read-only production inspect
// SSM 05ce9155 recorded as its pre-state, the guarded staging apply run 49135880412) until its record-and-retire change after its
// 2026-12-13 apply.
// SQL 192's production pin was execute-authorized (owner-approved pin change of 2026-12-14, #2381: the read-only production inspect
// SSM 57972fbd recorded as its pre-state, the guarded staging apply run 49307922747) until its record-and-retire change after its
// 2026-12-14 apply.
// SQL 193's production pin was execute-authorized (owner-approved pin change of 2026-12-14, #2396: the read-only production inspect
// SSM 317429e4 recorded as its pre-state, the guarded staging apply run 49377779471) until its record-and-retire change after its
// 2026-12-14 apply.
// SQL 194's production pin was execute-authorized (owner-approved pin change of 2026-12-14, #2404: the read-only production inspect
// SSM 229a25e2 recorded as its pre-state, the guarded staging apply run 49415249428) until its record-and-retire change after its
// 2026-12-14 apply.
// SQL 195's production pin was execute-authorized (owner-approved pin change of 2026-12-15, #2463: the read-only production inspect
// SSM 95cb486e recorded as its pre-state, the guarded staging apply run 49550379507) until its record-and-retire change after its
// 2026-12-15 apply.
// SQL 196's production pin was execute-authorized (owner-approved pin change of 2026-12-16, #2470: the read-only production inspect
// SSM f445cc3a recorded as its pre-state, the guarded staging apply run 49583948109) until its record-and-retire change after its
// 2026-12-16 apply.
// SQL 197's production pin was execute-authorized (owner-approved pin change of 2026-12-17, #2539: the read-only production inspect
// SSM 25c4bf44 recorded as its pre-state, the guarded staging apply run 50075611160) until its record-and-retire change after its
// 2026-12-17 apply.
// SQL 198's production pin was execute-authorized (owner-approved pin change of 2026-12-17, #2540: the read-only production inspect
// SSM 25c4bf44 recorded as its pre-state, the guarded staging apply run 50095621430) until its record-and-retire change after its
// 2026-12-17 apply.
// SQL 200's production pin was execute-authorized (owner-approved pin change of 2026-12-18, #2562: the read-only production inspect
// SSM 1e0be375 recorded as its pre-state, the guarded staging apply run 50197889133) until its record-and-retire change after its
// 2026-12-18 apply.
// SQL 199's production pin was execute-authorized (owner-approved pin change of 2026-12-18, #2568: the read-only production inspect
// SSM dd94f37b recorded as its pre-state, the guarded staging apply run 50149355942) until its record-and-retire change after its
// 2026-12-18 apply.
// SQL 201's production pin was execute-authorized (owner-approved pin change of 2026-12-18: the read-only production inspect SSM
// f509c3d8 recorded as its pre-state, the guarded staging apply run 50369228292, checked in
// release-sql201-production-apply.test.mjs) until its record-and-retire change of 2026-12-30 after its 2026-12-18 apply.
// SQL 203's production pin was execute-authorized (owner-approved pin change of 2026-12-19, #2615: the read-only production inspect
// SSM 751552cd recorded as its pre-state, the guarded staging apply run 50494297771) until its record-and-retire change after its
// 2026-12-19 apply.
// SQL 202's production pin was execute-authorized (owner-approved pin change of 2026-12-19, #2620: the read-only production inspect
// SSM 657938f1 recorded as its pre-state, the guarded staging apply run 50435533670) until its record-and-retire change after its
// 2026-12-19 apply.
// SQL 204's production pin was execute-authorized (owner-approved pin change of 2026-12-20, #2653: the read-only production inspect
// SSM a8395d2b recorded as its pre-state, the guarded staging apply run 50633411233) until its record-and-retire change after its
// 2026-12-20 apply.
// SQL 205's production pin was execute-authorized (owner-approved pin change of 2026-12-21, #2691: the read-only production inspect
// SSM 85e03acb recorded as its pre-state, the guarded staging apply run 50885773000) until its record-and-retire change after its
// 2026-12-21 apply.
// SQL 207's production pin was execute-authorized (owner-approved pin change of 2026-12-22, #2711: the read-only production
// inspect SSM 275e9617 recorded as its pre-state, the guarded staging apply run 51062406408) until its record-and-retire change
// after its 2026-12-22 apply.
// SQL 209's production pin was execute-authorized (owner-approved pin change of 2026-12-27, after the read-only production inspect SSM 564cba33
// recorded as its pre-state (everything it creates absent), the guarded staging apply run 51227498027 from the same pre-state) until
// its record-and-retire change after its 2026-12-27 apply.
// SQL 211's production pin was execute-authorized (owner-approved pin change of 2026-12-29, after the read-only production inspect SSM b37483b5
// recorded as its pre-state (the function absent, checkalt_refused_attempts_in_window 1), the guarded staging apply run 52634978920
// from the same catalog pre-state) until its record-and-retire change after its 2026-12-29 apply.
const EXECUTE_AUTHORIZED = Object.freeze([]);
// SQL 95's and SQL 97's recorded production pre-states (read-only inspect of 2026-10-21, SSM
// 43cb1d1f, main 69dbe9b01) and their staging references: the guarded staging read-live runs of
// 2026-10-21 that report the intended state (their wave 4 apply runs are not recorded), accepted as
// substitute evidence from a different pre-state. Both are applied (2026-10-21) and retired.
const SQL95_SQL97_PINNED = Object.freeze({
  sql95: Object.freeze({ pre: '48535b69b1a2f9b1ad69584f677dae78c830a482f58b9380c881205f91d8e05f', reference: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39616185934', staging_read_live: '39121392809' }),
  sql97: Object.freeze({ pre: '56b1f63192df1147fbbdd0206226129aeea35467d13c8bf0c8bc399316d06079', reference: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39618586101', staging_read_live: '39121540941' }),
});
// SQL 102's recorded production pre-state (read-only inspect of 2026-10-19 after SQL 98,
// SSM 3ff30ee9, main 96fb17821): the same pre-state staging recorded before its apply.
const SQL102_PRODUCTION_PRE = 'd3b2cd30d9b06347c4a08febac3fce49732bd0babcacfeea0a2b49dbdc9cb752';
const SQL102_STAGING_REFERENCE = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39162625974';
// SQL 94's recorded production pre-state (read-only inspect of 2026-10-19 after SQL 29 / SQL 90 / SQL 103,
// SSM 70abaca3, main fecb0b3af): the same pre-state staging recorded before its apply.
const SQL94_PRODUCTION_PRE = '724115983687d882d8240e8d06e4670bc6e24dbb16540d3134cc1ccc47d66af1';
const SQL94_STAGING_REFERENCE = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39082817752';
// SQL 96's recorded production pre-state (read-only inspect of 2026-10-19 after SQL 93, SSM
// 73b4bd93, main 36955c413): the same pre-state staging recorded before its apply.
const SQL96_PRODUCTION_PRE = '275400ff40caf1ff9d036e62f8bab687f82e9302622afef91f77a314c0f40f7f';
const SQL96_STAGING_REFERENCE = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39082957003';
// SQL 93's recorded production pre-state (read-only inspect of 2026-10-19 after SQL 90 / SQL 101,
// SSM d3753ba4, main ea8f3dc73): the same pre-state staging recorded before its apply.
const SQL93_PRODUCTION_PRE = 'ef2ce6baec304517f50b063a3d11048492ae69d34122e26020063f0c53413eb9';
const SQL93_STAGING_REFERENCE = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39080438659';
// SQL 90's recorded production pre-state (read-only inspect of 2026-10-19 after SQL 29 / SQL 30,
// SSM 9e68e829, main 45d6dbebd) and its staging reference (the guarded staging apply of
// 2026-10-17 from a different pre-state, accepted by the owner as substitute evidence).
const SQL90_PRODUCTION_PRE = 'b5a1998de14922c26b9d829909fada17d3994cf8d0757d410c3e04f6c1f5d9fe';
const SQL90_STAGING_REFERENCE = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39080157856';
const APPLIED_RETIRED = Object.freeze(['sql90', 'sql91', 'sql92', 'sql93', 'sql94', 'sql95', 'sql96', 'sql97', 'sql98', 'sql99', 'sql101', 'sql102', 'sql103', 'sql104', 'sql105', 'sql106', 'sql108', 'sql109', 'sql110', 'sql111', 'sql112', 'sql113', 'sql114', 'sql115', 'sql116', 'sql118', 'sql119', 'sql120', 'sql121', 'sql122', 'sql123', 'sql124', 'sql125', 'sql126', 'sql127', 'sql128', 'sql130', 'sql131', 'sql132', 'sql133', 'sql134', 'sql136', 'sql137', 'sql138', 'sql139', 'sql140', 'sql141', 'sql142', 'sql143', 'sql144', 'sql145', 'sql146', 'sql147', 'sql148', 'sql150', 'sql152', 'sql153', 'sql154', 'sql156', 'sql158', 'sql159', 'sql160', 'sql162', 'sql163', 'sql164', 'sql165', 'sql166', 'sql167', 'sql168', 'sql169', 'sql170', 'sql171', 'sql172', 'sql174', 'sql175', 'sql176', 'sql177', 'sql178', 'sql179', 'sql180', 'sql181', 'sql182', 'sql184', 'sql185', 'sql186', 'sql187', 'sql188', 'sql190', 'sql191', 'sql192', 'sql193', 'sql194', 'sql195', 'sql196', 'sql197', 'sql198', 'sql199', 'sql200', 'sql201', 'sql202', 'sql203', 'sql204', 'sql205', 'sql207', 'sql209', 'sql211', 'sql76']);
// SQL 90's and SQL 101's production applies of 2026-10-19, recorded in applied.
const SQL90_SQL101_APPLIED = Object.freeze({
  // SQL 120's production apply of 2026-10-27 (main 3a8a9993a).
  sql120: Object.freeze({ ssm: '0c164128-b7cb-4e42-b1a4-28c3fa42d7eb', run: '9e8ff872-d8d6-4bc0-822f-c942b3aa944b', one_use_id: 'sql120-prod-8cf035b2-f369-4624-b8c4-ae42c25182d8', commit: '3a8a9993a5c5ea33974c7cfe2e78719c2e8a9972', approval: 'Approve bundle prod-sql120-usage-events-20261027. Apply SQL 120 in production. DEPLOY WEBSITE TO PRODUCTION' }),
  // SQL 122's production apply of 2026-10-28 (main 1a62fa3b6).
  sql122: Object.freeze({ ssm: 'e01f11f2-00af-428b-aea7-748dd46ec1f1', run: '4ec757d1-4d6e-4cc1-be58-66649473fb50', one_use_id: 'sql122-prod-04cab2ce-4698-42da-ab63-738713aa171e', commit: '1a62fa3b6403247ba7670c9c4f813f1a861f2bbd', approval: 'then apply SQL 122 in production' }),
  // SQL 123's production apply of 2026-10-28 (main db7c45996).
  sql123: Object.freeze({ ssm: '7d9785a9-224d-43b1-bd5a-1fd2d4476000', run: '6860d7bc-6056-4e3f-b27e-723ef4deb153', one_use_id: 'sql123-prod-7dfc5f23-6995-4c65-964f-0f4df8ba9ae7', commit: 'db7c459961d46edee9a34e01295e59f646ad8948', approval: 'merge 1335 when green and apply SQL 123 into production' }),
  // SQL 124's production apply of 2026-10-28 (main b458e9510).
  sql124: Object.freeze({ ssm: '35de8528-5a59-4202-b12e-43ba87fc576e', run: '4b59c99e-5c5b-44e5-9f03-a70562dbe3d5', one_use_id: 'sql124-prod-c1fb8164-b9cc-4604-96d4-519c1ae524b2', commit: 'b458e95102c4f106ab2acf39ddc738e99063d279', approval: 'apply SQL 124 into production' }),
  // SQL 125's production apply of 2026-10-29 (main 1cc173787).
  // SQL 126's production apply of 2026-10-29 (main 67a0ed214).
  sql126: Object.freeze({ ssm: '9edcb2f7-365f-47cb-a395-17d033b4e179', run: '423ed639-30de-4aa0-99a0-981f1aeeb8a6', one_use_id: 'sql126-prod-04d193c4-cf33-4b78-9510-4cc0b643de2b', commit: '67a0ed2147e7d87c113b1ea08dedb52fc630d186', approval: 'apply SQL 126 in production' }),
  sql125: Object.freeze({ ssm: '31ecaddd-b118-4239-a9e8-fb6e1c461db1', run: '9e5a075d-3813-4567-aa0a-71ff86cf916e', one_use_id: 'sql125-prod-20bfb375-3207-421e-8593-03552cb075db', commit: '1cc17378739ad697ed24e5cfd169afe8af1859d9', approval: 'apply SQL 125 in production after 1382 merges' }),
  // SQL 127's production apply of 2026-10-29 (main 025601432).
  sql127: Object.freeze({ ssm: '8fb91070-b2d7-4584-a899-60afed92ebcc', run: 'd9f2fb05-303a-4623-9a5c-f50033a2757c', one_use_id: 'sql127-prod-d93ab5e1-e45b-4fd5-a145-3aea5fb94f3e', commit: '025601432e0ab3d064986e286095ff8d0fd33e2a', approval: 'apply SQL 127 into production' }),
  // SQL 128's production apply of 2026-10-30 (main b7a4b3409).
  sql128: Object.freeze({ ssm: 'e9e25699-8a3f-4349-b5d5-cc8d5964d41e', run: '309640f4-ba8c-4e7e-aed1-a7b75ec63916', one_use_id: 'sql128-prod-39880651-2b89-4961-9c90-0d45497e461e', commit: 'b7a4b34091e2bc56d7de8435a87fd9c2480e0259', approval: 'apply SQL 128 in production' }),
  // SQL 130's production apply of 2026-10-30 (main e84fb3684).
  sql130: Object.freeze({ ssm: 'e37e683c-98ed-417e-9caf-9e74dc121d51', run: 'a682df1c-5853-43d4-8d92-dd6641674431', one_use_id: 'sql130-prod-4da47b86-1f88-4ecc-920e-d5ccb1d71744', commit: 'e84fb368402c12e5d27710f5c4fa808f8c8675de', approval: 'apply SQL 130 in production' }),
  // SQL 131's production apply of 2026-10-30 (main 546dd7cb8).
  sql131: Object.freeze({ ssm: 'decffaaa-25d2-4665-b6ee-f243fe459062', run: '5e1711ea-5181-42f7-83a4-cd340a50641a', one_use_id: 'sql131-prod-b8182ca6-f99b-4695-b930-b36a9b94f1a5', commit: '546dd7cb839153b161f0e8f5f6a3927c6ee29084', approval: 'apply SQL 131 in production' }),
  // SQL 132's production apply of 2026-10-30 (main d5780e105).
  sql132: Object.freeze({ ssm: 'e3234a9c-ad40-4a13-9078-58a5b1872a35', run: 'aba09b96-f0fc-48c9-94dd-175f45ad638d', one_use_id: 'sql132-prod-47a4dc32-bbc2-428b-91a1-5418e1bd90f0', commit: 'd5780e105f57924b1e12c86a5516f8738389b092', approval: 'apply SQL 132 in production' }),
  // SQL 133's production apply of 2026-10-31 (main d0ac2e079).
  sql133: Object.freeze({ ssm: '8bfa1019-ce57-452a-a537-000162bb5485', run: '45f0bf20-56a7-4573-ad09-d88d98bbacb3', one_use_id: 'sql133-prod-7674d0c2-88de-407c-8a8a-dc091399ed85', commit: 'd0ac2e0798ffc6d54b590a1c0705ca903351f6ba', approval: 'apply SQL 133 in production' }),
  // SQL 134's production apply of 2026-10-31 (main 60ebc82c2).
  sql134: Object.freeze({ ssm: 'd709209e-4873-4d95-aa22-35e49b02472c', run: 'cab03139-9b20-4a34-9773-6aeb3145b971', one_use_id: 'sql134-prod-c44fcefe-878b-4a63-9819-8898861cce64', commit: '60ebc82c2f793c9cab8a87accd3aa1090f3739ea', approval: 'apply SQL 134 in production' }),
  // SQL 137's production apply of 2026-11-01 (main e8ef1f52d).
  sql137: Object.freeze({ ssm: '217d0d6a-c505-40ff-9808-12f9bf21ccba', run: 'a7cd33a1-855c-43f4-aa52-58f196dea7cc', one_use_id: 'sql137-prod-bff421b2-1636-4a3e-9a71-bc51f7157b49', commit: 'e8ef1f52dfaafd812b86aead3e6063f8f95d72c7', approval: 'apply SQL 137 in production' }),
  // SQL 138's production apply of 2026-11-01 (main 10a8cd68c).
  sql138: Object.freeze({ ssm: 'baf10f52-3883-4261-babc-667e0cdf1b2b', run: 'b3e76f4b-510f-4340-84c9-1a01cb3a48c4', one_use_id: 'sql138-prod-77b84091-f40c-4762-ba16-e4b192825b00', commit: '10a8cd68cdc322a9a4e25c1786a39022d1d1b44f', approval: 'apply SQL 138 in production' }),
  // SQL 139's production apply of 2026-11-02 (main 4ca522a24).
  sql139: Object.freeze({ ssm: '4d608cbc-a23a-40d6-8b33-7b08992f0847', run: '13ba0ae8-454d-45a3-b712-abd392662cad', one_use_id: 'sql139-prod-aa1f80e5-958e-414e-8987-271e20846eac', commit: '4ca522a24178887d912f5676fb352f665d9ed450', approval: 'apply SQL 139 in production' }),
  // SQL 140's production apply of 2026-11-02 (main 675458dea).
  sql140: Object.freeze({ ssm: '9fab01de-bd6c-4cfc-a3ff-35155be346f3', run: '5ca07ccf-fac8-47df-a3a2-e7b1ecdaa99a', one_use_id: 'sql140-prod-89171939-44dc-469d-b86a-48f616bfe652', commit: '675458dea68febafc2d59aaa094e5056097942f0', approval: 'apply SQL 140 in production' }),
  // SQL 142's production apply of 2026-11-05 (main 2284a5e77).
  sql142: Object.freeze({ ssm: '9162c542-13a6-4a2b-8aa7-336a355edef5', run: 'd1a23219-f0c1-4a9b-92bd-4694b99e1d9f', one_use_id: 'sql142-prod-4ba0d62c-0745-4a88-b2f8-4dafb53617e9', commit: '2284a5e77c9e47edddcf326e9f551396625f55da', approval: 'apply SQL 142 in production' }),
  // SQL 143's production apply of 2026-11-05 (main 5446fd292).
  sql143: Object.freeze({ ssm: 'fecb38b8-9305-41e2-a44b-6e3a0a928f06', run: '2bdbab74-39ad-46a1-8371-f51ce6c532c0', one_use_id: 'sql143-prod-f74ec3d8-c8f5-413b-aef3-ea69b54c7155', commit: '5446fd29246e8a60bb2ffabaa53dade2b6edf6fe', approval: 'apply SQL 143 in production' }),
  // SQL 144's production apply of 2026-11-07 (main a3a4bbdf7).
  sql144: Object.freeze({ ssm: '0f602899-55d7-4e1b-a842-4fae04f72013', run: '2c228f5d-61f1-4e91-9268-ea906d5cce3d', one_use_id: 'sql144-prod-254be0ae-db3c-4fbe-bd20-dafba25bb7ef', commit: 'a3a4bbdf74031fade6da31072441e8a8acc3b88c', approval: 'apply SQL 144 in production' }),
  // SQL 145's production apply of 2026-11-07 (main fda298fa3).
  sql145: Object.freeze({ ssm: '937dcbbd-13f5-4f27-8a27-c522bbd34813', run: '8d17051e-163f-43c6-a2d7-0f174fb6c2dd', one_use_id: 'sql145-prod-4c3e24cf-8250-4e96-bf49-b8121ca5b8bd', commit: 'fda298fa34ad03e4cadcb66340183ebfd2f67bcb', approval: 'apply SQL 145 in production' }),
  // SQL 146's production apply of 2026-11-07 (main 83d649ebd).
  sql146: Object.freeze({ ssm: '63e932ed-022b-4286-b900-220d09b2733a', run: 'f405fe8f-6b4c-4a15-86e6-b4de25e013f1', one_use_id: 'sql146-prod-25d04563-c33f-49fa-a9b5-21d3db7316e5', commit: '83d649ebd9740c2ecd40e275d8561523b5c14b5d', approval: 'apply SQL 146 in production' }),
  // SQL 147's production apply of 2026-11-10 (main c80bfff4b).
  sql147: Object.freeze({ ssm: '746d8c0b-fa12-484a-bcc5-fc00260d55d1', run: '0ca1d312-a5a4-4671-a1fa-cda94a5f8c53', one_use_id: 'sql147-prod-f6fa5c00-7940-4534-8cc4-00b942e6841a', commit: 'c80bfff4bfdbb4b456590ec517872a70fa5a66e9', approval: 'apply SQL 147 in production' }),
  // SQL 148's production apply of 2026-11-10 (main eb8e1afc2).
  sql148: Object.freeze({ ssm: 'a07ba9a4-3fbf-4e85-8cc4-d93336c93c23', run: 'd727eb12-20f9-49a7-9c14-072b570740a5', one_use_id: 'sql148-prod-6de10e9e-b0a4-428a-af04-467d4e9664b1', commit: 'eb8e1afc2df722e23b99c6a0a724da91c4a3bb9a', approval: 'merge it when green and apply SQL 148 in production' }),
  // SQL 150's production apply of 2026-11-11 (main d3103952f).
  sql150: Object.freeze({ ssm: '50126850-40cf-4f2f-98de-479e9319f552', run: '8be4fdca-7282-4802-87ca-1eca97197648', one_use_id: 'sql150-prod-c6158d19-21ae-44e8-8ea2-48b509a4fb66', commit: 'd3103952fc6b5ed4f9277f92c6601d426132ee01', approval: 'merge it when green and apply SQL 150 in production' }),
  // SQL 152's production apply of 2026-11-11 (main b5a354925).
  sql152: Object.freeze({ ssm: 'cae61362-0534-417e-b45c-a8d6175ce3a2', run: '02469480-67b5-4d0c-b451-12b1ad103907', one_use_id: 'sql152-prod-a441e0c6-5be7-468e-b45a-5ea23bd1ba89', commit: 'b5a354925b09b95440e30c5d29abb9a3999b6204', approval: 'merge it when green and apply SQL 152 in production' }),
  // SQL 76's production apply of 2026-11-11 (main 3f7d1cf43).
  sql76: Object.freeze({ ssm: '11317599-23d1-41cc-a773-0e53aace237f', run: '7eb98231-35af-4ef3-a705-912f9208ed80', one_use_id: 'sql76-prod-9b8d5c5c-6058-4606-b733-0a46bbe7dd73', commit: '3f7d1cf434e74e3d3dec5241b433cd5586e3d9fc', approval: 'merge 1775 when green and apply SQL 76 in production' }),
  // SQL 154's production apply of 2026-11-11 (main 863b52230).
  sql154: Object.freeze({ ssm: 'ca26f381-f12f-41c8-a31e-2313a1a4c18b', run: 'eb19b5c7-9cd9-4925-b7d5-4dbb8f22058a', one_use_id: 'sql154-prod-deb5606d-8db0-4497-b46d-40016aa8b90b', commit: '863b522309b0f78f6dddfa3a5ec49a75b22232a0', approval: 'merge 1780 when green and apply SQL 154 in production' }),
  // SQL 156's production apply of 2026-11-11 (main e75dc0170).
  sql156: Object.freeze({ ssm: '0554bc94-f383-4aee-a024-24f4458a00f3', run: 'f0c507b1-1faa-4dab-a9c5-10081449934c', one_use_id: 'sql156-prod-1fa3128a-6a6d-4f48-9570-79fc0f4b2876', commit: 'e75dc0170c926a17f719add398802ba9bba5f940', approval: 'record the SQL 156 production pin, merge it when green, and apply SQL 156 in production' }),
  // SQL 153's production apply of 2026-11-12 (main 6e07b0e12).
  sql153: Object.freeze({ ssm: '1051cd92-cbda-43ec-bf8d-e8905f22727a', run: '3b141a01-2675-404b-ae40-374927fa272a', one_use_id: 'sql153-prod-5e0bfc05-c697-474c-8a9f-96077c325144', commit: '6e07b0e12dfcf3c0e07c64382ae75bf61532caba', approval: 'apply SQL 153 in production' }),
  // SQL 158's production apply of 2026-11-12 (main d76788146).
  sql158: Object.freeze({ ssm: '2e121d9e-c29a-4b16-b53f-1802b75dcafe', run: 'f52b9f83-66fa-4e26-bd38-c362e7151aa2', one_use_id: 'sql158-prod-f38f625c-c0b7-4e46-9757-4d2eb55340a2', commit: 'd7678814644366d71134c5e23705d68ad173765b', approval: 'record the SQL 158 production pin, merge it when green, and apply SQL 158 in production' }),
  // SQL 159's production apply of 2026-11-12 (main 32022c676).
  sql159: Object.freeze({ ssm: '55844713-816d-4a6e-a365-96db7cf61af3', run: '8380da36-7587-4cf3-9083-4f9ae251f379', one_use_id: 'sql159-prod-a555299d-2bf6-42dc-9f08-4346756fdbc0', commit: '32022c676e9235ed6b71df3da816b79a0c062b67', approval: 'apply SQL 159 in production' }),
  // SQL 162's production apply of 2026-11-13 (main 96d07d82b).
  sql162: Object.freeze({ ssm: '92eafa26-5f02-4067-b25e-b93671aafb18', run: 'cca765e1-3982-4730-ae5d-0aa628996648', one_use_id: 'sql162-prod-ec7d0c08-11cd-43b0-9eb7-84442936a1f8', commit: '96d07d82b42f1d6cf93ebbaea5f053e3307c4ebb', approval: 'apply SQL 162 in production' }),
  // SQL 163's production apply of 2026-11-13 (main 46be82c54).
  sql163: Object.freeze({ ssm: '7ac690d7-02c5-4d2b-8615-4fb60ae9fea8', run: 'ff02a75e-8eb6-4dbb-8135-eca122148c01', one_use_id: 'sql163-prod-3abeb1bd-42b2-4f37-827e-c692bf050c59', commit: '46be82c54fed4607a537773d25ba49a3a455f5de', approval: 'apply SQL 163 in production' }),
  // SQL 164's production apply of 2026-11-13 (main 6aad11866).
  sql164: Object.freeze({ ssm: 'c4d275ae-bcc2-433d-a3a8-b0b4ea4f69fe', run: '28c84f38-fc0c-46c5-92f3-3a2b804b5316', one_use_id: 'sql164-prod-af0dec90-8a2c-48bf-887f-7afc95cfb20f', commit: '6aad118663960205d7045867040ac64a72865264', approval: 'apply SQL 164 in production' }),
  // SQL 141's production apply of 2026-11-13 (main c915334e1).
  sql141: Object.freeze({ ssm: 'e0a2b83b-5833-4bcd-89fa-ea519691e93c', run: '176f296c-ad68-4139-92d9-9f9ced92c6b5', one_use_id: 'sql141-prod-99d99810-c923-41ac-838d-78b5a86b3acc', commit: 'c915334e1bc6662962c906f39dbb5c1681777ed8', approval: 'apply SQL 141 in production' }),
  // SQL 165's production apply of 2026-11-13 (main fe4dfa244).
  sql165: Object.freeze({ ssm: '2e31f0c1-23d2-4947-8296-d6d66eaefdf8', run: '01fe9718-5448-4aab-b72f-07bb146cfcdf', one_use_id: 'sql165-prod-a2cab179-a04f-4f91-bba7-0f22b07e946c', commit: 'fe4dfa244a55ada37e287033f8bb3bc12745b27d', approval: 'apply SQL 165 in production' }),
  // SQL 160's production apply of 2026-11-14 (main 394e0349e).
  sql160: Object.freeze({ ssm: '3d189bad-52e1-4d49-adae-c5e59b4c98de', run: '8278c975-b6d9-47c3-ad4b-b8c959e0dd88', one_use_id: 'sql160-prod-2d7a7cac-3d44-4393-813b-f96a6c2ec9e2', commit: '394e0349e6dbf4c94297583369bfd6afb7fefc59', approval: 'apply SQL 160 in production' }),
  // SQL 166's production apply of 2026-11-14 (main d8da56bac).
  sql166: Object.freeze({ ssm: 'a4f2aed0-51ce-4444-8387-1fff041fd4ef', run: 'cca3fb1a-8d24-45b5-838d-5ec0e2e73bfd', one_use_id: 'sql166-prod-9a437e99-306b-46b6-968e-2a0cb7cca1ec', commit: 'd8da56bac34ab8f24195dbb9d28adb8b690d920e', approval: 'apply SQL 166 and SQL 167 in production' }),
  // SQL 167's production apply of 2026-11-14 (main d8da56bac).
  sql167: Object.freeze({ ssm: '83892c35-edaf-404f-b9cd-d14cecf50a55', run: 'f2e0b482-129c-44fa-9597-b0cdc404d9b3', one_use_id: 'sql167-prod-a0a99ec5-74aa-472f-ad05-d8922b4d240e', commit: 'd8da56bac34ab8f24195dbb9d28adb8b690d920e', approval: 'apply SQL 166 and SQL 167 in production' }),
  // SQL 168's production apply of 2026-11-16 (main e81328645).
  sql168: Object.freeze({ ssm: '6781f116-8801-4164-a110-80ccbcb8f437', run: '14532473-eb26-43de-b552-be5def063452', one_use_id: 'sql168-prod-c1d1978f-d118-4880-a015-e43aa0743d52', commit: 'e81328645bbcc9755e5e9693e07a769b92349b9e', approval: 'apply SQL 168 in production ROUTE_NEW_CHECK_TO_SAME_MORTGAGE_AGENT' }),
  // SQL 169's production apply of 2026-11-16 (main 6641007ab).
  sql169: Object.freeze({ ssm: '9c92cb54-fc92-47b0-9fa1-cb7764b2f992', run: 'd64ba504-e0e3-42ea-92d4-57ae4af26008', one_use_id: 'sql169-prod-91223610-db3b-4249-b7b3-59502f378d5d', commit: '6641007ab2bd1e042bda54084fcdcfc1bd9e253c', approval: 'apply SQL 169 in production KEEP_CHARGES_WHEN_CHECK_IS_DELETED' }),
  // SQL 170's production apply of 2026-11-19 (main 7d5278074).
  sql170: Object.freeze({ ssm: 'd3acdfce-755f-498c-9d88-d35fa645b43e', run: 'ec7cfd44-a912-49c9-b908-0c4b0269c201', one_use_id: 'sql170-prod-0c205621-fa88-41f5-9903-b12cd1465b28', commit: '7d52780747a33f9d00bf66c771940d2db34eb5ac', approval: 'apply SQL 170 in production SHOW_ENDORSEMENT_EMAIL_STATUS' }),
  // SQL 171's production apply of 2026-11-19 (main d3bd9476f).
  sql171: Object.freeze({ ssm: '64a77757-c18c-4b10-bdfe-b0555632e893', run: '6a62cd62-ede8-40bf-a096-3ba44bdd9fbe', one_use_id: 'sql171-prod-19a5dee9-0cde-4c6b-833d-b7754cecd65a', commit: 'd3bd9476fe1ac857c3f9b5950098470a360a22d1', approval: 'REGISTER_PHONES_FOR_PUSH_NOTIFICATIONS' }),
  // SQL 172's production apply of 2026-11-23 (main 25b6c54ce).
  sql172: Object.freeze({ ssm: 'a071df6d-ac5d-42fc-a10c-5acd8e6e6d0b', run: '3f8c6c95-03dd-4a03-82c2-343480bf62a4', one_use_id: 'sql172-prod-9684d2f2-1fdb-4fb9-be08-d833dcfd09ad', commit: '25b6c54ce28beb314a76df8b5aa073525516e974', approval: 'SHOW_ENDORSEMENT_EMAIL_OPENED_AND_CLICKED' }),
  // SQL 174's production apply of 2026-11-24 (main 9f27b726e).
  sql174: Object.freeze({ ssm: '8f263b21-5dad-48e4-8b22-bf80f7c28a3f', run: '7d96c221-9353-4bdb-8802-e0c0adef9028', one_use_id: 'sql174-prod-56fbe756-0cad-4be8-98d4-1959e1d91866', commit: '9f27b726ec05077613a6d46ec6833b329ae6bd92', approval: 'RESET_STRANDED_CHECKALT_ATTEMPT' }),
  // SQL 180's production apply of 2026-12-05 (main 9108287ee).
  sql180: Object.freeze({ ssm: 'e3ec5056-58fd-49a7-b085-6534de0e63ac', run: '0ad783c7-381e-47f3-84bf-90a084db9c66', one_use_id: 'sql180-prod-4127d33e-f895-40df-a652-07124cfc8bf0', commit: '9108287ee90d856c82677bf4da6862ec425fbfc2', approval: 'Run the SQL 180 production apply, NAME_PUSH_NOTIFICATIONS' }),
  // SQL 185's production apply of 2026-12-07 (main 9644accee).
  sql185: Object.freeze({ ssm: 'd7f3484a-ecf6-4a94-92a8-2ea7ff7fa76e', run: '6019afd4-ba51-4c98-8131-ad1039090667', one_use_id: 'sql185-prod-0150ec53-b192-4dfb-994b-22137ccad550', commit: '9644accee426df3418ab78b9b75e5850c1356251', approval: 'Run the SQL 185 production apply, ADD_LOSS_DRAFT_INSPECTION_PROGRESS_GRANTS' }),
  // SQL 187's production apply of 2026-12-08 (main 9376da673).
  sql187: Object.freeze({ ssm: '5c3d07ea-0973-4057-b751-5dba1dbea099', run: 'c19da6d2-92d9-4aa5-946f-8c40c0b0bcb8', one_use_id: 'sql187-prod-8a874ebe-2193-4b9b-8bf0-408a5f74d1c3', commit: '9376da673d3af955b295244217cd38c24d480230', approval: 'Run the SQL 187 production apply' }),
  // SQL 192's production apply of 2026-12-14 (main c83a124a).
  // SQL 199's production apply of 2026-12-18 (main dedcf966).
  sql199: Object.freeze({ ssm: '2cc5e984-42d1-4ae0-8a47-0aa19875c9bc', run: 'a405d0ac-8ea2-4cc6-82f2-6f11f7cfff42', one_use_id: 'sql199-prod-244eabc8-2d65-4ae9-80df-335b51b60215', commit: 'dedcf966e5233648764a30e70e990b805903db39', approval: 'Yes' }),
  // SQL 200's production apply of 2026-12-18 (main 977dcc66).
  sql200: Object.freeze({ ssm: '5ce8bf15-dc38-4506-811e-b9f35b9b5a63', run: '27f7667f-4965-4ca3-bfe0-e17f88eb3879', one_use_id: 'sql200-prod-54a5ecc8-9d54-41f5-bc62-58532a73a76c', commit: '977dcc6647f6cb313973120b149588e71f0beb40', approval: 'Yes' }),
  // SQL 201's production apply of 2026-12-18 (main d039d603).
  sql201: Object.freeze({ ssm: 'cb9bd66f-fb6e-4d98-a5c4-0ca3911c510a', run: '6c9efc95-ca22-4614-ac5a-ee00659d8c2d', one_use_id: 'sql201-prod-d9702f42-f0ab-4e91-8d7e-ca8e30a458c2', commit: 'd039d603118da4ed14e9792bf63cb95fb5436af3', approval: "yes, start the runner and run the production apply" }),
  // SQL 204's production apply of 2026-12-20 (main 1ba534d9).
  sql204: Object.freeze({ ssm: '844d1678-f54b-43c0-b341-4f1bce15b29d', run: '5c920a30-4ea9-4fef-bfca-4ba3d2af5d56', one_use_id: 'sql204-prod-5b3fb833-5200-41c0-9309-06fcfa5a093b', commit: '1ba534d9187d86dd08b3a43d142320a47b1fd040', approval: 'Yes' }),
  // SQL 209's production apply of 2026-12-27 (main 3474b66a).
  sql209: Object.freeze({ ssm: '59fe192c-3335-405e-bfaf-9c0c667e60d6', run: '7a3a465e-86c4-44a0-9e2f-9c4d5c9186b0', one_use_id: 'sql209-prod-77718928-1cfc-4430-9dda-c0800d26dcfa', commit: '3474b66a1c48024bfdbe290ffaa1c0c870537317', approval: 'Yes and what else can we build for Zapier' }),
  // SQL 211's production apply of 2026-12-29 (main a10782ae).
  sql211: Object.freeze({ ssm: '7b53f4e3-2024-400a-bc0d-e95c36f25319', run: '0d21a76c-2509-4eb8-9bb8-17f5a9f31259', one_use_id: 'sql211-prod-251fcffc-0a8e-4f20-a108-92f212786657', commit: 'a10782ae12d69fef55357efc427b796a75d7f54a', approval: "yes, run the real unlock once it's merged" }),
  // SQL 207's production apply of 2026-12-22 (main 2b98d3ef).
  sql207: Object.freeze({ ssm: 'e15e89e3-2a25-43ef-bb3a-62e319f47b2d', run: 'f6fc4e26-e63e-49b1-8b96-89ac555026db', one_use_id: 'sql207-prod-b2f7dd60-41d1-49a1-a288-c9702690f71c', commit: '2b98d3ef671f4daf15fbbe201a0334552d44d1c3', approval: 'Apply SQL 207 now' }),
  // SQL 205's production apply of 2026-12-21 (main 7e42d595).
  sql205: Object.freeze({ ssm: 'fc17e061-d5bc-4078-92c9-11d838dd917b', run: '9b147aa9-572e-4115-94be-9c25463edbc4', one_use_id: 'sql205-prod-6a730334-a90c-4fab-b956-a5c53520020f', commit: '7e42d595ee99c262bbc8fad8a757cf4bae314cb7', approval: 'Apply SQL 205 now' }),
  // SQL 203's production apply of 2026-12-19 (main 2f927d98).
  sql203: Object.freeze({ ssm: 'fb171f9b-a259-4463-b472-64035ded2909', run: '28da1213-914e-4220-9555-81c06ede308c', one_use_id: 'sql203-prod-59a62946-bf59-475c-8587-ae5e0c62a1c6', commit: '2f927d9890cc4a7ebed053366f5dec8268eb9c90', approval: 'READ_PARTNER_PAYMENT_ACCOUNT' }),
  // SQL 202's production apply of 2026-12-19 (main 781e433a).
  sql202: Object.freeze({ ssm: '0ceb23a7-beba-47d8-b267-d033a030d0d2', run: '8507ce68-59aa-4701-bf76-100cad981e8c', one_use_id: 'sql202-prod-0273f1b2-df32-47e3-ace3-16edf3712f95', commit: '781e433a2c8558eecbdca883befeddc016e23a5a', approval: 'Run the SQL 202 production apply, CONNECT_CLAIMTITAN' }),
  // SQL 198's production apply of 2026-12-17 (main 54d5b71d).
  sql198: Object.freeze({ ssm: 'f51504b5-fc59-47f8-aedb-1d94a811c8a0', run: 'a388ebfc-7d2e-4a26-a8f8-4ef7e201d603', one_use_id: 'sql198-prod-ec41f767-3f0c-49cf-b1ac-82ace0343194', commit: '54d5b71dd45943686fe8731644f369bfd1034a47', approval: 'Apply SQL 197 and SQL 198 to production' }),
  // SQL 197's production apply of 2026-12-17 (main 54d5b71d).
  sql197: Object.freeze({ ssm: 'e5c9bb8e-56b3-408d-b607-a8d4835cf50f', run: 'fe6bcc43-818d-4140-bfab-2d4456f2a3b0', one_use_id: 'sql197-prod-90469c9b-d231-43f5-940a-62adecbb4b70', commit: '54d5b71dd45943686fe8731644f369bfd1034a47', approval: 'Apply SQL 197 and SQL 198 to production' }),
  // SQL 196's production apply of 2026-12-16 (main 0ad6c8ab).
  sql196: Object.freeze({ ssm: '2e6354f2-b760-40ab-bbc4-cc423dfb33a2', run: 'e6b2e0be-1d69-4c8b-a00f-40b394269e1c', one_use_id: 'sql196-prod-fd0ad755-7ac1-4529-91fe-281d79c4f017', commit: '0ad6c8ab7521e886b9f70afd8b4021a24641e73b', approval: 'Merge the SQL 196 pin and apply it' }),
  // SQL 195's production apply of 2026-12-15 (main a5658511).
  sql195: Object.freeze({ ssm: '2a40293c-8ca8-46f0-9e46-f91cdee72050', run: '11d28473-9af6-4cac-b062-7e6011a3ee5d', one_use_id: 'sql195-prod-17382ca8-0386-446b-aa00-2ae313bdf2c3', commit: 'a5658511861dae00c63c3540ea3efc10b0bb0117', approval: 'Yes' }),
  // SQL 194's production apply of 2026-12-14 (main 6fd8ef45).
  sql194: Object.freeze({ ssm: '87af0216-532c-4b8f-b899-6bbac557da0d', run: '4ca4e876-cab2-4755-8d15-c3efcf014402', one_use_id: 'sql194-prod-e407c134-188c-492b-bba9-374d84235fd4', commit: '6fd8ef45c558a9c15b780d18cf71c73164d55893', approval: 'Yes' }),
  // SQL 193's production apply of 2026-12-14 (main a06d0926).
  sql193: Object.freeze({ ssm: 'f5f987f6-e214-496a-85e4-51de12978f59', run: 'ec4d352a-a5aa-44d3-834b-9f11664ef901', one_use_id: 'sql193-prod-13467aaa-1f61-4531-8d39-6366047d113e', commit: 'a06d09268e46cd61eefc22e7d75cca55743fd902', approval: 'Run the SQL 193 production apply after merging' }),
  sql192: Object.freeze({ ssm: '69b1b7cb-c24a-45bf-8069-8ca8b93faeb2', run: '74ada83f-5433-4fb4-b4a1-bcbded5600bf', one_use_id: 'sql192-prod-8009622e-1f27-47ec-b560-c48e12c2a384', commit: 'c83a124a28606bbc2c28995cef0bc39acc0d540f', approval: 'Yes' }),
  // SQL 191's production apply of 2026-12-13 (main 12cf6f437).
  sql191: Object.freeze({ ssm: '2ccc00c9-73a8-42ef-8be1-877640a3c061', run: '74dd395e-27f6-4356-83c5-f818c23b5128', one_use_id: 'sql191-prod-c9e21eaa-8b5b-4fc0-88da-cf1ce1ed17a9', commit: '12cf6f437808171e8fe427f3c5257f3500b34ab2', approval: 'Run the SQL 191 production apply' }),
  // SQL 190's production apply of 2026-12-09 (main 8b30d8f78).
  sql190: Object.freeze({ ssm: '2fd113da-58f1-455e-a178-db755a0ff031', run: 'ef0d4d7c-f688-4170-85b9-983b80117fd4', one_use_id: 'sql190-prod-1b1f9234-33a6-48f4-80af-881ebba91170', commit: '8b30d8f78406af4a4a5bf98a023846582692cef1', approval: 'Run the SQL 190 production apply' }),
  // SQL 188's production apply of 2026-12-08 (main 1ae3f92d5).
  sql188: Object.freeze({ ssm: '66baebb0-05dc-418e-876e-74933e274354', run: '7092b477-5a3b-463f-aaf2-e30de76da908', one_use_id: 'sql188-prod-87a8fd47-6832-4950-af65-d0a719ac831a', commit: '1ae3f92d5c06878500cae399a01ee45528c1d1bb', approval: 'Run the SQL 188 production apply' }),
  // SQL 186's production apply of 2026-12-08 (main 41003da7a).
  sql186: Object.freeze({ ssm: '0b8a6b39-e2cb-498c-a67d-44ba4e7891c6', run: '5338c731-6172-4009-b8b5-01ac54b8c4f2', one_use_id: 'sql186-prod-6df95580-59be-41b3-8dc4-60e7b95aa433', commit: '41003da7a1c20c48c1490c25d0c62017f22a6be9', approval: 'ADD_SECOND_LOSS_DRAFT' }),
  // SQL 184's production apply of 2026-12-07 (main c43bb0ab8).
  sql184: Object.freeze({ ssm: 'd65875a4-73e9-403c-9a96-f69035effa50', run: '8a981aca-6a6e-40d1-9977-2309c1008a98', one_use_id: 'sql184-prod-6fc086f3-dd20-4156-bb23-1ebca2648c3d', commit: 'c43bb0ab89a1f60e205654d696103daea44050e9', approval: 'ADD_CASH_JOB_DELETE' }),
  // SQL 182's production apply of 2026-12-05 (main 663e4571d).
  sql182: Object.freeze({ ssm: '85a01ba0-d22a-470a-a02d-2af041bd99be', run: '62eef45c-0957-4f2c-8908-c9f9c1f0a6cd', one_use_id: 'sql182-prod-771fe384-5b40-465b-bb4d-98a76915aa2b', commit: '663e4571d4a5bcbfdd2f61aafa6f654661ee345c', approval: 'Run the SQL 182 production apply, ADD_SUPPLEMENT_EXPECTED' }),
  // SQL 181's production apply of 2026-12-05 (main 0fc9504f1).
  sql181: Object.freeze({ ssm: '7b20fee6-1b9b-4dec-bc6f-e84c48299649', run: '7f67d685-aa80-4c67-bb8c-ca1276460f87', one_use_id: 'sql181-prod-ff74db29-f7cd-448d-a164-41e1f8e385c5', commit: '0fc9504f1f8ba7ad0d53d6ad5eab6dff4dccb9dc', approval: 'Run the SQL 181 production apply, REMIND_OUTSTANDING_FUNDS' }),
  // SQL 179's production apply of 2026-12-04 (main 6517fa9de).
  sql179: Object.freeze({ ssm: 'a58f40d0-bd6a-4929-8e27-2164a3006c59', run: 'de2ffb60-e2dd-4bb8-9647-0ee254cde442', one_use_id: 'sql179-prod-bf0a44eb-4ea9-4b11-b352-c2204cb3f587', commit: '6517fa9de66097cd00e0da44c0f547e362866ab4', approval: 'SET_CHECKALT_BUSINESS_UNIT' }),
  // SQL 178's production apply of 2026-12-04 (main 1b952b96f).
  sql178: Object.freeze({ ssm: '5142dba7-8082-4d7c-9828-9dd0300b447f', run: '28eca934-11e2-42f7-9a46-e270ddc3e7d6', one_use_id: 'sql178-prod-e0b292b9-5b54-4a8d-b471-e86697f656f2', commit: '1b952b96fd790d7bebd278d8d930511104448ff0', approval: 'Run the SQL 178 production apply, ALLOW_PARTNER_MESSAGES' }),
  // SQL 177's production apply of 2026-12-04 (main d0de9c8c5).
  sql177: Object.freeze({ ssm: 'fb29fa9d-1c75-4bc7-9ff8-eca82d17164d', run: 'bcd43ee5-189a-494a-8fa1-dc13388ac991', one_use_id: 'sql177-prod-fba5189e-40c6-45eb-a25b-d190ca2c7ab3', commit: 'd0de9c8c55456b4e5ed919b21080a86caf3e07e2', approval: 'Run the SQL 177 production apply, STORE_BANK_NUMBER_CIPHERTEXT' }),
  // SQL 176's production apply of 2026-12-03 (main e6843607f).
  sql176: Object.freeze({ ssm: 'd9476ad4-0f1e-4b83-afb0-b15ea99891b6', run: '5820d57a-db06-4a72-9934-58afa470666f', one_use_id: 'sql176-prod-48ffc7f9-ff40-48d4-8d67-82bb6fd9fa09', commit: 'e6843607fbb10f0a2613ea4c0f580e712d572b4a', approval: 'Run the SQL 176 production apply, QUEUE_PUSH_NOTIFICATIONS' }),
  // SQL 175's production apply of 2026-12-02 (main 2f57a0815).
  sql175: Object.freeze({ ssm: '19bc3e23-6f7f-4fa6-9cb8-291089e73e5b', run: 'e3765f9f-1834-4bfb-a93a-3aa22c88ec59', one_use_id: 'sql175-prod-c227c0d9-e83c-4e64-ab09-9d10b874f7b1', commit: '2f57a0815901661d1aca6ef2a06e7c8834dace85', approval: 'ADD_TENANT_COMPANY_TYPE' }),
  // SQL 136's production apply of 2026-11-02 (main a58f492cb).
  sql136: Object.freeze({ ssm: 'd52b099a-56c7-4148-828c-2530b48c40fb', run: 'b47f4c29-c5bf-4288-82ff-870f057489d9', one_use_id: 'sql136-prod-95f82a7b-8350-43c3-a4c5-8bda2c344673', commit: 'a58f492cbfc00e8330671e0b25637b175069e896', approval: 'apply SQL 136 in production' }),
  // SQL 121's production apply of 2026-10-27 (main 42fcad7a8).
  sql121: Object.freeze({ ssm: '6bfda4a6-1583-4343-af86-ebf157239760', run: '0ba96971-f1e3-4d58-be57-9d6719336fb0', one_use_id: 'sql121-prod-f4045b78-51ff-401b-8ad0-292250ce6bbd', commit: '42fcad7a806f139812cf5a5146292edf51f13897', approval: 'then apply SQL 121 in production' }),
  // SQL 115's production apply of 2026-10-27 (main 40678dc44), after SQL 119's.
  sql115: Object.freeze({ ssm: 'bf96510f-4f95-42d5-974b-cf99d9a952ac', run: '250cdbb8-0e46-42c8-a4a8-4a9a646ff07a', one_use_id: 'sql115-prod-2ee1c7dd-6d5b-4f25-a4ce-19a1a64be13e', commit: '40678dc44b8de71ceb3ca2c48a21cae480327cea', approval: 'AWS reconnected, apply SQL 115 in production' }),
  // SQL 119's production apply of 2026-10-27 (main a01deea9b).
  sql119: Object.freeze({ ssm: '2a047b4d-b43b-45c4-8152-1bd4372daed9', run: '924b34f9-4fc6-446f-9190-e4bd9529cac8', one_use_id: 'sql119-prod-ffb5846b-682d-400b-8b49-323215e196f5', commit: 'a01deea9b89154f79e2ba40d2de0d050c064806a', approval: 'Apply in production: SQL 119 first, then SQL 115' }),
  // SQL 118's production apply of 2026-10-27 (main 4d9763eff).
  sql118: Object.freeze({ ssm: '9bccc7c9-9fe2-4e6f-988d-a778f07b1607', run: 'a47888ef-daf8-4add-adac-3a703176b67d', one_use_id: 'sql118-prod-327fe57a-22b1-452f-afdc-6c52b653f153', commit: '4d9763eff050b7ca9471892562882d60da9419f5', approval: 'Apply SQL 118 in production' }),
  // SQL 116's production apply of 2026-10-26 (main f403dbdfd).
  sql116: Object.freeze({ ssm: '8a72e2fc-c769-4ebf-9f00-64feb23d1df4', run: 'c415fcce-e3ac-4b65-9312-61763899f9b1', one_use_id: 'sql116-prod-95c04535-a6bc-4311-9ac5-50422f3cd1e6', commit: 'f403dbdfd6c0de90eb6effc7484a0dcac62d0728', approval: 'apply SQL 116 in production' }),
  // SQL 114's production apply of 2026-10-25 (main 9fa66403c).
  sql114: Object.freeze({ ssm: 'f32cfcbd-c69e-46a7-958c-0cf3d1510d91', run: '65090c03-0403-4a95-92e4-3687e7f173b5', one_use_id: 'sql114-prod-a664d4c7-f0ce-4876-9b88-39b11c6a9701', commit: '9fa66403c6d4d358693ab8155a16393142177e7f', approval: 'approve SQL 114 production apply' }),
  // SQL 113's production apply of 2026-10-23 (main 09425a013).
  sql113: Object.freeze({ ssm: '9f209788-6247-47ed-bc6e-838d5791a42e', run: '594619a2-671f-45f5-a260-7f991d5007ef', one_use_id: 'sql113-prod-86f11689-ab1d-4459-9f15-10ff2d135818', commit: '09425a01389ce92e703f34eb2bcc526d532f1c13', approval: 'apply SQL 113 in production and merge 1209 when green' }),
  // SQL 112's production apply of 2026-10-23 (main 4d2cf0c11).
  sql112: Object.freeze({ ssm: '654fb07f-7c95-4828-ad95-7fce135f1d27', run: '3f3f7d9d-51df-458f-b9fe-49b4bc91f841', one_use_id: 'sql112-prod-95240935-fac1-4d76-b727-7fd1f2f55bf4', commit: '4d2cf0c119280c12a360400be657d6e43f2b7a64', approval: 'apply SQL 112 in production' }),
  // SQL 111's production apply of 2026-10-23 (main 8f534384e).
  sql111: Object.freeze({ ssm: 'c006d74b-7c52-4e6f-972f-b17afcc448cf', run: '4bf98369-6fd4-477a-8d04-30a7952f977c', one_use_id: 'sql111-prod-761afdca-3fd7-4e7b-932a-bce2369faff6', commit: '8f534384e94090a5692ba38ccf97afea9dc148b3', approval: 'apply SQL 111 in production' }),
  // SQL 110's production apply of 2026-10-22 (main e29b971fb).
  sql110: Object.freeze({ ssm: 'dff74531-5a77-4f17-9027-e927f7f10644', run: '04f2dadf-1866-492e-a9e9-d301a2766b2b', one_use_id: 'sql110-prod-a04eae17-2564-42ba-87a1-51bc200582ff', commit: 'e29b971fbf9c33d89cdf133155853d0c5e9c9b26', approval: 'apply SQL 110 in production' }),
  // SQL 109's production apply of 2026-10-21 (main 513585432).
  sql109: Object.freeze({ ssm: '5da87122-dc6b-4e08-b799-1abc17ee14eb', run: '6a7ba5c9-98f6-44e8-958d-fd3292a3f96d', one_use_id: 'sql109-prod-40ec7c00-60a0-4825-9129-66f43914c3ba', commit: '513585432dcd15a19d404a3da715e928937d5ea7', approval: 'apply SQL 109 in production' }),
  // SQL 108's production apply of 2026-10-21 (main 970d514bc).
  sql108: Object.freeze({ ssm: '9b6a1df3-6146-464e-9f37-995faaf739e0', run: 'ee45c3a0-71d6-4821-952b-5c92c0e706b5', one_use_id: 'sql108-prod-aa304e1f-6e2d-4e90-900d-99207be30bd6', commit: '970d514bc2f697b58c86e23c319cb938c00ff558', approval: 'apply SQL 108 in production' }),
  // SQL 106's and SQL 97's production applies of 2026-10-21 (main 7124a160b), one owner statement for
  // both runs; both runs passed the SQL 106 workstream id.
  sql106: Object.freeze({ ssm: '43070c9e-2bb5-4e49-80f3-97fe6f35e3d0', run: '0ae3e5dc-a34f-4799-ba75-d79a9b2ade28', one_use_id: 'sql106-prod-c994fcc1-bbff-414b-bfad-3b864d96d4a6', commit: '7124a160b9848d6334bc4328d69e9404aebddff3', approval: 'apply SQL 106 and SQL 97 in production' }),
  sql97: Object.freeze({ ssm: '0a7a1b66-47c4-4fa8-8380-9b60296360f5', run: '9834d407-6758-486d-9f3f-bc85ec6e129f', one_use_id: 'sql97-prod-87263eb2-8523-4646-9a28-d7a4d22e38c8', commit: '7124a160b9848d6334bc4328d69e9404aebddff3', approval: 'apply SQL 106 and SQL 97 in production' }),
  // SQL 95's and SQL 99's production applies of 2026-10-21 (main dcd865256), one owner statement for both runs.
  sql95: Object.freeze({ ssm: '2f1530c2-0cf9-42a9-8fef-685b5e83589a', run: '3b4fe182-94bd-494f-b411-af75f4f3ce92', one_use_id: 'sql95-prod-d04849eb-31b3-4657-a622-d0ffa030207d', commit: 'dcd86525690e0732691ab7bf0723dc25167d89e9', approval: 'apply SQL 97, 95 and 99 in production' }),
  sql99: Object.freeze({ ssm: 'fa655042-6ae1-41e6-96cc-a5b3ed61f4a8', run: 'bfb0c630-87a6-46f8-819d-4155a7b54640', one_use_id: 'sql99-prod-56ce276e-16ea-49c5-9d44-7746a5a9c673', commit: 'dcd86525690e0732691ab7bf0723dc25167d89e9', approval: 'apply SQL 97, 95 and 99 in production' }),
  sql102: Object.freeze({ ssm: 'fdf84b2e-8f53-4e9f-b6a4-37a56054175b', run: 'f3f1d49f-9579-4b7b-a0de-731f05250158', one_use_id: 'sql102-prod-b4d3462c-ff00-463b-86df-58b711b4e141', commit: 'be79a819970dea9ac1f098bf185765b75f8b1d4f', approval: 'apply SQL 102 in production' }),
  sql98: Object.freeze({ ssm: '817865e7-2684-4f87-9f56-e57ed5386add', run: 'bef29dcf-c1fa-48d8-8c5f-0511b90e3403', one_use_id: 'sql98-prod-5a067c1d-8c6b-44b5-b646-2f7175d7b66e', commit: 'ce212b5aa296125bfde3fbab7617263a68539b34', approval: 'approve #1071 and apply SQL 98 in production' }),
  sql94: Object.freeze({ ssm: 'd2cf26f4-f240-497a-9293-5ca70c094d68', run: 'ca95e688-664e-43f3-97b1-9699bdab9a88', one_use_id: 'sql94-prod-a4968361-4a21-409d-9448-42ffe30f5274', commit: 'ef26f7357b19748a977eec668755d10319944373', approval: 'approve 1068, apply SQL 94 in production and apply SQL 104 in production' }),
  sql104: Object.freeze({ ssm: 'a97d4326-31b1-4aff-a6cb-206ff0d8e6f9', run: '32965a3e-f28d-4e53-914e-d1be902165a4', one_use_id: 'sql104-prod-7fb5b396-0420-433c-9088-3b1d7db42b19', commit: 'ef26f7357b19748a977eec668755d10319944373', approval: 'approve 1068, apply SQL 94 in production and apply SQL 104 in production' }),
  sql105: Object.freeze({ ssm: '5896b901-2b8d-44da-91cf-65b6038c2907', run: '7ee1ca20-c72c-4be6-891a-b618e869cd29', one_use_id: 'sql105-prod-841a42c3-2bcb-4709-bc31-64fe71b2a9cb', commit: '139600a45a47db32099240645ef6002e15b56fe3', approval: 'apply SQL 105 in production' }),
  sql96: Object.freeze({ ssm: 'df0acdce-9d1f-401c-a0f6-f6232e5d3f74', run: '6de41c7e-81c2-45a4-b92c-e4dc7f2950f9', one_use_id: 'sql96-prod-69b5b3c5-de65-4d63-8614-65a709b70950', commit: 'b9a1591f91a437101d4ca61e18437864e6ed1f9a', approval: 'approve 1063 and apply SQL 96 into production' }),
  sql93: Object.freeze({ ssm: 'a3696b55-52c2-4674-bd11-35153197191c', run: '885c6403-0a2e-482b-920e-05e917897bc7', one_use_id: 'sql93-prod-9956de5f-c4d5-4b14-9215-04ec7147f131', commit: '4864023611b1ff296ad23d6a589af42af49552a8', approval: 'approve #1060 and apply SQL 93 in production' }),
  sql90: Object.freeze({ ssm: '216d9a7e-8d5a-4c44-9d2f-e68370cc773a', run: '8a427f65-58bc-4a1b-8aac-f5161017df60', one_use_id: 'sql90-prod-840d729b-39a5-4dbf-8e66-7aec6f4a3555', commit: 'ba9ff4261411b4c24a856fac4a627841d0c61430', approval: 'apply SQL 90 in production' }),
  sql101: Object.freeze({ ssm: '680fd3f7-c586-4bb8-819e-cd4d7759d71b', run: '9fd22ea1-d936-44a0-b33b-049a2257f601', one_use_id: 'sql101-prod-9217d797-e85e-4d04-84d8-679f99aa6f00', commit: '20e3826da4f21cf84c7f28515da1a3bcb1902c73', approval: 'approve #1058 and apply SQL 101 in production' }),
});
// The staging acceptance SQL 91's and SQL 92's pins recorded (SQL 91: the guarded staging apply
// from the same pre-state; SQL 92: the owner-accepted substitute staging read-live).
const AUTHORIZED_STAGING_REFERENCE = Object.freeze({
  sql91: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39080306273',
  sql92: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39075498539',
});
const AUTHORIZED_PRODUCTION_PRE = Object.freeze({
  sql91: 'bdbc697f75e7a9c57c91c9ce12956800e92417a93acfbbaa0c2d1cf69542972e',
  sql92: '3cfbd32cde289775073221e99404b8b0ce82ff8d7e365cbf14d9e3e7fc6edb9f',
});
// SQL 91's and SQL 92's production applies of 2026-10-19 (main c62872827), recorded in applied.
const AUTHORIZED_APPLIED = Object.freeze({
  sql91: Object.freeze({ ssm: 'ed86d22d-d505-4479-b4ed-0402ab6ac349', run: 'd199f5d1-f17e-465e-a624-79564517bfb9', one_use_id: 'sql91-prod-8e792cdc-48e2-40ce-97f2-79baea22ae3b', manifest: '7c4fe52e3dfc8f2e8b9a381639f82c61213fd0ff7acfb5a9b27c4b1fb01c5553', unrelated: 'd7f9a115b839a8185dbad81450d6b6cea5f84ecfbaf89b685237f13d61ed77f8' }),
  sql92: Object.freeze({ ssm: 'bf59603e-3b45-4229-bfb2-89a9d219a5f6', run: 'ad1efd53-8fdc-485c-8f8f-10e8d63befd5', one_use_id: 'sql92-prod-eb132e5b-bfba-46e3-a3cc-52320cd64acf', manifest: '261bc3fd7806845c962023e0f0081e6d5e91e6dc6bef2084234f2617a6a878d4', unrelated: '79411e14d01351e3a3a851853f3e0f6327f43c09e9770a0ba00c29c9218e10b7' }),
});
/** SQL 90's / SQL 91's / SQL 92's execute-authorized state before the record-and-retire change (explicit copy of the retired pin). */
const unlocked = (key, extra = {}) => Object.freeze({ ...COMMITTED[key], authorization: 'Owner approved 2026-10-19 (test copy of the execute-authorized pin before its record-and-retire change)', execute: true, ...extra });
const LOCKED = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, [...EXECUTE_AUTHORIZED, ...APPLIED_RETIRED].includes(key)
  ? Object.freeze({
    ...COMMITTED[key],
    authorization: 'pending',
    execute: false,
    expected_live_definition_sha256: null,
    staging_acceptance: { ok: false, reference: null, basis: 'Pending' },
    production_inspect: { ...COMMITTED[key].production_inspect, status: 'pending' },
  })
  : COMMITTED[key]])));
const ORDER = Object.freeze(['sql90', 'sql91', 'sql92', 'sql93', 'sql94', 'sql96', 'sql97', 'sql95']);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const COMMIT = 'a'.repeat(40);
const PRE = 'e'.repeat(64);
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const sha = (text) => createHash('sha256').update(text).digest('hex');

/** An execute-authorized copy with a recorded pre-state and staging acceptance (test only). */
const authorized = (key, live = PRE, extra = {}) => Object.freeze({
  ...COMMITTED[key],
  authorization: 'Owner approved test fixture',
  execute: true,
  expected_live_definition_sha256: live,
  staging_acceptance: { ok: true, reference: STAGING_REF, basis: 'test fixture' },
  ...extra,
});

function manifest(key, pin, overrides = {}) {
  const live = pin.expected_live_definition_sha256;
  const fingerprint = { sql: live };
  const workstream = `prod-${key}-release-test`;
  return {
    workstream_id: workstream,
    branch: 'main',
    commit: COMMIT,
    operator: 'owner',
    target_environment: 'production',
    target_component: 'production-sql',
    deployment_type: 'sql-apply',
    owned_components: [pin.filename],
    filename: pin.filename,
    migration_id: pin.migration_id,
    source_sha256: pin.source_sha256,
    expected_live_definition_sha256: live,
    intended_replacement_sha256: pin.intended_replacement_sha256,
    live_definition_sha256: live,
    preflight_live_fingerprint: fingerprint,
    production_fingerprint: fingerprint,
    immediately_before_fingerprint: fingerprint,
    staging_acceptance: pin.staging_acceptance,
    approval: { approved: true, workstream_id: workstream },
    authorization_phrase: pin.authorization_phrase,
    one_use_id: `${key}-prod-${process.pid}-${Math.random().toString(16).slice(2)}`,
    build_timestamp: '2026-10-17T20:00:00.000Z',
    ...overrides,
  };
}
const consumedPath = () => path.join(os.tmpdir(), `sql9097-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);
const neverConnect = async () => { throw new Error('should-not-connect'); };

async function runCli(key, argv, { env = { CHECKSOPS_DEPLOYMENT_GUARD_APPLY: '1' }, input, deps = {} } = {}) {
  let file = null;
  if (input) {
    file = path.join(os.tmpdir(), `sql9097-prod-input-${process.pid}-${Math.random().toString(16).slice(2)}.json`);
    fs.writeFileSync(file, JSON.stringify(input));
  }
  const writes = [];
  let spent = 0;
  const orig = { out: process.stdout.write, err: process.stderr.write };
  process.stdout.write = (chunk) => { writes.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { writes.push(String(chunk)); return true; };
  try {
    await MAINS[key](file ? [...argv, '--input', file] : argv, env, {
      root: ROOT,
      consumeReceiptOnce: () => { spent += 1; return { ok: true }; },
      connect: neverConnect,
      consumedPath: consumedPath(),
      ...deps,
    });
  } finally {
    process.stdout.write = orig.out;
    process.stderr.write = orig.err;
    if (file) fs.rmSync(file, { force: true });
  }
  return { out: writes.join(''), spent };
}

test('committed pins are pending (none execute-authorized; SQL 90, SQL 91, SQL 92, SQL 93, SQL 94, SQL 95, SQL 96, SQL 97, SQL 99, SQL 101, SQL 102, SQL 103, SQL 104, SQL 105, SQL 106, SQL 108, SQL 109, SQL 110, SQL 111, SQL 112, SQL 113, SQL 114, SQL 115, SQL 116, SQL 118, SQL 119, SQL 120, SQL 121, SQL 122, SQL 123, SQL 124, SQL 125, SQL 126, SQL 127, SQL 128, SQL 130, SQL 131, SQL 132, SQL 133, SQL 134, SQL 136, SQL 137, SQL 138, SQL 139, SQL 140, SQL 142, SQL 143, SQL 144, SQL 145, SQL 146, SQL 147, SQL 148, SQL 150, SQL 152, SQL 153, SQL 154, SQL 156 and SQL 158 applied and retired), bound to the staging pins, predecessors and the production RDS, and name the built tooling', () => {
  const inventory = JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/bypass-inventory.json'), 'utf8')));
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => COMMITTED[key].execute !== false), [...EXECUTE_AUTHORIZED]);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => COMMITTED[key].applied !== undefined), [...APPLIED_RETIRED]);
  for (const key of RELEASE_SQL_KEYS) {
    const pin = COMMITTED[key];
    const staging = STAGING[key];
    assert.equal(pin.migration, key);
    if (APPLIED_RETIRED.includes(key)) {
      // Applied to production and retired: execute false, the apply recorded in applied.
      assert.equal(pin.execute, false, key);
      assert.match(pin.authorization, /^Applied to production on \d{4}-\d{2}-\d{2}; execute is false again/, key);
      assert.match(pin.expected_live_definition_sha256, /^[0-9a-f]{64}$/, key);
      assert.equal(pin.staging_acceptance.ok, true, key);
      assert.equal(pin.production_inspect.status, 'recorded', key);
      assert.equal(pin.applied.result, 'applied', key);
      assert.equal(pin.applied.receipt.before_hash, pin.expected_live_definition_sha256, key);
      assert.equal(pin.applied.receipt.after_hash, pin.intended_replacement_sha256, key);
      assert.equal(pin.applied.post_apply_inspect.already_applied, true, key);
      if (AUTHORIZED_APPLIED[key]) {
        // SQL 91 / SQL 92: the owner approved the pin change (#1055) on the read-only production inspect of 2026-10-19 (main f51863bbd).
        // Owner approved 2026-10-19: the read-only production inspect of 2026-10-19 (main f51863bbd).
        assert.ok(pin.authorization.includes('"approve 1055, apply SQL 91 in production and apply SQL 92 in production"'), key);
        assert.doesNotMatch(pin.authorization, /^Owner approved/, key);
        assert.equal(pin.expected_live_definition_sha256, AUTHORIZED_PRODUCTION_PRE[key], key);
        assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256, key);
        assert.equal(pin.staging_acceptance.reference, AUTHORIZED_STAGING_REFERENCE[key], key);
        assert.ok(pin.staging_acceptance.production_differs.includes(pin.expected_live_definition_sha256), key);
        assert.equal(pin.production_inspect.ssm_command_id, '433d5e4e-51ec-4d82-8220-87ac9f04d8d7', key);
        assert.equal(pin.production_inspect.source_commit, 'f51863bbdc60b6d371bf2b28a1165fc00216b6fb', key);
        assert.equal(pin.production_inspect.source_tarball_sha256, '52e3f4aa3bcbd14c54fdcc9b92810312657fbcb6ca181158d4de0b2477c12cd9', key);
        assert.equal(pin.production_inspect.read_only, true, key);
        assert.equal(pin.production_inspect.already_applied, false, key);
        assert.deepEqual(pin.production_inspect.precondition_failures, [], key);
        if (key === 'sql91') {
          // The guarded staging apply started from the same pre-state production reports.
          assert.match(pin.staging_acceptance.basis, /run 39080306273/);
          assert.match(pin.staging_acceptance.basis, /read-live \(run 39075362413\)/);
          assert.ok(pin.staging_acceptance.basis.includes(`receipt before ${pin.expected_live_definition_sha256}, after ${pin.intended_replacement_sha256}`));
        } else {
          // Owner-accepted substitute evidence: staging already had SQL 92.
          assert.ok(pin.staging_acceptance.basis.includes('"open the SQL 91/92 one-shot and pin PRs and accept that evidence for SQL 92"'));
          assert.match(pin.staging_acceptance.basis, /run 39075498539, already_applied true/);
          for (const file of ['aws/tests/release-sql90-97-executor.test.mjs', 'aws/tests/release-sql90-97-production-apply.test.mjs', 'aws/tests/signature-sql-source.test.mjs']) {
            assert.ok(pin.staging_acceptance.basis.includes(file), file);
            assert.ok(fs.existsSync(path.join(ROOT, file)), file);
          }
        }
        const run = AUTHORIZED_APPLIED[key];
        assert.equal(pin.applied.apply_ssm_command_id, run.ssm, key);
        assert.equal(pin.applied.one_shot_run_id, run.run, key);
        assert.equal(pin.applied.one_use_id, run.one_use_id, key);
        assert.equal(pin.applied.one_use_id_consumed, true, key);
        assert.equal(pin.applied.manifest_sha256, run.manifest, key);
        assert.equal(pin.applied.receipt.unrelated_catalog_sha256, run.unrelated, key);
        assert.equal(pin.applied.source_commit, 'c628728273f0d54c901e3526b46d23e7cef4f411', key);
        assert.equal(pin.applied.source_tarball.sha256, 'a1f6a7b93a311069a9e0f0b3fc80d8aa6b739d50f9bb31e72d8e8cad13b53244', key);
        assert.equal(pin.applied.migration_source_sha256, pin.source_sha256, key);
        assert.equal(pin.applied.receipt.staging_acceptance, AUTHORIZED_STAGING_REFERENCE[key], key);
        assert.equal(pin.applied.owner_approval, 'approve 1055, apply SQL 91 in production and apply SQL 92 in production', key);
        assert.equal(pin.applied.later_inspect, undefined, key);
      }
      if (SQL90_SQL101_APPLIED[key]) {
        const run = SQL90_SQL101_APPLIED[key];
        assert.ok(pin.authorization.includes(`"${run.approval}"`), key);
        assert.equal(pin.applied.apply_ssm_command_id, run.ssm, key);
        assert.equal(pin.applied.one_shot_run_id, run.run, key);
        assert.equal(pin.applied.one_use_id, run.one_use_id, key);
        assert.equal(pin.applied.one_use_id_consumed, true, key);
        assert.equal(pin.applied.source_commit, run.commit, key);
        assert.equal(pin.applied.owner_approval, run.approval, key);
        assert.equal(pin.applied.migration_source_sha256, pin.source_sha256, key);
        assert.equal(pin.applied.receipt.staging_acceptance, pin.staging_acceptance.reference, key);
        assert.equal(pin.applied.later_inspect, undefined, key);
      }
      if (key === 'sql95') {
        // SQL 95: the owner approved the pin (#1112) on substitute staging evidence; applied 2026-10-21
        // (before SQL 97, which was not applied: its pre-apply inspect stopped it).
        const want = SQL95_SQL97_PINNED.sql95;
        assert.ok(pin.authorization.includes('"Everything else should be pushed live no exceptions"'), key);
        assert.ok(pin.authorization.includes('#1112'), key);
        assert.equal(pin.expected_live_definition_sha256, want.pre, key);
        assert.notEqual(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256, key);
        assert.equal(pin.staging_acceptance.reference, want.reference, key);
        assert.match(pin.staging_acceptance.basis, /^Owner-accepted substitute evidence/, key);
        assert.ok(pin.staging_acceptance.basis.includes(`staging read-live run ${want.staging_read_live}`), key);
        assert.equal(pin.production_inspect.ssm_command_id, '43cb1d1f-f589-43b2-9315-7cad80fffb5c', key);
        assert.equal(pin.production_inspect.source_commit, '69dbe9b01cbcd8f04847cab248e243105c85f022', key);
        assert.match(pin.production_inspect.note, /Lambda gate \(runbook Apply order step 8\)/, key);
        assert.equal(pin.applied.source_tarball.sha256, '2c0c0fac5b042df8657cf553b630c572a1f9bb02f23541f9384b024a1f31487e', key);
        assert.equal(pin.applied.manifest_sha256, '6c7551a02c3ddea5d54e76446ffd2774924ec0375980f67ecd2c3cb26387e857', key);
        assert.equal(pin.applied.receipt.unrelated_catalog_sha256, '8a56ccd66383f7551f612d70f220982c1e1297c29eeaad2446b57e6c29072df6', key);
        assert.equal(pin.applied.pre_apply_inspect.live_definition_sha256, want.pre, key);
        assert.equal(pin.applied.post_apply_inspect.live_definition_sha256, pin.intended_replacement_sha256, key);
        assert.deepEqual(pin.applied.post_apply_inspect.precondition_failures, [], key);
        assert.match(pin.applied.one_shot_note, /Not after SQL 97/, key);
        assert.ok(pin.applied.one_shot_note.includes('16bcba87-7ad4-48b1-a63b-a2de20d25eee'), key);
        assert.ok(pin.production_evidence['2026-10-21 apply'].includes(SQL90_SQL101_APPLIED.sql95.ssm), key);
        // SQL 97, named in the same owner statement, was not applied by it: it was applied later on
        // 2026-10-21 under its own statement, after SQL 106.
        assert.notEqual(COMMITTED.sql97.applied.owner_approval, SQL90_SQL101_APPLIED.sql95.approval);
      }
      if (key === 'sql97') {
        // SQL 97: the owner approved the pin (#1112) on substitute staging evidence; not applied at its
        // first inspect (other_write_grants), applied 2026-10-21 after SQL 106 (and after SQL 95).
        const want = SQL95_SQL97_PINNED.sql97;
        assert.ok(pin.authorization.includes('"Everything else should be pushed live no exceptions"'), key);
        assert.ok(pin.authorization.includes('#1112'), key);
        assert.equal(pin.expected_live_definition_sha256, want.pre, key);
        assert.notEqual(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256, key);
        assert.equal(pin.staging_acceptance.reference, want.reference, key);
        assert.match(pin.staging_acceptance.basis, /^Owner-accepted substitute evidence/, key);
        assert.ok(pin.staging_acceptance.basis.includes(`staging read-live run ${want.staging_read_live}`), key);
        assert.equal(pin.production_inspect.ssm_command_id, '43cb1d1f-f589-43b2-9315-7cad80fffb5c', key);
        assert.equal(pin.production_inspect.source_commit, '69dbe9b01cbcd8f04847cab248e243105c85f022', key);
        assert.match(pin.production_inspect.note, /Lambda gate \(runbook Apply order step 7\)/, key);
        assert.equal(pin.applied.source_tarball.sha256, '48713c464437e21c91dd63360fe33c27495918c332a32951ac8f3ec692089dde', key);
        assert.equal(pin.applied.manifest_sha256, 'db5b551f5e1ab0e7818e6204833c5a6bef5529de8415532c735b256b77d0f923', key);
        assert.equal(pin.applied.receipt.unrelated_catalog_sha256, '22332dfcb6056258de39f047dd67ea32d65112ce93e14b744f18afbc33b208d3', key);
        // Recorded as passed: the SQL 106 run's workstream id.
        assert.equal(pin.applied.workstream_id, 'prod-sql106-financial-stepup-log-append-only-20261021', key);
        assert.equal(pin.applied.receipt.workstream, pin.applied.workstream_id, key);
        assert.equal(pin.applied.workstream_id, COMMITTED.sql106.applied.workstream_id, key);
        assert.equal(pin.applied.pre_apply_inspect.live_definition_sha256, want.pre, key);
        assert.equal(pin.applied.post_apply_inspect.live_definition_sha256, pin.intended_replacement_sha256, key);
        assert.deepEqual(pin.applied.post_apply_inspect.precondition_failures, [], key);
        // After SQL 106: the step 7 stop rule (other_write_grants not []) no longer applied.
        assert.ok(pin.applied.one_shot_note.includes(SQL90_SQL101_APPLIED.sql106.ssm), key);
        assert.ok(pin.applied.one_shot_note.includes('other_write_grants []'), key);
        assert.match(pin.applied.one_shot_note, /Not before SQL 95/, key);
        assert.ok(pin.production_evidence['2026-10-21 apply'].includes(SQL90_SQL101_APPLIED.sql97.ssm), key);
        assert.equal(COMMITTED.sql106.applied.result, 'applied');
      }
      if (key === 'sql94') {
        // SQL 94: the owner approved the pin (#1068) on its guarded staging apply from the same pre-state; applied 2026-10-19.
        assert.ok(pin.authorization.includes('"do the SQL 94 pin"'), key);
        assert.equal(pin.expected_live_definition_sha256, SQL94_PRODUCTION_PRE, key);
        assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256, key);
        assert.equal(pin.staging_acceptance.reference, SQL94_STAGING_REFERENCE, key);
        assert.ok(pin.staging_acceptance.basis.includes(`receipt before ${SQL94_PRODUCTION_PRE}, after ${pin.intended_replacement_sha256}`), key);
        assert.match(pin.staging_acceptance.basis, /read-live \(run 39080904425\)/, key);
        assert.match(pin.staging_acceptance.basis, /Same pre-state/, key);
        assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference'], key);
        assert.equal(pin.production_inspect.ssm_command_id, '70abaca3-3ec3-4cbc-aae3-6542563080f2', key);
        assert.equal(pin.production_inspect.source_commit, 'fecb0b3af85b7a4a13d005a04fb42dd54c6172d1', key);
        assert.equal(pin.production_inspect.read_only, true, key);
        assert.deepEqual(pin.production_inspect.precondition_failures, [], key);
        assert.equal(pin.applied.manifest_sha256, '2f2603e9d23437bef8f7bc53049bcda5e1f3a3305f0f3ac64a4120dbd4300ca9', key);
        assert.equal(pin.applied.receipt.unrelated_catalog_sha256, '1d547fe3b97a3449dec3e5dd07f17f9da723501d39258b4b5d77f95d8328b72d', key);
        assert.equal(pin.applied.source_tarball.sha256, '5dba0f6bf2ea274980857d6dfd9acb4ac0f3eb78b80207cd0c1270798e3e480a', key);
      }
      if (key === 'sql102') {
        // SQL 102: the owner approved the pin (#1078) on its guarded staging apply from the same pre-state; applied 2026-10-20.
        assert.ok(pin.authorization.includes('"approve the SQL 102 pin"'), key);
        assert.ok(pin.authorization.includes('#1078'), key);
        assert.equal(pin.expected_live_definition_sha256, SQL102_PRODUCTION_PRE, key);
        assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256, key);
        assert.equal(pin.staging_acceptance.reference, SQL102_STAGING_REFERENCE, key);
        assert.ok(pin.staging_acceptance.basis.includes(`receipt before ${SQL102_PRODUCTION_PRE}, after ${pin.intended_replacement_sha256}`), key);
        assert.match(pin.staging_acceptance.basis, /read-live \(run 39161620576\)/, key);
        assert.match(pin.staging_acceptance.basis, /Same pre-state/, key);
        assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference'], key);
        assert.equal(pin.production_inspect.ssm_command_id, '3ff30ee9-031d-4122-9ee1-370a2645cbca', key);
        assert.equal(pin.production_inspect.source_commit, '96fb178215beff8d30c0adfebae27d62ad04de79', key);
        assert.equal(pin.production_inspect.read_only, true, key);
        assert.deepEqual(pin.production_inspect.precondition_failures, [], key);
        assert.ok(pin.production_inspect.note.includes('10092ef21749d0a9f298450129a2fd7359e63912853bf48edfd2c2f0093352fb'), key);
        assert.equal(pin.applied.pre_apply_inspect.live_definition_sha256, SQL102_PRODUCTION_PRE, key);
        assert.equal(pin.applied.manifest_sha256, '567944910178396e6177bc8d43b0e91ce58554fcaf34970a759b959397030bde', key);
        assert.equal(pin.applied.receipt.unrelated_catalog_sha256, 'ae8817ff71f77045a89d65da80a5c5328b61f4a4147aea9c40b618c85ab7d3bd', key);
        assert.equal(pin.applied.source_tarball.sha256, '97d98c51b3b1ce74da45cf01f38a4ea29ce3cc9bb82418cff1947765969744a5', key);
        assert.equal(pin.applied.post_apply_inspect.live_definition_sha256, pin.intended_replacement_sha256, key);
        assert.deepEqual(pin.applied.post_apply_inspect.precondition_failures, [], key);
        assert.ok(pin.production_evidence['2026-10-20 apply'].includes(SQL90_SQL101_APPLIED.sql102.ssm), key);
      }
      if (key === 'sql96') {
        // SQL 96: the owner approved the pin (#1063) on its guarded staging apply from the same pre-state; applied 2026-10-19.
        assert.ok(pin.authorization.includes('"do the SQL 96 pin"'), key);
        assert.equal(pin.expected_live_definition_sha256, SQL96_PRODUCTION_PRE, key);
        assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256, key);
        assert.equal(pin.staging_acceptance.reference, SQL96_STAGING_REFERENCE, key);
        assert.ok(pin.staging_acceptance.basis.includes(`receipt before ${SQL96_PRODUCTION_PRE}, after ${pin.intended_replacement_sha256}`), key);
        assert.match(pin.staging_acceptance.basis, /read-live \(run 39081015501\)/, key);
        assert.match(pin.staging_acceptance.basis, /Same pre-state/, key);
        assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference'], key);
        assert.equal(pin.production_inspect.ssm_command_id, '73b4bd93-b91b-44c9-b18d-287625e5f4c6', key);
        assert.equal(pin.production_inspect.source_commit, '36955c413a013ca365357548d0ffae26f84b817b', key);
        assert.equal(pin.production_inspect.read_only, true, key);
        assert.deepEqual(pin.production_inspect.precondition_failures, [], key);
        assert.ok(pin.production_inspect.note.includes('b124732a87345daceb21207744e8b529bcae984b144aefc13e31e3cf7b066428'), key);
        assert.equal(pin.applied.manifest_sha256, 'ea6ea07ef3330887be19b721047aee35b5edad98141c61f751d64f136c865527', key);
        assert.equal(pin.applied.receipt.unrelated_catalog_sha256, '975cfaa9c526a28957d75e496b50f9a8c6a300fdb4d0c365c59af422872daff5', key);
        assert.equal(pin.applied.source_tarball.sha256, '6edc5ede45602410e56c5426268616499b6490606fee10aa6d46fe2f688a458d', key);
      }
      if (key === 'sql93') {
        // SQL 93: the owner approved the pin (#1060) on its guarded staging apply from the same pre-state; applied 2026-10-19.
        assert.equal(pin.expected_live_definition_sha256, SQL93_PRODUCTION_PRE, key);
        assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256, key);
        assert.equal(pin.staging_acceptance.reference, SQL93_STAGING_REFERENCE, key);
        assert.ok(pin.staging_acceptance.basis.includes(`receipt before ${SQL93_PRODUCTION_PRE}, after ${pin.intended_replacement_sha256}`), key);
        assert.match(pin.staging_acceptance.basis, /read-live \(run 39075623166\)/, key);
        assert.ok(pin.staging_acceptance.production_differs.includes(SQL93_PRODUCTION_PRE), key);
        assert.equal(pin.production_inspect.ssm_command_id, 'd3753ba4-0338-4649-8997-2135376b6743', key);
        assert.equal(pin.production_inspect.source_commit, 'ea8f3dc73a5e3f9c0ac9eb768a0e8f39f32fa430', key);
        assert.equal(pin.production_inspect.source_tarball_sha256, '59b78b27f22cfb026fdf327db333d710b1a0875daec2389584df72ed54d01d15', key);
        assert.equal(pin.production_inspect.read_only, true, key);
        assert.equal(pin.production_inspect.already_applied, false, key);
        assert.deepEqual(pin.production_inspect.precondition_failures, [], key);
        assert.deepEqual(pin.production_inspect.predecessors, { sql90: true }, key);
      }
      if (key === 'sql90') {
        // SQL 90: the owner approved the pin (#1057) with substitute staging evidence; applied 2026-10-19.
        assert.ok(pin.authorization.includes('accepted its substitute staging evidence'), key);
        assert.equal(pin.expected_live_definition_sha256, SQL90_PRODUCTION_PRE, key);
        assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256, key);
        assert.equal(pin.staging_acceptance.reference, SQL90_STAGING_REFERENCE, key);
        assert.ok(pin.staging_acceptance.basis.includes('"do the SQL 90 pin and accept that evidence for SQL 90"'), key);
        assert.ok(pin.staging_acceptance.basis.includes(`after ${pin.intended_replacement_sha256}`), key);
        for (const file of ['aws/tests/sql90-users-only-tenant-roles-pg.test.mjs', 'aws/tests/release-sql90-97-production-apply.test.mjs', 'aws/tests/users-only-role-gates.test.mjs']) {
          assert.ok(pin.staging_acceptance.basis.includes(file), file);
          assert.ok(fs.existsSync(path.join(ROOT, file)), file);
        }
        assert.ok(pin.staging_acceptance.production_differs.includes(SQL90_PRODUCTION_PRE), key);
        assert.equal(pin.production_inspect.ssm_command_id, '9e68e829-7ca0-4499-89ad-8cd691e3cdb8', key);
        assert.equal(pin.production_inspect.source_commit, '45d6dbebd73a5ca4804baeb70841e479788a00e5', key);
        assert.equal(pin.production_inspect.source_tarball_sha256, '19e5dbc434e83f034d2b06198211affe1436770a7cd18c2a521a8658392103d4', key);
        assert.equal(pin.production_inspect.read_only, true, key);
        assert.equal(pin.production_inspect.already_applied, false, key);
        assert.deepEqual(pin.production_inspect.precondition_failures, [], key);
        assert.deepEqual(pin.production_inspect.predecessors, { sql29: true, sql30: true }, key);
      }
    } else if (EXECUTE_AUTHORIZED.includes(key)) {
      assert.equal(pin.execute, true, key);
      assert.match(pin.authorization, /^Owner approved /, key);
      assert.match(pin.expected_live_definition_sha256, /^[0-9a-f]{64}$/, key);
      assert.equal(pin.staging_acceptance.ok, true, key);
      assert.match(pin.staging_acceptance.reference, /^https:\/\/github\.com\/michaelcarletta-cmd\/ChecksOps\/actions\/runs\/\d+$/, key);
      assert.equal(pin.production_inspect.status, 'recorded', key);
      assert.equal(pin.production_inspect.live_definition_sha256, pin.expected_live_definition_sha256, key);
      assert.match(pin.authorization, /^Owner approved 2026-(10-(19|20|21|22|23|25|26|27|28|29|30|31)|11-(0[12567]|1[0123469]|2[34])|12-(0[2345789]|1[3456789]|2[01279])) /, key);
      assert.match(pin.authorization, /each apply still needs the owner's run-time approval/, key);
      assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference'], key);
      assert.deepEqual(pin.production_inspect.precondition_failures, [], key);
      assert.equal(pin.applied, undefined, key);
      if (SQL95_SQL97_PINNED[key]) {
        // SQL 95 / SQL 97: owner approved 2026-10-21; the read-only production inspect recorded as the
        // pre-state; substitute staging evidence (different pre-state); the Lambda gate recorded.
        const want = SQL95_SQL97_PINNED[key];
        assert.match(pin.authorization, /^Owner approved 2026-10-21 /, key);
        assert.ok(pin.authorization.includes('"Everything else should be pushed live no exceptions"'), key);
        assert.ok(pin.authorization.includes(`${want.pre} -> ${pin.intended_replacement_sha256}`), key);
        assert.equal(pin.expected_live_definition_sha256, want.pre, key);
        assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256, key);
        assert.notEqual(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256, key);
        assert.equal(pin.production_inspect.date, '2026-10-21', key);
        assert.equal(pin.production_inspect.ssm_command_id, '43cb1d1f-f589-43b2-9315-7cad80fffb5c', key);
        assert.equal(pin.production_inspect.source_commit, '69dbe9b01cbcd8f04847cab248e243105c85f022', key);
        assert.equal(pin.production_inspect.read_only, true, key);
        assert.ok(pin.production_inspect.note.includes('1424a8c418324c7c520b385c96dbdca79b869478a076a7802ec7ae2a560ff4b4'), key);
        assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: '), key);
        // The Lambda gate evidence (runbook Apply order steps 7 and 8).
        assert.match(pin.production_inspect.note, /Lambda gate \(runbook Apply order step [78]\)/, key);
        assert.match(pin.production_inspect.note, /guarded production rebuild run 39588578627/, key);
        assert.equal(pin.staging_acceptance.reference, want.reference, key);
        assert.match(pin.staging_acceptance.basis, /^Owner-accepted substitute evidence/, key);
        assert.ok(pin.staging_acceptance.basis.includes(`staging read-live run ${want.staging_read_live}`), key);
        assert.ok(pin.staging_acceptance.basis.includes(`pre-state ${staging.expected_live_definition_sha256}`), key);
        assert.ok(pin.staging_acceptance.basis.includes(`equal to the intended ${pin.intended_replacement_sha256}`), key);
        assert.match(pin.staging_acceptance.basis, /The pre-states differ/, key);
        assert.match(pin.staging_acceptance.basis, /apply run of that wave is not recorded/, key);
      }
    } else {
      assert.equal(pin.authorization, 'pending', key);
      assert.equal(pin.execute, false, key);
      assert.equal(pin.expected_live_definition_sha256, null, key);
      assert.equal(pin.staging_acceptance.ok, false, key);
      assert.equal(pin.staging_acceptance.reference, null, key);
      if (key === 'sql100') {
        // SQL 100 is production_noop: the read-only production inspect of 2026-10-27 (SSM 8d241cf9,
        // main afd06f10b) is its production record (already_applied true); it never becomes execute true.
        assert.equal(pin.production_inspect.status, 'recorded', key);
        assert.equal(pin.production_inspect.date, '2026-10-27', key);
        assert.equal(pin.production_inspect.ssm_command_id, '8d241cf9-f770-4ae8-b530-379a7d16ba78', key);
        assert.equal(pin.production_inspect.source_commit, 'afd06f10b9d443e384f6873a4a4e9d67f29cee4d', key);
        assert.equal(pin.production_inspect.live_definition_sha256, pin.intended_replacement_sha256, key);
        assert.equal(pin.production_inspect.already_applied, true, key);
        assert.deepEqual(pin.production_inspect.precondition_failures, [], key);
        assert.match(pin.production_inspect.note, / Earlier: Run 2026-10-17 at source commit 969e2b2b1/, key);
      } else if (key === 'sql155') {
        // SQL 155 is production_noop too (owner 2026-11-11, "record the SQL 155 production verified_live"): the read-only
        // production inspect of 2026-11-11 (SSM 373a7d5c, main 18d9ddbaf) found the intended state, applied there directly on
        // 2026-09-22 from the unmerged PR #429; it is the production record and the pin never becomes execute true.
        assert.equal(RELEASE_SQL_SPECS[key].production_noop, true, key);
        assert.equal(pin.production_noop, true, key);
        assert.equal(pin.production_inspect.status, 'recorded', key);
        assert.equal(pin.production_inspect.date, '2026-11-11', key);
        assert.equal(pin.production_inspect.ssm_command_id, '373a7d5c-32b9-49f4-86c0-9ab41537f542', key);
        assert.equal(pin.production_inspect.source_commit, '18d9ddbafd1e496e2de9abe7dae3716fa3c31d4e', key);
        assert.equal(pin.production_inspect.live_definition_sha256, pin.intended_replacement_sha256, key);
        assert.equal(pin.production_inspect.already_applied, true, key);
        assert.deepEqual(pin.production_inspect.precondition_failures, [], key);
        assert.match(pin.production_inspect.note, /^Verified live: /, key);
        assert.match(pin.production_inspect.note, / Earlier: Pending: /, key);
      } else if (key === 'sql183') {
        // SQL 183 is retired, never applied to production: the read-only production inspect of 2026-12-06 (SSM 2c498ddb,
        // main e1713b73) read the absent pre-state with loss_draft_tracking_unexpected_grant_roles 2, so the file would
        // refuse; on the owner's "Option 1" SQL 185 was applied instead (2026-12-07). The pin never becomes execute true.
        assert.equal(pin.production_inspect.status, 'recorded', key);
        assert.equal(pin.production_inspect.date, '2026-12-06', key);
        assert.equal(pin.production_inspect.ssm_command_id, '2c498ddb-ba28-4a8c-bc7d-3359939501ed', key);
        assert.equal(pin.production_inspect.source_commit, 'e1713b73c7178187dedc19f6427e06a99fd1ed97', key);
        // Production's pre-state was the staging read-live's (every object absent, releaseStateHash('sql183', {})).
        assert.equal(pin.production_inspect.live_definition_sha256, staging.expected_live_definition_sha256, key);
        assert.deepEqual(pin.production_inspect.precondition_failures, [], key);
        assert.match(pin.production_inspect.note, /^Retired, never applied to production\. /, key);
        assert.match(pin.production_inspect.note, /counts\.loss_draft_tracking_unexpected_grant_roles 2/, key);
        assert.ok(COMMITTED.sql185.applied.result === 'applied', key);
      } else {
        assert.equal(pin.production_inspect.status, 'pending', key);
      }
    }
    assert.notEqual(pin.verified_live, true, key);
    assert.equal(pin.filename, staging.filename);
    assert.equal(pin.migration_id, staging.migration_id);
    assert.equal(pin.source_sha256, staging.source_sha256);
    assert.equal(pin.staging_pin_commit, staging.commit);
    assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
    assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[key].predecessors);
    assert.equal(pin.admin_login, 'checksops_admin');
    assert.equal(pin.rds_identifier, 'checksops-production');
    assert.match(pin.admin_secret_arn, /^arn:aws:secretsmanager:us-east-1:806168576068:secret:rds-db-credentials\/checksops-production\/checksops_admin\//);
    assert.equal(RELEASE_PRODUCTION[key].pin_rel, `ops/deployment-guard/${pin.id}.json`);
    assert.equal(pin.tooling.status, 'built');
    assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[key].cli);
    assert.ok(fs.existsSync(path.join(ROOT, pin.tooling.production_tool)));
    for (const testFile of pin.tooling.tests) assert.ok(fs.existsSync(path.join(ROOT, testFile)), testFile);
    assert.equal(readPinnedReleaseSql(key, ROOT, pin).ok, true, key);
    assert.ok(inventory.includes(RELEASE_PRODUCTION[key].cli), key);
    assert.equal(ONE_SHOT_TOOLS[key].script, RELEASE_PRODUCTION[key].cli);
    assert.equal(ONE_SHOT_TOOLS[key].pin_rel, RELEASE_PRODUCTION[key].pin_rel);
  }
});

test('a tampered pin or file is refused', () => {
  for (const key of RELEASE_SQL_KEYS) {
    for (const field of ['filename', 'source_sha256', 'intended_replacement_sha256', 'target_environment', 'staging_pin_commit', 'migration']) {
      const bad = { ...COMMITTED[key], [field]: field === 'target_environment' ? 'staging' : 'x' };
      assert.equal(readPinnedReleaseSql(key, ROOT, bad).code, CODES.SQL_COLLISION, `${key} ${field}`);
    }
    // The pin's predecessors must be the tooling's.
    assert.equal(readPinnedReleaseSql(key, ROOT, { ...COMMITTED[key], predecessors: ['sql99'] }).code, CODES.SQL_COLLISION, key);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sql9097-tamper-'));
  try {
    for (const key of RELEASE_SQL_KEYS) {
      const pin = COMMITTED[key];
      fs.mkdirSync(path.join(tmp, path.dirname(pin.filename)), { recursive: true });
      fs.writeFileSync(path.join(tmp, pin.filename), `${fs.readFileSync(path.join(ROOT, pin.filename), 'utf8')}\nSELECT 1;\n`);
      assert.equal(readPinnedReleaseSql(key, tmp, pin).code, CODES.SOURCE_RECONCILIATION_REQUIRED, key);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('evaluate, precheck and apply refuse before connecting', async () => {
  for (const key of RELEASE_SQL_KEYS) {
    // The pending state (for an execute-authorized or applied pin, its explicit pre-authorization copy).
    const committed = await evaluateReleaseProductionApply(key, manifest(key, { ...LOCKED[key], expected_live_definition_sha256: PRE }), { root: ROOT, pin: LOCKED[key] });
    assert.equal(committed.code, CODES.SQL_COLLISION, key);
    assert.match(committed.message, /no recorded pre-apply live definition hash/);
    const pendingWithPre = { ...LOCKED[key], expected_live_definition_sha256: PRE };
    const notApproved = await evaluateReleaseProductionApply(key, manifest(key, pendingWithPre), { root: ROOT, pin: pendingWithPre });
    assert.equal(notApproved.code, CODES.PRODUCTION_APPROVAL_REQUIRED, key);
    const pin = authorized(key);
    const good = await evaluateReleaseProductionApply(key, manifest(key, pin), { root: ROOT, pin });
    assert.equal(good.ok, true, JSON.stringify(good));
    assert.equal(good.details[RELEASE_PRODUCTION[key].allowed_key], true);
    const wrongLive = await evaluateReleaseProductionApply(key, manifest(key, pin, { live_definition_sha256: 'f'.repeat(64) }), { root: ROOT, pin });
    assert.equal(wrongLive.code, CODES.SQL_COLLISION);
    const wrongStaging = await evaluateReleaseProductionApply(key, manifest(key, pin, { staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } }), { root: ROOT, pin });
    assert.equal(wrongStaging.code, CODES.PRODUCTION_APPROVAL_REQUIRED);
    const noApproval = await evaluateReleaseProductionApply(key, manifest(key, pin, { approval: null }), { root: ROOT, pin });
    assert.equal(noApproval.ok, false);

    const ctx = { root: ROOT, pin, consumedPath: consumedPath(), connect: neverConnect };
    const executeFalse = await executeReleaseProductionApply(key, manifest(key, pin), { ...ctx, pin: authorized(key, PRE, { execute: false }) });
    assert.equal(executeFalse.code, CODES.GUARD_APPLY_FORBIDDEN);
    const wrongPhrase = await executeReleaseProductionApply(key, manifest(key, pin, { authorization_phrase: 'APPLY' }), ctx);
    assert.equal(wrongPhrase.code, CODES.PRODUCTION_APPROVAL_REQUIRED);
    const noOneUse = await executeReleaseProductionApply(key, manifest(key, pin, { one_use_id: 'x' }), ctx);
    assert.equal(noOneUse.code, CODES.INVALID_MANIFEST);
    const spentPath = consumedPath();
    fs.writeFileSync(spentPath, JSON.stringify({ consumed: ['reused-id-0001'] }));
    const replay = await precheckReleaseProductionApply(key, manifest(key, pin, { one_use_id: 'reused-id-0001' }), { root: ROOT, pin, consumedPath: spentPath });
    assert.equal(replay.code, CODES.RECEIPT_REUSED);
  }
});

test('SQL 91\'s and SQL 92\'s execute-authorized copies (before the record-and-retire change) allow only the manifest bound to them; the cheap prechecks pass without connecting', async () => {
  for (const key of Object.keys(AUTHORIZED_APPLIED)) {
    const pin = unlocked(key);
    const bound = manifest(key, pin, { staging_acceptance: { ok: true, reference: AUTHORIZED_STAGING_REFERENCE[key] } });
    const allowed = await evaluateReleaseProductionApply(key, bound, { root: ROOT, pin });
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    assert.equal(allowed.details[RELEASE_PRODUCTION[key].allowed_key], true, key);
    const prechecked = await precheckReleaseProductionApply(key, bound, { root: ROOT, pin, consumedPath: consumedPath() });
    assert.equal(prechecked.ok, true, JSON.stringify(prechecked));
    const wrongLive = await evaluateReleaseProductionApply(key, { ...bound, live_definition_sha256: 'f'.repeat(64) }, { root: ROOT, pin });
    assert.equal(wrongLive.code, CODES.SQL_COLLISION, key);
    const wrongStaging = await evaluateReleaseProductionApply(key, { ...bound, staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } }, { root: ROOT, pin });
    assert.equal(wrongStaging.code, CODES.PRODUCTION_APPROVAL_REQUIRED, key);
    const executeFalse = await executeReleaseProductionApply(key, bound, { root: ROOT, pin: { ...pin, execute: false }, consumedPath: consumedPath(), connect: neverConnect });
    assert.equal(executeFalse.code, CODES.GUARD_APPLY_FORBIDDEN, key);
    const wrongPhrase = await executeReleaseProductionApply(key, { ...bound, authorization_phrase: 'APPLY' }, { root: ROOT, pin, consumedPath: consumedPath(), connect: neverConnect });
    assert.equal(wrongPhrase.code, CODES.PRODUCTION_APPROVAL_REQUIRED, key);
    // The committed (retired) pin, read from disk, refuses: its authorization is no longer an owner approval.
    const retired = await evaluateReleaseProductionApply(key, bound, { root: ROOT });
    assert.equal(retired.code, CODES.PRODUCTION_APPROVAL_REQUIRED, key);
    // The spent one_use_id is refused as a replay, even on the execute-authorized copy.
    const spentPath = consumedPath();
    fs.writeFileSync(spentPath, JSON.stringify({ consumed: [AUTHORIZED_APPLIED[key].one_use_id] }));
    const replay = await precheckReleaseProductionApply(key, { ...bound, one_use_id: AUTHORIZED_APPLIED[key].one_use_id }, { root: ROOT, pin, consumedPath: spentPath });
    assert.equal(replay.code, CODES.RECEIPT_REUSED, key);
  }
});

test('SQL 90\'s execute-authorized copy (before the record-and-retire change) allows only the manifest bound to it; the cheap prechecks pass without connecting', async () => {
  const pin = unlocked('sql90');
  const bound = manifest('sql90', pin);
  const allowed = await evaluateReleaseProductionApply('sql90', bound, { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details[RELEASE_PRODUCTION.sql90.allowed_key], true);
  const prechecked = await precheckReleaseProductionApply('sql90', bound, { root: ROOT, pin, consumedPath: consumedPath() });
  assert.equal(prechecked.ok, true, JSON.stringify(prechecked));
  const wrongLive = await evaluateReleaseProductionApply('sql90', { ...bound, live_definition_sha256: 'f'.repeat(64) }, { root: ROOT, pin });
  assert.equal(wrongLive.code, CODES.SQL_COLLISION);
  const wrongStaging = await evaluateReleaseProductionApply('sql90', { ...bound, staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } }, { root: ROOT, pin });
  assert.equal(wrongStaging.code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const executeFalse = await executeReleaseProductionApply('sql90', bound, { root: ROOT, pin: { ...pin, execute: false }, consumedPath: consumedPath(), connect: neverConnect });
  assert.equal(executeFalse.code, CODES.GUARD_APPLY_FORBIDDEN);
  const wrongPhrase = await executeReleaseProductionApply('sql90', { ...bound, authorization_phrase: 'APPLY' }, { root: ROOT, pin, consumedPath: consumedPath(), connect: neverConnect });
  assert.equal(wrongPhrase.code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // The committed (retired) pin, read from disk, refuses; the spent one_use_id is refused as a replay.
  const retired = await evaluateReleaseProductionApply('sql90', bound, { root: ROOT });
  assert.equal(retired.code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const spentPath = consumedPath();
  fs.writeFileSync(spentPath, JSON.stringify({ consumed: [SQL90_SQL101_APPLIED.sql90.one_use_id] }));
  const replay = await precheckReleaseProductionApply('sql90', { ...bound, one_use_id: SQL90_SQL101_APPLIED.sql90.one_use_id }, { root: ROOT, pin, consumedPath: spentPath });
  assert.equal(replay.code, CODES.RECEIPT_REUSED);
});

test('SQL 93\'s execute-authorized copy (before the record-and-retire change) allows only the manifest bound to it; the cheap prechecks pass without connecting', async () => {
  const pin = unlocked('sql93');
  const bound = manifest('sql93', pin);
  const allowed = await evaluateReleaseProductionApply('sql93', bound, { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details[RELEASE_PRODUCTION.sql93.allowed_key], true);
  const prechecked = await precheckReleaseProductionApply('sql93', bound, { root: ROOT, pin, consumedPath: consumedPath() });
  assert.equal(prechecked.ok, true, JSON.stringify(prechecked));
  const wrongLive = await evaluateReleaseProductionApply('sql93', { ...bound, live_definition_sha256: 'f'.repeat(64) }, { root: ROOT, pin });
  assert.equal(wrongLive.code, CODES.SQL_COLLISION);
  const wrongStaging = await evaluateReleaseProductionApply('sql93', { ...bound, staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } }, { root: ROOT, pin });
  assert.equal(wrongStaging.code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const executeFalse = await executeReleaseProductionApply('sql93', bound, { root: ROOT, pin: { ...pin, execute: false }, consumedPath: consumedPath(), connect: neverConnect });
  assert.equal(executeFalse.code, CODES.GUARD_APPLY_FORBIDDEN);
  const wrongPhrase = await executeReleaseProductionApply('sql93', { ...bound, authorization_phrase: 'APPLY' }, { root: ROOT, pin, consumedPath: consumedPath(), connect: neverConnect });
  assert.equal(wrongPhrase.code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // The committed (retired) pin, read from disk, refuses; the spent one_use_id is refused as a replay.
  const retired = await evaluateReleaseProductionApply('sql93', bound, { root: ROOT });
  assert.equal(retired.code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const spentPath = consumedPath();
  fs.writeFileSync(spentPath, JSON.stringify({ consumed: [SQL90_SQL101_APPLIED.sql93.one_use_id] }));
  const replay = await precheckReleaseProductionApply('sql93', { ...bound, one_use_id: SQL90_SQL101_APPLIED.sql93.one_use_id }, { root: ROOT, pin, consumedPath: spentPath });
  assert.equal(replay.code, CODES.RECEIPT_REUSED);
});

test('SQL 94\'s execute-authorized copy (before the record-and-retire change) allows only the manifest bound to it; the retired pin and the spent one_use_id refuse', async () => {
  const pin = unlocked('sql94');
  const bound = manifest('sql94', pin);
  const allowed = await evaluateReleaseProductionApply('sql94', bound, { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details[RELEASE_PRODUCTION.sql94.allowed_key], true);
  const prechecked = await precheckReleaseProductionApply('sql94', bound, { root: ROOT, pin, consumedPath: consumedPath() });
  assert.equal(prechecked.ok, true, JSON.stringify(prechecked));
  const wrongLive = await evaluateReleaseProductionApply('sql94', { ...bound, live_definition_sha256: 'f'.repeat(64) }, { root: ROOT, pin });
  assert.equal(wrongLive.code, CODES.SQL_COLLISION);
  const executeFalse = await executeReleaseProductionApply('sql94', bound, { root: ROOT, pin: { ...pin, execute: false }, consumedPath: consumedPath(), connect: neverConnect });
  assert.equal(executeFalse.code, CODES.GUARD_APPLY_FORBIDDEN);
  // The committed (retired) pin, read from disk, refuses; the spent one_use_id is refused as a replay.
  const retired = await evaluateReleaseProductionApply('sql94', bound, { root: ROOT });
  assert.equal(retired.code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const spentPath = consumedPath();
  fs.writeFileSync(spentPath, JSON.stringify({ consumed: [SQL90_SQL101_APPLIED.sql94.one_use_id] }));
  const replay = await precheckReleaseProductionApply('sql94', { ...bound, one_use_id: SQL90_SQL101_APPLIED.sql94.one_use_id }, { root: ROOT, pin, consumedPath: spentPath });
  assert.equal(replay.code, CODES.RECEIPT_REUSED);
});

test('SQL 102\'s execute-authorized copy (before the record-and-retire change) allows only the manifest bound to it; the retired pin and the spent one_use_id refuse', async () => {
  const pin = unlocked('sql102');
  const bound = manifest('sql102', pin);
  const allowed = await evaluateReleaseProductionApply('sql102', bound, { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details[RELEASE_PRODUCTION.sql102.allowed_key], true);
  const prechecked = await precheckReleaseProductionApply('sql102', bound, { root: ROOT, pin, consumedPath: consumedPath() });
  assert.equal(prechecked.ok, true, JSON.stringify(prechecked));
  const wrongLive = await evaluateReleaseProductionApply('sql102', { ...bound, live_definition_sha256: 'f'.repeat(64) }, { root: ROOT, pin });
  assert.equal(wrongLive.code, CODES.SQL_COLLISION);
  const executeFalse = await executeReleaseProductionApply('sql102', bound, { root: ROOT, pin: { ...pin, execute: false }, consumedPath: consumedPath(), connect: neverConnect });
  assert.equal(executeFalse.code, CODES.GUARD_APPLY_FORBIDDEN);
  // The committed (retired) pin, read from disk, refuses; the spent one_use_id is refused as a replay.
  const retired = await evaluateReleaseProductionApply('sql102', bound, { root: ROOT });
  assert.equal(retired.code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const spentPath = consumedPath();
  fs.writeFileSync(spentPath, JSON.stringify({ consumed: [SQL90_SQL101_APPLIED.sql102.one_use_id] }));
  const replay = await precheckReleaseProductionApply('sql102', { ...bound, one_use_id: SQL90_SQL101_APPLIED.sql102.one_use_id }, { root: ROOT, pin, consumedPath: spentPath });
  assert.equal(replay.code, CODES.RECEIPT_REUSED);
});

test('SQL 96\'s execute-authorized copy (before the record-and-retire change) allows only the manifest bound to it; the cheap prechecks pass without connecting', async () => {
  const pin = unlocked('sql96');
  const bound = manifest('sql96', pin);
  const allowed = await evaluateReleaseProductionApply('sql96', bound, { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details[RELEASE_PRODUCTION.sql96.allowed_key], true);
  const prechecked = await precheckReleaseProductionApply('sql96', bound, { root: ROOT, pin, consumedPath: consumedPath() });
  assert.equal(prechecked.ok, true, JSON.stringify(prechecked));
  const wrongLive = await evaluateReleaseProductionApply('sql96', { ...bound, live_definition_sha256: 'f'.repeat(64) }, { root: ROOT, pin });
  assert.equal(wrongLive.code, CODES.SQL_COLLISION);
  const wrongStaging = await evaluateReleaseProductionApply('sql96', { ...bound, staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } }, { root: ROOT, pin });
  assert.equal(wrongStaging.code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const executeFalse = await executeReleaseProductionApply('sql96', bound, { root: ROOT, pin: { ...pin, execute: false }, consumedPath: consumedPath(), connect: neverConnect });
  assert.equal(executeFalse.code, CODES.GUARD_APPLY_FORBIDDEN);
  const wrongPhrase = await executeReleaseProductionApply('sql96', { ...bound, authorization_phrase: 'APPLY' }, { root: ROOT, pin, consumedPath: consumedPath(), connect: neverConnect });
  assert.equal(wrongPhrase.code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // The committed (retired) pin, read from disk, refuses; the spent one_use_id is refused as a replay.
  const retired = await evaluateReleaseProductionApply('sql96', bound, { root: ROOT });
  assert.equal(retired.code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const spentPath = consumedPath();
  fs.writeFileSync(spentPath, JSON.stringify({ consumed: [SQL90_SQL101_APPLIED.sql96.one_use_id] }));
  const replay = await precheckReleaseProductionApply('sql96', { ...bound, one_use_id: SQL90_SQL101_APPLIED.sql96.one_use_id }, { root: ROOT, pin, consumedPath: spentPath });
  assert.equal(replay.code, CODES.RECEIPT_REUSED);
});

test('SQL 95\'s and SQL 97\'s execute-authorized copies (before their record-and-retire changes) allow only the manifest bound to them; the cheap prechecks pass without connecting; the retired pins refuse and their spent one_use_ids are replays', async () => {
  for (const key of Object.keys(SQL95_SQL97_PINNED)) {
    const retiredPin = APPLIED_RETIRED.includes(key);
    const pin = retiredPin ? unlocked(key, { authorization: 'Owner approved 2026-10-21 (test copy of the execute-authorized pin before its record-and-retire change)' }) : COMMITTED[key];
    const bound = manifest(key, pin);
    if (retiredPin) {
      // The committed (retired) pin, read from disk, refuses; the spent one_use_id is refused as a replay.
      const retired = await evaluateReleaseProductionApply(key, bound, { root: ROOT });
      assert.equal(retired.code, CODES.PRODUCTION_APPROVAL_REQUIRED, key);
      const spentPath = consumedPath();
      fs.writeFileSync(spentPath, JSON.stringify({ consumed: [SQL90_SQL101_APPLIED[key].one_use_id] }));
      const replay = await precheckReleaseProductionApply(key, { ...bound, one_use_id: SQL90_SQL101_APPLIED[key].one_use_id }, { root: ROOT, pin, consumedPath: spentPath });
      assert.equal(replay.code, CODES.RECEIPT_REUSED, key);
    }
    const allowed = await evaluateReleaseProductionApply(key, bound, { root: ROOT, pin });
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    assert.equal(allowed.details[RELEASE_PRODUCTION[key].allowed_key], true, key);
    const prechecked = await precheckReleaseProductionApply(key, bound, { root: ROOT, pin, consumedPath: consumedPath() });
    assert.equal(prechecked.ok, true, JSON.stringify(prechecked));
    const wrongLive = await evaluateReleaseProductionApply(key, { ...bound, live_definition_sha256: 'f'.repeat(64) }, { root: ROOT, pin });
    assert.equal(wrongLive.code, CODES.SQL_COLLISION, key);
    // The staging pre-state is not production's: a manifest built on it is refused.
    const stagingPre = STAGING[key].expected_live_definition_sha256;
    const onStagingPre = await evaluateReleaseProductionApply(key, { ...bound, live_definition_sha256: stagingPre, expected_live_definition_sha256: stagingPre }, { root: ROOT, pin });
    assert.equal(onStagingPre.ok, false, key);
    const wrongStaging = await evaluateReleaseProductionApply(key, { ...bound, staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } }, { root: ROOT, pin });
    assert.equal(wrongStaging.code, CODES.PRODUCTION_APPROVAL_REQUIRED, key);
    const executeFalse = await executeReleaseProductionApply(key, bound, { root: ROOT, pin: { ...pin, execute: false }, consumedPath: consumedPath(), connect: neverConnect });
    assert.equal(executeFalse.code, CODES.GUARD_APPLY_FORBIDDEN, key);
    const wrongPhrase = await executeReleaseProductionApply(key, { ...bound, authorization_phrase: 'APPLY' }, { root: ROOT, pin, consumedPath: consumedPath(), connect: neverConnect });
    assert.equal(wrongPhrase.code, CODES.PRODUCTION_APPROVAL_REQUIRED, key);
  }
});

test('CLI: credential flags and arbitrary SQL are refused; pending pins stop before the guard; no receipt is spent and nothing connects', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sql9097-cli-'));
  try {
    for (const key of RELEASE_SQL_KEYS) {
      for (const flag of ['--password=x', '--database-url=postgresql://u:p@h/d', '--host=h', '--user=u', '--secret-arn=x']) {
        const result = spawnSync(process.execPath, [CLIS[key], '--inspect', flag], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir } });
        assert.notEqual(result.status, 0, `${key} ${flag}`);
        assert.match(`${result.stdout}${result.stderr}`, /credential flags are refused/, flag);
        assert.doesNotMatch(`${result.stdout}${result.stderr}`, /secretsmanager|ECONNREFUSED/i, flag);
      }
      const committed = await runCli(key, ['--apply'], { input: manifest(key, { ...COMMITTED[key], expected_live_definition_sha256: PRE }), deps: { enforceScriptGuard: () => { throw new Error('guard-called'); } } });
      assert.equal(committed.spent, 0);
      // A pending pin has no pre-state (SQL_COLLISION); an applied, retired pin's authorization
      // is no longer an owner approval (PRODUCTION_APPROVAL_REQUIRED).
      assert.match(committed.out, APPLIED_RETIRED.includes(key) ? /PRODUCTION_APPROVAL_REQUIRED/ : /SQL_COLLISION/, key);
      assert.doesNotMatch(committed.out, /guard-called|should-not-connect/);
      const sqlText = await runCli(key, ['--apply'], { input: { ...manifest(key, authorized(key)), sql_text: 'DROP TABLE x' }, deps: { pin: authorized(key) } });
      assert.match(sqlText.out, /arbitrary SQL text is forbidden/);
      const emptyRoot = fs.mkdtempSync(path.join(dir, 'noreceipt-'));
      const noReceipt = await runCli(key, ['--apply'], {
        input: manifest(key, authorized(key)),
        deps: { pin: authorized(key), enforceScriptGuard: (spec) => refuseUnguardedDeploy(spec, { root: emptyRoot, env: { CHECKSOPS_DEPLOYMENT_GUARD_APPLY: '1' } }) },
      });
      assert.equal(noReceipt.spent, 0);
      assert.match(noReceipt.out, /DEPLOYMENT_GUARD_REQUIRED/);
      const noFlag = await runCli(key, ['--apply'], {
        env: {},
        input: manifest(key, authorized(key)),
        deps: { pin: authorized(key), enforceScriptGuard: () => ({ ok: true, details: { receipt: { owned_components: [COMMITTED[key].filename] } } }) },
      });
      assert.equal(noFlag.spent, 0);
      assert.match(noFlag.out, /GUARD_APPLY_FORBIDDEN/);
      const otherFile = await runCli(key, ['--apply'], {
        input: manifest(key, authorized(key)),
        deps: { pin: authorized(key), enforceScriptGuard: () => ({ ok: true, details: { receipt: { owned_components: ['aws/workflows/sql/89_check_intake_items_column_update.sql'] } } }) },
      });
      assert.equal(otherFile.spent, 0);
      assert.match(otherFile.out, /RECEIPT_MISMATCH/);
      const envBypass = await runCli(key, ['--apply'], {
        env: { CHECKSOPS_DEPLOYMENT_GUARD_APPLY: '1', CHECKSOPS_DEPLOYMENT_GUARD_BYPASS: '1', CHECKSOPS_SKIP_DEPLOYMENT_GUARD: '1' },
        input: manifest(key, authorized(key)),
        deps: { pin: authorized(key), enforceScriptGuard: (spec) => refuseUnguardedDeploy(spec, { root: emptyRoot, env: { CHECKSOPS_DEPLOYMENT_GUARD_APPLY: '1', CHECKSOPS_DEPLOYMENT_GUARD_BYPASS: '1' } }) },
      });
      assert.equal(envBypass.spent, 0);
      assert.match(envBypass.out, /DEPLOYMENT_GUARD_REQUIRED/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the real guard: a staging receipt cannot authorize production; a production receipt is spent once and a refusing DB rolls back', async () => {
  const NOW = Date.parse('2026-10-17T20:00:00.000Z');
  for (const key of RELEASE_SQL_KEYS) {
    const pin = authorized(key);
    const issue = (root, overrides) => {
      const input = manifest(key, pin);
      const spec = {
        workstream_id: input.workstream_id,
        branch: 'main',
        commit: COMMIT,
        operator: 'owner',
        target_environment: 'production',
        target_component: 'production-sql',
        deployment_type: 'sql-apply',
        owned_components: [pin.filename],
        preflight_live_fingerprint: input.preflight_live_fingerprint,
        ...overrides,
      };
      const lease = acquireLease(root, {
        workstream_id: spec.workstream_id, component: spec.target_component, environment: spec.target_environment, commit: spec.commit, operator: spec.operator,
      }, NOW);
      assert.equal(lease.ok, true, lease.message);
      spec.lease = lease.details.lease;
      const issued = issueReceipt(root, spec, { now: NOW, ttlMs: 15 * 60 * 1000 });
      assert.equal(issued.ok, true, issued.message);
      return { input, receipt: issued.details.receipt };
    };
    const guardWith = (root, receipt) => (spec) => refuseUnguardedDeploy({ ...spec, receipt_path: undefined, receipt }, { root, now: NOW + 1000, env: {} });
    const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), `${key}-staging-receipt-`));
    const prodRoot = fs.mkdtempSync(path.join(os.tmpdir(), `${key}-prod-receipt-`));
    try {
      const staging = issue(stagingRoot, { target_environment: 'staging', target_component: 'staging-sql' });
      const refused = await runCli(key, ['--apply'], { input: staging.input, deps: { pin, enforceScriptGuard: guardWith(stagingRoot, staging.receipt) } });
      assert.equal(refused.spent, 0);
      assert.match(refused.out, /RECEIPT_MISMATCH/);
      const prod = issue(prodRoot, {});
      const refusingDb = async () => ({ query: async () => { throw new Error('db-unavailable'); }, end: async () => {} });
      const valid = await runCli(key, ['--apply'], { input: prod.input, deps: { pin, enforceScriptGuard: guardWith(prodRoot, prod.receipt), connect: refusingDb } });
      assert.equal(valid.spent, 1);
      assert.match(valid.out, /rolled back/);
    } finally {
      fs.rmSync(stagingRoot, { recursive: true, force: true });
      fs.rmSync(prodRoot, { recursive: true, force: true });
    }
  }
});

async function withPg(t, prefix, port, fn) {
  const reason = pgSkipReason();
  if (reason) {
    t.skip(reason);
    return;
  }
  let pg;
  try {
    pg = (await import('pg')).default;
  } catch {
    t.skip('pg module is not installed');
    return;
  }
  const fx = await releaseFixture(pg, prefix, port);
  try {
    await fn(fx);
  } finally {
    await fx.close();
  }
}

test('PostgreSQL 16: inspect is read-only with no row data; authorized copies apply once each as checksops_admin in order; the superuser is refused; out-of-scope changes roll back', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql9097-prod-', 58700, async ({ admin, connectAs, applyPredecessors }) => {
  await applyPredecessors();
  const seen = [];
  const connectWith = (user) => async () => {
    const client = await connectAs(user);
    const query = client.query.bind(client);
    client.query = (sql, params) => { seen.push(String(sql)); return query(sql, params); };
    return client;
  };
  const connect = connectWith('checksops_admin');
  for (const key of ORDER) {
    seen.length = 0;
    const inspected = await inspectReleaseProduction(key, { connect, pin: LOCKED[key], root: ROOT });
    assert.equal(inspected.ok, true, JSON.stringify(inspected));
    const d = inspected.details;
    assert.equal(d.read_only, true);
    assert.equal(d.source_ok, true);
    assert.equal(d.pin_execute, false);
    assert.equal(d.apply_preconditions_met, false, 'no recorded pre-state');
    assert.deepEqual(d.precondition_failures, [], `${key}: ${JSON.stringify(d.release_sql_inspect)}`);
    assert.deepEqual(d.missing_dependencies, []);
    assert.equal(d.predecessors_applied, true);
    assert.equal(seen[0], 'BEGIN READ ONLY');
    assert.equal(seen.at(-1), 'ROLLBACK');
    assert.ok(seen.slice(1, -1).every((text) => READ_ONLY_STATEMENT_RE.test(text)), JSON.stringify(seen.filter((text) => !READ_ONLY_STATEMENT_RE.test(text))));
    assert.doesNotMatch(JSON.stringify(d), /Private|example\.invalid|checksopsadmin@|11111111-1111/, key);
    if (key === 'sql94') assert.deepEqual(d.counts, { rows_outside_sql94_rule: 0 });
    if (key === 'sql97') assert.deepEqual(d.release_sql_inspect.table_privileges[0].other_write_grants, []);

    const pin = authorized(key, d.live_definition_sha256);
    const asSuper = await executeReleaseProductionApply(key, manifest(key, pin), { root: ROOT, pin, connect: connectWith('ubuntu'), consumedPath: consumedPath() });
    assert.equal(asSuper.code, CODES.DEPLOYMENT_COLLISION, key);
    assert.ok(asSuper.details.failed.includes('login_is_pinned_admin'));

    if (key === 'sql92') {
      // A file that changes anything outside its scope rolls back, before COMMIT.
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sql92-prod-tampered-'));
      try {
        const tampered = `${fs.readFileSync(path.join(ROOT, pin.filename), 'utf8')}\nCREATE TABLE public.zz_unrelated (id int);\n`;
        fs.mkdirSync(path.join(tmp, path.dirname(pin.filename)), { recursive: true });
        fs.writeFileSync(path.join(tmp, pin.filename), tampered);
        const tamperedPin = { ...pin, source_sha256: sha(tampered) };
        // The committed staging pin binds the bytes, so the tool refuses before connecting ...
        assert.equal((await executeReleaseProductionApply(key, manifest(key, tamperedPin), { root: tmp, pin: tamperedPin, connect: neverConnect, consumedPath: consumedPath() })).code, CODES.SQL_COLLISION);
        // ... and the post-condition snapshot catches an out-of-scope change made inside the transaction.
        const sneaky = async () => {
          const client = await connectAs('checksops_admin');
          const query = client.query.bind(client);
          client.query = (sql, params) => (String(sql) === fs.readFileSync(path.join(ROOT, pin.filename), 'utf8')
            ? query(`${sql}\nCREATE TABLE public.zz_unrelated (id int);`, params)
            : query(sql, params));
          return client;
        };
        const rolledBack = await executeReleaseProductionApply(key, manifest(key, pin), { root: ROOT, pin, connect: sneaky, consumedPath: consumedPath() });
        assert.equal(rolledBack.code, CODES.UNRELATED_MUTATION, JSON.stringify(rolledBack));
        assert.deepEqual(rolledBack.details.unrelated_changed, ['relations', 'columns']);
        assert.equal((await admin.query("SELECT to_regclass('public.zz_unrelated') IS NULL AS gone")).rows[0].gone, true);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }

    const applied = await executeReleaseProductionApply(key, manifest(key, pin), { root: ROOT, pin, connect, consumedPath: consumedPath() });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.after_hash, pin.intended_replacement_sha256);
    assert.doesNotMatch(JSON.stringify(applied.details.receipt), /Private|example\.invalid|checksopsadmin@/);
    const after = await inspectReleaseProduction(key, { connect, pin, root: ROOT });
    assert.equal(after.details.already_applied, true, key);
    const replay = await executeReleaseProductionApply(key, manifest(key, pin), { root: ROOT, pin, connect, consumedPath: consumedPath() });
    assert.equal(replay.code, CODES.UNRELATED_MUTATION, key);
  }
}));
