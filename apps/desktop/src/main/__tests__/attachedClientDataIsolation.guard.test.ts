import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('attached client data isolation source contracts', () => {
  const mainDir = fileURLToPath(new URL('..', import.meta.url));
  const indexSrc = readFileSync(path.join(mainDir, 'index.ts'), 'utf8').replace(/\r\n/g, '\n');
  const bootstrapSrc = readFileSync(path.join(mainDir, 'bootstrap-electron.ts'), 'utf8').replace(/\r\n/g, '\n');
  const lifecycleSrc = readFileSync(path.join(mainDir, 'lifecycle.ts'), 'utf8').replace(/\r\n/g, '\n');

  it('isolates adopted client paths and resolves GPU policy synchronously before async handover', () => {
    const preAwaitDirectIdx = indexSrc.indexOf('const directAdoptedBeforeAwait = app.isPackaged && !instanceConfig && isHostProfileAdopted(source);');
    const preAwaitAdoptedIdx = indexSrc.indexOf('const sameDirAdoptedBeforeAwait = sameDirCutoverCandidate && directAdoptedBeforeAwait;');
    const preAwaitApplyIdx = indexSrc.indexOf('applyAttachedClientElectronPaths(app, attachedClientData)', preAwaitAdoptedIdx);
    const earlyGpuIdx = indexSrc.indexOf('earlyGpuPolicy = configureGpu(', preAwaitApplyIdx);
    const enterManagedIdx = indexSrc.indexOf('const route = await enterManagedDesktop(');
    const coordIdx = indexSrc.indexOf("if (route === 'coordinate') exit(0);");
    const attachIdx = indexSrc.indexOf('await attachAdoptedDesktop(');
    const postAwaitCatchIdx = indexSrc.indexOf('} catch (error) {', attachIdx);
    const readyFailClosedIdx = indexSrc.indexOf("if (verifiedClientData && app.isReady()) throw recoveryFailure('DIRECTORY');", attachIdx);
    const adoptionMismatchIdx = indexSrc.indexOf("} else if (attachedClientData) {\n      throw new AdmissionError('HANDOVER_UNVERIFIED');", attachIdx);
    const versionStartupIdx = indexSrc.indexOf('prepareCindyVersionStartup(acquireStartupProfile);');
    const postVersionReapplyIdx = indexSrc.indexOf(
      "if (attachedClientData && app.getPath('userData') === attachedClientData.profileDir) {\n    applyAttachedClientElectronPaths(app, attachedClientData);\n  }",
      versionStartupIdx,
    );
    const loggerIdx = indexSrc.indexOf('initLogger({');
    const configureUserDataIdx = indexSrc.indexOf('configureUserDataDir(currentBusinessUserDataDir());');
    const compileIdx = indexSrc.indexOf('startMainCompileCache({');

    expect(preAwaitDirectIdx).toBeGreaterThan(-1);
    expect(preAwaitAdoptedIdx).toBeGreaterThan(preAwaitDirectIdx);
    expect(preAwaitApplyIdx).toBeGreaterThan(preAwaitAdoptedIdx);
    expect(earlyGpuIdx).toBeGreaterThan(preAwaitApplyIdx);
    expect(enterManagedIdx).toBeGreaterThan(earlyGpuIdx);
    expect(coordIdx).toBeGreaterThan(enterManagedIdx);
    expect(attachIdx).toBeGreaterThan(coordIdx);
    expect(readyFailClosedIdx).toBeGreaterThan(attachIdx);
    expect(adoptionMismatchIdx).toBeGreaterThan(readyFailClosedIdx);
    expect(adoptionMismatchIdx).toBeLessThan(postAwaitCatchIdx);
    expect(indexSrc.slice(enterManagedIdx, postAwaitCatchIdx)).not.toContain('configureGpu(');
    expect(postVersionReapplyIdx).toBeGreaterThan(versionStartupIdx);
    expect(loggerIdx).toBeGreaterThan(postVersionReapplyIdx);
    expect(configureUserDataIdx).toBeGreaterThan(loggerIdx);
    expect(compileIdx).toBeGreaterThan(configureUserDataIdx);
    expect(indexSrc).toContain('forbiddenProfileDir: attachedClientData.profileDir');
  });

  it('wires scoped single-instance lock, business profile reads, and hostClientMode subagent quit guards', () => {
    expect(bootstrapSrc).toContain('acquireScopedSingleInstanceLock({');
    expect(bootstrapSrc).toContain("resolveBusinessUserDataDir(app.getPath('userData'))");
    expect(bootstrapSrc).toContain('if (!hostClientMode) {\n  void clearStalePiSubagentLaunchFence(');
    expect(bootstrapSrc).toContain("onQuit(\n  'pi-subagent-runners',\n  async () => {\n    if (hostClientMode) return;");
    expect(bootstrapSrc).toContain("onQuit(\n  'pi-subagent-final-sweep',\n  async () => {\n    if (hostClientMode) return;");
    expect(lifecycleSrc).toContain('flushAttachedClientStorageSafely({');
    expect(lifecycleSrc).toContain('isIsolatedClientWriteTarget(targetUserDataDir)');
  });
});
