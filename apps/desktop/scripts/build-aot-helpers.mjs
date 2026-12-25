import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DESKTOP_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SHARED_DIR = path.join(DESKTOP_ROOT, 'src', 'main', 'aot-helpers');
const OUTPUT_DIR = path.join(DESKTOP_ROOT, 'resources', 'tools', 'aot');
const EXTENSION = process.platform === 'win32' ? '.exe' : '';

const HELPERS = [
  { name: 'directory-probe', entry: 'src/main/session-import/importDirectoryProcess.ts' },
  { name: 'docs-output-writer', entry: 'src/main/doc-tools/docsOutputWriterUtilityProcess.ts' },
  { name: 'customization-scan', entry: 'src/main/skillhub/customizationScanProcess.ts' },
  { name: 'spreadsheet-preview', entry: 'src/main/spreadsheetPreviewUtilityProcess.ts' },
  { name: 'beta-probe', entry: 'src/main/localDb/betaProbeProcess.ts' },
  { name: 'review-pdf', entry: 'src/main/reviewer/reviewPdfUtilityProcess.ts' },
  { name: 'forge-icon-conversion', entry: 'src/main/mcp-integrations/forgeIconConversionProcess.ts' },
];

function findBun() {
  const candidates = [
    process.env.BUN_BIN,
    'bun',
    path.join(os.homedir(), '.bun', 'bin', process.platform === 'win32' ? 'bun.exe' : 'bun'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (!probe.error && probe.status === 0) return { path: candidate, version: probe.stdout.trim() };
  }
  return null;
}

function sharedSourcesMtime() {
  let newest = 0;
  for (const name of readdirSync(SHARED_DIR)) {
    if (!name.endsWith('.ts')) continue;
    newest = Math.max(newest, statSync(path.join(SHARED_DIR, name)).mtimeMs);
  }
  return newest;
}

const force = process.argv.includes('--force');
const onlyArg = process.argv.find((arg) => arg.startsWith('--only='));
const only = onlyArg ? new Set(onlyArg.slice('--only='.length).split(',').map((name) => name.trim()).filter(Boolean)) : null;
const selected = HELPERS.filter((helper) => !only || only.has(helper.name));

const bun = findBun();
if (!bun) {
  console.warn('[aot-helpers] bun not found; skipping experimental AOT helpers');
  process.exit(0);
}

mkdirSync(OUTPUT_DIR, { recursive: true });
const sharedMtime = sharedSourcesMtime();
let built = 0;
let skippedFresh = 0;
const failed = [];

for (const helper of selected) {
  const entry = path.join(DESKTOP_ROOT, helper.entry);
  const output = path.join(OUTPUT_DIR, `${helper.name}${EXTENSION}`);
  const sourceMtime = Math.max(statSync(entry).mtimeMs, sharedMtime);
  if (!force && existsSync(output) && statSync(output).mtimeMs >= sourceMtime) {
    skippedFresh += 1;
    continue;
  }
  const build = spawnSync(bun.path, ['build', entry, '--compile', '--aot', '--outfile', output], {
    cwd: DESKTOP_ROOT,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (build.error || build.status !== 0) {
    failed.push(helper.name);
    console.warn(`[aot-helpers] skipped ${helper.name}; bun ${bun.version} could not build it`);
    continue;
  }
  if (process.platform !== 'win32') chmodSync(output, 0o755);
  const sizeMb = (statSync(output).size / 1024 / 1024).toFixed(1);
  console.log(`[aot-helpers] built ${helper.name} (${sizeMb} MB)`);
  built += 1;
}

if (skippedFresh > 0) console.log(`[aot-helpers] ${skippedFresh} helper(s) already up to date`);
if (failed.length > 0) console.warn(`[aot-helpers] failed helpers: ${failed.join(', ')}`);
console.log(`[aot-helpers] bun ${bun.version}: built ${built}, fresh ${skippedFresh}, failed ${failed.length}`);
