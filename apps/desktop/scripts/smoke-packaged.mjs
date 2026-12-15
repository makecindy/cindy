#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packagedDesktopLayout } from './ci/package-lib.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DESKTOP_ROOT = path.resolve(__dirname, '..');

const PACKAGED_APP_NAME = 'Cindy';

function parseArgs() {
  const args = process.argv.slice(2);
  /** @type {Record<string, string>} */
  const out = {};
  for (const a of args) {
    const m = a.match(/^--([^=]+)=(.*)$/);
    if (m) out[m[1]] = m[2];
  }
  const platform = out.platform || process.platform;
  const arch = out.arch || process.arch;
  const outDir = out['out-dir'] || null;
  const appName = out['app-name'] || PACKAGED_APP_NAME;
  const pluginStorage = args.includes('--plugin-storage');
  const nativeAbiOut = out['native-abi-out'] ? path.resolve(out['native-abi-out']) : null;
  return { platform, arch, outDir, appName, pluginStorage, nativeAbiOut };
}

const { platform, arch, outDir, appName, pluginStorage, nativeAbiOut } = parseArgs();

if (pluginStorage && nativeAbiOut) {
  console.error('[smoke] ERROR: plugin storage and native ABI are separate smoke modes');
  process.exit(1);
}
if (!['win32', 'darwin', 'linux'].includes(platform)) {
  console.error(`[smoke] ERROR: unsupported --platform=${platform}`);
  process.exit(1);
}
if (!['x64', 'arm64'].includes(arch)) {
  console.error(`[smoke] ERROR: unsupported --arch=${arch}`);
  process.exit(1);
}

console.log(`[smoke] platform=${platform} arch=${arch}`);

const baseDir = outDir
  ? path.resolve(outDir)
  : path.join(DESKTOP_ROOT, 'out', `${appName}-${platform}-${arch}`);
const exePath = path.join(baseDir, ...packagedDesktopLayout(platform, appName).executable.split('/'));
if (!fs.statSync(exePath, { throwIfNoEntry: false })?.isFile()) {
  console.error(`[smoke] ERROR: packaged Desktop executable not found: ${exePath}`);
  console.error(`[smoke]        run 'pnpm --filter ./apps/desktop package' first, or pass --out-dir=<path>`);
  process.exit(1);
}
console.log(`[smoke] exe: ${exePath}`);

if (platform === 'darwin' && arch === 'x64') {
  let isPhysicalArm64 = false;
  try {
    isPhysicalArm64 = execSync('sysctl -in hw.optional.arm64', { encoding: 'utf-8' }).trim() === '1';
  } catch { }

  if (isPhysicalArm64) {
    try {
      fs.accessSync(exePath, fs.constants.X_OK);
      const archInfo = execFileSync('lipo', ['-archs', exePath], { encoding: 'utf-8' }).trim();
      if (!archInfo.includes('x86_64')) {
        console.error(`[smoke] FAIL: expected x86_64 binary but got: ${archInfo}`);
        process.exit(1);
      }
      console.log(`[smoke] SKIP: x64 Electron launch on arm64 host (binary verified: ${archInfo})`);
      console.log('✅ smoke test skipped (packaged x86_64 binary verified)');
      process.exit(0);
    } catch (err) {
      console.error(`[smoke] FAIL: binary verification failed: ${err.message}`);
      process.exit(1);
    }
  }
}

const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-smoke-'));
console.log(`[smoke] userData: ${tmpUserData}`);

function cleanupUserData() {
  try {
    fs.rmSync(tmpUserData, { recursive: true, force: true });
  } catch (err) {
    console.warn(`[smoke] WARN: cleanup ${tmpUserData} failed: ${err instanceof Error ? err.message : err}`);
  }
}

const SMOKE_USER = '__smoke_test__';
const TIMEOUT_MS = 60_000;
const traceFile = nativeAbiOut && process.env.CINDY_NATIVE_ABI_SMOKE_TRACE;

function traceLaunch(stage) {
  if (traceFile && path.isAbsolute(traceFile)) fs.appendFileSync(traceFile, `${new Date().toISOString()} ${stage}\n`);
}

const child = spawn(
  exePath,
  [
    '--smoke-test',
    `--smoke-user=${SMOKE_USER}`,
    ...(pluginStorage ? ['--smoke-plugin-storage'] : []),
    ...(nativeAbiOut ? ['--smoke-native-abi'] : []),
    ...(nativeAbiOut && platform === 'darwin' ? ['--use-mock-keychain'] : []),
    `--user-data-dir=${tmpUserData}`,
  ],
  {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ...(nativeAbiOut ? { CINDY_NATIVE_ABI_SMOKE_DIR: tmpUserData } : {}),
      ELECTRON_DISABLE_SANDBOX: '1',
    },
  },
);
child.once('spawn', () => traceLaunch('smoke:child-spawned'));

let stdoutBuf = '';
let stderrBuf = '';

child.stdout.on('data', (chunk) => {
  stdoutBuf += chunk.toString();
});
child.stderr.on('data', (chunk) => {
  stderrBuf += chunk.toString();
});

const timeoutHandle = setTimeout(() => {
  traceLaunch('smoke:timeout');
  console.error(`[smoke] ERROR: timeout after ${TIMEOUT_MS}ms, killing process`);
  try { child.kill('SIGKILL'); } catch { }
}, TIMEOUT_MS);

child.on('exit', (code, signal) => {
  clearTimeout(timeoutHandle);
  traceLaunch('smoke:child-exited');
  const exitLabel = signal ? `signal=${signal}` : `code=${code}`;
  console.log(`[smoke] child exited: ${exitLabel}`);

  if (stderrBuf.trim()) {
    console.log('[smoke] --- stderr ---');
    console.log(stderrBuf.trim());
    console.log('[smoke] ---');
  }
  if (stdoutBuf.trim()) {
    console.log('[smoke] --- stdout ---');
    console.log(stdoutBuf.trim());
    console.log('[smoke] ---');
  }

  const resultFile = path.join(tmpUserData, 'desktop-native-abi-result.json');
  const jsonLine = nativeAbiOut
    ? (fs.existsSync(resultFile) ? fs.readFileSync(resultFile, 'utf8') : null)
    : (extractJsonLine(stdoutBuf) || extractJsonLine(stderrBuf));
  if (!jsonLine) {
    console.error(nativeAbiOut ? '[smoke] FAIL: native_abi result missing' : '[smoke] FAIL: no JSON result line found in stdout/stderr');
    cleanupUserData();
    process.exit(1);
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonLine);
  } catch (err) {
    console.error(`[smoke] FAIL: JSON parse error: ${err instanceof Error ? err.message : err}`);
    console.error(`[smoke]       line: ${jsonLine}`);
    cleanupUserData();
    process.exit(1);
  }

  if (parsed.ok !== true) {
    console.error(`[smoke] FAIL: main reported ok=false, error=${parsed.error || '(none)'}`);
    cleanupUserData();
    process.exit(1);
  }
  if (nativeAbiOut) {
    if (code !== 0 || !parsed.native_abi || typeof parsed.native_abi !== 'object') {
      console.error('[smoke] FAIL: native_abi result missing or child failed');
      cleanupUserData();
      process.exit(1);
    }
    fs.writeFileSync(nativeAbiOut, JSON.stringify(parsed.native_abi, null, 2) + '\n');
    traceLaunch('smoke:report-written');
    console.log('✅ smoke test passed: native_abi=recorded');
    cleanupUserData();
    process.exit(0);
  }
  if (typeof parsed.schema_version !== 'number' || parsed.schema_version < 0) {
    console.error(`[smoke] FAIL: schema_version invalid: ${parsed.schema_version}`);
    cleanupUserData();
    process.exit(1);
  }
  const t = parsed.tables || {};
  for (const key of ['sessions', 'messages', 'migration_meta']) {
    const v = t[key];
    if (typeof v !== 'number' || v < 0) {
      console.error(`[smoke] FAIL: tables.${key} invalid: ${v}`);
      cleanupUserData();
      process.exit(1);
    }
  }
  if (pluginStorage) {
    const storage = parsed.plugin_storage || {};
    if (storage.ownerGhostFound !== true) {
      console.error('[smoke] FAIL: owner Plugin was not found after signed-out startup recovery');
      cleanupUserData();
      process.exit(1);
    }
    if (storage.ledgerInstalledAfterEmptySnapshot !== true) {
      console.error('[smoke] FAIL: passive empty snapshot changed installed ledger state');
      cleanupUserData();
      process.exit(1);
    }
    if (storage.optOutAfterEmptySnapshot !== false) {
      console.error('[smoke] FAIL: passive empty snapshot wrote a default-install opt-out');
      cleanupUserData();
      process.exit(1);
    }
  }
  if (code !== 0) {
    console.error(`[smoke] FAIL: child exit code ${code} (expected 0)`);
    cleanupUserData();
    process.exit(1);
  }
  console.log(
    `✅ smoke test passed: schema_version=${parsed.schema_version}, ` +
      `sessions=${t.sessions}, messages=${t.messages}, migration_meta=${t.migration_meta}` +
      (pluginStorage ? ', plugin_storage=passed' : ''),
  );
  cleanupUserData();
  process.exit(0);
});

child.on('error', (err) => {
  clearTimeout(timeoutHandle);
  console.error(`[smoke] FAIL: spawn error: ${err.message}`);
  cleanupUserData();
  process.exit(1);
});

/**
 * 从混合输出中挑出最后一行以 `{` 开头 `}` 结尾的 JSON 行。
 * @param {string} buf
 * @returns {string | null}
 */
function extractJsonLine(buf) {
  const lines = buf.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.startsWith('{') && line.endsWith('}')) {
      return line;
    }
  }
  return null;
}
