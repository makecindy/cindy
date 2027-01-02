import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const localRequire = createRequire(import.meta.url);
const fixture = path.join(repoRoot, 'apps/desktop/src/main/__tests__/devKeychainStartup.fixture.cjs');
const entry = path.join(repoRoot, 'apps/desktop/src/main/index.ts');

function resolveRealElectronBinary(): string | null {
  try {
    const candidate = localRequire('electron') as string;
    if (typeof candidate === 'string' && fs.existsSync(candidate)) return candidate;
  } catch {
  }
  return null;
}

const electronBinary = resolveRealElectronBinary();
const requireRealElectron = process.env.CINDY_REQUIRE_REAL_ELECTRON === '1';

function snapshotDirectoryTree(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  if (!fs.existsSync(root)) return entries;
  function visit(dir: string) {
    for (const item of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, item.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (item.isDirectory()) {
        entries[`${rel}/`] = 'dir';
        visit(full);
      } else if (item.isSymbolicLink()) {
        entries[rel] = `link:${fs.readlinkSync(full)}`;
      } else {
        const bytes = fs.readFileSync(full);
        entries[rel] = `${bytes.length}:${createHash('sha256').update(bytes).digest('hex')}`;
      }
    }
  }
  visit(root);
  return entries;
}

function changedEntries(before: Record<string, string>, after: Record<string, string>) {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...names].sort().filter(name => before[name] !== after[name]).map(name => ({
    name,
    before: before[name] ?? null,
    after: after[name] ?? null,
  }));
}

interface Receipt {
  exitCalls: number[];
  reached: Array<{ name: string; afterExit: boolean }>;
  dialogMessages: string[];
}

async function runStartup(
  t: test.TestContext,
  scenario: string,
  env: Record<string, string> = {},
): Promise<{ before: Record<string, string>; after: Record<string, string>; receipt: Receipt; stderr: string }> {
  assert.ok(electronBinary, 'real Electron binary is required');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-exit-fallthrough-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'appData', 'CindyGlobal');
  fs.mkdirSync(path.join(profile, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(root, 'appData', 'CindyHost', '.profile-handover-global'), { recursive: true });
  fs.writeFileSync(path.join(profile, 'logs', 'previous.log'), 'previous run\n');
  fs.writeFileSync(path.join(profile, 'handover.json'), '{"started":false}\n');
  const wrapper = path.join(root, 'main.cjs');
  const slowFs = process.env.CINDY_TEST_SLOW_FS === '1';
  fs.writeFileSync(wrapper, [
    `require(${JSON.stringify(localRequire.resolve('tsx/cjs'))});`,
    ...(slowFs ? [
      `require(${JSON.stringify(path.join(repoRoot, 'apps/host/src/loaders/test-slow-fs.ts'))});`,
      `process.on('exit', () => { const state = globalThis[Symbol.for('cindy.testSlowFs')]; require('node:fs').appendFileSync(process.env.CINDY_TEST_SLOW_FS_REPORT || require('node:os').devNull, 'SLOWFS electron seed=' + state?.seed + ' draws=' + (state?.first.length ?? 0) + ' positive=' + (state?.first.filter(delay => delay > 0).length ?? 0) + '\\n'); });`,
    ] : []),
    `require(${JSON.stringify(fixture)});`,
  ].join('\n'));
  const receiptFile = path.join(root, 'exit-receipt.json');
  const args = [wrapper, entry, profile, path.join(root, 'receipt.json'), scenario, '--use-mock-keychain'];
  if (process.platform === 'linux') args.push('--no-sandbox');
  const before = snapshotDirectoryTree(profile);
  const stderr = await new Promise<string>((resolve, reject) => {
    const child = spawn(electronBinary!, args, {
      env: {
        ...process.env,
        CINDY_HOST_API: '',
        CINDY_HOST_INSTANCE: '',
        XDT_USER_DATA_DIR: '',
        STARTUP_EXIT_RECEIPT: receiptFile,
        STARTUP_SETTLE_MS: '6000',
        ...env,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 60_000,
      killSignal: 'SIGKILL',
    });
    let output = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { output += chunk; });
    child.once('error', reject);
    child.once('exit', () => { resolve(output); });
  });
  const after = snapshotDirectoryTree(profile);
  const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8')) as Receipt;
  return { before, after, receipt, stderr };
}

const skip = !electronBinary && !requireRealElectron ? 'real Electron binary is not installed' : false;

const coordinateScenario = process.platform === 'linux' ? 'gpu-linux-mid-cutover-coordinate' : 'gpu-managed-coordinate';

test('real Electron: handing over to the coordinator leaves the profile directory untouched', { skip }, async (t) => {
  const { before, after, receipt, stderr } = await runStartup(t, coordinateScenario);
  assert.deepEqual(receipt.exitCalls, [0], stderr);
  assert.deepEqual(receipt.reached, [], stderr);
  assert.deepEqual(changedEntries(before, after), []);
});

test('real Electron: the dismissed startup error box does not continue into the ordinary startup', { skip }, async (t) => {
  const { before, after, receipt, stderr } = await runStartup(t, 'gpu-linux-mid-cutover-offline', {
    CINDY_TEST_EXTRA_ARGV: JSON.stringify(['--profile-handover-result=OFFLINE']),
  });
  assert.deepEqual(receipt.exitCalls, [1], stderr);
  assert.deepEqual(receipt.reached, [], stderr);
  assert.equal(receipt.dialogMessages.length, 1);
  assert.deepEqual(changedEntries(before, after).filter(item => /^(logs\/(?!previous)|\.dev-instances|diagnostics)/.test(item.name)), []);
});

test('real Electron: a refused profile does not continue into the ordinary startup', { skip: skip || (process.platform === 'win32' && 'the direct-open refusal only exists on macOS and Linux') }, async (t) => {
  const { receipt, stderr } = await runStartup(t, 'gpu-unmanaged', { CINDY_TEST_REJECT_PROFILE: '1' });
  assert.deepEqual(receipt.exitCalls, [1], stderr);
  assert.deepEqual(receipt.reached.filter(item => item.afterExit), [], stderr);
  assert.equal(receipt.reached.some(item => item.name === 'compile-cache'), false, stderr);
});

test('real Electron: becoming ready before the coordinator route still leaves the profile directory untouched', { skip }, async (t) => {
  const { before, after, receipt, stderr } = await runStartup(t, coordinateScenario, { CINDY_TEST_READY_BEFORE_ROUTE: '1' });
  assert.deepEqual(receipt.exitCalls, [0], stderr);
  assert.deepEqual(receipt.reached, [], stderr);
  assert.deepEqual(changedEntries(before, after), []);
});
