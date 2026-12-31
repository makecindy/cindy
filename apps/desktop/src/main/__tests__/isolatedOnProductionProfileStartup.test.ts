import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('isolated-on-production-profile startup refuse', () => {
  const indexSource = readFileSync(resolve(process.cwd(), 'src/main/index.ts'), 'utf8').replace(
    /\r\n/g,
    '\n',
  );

  it('checks the version launch and resolved writer profile before Desktop starts its services', () => {
    const entry = indexSource.slice(indexSource.indexOf('function acquireStartupProfile('), indexSource.indexOf('  initLogger({'));
    expect(entry).toContain("if (desktopRuntimeKind(process.env) !== 'embedded' || occupied.has(directory)) return;");
    const acquire = entry.slice(0, entry.indexOf('prepareCindyVersionStartup(acquireStartupProfile)'));
    expect(acquire).toMatch(/enterLegacyWriter\(directory, admission\.record\)[\s\S]+?if \(!\(error instanceof AdmissionError\)\) throw error;[\s\S]+?admission\.reject\(error\);[\s\S]+?const message = recoveryMessage\(error, t\);/);
    expect(acquire.replace(/\s+/g, ' ')).toContain([
      'const message = recoveryMessage(error, t);',
      'stderr.write(`[cindy] ${message}\\n`);',
      "dialog.showErrorBox('Cindy', message);",
      'abort(1);',
    ].join(' '));
    expect(acquire).not.toContain('error.message');
    expect(entry).toMatch(/prepareCindyVersionStartup\(acquireStartupProfile\)[\s\S]+?acquireStartupProfile\(devFlags\.userDataDirOverride \?\? app\.getPath\('userData'\)\)/);
  });

  it('main process fail-closes before applying userData or isolated deviceId', () => {
    const refuseIdx = indexSource.indexOf('if (devFlags.isolatedOnProductionProfile)');
    const setPathIdx = indexSource.indexOf("app.setPath('userData', devFlags.userDataDirOverride)");
    const deviceIdx = indexSource.indexOf('if (devFlags.needsIsolatedDeviceId)');
    expect(refuseIdx).toBeGreaterThan(-1);
    expect(setPathIdx).toBeGreaterThan(refuseIdx);
    expect(deviceIdx).toBeGreaterThan(refuseIdx);
    expect(indexSource).toContain("appDataDir: app.getPath('appData')");
    expect(indexSource).toContain("isolated: devFlags.profileKind === 'isolated-sandbox'");
    expect(indexSource).toContain('isolationIntent: devFlags.isolated');
    expect(indexSource).toContain('profileKind: devFlags.profileKind');
  });
});
