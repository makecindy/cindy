import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const userDataDir = path.join(os.tmpdir(), 'xdt-skillhub-snapshot-test-userdata');

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name !== 'userData') throw new Error(`unexpected app.getPath(${name})`);
      return userDataDir;
    },
  },
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
  maskPath: (value: string) => value,
}));

function writeFile(dir: string, relPath: string, content: string): void {
  const filePath = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf-8');
}

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-skillhub-snapshot-test-'));
}

afterEach(() => {
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

describe('skillhub/snapshot', () => {
  it('reads and diffs the snapshot scoped to the active owner', async () => {
    const dir = makeTmpDir();
    try {
      const { computeSnapshotDiff, getSnapshotPath, snapshotExists, writeSnapshot } = await import('../snapshot');
      const ownerId = 'fixture-owner';
      writeFile(dir, 'SKILL.md', 'published');
      await writeSnapshot(dir, 'demo-skill', ownerId);
      expect(fs.existsSync(path.join(getSnapshotPath('demo-skill', ownerId), 'SKILL.md'))).toBe(true);
      expect(snapshotExists('demo-skill', ownerId)).toBe(true);
      writeFile(dir, 'SKILL.md', 'edited');
      const diff = await computeSnapshotDiff(dir, 'demo-skill', ownerId);
      expect(diff).toMatchObject({ hasSnapshot: true, changes: [{ path: 'SKILL.md', oldContent: 'published', newContent: 'edited' }] });
      expect(await computeSnapshotDiff(dir, 'demo-skill', null)).toEqual({ hasSnapshot: false, changes: [] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps declared dotfile fixtures and excludes sensitive dotfiles', async () => {
    const dir = makeTmpDir();
    try {
      writeFile(dir, 'SKILL.md', 'skill');
      writeFile(dir, '.cca-bindings.json', '{"task":"demo"}');
      writeFile(dir, '.cca-state/task/current-goal.md', 'goal');
      writeFile(dir, '.env', 'TOKEN=secret');
      writeFile(dir, '.envrc', 'export TOKEN=secret');
      writeFile(dir, '.ssh/id_rsa', 'private key');
      writeFile(dir, '.aws/credentials', 'aws_secret_access_key=secret');
      writeFile(dir, '.docker/config.json', '{"auths":{"example.com":{}}}');
      writeFile(dir, '.gem/credentials', ':rubygems_api_key: secret');
      writeFile(dir, '.config/gcloud/application_default_credentials.json', '{"client_secret":"secret"}');
      writeFile(dir, 'fixtures/.docker/config.json', '{"auths":{"example.com":{}}}');
      writeFile(dir, 'fixtures/.gem/credentials', ':rubygems_api_key: secret');
      writeFile(dir, 'fixtures/.config/gcloud/application_default_credentials.json', '{"client_secret":"secret"}');
      writeFile(dir, '.kube/config', 'token: secret');
      writeFile(dir, '.config/gh/hosts.yml', 'oauth_token: secret');
      writeFile(dir, '.azure/accessTokens.json', '[]');
      writeFile(dir, 'keys/id_ed25519', 'private key');
      writeFile(dir, 'certs/client.pem', 'private key');
      writeFile(dir, '.config/tool/settings.json', '{"fixture":true}');
      writeFile(dir, 'node_modules/pkg/index.js', 'module');

      const { getSnapshotPath, writeSnapshot } = await import('../snapshot');
      await writeSnapshot(dir, 'demo-skill');

      const snapshotDir = getSnapshotPath('demo-skill');
      expect(fs.existsSync(path.join(snapshotDir, '.cca-bindings.json'))).toBe(true);
      expect(fs.existsSync(path.join(snapshotDir, '.cca-state/task/current-goal.md'))).toBe(true);
      expect(fs.existsSync(path.join(snapshotDir, '.env'))).toBe(false);
      expect(fs.existsSync(path.join(snapshotDir, '.envrc'))).toBe(false);
      expect(fs.existsSync(path.join(snapshotDir, '.ssh/id_rsa'))).toBe(false);
      expect(fs.existsSync(path.join(snapshotDir, '.aws/credentials'))).toBe(false);
      expect(fs.existsSync(path.join(snapshotDir, '.docker/config.json'))).toBe(false);
      expect(fs.existsSync(path.join(snapshotDir, '.gem/credentials'))).toBe(false);
      expect(fs.existsSync(path.join(snapshotDir, '.config/gcloud/application_default_credentials.json'))).toBe(false);
      expect(fs.existsSync(path.join(snapshotDir, 'fixtures/.docker/config.json'))).toBe(false);
      expect(fs.existsSync(path.join(snapshotDir, 'fixtures/.gem/credentials'))).toBe(false);
      expect(fs.existsSync(path.join(snapshotDir, 'fixtures/.config/gcloud/application_default_credentials.json'))).toBe(false);
      expect(fs.existsSync(path.join(snapshotDir, '.kube/config'))).toBe(false);
      expect(fs.existsSync(path.join(snapshotDir, '.config/gh/hosts.yml'))).toBe(false);
      expect(fs.existsSync(path.join(snapshotDir, '.azure/accessTokens.json'))).toBe(false);
      expect(fs.existsSync(path.join(snapshotDir, 'keys/id_ed25519'))).toBe(false);
      expect(fs.existsSync(path.join(snapshotDir, 'certs/client.pem'))).toBe(false);
      expect(fs.existsSync(path.join(snapshotDir, '.config/tool/settings.json'))).toBe(true);
      expect(fs.existsSync(path.join(snapshotDir, 'node_modules/pkg/index.js'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports dotfile fixture changes in snapshot diff', async () => {
    const dir = makeTmpDir();
    try {
      writeFile(dir, 'SKILL.md', 'skill');
      writeFile(dir, '.cca-bindings.json', '{"task":"old"}');

      const { computeSnapshotDiff, writeSnapshot } = await import('../snapshot');
      await writeSnapshot(dir, 'demo-skill');
      writeFile(dir, '.cca-bindings.json', '{"task":"new"}');
      writeFile(dir, '.env', 'TOKEN=changed-but-ignored');

      const diff = await computeSnapshotDiff(dir, 'demo-skill');
      expect(diff.hasSnapshot).toBe(true);
      expect(diff.changes.map((change) => change.path)).toEqual(['.cca-bindings.json']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads a regular publish file through a non-blocking open', async () => {
    const dir = makeTmpDir();
    const openSync = vi.spyOn(fs, 'openSync');
    try {
      writeFile(dir, 'SKILL.md', 'publish me');
      const root = fs.realpathSync.native(dir);
      const { readPublishFile } = await import('../snapshot');
      const file = path.join(root, 'SKILL.md');
      expect(readPublishFile(root, file).toString('utf-8')).toBe('publish me');
      const publishOpen = openSync.mock.calls.find(([target]) => target === file);
      expect(publishOpen?.[1]).toBe(fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    } finally {
      openSync.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects and closes a non-regular publish descriptor without reading it', async () => {
    const { readPublishFile } = await import('../snapshot');
    const dir = makeTmpDir();
    const originalFstatSync = fs.fstatSync;
    const fstatSync = vi.spyOn(fs, 'fstatSync');
    const readSync = vi.spyOn(fs, 'readSync');
    const closeSync = vi.spyOn(fs, 'closeSync');
    try {
      writeFile(dir, 'SKILL.md', 'skill');
      const root = fs.realpathSync.native(dir);
      const file = path.join(root, 'SKILL.md');
      readSync.mockClear();
      closeSync.mockClear();
      fstatSync.mockImplementationOnce(fd => Object.assign(originalFstatSync(fd, { bigint: true }), { isFile: () => false }));
      expect(() => readPublishFile(root, file)).toThrow('Skill file changed');
      expect(fstatSync).toHaveBeenCalledOnce();
      expect(readSync).not.toHaveBeenCalled();
      expect(closeSync).toHaveBeenCalledExactlyOnceWith(fstatSync.mock.calls[0][0]);
    } finally {
      fstatSync.mockRestore();
      readSync.mockRestore();
      closeSync.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads a publish file whose 64-bit NTFS inode overflows signed int64 while still rejecting zero inode', async () => {
    const { readPublishFile } = await import('../snapshot');
    const dir = makeTmpDir();
    const signedHighBitIno = -6597773454096469751n;
    const originalLstatSync = fs.lstatSync.bind(fs);
    const originalFstatSync = fs.fstatSync.bind(fs);
    let overrideIno: bigint = signedHighBitIno;
    const lstatSync = vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: fs.StatOptions) => {
      const stat = originalLstatSync(target, options as never);
      if (options && typeof options === 'object' && 'bigint' in options && options.bigint) {
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: overrideIno });
      }
      return stat;
    }) as typeof fs.lstatSync);
    const fstatSync = vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, options?: fs.StatOptions) => {
      const stat = originalFstatSync(fd, options as never);
      if (options && typeof options === 'object' && 'bigint' in options && options.bigint) {
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: overrideIno });
      }
      return stat;
    }) as typeof fs.fstatSync);
    try {
      writeFile(dir, 'SKILL.md', 'high-bit-ok');
      const root = fs.realpathSync.native(dir);
      const file = path.join(root, 'SKILL.md');
      expect(readPublishFile(root, file).toString('utf-8')).toBe('high-bit-ok');
      overrideIno = 0n;
      expect(() => readPublishFile(root, file)).toThrow('Invalid Skill file');
    } finally {
      lstatSync.mockRestore();
      fstatSync.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
