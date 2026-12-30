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

export function isPackagedNativeAbiSmoke(): boolean {
  return app.isPackaged && process.argv.includes('--smoke-test') && process.argv.includes('--smoke-native-abi');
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
