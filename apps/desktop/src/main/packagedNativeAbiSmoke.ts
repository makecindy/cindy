import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { openKeychain } from './desktopCredentialKey.js';
import { runNativeAbiProbe } from './localDb/nativeAbiProbe';
import { resolveDesktopSqliteVecExtPath } from './localDb/sqliteVecLoader';
import { traceNativeAbiSmoke } from './nativeAbiSmokeTrace.js';
import './scheduler-host/pre-run-hook.desktop.js';
import { executePreRunHook } from './scheduler-host/pre-run-hook.js';

export function isPackagedNativeAbiSmoke(): boolean {
  return app.isPackaged && process.argv.includes('--smoke-test') && process.argv.includes('--smoke-native-abi');
}

export async function runPackagedPosixHookSmoke(directory: string): Promise<void> {
  for (const mode of ['success', 'cancel'] as const) {
    const script = path.join(directory, `hook-${mode}.cjs`);
    const pidFile = path.join(directory, `descendant-${mode}.pid`);
    fs.writeFileSync(script, `
      const fs = require('node:fs');
      const child = require('node:child_process').spawn('/bin/sh', ['-c', 'echo $$ > "$1"; exec /bin/sleep 60', 'sh', ${JSON.stringify(pidFile)}], { stdio: 'ignore' });
      child.unref();
      const timer = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(pidFile)})) {
          clearInterval(timer);
          ${mode === 'success' ? "console.log('packaged-hook-ok'); process.exit(0);" : 'setInterval(() => {}, 1000);'}
        }
      }, 10);
    `, { mode: 0o600, flag: 'wx' });
    const controller = new AbortController();
    const timer = mode === 'cancel' ? setInterval(() => {
      if (fs.existsSync(pidFile)) {
        clearInterval(timer);
        controller.abort();
      }
    }, 10) : undefined;
    let result;
    try {
      result = await executePreRunHook({
        command: `cindy-node-script "${script}"`, cwd: directory, timeoutMs: 15_000, signal: controller.signal,
        stdinPayload: { event: 'schedule-pre-run', scheduleId: 'smoke', scheduleName: 'smoke', runId: 'smoke', firedAt: 1 },
      });
    } finally {
      clearInterval(timer);
    }
    assert.equal(result.status, mode === 'success' ? 'passed' : 'aborted', `Packaged hook failed: ${JSON.stringify(result)}`);
    assert.equal(result.decision, mode === 'success' ? 'run' : 'block');
    assert.equal(result.error, undefined, `Packaged hook cleanup failed: ${JSON.stringify(result)}`);
    if (mode === 'success') {
      assert.equal(result.exitCode, 0);
      assert.equal(result.stdout.trim(), 'packaged-hook-ok');
    } else {
      assert.equal(result.aborted, true);
      assert.equal(result.timedOut, false);
    }
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isSafeInteger(pid) && pid > 1, 'Invalid hook descendant PID');
    assert.throws(() => process.kill(pid, 0), (error: NodeJS.ErrnoException) => error.code === 'ESRCH', 'Hook descendant still exists');
  }
}

export async function runPackagedNativeAbiSmoke(): Promise<void> {
  let exitCode = 1;
  let resultFile: string | undefined;
  try {
    traceNativeAbiSmoke('app:smoke-entry');
    const profile = process.env.CINDY_NATIVE_ABI_SMOKE_DIR;
    assert.ok(profile && path.isAbsolute(profile), 'Missing isolated ABI smoke directory');
    const directory = fs.realpathSync(profile);
    assert.ok(path.dirname(directory) === fs.realpathSync(os.tmpdir()) && /^xdt-smoke-[A-Za-z0-9]+$/.test(path.basename(directory)),
      'ABI smoke requires a dedicated temporary directory');
    assert.ok(process.argv.includes('--user-data-dir=' + profile), 'ABI smoke profile does not match the launcher');
    app.setPath('userData', directory);
    resultFile = path.join(directory, 'desktop-native-abi-result.json');
    if (process.platform === 'darwin') openKeychain();
    const temporary = fs.mkdtempSync(path.join(directory, 'probe-'));
    traceNativeAbiSmoke('app:native-abi:start');
    let nativeAbi;
    try {
      nativeAbi = await runNativeAbiProbe({
        require: createRequire(import.meta.url),
        sqliteVec: resolveDesktopSqliteVecExtPath(true),
        temporary,
        trace: traceNativeAbiSmoke,
      });
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
      traceNativeAbiSmoke('app:native-abi:cleanup:done');
    }
    if (process.platform === 'linux' || process.platform === 'darwin') {
      traceNativeAbiSmoke('app:posix-hook:start');
      await runPackagedPosixHookSmoke(directory);
      traceNativeAbiSmoke('app:posix-hook:done');
    }
    traceNativeAbiSmoke('app:result-write:start');
    fs.writeFileSync(resultFile, JSON.stringify({ ok: true, native_abi: nativeAbi }), { mode: 0o600, flag: 'wx' });
    traceNativeAbiSmoke('app:result-write:done');
    exitCode = 0;
  } catch (error) {
    traceNativeAbiSmoke('app:smoke:error');
    const message = error instanceof Error ? error.message : String(error);
    if (resultFile) fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: message }), { mode: 0o600, flag: 'wx' });
    else process.stderr.write(message + '\n');
  } finally {
    traceNativeAbiSmoke('app:exit:start');
    app.exit(exitCode);
  }
}
