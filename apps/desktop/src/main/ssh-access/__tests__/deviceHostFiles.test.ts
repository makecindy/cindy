import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateOpenSshEd25519KeyPair } from '@cindy/maker-remote-ssh';
import { createDedicatedKey, loadDedicatedKey } from '../dedicatedKey.js';
import { chooseDeviceAlias, deviceAliasSlug, deviceHostKeyAlias, isDeviceHostKeyAlias } from '../deviceHostNames.js';
import { CINDY_KNOWN_HOSTS_HEADER, KnownHostsFileError, updateCindyKnownHosts } from '../knownHostsFile.js';
import { normalizeSshDeviceAccessRecord } from '../sshDeviceAccessRecord.js';

const KEY_1 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJKEt0idaTeuNCEMu+wXT8G+Y6mBJ+zDXpCTg20sfDgC';
const KEY_2 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMaGP9ZBWsUOAER5H5Zf4eYmzMBURk1Zj2heBDSMKSOi';
const RSA = `ssh-rsa ${'A'.repeat(40)}`;

let home: string;
beforeEach(async () => { home = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-device-host-files-')); });
afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

describe('device host endpoint records', () => {
  const TARGET = 'cloud-host-0123456789abcdef';
  const endpointOf = (endpoint: Record<string, unknown>) =>
    normalizeSshDeviceAccessRecord({ targets: { [TARGET]: { status: 'ready', endpoint } } }).targets[TARGET]!.endpoint;

  it('reads an endpoint without a transport as a direct address, and keeps a tunnel only on 127.0.0.1', () => {
    const base = { user: 'ubuntu', port: 22, hostname: '10.0.0.5', hostKeys: [KEY_1] };
    expect(endpointOf(base)).toEqual({ ...base, transport: 'direct' });
    expect(endpointOf({ ...base, transport: 'carrier-pigeon' })).toEqual({ ...base, transport: 'direct' });
    expect(endpointOf({ ...base, hostname: '127.0.0.1', port: 40_001, transport: 'tunnel' }))
      .toEqual({ ...base, hostname: '127.0.0.1', port: 40_001, transport: 'tunnel' });
    expect(endpointOf({ ...base, transport: 'tunnel' })).toBeNull();
    expect(endpointOf({ ...base, hostname: 'localhost', transport: 'tunnel' })).toBeNull();
  });
});

describe('device host names', () => {
  it.each([
    ['VM-4-7-ubuntu', 'vm-4-7-ubuntu'],
    ['Dash’s MacBook Pro', 'dash-s-macbook-pro'],
    ['Café Ünïcode', 'cafe-unicode'],
    ['云端 Cindy', 'cindy'],
    ['张三的电脑', ''],
    ['  --  ', ''],
    ['a'.repeat(60), 'a'.repeat(40)],
  ])('slugs %j as %j', (name, slug) => {
    expect(deviceAliasSlug(name)).toBe(slug);
  });

  it('falls back to a device id prefix when the slug is empty or taken, and never repeats a taken alias', () => {
    const id = '7f3a9c2e5b1d4f60a8b7c6d5e4f30211';
    expect(chooseDeviceAlias('Studio Mac', id, new Set())).toBe('cindy-studio-mac');
    expect(chooseDeviceAlias('张三的电脑', id, new Set())).toBe('cindy-7f3a9c2e');
    expect(chooseDeviceAlias(undefined, id, new Set())).toBe('cindy-7f3a9c2e');
    expect(chooseDeviceAlias('Studio Mac', id, new Set(['cindy-studio-mac']))).toBe('cindy-7f3a9c2e');
    expect(chooseDeviceAlias('Studio Mac', id, new Set(['cindy-studio-mac', 'cindy-7f3a9c2e']))).toBe('cindy-7f3a9c2e5b1d');
    const taken = new Set(['cindy-studio-mac', ...Array.from({ length: 7 }, (_, index) => `cindy-${id.slice(0, 8 + index * 4)}`)]);
    expect(chooseDeviceAlias('Studio Mac', id, taken)).toBe('cindy-7f3a9c2e-2');
    expect(chooseDeviceAlias('', 'a:b', new Set())).toMatch(/^cindy-[0-9a-f]{8}$/);
    expect(deviceHostKeyAlias(id)).toBe(`cindy-device-${id}`);
    expect(isDeviceHostKeyAlias(deviceHostKeyAlias('a:b/c'))).toBe(true);
    expect(isDeviceHostKeyAlias('203.0.113.7:22')).toBe(false);
  });
});

describe('~/.ssh/cindy_known_hosts', () => {
  const file = () => path.join(home, '.ssh', 'cindy_known_hosts');

  it('creates the file 0600 in a 0700 ~/.ssh and never touches ~/.ssh/known_hosts', async () => {
    expect(await updateCindyKnownHosts(home, [{ hostKeyAlias: 'cindy-device-a1', hostKeys: [KEY_1, RSA] }])).toBe(true);
    expect(await fs.readFile(file(), 'utf8')).toBe(`${CINDY_KNOWN_HOSTS_HEADER}\ncindy-device-a1 ${KEY_1}\ncindy-device-a1 ${RSA}\n`);
    await expect(fs.stat(path.join(home, '.ssh', 'known_hosts'))).rejects.toMatchObject({ code: 'ENOENT' });
    if (process.platform !== 'win32') {
      expect((await fs.stat(file())).mode & 0o777).toBe(0o600);
      expect((await fs.stat(path.join(home, '.ssh'))).mode & 0o777).toBe(0o700);
    }
  });

  it('replaces only the named aliases in place and keeps every other line byte for byte', async () => {
    await fs.mkdir(path.join(home, '.ssh'), { recursive: true });
    const own = `# my notes\r\ncindy-device-other ${KEY_2}\n@revoked cindy-device-a1 ${KEY_2}\ncindy-device-a1 ${KEY_2}\nlast-line-without-newline ${KEY_1}`;
    await fs.writeFile(file(), own);
    await updateCindyKnownHosts(home, [{ hostKeyAlias: 'cindy-device-a1', hostKeys: [KEY_1] }]);
    expect(await fs.readFile(file(), 'utf8')).toBe(
      `# my notes\r\ncindy-device-other ${KEY_2}\ncindy-device-a1 ${KEY_1}\nlast-line-without-newline ${KEY_1}`,
    );
    expect(await updateCindyKnownHosts(home, [{ hostKeyAlias: 'cindy-device-a1', hostKeys: [KEY_1] }])).toBe(false);
    await updateCindyKnownHosts(home, [{ hostKeyAlias: 'cindy-device-b2', hostKeys: [KEY_2] }, { hostKeyAlias: 'cindy-device-other', hostKeys: [] }]);
    expect(await fs.readFile(file(), 'utf8')).toBe(
      `# my notes\r\ncindy-device-a1 ${KEY_1}\nlast-line-without-newline ${KEY_1}\ncindy-device-b2 ${KEY_2}\n`,
    );
  });

  it('retains both device pins when two registrations write the same file together', async () => {
    await Promise.all([
      updateCindyKnownHosts(home, [{ hostKeyAlias: 'cindy-device-a1', hostKeys: [KEY_1] }]),
      updateCindyKnownHosts(home, [{ hostKeyAlias: 'cindy-device-b2', hostKeys: [KEY_2] }]),
    ]);
    const content = await fs.readFile(file(), 'utf8');
    expect(content).toContain(`cindy-device-a1 ${KEY_1}`);
    expect(content).toContain(`cindy-device-b2 ${KEY_2}`);
  });

  it('refuses a symlink or a malformed entry instead of writing', async ({ skip }) => {
    await expect(updateCindyKnownHosts(home, [{ hostKeyAlias: 'evil\nHost *', hostKeys: [KEY_1] }])).rejects.toThrow('invalid');
    await expect(updateCindyKnownHosts(home, [{ hostKeyAlias: 'cindy-device-a1', hostKeys: [`${KEY_1}\nHost *`] }])).rejects.toThrow('invalid');
    await fs.mkdir(path.join(home, '.ssh'), { recursive: true });
    const elsewhere = path.join(home, 'elsewhere');
    await fs.writeFile(elsewhere, 'keep\n');
    try {
      await fs.symlink(elsewhere, file());
    } catch {
      skip(); // symlink-platform-skip: creating symlinks needs a privilege on some Windows runners.
      return;
    }
    await expect(updateCindyKnownHosts(home, [{ hostKeyAlias: 'cindy-device-a1', hostKeys: [KEY_1] }]))
      .rejects.toBeInstanceOf(KnownHostsFileError);
    expect(await fs.readFile(elsewhere, 'utf8')).toBe('keep\n');
  });
});

describe('dedicated key', () => {
  it('is made 0600 in a 0700 directory, read back, and a loosened mode is tightened before use', async () => {
    const dir = path.join(home, 'owners', 'abc', 'ssh-access');
    expect(await loadDedicatedKey(dir)).toBeNull();
    const made = await createDedicatedKey(dir, generateOpenSshEd25519KeyPair, 'cindy-ssh-access');
    expect(made.publicKey).toMatch(/^ssh-ed25519 \S+$/);
    const header = '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----\n';
    expect((await fs.readFile(made.privateKeyPath, 'utf8')).startsWith(header)).toBe(true);
    expect(await loadDedicatedKey(dir)).toEqual(made);
    if (process.platform === 'win32') return;
    expect((await fs.stat(made.privateKeyPath)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
    await fs.chmod(made.privateKeyPath, 0o644);
    await loadDedicatedKey(dir);
    expect((await fs.stat(made.privateKeyPath)).mode & 0o777).toBe(0o600);
  });
});
