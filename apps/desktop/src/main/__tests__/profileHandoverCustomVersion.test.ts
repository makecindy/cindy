import { randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { retireDesktopTransports } from '../host-cutover-launch.js';
import { linuxCutoverPaths, publishLinuxRetirement } from '../linuxCutoverBinding.js';
import {
  DISABLED_HOSTLESS_EXECUTABLE_SUFFIX,
  disableHostlessCustomVersions,
  inspectCustomVersionHandoverState,
  listDisabledCustomVersionExecutables,
  prepareCustomVersionForHandover,
  prepareCustomVersionForHandoverWithRollback,
} from '../profileHandoverCustomVersion.js';
import {
  enterManagedDesktop,
  hasManagedRetirement,
  managedRoute,
  pendingManagedRetirement,
  requestManagedRetirement,
} from '../profileHandoverLauncher.js';

const readableKey = { read: () => Buffer.alloc(16, 7), readOrCreate: async () => Buffer.alloc(16, 7) };
const tempDirs: string[] = [];
const bootId = (platform: NodeJS.Platform) =>
  platform === 'win32' ? `win32:v2:${randomUUID()}` : `${platform}:${randomUUID()}`;

function createTempDir(prefix: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function createFixture(platform: NodeJS.Platform) {
  const root = createTempDir(`cindy-custom-handover-${platform}-`);
  const appData = join(root, 'appData');
  mkdirSync(appData, { recursive: true, mode: 0o700 });
  const paths = linuxCutoverPaths(appData, 'global');
  mkdirSync(paths.source, { recursive: true, mode: 0o700 });
  mkdirSync(join(paths.source, '.dev-instances'), { recursive: true, mode: 0o700 });
  const install = {
    platform,
    version: '1.0.0',
    region: 'global' as const,
    appData,
    source: paths.source,
  };
  return { root, appData, paths, source: paths.source, target: paths.target, install };
}

function createBundle(install: ReturnType<typeof createFixture>['install'], root: string) {
  const resources = join(root, 'bundle', 'Resources');
  const hostBin = join(resources, 'cindy-host', 'bin');
  mkdirSync(hostBin, { recursive: true, mode: 0o700 });
  writeFileSync(join(hostBin, install.platform === 'win32' ? 'node.exe' : 'node'), 'node');
  writeFileSync(join(hostBin, 'host.mjs'), 'export {};');
  writeFileSync(
    join(resources, 'cindy-host', 'release.json'),
    JSON.stringify({
      version: install.version,
      platform: install.platform,
      arch: process.arch,
      region: install.region,
    }),
  );
  const desktop = join(
    root,
    'bundle',
    install.platform === 'darwin' ? 'MacOS/Cindy' : install.platform === 'win32' ? 'Cindy.exe' : 'Cindy',
  );
  mkdirSync(join(desktop, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(desktop, 'desktop-binary');
  return { resources, desktop };
}

function seedCustomBundle(source: string, versionId: string) {
  const versionDir = join(source, 'cindy-versions', 'versions', versionId);
  const frameworks = join(versionDir, 'runtime', 'Cindy.app', 'Contents', 'Frameworks');
  mkdirSync(join(frameworks, 'A'), { recursive: true, mode: 0o700 });
  writeFileSync(join(frameworks, 'A', 'FrameworkBin'), 'data');
  if (process.platform !== 'win32') {
    symlinkSync('A', join(frameworks, 'Current'));
  }
  writeFileSync(join(versionDir, 'version.json'), JSON.stringify({ id: versionId }) + '\n');
  writeFileSync(join(source, 'cindy-versions', 'original.json'), '{"protocol":1}\n');
  return { versionDir, frameworks };
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('custom version handover routing and preparation', () => {
  it.each(['darwin', 'win32', 'linux'] as const)(
    'allows selected custom version to enter retire, resets selected.json before handover receipt, and preserves version files (%s)',
    async platform => {
      const f = createFixture(platform);
      const versionId = randomUUID();
      const seeded = seedCustomBundle(f.source, versionId);
      writeFileSync(join(f.source, 'cindy-versions', 'selected.json'), JSON.stringify({ id: versionId }) + '\n');

      expect(inspectCustomVersionHandoverState(f.source, platform)).toBe('reset-selection');
      expect(await managedRoute(f.install)).toBe('retire');
      expect(existsSync(join(f.source, 'handover-reboot.sqlite'))).toBe(false);
      expect(existsSync(f.paths.receipt)).toBe(false);

      expect(prepareCustomVersionForHandover(f.source, platform)).toBe(true);
      expect(JSON.parse(readFileSync(join(f.source, 'cindy-versions', 'selected.json'), 'utf8'))).toEqual({
        id: 'original',
      });
      expect(inspectCustomVersionHandoverState(f.source, platform)).toBe('allow');
      expect(existsSync(join(seeded.versionDir, 'version.json'))).toBe(true);
      expect(existsSync(join(seeded.frameworks, 'A', 'FrameworkBin'))).toBe(true);
      if (process.platform !== 'win32') {
        expect(readlinkSync(join(seeded.frameworks, 'Current'))).toBe('A');
      }
      expect(readFileSync(join(f.source, 'cindy-versions', 'original.json'), 'utf8')).toBe('{"protocol":1}\n');
    },
  );

  it('allows old versions directory with no selected.json and resets selected.json pointing to a missing version', async () => {
    const oldOnly = createFixture('darwin');
    const oldId = randomUUID();
    seedCustomBundle(oldOnly.source, oldId);
    expect(inspectCustomVersionHandoverState(oldOnly.source, 'darwin')).toBe('allow');
    expect(await managedRoute(oldOnly.install)).toBe('retire');
    expect(prepareCustomVersionForHandover(oldOnly.source, 'darwin')).toBe(true);
    expect(existsSync(join(oldOnly.source, 'cindy-versions', 'selected.json'))).toBe(false);

    const missing = createFixture('darwin');
    mkdirSync(join(missing.source, 'cindy-versions'), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(missing.source, 'cindy-versions', 'selected.json'),
      JSON.stringify({ id: randomUUID() }) + '\n',
    );
    expect(inspectCustomVersionHandoverState(missing.source, 'darwin')).toBe('reset-selection');
    expect(await managedRoute(missing.install)).toBe('retire');
    expect(prepareCustomVersionForHandover(missing.source, 'darwin')).toBe(true);
    expect(JSON.parse(readFileSync(join(missing.source, 'cindy-versions', 'selected.json'), 'utf8'))).toEqual({
      id: 'original',
    });
  });

  it('defers handover without writing any receipt when a version switch or custom version process is active, and resumes once finished', async () => {
    const f = createFixture('darwin');
    const launchId = randomUUID();
    const customId = randomUUID();
    mkdirSync(join(f.source, 'cindy-versions', 'launches'), { recursive: true, mode: 0o700 });
    writeFileSync(join(f.source, 'cindy-versions', 'selected.json'), JSON.stringify({ id: customId }) + '\n');
    writeFileSync(
      join(f.source, 'cindy-versions', 'pending.json'),
      JSON.stringify({ id: launchId, pid: process.pid }) + '\n',
    );
    writeFileSync(
      join(f.source, 'cindy-versions', 'launches', `${launchId}.json`),
      JSON.stringify({ id: launchId, state: 'starting', parentPid: process.pid }) + '\n',
    );

    expect(inspectCustomVersionHandoverState(f.source, 'darwin')).toBe('defer');
    expect(await managedRoute(f.install)).toBe('legacy');
    expect(prepareCustomVersionForHandover(f.source, 'darwin')).toBe(false);
    expect(existsSync(join(f.source, 'handover-reboot.sqlite'))).toBe(false);
    expect(JSON.parse(readFileSync(join(f.source, 'cindy-versions', 'selected.json'), 'utf8'))).toEqual({
      id: customId,
    });

    writeFileSync(
      join(f.source, 'cindy-versions', 'launches', `${launchId}.json`),
      JSON.stringify({ id: launchId, state: 'ready', parentPid: process.pid }) + '\n',
    );
    expect(inspectCustomVersionHandoverState(f.source, 'darwin')).toBe('reset-selection');
    expect(await managedRoute(f.install)).toBe('retire');

    writeFileSync(
      join(f.source, 'cindy-versions', 'launches', `${launchId}.json`),
      JSON.stringify({ id: launchId, state: 'pending', helperPid: 424242 }) + '\n',
    );
    expect(
      inspectCustomVersionHandoverState(f.source, 'darwin', { isPidAlive: pid => pid === 424242 }),
    ).toBe('defer');
    expect(
      inspectCustomVersionHandoverState(f.source, 'darwin', { isPidAlive: () => false }),
    ).toBe('reset-selection');

    rmSync(join(f.source, 'cindy-versions', 'pending.json'));
    rmSync(join(f.source, 'cindy-versions', 'launches', `${launchId}.json`));
    writeFileSync(
      join(f.source, 'cindy-versions', 'active.json'),
      JSON.stringify({ id: customId, pid: 515151, scope: 'profile' }) + '\n',
    );
    expect(
      inspectCustomVersionHandoverState(f.source, 'darwin', { isPidAlive: pid => pid === 515151, currentPid: 100 }),
    ).toBe('defer');
    expect(
      inspectCustomVersionHandoverState(f.source, 'darwin', { isPidAlive: () => false, currentPid: 100 }),
    ).toBe('reset-selection');
  });

  it('aborts armed managed retirement before writing a receipt if a version switch starts mid-session, and resets selected.json right before retirement when clear', async () => {
    const f = createFixture(process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin');
    const { resources, desktop } = createBundle(f.install, f.root);
    const customId = randomUUID();
    seedCustomBundle(f.source, customId);
    writeFileSync(join(f.source, 'cindy-versions', 'selected.json'), JSON.stringify({ id: customId }) + '\n');

    const savedExecPath = process.execPath;
    Object.defineProperty(process, 'execPath', { value: desktop, configurable: true, writable: true });
    try {
      expect(await enterManagedDesktop(f.install, resources, async () => () => {}, undefined, undefined, readableKey)).toBe('retire');
      expect(hasManagedRetirement()).toBe(true);

      const launchId = randomUUID();
      writeFileSync(
        join(f.source, 'cindy-versions', 'pending.json'),
        JSON.stringify({ id: launchId, pid: process.pid }) + '\n',
      );
      expect(requestManagedRetirement({ dataOwnerId: 'owner-1', generation: 1 })).toBe(false);
      expect(hasManagedRetirement()).toBe(false);

      rmSync(join(f.source, 'cindy-versions', 'pending.json'));
      expect(await enterManagedDesktop(f.install, resources, async () => () => {}, undefined, undefined, readableKey)).toBe('retire');
      expect(requestManagedRetirement({ dataOwnerId: 'owner-1', generation: 1 })).toBe(true);

      const proceed = pendingManagedRetirement(f.source, { dataOwnerId: 'owner-1', generation: 1 });
      expect(typeof proceed).toBe('function');
      expect(JSON.parse(readFileSync(join(f.source, 'cindy-versions', 'selected.json'), 'utf8'))).toEqual({
        id: 'original',
      });

      writeFileSync(
        join(f.source, 'cindy-versions', 'pending.json'),
        JSON.stringify({ id: launchId, pid: process.pid }) + '\n',
      );
      expect(pendingManagedRetirement(f.source, { dataOwnerId: 'owner-1', generation: 1 })).toBeUndefined();
      expect(hasManagedRetirement()).toBe(false);
    } finally {
      Object.defineProperty(process, 'execPath', { value: savedExecPath, configurable: true, writable: true });
    }
  });

  it('routes existing mid-handover receipt straight to coordinate after power cut', async () => {
    if (process.platform !== 'linux') {
      const platform = process.platform === 'win32' ? 'win32' : 'darwin';
      const f = createFixture(platform);
      const customId = randomUUID();
      seedCustomBundle(f.source, customId);
      writeFileSync(join(f.source, 'cindy-versions', 'selected.json'), '{"id":"original"}\n');
      await retireDesktopTransports(
        f.source,
        () => ({ dataOwnerId: 'owner-mac', generation: 1 }),
        () => true,
        async () => {},
        undefined,
        true,
      );
      expect(await managedRoute(f.install)).toBe('coordinate');
    }

    if (process.platform === 'linux') {
      const lin = createFixture('linux');
      const customId = randomUUID();
      seedCustomBundle(lin.source, customId);
      writeFileSync(join(lin.source, 'cindy-versions', 'selected.json'), '{"id":"original"}\n');
      publishLinuxRetirement(lin.paths, lin.source, bootId('linux'), 'owner-lin', 1);
      expect(await managedRoute(lin.install)).toBe('coordinate');
    }
  });

  it('refuses structurally tampered cindy-versions before writing any handover receipt', {
    skip: process.platform === 'win32',
  }, async () => {
    const tamperedCases: Array<(source: string) => void> = [
      source => {
        const outside = createTempDir('cindy-outside-root-');
        symlinkSync(outside, join(source, 'cindy-versions'));
      },
      source => {
        mkdirSync(join(source, 'cindy-versions'), { recursive: true, mode: 0o700 });
        const decoy = join(source, 'decoy-pending.json');
        writeFileSync(decoy, '{}');
        linkSync(decoy, join(source, 'cindy-versions', 'pending.json'));
      },
      source => {
        mkdirSync(join(source, 'cindy-versions'), { recursive: true, mode: 0o700 });
        const decoy = join(source, 'decoy-selected.json');
        writeFileSync(decoy, '{"id":"original"}\n');
        linkSync(decoy, join(source, 'cindy-versions', 'selected.json'));
      },
      source => {
        const outside = createTempDir('cindy-outside-versions-');
        mkdirSync(join(source, 'cindy-versions'), { recursive: true, mode: 0o700 });
        symlinkSync(outside, join(source, 'cindy-versions', 'versions'));
      },
      source => {
        const outside = createTempDir('cindy-outside-runtime-');
        const versionDir = join(source, 'cindy-versions', 'versions', randomUUID());
        mkdirSync(versionDir, { recursive: true, mode: 0o700 });
        symlinkSync(outside, join(versionDir, 'runtime'));
      },
      source => {
        const outside = createTempDir('cindy-outside-launches-');
        mkdirSync(join(source, 'cindy-versions'), { recursive: true, mode: 0o700 });
        symlinkSync(outside, join(source, 'cindy-versions', 'launches'));
      },
    ];

    for (const tamper of tamperedCases) {
      const f = createFixture('darwin');
      tamper(f.source);
      expect(inspectCustomVersionHandoverState(f.source, 'darwin')).toBe('refuse');
      expect(await managedRoute(f.install)).toBe('legacy');
      expect(prepareCustomVersionForHandover(f.source, 'darwin')).toBe(false);
      expect(existsSync(join(f.source, 'handover-reboot.sqlite'))).toBe(false);
    }
  });

  it('ignores disappearing launches directory or entries without throwing during startup inspection', async () => {
    const f = createFixture('darwin');
    const launchesDir = join(f.source, 'cindy-versions', 'launches');
    mkdirSync(launchesDir, { recursive: true, mode: 0o700 });
    const launchFile = join(launchesDir, `${randomUUID()}.json`);
    writeFileSync(launchFile, JSON.stringify({ state: 'ready', parentPid: 1 }) + '\n');

    rmSync(launchesDir, { recursive: true, force: true });
    expect(inspectCustomVersionHandoverState(f.source, 'darwin')).toBe('allow');
    expect(await managedRoute(f.install)).toBe('retire');
  });

  it('restores original selected.json when post-write recheck becomes defer, when directory sync fails, or when retirement aborts before writing a receipt', async () => {
    const customId = randomUUID();
    const originalSelected = JSON.stringify({ id: customId }) + '\n';

    const deferFixture = createFixture('darwin');
    seedCustomBundle(deferFixture.source, customId);
    const deferSelectedPath = join(deferFixture.source, 'cindy-versions', 'selected.json');
    writeFileSync(deferSelectedPath, originalSelected);
    const deferResult = prepareCustomVersionForHandoverWithRollback(deferFixture.source, 'darwin', {
      onAfterSelectedWrite: () => {
        writeFileSync(
          join(deferFixture.source, 'cindy-versions', 'pending.json'),
          JSON.stringify({ id: randomUUID(), pid: process.pid }) + '\n',
        );
      },
    });
    expect(deferResult.ready).toBe(false);
    expect(readFileSync(deferSelectedPath, 'utf8')).toBe(originalSelected);

    const syncFailFixture = createFixture('darwin');
    seedCustomBundle(syncFailFixture.source, customId);
    const syncSelectedPath = join(syncFailFixture.source, 'cindy-versions', 'selected.json');
    writeFileSync(syncSelectedPath, originalSelected);
    let syncCalls = 0;
    const syncFailResult = prepareCustomVersionForHandoverWithRollback(syncFailFixture.source, 'darwin', {
      syncDirectory: () => {
        syncCalls += 1;
        if (syncCalls === 1) throw new Error('EIO');
      },
    });
    expect(syncFailResult.ready).toBe(false);
    expect(readFileSync(syncSelectedPath, 'utf8')).toBe(originalSelected);

    const abortFixture = createFixture(process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin');
    const { resources, desktop } = createBundle(abortFixture.install, abortFixture.root);
    const seeded = seedCustomBundle(abortFixture.source, customId);
    const mainExec = join(seeded.versionDir, 'runtime', 'Cindy.app', 'Contents', 'MacOS', 'Cindy');
    mkdirSync(join(mainExec, '..'), { recursive: true, mode: 0o700 });
    writeFileSync(mainExec, 'old-binary');
    const abortSelectedPath = join(abortFixture.source, 'cindy-versions', 'selected.json');
    writeFileSync(abortSelectedPath, originalSelected);

    const savedExecPath = process.execPath;
    Object.defineProperty(process, 'execPath', { value: desktop, configurable: true, writable: true });
    try {
      expect(await enterManagedDesktop(abortFixture.install, resources, async () => () => {}, undefined, undefined, readableKey)).toBe('retire');
      expect(requestManagedRetirement({ dataOwnerId: 'owner-abort', generation: 1 })).toBe(true);
      const proceed = pendingManagedRetirement(abortFixture.source, { dataOwnerId: 'owner-abort', generation: 1 });
      expect(proceed).toBeDefined();
      expect(JSON.parse(readFileSync(abortSelectedPath, 'utf8'))).toEqual({ id: 'original' });
      proceed?.restoreCustomVersionSelection();
      expect(readFileSync(abortSelectedPath, 'utf8')).toBe(originalSelected);
      expect(existsSync(mainExec)).toBe(true);
      expect(existsSync(mainExec + DISABLED_HOSTLESS_EXECUTABLE_SUFFIX)).toBe(false);
    } finally {
      Object.defineProperty(process, 'execPath', { value: savedExecPath, configurable: true, writable: true });
    }
  });

  it('disables only Host-less custom version executables across platforms, preserves Host-bundled versions and other files, stays idempotent, and retries after rename failure', () => {
    const f = createFixture('darwin');
    const oldMacId = randomUUID();
    const withHostId = randomUUID();
    const retryId = randomUUID();

    const oldApp = join(f.source, 'cindy-versions', 'versions', oldMacId, 'runtime', 'Cindy.app');
    const oldExec = join(oldApp, 'Contents', 'MacOS', 'Cindy');
    const oldFrameworks = join(oldApp, 'Contents', 'Frameworks');
    mkdirSync(join(oldExec, '..'), { recursive: true, mode: 0o700 });
    mkdirSync(join(oldApp, 'Contents', 'Resources'), { recursive: true, mode: 0o700 });
    mkdirSync(join(oldFrameworks, 'A'), { recursive: true, mode: 0o700 });
    writeFileSync(oldExec, 'old-mac-binary');
    writeFileSync(join(oldApp, 'Contents', 'Resources', 'app.asar'), 'old-asar');
    if (process.platform !== 'win32') symlinkSync('A', join(oldFrameworks, 'Current'));
    writeFileSync(
      join(f.source, 'cindy-versions', 'versions', oldMacId, 'version.json'),
      JSON.stringify({
        id: oldMacId,
        executable: 'runtime/Cindy.app/Contents/MacOS/Cindy',
        resources: 'runtime/Cindy.app/Contents/Resources',
      }) + '\n',
    );

    const hostApp = join(f.source, 'cindy-versions', 'versions', withHostId, 'runtime', 'Cindy.app');
    const hostExec = join(hostApp, 'Contents', 'MacOS', 'Cindy');
    mkdirSync(join(hostExec, '..'), { recursive: true, mode: 0o700 });
    mkdirSync(join(hostApp, 'Contents', 'Resources', 'cindy-host'), { recursive: true, mode: 0o700 });
    writeFileSync(hostExec, 'host-mac-binary');
    writeFileSync(join(hostApp, 'Contents', 'Resources', 'cindy-host', 'release.json'), '{"version":"1.0.0"}\n');
    writeFileSync(
      join(f.source, 'cindy-versions', 'versions', withHostId, 'version.json'),
      JSON.stringify({
        id: withHostId,
        executable: 'runtime/Cindy.app/Contents/MacOS/Cindy',
        resources: 'runtime/Cindy.app/Contents/Resources',
      }) + '\n',
    );

    const retryApp = join(f.source, 'cindy-versions', 'versions', retryId, 'runtime', 'Cindy.app');
    const retryExec = join(retryApp, 'Contents', 'MacOS', 'Cindy');
    mkdirSync(join(retryExec, '..'), { recursive: true, mode: 0o700 });
    mkdirSync(join(retryApp, 'Contents', 'Resources'), { recursive: true, mode: 0o700 });
    writeFileSync(retryExec, 'retry-mac-binary');
    writeFileSync(
      join(f.source, 'cindy-versions', 'versions', retryId, 'version.json'),
      JSON.stringify({
        id: retryId,
        executable: 'runtime/Cindy.app/Contents/MacOS/Cindy',
        resources: 'runtime/Cindy.app/Contents/Resources',
      }) + '\n',
    );

    const warnings: string[] = [];
    const first = disableHostlessCustomVersions(f.source, 'darwin', {
      rename: (from, to) => {
        if (from === retryExec) throw new Error('EBUSY');
        linkSync(from, to);
        rmSync(from);
      },
      onWarn: msg => warnings.push(msg),
    });
    expect(first.disabled).toEqual([oldMacId]);
    expect(first.keptWithHost).toEqual([withHostId]);
    expect(first.failed).toEqual([{ id: retryId, reason: 'EBUSY' }]);
    expect(warnings.length).toBe(1);
    expect(existsSync(oldExec)).toBe(false);
    expect(existsSync(oldExec + DISABLED_HOSTLESS_EXECUTABLE_SUFFIX)).toBe(true);
    expect(existsSync(oldApp)).toBe(true);
    expect(readFileSync(join(oldApp, 'Contents', 'Resources', 'app.asar'), 'utf8')).toBe('old-asar');
    if (process.platform !== 'win32') expect(readlinkSync(join(oldFrameworks, 'Current'))).toBe('A');
    expect(existsSync(hostExec)).toBe(true);
    expect(existsSync(hostExec + DISABLED_HOSTLESS_EXECUTABLE_SUFFIX)).toBe(false);
    expect(existsSync(retryExec)).toBe(true);

    const second = disableHostlessCustomVersions(f.source, 'darwin');
    expect(second.disabled).toEqual([retryId]);
    expect(second.alreadyDisabled).toEqual([oldMacId]);
    expect(second.keptWithHost).toEqual([withHostId]);
    expect(second.failed).toEqual([]);
    expect(existsSync(retryExec)).toBe(false);
    expect(existsSync(retryExec + DISABLED_HOSTLESS_EXECUTABLE_SUFFIX)).toBe(true);

    const third = disableHostlessCustomVersions(f.source, 'darwin');
    expect(third.disabled).toEqual([]);
    expect(third.alreadyDisabled.sort()).toEqual([oldMacId, retryId].sort());
    expect(third.keptWithHost).toEqual([withHostId]);
    expect(third.failed).toEqual([]);
    expect(listDisabledCustomVersionExecutables(f.source, 'darwin').sort()).toEqual([oldExec, retryExec].sort());

    const winFixture = createFixture('win32');
    const winId = randomUUID();
    const winRuntime = join(winFixture.source, 'cindy-versions', 'versions', winId, 'runtime');
    mkdirSync(join(winRuntime, 'resources'), { recursive: true, mode: 0o700 });
    const winExec = join(winRuntime, 'Cindy.exe');
    writeFileSync(winExec, 'win-binary');
    writeFileSync(
      join(winFixture.source, 'cindy-versions', 'versions', winId, 'version.json'),
      JSON.stringify({ id: winId, executable: 'runtime/Cindy.exe', resources: 'runtime/resources' }) + '\n',
    );
    const winReport = disableHostlessCustomVersions(winFixture.source, 'win32');
    expect(winReport.disabled).toEqual([winId]);
    expect(existsSync(winExec)).toBe(false);
    expect(existsSync(winExec + DISABLED_HOSTLESS_EXECUTABLE_SUFFIX)).toBe(true);
    expect(listDisabledCustomVersionExecutables(winFixture.source, 'win32')).toEqual([winExec]);

    const linFixture = createFixture('linux');
    const linId = randomUUID();
    const linRuntime = join(linFixture.source, 'cindy-versions', 'versions', linId, 'runtime');
    mkdirSync(join(linRuntime, 'resources'), { recursive: true, mode: 0o700 });
    const linExec = join(linRuntime, 'Cindy');
    writeFileSync(linExec, 'linux-binary');
    writeFileSync(
      join(linFixture.source, 'cindy-versions', 'versions', linId, 'version.json'),
      JSON.stringify({ id: linId, executable: 'runtime/Cindy', resources: 'runtime/resources' }) + '\n',
    );
    const linReport = disableHostlessCustomVersions(linFixture.source, 'linux');
    expect(linReport.disabled).toEqual([linId]);
    expect(existsSync(linExec)).toBe(false);
    expect(existsSync(linExec + DISABLED_HOSTLESS_EXECUTABLE_SUFFIX)).toBe(true);
  });

  it('refuses symlinked or hardlinked executables and tampered cindy-host release markers when disabling', {
    skip: process.platform === 'win32',
  }, () => {
    const f = createFixture('darwin');
    const outside = createTempDir('cindy-disable-outside-');
    const outsideTarget = join(outside, 'Cindy');
    writeFileSync(outsideTarget, 'outside-binary');

    const symId = randomUUID();
    const symExec = join(f.source, 'cindy-versions', 'versions', symId, 'runtime', 'Cindy.app', 'Contents', 'MacOS', 'Cindy');
    mkdirSync(join(symExec, '..'), { recursive: true, mode: 0o700 });
    mkdirSync(join(f.source, 'cindy-versions', 'versions', symId, 'runtime', 'Cindy.app', 'Contents', 'Resources'), { recursive: true, mode: 0o700 });
    symlinkSync(outsideTarget, symExec);
    writeFileSync(
      join(f.source, 'cindy-versions', 'versions', symId, 'version.json'),
      JSON.stringify({
        id: symId,
        executable: 'runtime/Cindy.app/Contents/MacOS/Cindy',
        resources: 'runtime/Cindy.app/Contents/Resources',
      }) + '\n',
    );

    const hlId = randomUUID();
    const hlExec = join(f.source, 'cindy-versions', 'versions', hlId, 'runtime', 'Cindy.app', 'Contents', 'MacOS', 'Cindy');
    mkdirSync(join(hlExec, '..'), { recursive: true, mode: 0o700 });
    mkdirSync(join(f.source, 'cindy-versions', 'versions', hlId, 'runtime', 'Cindy.app', 'Contents', 'Resources'), { recursive: true, mode: 0o700 });
    linkSync(outsideTarget, hlExec);
    writeFileSync(
      join(f.source, 'cindy-versions', 'versions', hlId, 'version.json'),
      JSON.stringify({
        id: hlId,
        executable: 'runtime/Cindy.app/Contents/MacOS/Cindy',
        resources: 'runtime/Cindy.app/Contents/Resources',
      }) + '\n',
    );

    const fakeHostId = randomUUID();
    const fakeHostExec = join(f.source, 'cindy-versions', 'versions', fakeHostId, 'runtime', 'Cindy.app', 'Contents', 'MacOS', 'Cindy');
    const fakeHostDir = join(f.source, 'cindy-versions', 'versions', fakeHostId, 'runtime', 'Cindy.app', 'Contents', 'Resources', 'cindy-host');
    mkdirSync(join(fakeHostExec, '..'), { recursive: true, mode: 0o700 });
    mkdirSync(fakeHostDir, { recursive: true, mode: 0o700 });
    writeFileSync(fakeHostExec, 'hostless-masquerade');
    const outsideRelease = join(outside, 'release.json');
    writeFileSync(outsideRelease, '{"version":"1.0.0"}\n');
    symlinkSync(outsideRelease, join(fakeHostDir, 'release.json'));
    writeFileSync(
      join(f.source, 'cindy-versions', 'versions', fakeHostId, 'version.json'),
      JSON.stringify({
        id: fakeHostId,
        executable: 'runtime/Cindy.app/Contents/MacOS/Cindy',
        resources: 'runtime/Cindy.app/Contents/Resources',
      }) + '\n',
    );

    const report = disableHostlessCustomVersions(f.source, 'darwin');
    expect(report.failed.map(entry => entry.id).sort()).toEqual([hlId, symId].sort());
    expect(report.disabled).toEqual([fakeHostId]);
    expect(existsSync(outsideTarget)).toBe(true);
    expect(existsSync(fakeHostExec)).toBe(false);
    expect(existsSync(fakeHostExec + DISABLED_HOSTLESS_EXECUTABLE_SUFFIX)).toBe(true);
  });
});
