import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const mainDir = path.resolve(__dirname, '..');
const localRequire = createRequire(__filename);

interface ExitReceipt {
  exitCalls: number[];
  reached: Array<{ name: string; afterExit: boolean }>;
  dialogMessages: string[];
  acquiredBusinessDirs: string[];
  setPathCalls: Array<{ key: string; dir: string; appReady: boolean }>;
}

describe('Desktop startup stops where it aborts', () => {
  let root: string;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'cindy-startup-exit-')));
  });

  afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  function runExitReturning(scenario: string, env: Record<string, string> = {}) {
    const appData = realpathSync(mkdtempSync(path.join(root, 'case-')));
    const profile = path.join(appData, 'CindyGlobal');
    mkdirSync(path.join(appData, 'CindyHost', '.profile-handover-global'), { recursive: true });
    mkdirSync(profile, { recursive: true });
    const receipt = path.join(appData, 'receipt.json');
    const exitReceipt = path.join(appData, 'exit-receipt.json');
    const child = spawnSync(process.execPath, [
      '--require', localRequire.resolve('tsx/cjs'),
      path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, receipt, scenario,
    ], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CINDY_HOST_API: '',
        CINDY_HOST_INSTANCE: '',
        XDT_USER_DATA_DIR: '',
        STARTUP_EXIT_RETURNS: '1',
        STARTUP_EXIT_RECEIPT: exitReceipt,
        ...env,
      },
      timeout: 30_000,
    });
    if (child.error) throw child.error;
    return { child, result: JSON.parse(readFileSync(exitReceipt, 'utf8')) as ExitReceipt };
  }

  it('does not continue into the ordinary startup after handing over to the coordinator', () => {
    const { child, result } = runExitReturning('gpu-linux-mid-cutover-coordinate');
    expect(child.status, child.stderr).toBe(0);
    expect(result.exitCalls).toEqual([0]);
    expect(result.reached).toEqual([]);
    expect(result.acquiredBusinessDirs).toEqual([]);
    expect(child.stderr).not.toContain('fatal');
  }, 40_000);

  it('does not continue into the ordinary startup after the user dismisses the startup error box', () => {
    const { child, result } = runExitReturning('gpu-linux-mid-cutover-offline', {
      CINDY_TEST_EXTRA_ARGV: JSON.stringify(['--profile-handover-result=OFFLINE']),
    });
    expect(child.status, child.stderr).toBe(0);
    expect(result.exitCalls).toEqual([1]);
    expect(result.dialogMessages).toHaveLength(1);
    expect(result.reached).toEqual([]);
    expect(result.acquiredBusinessDirs).toEqual([]);
    expect(child.stderr).not.toContain('fatal');
  }, 40_000);

  it('does not continue into the ordinary startup after the profile is refused because another writer owns it', () => {
    const { child, result } = runExitReturning('gpu-unmanaged', { CINDY_TEST_REJECT_PROFILE: '1' });
    expect(child.status, child.stderr).toBe(0);
    expect(result.exitCalls).toEqual([1]);
    expect(result.dialogMessages).toHaveLength(1);
    expect(result.reached.filter(item => item.afterExit)).toEqual([]);
    expect(result.reached.map(item => item.name)).not.toContain('compile-cache');
    expect(child.stderr).not.toContain('fatal');
  }, 40_000);

  it('reaches the ordinary startup when nothing aborts', () => {
    const { result } = runExitReturning('gpu-unmanaged');
    expect(result.reached.map(item => item.name)).toContain('compile-cache');
    expect(result.reached.every(item => !item.afterExit)).toBe(true);
  }, 40_000);

  it('moves Electron out of the profile before it can become ready while switching without an adopted profile', () => {
    const { child, result } = runExitReturning('gpu-managed-coordinate');
    expect(child.status, child.stderr).toBe(0);
    expect(result.exitCalls).toEqual([0]);
    expect(result.reached).toEqual([]);
    const userData = result.setPathCalls.filter(call => call.key === 'userData');
    expect(userData).toHaveLength(1);
    expect(path.basename(userData[0]!.dir)).toContain('cindy-pre-ready-park-');
    expect(userData[0]!.appReady).toBe(false);
    expect(result.setPathCalls.map(call => call.key).sort()).toEqual(['crashDumps', 'sessionData', 'userData']);
  }, 40_000);
});
