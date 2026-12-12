// Report exports in the iOS/Android app (owner 2026-12-12: "make sure in the app that I can create
// PDF reports and Excel reports, because right now I cannot"). A web view ignores an <a download>
// click, so every report file goes through lib/saveFile.ts: a browser download on the website, and
// in the app a file in the cache folder handed to the share sheet (Save to Files, Mail, Print, Excel).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { saveFile, safeFileName, bytesToBase64, nativeFilePlugins, PDF_MIME, XLSX_MIME } from '../../src/lib/saveFile.ts';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function fakeApp({ shareError } = {}) {
  const calls = { writes: [], shares: [] };
  const win = {
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: {
        Filesystem: { writeFile: async (o) => { calls.writes.push(o); return { uri: `file:///cache/${o.path}` }; } },
        Share: { share: async (o) => { calls.shares.push(o); if (shareError) throw new Error(shareError); return {}; } },
      },
    },
  };
  return { win, calls };
}

test('in the app a report is written to the cache folder and handed to the share sheet', async () => {
  const { win, calls } = fakeApp();
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0xff, 0x00]);
  await saveFile(bytes, 'revenue-profit-q4.pdf', PDF_MIME, win);
  assert.deepEqual(calls.writes, [{
    path: 'exports/revenue-profit-q4.pdf',
    data: Buffer.from(bytes).toString('base64'),
    directory: 'CACHE',
    recursive: true,
  }]);
  assert.deepEqual(calls.shares, [{
    title: 'revenue-profit-q4.pdf',
    dialogTitle: 'revenue-profit-q4.pdf',
    files: ['file:///cache/exports/revenue-profit-q4.pdf'],
  }]);
});

test('text and Blob bodies are saved as their bytes', async () => {
  const { win, calls } = fakeApp();
  await saveFile('a,b\n1,"é"', 'x.csv', 'text/csv', win);
  await saveFile(new Blob([new Uint8Array([1, 2, 3])]), 'x.xlsx', XLSX_MIME, win);
  assert.equal(Buffer.from(calls.writes[0].data, 'base64').toString('utf8'), 'a,b\n1,"é"');
  assert.deepEqual([...Buffer.from(calls.writes[1].data, 'base64')], [1, 2, 3]);
});

test('closing the share sheet is not an error; any other failure reaches the caller', async () => {
  await saveFile('x', 'a.csv', 'text/csv', fakeApp({ shareError: 'Share canceled' }).win);
  await assert.rejects(saveFile('x', 'a.csv', 'text/csv', fakeApp({ shareError: 'boom' }).win), /boom/);
});

test('the website and an app without the plugins keep the browser download', () => {
  assert.equal(nativeFilePlugins({}), null);
  assert.equal(nativeFilePlugins(undefined), null);
  assert.equal(nativeFilePlugins({ Capacitor: { isNativePlatform: () => false, Plugins: fakeApp().win.Capacitor.Plugins } }), null);
  assert.equal(nativeFilePlugins({ Capacitor: { isNativePlatform: () => true, Plugins: {} } }), null);
  const src = read('src/lib/saveFile.ts');
  assert.match(src, /if \(!native\) \{\n\s+browserDownload\(body, filename, type\);\n\s+return;\n\s+\}/);
});

test('file names and base64', () => {
  assert.equal(safeFileName('a/b:c?.pdf'), 'a-b-c-.pdf');
  assert.equal(safeFileName('../x.pdf'), 'x.pdf');
  assert.equal(safeFileName(''), 'report');
  assert.equal(safeFileName('x'.repeat(300)).length, 120);
  const big = new Uint8Array(200_000).map((_, i) => i % 256);
  assert.equal(bytesToBase64(big), Buffer.from(big).toString('base64'));
  assert.equal(bytesToBase64(new Uint8Array()), '');
});

test('the app ships the Filesystem and Share plugins on iOS and Android', () => {
  const pkg = JSON.parse(read('mobile/package.json'));
  assert.equal(pkg.dependencies['@capacitor/filesystem'], '8.1.5');
  assert.equal(pkg.dependencies['@capacitor/share'], '8.0.3');
  const swift = read('mobile/ios/App/CapApp-SPM/Package.swift');
  for (const name of ['CapacitorFilesystem', 'CapacitorShare']) {
    assert.match(swift, new RegExp(`\\.product\\(name: "${name}", package: "${name}"\\)`));
  }
  assert.match(swift, /\.package\(name: "CapacitorFilesystem", path: "\.\.\/\.\.\/\.\.\/node_modules\/@capacitor\/filesystem"\)/);
  assert.match(swift, /\.package\(name: "CapacitorShare", path: "\.\.\/\.\.\/\.\.\/node_modules\/@capacitor\/share"\)/);
  const settings = read('mobile/android/capacitor.settings.gradle');
  const build = read('mobile/android/app/capacitor.build.gradle');
  for (const name of ['capacitor-filesystem', 'capacitor-share']) {
    assert.match(settings, new RegExp(`include ':${name}'`));
    assert.match(build, new RegExp(`implementation project\\(':${name}'\\)`));
  }
});

test('Manager reports and Payments financials save every report through saveFile', () => {
  assert.match(read('src/lib/depositedChecksExport.ts'), /export function downloadReportFile\(bytes: Uint8Array, filename: string, type: string\): Promise<void> \{\n\s+return saveFile\(bytes, filename, type\);/);
  const files = [
    'src/components/deposit-ops/DepositReports.tsx',
    'src/components/deposit-ops/DepositManagerWorkflows.tsx',
    'src/components/deposit-ops/BankDepositReconciliation.tsx',
    'src/components/ledger/RecipientReport.tsx',
    'src/components/ledger/RecipientDrilldownSheet.tsx',
    'src/components/ledger/RevenueSummary.tsx',
    'src/components/ledger/PaymentLedger.tsx',
    'src/components/ledger/TaxSummary.tsx',
    'src/components/checks/OutstandingClaimsPanel.tsx',
    'src/lib/financial/csv.ts',
    'src/utils/htmlToPdf.ts',
    'src/lib/depositedChecksExport.ts',
  ];
  for (const f of files) {
    const src = read(f);
    assert.doesNotMatch(src, /\.download\s*=/, `${f} still sets <a download>`);
    assert.doesNotMatch(src, /pdf\.save\(/, `${f} still calls pdf.save`);
    // An un-awaited report save would swallow an app failure instead of showing the error toast.
    if (!f.endsWith('depositedChecksExport.ts')) {
      assert.doesNotMatch(src, /(?<!await )\bdownloadReportFile\(/, `${f} does not await downloadReportFile`);
    }
  }
  // The Daily Deposit Log's Print button only on the website: window.print() does nothing in the app.
  assert.match(read('src/components/deposit-ops/DepositReports.tsx'), /\{!isNativeApp\(\) && \(\n\s+<Button size="sm" variant="outline" className="text-xs h-7" onClick=\{\(\) => window\.print\(\)\}>/);
});
