import { randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
  inspectCustomVersionHandoverState,
  prepareCustomVersionForHandover,
} from '../profileHandoverCustomVersion.js';
import {
  enterManagedDesktop,
  hasManagedRetirement,
  managedRoute,
  pendingManagedRetirement,
  requestManagedRetirement,
} from '../profileHandoverLauncher.js';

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
      expect(await enterManagedDesktop(f.install, resources, async () => () => {})).toBe('retire');
      expect(hasManagedRetirement()).toBe(true);

      const launchId = randomUUID();
      writeFileSync(
        join(f.source, 'cindy-versions', 'pending.json'),
        JSON.stringify({ id: launchId, pid: process.pid }) + '\n',
      );
      expect(requestManagedRetirement({ dataOwnerId: 'owner-1', generation: 1 })).toBe(false);
      expect(hasManagedRetirement()).toBe(false);

      rmSync(join(f.source, 'cindy-versions', 'pending.json'));
      expect(await enterManagedDesktop(f.install, resources, async () => () => {})).toBe('retire');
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
});

it('restores the previous selection when a version launch starts after selected.json was reset', () => {
  const f = createFixture('darwin');
  const customId = randomUUID();
  const launchId = randomUUID();
  const selectedFile = join(f.source, 'cindy-versions', 'selected.json');
  mkdirSync(join(f.source, 'cindy-versions', 'launches'), { recursive: true, mode: 0o700 });
  writeFileSync(selectedFile, JSON.stringify({ id: customId }) + '\n');
  writeFileSync(
    join(f.source, 'cindy-versions', 'launches', `${launchId}.json`),
    JSON.stringify({ id: launchId, state: 'pending', helperPid: 424242 }) + '\n',
  );
  const helperAliveOnceSelectionIsReset = () => JSON.parse(readFileSync(selectedFile, 'utf8')).id === 'original';

  expect(
    prepareCustomVersionForHandover(f.source, 'darwin', { isPidAlive: helperAliveOnceSelectionIsReset }),
  ).toBe(false);
  expect(JSON.parse(readFileSync(selectedFile, 'utf8'))).toEqual({ id: customId });
  expect(readdirSync(join(f.source, 'cindy-versions')).filter(name => name.startsWith('.cindy-'))).toEqual([]);
});
