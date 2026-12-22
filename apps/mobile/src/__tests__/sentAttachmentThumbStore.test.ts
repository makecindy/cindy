import { beforeEach, describe, expect, it } from 'vitest';
import { vi } from 'vitest';
import { buildAttachmentOssRef, buildPeerAttachmentRef } from '@cindy/device-link';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { resolveMobileRemoteMedia } from '@/session/remoteMedia';
import { collectMobileMessageAttachmentPayloads } from '@/session/messageGallery';
import type { MobileMessageRenderItem } from '@/session/messageRenderModel';
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';

const storage = vi.hoisted(() => new Map<string, string>());
vi.mock('expo-file-system/legacy', () => ({
  getInfoAsync: async () => ({ exists: true, size: 1000 }),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      storage.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      storage.delete(key);
    }),
  },
}));

import {
  __testing,
  applySentAttachmentThumbOverlay,
  ensureSentAttachmentThumbsHydrated,
  getSentAttachmentThumbUri,
  getSentAttachmentThumbsVersion,
  registerSentAttachmentThumb,
  resolveSentAttachmentThumb,
  subscribeSentAttachmentThumbs,
  type SentAttachmentThumbFsDeps,
} from '@/session/sentAttachmentThumbStore';

const DOC_DIR = 'file:///doc/';
const THUMB_DIR = `${DOC_DIR}${__testing.thumbDirName}`;
const OSS_REF = 'cindy-oss-attach://m/abc123';
const OSS_REF_2 = 'cindy-oss-attach://m/def456';

function makeFsDeps(overrides: Partial<SentAttachmentThumbFsDeps> = {}) {
  const copies: Array<{ from: string; to: string }> = [];
  const removed: string[] = [];
  let dirFiles: string[] = [];
  const deps: SentAttachmentThumbFsDeps = {
    documentDirectory: async () => DOC_DIR,
    copy: async (from, to) => {
      copies.push({ from, to });
    },
    remove: async (uri) => {
      removed.push(uri);
    },
    readDirectory: async () => dirFiles,
    makeDirectory: async () => undefined,
    statSize: async () => 1000,
    ...overrides,
  };
  return {
    deps,
    copies,
    removed,
    setDirFiles(files: string[]) {
      dirFiles = files;
    },
  };
}

beforeEach(async () => {
  await __testing.flushPersist();
  __testing.reset();
  storage.clear();
  setMobileAuthOwner('alice');
});

describe('sentAttachmentThumbStore', () => {
  it('isolates exact and content-address reads by account, realm and logout', async () => {
    const finalRef = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const ref = buildAttachmentOssRef({ ossKey: 'uploads/alice', sha256: 'a'.repeat(64), size: 1000, mimeType: 'image/png' });
    const { deps } = makeFsDeps();
    await registerSentAttachmentThumb(ref, 'file:///alice.png', deps);
    await __testing.flushPersist();
    __testing.reset();
    for (const [id, realm] of [['bob', 'global'], ['alice', 'cn'], ['', 'global']] as const) {
      setMobileAuthOwner(id, realm);
      expect(await resolveSentAttachmentThumb(ref, deps)).toBeNull();
      expect(getSentAttachmentThumbUri(ref)).toBeNull();
      expect(await resolveSentAttachmentThumb(finalRef, deps)).toBeNull();
    }
    setMobileAuthOwner('alice');
    expect(await resolveSentAttachmentThumb(ref, deps)).not.toBeNull();
    expect(await resolveSentAttachmentThumb(finalRef, deps)).not.toBeNull();
    expect(await resolveSentAttachmentThumb(finalRef, { ...deps, statSize: async () => {
      setMobileAuthOwner('bob');
      return 1000;
    } })).toBeNull();
  });

  it.each(['owner', 'cancelled'] as const)('removes a copy invalidated during file IO (%s)', async (reason) => {
    let active = true;
    const { deps, removed, copies } = makeFsDeps();
    const copy = deps.copy;
    deps.copy = async (from, to) => {
      await copy(from, to);
      if (reason === 'owner') { setMobileAuthOwner('bob'); setMobileAuthOwner('alice'); }
      else active = false;
    };
    await registerSentAttachmentThumb(OSS_REF, 'file:///alice.png', deps, () => active);
    await __testing.flushPersist();
    expect(getSentAttachmentThumbUri(OSS_REF)).toBeNull();
    expect(removed).toContain(copies[0].to);
    expect(storage.has(__testing.storageKey)).toBe(false);
  });

  it('does not assign unowned legacy records to the next logged-in account', async () => {
    storage.set(__testing.storageKey, JSON.stringify([{ ossRef: OSS_REF, file: 'old.png', at: 1 }]));
    await ensureSentAttachmentThumbsHydrated(makeFsDeps().deps);
    expect(getSentAttachmentThumbUri(OSS_REF)).toBeNull();
  });
  it.each(['oss', 'peer'] as const)('keeps a %s upload readable by its final content address after restart', async (transport) => {
    const sha256 = 'a'.repeat(64);
    const metadata = { sha256, size: 1000, mimeType: 'image/png', originalName: 'photo.png' };
    const ref = transport === 'oss'
      ? buildAttachmentOssRef({ ...metadata, ossKey: 'uploads/photo' })
      : buildPeerAttachmentRef({ ...metadata, ticket: '11111111-1111-1111-1111-111111111111' });
    const { deps, copies } = makeFsDeps();
    await registerSentAttachmentThumb(ref, 'file:///cache/upload-snapshot', deps);
    await __testing.flushPersist();
    expect(copies).toHaveLength(1);
    expect(copies[0].to.endsWith('.png')).toBe(true);
    __testing.reset();
    await expect(resolveSentAttachmentThumb(`cindy-media://blobs/${sha256}.png`, deps)).resolves.toEqual({
      uri: copies[0].to, size: 1000, mimeType: 'image/png',
    });
    expect(getSentAttachmentThumbUri(`cindy-media://blobs/${sha256}.png`)).toBe(copies[0].to);
    expect(getSentAttachmentThumbUri(`cindy-media://blobs/${'b'.repeat(64)}.png`)).toBeNull();
    expect(applySentAttachmentThumbOverlay({ kind: 'image', uri: ref, previewable: false }).uri).toBe(copies[0].to);
    const fetchRemoteMedia = vi.fn(async () => { throw new Error('NOT_CONNECTED'); });
    await expect(resolveMobileRemoteMedia({ kind: 'image', url: `cindy-media://blobs/${sha256}.png` }, {
      fetchRemoteMedia, presignGet: vi.fn(),
    })).resolves.toMatchObject({ url: copies[0].to, mimeType: 'image/png', ossKey: '' });
    expect(fetchRemoteMedia).not.toHaveBeenCalled();
    await expect(resolveSentAttachmentThumb(ref, { ...deps, statSize: async () => 0 })).resolves.toBeNull();
  });

  it('register 拷贝文件进自有目录并可同步查询;版本号通知订阅者', async () => {
    const { deps, copies } = makeFsDeps();
    const versions: number[] = [];
    const unsubscribe = subscribeSentAttachmentThumbs(() => versions.push(getSentAttachmentThumbsVersion()));

    await registerSentAttachmentThumb(OSS_REF, 'file:///cache/upload-a.jpg', deps);

    expect(copies).toHaveLength(1);
    expect(copies[0]?.from).toBe('file:///cache/upload-a.jpg');
    expect(copies[0]?.to.startsWith(`${THUMB_DIR}/thumb-`)).toBe(true);
    expect(copies[0]?.to.endsWith('.jpg')).toBe(true);

    const uri = getSentAttachmentThumbUri(OSS_REF);
    expect(uri).toBe(copies[0]?.to);
    expect(versions.length).toBeGreaterThan(0);
    expect(versions.at(-1)).toBe(getSentAttachmentThumbsVersion());
    unsubscribe();
  });

  it('register 持久化映射(相对文件名,不含容器绝对路径)', async () => {
    const { deps } = makeFsDeps();
    await registerSentAttachmentThumb(OSS_REF, 'file:///cache/upload-a.png', deps);
    await __testing.flushPersist();

    const raw = storage.get(__testing.storageKey);
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!) as Array<{ ossRef: string; file: string; at: number }>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.ossRef).toBe(OSS_REF);
    expect(parsed[0]?.file.startsWith('thumb-')).toBe(true);
    expect(parsed[0]?.file.endsWith('.png')).toBe(true);
    expect(parsed[0]?.file.includes('/')).toBe(false);
  });

  it('桌面本地媒体引用(粘贴先进媒体总仓)同样留底,不必等远端取件', async () => {
    const mediaRef = 'cindy-media://blobs/8ae715a364e0f5ab.png';
    const { deps, copies } = makeFsDeps();
    await registerSentAttachmentThumb(mediaRef, 'file:///cache/pasted.png', deps);
    expect(copies).toHaveLength(1);
    expect(getSentAttachmentThumbUri(mediaRef)).toContain('sent-attachment-thumbs/');
  });

  it('非兜底引用 / 空 sourceUri / 重复引用不注册', async () => {
    const { deps, copies } = makeFsDeps();
    await registerSentAttachmentThumb('https://example.com/a.jpg', 'file:///cache/a.jpg', deps);
    await registerSentAttachmentThumb(undefined, 'file:///cache/a.jpg', deps);
    await registerSentAttachmentThumb(OSS_REF, '', deps);
    expect(copies).toHaveLength(0);

    await registerSentAttachmentThumb(OSS_REF, 'file:///cache/a.jpg', deps);
    expect(copies).toHaveLength(1);
    await registerSentAttachmentThumb(OSS_REF, 'file:///cache/other.jpg', deps);
    expect(copies).toHaveLength(1);

    const big = makeFsDeps({ statSize: async () => 30 * 1024 * 1024 });
    await registerSentAttachmentThumb(OSS_REF_2, 'file:///cache/huge.gif', big.deps);
    expect(big.copies).toHaveLength(1);
    expect(getSentAttachmentThumbUri(OSS_REF_2)).not.toBeNull();
  });

  it('拷贝失败静默:不写映射、不抛错', async () => {
    const { deps } = makeFsDeps({
      copy: async () => {
        throw new Error('disk full');
      },
    });
    await expect(registerSentAttachmentThumb(OSS_REF, 'file:///cache/a.jpg', deps)).resolves.toBeUndefined();
    expect(getSentAttachmentThumbUri(OSS_REF)).toBeNull();
  });

  it('超过旧 64 条上限仍保留最老文件', async () => {
    const { deps, removed } = makeFsDeps();
    for (let index = 0; index < 65; index += 1) {
      await registerSentAttachmentThumb(`cindy-oss-attach://m/ref-${index}`, `file:///cache/${index}.jpg`, deps);
    }
    expect(getSentAttachmentThumbUri('cindy-oss-attach://m/ref-0')).not.toBeNull();
    expect(getSentAttachmentThumbUri(`cindy-oss-attach://m/ref-64`)).not.toBeNull();
    expect(removed).toHaveLength(0);
  });

  it('hydrate 保留旧映射,只清目录孤儿文件', async () => {
    const now = Date.now();
    storage.set(__testing.storageKey, JSON.stringify([
      { ossRef: OSS_REF, file: 'thumb-fresh.jpg', at: now - 1000, accountKey: getMobileAuthOwner().accountKey },
      { ossRef: OSS_REF_2, file: 'thumb-stale.jpg', at: now - 30 * 24 * 60 * 60 * 1000, accountKey: getMobileAuthOwner().accountKey },
    ]));
    const { deps, removed, setDirFiles } = makeFsDeps();
    setDirFiles(['thumb-fresh.jpg', 'thumb-stale.jpg', 'thumb-orphan.jpg']);

    await ensureSentAttachmentThumbsHydrated(deps);

    expect(getSentAttachmentThumbUri(OSS_REF)).toBe(`${THUMB_DIR}/thumb-fresh.jpg`);
    expect(getSentAttachmentThumbUri(OSS_REF_2)).toBe(`${THUMB_DIR}/thumb-stale.jpg`);
    expect(removed.sort()).toEqual([
      `${THUMB_DIR}/thumb-orphan.jpg`,
    ]);
    await __testing.flushPersist();
    const parsed = JSON.parse(storage.get(__testing.storageKey)!) as Array<{ ossRef: string }>;
    expect(parsed.map((entry) => entry.ossRef)).toEqual([OSS_REF, OSS_REF_2]);
  });

  describe('索引读取失败', () => {
    const readError = new Error('Row too big to fit into CursorWindow');

    async function setupSavedImage() {
      const files = new Set<string>();
      const { deps } = makeFsDeps({
        copy: async (_from, to) => { files.add(to); },
        remove: async (uri) => { files.delete(uri); },
        readDirectory: async (dir) => [...files].map((uri) => uri.slice(dir.length + 1)),
      });
      const restart = async () => {
        await __testing.flushPersist();
        __testing.reset();
        await ensureSentAttachmentThumbsHydrated(deps);
      };
      await registerSentAttachmentThumb(OSS_REF, 'file:///cache/old.png', deps);
      const oldUri = getSentAttachmentThumbUri(OSS_REF)!;
      return { deps, files, oldUri, restart };
    }

    it('重启时读取失败不删副本，下次读取正常后仍可用', async () => {
      const { files, oldUri, restart } = await setupSavedImage();
      vi.mocked(AsyncStorage.getItem).mockRejectedValueOnce(readError);
      await restart();
      expect(files.has(oldUri)).toBe(true);

      await restart();
      expect(files.has(oldUri)).toBe(true);
      expect(getSentAttachmentThumbUri(OSS_REF)).toBe(oldUri);
    });

    it.each([
      ['一直报错', () => Promise.reject(readError)],
      ['重读返回空值', () => Promise.resolve(null)],
    ])('%s时发新图不覆盖旧索引，重启后旧图仍在', async (_name, retryRead) => {
      const { deps, files, oldUri, restart } = await setupSavedImage();
      vi.mocked(AsyncStorage.getItem).mockRejectedValueOnce(readError).mockImplementationOnce(retryRead);
      await restart();
      await registerSentAttachmentThumb(OSS_REF_2, 'file:///cache/new.png', deps);
      expect(getSentAttachmentThumbUri(OSS_REF_2)).not.toBeNull();

      await restart();
      expect(files.has(oldUri)).toBe(true);
      expect(getSentAttachmentThumbUri(OSS_REF)).toBe(oldUri);
    });

    it('发图时重读成功，之前和这次的新图都与旧图一起保留', async () => {
      const { deps, files, oldUri, restart } = await setupSavedImage();
      const thirdRef = 'cindy-oss-attach://m/ghi789';
      vi.mocked(AsyncStorage.getItem).mockRejectedValueOnce(readError).mockRejectedValueOnce(readError);
      await restart();
      await registerSentAttachmentThumb(OSS_REF_2, 'file:///cache/new.png', deps);
      await registerSentAttachmentThumb(thirdRef, 'file:///cache/next.png', deps);
      expect(getSentAttachmentThumbUri(OSS_REF)).toBe(oldUri);

      await restart();
      for (const ref of [OSS_REF, OSS_REF_2, thirdRef]) {
        expect(files.has(getSentAttachmentThumbUri(ref)!)).toBe(true);
      }
    });

    it('旧索引已满时重读成功，优先保留刚发的图', async () => {
      const { accountKey } = getMobileAuthOwner();
      storage.set(__testing.storageKey, JSON.stringify(Array.from({ length: 256 }, (_, index) => (
        { ossRef: `cindy-oss-attach://m/old-${index}`, file: `thumb-${index}.png`, at: index, accountKey }
      ))));
      const { deps } = makeFsDeps();
      vi.mocked(AsyncStorage.getItem).mockRejectedValueOnce(readError).mockRejectedValueOnce(readError);
      await registerSentAttachmentThumb(OSS_REF, 'file:///cache/new.png', deps);
      await registerSentAttachmentThumb(OSS_REF_2, 'file:///cache/next.png', deps);
      expect(getSentAttachmentThumbUri(OSS_REF)).not.toBeNull();
      expect(getSentAttachmentThumbUri(OSS_REF_2)).not.toBeNull();
      expect(getSentAttachmentThumbUri('cindy-oss-attach://m/old-255')).not.toBeNull();
    });

    it('同时发两张图只重读一次，且不删正在保存的副本', async () => {
      const { deps, files, restart } = await setupSavedImage();
      const inProgress = `${THUMB_DIR}/thumb-in-progress.png`;
      files.add(inProgress);
      vi.mocked(AsyncStorage.getItem).mockRejectedValueOnce(readError);
      await restart();
      vi.mocked(AsyncStorage.getItem).mockClear();
      await Promise.all([
        registerSentAttachmentThumb(OSS_REF_2, 'file:///cache/new.png', deps),
        registerSentAttachmentThumb('cindy-oss-attach://m/ghi789', 'file:///cache/next.png', deps),
      ]);
      expect(AsyncStorage.getItem).toHaveBeenCalledTimes(1);
      expect(files.has(inProgress)).toBe(true);
    });
  });

  it('损坏的持久化内容按空映射处理', async () => {
    storage.set(__testing.storageKey, 'not-json{');
    const { deps } = makeFsDeps();
    await ensureSentAttachmentThumbsHydrated(deps);
    expect(getSentAttachmentThumbUri(OSS_REF)).toBeNull();
  });

  it('已发送图片命中本地副本时，附件预览保留文件顺序且图片只出现一次', async () => {
    const { deps, copies } = makeFsDeps();
    await registerSentAttachmentThumb(OSS_REF, 'file:///cache/photo.jpg', deps);
    expect(copies).toHaveLength(1);
    const row = {
      type: 'message',
      key: 'sent',
      message: {
        key: 'sent',
        source: { clientId: 'sent', role: 'user', content: '' },
        kind: 'user',
        role: 'user',
        body: '',
        attachments: [
          { kind: 'file', name: 'notes.md', path: '/repo/notes.md', previewable: false },
          { kind: 'image', name: 'photo.jpg', uri: OSS_REF, previewable: false },
        ],
      },
    } as MobileMessageRenderItem;
    expect(collectMobileMessageAttachmentPayloads(row)).toMatchObject([
      { kind: 'file', title: 'notes.md' },
      { kind: 'media', media: { url: copies[0].to } },
    ]);
  });

  it('applySentAttachmentThumbOverlay 只替换命中的 cindy-oss-attach:// 图片附件', async () => {
    const { deps } = makeFsDeps();
    await registerSentAttachmentThumb(OSS_REF, 'file:///cache/a.jpg', deps);
    const localUri = getSentAttachmentThumbUri(OSS_REF)!;

    const hit = applySentAttachmentThumbOverlay({
      kind: 'image', name: 'a.jpg', uri: OSS_REF, previewable: false,
    });
    expect(hit.uri).toBe(localUri);
    expect(hit.previewable).toBe(true);
    expect(hit.name).toBe('a.jpg');

    const miss = { kind: 'image', name: 'b.jpg', uri: OSS_REF_2, previewable: false };
    expect(applySentAttachmentThumbOverlay(miss)).toBe(miss);
    const already = { kind: 'image', name: 'c.jpg', uri: 'https://x/c.jpg', previewable: true };
    expect(applySentAttachmentThumbOverlay(already)).toBe(already);
    const file = { kind: 'file', name: 'd.pdf', uri: OSS_REF, previewable: false };
    expect(applySentAttachmentThumbOverlay(file)).toBe(file);
    const desktop = { kind: 'image', name: 'e.jpg', uri: 'xdt-image://s/e.jpg', previewable: false };
    expect(applySentAttachmentThumbOverlay(desktop)).toBe(desktop);
  });

  it('扩展名白名单外的来源文件回落 .jpg 文件名', async () => {
    const { deps, copies } = makeFsDeps();
    await registerSentAttachmentThumb(OSS_REF, 'file:///cache/upload.heic', deps);
    expect(copies[0]?.to.endsWith('.jpg')).toBe(true);
  });
});
