import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupExpiredIncomingShares } from '@/session/incomingShareCleanup';

const fs = vi.hoisted(() => {
  const listings = new Map<string, unknown[]>();
  class Directory {
    uri: string;
    name: string;
    constructor(nameOrUri: string, public created?: number, public modified?: number) {
      if (nameOrUri.startsWith('file://')) {
        this.uri = nameOrUri;
        this.name = nameOrUri.split('/').at(-1) ?? '';
      } else {
        this.name = nameOrUri;
        this.uri = `file:///app-group/${nameOrUri}`;
      }
    }
    list() { return listings.get(this.uri) ?? []; }
    info() { return { creationTime: this.created, modificationTime: this.modified }; }
  }
  return { Directory, listings, roots: {} as Record<string, { list: () => unknown[] }>, containerUri: null as string | null, delete: vi.fn() };
});
vi.mock('expo-file-system', () => ({ Directory: fs.Directory, Paths: { appleSharedContainers: fs.roots } }));
vi.mock('expo-file-system/legacy', () => ({ deleteAsync: fs.delete }));
vi.mock('@/session/incomingShareNative', () => ({ getShareContainerUri: () => fs.containerUri }));

const week = 7 * 24 * 60 * 60 * 1000;
const now = 10 * week;
const name = 'cindy-share-12345678-1234-1234-1234-123456789abc';

describe('incoming share copy expiry', () => {
  beforeEach(() => {
    for (const key of Object.keys(fs.roots)) delete fs.roots[key];
    fs.listings.clear();
    fs.containerUri = null;
    fs.delete.mockReset().mockResolvedValue(undefined);
  });

  it('reclaims orphan copies at seven days without needing a native payload or mailbox', async () => {
    const expired = new fs.Directory(name, now - week);
    fs.roots.sharing = { list: () => [expired] };
    await cleanupExpiredIncomingShares(now);
    expect(fs.delete).toHaveBeenCalledExactlyOnceWith(expired.uri, { idempotent: true });
  });

  it('preserves fresh directories even when their imported files are old', async () => {
    fs.roots.sharing = { list: () => [new fs.Directory(name, now - week + 1), new fs.Directory(name, now)] };
    await cleanupExpiredIncomingShares(now);
    expect(fs.delete).not.toHaveBeenCalled();
  });

  it('never deletes unrelated directories, plain files, or entries of unknown or future age', async () => {
    fs.roots.sharing = { list: () => [
      new fs.Directory('Library', 1), new fs.Directory('cindy-share-not-a-uuid', 1),
      new fs.Directory(`prefix-${name}`, 1), new fs.Directory(`${name}/nested`, 1),
      { name, uri: 'file:///original.pdf', info: () => ({ creationTime: 1 }) },
      ...[undefined, NaN, Infinity, 0, now + week].map((created) => new fs.Directory(name, created)),
    ] };
    await cleanupExpiredIncomingShares(now);
    expect(fs.delete).not.toHaveBeenCalled();
  });

  it('continues past inaccessible roots and failed deletes and retries on the next foreground', async () => {
    fs.roots.unavailable = { list: () => { throw new Error('unavailable'); } };
    const expired = new fs.Directory(name, 1);
    fs.roots.sharing = { list: () => [expired, new fs.Directory(name.toUpperCase(), 1)] };
    fs.delete.mockRejectedValueOnce(new Error('busy'));
    await expect(cleanupExpiredIncomingShares(now)).resolves.toBeUndefined();
    expect(fs.delete).toHaveBeenCalledTimes(2);
    await cleanupExpiredIncomingShares(now);
    expect(fs.delete).toHaveBeenCalledTimes(4);
  });

  // 入口/结果：真实 cleanupExpiredIncomingShares 扫描原生 Android 容器并回退 modificationTime；
  // 依据：Android 无 appleSharedContainers 且 ext4/F2FS 下 creationTime 常为 null；缺口：原测试仅覆盖 iOS App Group + creationTime；
  // 最小反例：仅存在 Android containerUri 且 creationTime=undefined、modificationTime=now-week 时须清理过期目录并保留新鲜目录。
  it('reclaims expired Android share directories using modificationTime when creationTime is unavailable', async () => {
    fs.containerUri = 'file:///data/user/0/com.xd.cindy/files/cindy-incoming-share';
    const expired = new fs.Directory(name, undefined, now - week);
    const fresh = new fs.Directory('cindy-share-abcdefab-1234-1234-1234-123456789abc', undefined, now - week + 1);
    fs.listings.set(fs.containerUri, [expired, fresh]);
    await cleanupExpiredIncomingShares(now);
    expect(fs.delete).toHaveBeenCalledExactlyOnceWith(expired.uri, { idempotent: true });
  });
});
