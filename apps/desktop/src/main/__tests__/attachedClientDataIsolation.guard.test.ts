import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('attached client data isolation source contracts', () => {
  const mainDir = fileURLToPath(new URL('..', import.meta.url));
  const indexSrc = readFileSync(path.join(mainDir, 'index.ts'), 'utf8').replace(/\r\n/g, '\n');
  const bootstrapSrc = readFileSync(path.join(mainDir, 'bootstrap-electron.ts'), 'utf8').replace(/\r\n/g, '\n');
  const lifecycleSrc = readFileSync(path.join(mainDir, 'lifecycle.ts'), 'utf8').replace(/\r\n/g, '\n');

  it('exits window 1 on coordinate before preparing or applying attached client data isolation', () => {
    const coordIdx = indexSrc.indexOf("if (route === 'coordinate') exit(0);");
    const attachIdx = indexSrc.indexOf('await attachAdoptedDesktop(');
    const prepareIdx = indexSrc.indexOf('prepareAttachedClientDataDir(');
    const loggerIdx = indexSrc.indexOf('initLogger({');
    const configureUserDataIdx = indexSrc.indexOf("configureUserDataDir(app.getPath('userData'));");
    const applyIdx = indexSrc.indexOf('applyAttachedClientElectronPaths(app, attachedClientData)');
    const compileIdx = indexSrc.indexOf('startMainCompileCache({');

    expect(coordIdx).toBeGreaterThan(-1);
    expect(attachIdx).toBeGreaterThan(coordIdx);
    expect(prepareIdx).toBeGreaterThan(attachIdx);
    expect(loggerIdx).toBeGreaterThan(prepareIdx);
    expect(configureUserDataIdx).toBeGreaterThan(loggerIdx);
    expect(applyIdx).toBeGreaterThan(configureUserDataIdx);
    expect(compileIdx).toBeGreaterThan(applyIdx);
    expect(indexSrc).toContain('forbiddenProfileDir: attachedClientData.profileDir');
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
