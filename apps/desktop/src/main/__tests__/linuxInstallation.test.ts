import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import {
  checkDebianManagedInstallation,
  findLinuxUserInstallation,
  hasLinuxPkexec,
  isDebianManagedInstallation,
  isLinuxPkexecPreauthorized,
  missingLinuxUserInstallTools,
  linuxUserDesktopName,
} from '../linuxInstallation';
import {
  CindyMakerDeb,
  linuxDebRecommends,
  linuxDesktopMimeTypes,
  stageLinuxBuildInfo,
  stageSharedMimeInfoXml,
} from '../../../forge-linux';
import { buildLinuxUpdateScript } from '../updateScriptLinux';
import { reconcileLinuxUserDesktopRegistration } from '../deepLinkLinuxRegistration';
import { resolveDesktopLaunchAction } from '../desktopLaunchArgv';
import { osRegisteredDeepLinkSchemes } from '@cindy/maker-shared/brand-identity';
import { CINDY_MIME_TYPE, SHARE_MIME_TYPE } from '../../shared/fileTypes';

describe('Linux install routing', () => {
  it('requires exact Debian package ownership, not the existence of dpkg', () => {
    expect(isDebianManagedInstallation('/usr/lib/cindy/Cindy', () => 'cindy: /usr/lib/cindy/Cindy\n')).toBe(true);
    expect(isDebianManagedInstallation('/usr/lib/cindy/Cindy', () => 'cindy:amd64: /usr/lib/cindy/Cindy\n')).toBe(true);
    expect(isDebianManagedInstallation('/home/test/Cindy', () => 'cindy: /usr/lib/cindy/Cindy\n')).toBe(false);
    expect(isDebianManagedInstallation('/usr/lib/cindy/Cindy', () => 'unrelated: /usr/lib/cindy/Cindy\n')).toBe(false);
    expect(isDebianManagedInstallation('/usr/lib/cindy/Cindy', () => { throw new Error('no dpkg'); })).toBe(false);
  });

  it('distinguishes a failed ownership query from confirmed non-ownership', () => {
    expect(checkDebianManagedInstallation('/usr/lib/cindy/Cindy', () => 'unrelated: /usr/lib/cindy/Cindy\n'))
      .toEqual({ status: 'not-managed' });
    expect(checkDebianManagedInstallation('/usr/lib/cindy/Cindy', () => 'cindy: /usr/lib/cindy/Cindy\n'))
      .toEqual({ status: 'managed' });
    const timeout = Object.assign(new Error('dpkg-query timed out'), { code: 'ETIMEDOUT', signal: 'SIGTERM' });
    expect(checkDebianManagedInstallation('/usr/lib/cindy/Cindy', () => { throw timeout; }))
      .toEqual({ status: 'error', error: timeout });
    const denied = Object.assign(new Error('spawnSync /usr/bin/dpkg-query EACCES'), {
      code: 'EACCES', status: null, signal: null,
    });
    expect(checkDebianManagedInstallation('/usr/lib/cindy/Cindy', () => { throw denied; }))
      .toEqual({ status: 'error', error: denied });
    const queryFailed = Object.assign(new Error('Command failed: /usr/bin/dpkg-query -S /usr/lib/cindy/Cindy'), {
      status: 2, signal: null,
    });
    expect(checkDebianManagedInstallation('/usr/lib/cindy/Cindy', () => { throw queryFailed; }))
      .toEqual({ status: 'error', error: queryFailed });
  });

  it('maps dpkg-query exit status 1 to confirmed non-ownership', () => {
    const noMatch = Object.assign(
      new Error('Command failed: /usr/bin/dpkg-query -S /home/devuser/custom-builds/Cindy'),
      { status: 1, signal: null },
    );
    expect(checkDebianManagedInstallation('/home/devuser/custom-builds/Cindy', () => { throw noMatch; }))
      .toEqual({ status: 'not-managed' });
  });

  it('maps a missing dpkg-query binary to confirmed non-ownership', () => {
    const missingBinary = Object.assign(new Error('spawnSync /usr/bin/dpkg-query ENOENT'), {
      code: 'ENOENT', status: null, signal: null,
    });
    expect(checkDebianManagedInstallation('/usr/lib/cindy/Cindy', () => { throw missingBinary; }))
      .toEqual({ status: 'not-managed' });
  });

  it('reports missing portable dependencies', () => {
    expect(missingLinuxUserInstallTools(() => true)).toEqual([]);
    expect(missingLinuxUserInstallTools((name) => name !== 'bsdtar')).toEqual(['bsdtar']);
  });

  it.each([
    { name: '/usr/bin/pkexec', fixed: true, onPath: false, expected: true },
    { name: 'pkexec on PATH', fixed: false, onPath: true, expected: true },
    { name: 'no pkexec', fixed: false, onPath: false, expected: false },
  ])('detects $name', ({ fixed, onPath, expected }) => {
    expect(hasLinuxPkexec(
      (file) => fixed && file === '/usr/bin/pkexec',
      (command) => onPath && command === 'pkexec',
    )).toBe(expected);
  });

  it('treats only a non-interactive pkcheck success as preauthorized', () => {
    const calls: string[][] = [];
    expect(isLinuxPkexecPreauthorized(42, (file, args) => { calls.push([file, ...args]); })).toBe(true);
    expect(calls).toEqual([['/usr/bin/pkcheck', '--action-id', 'org.freedesktop.policykit.exec', '--process', '42']]);
    expect(isLinuxPkexecPreauthorized(42, () => { throw Object.assign(new Error('challenge'), { status: 2 }); })).toBe(false);
  });

  it('declares Linux deep-link schemes alongside .cindy and .cshare MIME types and stages shared-mime-info XML', () => {
    expect(linuxDesktopMimeTypes(osRegisteredDeepLinkSchemes('global'))).toEqual([
      'x-scheme-handler/cindy',
      'x-scheme-handler/xdt-maker',
      CINDY_MIME_TYPE,
      SHARE_MIME_TYPE,
    ]);
    expect(linuxDesktopMimeTypes(osRegisteredDeepLinkSchemes('cn'))).toEqual([
      'x-scheme-handler/cindy',
      'x-scheme-handler/cindycn',
      'x-scheme-handler/xdt-maker',
      CINDY_MIME_TYPE,
      SHARE_MIME_TYPE,
    ]);

    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mime-stage-'));
    try {
      const xmlSource = path.resolve(__dirname, '../../../resources/linux/cindy-mime.xml');
      const staged = stageSharedMimeInfoXml(staging, 'cindy', xmlSource);
      expect(staged).toBe(path.join(staging, 'usr', 'share', 'mime', 'packages', 'cindy.xml'));
      const xml = fs.readFileSync(staged, 'utf8');
      expect(xml).toContain(`type="${CINDY_MIME_TYPE}"`);
      expect(xml).toContain('pattern="*.cindy"');
      expect(xml).toContain(`type="${SHARE_MIME_TYPE}"`);
      expect(xml).toContain('pattern="*.cshare"');
      expect(xml).toContain('pattern="*.xdtshare"');
      expect(() => stageSharedMimeInfoXml(staging, '../bad', xmlSource)).toThrow(/Invalid Debian package name/);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  });

  it('declares python3-gi under Linux deb recommends', () => {
    expect(linuxDebRecommends()).toEqual(['python3-gi']);
  });

  it.skipIf(process.platform === 'win32')(
    'merges CindyMakerDeb recommends with electron-installer-debian defaults without adding python3-gi to depends',
    async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-deb-recommends-'));
      try {
        const appDir = path.join(tmp, 'app');
        const outDir = path.join(tmp, 'out');
        fs.mkdirSync(path.join(appDir, 'resources', 'app'), { recursive: true });
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(appDir, 'version'), 'v35.0.0');
        fs.writeFileSync(
          path.join(appDir, 'resources', 'app', 'package.json'),
          JSON.stringify({ name: 'cindy', version: '1.0.0', description: 'Cindy' }),
        );
        const maker = new CindyMakerDeb(
          {
            options: {
              name: 'cindy',
              bin: 'Cindy',
              productName: 'Cindy',
              maintainer: 'Lizi <feedback@cindy.app>',
              recommends: linuxDebRecommends(),
            },
          },
          ['linux'],
        );
        await maker.prepareConfig('x64');
        const installer = maker.createInstaller(appDir, outDir, 'x64');
        await installer.generateDefaults();
        installer.generateOptions();
        expect(installer.defaults?.recommends).toContain('pulseaudio | libasound2');
        expect(installer.options.recommends).toEqual(
          expect.arrayContaining(['pulseaudio | libasound2', 'python3-gi']),
        );
        expect(installer.options.depends ?? []).not.toContain('python3-gi');
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32').each([
    {
      label: 'second-instance double-click .cindy file:// URI',
      argv: ['/usr/lib/cindy/Cindy', 'file:///home/user/my%20plugin.cindy'],
      cwd: '/home/user',
      expected: { type: 'cindy-file', filePath: '/home/user/my plugin.cindy' },
    },
    {
      label: 'second-instance double-click .cshare file:// URI',
      argv: ['/usr/lib/cindy/Cindy', 'file:///home/user/team%20chat.cshare'],
      cwd: '/home/user',
      expected: { type: 'share-file', filePath: '/home/user/team chat.cshare' },
    },
    {
      label: 'second-instance double-click legacy .xdtshare path',
      argv: ['/usr/lib/cindy/Cindy', '/home/user/old.xdtshare'],
      cwd: '/home/user',
      expected: { type: 'share-file', filePath: '/home/user/old.xdtshare' },
    },
  ])('routes Linux desktop launch argv cleanly: $label', ({ argv, cwd, expected }) => {
    expect(resolveDesktopLaunchAction(argv, cwd)).toEqual(expected);
  });

  it.each([
    {
      label: 'second-instance relative .cindy path resolved against caller workingDirectory',
      argv: ['/usr/lib/cindy/Cindy', './local.cindy'],
      cwd: '/home/user/Downloads',
      expected: { type: 'cindy-file', filePath: path.resolve('/home/user/Downloads', './local.cindy') },
    },
    {
      label: 'deep-link takes precedence over file path in same argv',
      argv: ['/usr/lib/cindy/Cindy', 'cindy://session/abc', '/home/user/plugin.cindy'],
      cwd: '/home/user',
      expected: { type: 'deep-link', url: 'cindy://session/abc' },
    },
  ])('routes desktop launch argv cleanly: $label', ({ argv, cwd, expected }) => {
    expect(resolveDesktopLaunchAction(argv, cwd)).toEqual(expected);
  });
});

describe.skipIf(process.platform !== 'linux')('user installer transaction smoke (Linux/libarchive)', () => {
  let root: string;
  let prefix: string;
  const installer = path.resolve(__dirname, '../../../resources/linux/install-user.sh');
  const packages = new Map<string, { file: string; digest: string; size: number }>();
  const execFileAsync = promisify(execFile);
  function arMember(name: string, data: Buffer): Buffer {
    const header = [
      `${name}/`.padEnd(16), '0'.padEnd(12), '0'.padEnd(6), '0'.padEnd(6),
      '100644'.padEnd(8), String(data.length).padEnd(10), '`\n',
    ].join('');
    return Buffer.concat([Buffer.from(header, 'ascii'), data, Buffer.from(data.length % 2 ? '\n' : '')]);
  }
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-install-test-'));
    prefix = path.join(root, 'home', "Cindy's space $literal");
    fs.mkdirSync(path.join(root, 'home'));
    const results = await Promise.allSettled(['1.0.0', '1.0.1', '1.0.2', '1.0.3', '1.0.4', '1.0.5'].map(async (version) => {
      const pkg = path.join(root, version);
      const appDir = path.join(pkg, 'usr', 'lib', 'cindy');
      fs.mkdirSync(path.join(appDir, 'resources'), { recursive: true });
      fs.writeFileSync(path.join(appDir, 'Cindy'), '#!/bin/sh\nprintf "%s\\n" "fixture"\n', { mode: 0o755 });
      if (version === '1.0.4' || version === '1.0.5') {
        fs.writeFileSync(path.join(appDir, 'Cindy'), [
          '#!/bin/sh', 'printf "%s\\n" "$$" "$@" > "$CINDY_TEST_LAUNCH_LOG"',
          'if [ -n "${CINDY_TEST_FAKE_EXIT:-}" ]; then echo "fake: ozone init failed" >&2; sleep 1.5; exit 1; fi',
          'echo "fake: started" >&2', 'exec sleep 10', '',
        ].join('\n'), { mode: 0o755 });
      }
      fs.writeFileSync(path.join(appDir, 'resources', 'app.asar'), 'fake archive');
      stageLinuxBuildInfo(appDir, 'linux', process.arch, version, 'global');
      if (version === '1.0.3') fs.symlinkSync('/etc/passwd', path.join(appDir, 'escape'));
      await execFileAsync('bsdtar', ['-czf', 'data.tar.gz', './usr'], { cwd: pkg, timeout: 15_000 });
      const file = path.join(pkg, 'package.deb');
      const bytes = Buffer.concat([
        Buffer.from('!<arch>\n'),
        arMember('debian-binary', Buffer.from('2.0\n')),
        arMember('data.tar.gz', fs.readFileSync(path.join(pkg, 'data.tar.gz'))),
      ]);
      fs.writeFileSync(file, bytes);
      packages.set(version, { file, digest: createHash('sha256').update(bytes).digest('hex'), size: bytes.length });
    }));
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
  }, 30_000);
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  function run(version: string, apply = false, overrides: { prefix?: string; digest?: string; version?: string; region?: string; env?: NodeJS.ProcessEnv } = {}) {
    const pkg = packages.get(version)!;
    const targetPrefix = overrides.prefix ?? prefix;
    const args = apply
      ? ['--apply', pkg.file, overrides.digest ?? pkg.digest, String(pkg.size), targetPrefix,
        overrides.version ?? version, overrides.region ?? 'global', fs.readlinkSync(path.join(targetPrefix, 'current'))]
      : ['--install', pkg.file, overrides.digest ?? pkg.digest, targetPrefix];
    return spawnSync('bash', [installer, ...args], {
      env: { ...process.env, HOME: path.join(root, 'home'), ...overrides.env }, encoding: 'utf8', timeout: 15_000,
    });
  }
  function stageManagedPrefix(target: string) {
    if (fs.existsSync(path.join(target, '.cindy-user-install')) && fs.existsSync(path.join(target, 'launch'))) {
      return;
    }
    fs.mkdirSync(path.join(target, 'current', 'resources'), { recursive: true });
    fs.writeFileSync(path.join(target, '.cindy-user-install'), 'cindy-user-install-v1:global\n');
    fs.writeFileSync(path.join(target, 'current', 'resources', 'icon.png'), 'x');
    fs.writeFileSync(path.join(target, 'launch'), '#!/bin/sh\nprintf "fixture\\n"\n', { mode: 0o755 });
  }
  it('installs, rejects corrupt/wrong builds, applies two updates, and retains previous releases', () => {
    const first = run('1.0.0');
    expect(first.stderr).toBe('');
    expect(first.status).toBe(0);
    const before = fs.readlinkSync(path.join(prefix, 'current'));
    expect(execFileSync(path.join(prefix, 'launch'), { encoding: 'utf8' })).toBe('fixture\n');
    fs.rmSync(path.join(prefix, 'launch'));
    expect(run('1.0.0').status).toBe(0);
    expect(execFileSync(path.join(prefix, 'launch'), { encoding: 'utf8' })).toBe('fixture\n');
    const find = () => findLinuxUserInstallation(path.join(prefix, 'current', 'Cindy'), path.join(root, 'home'), process.getuid!());
    expect(find()).toEqual({ prefix, current: before, region: 'global' });
    expect(run('1.0.1', true, { digest: '0'.repeat(64) }).status).not.toBe(0);
    expect(run('1.0.1', true, { version: '9.9.9' }).status).not.toBe(0);
    expect(run('1.0.1', true, { region: 'cn' }).status).not.toBe(0);
    expect(run('1.0.3', true).status).not.toBe(0);
    expect(fs.readlinkSync(path.join(prefix, 'current'))).toBe(before);
    expect(run('1.0.1', true).status).toBe(0);
    const installed = fs.readlinkSync(path.join(prefix, 'current'));
    const previousBeforeFailure = fs.readlinkSync(path.join(prefix, 'previous'));
    const faultBin = path.join(root, 'fault-bin');
    fs.mkdirSync(faultBin);
    fs.writeFileSync(path.join(faultBin, 'mv'), [
      '#!/bin/bash', 'if [[ "${@: -1}" == "$CINDY_TEST_FAIL_DEST" ]]; then',
      '  /usr/bin/mv "$@"', '  exit 73', 'fi',
      'exec /usr/bin/mv "$@"', '',
    ].join('\n'), { mode: 0o755 });
    expect(run('1.0.2', true, { env: {
      PATH: faultBin + path.delimiter + process.env.PATH, CINDY_TEST_FAIL_DEST: path.join(prefix, 'current'),
    } }).status).toBe(73);
    expect(fs.readlinkSync(path.join(prefix, 'current'))).toBe(installed);
    expect(fs.readlinkSync(path.join(prefix, 'previous'))).toBe(previousBeforeFailure);
    expect(fs.existsSync(path.join(prefix, 'releases', '1.0.2-' + packages.get('1.0.2')!.digest))).toBe(false);
    expect(run('1.0.2', true, { env: {
      PATH: faultBin + path.delimiter + process.env.PATH, CINDY_TEST_FAIL_DEST: path.join(prefix, 'previous'),
    } }).status).toBe(73);
    expect(fs.readlinkSync(path.join(prefix, 'current'))).toBe(installed);
    expect(fs.readlinkSync(path.join(prefix, 'previous'))).toBe(previousBeforeFailure);
    expect(fs.existsSync(path.join(prefix, 'releases', '1.0.2-' + packages.get('1.0.2')!.digest))).toBe(false);
    expect(run('1.0.2', true).status).toBe(0);
    expect(fs.readlinkSync(path.join(prefix, 'previous'))).toBe(installed);
    expect(fs.existsSync(path.join(prefix, before, 'Cindy'))).toBe(true);
    expect(fs.readdirSync(path.join(prefix, 'releases')).some((name) => name.startsWith('.stage.'))).toBe(false);
    expect(find()?.current).toContain('1.0.2');
    expect(findLinuxUserInstallation(path.join(prefix, before, 'Cindy'), path.join(root, 'home'), process.getuid!())).toBeNull();
    expect(findLinuxUserInstallation(path.join(prefix, 'current', 'Cindy'), prefix, process.getuid!())).toBeNull();
  });
  it.each([false, true])('retries hard-interrupted installs without modifying retained releases (apply=%s)', (apply) => {
    const prefix = path.join(root, 'home', `interrupted-${apply}`);
    if (apply) expect(run('1.0.0', false, { prefix }).status).toBe(0);
    const before = apply ? fs.readlinkSync(path.join(prefix, 'current')) : null;
    const release = 'releases/1.0.1-' + packages.get('1.0.1')!.digest;
    const faultBin = path.join(root, `kill-bin-${apply}`);
    fs.mkdirSync(faultBin);
    fs.writeFileSync(path.join(faultBin, 'mv'), [
      '#!/bin/bash', '/usr/bin/mv "$@" || exit "$?"',
      'if [[ "${@: -1}" == "$CINDY_TEST_KILL_DEST" ]]; then kill -KILL "$PPID"; fi', '',
    ].join('\n'), { mode: 0o755 });
    const orphans: string[] = [];
    for (const destination of [path.join(prefix, release), path.join(prefix, '.cindy-user-install')]) {
      const interrupted = run('1.0.1', apply, { prefix, env: {
        PATH: faultBin + path.delimiter + process.env.PATH, CINDY_TEST_KILL_DEST: destination,
      } });
      expect(interrupted.signal).toBe('SIGKILL');
      expect(apply ? fs.readlinkSync(path.join(prefix, 'current')) : fs.existsSync(path.join(prefix, 'current'))).toBe(before ?? false);
      const releases = fs.readdirSync(path.join(prefix, 'releases')).filter((name) => name.startsWith('1.0.1-'));
      expect(releases).toHaveLength(orphans.length + 1);
      for (const name of releases) {
        if (!orphans.includes(name)) {
          orphans.push(name);
          fs.writeFileSync(path.join(prefix, 'releases', name, 'sentinel'), 'retained');
        }
      }
    }
    expect(run('1.0.1', apply, { prefix, digest: '0'.repeat(64) }).status).not.toBe(0);
    expect(run('1.0.1', apply, { prefix }).status).toBe(0);
    const current = fs.readlinkSync(path.join(prefix, 'current'));
    expect(current.startsWith(release + '-')).toBe(true);
    expect(current.slice(release.length + 1)).toMatch(/^[A-Za-z0-9]{8}$/);
    expect(fs.existsSync(path.join(prefix, current, 'sentinel'))).toBe(false);
    for (const name of orphans) expect(fs.readFileSync(path.join(prefix, 'releases', name, 'sentinel'), 'utf8')).toBe('retained');
    if (apply) expect(fs.readlinkSync(path.join(prefix, 'previous'))).toBe(before);
    fs.rmSync(path.join(prefix, 'launch'), { force: true });
    expect(run('1.0.1', false, { prefix }).status).toBe(0);
    expect(fs.readlinkSync(path.join(prefix, 'current'))).toBe(current);
    expect(execFileSync(path.join(prefix, 'launch'), { encoding: 'utf8' })).toBe('fixture\n');
    expect(findLinuxUserInstallation(path.join(prefix, 'current', 'Cindy'), path.join(root, 'home'), process.getuid!())?.current).toBe(current);
  });
  it('reinstalls a retained version without reusing or deleting its directory', () => {
    const prefix = path.join(root, 'home', 'retained');
    expect(run('1.0.0', false, { prefix }).status).toBe(0);
    const original = fs.readlinkSync(path.join(prefix, 'current'));
    fs.writeFileSync(path.join(prefix, original, 'sentinel'), 'retained');
    expect(run('1.0.1', true, { prefix }).status).toBe(0);
    const before = fs.readlinkSync(path.join(prefix, 'current'));
    expect(run('1.0.0', false, { prefix }).status).toBe(0);
    expect(fs.readlinkSync(path.join(prefix, 'current'))).not.toBe(original);
    expect(fs.readlinkSync(path.join(prefix, 'previous'))).toBe(before);
    expect(fs.readFileSync(path.join(prefix, original, 'sentinel'), 'utf8')).toBe('retained');
    expect(fs.existsSync(path.join(prefix, 'current', 'sentinel'))).toBe(false);
    const dangling = path.join(prefix, 'releases', '1.0.2-' + packages.get('1.0.2')!.digest);
    fs.symlinkSync('missing-release', dangling);
    expect(run('1.0.2', true, { prefix }).status).toBe(0);
    expect(fs.readlinkSync(dangling)).toBe('missing-release');
    expect(fs.existsSync(path.join(prefix, 'current', 'Cindy'))).toBe(true);
  });
  it('registers and cleanly unregisters desktop entry, shared-mime-info XML and user install', () => {
    stageManagedPrefix(prefix);
    const bin = path.join(root, 'fake-bin');
    fs.mkdirSync(bin);
    const mimeLog = path.join(root, 'mime-args');
    const mimeDbLog = path.join(root, 'mime-db-args');
    fs.writeFileSync(path.join(bin, 'xdg-mime'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$CINDY_TEST_MIME_LOG"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'update-mime-database'), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$CINDY_TEST_MIME_DB_LOG"\n', { mode: 0o755 });
    const data = path.join(root, 'home', 'data');
    const config = path.join(root, 'home', 'config');
    const registerScript = path.resolve(__dirname, '../../../resources/linux/register-desktop.sh');
    const env = {
      ...process.env,
      HOME: path.join(root, 'home'),
      XDG_DATA_HOME: data,
      XDG_CONFIG_HOME: config,
      PATH: bin + path.delimiter + process.env.PATH,
      CINDY_TEST_MIME_LOG: mimeLog,
      CINDY_TEST_MIME_DB_LOG: mimeDbLog,
    };
    const result = spawnSync('bash', [registerScript, prefix], { env, encoding: 'utf8', timeout: 15_000 });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const entries = fs.readdirSync(path.join(data, 'applications')).filter((name) => name.endsWith('.desktop'));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toBe(linuxUserDesktopName(prefix));
    const appId = entries[0].replace(/\.desktop$/, '');
    const desktop = fs.readFileSync(path.join(data, 'applications', entries[0]), 'utf8');
    expect(desktop).toContain('/launch" %U');
    expect(desktop).not.toContain('/releases/');
    expect(desktop).toContain('StartupWMClass=' + appId);
    expect(desktop).toContain('space \\\\$literal');
    expect(desktop).toContain(`MimeType=x-scheme-handler/cindy;x-scheme-handler/xdt-maker;${CINDY_MIME_TYPE};${SHARE_MIME_TYPE};`);
    const mimeXmlPath = path.join(data, 'mime', 'packages', `${appId}.xml`);
    expect(fs.existsSync(mimeXmlPath)).toBe(true);
    const mimeXml = fs.readFileSync(mimeXmlPath, 'utf8');
    expect(mimeXml).toContain(CINDY_MIME_TYPE);
    expect(mimeXml).toContain(SHARE_MIME_TYPE);
    expect(fs.readFileSync(mimeDbLog, 'utf8').trim()).toBe(path.join(data, 'mime'));
    expect(fs.readFileSync(mimeLog, 'utf8').trim().split('\n')).toEqual([
      'default', entries[0], ...linuxDesktopMimeTypes(osRegisteredDeepLinkSchemes('global')),
    ]);

    fs.mkdirSync(path.join(config, 'autostart'), { recursive: true });
    const autostartFile = path.join(config, 'autostart', entries[0]);
    fs.writeFileSync(autostartFile, '[Desktop Entry]\nX-Cindy-Login-Item=true\n');
    const mimeappsFile = path.join(config, 'mimeapps.list');
    fs.writeFileSync(
      mimeappsFile,
      [
        '[Default Applications]',
        `${CINDY_MIME_TYPE}=${entries[0]};`,
        `${SHARE_MIME_TYPE}=other.desktop;${entries[0]};`,
        'text/plain=gedit.desktop;',
        '',
      ].join('\n'),
    );
    const unregister = spawnSync('bash', [registerScript, '--unregister', prefix], {
      env,
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(unregister.stderr).toBe('');
    expect(unregister.status).toBe(0);
    expect(fs.existsSync(path.join(data, 'applications', entries[0]))).toBe(false);
    expect(fs.existsSync(mimeXmlPath)).toBe(false);
    expect(fs.existsSync(autostartFile)).toBe(false);
    const updatedMimeapps = fs.readFileSync(mimeappsFile, 'utf8');
    expect(updatedMimeapps).not.toContain(entries[0]);
    expect(updatedMimeapps).toContain(`${SHARE_MIME_TYPE}=other.desktop;`);
    expect(updatedMimeapps).toContain('text/plain=gedit.desktop;');

    const unmarked = path.join(root, 'home', 'unmarked-dir');
    fs.mkdirSync(unmarked, { recursive: true });
    expect(spawnSync('bash', [installer, '--uninstall', unmarked], { env, encoding: 'utf8', timeout: 15_000 }).status).not.toBe(0);
    expect(fs.existsSync(unmarked)).toBe(true);

    const disposable = path.join(root, 'home', 'disposable-cindy');
    expect(run('1.0.0', false, { prefix: disposable }).status).toBe(0);
    expect(spawnSync('bash', [registerScript, disposable], { env, encoding: 'utf8', timeout: 15_000 }).status).toBe(0);
    const disposableDesktop = linuxUserDesktopName(disposable);
    expect(fs.existsSync(path.join(data, 'applications', disposableDesktop))).toBe(true);
    const uninstall = spawnSync('bash', [installer, '--uninstall', disposable], { env, encoding: 'utf8', timeout: 15_000 });
    expect(uninstall.stderr).toBe('');
    expect(uninstall.status).toBe(0);
    expect(fs.existsSync(disposable)).toBe(false);
    expect(fs.existsSync(path.join(data, 'applications', disposableDesktop))).toBe(false);
    expect(fs.existsSync(path.join(data, 'mime', 'packages', disposableDesktop.replace(/\.desktop$/, '.xml')))).toBe(false);

    const oddPrefix = path.join(root, 'home', 'cindy%test=old');
    expect(run('1.0.0', false, { prefix: oddPrefix }).status).toBe(0);
    const oldHelperDir = path.join(oddPrefix, 'current', 'resources', 'linux');
    fs.mkdirSync(oldHelperDir, { recursive: true });
    fs.writeFileSync(path.join(oldHelperDir, 'register-desktop.sh'), '#!/usr/bin/env bash\n[[ $# -eq 1 ]] || exit 1\n', { mode: 0o755 });
    const oddUninstall = spawnSync('bash', [installer, '--uninstall', oddPrefix], { env, encoding: 'utf8', timeout: 15_000 });
    expect(oddUninstall.stderr).toBe('');
    expect(oddUninstall.status).toBe(0);
    expect(fs.existsSync(oddPrefix)).toBe(false);
    expect(fs.readdirSync(path.join(root, 'home')).filter((name) => name.startsWith('.cindy-uninstall.'))).toEqual([]);

    const outsideXdgPrefix = path.join(root, 'home', 'outside-xdg-cindy');
    expect(run('1.0.0', false, { prefix: outsideXdgPrefix }).status).toBe(0);
    const outsideXdg = spawnSync('bash', [installer, '--uninstall', outsideXdgPrefix], {
      env: { ...env, XDG_CONFIG_HOME: path.join(root, 'outside-config') },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(outsideXdg.status).toBe(0);
    expect(outsideXdg.stderr).toContain('desktop integration was not removed');
    expect(fs.existsSync(outsideXdgPrefix)).toBe(false);

    const noMimeBin = path.join(root, 'no-mime-bin');
    fs.mkdirSync(noMimeBin);
    for (const tool of ['uname', 'realpath', 'sha256sum', 'desktop-file-validate', 'update-desktop-database', 'flock']) {
      const found = execFileSync('bash', ['-c', 'command -v "$1"', 'bash', tool], { encoding: 'utf8' }).trim();
      fs.symlinkSync(found, path.join(noMimeBin, tool));
    }
    fs.symlinkSync(path.join(bin, 'xdg-mime'), path.join(noMimeBin, 'xdg-mime'));
    const bashPath = execFileSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim();
    const noMimeData = path.join(root, 'home', 'no-mime-data');
    const noMime = spawnSync(bashPath, [registerScript, prefix], {
      env: { ...env, PATH: noMimeBin, XDG_DATA_HOME: noMimeData },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(noMime.status).not.toBe(0);
    expect(noMime.stderr).toContain('shared-mime-info');
    expect(fs.existsSync(noMimeData)).toBe(false);
  });
  it('registers an unquoted Exec for ordinary prefixes so xdg-open can resolve cindy:// links', () => {
    const plainPrefix = path.join(root, 'home', 'plainprefix');
    stageManagedPrefix(plainPrefix);
    const bin = path.join(root, 'fake-bin-plain');
    fs.mkdirSync(bin);
    const mimeLog = path.join(root, 'mime-args-plain');
    fs.writeFileSync(path.join(bin, 'xdg-mime'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$CINDY_TEST_MIME_LOG"\n', { mode: 0o755 });
    const data = path.join(root, 'home', 'data-plain');
    const result = spawnSync('bash', [
      path.resolve(__dirname, '../../../resources/linux/register-desktop.sh'), plainPrefix,
    ], {
      env: { ...process.env, HOME: path.join(root, 'home'), XDG_DATA_HOME: data,
        XDG_CONFIG_HOME: path.join(root, 'home', 'config-plain'), PATH: bin + path.delimiter + process.env.PATH,
        CINDY_TEST_MIME_LOG: mimeLog },
      encoding: 'utf8', timeout: 15_000,
    });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const entries = fs.readdirSync(path.join(data, 'applications')).filter((name) => name.endsWith('.desktop'));
    expect(entries).toHaveLength(1);
    const desktop = fs.readFileSync(path.join(data, 'applications', entries[0]), 'utf8');
    const launch = path.join(plainPrefix, 'launch');
    expect(desktop).toContain(`Exec=${launch} %U`);
    expect(desktop).not.toContain(`Exec="${launch}" %U`);
    expect(desktop).not.toContain('/releases/');
  });
  it('registers x-scheme-handler/cindycn only for CN managed prefixes', () => {
    const cnPrefix = path.join(root, 'home', 'cn-prefix');
    stageManagedPrefix(cnPrefix);
    fs.writeFileSync(path.join(cnPrefix, '.cindy-user-install'), 'cindy-user-install-v1:cn\n');
    const bin = path.join(root, 'fake-bin-cn');
    fs.mkdirSync(bin);
    const mimeLog = path.join(root, 'mime-args-cn');
    fs.writeFileSync(path.join(bin, 'xdg-mime'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$CINDY_TEST_MIME_LOG"\n', { mode: 0o755 });
    const data = path.join(root, 'home', 'data-cn');
    const result = spawnSync('bash', [
      path.resolve(__dirname, '../../../resources/linux/register-desktop.sh'), cnPrefix,
    ], {
      env: { ...process.env, HOME: path.join(root, 'home'), XDG_DATA_HOME: data,
        XDG_CONFIG_HOME: path.join(root, 'home', 'config-cn'), PATH: bin + path.delimiter + process.env.PATH,
        CINDY_TEST_MIME_LOG: mimeLog },
      encoding: 'utf8', timeout: 15_000,
    });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const entries = fs.readdirSync(path.join(data, 'applications')).filter((name) => name.endsWith('.desktop'));
    expect(entries).toHaveLength(1);
    const desktop = fs.readFileSync(path.join(data, 'applications', entries[0]), 'utf8');
    expect(desktop).toContain(
      `MimeType=x-scheme-handler/cindy;x-scheme-handler/cindycn;x-scheme-handler/xdt-maker;${CINDY_MIME_TYPE};${SHARE_MIME_TYPE};`,
    );
    expect(fs.readFileSync(mimeLog, 'utf8').trim().split('\n')).toEqual([
      'default', entries[0], ...linuxDesktopMimeTypes(osRegisteredDeepLinkSchemes('cn')),
    ]);
  });
  it('reconciles a pre-change CN opt-in desktop entry on upgraded app startup', async () => {
    const cnUpgradePrefix = path.join(root, 'home', 'cn-upgrade-prefix');
    const releaseDir = path.join(cnUpgradePrefix, 'releases', '2.0.0-cn');
    const exePath = path.join(releaseDir, 'Cindy');
    const helperDir = path.join(releaseDir, 'resources', 'linux');
    fs.mkdirSync(helperDir, { recursive: true });
    fs.writeFileSync(exePath, '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(path.join(releaseDir, 'resources', 'icon.png'), 'x');
    fs.copyFileSync(
      path.resolve(__dirname, '../../../resources/linux/register-desktop.sh'),
      path.join(helperDir, 'register-desktop.sh'),
    );
    fs.writeFileSync(path.join(cnUpgradePrefix, '.cindy-user-install'), 'cindy-user-install-v1:cn\n');
    fs.writeFileSync(path.join(cnUpgradePrefix, 'launch'), '#!/bin/sh\nprintf "fixture\\n"\n', { mode: 0o755 });
    fs.symlinkSync('releases/2.0.0-cn', path.join(cnUpgradePrefix, 'current'));

    const data = path.join(root, 'home', 'data-cn-upgrade');
    const appsDir = path.join(data, 'applications');
    fs.mkdirSync(appsDir, { recursive: true });
    const desktopName = linuxUserDesktopName(fs.realpathSync(cnUpgradePrefix));
    const desktopFile = path.join(appsDir, desktopName);
    fs.writeFileSync(desktopFile, [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Cindy (User)',
      `Exec=${cnUpgradePrefix}/launch %U`,
      `MimeType=x-scheme-handler/cindy;x-scheme-handler/xdt-maker;${CINDY_MIME_TYPE};${SHARE_MIME_TYPE};`,
    ].join('\n') + '\n');

    const bin = path.join(root, 'fake-bin-cn-upgrade');
    fs.mkdirSync(bin);
    const mimeLog = path.join(root, 'mime-args-cn-upgrade');
    fs.writeFileSync(path.join(bin, 'xdg-mime'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$CINDY_TEST_MIME_LOG"\n', { mode: 0o755 });

    const env = {
      ...process.env,
      HOME: path.join(root, 'home'),
      XDG_DATA_HOME: data,
      XDG_CONFIG_HOME: path.join(root, 'home', 'config-cn-upgrade'),
      PATH: bin + path.delimiter + process.env.PATH,
      CINDY_TEST_MIME_LOG: mimeLog,
    };

    const migrated = await reconcileLinuxUserDesktopRegistration('cn', {
      platform: 'linux', execPath: exePath, home: path.join(root, 'home'), uid: process.getuid!(), env,
    });
    expect(migrated).toBe(true);
    const updatedDesktop = fs.readFileSync(desktopFile, 'utf8');
    expect(updatedDesktop).toContain(
      `MimeType=x-scheme-handler/cindy;x-scheme-handler/cindycn;x-scheme-handler/xdt-maker;${CINDY_MIME_TYPE};${SHARE_MIME_TYPE};`,
    );
    expect(fs.readFileSync(mimeLog, 'utf8').trim().split('\n')).toEqual([
      'default', desktopName, ...linuxDesktopMimeTypes(osRegisteredDeepLinkSchemes('cn')),
    ]);

    const repeat = await reconcileLinuxUserDesktopRegistration('cn', {
      platform: 'linux', execPath: exePath, home: path.join(root, 'home'), uid: process.getuid!(), env,
    });
    expect(repeat).toBe(false);
  });
  it('runs the detached updater and relaunches with the same backend on success and failure', () => {
    const launchLog = path.join(root, 'launch-args');
    const logPath = path.join(root, 'update.log');
    const lockFilePath = path.join(root, 'update.lock');
    for (const [version, valid] of [['1.0.4', true], ['1.0.5', false]] as const) {
      const pkg = packages.get(version)!;
      const before = fs.readlinkSync(path.join(prefix, 'current'));
      const script = buildLinuxUpdateScript({
        pid: 2147483647,
        debPath: pkg.file, sha256: valid ? pkg.digest : 'f'.repeat(64), sizeBytes: pkg.size,
        exePath: path.join(prefix, before, 'Cindy'), lockFilePath, logPath,
        userInstallation: { prefix, current: before, region: 'global', version },
        relaunchArgs: ['--ozone-platform=wayland', '--password-store=gnome-libsecret'],
        timings: { lockHeartbeatSeconds: 1, verifyTimeoutSeconds: 3, verifyRetryAtSeconds: 2, verifyStableSeconds: 1 },
      });
      fs.rmSync(launchLog, { force: true });
      const result = spawnSync('setsid', ['bash', '-c', script], {
        env: { ...process.env, HOME: path.join(root, 'home'), CINDY_TEST_LAUNCH_LOG: launchLog },
        encoding: 'utf8', timeout: 15_000,
      });
      const wait = spawnSync('bash', ['-c', 'for i in {1..50}; do [[ -s "$1" ]] && exit 0; sleep 0.02; done; exit 1', 'wait', launchLog],
        { timeout: 3000 });
      expect(wait.status).toBe(0);
      const [pid, ...args] = fs.readFileSync(launchLog, 'utf8').trim().split('\n');
      try {
        expect(result.stderr).toBe('');
        expect(result.status).toBe(valid ? 0 : 1);
        expect(args).toEqual(['--ozone-platform=wayland', '--password-store=gnome-libsecret']);
        expect(fs.readlinkSync(path.join(prefix, 'current'))).toBe(valid ? 'releases/' + version + '-' + pkg.digest : before);
        expect(fs.existsSync(lockFilePath)).toBe(false);
        if (valid) {
          expect(fs.readFileSync(logPath, 'utf8')).toContain('PROCESS VERIFIED');
          expect(fs.readFileSync(path.join(root, 'cindy-relaunch.log'), 'utf8')).toContain('fake: started');
        }
      } finally {
        process.kill(Number(pid), 'SIGTERM');
      }
    }

    const current = fs.readlinkSync(path.join(prefix, 'current'));
    const pkg = packages.get('1.0.4')!;
    fs.rmSync(logPath, { force: true });
    const result = spawnSync('setsid', ['bash', '-c', buildLinuxUpdateScript({
      pid: 2147483647, debPath: pkg.file, sha256: pkg.digest, sizeBytes: pkg.size,
      exePath: path.join(prefix, current, 'Cindy'), lockFilePath, logPath,
      userInstallation: { prefix, current, region: 'global', version: '1.0.4' },
      timings: { lockHeartbeatSeconds: 1, verifyTimeoutSeconds: 6, verifyRetryAtSeconds: 2, verifyStableSeconds: 3 },
    })], {
      env: { ...process.env, HOME: path.join(root, 'home'), CINDY_TEST_LAUNCH_LOG: launchLog, CINDY_TEST_FAKE_EXIT: '1' },
      encoding: 'utf8', timeout: 15_000,
    });
    const log = fs.readFileSync(logPath, 'utf8');
    expect(result.stderr).toBe('');
    expect(log.match(/exited with code 1 /g)).toHaveLength(2);
    expect(log).toContain('    app: fake: ozone init failed');
    expect(log).toContain('retrying relaunch');
    expect(log).toContain('WARNING: relaunch not verified');
    expect(log).not.toContain('PROCESS VERIFIED');
  }, 30_000);
});
