import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('attached client data isolation source contracts', () => {
  const mainDir = fileURLToPath(new URL('..', import.meta.url));
  const indexSrc = readFileSync(path.join(mainDir, 'index.ts'), 'utf8').replace(/\r\n/g, '\n');
  const bootstrapSrc = readFileSync(path.join(mainDir, 'bootstrap-electron.ts'), 'utf8').replace(/\r\n/g, '\n');
  const lifecycleSrc = readFileSync(path.join(mainDir, 'lifecycle.ts'), 'utf8').replace(/\r\n/g, '\n');

  it('binds pre-ready attached isolation before await, exits window 1 on coordinate, and guards post-ready relaunch before bootstrap', () => {
    const preReadyBindIdx = indexSrc.indexOf('const earlyBound = bindPreReadyAttachedClient({');
    const enterManagedIdx = indexSrc.indexOf('await enterManagedDesktop(');
    const coordIdx = indexSrc.indexOf("if (route === 'coordinate') abort(0);");
    const attachIdx = indexSrc.indexOf('await attachAdoptedDesktop(');
    const verifyPrepareIdx = indexSrc.indexOf('const verifiedLayout = prepareAttachedClientDataDir(attachedInput);');
    const relaunchGuardIdx = indexSrc.indexOf('if (preReadyRelaunch.relaunched)');
    const loggerIdx = indexSrc.indexOf('initLogger({');
    const configureUserDataIdx = indexSrc.indexOf('configureUserDataDir(businessUserDataDir);');
    const applyFallbackIdx = indexSrc.lastIndexOf('applyAttachedClientElectronPaths(app, attachedClientData)');
    const compileIdx = indexSrc.indexOf('startMainCompileCache({');

    expect(preReadyBindIdx).toBeGreaterThan(-1);
    expect(enterManagedIdx).toBeGreaterThan(preReadyBindIdx);
    expect(coordIdx).toBeGreaterThan(enterManagedIdx);
    expect(attachIdx).toBeGreaterThan(coordIdx);
    expect(verifyPrepareIdx).toBeGreaterThan(attachIdx);
    expect(relaunchGuardIdx).toBeGreaterThan(verifyPrepareIdx);
    expect(loggerIdx).toBeGreaterThan(relaunchGuardIdx);
    expect(configureUserDataIdx).toBeGreaterThan(loggerIdx);
    expect(applyFallbackIdx).toBeGreaterThan(configureUserDataIdx);
    expect(compileIdx).toBeGreaterThan(applyFallbackIdx);
    expect(indexSrc).toContain("const businessUserDataDir = attachedClientData ? businessProfileDir : app.getPath('userData');");
    expect(indexSrc).toContain('forbiddenProfileDir: attachedClientData.profileDir');
  });

  it('renames unattended window data only in the start-up gate, after the verified service lock is held', () => {
    expect(indexSrc).not.toContain('renameClientDataAfterLock');
    expect(bootstrapSrc).toContain('const serviceLockScopeDir = authenticatedClientSingleton(realUserDataDirForLock, process.env);\nconst lockScopeDirForLock = serviceLockScopeDir ?? (');
    expect(bootstrapSrc).toContain([
      '  restartAfterLock: () => {',
      '    if (!renameClientDataAfterLock(getActiveAttachedClientData(), serviceLockScopeDir !== undefined)) return false;',
      '    app.relaunch({ args: buildPreReadyRelaunchArgs(process.argv.slice(1)) });',
      '    app.exit(0);',
      '    return true;',
      '  },',
    ].join('\n'));
  });

  it('leaves the remote desktop service to Host while the window is attached', () => {
    const starts = bootstrapSrc.split('startDesktopStandby({').length - 1;
    expect(starts).toBe(1);
    expect(bootstrapSrc).toContain('if (!hostClientMode && app.isPackaged && !getInstanceConfig()) {\n    await consumeDesktopStop(');
    const consumeIdx = bootstrapSrc.indexOf('await consumeDesktopStop(');
    expect(bootstrapSrc.slice(consumeIdx, consumeIdx + 220)).toContain('.catch(');
    expect(bootstrapSrc.slice(consumeIdx, consumeIdx + 220)).toContain('setRemoteDesktopStopGuard(() => hasPendingDesktopStop(');
    const guardIdx = bootstrapSrc.indexOf('} else if (!hostClientMode && app.isPackaged && !getInstanceConfig() && !process.env.CINDY_USER_DATA_DIR &&');
    expect(guardIdx).toBeGreaterThan(-1);
    expect(bootstrapSrc.indexOf('startDesktopStandby({')).toBeGreaterThan(guardIdx);
  });

  it('wires scoped single-instance lock, business profile reads, and hostClientMode subagent quit guards', () => {
    expect(bootstrapSrc).toContain('acquireScopedSingleInstanceLock({');
    expect(bootstrapSrc).toContain("resolveBusinessUserDataDir(app.getPath('userData'))");
    expect(bootstrapSrc).toContain("profileDir: () => resolveAttachedServiceProfile(app.getPath('userData'))");
    expect(bootstrapSrc).not.toContain("profileDir: () => app.getPath('userData')");
    expect(bootstrapSrc).toContain('if (!hostClientMode) {\n  void clearStalePiSubagentLaunchFence(');
    expect(bootstrapSrc).toContain("onQuit(\n  'pi-subagent-runners',\n  async () => {\n    if (hostClientMode) return;");
    expect(bootstrapSrc).toContain("onQuit(\n  'pi-subagent-final-sweep',\n  async () => {\n    if (hostClientMode) return;");
    expect(lifecycleSrc).toContain('flushAttachedClientStorageSafely({');
    expect(lifecycleSrc).toContain('isIsolatedClientWriteTarget(targetUserDataDir)');
  });
});
