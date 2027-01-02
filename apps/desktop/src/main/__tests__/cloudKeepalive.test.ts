import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureCloudKeepalive } from '../cloudKeepalive';
import { recognizeLinuxUserInstallationAsync } from '../linuxInstallation';

vi.mock('../linuxInstallation', () => ({ recognizeLinuxUserInstallationAsync: vi.fn() }));

const installation = { prefix: '/home/ubuntu/.local/opt/cindy-cn', current: 'releases/1.0.1-abc', region: 'cn' as const };

describe('ensureCloudKeepalive', () => {
  const runInstaller = vi.fn(async () => {});
  const options = {
    platform: 'linux' as NodeJS.Platform,
    isPackaged: true,
    exePath: `${installation.prefix}/${installation.current}/Cindy`,
    homeDir: '/home/ubuntu',
    uid: 1000,
    isUnattended: () => true,
    runInstaller,
  };

  beforeEach(() => {
    runInstaller.mockClear();
    vi.mocked(recognizeLinuxUserInstallationAsync).mockResolvedValue(installation);
  });

  it('installs the service from the running release on a cloud desktop', async () => {
    await expect(ensureCloudKeepalive(options)).resolves.toBe(true);
    expect(runInstaller).toHaveBeenCalledWith(
      path.join(installation.prefix, installation.current, 'resources', 'linux', 'cloud-keepalive.sh'),
      installation.prefix,
    );
  });

  it.each([
    ['an ordinary computer', { isUnattended: () => false }],
    ['another platform', { platform: 'darwin' as NodeJS.Platform }],
    ['a development build', { isPackaged: false }],
  ])('leaves %s alone', async (_name, change) => {
    await expect(ensureCloudKeepalive({ ...options, ...change })).resolves.toBe(false);
    expect(runInstaller).not.toHaveBeenCalled();
  });

  it('leaves a system package alone', async () => {
    vi.mocked(recognizeLinuxUserInstallationAsync).mockResolvedValue(null);
    await expect(ensureCloudKeepalive(options)).resolves.toBe(false);
    expect(runInstaller).not.toHaveBeenCalled();
  });
});

describe.skipIf(process.platform !== 'linux')('cloud-keepalive.sh', () => {
  const script = path.resolve(__dirname, '../../../resources/linux/cloud-keepalive.sh');
  const good = `releases/1.0.0-${'a'.repeat(64)}`;
  const bad = `releases/1.0.1-${'b'.repeat(64)}`;
  let root: string;
  let home: string;
  let prefix: string;
  let profile: string;
  let bin: string;
  let unit: string;
  let children: ChildProcess[];

  const inPrefix = (...parts: string[]) => path.join(prefix, ...parts);
  const readIfPresent = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  const started = () => readIfPresent(path.join(root, 'started')).split('\n').filter(Boolean);
  const current = () => fs.readlinkSync(inPrefix('current'));
  const environment = () => ({ HOME: home, PATH: `${bin}:/usr/bin:/bin`, BASH_ENV: path.join(root, 'behaviour.sh') });

  function stub(name: string, body: string) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }

  function copyBash(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync('/bin/bash', file);
    fs.chmodSync(file, 0o755);
  }

  async function run(mode: string): Promise<string> {
    const output = path.join(root, 'output');
    const fd = fs.openSync(output, 'w');
    const child = spawn('/bin/bash', [script, mode, prefix], {
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, CINDY_KEEPALIVE_TIMINGS: '0 0 1 1' },
      stdio: ['ignore', fd, fd],
    });
    await new Promise((resolve) => child.once('exit', resolve));
    fs.closeSync(fd);
    return fs.readFileSync(output, 'utf8');
  }

  function stopCindy() {
    for (const line of started()) {
      try { process.kill(Number(line.split(' ')[0]), 'SIGKILL'); } catch {}
    }
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-keepalive-test-'));
    home = path.join(root, 'home');
    prefix = path.join(home, '.local/opt/cindy-cn');
    profile = path.join(home, '.config/Cindy');
    bin = path.join(root, 'bin');
    unit = path.join(home, '.config/systemd/user/cindy-keepalive.service');
    children = [];
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(profile, { recursive: true });
    for (const release of [good, bad]) copyBash(inPrefix(release, 'Cindy'));
    fs.writeFileSync(inPrefix('.cindy-user-install'), 'cindy-user-install-v1:cn\n');
    fs.writeFileSync(inPrefix('launch'), `#!/bin/sh\nexec '${prefix}/current/Cindy' "$@"\n`, { mode: 0o755 });
    fs.symlinkSync(good, inPrefix('previous'));
    fs.symlinkSync(good, inPrefix('current'));
    fs.writeFileSync(path.join(root, 'behaviour.sh'), [
      'exe=$(readlink "/proc/$$/exe")',
      `case $exe in ${prefix}/releases/*) ;; *) return ;; esac`,
      `echo "$$ $exe" >> '${root}/started'`,
      `case $exe in ${prefix}/${bad}/*) exit 1 ;; esac`,
      'while :; do sleep 1; done',
    ].join('\n'));
    stub('systemd-run', 'while [ "$1" != -- ]; do shift; done; shift; exec "$@"');
    stub('systemctl', `echo "$*" >> '${root}/systemctl'; [ ! -e '${root}/no-systemd' ]`);
    copyBash(path.join(bin, 'xfce4-session'));
    children.push(spawn(path.join(bin, 'xfce4-session'), ['-c', 'while :; do sleep 1; done'], {
      env: environment(), stdio: 'ignore',
    }));
  });

  afterEach(() => {
    stopCindy();
    for (const child of children) child.kill('SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  });

  function activateBad() {
    fs.rmSync(inPrefix('current'));
    fs.symlinkSync(bad, inPrefix('current'));
  }

  it('starts Cindy after it stopped, and only then', async () => {
    await run('--check');
    expect(started()).toHaveLength(1);
    await run('--check');
    expect(started()).toHaveLength(1);
    expect(readIfPresent(inPrefix('.keepalive/worked')).trim()).toBe(good);
    stopCindy();
    await run('--check');
    expect(started()).toHaveLength(2);
  }, 30_000);

  it('does not mistake a Node program run with the same binary for Cindy', async () => {
    children.push(spawn(inPrefix(good, 'Cindy'), ['--norc', '-c', 'while :; do sleep 1; done'], {
      env: { PATH: '/usr/bin:/bin', ELECTRON_RUN_AS_NODE: '1' }, stdio: 'ignore',
    }));
    await run('--check');
    expect(started()).toHaveLength(1);
  }, 30_000);

  it('waits while an update is being installed and without a desktop session', async () => {
    for (const directory of ['.config/Cindy', '.config/CindyClient/cn-0123456789abcdef']) {
      const lock = path.join(home, directory, 'updates/.updating');
      fs.mkdirSync(path.dirname(lock), { recursive: true });
      fs.writeFileSync(lock, 'updating 1\n');
      await run('--check');
      expect(started()).toHaveLength(0);
      fs.rmSync(lock);
    }
    children[0].kill('SIGKILL');
    await new Promise((resolve) => children[0].once('exit', resolve));
    await run('--check');
    expect(started()).toHaveLength(0);
  }, 30_000);

  it('goes back to the previous release when a new one never starts', async () => {
    const database = path.join(profile, 'cindy-owner.db');
    fs.writeFileSync(database, '');
    fs.utimesSync(database, new Date(), new Date(Date.now() - 3_600_000));
    activateBad();
    for (let i = 0; i < 3; i += 1) await run('--check');
    expect(current()).toBe(bad);
    expect(await run('--check')).toContain('went back to 1.0.0');
    expect(current()).toBe(good);
    expect(fs.existsSync(inPrefix(bad))).toBe(false);
    expect(started().at(-1)).toContain(good);

    stopCindy();
    copyBash(inPrefix(bad, 'Cindy'));
    activateBad();
    await run('--check');
    await run('--check');
    expect(current()).toBe(good);
  }, 60_000);

  function openDatabase(directory: string) {
    const database = path.join(home, directory, 'cindy-owner.db');
    fs.mkdirSync(path.dirname(database), { recursive: true });
    fs.writeFileSync(database, '');
    fs.utimesSync(database, new Date(), new Date(Date.now() + 5_000));
  }

  it.each([
    ['has opened its database', () => openDatabase('.config/Cindy')],
    ['has opened a database that moved to the Host', () => openDatabase('.config/CindyHost/cn')],
    ['has opened the database of an unattended Host', () => openDatabase('.cindy-host-unattended/cn/profile')],
    ['worked on this machine before', () => {
      fs.mkdirSync(inPrefix('.keepalive'), { recursive: true });
      fs.writeFileSync(inPrefix('.keepalive/worked'), `${bad}\n`);
    }],
  ])('keeps a release that %s', async (_name, prepare) => {
    activateBad();
    prepare();
    for (let i = 0; i < 4; i += 1) await run('--check');
    expect(current()).toBe(bad);
    expect(started()).toHaveLength(4);
    await run('--check');
    expect(started()).toHaveLength(4);
  }, 60_000);

  it('does not blame the release when the desktop session cannot start programs', async () => {
    activateBad();
    stub('systemd-run', 'exit 1');
    for (let i = 0; i < 4; i += 1) await run('--check');
    expect(current()).toBe(bad);
  }, 60_000);

  it('enables the service once and keeps a copy outside the releases', async () => {
    await run('--install');
    children.push(spawn('/bin/bash', [inPrefix('keepalive'), '--check', prefix], {
      env: { ...environment(), CINDY_KEEPALIVE_TIMINGS: '0 0 1 1' }, stdio: 'ignore',
    }));
    await vi.waitFor(() => expect(started()).toHaveLength(1), { timeout: 10_000 });
    expect(fs.readFileSync(unit, 'utf8')).toContain(`ExecStart=/bin/bash ${prefix}/keepalive --watch ${prefix}\n`);
    fs.writeFileSync(unit, fs.readFileSync(unit, 'utf8').replace('RestartSec=30', 'RestartSec=5'));
    await run('--install');
    expect(readIfPresent(path.join(root, 'systemctl')).split('\n').filter(Boolean)).toEqual([
      '--user daemon-reload',
      '--user enable --now cindy-keepalive.service',
      '--user daemon-reload',
      '--user try-restart cindy-keepalive.service',
    ]);
  }, 30_000);

  it('tries again at the next start when the service could not be enabled', async () => {
    fs.writeFileSync(path.join(root, 'no-systemd'), '');
    await run('--install');
    expect(fs.existsSync(unit)).toBe(false);
  });
});
