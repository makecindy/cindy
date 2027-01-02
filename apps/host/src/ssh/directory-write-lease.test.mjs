import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MANAGED_CONFIG_MARKER, readSshConfigDetailed } from '@cindy/maker-remote-ssh';
import {
  readSshHostPrefsSnapshot, updateSshHostPrefsSync,
} from '../../../desktop/src/main/remote-ssh/sshHostPrefsCore.ts';
import { renderCindyKnownHosts } from '../../../desktop/src/main/ssh-access/knownHostsFile.ts';
import { withSecurityBoundaryLock } from '../../../desktop/src/main/device-link/crossProcessLock.ts';
import { directoryChainsAreLocal, prepareWindowsVolumeCheck } from './directory-local-filesystem.ts';
import { checkSshDirectoryLocation, sshDirectoryPaths, withSshDirectoryWriteLease } from './directory-write-lease.ts';
import { handleLockedSshDeviceHostsRequest } from '../../../desktop/src/main/remote-ssh/sshDirectoryActionsCore.ts';
import { sshDirectoryWriterLockPath } from '../../../desktop/src/main/remote-ssh/sshDirectoryWriterLockCore.ts';

const logger = { warn() {} };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-ssh-directory-'));
  const homeDir = path.join(root, 'home');
  const profileDir = path.join(root, 'one');
  const other = path.join(root, 'two');
  const stateDir = path.join(homeDir, '.cindy', '.locks');
  for (const dir of [path.join(homeDir, '.ssh'), profileDir, other, stateDir]) fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let generation = 0;
  let launchGeneration = 0;
  const options = {
    homeDir, profileDir, accountInfo: () => ({ homedir: homeDir }),
    captureWriteAdmission() {
      const captured = generation;
      return () => {
        if (generation !== captured) throw new Error('Owner or hold generation changed');
      };
    },
    captureLaunchFence() {
      const captured = launchGeneration;
      return {
        profileDirs: [profileDir, other],
        assertCurrent() {
          if (launchGeneration !== captured) throw new Error('Launch exclusion lost');
        },
      };
    },
  };
  return {
    homeDir, profileDir, other, stateDir, options,
    files: sshDirectoryPaths(profileDir, homeDir),
    revokeWrite: () => generation++,
    revokeFence: () => launchGeneration++,
  };
}

async function child(t, source, args = []) {
  const proc = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source, ...args], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(proc, 'exit');
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill();
    await exited;
  });
  const message = await Promise.race([
    once(proc, 'message').then(([value]) => value),
    exited.then(([code]) => assert.fail(`Child exited before its receipt: ${code}`)),
  ]);
  return { proc, message, exited };
}

const patch = (hostId, values) => ({ type: 'patch', hostId, patch: values });

test('SSH directory: default off and a clear scan cannot replace launch exclusion', async t => {
  const f = fixture(t);
  const reject = () => assert.fail('Takeover unexpectedly began');
  const { homeDir, profileDir, captureWriteAdmission } = f.options;
  await assert.rejects(withSshDirectoryWriteLease({ homeDir, profileDir, captureWriteAdmission }, reject),
    { reason: 'disabled' });
  await assert.rejects(withSshDirectoryWriteLease({ ...f.options, captureLaunchFence: () => null }, reject),
    { reason: 'disabled' });
  const sshDir = path.dirname(f.files.userConfig);
  await assert.rejects(withSshDirectoryWriteLease({
    ...f.options, accountInfo: () => ({ homedir: sshDir }),
  }, reject), { reason: 'unavailable' });
  assert.deepEqual(fs.readdirSync(sshDir), []);
  assert.deepEqual(fs.readdirSync(f.profileDir), []);
});

test('SSH directory: physical ancestor blocks state and profile aliases inside SSH', async t => {
  const f = fixture(t);
  const sshDir = fs.realpathSync(path.dirname(f.files.userConfig));
  const nested = path.join(sshDir, 'inside');
  fs.mkdirSync(nested);
  const linkAlias = path.join(path.dirname(f.homeDir), 'inside-alias');
  fs.symlinkSync(nested, linkAlias, 'junction');
  const aliases = [linkAlias];
  if (process.platform === 'darwin') {
    const dataPath = path.join('/System/Volumes/Data', nested);
    if (fs.existsSync(dataPath) && fs.realpathSync(dataPath) !== nested) {
      const stat = fs.statSync(nested, { bigint: true });
      const alias = fs.statSync(dataPath, { bigint: true });
      assert.deepEqual([alias.dev, alias.ino], [stat.dev, stat.ino]);
      aliases.push(dataPath);
      t.diagnostic('APFS Data-volume alias exercised');
    }
  }
  const published = [];
  const link = fsp.link;
  t.mock.method(fsp, 'link', async (source, target) => {
    published.push(target);
    return link(source, target);
  });
  for (const dir of aliases) {
    const invalidOptions = [
      { ...f.options, accountInfo: () => ({ homedir: dir }) },
      { ...f.options, profileDir: dir },
    ];
    for (const options of invalidOptions) {
      const settled = await Promise.allSettled([withSshDirectoryWriteLease(options, async lease => {
        await lease.commitPreferences(patch('probe', { autoConnect: true }), logger);
      })]);
      assert.deepEqual(published, []);
      assert.equal(settled[0]?.status, 'rejected');
      assert.equal(settled[0]?.reason.reason, 'unavailable');
      assert.deepEqual(fs.readdirSync(sshDir, { recursive: true }), ['inside']);
    }
  }
});

test('SSH directory: independent network mounts cannot prove physical separation', async t => {
  const outcomes = [];
  for (const location of ['stateDir', 'profileDir']) {
    const f = fixture(t);
    const sshDir = fs.realpathSync(path.dirname(f.files.userConfig));
    const alias = fs.realpathSync(f[location]);
    const stat = fs.statSync;
    const statfs = fs.statfsSync;
    const link = fsp.link;
    let publications = 0;
    const identity = t.mock.method(fs, 'statSync', (file, options) => {
      const value = stat(file, options);
      if (file !== alias || !options?.bigint) return value;
      return Object.assign(Object.create(value), { dev: value.dev + 17n, ino: value.ino + 29n });
    });
    const filesystem = t.mock.method(fs, 'statfsSync', (file, options) => {
      const value = statfs(file, options);
      if (file !== sshDir && file !== alias) return value;
      return { ...value, type: options?.bigint ? 0x6969n : 0x6969 };
    });
    const publish = t.mock.method(fsp, 'link', async (source, target) => {
      publications++;
      return link(source, target);
    });
    try {
      const result = await withSshDirectoryWriteLease(f.options, async () => 'admitted')
        .catch(error => error.reason);
      outcomes.push({ location, result, publications });
    } finally {
      publish.mock.restore();
      filesystem.mock.restore();
      identity.mock.restore();
    }
  }
  assert.deepEqual(outcomes, [
    { location: 'stateDir', result: 'unavailable', publications: 0 },
    { location: 'profileDir', result: 'unavailable', publications: 0 },
  ]);
});

test('SSH directory: incomplete ancestor or filesystem evidence is unavailable before publication', async t => {
  const stat = fs.statSync;
  const statfs = fs.statfsSync;
  const f = fixture(t);
  const ancestor = fs.realpathSync(path.dirname(f.homeDir));
  const published = t.mock.method(fsp, 'link', () => assert.fail('Unexpected lock publication'));
  const fail = Object.assign(new Error('fixture metadata unavailable'), { code: 'EIO' });
  const modes = ['ancestor error', 'zero inode'];
  if (process.platform !== 'darwin') modes.push('unproven cross-device');
  if (process.platform !== 'win32') modes.push('type error', 'unknown type');
  for (const mode of modes) {
    const identity = t.mock.method(fs, 'statSync', (file, options) => {
      if (file === ancestor && options?.bigint && mode === 'ancestor error') throw fail;
      const value = stat(file, options);
      if (file === ancestor && options?.bigint && mode === 'zero inode') {
        return Object.assign(Object.create(value), { ino: 0n });
      }
      if (file === fs.realpathSync(f.stateDir) && options?.bigint && mode === 'unproven cross-device') {
        return Object.assign(Object.create(value), { dev: value.dev + 17n });
      }
      return value;
    });
    const filesystem = t.mock.method(fs, 'statfsSync', (file, options) => {
      if (file === ancestor && mode === 'type error') throw fail;
      const value = statfs(file, options);
      if (file === ancestor && mode === 'unknown type') return { ...value, type: 0n };
      return value;
    });
    try {
      await assert.rejects(withSshDirectoryWriteLease(f.options, () => assert.fail('Unexpected lease')),
        { reason: 'unavailable' }, mode);
    } finally {
      filesystem.mock.restore();
      identity.mock.restore();
    }
  }
  assert.equal(published.mock.callCount(), 0);
});

for (const platform of ['linux', 'darwin']) {
  test(`SSH directory: independent local volumes for state and profile on ${platform}`, async t => {
    const f = fixture(t);
    const state = '/state';
    const physical = new Map([[path.dirname(f.files.userConfig), '/ssh'], [f.stateDir, state], [f.profileDir, '/profile']]);
    t.mock.method(fs, 'realpathSync', file => physical.get(file) ?? file);
    const inodes = new Map([['/', 1n], ['/ssh', 2n], [state, 3n], ['/profile', 4n]]);
    const stat = file => ({ dev: file === state ? 2050n : 2049n, ino: inodes.get(file), isDirectory: () => true });
    t.mock.method(fs, 'statSync', stat);
    t.mock.method(fs, 'statfsSync', file => ({ type: platform === 'darwin' ? 26n : file === state ? 0x01021994n : 0xef53n }));
    t.mock.method(fs, 'readFileSync', () => '1 0 8:1 / / rw - ext4 /dev/test rw\n2 1 8:2 / /state rw - tmpfs tmpfs rw\n');
    const location = await checkSshDirectoryLocation(f.options, platform);
    location.assertCurrent();
  });
}

test('SSH directory: Darwin accepts HFS+ and APFS filesystem types', t => {
  const root = { path: '/', dev: 1n, ino: 2n };
  let type;
  t.mock.method(fs, 'statfsSync', () => ({ type }));
  for (const [signature, expected] of [[25n, true], [26n, true], [17n, false]]) {
    type = signature;
    assert.equal(directoryChainsAreLocal([[root]], 'darwin'), expected);
  }
});

test('SSH directory: Darwin checks type 28 against the system volume once per verification', t => {
  const chain = [{ path: '/dir' }, { path: '/' }];
  let systemType = 28n;
  let reads = 0;
  t.mock.method(fs, 'statfsSync', file => {
    if (file === '/') reads++;
    return { type: file === '/' ? systemType : 28n };
  });
  assert.equal(directoryChainsAreLocal([chain, chain], 'darwin'), true);
  assert.equal(reads, 3);
  systemType = 26n;
  assert.equal(directoryChainsAreLocal([chain], 'darwin'), false);
});

test('SSH directory: Linux mount evidence distinguishes filesystem names and subdirectory mounts', t => {
  let mountType = 'ext4';
  let mountRoot = '/';
  let magic = 0xef53n;
  t.mock.method(fs, 'readFileSync', (file) => {
    assert.equal(file, '/proc/self/mountinfo');
    return `1 0 8:1 ${mountRoot} / rw - ${mountType} /dev/fixture rw\n`;
  });
  t.mock.method(fs, 'statfsSync', () => ({ type: magic }));
  const directories = [[{ path: '/profile', dev: 2049n, ino: 12n }, { path: '/', dev: 2049n, ino: 2n }]];
  for (const [type, signature] of [
    ['ext4', 0xef53n], ['xfs', 0x58465342n], ['btrfs', 0x9123683en], ['tmpfs', 0x01021994n],
  ]) {
    mountType = type;
    magic = signature;
    assert.equal(directoryChainsAreLocal(directories, 'linux'), true, type);
  }
  mountType = 'ext3';
  magic = 0xef53n;
  assert.equal(directoryChainsAreLocal(directories, 'linux'), false);
  mountType = 'ext4';
  mountRoot = '/mounted-subdirectory';
  assert.equal(directoryChainsAreLocal(directories, 'linux'), false);
});

test('SSH directory: Linux btrfs accepts subvolume mounts and anonymous device numbers when statfs confirms btrfs', async t => {
  let mountinfo = '';
  let magic = 0x9123683en;
  t.mock.method(fs, 'readFileSync', (file) => {
    assert.equal(file, '/proc/self/mountinfo');
    return mountinfo;
  });
  t.mock.method(fs, 'statfsSync', () => ({ type: magic }));

  const btrfsChain = [[
    { path: '/home/user/.ssh', dev: 40n, ino: 258n },
    { path: '/home/user', dev: 40n, ino: 257n },
    { path: '/home', dev: 40n, ino: 256n },
    { path: '/', dev: 38n, ino: 256n },
  ]];

  mountinfo = [
    '1 0 0:32 /root / rw,relatime shared:1 - btrfs /dev/nvme0n1p3 rw,subvol=/root',
    '2 1 0:33 /home /home rw,relatime shared:2 - btrfs /dev/nvme0n1p3 rw,subvol=/home',
    '',
  ].join('\n');
  assert.equal(directoryChainsAreLocal(btrfsChain, 'linux'), true);

  magic = 0xef53n;
  assert.equal(directoryChainsAreLocal(btrfsChain, 'linux'), false);

  magic = 0x6969n;
  assert.equal(directoryChainsAreLocal(btrfsChain, 'linux'), false);

  magic = 0x9123683en;
  mountinfo = '1 0 0:32 / / rw,relatime shared:1 - btrfs /dev/nvme0n1p3 rw\n';
  assert.equal(directoryChainsAreLocal(btrfsChain, 'linux'), true);

  magic = 0xef53n;
  assert.equal(directoryChainsAreLocal(btrfsChain, 'linux'), false);

  magic = 0x9123683en;
  mountinfo = [
    '1 0 0:32 /root / rw,relatime shared:1 - btrfs /dev/nvme0n1p3 rw,subvol=/root',
    '2 1 0:33 /home /home rw,relatime shared:2 - btrfs /dev/nvme0n1p3 rw,subvol=/home',
    '3 2 0:34 /alt-home /home rw,relatime shared:3 - btrfs /dev/nvme0n1p3 rw,subvol=/alt-home',
    '',
  ].join('\n');
  assert.equal(directoryChainsAreLocal(btrfsChain, 'linux'), false);

  const ext4Chain = [[{ path: '/home/user', dev: 2049n, ino: 12n }, { path: '/home', dev: 2049n, ino: 6n }, { path: '/', dev: 2049n, ino: 2n }]];
  magic = 0xef53n;
  mountinfo = '1 0 8:1 / / rw - ext4 /dev/nvme0n1p3 rw\n';
  assert.equal(directoryChainsAreLocal(ext4Chain, 'linux'), true);

  mountinfo = '1 0 8:2 / / rw - ext4 /dev/nvme0n1p3 rw\n';
  assert.equal(directoryChainsAreLocal(ext4Chain, 'linux'), false);

  mountinfo = [
    '1 0 8:1 / / rw - ext4 /dev/nvme0n1p3 rw',
    '2 1 8:1 /sub/home /home rw - ext4 /dev/nvme0n1p3 rw',
    '',
  ].join('\n');
  assert.equal(directoryChainsAreLocal(ext4Chain, 'linux'), false);

  const f = fixture(t);
  const physical = new Map([
    [path.dirname(f.files.userConfig), '/home/user/.ssh'],
    [f.profileDir, '/home/user/.config/Cindy'],
    [f.stateDir, '/home/user/.cindy/.locks'],
  ]);
  const inodes = new Map([
    ['/', 256n],
    ['/home', 256n],
    ['/home/user', 257n],
    ['/home/user/.ssh', 258n],
    ['/home/user/.config', 259n],
    ['/home/user/.config/Cindy', 260n],
    ['/home/user/.cindy', 261n],
    ['/home/user/.cindy/.locks', 262n],
  ]);
  t.mock.method(fs, 'realpathSync', file => physical.get(file) ?? file);
  t.mock.method(fs, 'statSync', file => ({
    dev: file === '/' ? 38n : 40n,
    ino: inodes.get(file),
    isDirectory: () => true,
  }));
  magic = 0x9123683en;
  mountinfo = [
    '1 0 0:32 /root / rw,relatime shared:1 - btrfs /dev/nvme0n1p3 rw,subvol=/root',
    '2 1 0:33 /home /home rw,relatime shared:2 - btrfs /dev/nvme0n1p3 rw,subvol=/home',
    '',
  ].join('\n');
  const location = await checkSshDirectoryLocation(f.options, 'linux');
  location.assertCurrent();
});

test('SSH directory: Linux btrfs rejects bind mounts and subvolumes overlapping SSH directory', async t => {
  let mountinfo = '';
  t.mock.method(fs, 'readFileSync', (file) => {
    assert.equal(file, '/proc/self/mountinfo');
    return mountinfo;
  });
  t.mock.method(fs, 'statfsSync', () => ({ type: 0x9123683en }));

  const f = fixture(t);
  const sshPath = path.dirname(f.files.userConfig);
  const physical = new Map([
    [sshPath, '/home/user/.ssh'],
    [f.profileDir, '/tmp/profile'],
    [f.stateDir, '/home/user/.cindy/.locks'],
  ]);
  const inodes = new Map([
    ['/', 256n],
    ['/home', 256n],
    ['/home/user', 257n],
    ['/home/user/.ssh', 258n],
    ['/home/user/.config', 259n],
    ['/home/user/.config/Cindy', 260n],
    ['/home/user/.cindy', 261n],
    ['/home/user/.cindy/.locks', 262n],
    ['/tmp', 270n],
    ['/tmp/profile', 299n],
  ]);
  const realpath = fs.realpathSync;
  const lstat = fs.lstatSync;
  let sshMissing = false;
  const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  t.mock.method(fs, 'realpathSync', file => {
    if (sshMissing && file === sshPath) throw enoent;
    if (sshMissing && file === path.dirname(sshPath)) return '/home/user';
    return physical.get(file) ?? realpath(file);
  });
  t.mock.method(fs, 'lstatSync', (file, options) => {
    if (sshMissing && file === sshPath) throw enoent;
    return lstat(file, options);
  });
  t.mock.method(fs, 'statSync', file => ({
    dev: file === '/' || file === '/tmp' ? 38n : 40n,
    ino: inodes.get(file),
    isDirectory: () => true,
  }));

  mountinfo = [
    '1 0 0:32 /root / rw,relatime shared:1 - btrfs /dev/nvme0n1p3 rw,subvol=/root',
    '2 1 0:33 /home /home rw,relatime shared:2 - btrfs /dev/nvme0n1p3 rw,subvol=/home',
    '3 1 0:33 /home/user/.ssh/inside /tmp/profile rw,relatime shared:3 - btrfs /dev/nvme0n1p3 rw,subvol=/home',
    '',
  ].join('\n');
  await assert.rejects(checkSshDirectoryLocation(f.options, 'linux'), { reason: 'unavailable' });

  mountinfo = [
    '1 0 0:32 /root / rw,relatime shared:1 - btrfs /dev/nvme0n1p3 rw,subvol=/root',
    '2 1 0:33 /home /home rw,relatime shared:2 - btrfs /dev/nvme0n1p3 rw,subvol=/home',
    '3 1 0:33 /home/user/.ssh/inside /tmp/profile rw,relatime shared:3 - btrfs /dev/nvme0n1p3 rw',
    '',
  ].join('\n');
  await assert.rejects(checkSshDirectoryLocation(f.options, 'linux'), { reason: 'unavailable' });

  mountinfo = [
    '1 0 0:32 /root / rw,relatime shared:1 - btrfs /dev/nvme0n1p3 rw,subvol=/root',
    '2 1 0:33 /home /home rw,relatime shared:2 - btrfs /dev/nvme0n1p3 rw,subvol=/home',
    '3 1 0:35 /home/user/.ssh/inside /tmp/profile rw,relatime shared:3 - btrfs /dev/nvme0n1p3 rw,subvol=/home/user/.ssh/inside',
    '',
  ].join('\n');
  inodes.set('/tmp/profile', 256n);
  await assert.rejects(checkSshDirectoryLocation(f.options, 'linux'), { reason: 'unavailable' });

  physical.set(f.profileDir, '/home/user/.config/Cindy');
  mountinfo = [
    '1 0 0:32 /root / rw,relatime shared:1 - btrfs /dev/nvme0n1p3 rw,subvol=/root',
    '2 1 0:33 /home /home rw,relatime shared:2 - btrfs /dev/nvme0n1p3 rw',
    '',
  ].join('\n');
  await assert.rejects(checkSshDirectoryLocation(f.options, 'linux'), { reason: 'unavailable' });

  sshMissing = true;
  mountinfo = [
    '1 0 0:32 /root / rw,relatime shared:1 - btrfs /dev/nvme0n1p3 rw,subvol=/root',
    '2 1 0:33 /home /home rw,relatime shared:2 - btrfs /dev/nvme0n1p3 rw,subvol=/home',
    '',
  ].join('\n');
  const location = await checkSshDirectoryLocation(f.options, 'linux', { allowMissingSshDir: true });
  location.assertCurrent();
});

test('SSH directory: Linux btrfs overlap check distinguishes independent btrfs filesystems and rejects same-filesystem aliases', async t => {
  let mountinfo = '';
  const sysfsFiles = new Map();
  const sysfsDirs = new Map();
  t.mock.method(fs, 'readFileSync', (file) => {
    if (file === '/proc/self/mountinfo') return mountinfo;
    if (sysfsFiles.has(file)) return sysfsFiles.get(file);
    throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
  });
  const readdir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, options) => {
    if (dir === '/sys/fs/btrfs' || String(dir).startsWith('/sys/fs/btrfs/')) {
      if (sysfsDirs.has(dir)) return sysfsDirs.get(dir);
      throw Object.assign(new Error(`ENOENT: ${dir}`), { code: 'ENOENT' });
    }
    return readdir(dir, options);
  });
  let fsMagic = 0x9123683en;
  t.mock.method(fs, 'statfsSync', () => ({ type: fsMagic }));

  const f = fixture(t);
  const sshPath = path.dirname(f.files.userConfig);
  const physical = new Map([
    [sshPath, '/home/user/.ssh'],
    [f.profileDir, '/home/user/.config/Cindy'],
    [f.stateDir, '/home/user/.cindy/.locks'],
  ]);
  const inodes = new Map([
    ['/', 256n],
    ['/home', 256n],
    ['/home/user', 257n],
    ['/home/user/.ssh', 256n],
    ['/home/user/.config', 259n],
    ['/home/user/.config/Cindy', 260n],
    ['/home/user/.cindy', 261n],
    ['/home/user/.cindy/.locks', 262n],
    ['/tmp', 270n],
    ['/tmp/profile', 256n],
  ]);
  const blockDevices = new Map();
  let fixedDirDev = null;
  const realpath = fs.realpathSync;
  t.mock.method(fs, 'realpathSync', file => physical.get(file) ?? realpath(file));
  t.mock.method(fs, 'statSync', file => {
    if (blockDevices.has(file)) {
      return {
        dev: 5n,
        ino: 1n,
        rdev: blockDevices.get(file),
        isDirectory: () => false,
        isBlockDevice: () => true,
      };
    }
    if (!inodes.has(file)) throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
    return {
      dev: fixedDirDev ?? (file === '/' || file === '/tmp' ? 38n : file === '/home/user/.ssh' ? 45n : 40n),
      ino: inodes.get(file),
      isDirectory: () => true,
      isBlockDevice: () => false,
    };
  });

  mountinfo = [
    '1 0 0:32 /root / rw,relatime shared:1 - btrfs /dev/fixture-root rw,subvol=/root',
    '2 1 0:33 /home /home rw,relatime shared:2 - btrfs /dev/fixture-root rw,subvol=/home',
    '3 2 0:45 / /home/user/.ssh rw,relatime shared:3 - btrfs /dev/fixture-ssh rw,subvol=/',
    '',
  ].join('\n');
  await assert.rejects(checkSshDirectoryLocation(f.options, 'linux'), { reason: 'unavailable' });

  physical.set(f.profileDir, '/tmp/profile');
  mountinfo = [
    '1 0 0:32 /root / rw,relatime shared:1 - btrfs /dev/fixture-root rw,subvol=/root',
    '2 1 0:33 /home /home rw,relatime shared:2 - btrfs /dev/fixture-root rw,subvol=/home',
    '3 2 0:45 / /home/user/.ssh rw,relatime shared:3 - btrfs /dev/fixture-ssh rw,subvol=/',
    '4 1 0:46 /inside /tmp/profile rw,relatime shared:4 - btrfs /dev/fixture-ssh rw,subvol=/inside',
    '',
  ].join('\n');
  await assert.rejects(checkSshDirectoryLocation(f.options, 'linux'), { reason: 'unavailable' });

  blockDevices.set('/dev/fixture-ssh', 2049n);
  blockDevices.set('/dev/disk/by-uuid/same-ssh', 2049n);
  blockDevices.set('/dev/fixture-root', 2065n);
  mountinfo = [
    '1 0 0:32 /root / rw,relatime shared:1 - btrfs /dev/fixture-root rw,subvol=/root',
    '2 1 0:33 /home /home rw,relatime shared:2 - btrfs /dev/fixture-root rw,subvol=/home',
    '3 2 0:45 / /home/user/.ssh rw,relatime shared:3 - btrfs /dev/fixture-ssh rw,subvol=/',
    '4 1 0:46 /inside /tmp/profile rw,relatime shared:4 - btrfs /dev/disk/by-uuid/same-ssh rw,subvol=/inside',
    '',
  ].join('\n');
  await assert.rejects(checkSshDirectoryLocation(f.options, 'linux'), { reason: 'unavailable' });

  const sharedUuid = '11111111-2222-3333-4444-555555555555';
  const otherUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  blockDevices.set('/dev/fixture-raid-a', 2049n);
  blockDevices.set('/dev/fixture-raid-b', 2065n);
  blockDevices.set('/dev/fixture-other', 2081n);
  sysfsDirs.set('/sys/fs/btrfs', [sharedUuid, otherUuid]);
  sysfsDirs.set(`/sys/fs/btrfs/${sharedUuid}/devices`, ['sda1', 'sdb1']);
  sysfsDirs.set(`/sys/fs/btrfs/${otherUuid}/devices`, ['sdc1']);
  sysfsFiles.set(`/sys/fs/btrfs/${sharedUuid}/devices/sda1/dev`, '8:1\n');
  sysfsFiles.set(`/sys/fs/btrfs/${sharedUuid}/devices/sdb1/dev`, '8:17\n');
  sysfsFiles.set(`/sys/fs/btrfs/${otherUuid}/devices/sdc1/dev`, '8:33\n');

  mountinfo = [
    '1 0 0:32 /root / rw,relatime shared:1 - btrfs /dev/fixture-other rw,subvol=/root',
    '2 1 0:33 /home /home rw,relatime shared:2 - btrfs /dev/fixture-other rw,subvol=/home',
    '3 2 0:45 / /home/user/.ssh rw,relatime shared:3 - btrfs /dev/fixture-raid-a rw,subvol=/',
    '4 1 0:46 /inside /tmp/profile rw,relatime shared:4 - btrfs /dev/fixture-raid-b rw,subvol=/inside',
    '',
  ].join('\n');
  await assert.rejects(checkSshDirectoryLocation(f.options, 'linux'), { reason: 'unavailable' });

  physical.set(f.profileDir, '/home/user/.config/Cindy');
  mountinfo = [
    '1 0 0:32 /root / rw,relatime shared:1 - btrfs /dev/fixture-other rw,subvol=/root',
    '2 1 0:33 /home /home rw,relatime shared:2 - btrfs /dev/fixture-other rw,subvol=/home',
    '3 2 0:45 / /home/user/.ssh rw,relatime shared:3 - btrfs /dev/fixture-raid-a rw,subvol=/',
    '',
  ].join('\n');
  const distinctByUuid = await checkSshDirectoryLocation(f.options, 'linux');
  distinctByUuid.assertCurrent();

  sysfsDirs.clear();
  sysfsFiles.clear();
  assert.throws(() => distinctByUuid.assertCurrent(), { reason: 'unavailable' });

  physical.set(f.profileDir, '/tmp/profile');
  mountinfo = [
    '1 0 0:32 /root / rw,relatime shared:1 - btrfs /dev/fixture-other rw,subvol=/root',
    '2 1 0:33 /home /home rw,relatime shared:2 - btrfs /dev/fixture-other rw,subvol=/home',
    '3 2 0:45 / /home/user/.ssh rw,relatime shared:3 - btrfs /dev/fixture-raid-a rw,subvol=/',
    '4 1 0:46 /inside /tmp/profile rw,relatime shared:4 - btrfs /dev/fixture-raid-b rw,subvol=/inside',
    '',
  ].join('\n');
  await assert.rejects(checkSshDirectoryLocation(f.options, 'linux'), { reason: 'unavailable' });

  sysfsDirs.set('/sys/fs/btrfs', [sharedUuid]);
  sysfsDirs.set(`/sys/fs/btrfs/${sharedUuid}/devices`, ['sda1']);
  sysfsFiles.set(`/sys/fs/btrfs/${sharedUuid}/devices/sda1/dev`, '8:1\n');
  await assert.rejects(checkSshDirectoryLocation(f.options, 'linux'), { reason: 'unavailable' });
  physical.set(f.profileDir, '/home/user/.config/Cindy');
  mountinfo = [
    '1 0 0:32 /root / rw,relatime shared:1 - btrfs /dev/fixture-other rw,subvol=/root',
    '2 1 0:33 /home /home rw,relatime shared:2 - btrfs /dev/fixture-other rw,subvol=/home',
    '3 2 0:45 / /home/user/.ssh rw,relatime shared:3 - btrfs /dev/fixture-raid-a rw,subvol=/',
    '',
  ].join('\n');
  assert.throws(() => distinctByUuid.assertCurrent(), { reason: 'unavailable' });

  sysfsDirs.clear();
  sysfsFiles.clear();
  inodes.set('/home/user/.ssh', 258n);
  mountinfo = [
    '1 0 0:32 /root / rw,relatime shared:1 - btrfs /dev/fixture-other rw,subvol=/root',
    '2 1 0:33 /home /home rw,relatime shared:2 - btrfs /dev/fixture-other rw,subvol=/home',
    '',
  ].join('\n');
  const normalBtrfsWithoutSysfs = await checkSshDirectoryLocation(f.options, 'linux');
  normalBtrfsWithoutSysfs.assertCurrent();

  fsMagic = 0xef53n;
  fixedDirDev = 2049n;
  mountinfo = '1 0 8:1 / / rw - ext4 /dev/fixture-ext4 rw\n';
  const ext4WithoutSysfs = await checkSshDirectoryLocation(f.options, 'linux');
  ext4WithoutSysfs.assertCurrent();
});

test('SSH directory: one asynchronous Windows volume query per operation and none during rechecks', async t => {
  const root = { path: 'C:\\', dev: 0xfedcba98n, ino: 2n };
  const state = { path: 'C:\\state', dev: root.dev, ino: 3n };
  const other = { path: 'D:\\', dev: 2n, ino: 2n };
  const chains = [[state, root], [root], [other]];
  const result = 'C: FEDC-BA98\r\nD: 00000002\r\n';
  let finish;
  t.mock.method(childProcess, 'execFileSync', () => assert.fail('Unexpected synchronous Windows volume query'));
  const query = t.mock.method(childProcess, 'execFile', (_file, _args, options, callback) => {
    assert.deepEqual(JSON.parse(options.env.CINDY_SSH_PROBE_DRIVES), ['C:', 'D:']);
    assert.equal(options.windowsHide, true);
    assert.equal(options.timeout, 5000);
    finish = callback;
  });
  const pending = prepareWindowsVolumeCheck(chains, { preferPowerShell: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(query.mock.callCount(), 1);
  finish(null, result);
  const verify = await pending;
  for (let i = 0; i < 3; i++) assert.equal(verify(chains), true);
  assert.equal(verify([[{ ...state, dev: 2n }, root]]), false);
  assert.equal(verify([[{ ...root, dev: 3n }]]), false);
  assert.equal(verify([[{ ...root, path: '\\\\server\\share\\' }]]), false);
  assert.equal(query.mock.callCount(), 1);
  for (const [error, output] of [[new Error('timeout'), ''], [null, 'C: 12345678\nD: 00000002'],
    [null, 'C: FEDCBA98'], [null, 'unknown']]) {
    const next = prepareWindowsVolumeCheck(chains, { preferPowerShell: true });
    finish(error, output);
    await assert.rejects(next);
  }
  assert.equal(query.mock.callCount(), 5);
});

test('SSH directory: native Windows volume query verifies local drive without spawning PowerShell', { skip: process.platform !== 'win32' }, async t => {
  const driveRoot = path.parse(process.cwd()).root;
  const stat = fs.statSync(driveRoot, { bigint: true });
  const root = { path: driveRoot, dev: stat.dev, ino: stat.ino };
  const chains = [[root]];
  const execFileMock = t.mock.method(childProcess, 'execFile', () => assert.fail('Unexpected PowerShell fallback'));
  const execFileSyncMock = t.mock.method(childProcess, 'execFileSync', () => assert.fail('Unexpected synchronous query'));
  const verify = await prepareWindowsVolumeCheck(chains);
  assert.equal(verify(chains), true);
  assert.equal(verify([[{ ...root, dev: stat.dev + 1n }]]), false);
  assert.equal(execFileMock.mock.callCount(), 0);
  assert.equal(execFileSyncMock.mock.callCount(), 0);
  await assert.rejects(prepareWindowsVolumeCheck([[{ ...root, dev: stat.dev + 1n }]]), /Unverified volume serial/);
});

test('SSH directory: one OS account serializes independent SSH homes and profiles across processes', async t => {
  const f = fixture(t);
  let expired;
  await withSshDirectoryWriteLease(f.options, async lease => {
    expired = lease;
    const sshDir = path.dirname(f.files.userConfig);
    assert.deepEqual(fs.readdirSync(sshDir), []);
    assert.deepEqual(fs.readdirSync(f.stateDir), ['ssh-directory-writer.lock']);
    const secondHome = path.join(path.dirname(f.homeDir), 'other-home');
    fs.mkdirSync(path.join(secondHome, '.ssh'), { recursive: true });
    const contender = await child(t, `
      const [, moduleUrl, homeDir, profileDir, accountHome] = process.argv;
      const { withSshDirectoryWriteLease } = await import(moduleUrl);
      try {
        await withSshDirectoryWriteLease({
          homeDir, profileDir, accountInfo: () => ({ homedir: accountHome }), captureWriteAdmission: () => () => {},
          captureLaunchFence: () => ({ profileDirs: [], assertCurrent() {} }),
        }, async () => process.send('entered'));
      } catch (error) { process.send(error.reason); }
    `, [new URL('./directory-write-lease.ts', import.meta.url).href, secondHome, f.other, f.homeDir]);
    assert.equal(contender.message, 'busy');
    await contender.exited;
    lease.assertCurrent();
  });
  await assert.rejects(expired.commitPreferences(patch('first', { autoConnect: true }), logger), { reason: 'expired' });
  await withSshDirectoryWriteLease({ ...f.options, profileDir: f.other }, async lease => {
    await lease.commitPreferences(patch('second', { autoConnect: true }), logger);
  });
  assert.equal(readSshHostPrefsSnapshot(f.other, logger).prefs.second.autoConnect, true);
  assert.equal(fs.existsSync(f.files.preferences), false);
});

test('SSH directory: an older Desktop in another profile blocks until the process exits', async t => {
  const f = fixture(t);
  const older = await child(t, `
    process.on('message', () => process.disconnect());
    process.send('ready');
  `);
  const registry = path.join(f.other, '.dev-instances');
  fs.mkdirSync(registry);
  const entry = path.join(registry, `${older.proc.pid}.json`);
  const record = { schemaVersion: 1, userDataDir: f.other, pid: older.proc.pid, state: 'ready', startedAtMs: Date.now() };
  for (const flags of [{}, { runtime: 'client' }]) {
    fs.writeFileSync(entry, JSON.stringify({ ...record, ...flags }));
    await assert.rejects(withSshDirectoryWriteLease(f.options, async () => assert.fail('Legacy writer alive')),
      { reason: 'legacy-writer' });
  }
  older.proc.send('exit');
  await older.exited;
  await withSshDirectoryWriteLease(f.options, async lease => lease.assertCurrent());
  assert.equal(fs.existsSync(entry), true, 'discovery never repairs an old registration');
});

test('SSH directory: final commit checks write admission and the launch exclusion after staging', async t => {
  for (const [revoke, expected] of [
    ['revokeWrite', /Owner or hold generation changed/],
    ['revokeFence', /Launch exclusion lost/],
  ]) {
    const f = fixture(t);
    fs.writeFileSync(f.files.preferences, '{"already":{"autoConnect":false}}\n');
    const original = fs.fsyncSync;
    const stage = t.mock.method(fs, 'fsyncSync', fd => {
      original(fd);
      f[revoke]();
    });
    try {
      await withSshDirectoryWriteLease(f.options, async lease => {
        await assert.rejects(lease.commitPreferences(patch('other', { autoConnect: true }), logger), expected);
      });
    } finally {
      stage.mock.restore();
    }
    assert.equal(fs.readFileSync(f.files.preferences, 'utf8'), '{"already":{"autoConnect":false}}\n');
    assert.deepEqual(fs.readdirSync(f.profileDir), ['ssh-host-prefs.json']);
  }
});

test('SSH directory: pending commit re-reads under the strict lock and preserves updates to another key', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.files.preferences, '{"initial":{"autoConnect":true}}\n');
  await withSshDirectoryWriteLease(f.options, async lease => {
    let pending;
    await withSecurityBoundaryLock(f.files.preferences + '.lock', { label: 'test-older-pref-writer' }, async lock => {
      assert.ok(lock.held);
      pending = lease.commitPreferences(patch('pending', { displayName: 'Pending' }), logger);
      updateSshHostPrefsSync(f.profileDir, patch('interleaved', { displayName: 'Interleaved' }), logger);
    });
    await pending;
  });
  const result = readSshHostPrefsSnapshot(f.profileDir, logger).prefs;
  assert.equal(result.initial.autoConnect, true);
  assert.equal(result.pending.displayName, 'Pending');
  assert.equal(result.interleaved.displayName, 'Interleaved');
});

test('SSH directory: stale preferences are rejected with the original JSON intact', async t => {
  const f = fixture(t);
  const before = readSshHostPrefsSnapshot(f.profileDir, logger);
  updateSshHostPrefsSync(f.profileDir, patch('legacy', { displayName: 'Legacy' }), logger);
  const current = fs.readFileSync(f.files.preferences, 'utf8');
  await withSshDirectoryWriteLease(f.options, async lease => {
    await assert.rejects(lease.commitPreferences(patch('legacy', { displayName: 'Stale' }), logger, before.revision),
      { name: 'SshHostPrefsConflictError' });
  });
  assert.equal(fs.readFileSync(f.files.preferences, 'utf8'), current);
});

test('SSH directory: reads old OpenSSH and preference files byte-for-byte, then writes the legacy JSON shape', async t => {
  const f = fixture(t);
  const key = 'ssh-ed25519 AAAAAAAAAAAAAAAAAAAAAAAA';
  const terminal = '# existing terminal aliases\ncindy-device-test ' + key + '\n';
  const config = `# existing user config\nInclude "${f.files.managedConfig.replaceAll('\\', '/')}"\nHost spare\n  HostName 127.0.0.2\n`;
  const managed = `${MANAGED_CONFIG_MARKER}\nHost cindy-test\n  HostName 127.0.0.1\n  User cindy\n  HostKeyAlias cindy-device-test\n  UserKnownHostsFile "${f.files.terminalKnownHosts.replaceAll('\\', '/')}"\n  StrictHostKeyChecking yes\n`;
  const original = { 'cindy-test': {
    autoConnect: true, displayName: 'Legacy', extension: { keep: true },
    agentProxy: { enabled: true, localHost: '127.0.0.1', localPort: 7890 },
  } };
  const prefs = JSON.stringify(original) + '\n';
  const bytes = [config, managed, terminal, prefs];
  const files = [f.files.userConfig, f.files.managedConfig, f.files.terminalKnownHosts, f.files.preferences];
  files.forEach((file, index) => fs.writeFileSync(file, bytes[index]));

  const ssh = await readSshConfigDetailed(f.files.userConfig, { managedConfigPath: f.files.managedConfig });
  const managedHost = ssh.hosts.find(host => host.id === 'cindy-test');
  assert.ok(managedHost?.managedByCindy);
  assert.equal(managedHost.hostKeyAlias, 'cindy-device-test');
  assert.equal(managedHost.strictHostKeyChecking, true);
  assert.ok(ssh.hosts.some(host => host.id === 'spare'));
  assert.equal(renderCindyKnownHosts(fs.readFileSync(f.files.terminalKnownHosts, 'latin1'), [{
    hostKeyAlias: managedHost.hostKeyAlias, hostKeys: [key],
  }]), null);
  const saved = readSshHostPrefsSnapshot(f.profileDir, logger);
  assert.equal(saved.prefs['cindy-test'].agentProxy.mode, 'tunnel');
  assert.equal(saved.prefs['cindy-test'].autoConnect, true);
  assert.deepEqual(files.map(file => fs.readFileSync(file, 'utf8')), bytes);

  await withSshDirectoryWriteLease(f.options, async lease => {
    await lease.commitPreferences(patch('cindy-test', { displayName: 'Host write' }), logger, saved.revision);
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(f.files.preferences, 'utf8')), {
    'cindy-test': { ...original['cindy-test'], displayName: 'Host write' },
  });
  const embedded = updateSshHostPrefsSync(f.profileDir, patch('cindy-test', { autoConnect: false }), logger);
  assert.equal(embedded['cindy-test'].displayName, 'Host write');
  assert.equal(embedded['cindy-test'].autoConnect, false);
  assert.deepEqual(files.slice(0, 3).map(file => fs.readFileSync(file, 'utf8')), bytes.slice(0, 3));
});

test('SSH directory: an unreadable preference snapshot is preserved on a refused write', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.files.preferences, '{bad');
  assert.throws(() => readSshHostPrefsSnapshot(f.profileDir, logger), SyntaxError);
  await withSshDirectoryWriteLease(f.options, async lease => {
    await assert.rejects(lease.commitPreferences(patch('legacy', { displayName: 'Keep' }), logger), SyntaxError);
  });
  assert.equal(fs.readFileSync(f.files.preferences, 'utf8'), '{bad');
  assert.deepEqual(fs.readdirSync(f.profileDir), ['ssh-host-prefs.json']);
});

test('SSH directory: a linked preference file locks its physical destination', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t);
  const local = path.join(f.profileDir, 'linked');
  fs.mkdirSync(local);
  const actual = sshDirectoryPaths(local, f.homeDir).preferences;
  const bytes = '{"first":{"displayName":"Existing","autoConnect":true}}\n';
  fs.writeFileSync(actual, bytes);
  fs.symlinkSync(path.relative(f.profileDir, actual), f.files.preferences);
  await withSshDirectoryWriteLease(f.options, async lease => {
    const read = readSshHostPrefsSnapshot(f.profileDir, logger);
    assert.equal(read.prefs.first.displayName, 'Existing');
    let pending;
    const sync = fs.fsyncSync;
    const checkLocation = t.mock.method(fs, 'fsyncSync', fd => {
      assert.ok(fs.existsSync(actual + '.lock'), 'staging must hold the actual target lock');
      assert.ok(!fs.existsSync(f.files.preferences + '.lock'));
      sync(fd);
    });
    try {
      await withSecurityBoundaryLock(actual + '.lock', { label: 'fixture physical prefs' }, async status => {
        assert.ok(status.held);
        pending = lease.commitPreferences(patch('linked', { displayName: 'Link write' }), logger);
        updateSshHostPrefsSync(local, patch('interleaved', { autoConnect: true }), logger);
      });
      await pending;
    } finally {
      checkLocation.mock.restore();
    }
  });
  const read = readSshHostPrefsSnapshot(local, logger).prefs;
  assert.equal(read.first.displayName, 'Existing');
  assert.equal(read.interleaved.autoConnect, true);
  assert.equal(read.linked.displayName, 'Link write');
  assert.equal(fs.lstatSync(f.files.preferences).isSymbolicLink(), true);
});

test('SSH directory: strict preferences reject a link resolving outside the profile before any write',
  { skip: process.platform === 'win32' }, async t => {
    const f = fixture(t);
    const actual = path.join(f.other, 'external.json');
    const bytes = '{"fixture":{"autoConnect":true}}\n';
    fs.writeFileSync(actual, bytes);
    const alias = path.join(f.profileDir, 'dotfiles');
    fs.symlinkSync(f.other, alias);
    fs.symlinkSync(path.join('dotfiles', 'external.json'), f.files.preferences);
    await withSshDirectoryWriteLease(f.options, async lease => {
      assert.equal(readSshHostPrefsSnapshot(f.profileDir, logger).prefs.fixture.autoConnect, true);
      const open = fs.openSync;
      const noLock = t.mock.method(fs, 'openSync', (file, ...args) => {
        assert.ok(!(args[0] & fs.constants.O_CREAT), 'refusal must happen before locking or staging the preference');
        return open(file, ...args);
      });
      try {
        await assert.rejects(lease.commitPreferences(patch('fixture', { autoConnect: false }), logger),
          /SSH preferences link points outside the profile/);
      } finally {
        noLock.mock.restore();
      }
    });
    assert.equal(fs.readlinkSync(f.files.preferences), path.join('dotfiles', 'external.json'));
    assert.equal(fs.readFileSync(actual, 'utf8'), bytes);
    assert.deepEqual(fs.readdirSync(f.other), ['external.json']);
    assert.deepEqual(fs.readdirSync(f.profileDir).sort(), ['dotfiles', 'ssh-host-prefs.json']);
  });

test('SSH directory: link retargeted during staging cannot publish to either preference file',
  { skip: process.platform === 'win32' }, async t => {
    const f = fixture(t);
    const local = path.join(f.profileDir, 'linked');
    fs.mkdirSync(local);
    const actual = path.join(local, 'first.json');
    const other = path.join(local, 'second.json');
    const bytes = '{"fixture":{"autoConnect":true}}\n';
    fs.writeFileSync(actual, bytes);
    fs.writeFileSync(other, bytes);
    fs.symlinkSync(actual, f.files.preferences);
    const sync = fs.fsyncSync;
    const retarget = t.mock.method(fs, 'fsyncSync', fd => {
      sync(fd);
      fs.unlinkSync(f.files.preferences);
      fs.symlinkSync(other, f.files.preferences);
    });
    try {
      await withSshDirectoryWriteLease(f.options, async lease => {
        await assert.rejects(lease.commitPreferences(patch('fixture', { autoConnect: false }), logger),
          { name: 'SshHostPrefsConflictError' });
      });
    } finally {
      retarget.mock.restore();
    }
    assert.equal(fs.readlinkSync(f.files.preferences), other);
    assert.equal(fs.readFileSync(actual, 'utf8'), bytes);
    assert.equal(fs.readFileSync(other, 'utf8'), bytes);
    assert.deepEqual(fs.readdirSync(local).sort(), ['first.json', 'second.json']);
  });

test('Desktop device host reads and restores hold the same SSH directory lock as Host writes', async t => {
  const f = fixture(t);
  const lockPath = sshDirectoryWriterLockPath(f.homeDir);
  assert.equal(lockPath, path.join(f.stateDir, 'ssh-directory-writer.lock'));
  const views = [{ deviceId: 'device', alias: 'device', hostId: 'device', state: 'ready', reason: null, blocked: null }];
  const calls = [];
  const hostWrite = () => withSshDirectoryWriteLease(f.options, async () => 'written');
  const hostRefused = async () => {
    await assert.rejects(hostWrite(), error => error.name === 'SshDirectoryWriteUnavailableError' && error.reason === 'busy');
  };
  const controller = {
    async readState() { calls.push('read'); await hostRefused(); return views; },
    async restoreHost(deviceId, check) { check?.(); calls.push('restore:' + deviceId); await hostRefused(); return views; },
  };
  const request = (raw, waitMs) => handleLockedSshDeviceHostsRequest(controller, raw, undefined, { lockPath, waitMs });
  const busy = error => error.code === 'SSH_CONFIG_CONCURRENT_MODIFICATION';

  await withSshDirectoryWriteLease(f.options, async lease => {
    lease.assertCurrent();
    await assert.rejects(request({ operation: 'read' }, 20), busy);
    await assert.rejects(request({ operation: 'restore', deviceId: 'device' }, 20), busy);
  });
  assert.deepEqual(calls, []);

  assert.deepEqual(await request({ operation: 'read' }), views);
  assert.deepEqual(await request({ operation: 'restore', deviceId: 'device' }), views);
  assert.deepEqual(calls, ['read', 'restore:device']);
  assert.equal(await hostWrite(), 'written');

  const order = [];
  const release = Promise.withResolvers();
  const held = Promise.withResolvers();
  const writing = withSshDirectoryWriteLease(f.options, async () => {
    held.resolve();
    await release.promise;
    order.push('host released');
  });
  await held.promise;
  const waiting = request({ operation: 'read' }, 5_000).then(result => { order.push('desktop read'); return result; });
  // real-wait: the Desktop lock helper retries on a timer and exposes no event while it waits for the Host lease.
  await new Promise(resolve => setTimeout(resolve, 50));
  release.resolve();
  await writing;
  assert.deepEqual(await waiting, views);
  assert.deepEqual(order, ['host released', 'desktop read']);
  assert.deepEqual(calls, ['read', 'restore:device', 'read']);

  await assert.rejects(request({ operation: 'restore' }), error => error.code === 'INVALID_PARAMS');
  assert.equal(await hostWrite(), 'written');
});

test('device host requests fail closed when the SSH directory lock cannot be created', async t => {
  const f = fixture(t);
  const blocked = path.join(f.homeDir, 'not-a-directory');
  fs.writeFileSync(blocked, '');
  const controller = { async readState() { assert.fail('controller ran without the lock'); }, async restoreHost() { assert.fail('controller ran without the lock'); } };
  await assert.rejects(handleLockedSshDeviceHostsRequest(controller, { operation: 'read' }, undefined,
    { lockPath: path.join(blocked, 'ssh-directory-writer.lock') }), error => error.code === 'SSH_CONFIG_IO_FAILED');
  await assert.rejects(handleLockedSshDeviceHostsRequest(controller, { operation: 'read' }, undefined, { lockPath: null }),
    error => error.code === 'SSH_CONFIG_IO_FAILED');
});
