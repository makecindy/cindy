import { afterEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("@/config/env", () => ({ getActiveMobileSessionRealm: () => 'global' }));
const disk = vi.hoisted(() => ({
  files: new Map<string, Uint8Array>(),
  copying: false,
  gate: undefined as Promise<void> | undefined,
  seq: 0,
  available: 10 * 1024 ** 3,
  ranges: undefined as string[] | undefined,
  offline: false,
}));
vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "sha256" },
  digestStringAsync: async (_algorithm: string, text: string) =>
    createHash("sha256").update(text).digest("hex"),
  randomUUID: () => `copy-${++disk.seq}`,
}));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "file:///cache", get availableDiskSpace() { return disk.available; } },
  Directory: class {
    uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = parts
        .map((p) => (typeof p === "string" ? p : p.uri))
        .join("/");
    }
    create() {}
    list() {
      return [...disk.files.keys()]
        .filter((uri) => uri.startsWith(`${this.uri}/`))
        .map((uri) => new File(uri));
    }
  },
  File: class {
    uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = parts
        .map((p) => (typeof p === "string" ? p : p.uri))
        .join("/");
    }
    static async downloadFileAsync(url: string, target: { uri: string }) {
      const bytes = disk.files.get(url);
      if (!bytes) throw new Error("missing");
      disk.files.set(target.uri, bytes.slice());
      return new File(target.uri);
    }
    create() { disk.files.set(this.uri, new Uint8Array()); }
    textSync() { return new TextDecoder().decode(disk.files.get(this.uri)); }
    open() {
      const uri = this.uri;
      if (!this.exists) throw new Error('missing');
      return {
        offset: 0,
        close() {},
        writeBytesSync(bytes: Uint8Array) {
          const previous = disk.files.get(uri)!;
          const next = new Uint8Array(Math.max(previous.length, this.offset + bytes.length));
          next.set(previous);
          next.set(bytes, this.offset);
          this.offset += bytes.length;
          disk.files.set(uri, next);
        },
        async readBytes(count: number) {
          return disk.files.get(uri)!.slice(this.offset, this.offset + count);
        },
      };
    }
    get exists() {
      return disk.files.has(this.uri);
    }
    get name() { return this.uri.split('/').at(-1)!; }
    async bytes() { return disk.files.get(this.uri)!.slice(); }
    moveSync(target: { uri: string }) {
      const bytes = disk.files.get(this.uri);
      if (!bytes) throw new Error('missing');
      disk.files.set(target.uri, bytes);
      disk.files.delete(this.uri);
      this.uri = target.uri;
    }
    get size() {
      return disk.files.get(this.uri)?.length ?? 0;
    }
    delete() {
      disk.files.delete(this.uri);
    }
    async base64() { return Buffer.from(disk.files.get(this.uri)!).toString('base64'); }
    async text() { return new TextDecoder().decode(disk.files.get(this.uri)); }
    writeSync(value: string | Uint8Array) { disk.files.set(this.uri, typeof value === "string" ? new TextEncoder().encode(value) : value); }
    async copy(target: { uri: string }) {
      disk.copying = true;
      if (disk.gate) await disk.gate;
      await new Promise((resolve) => setTimeout(resolve, 0));
      const bytes = disk.files.get(this.uri);
      if (!bytes) throw new Error("missing");
      disk.files.set(target.uri, bytes.slice());
      disk.copying = false;
    }
  },
}));
vi.mock('expo-file-system/legacy', () => ({
  EncodingType: { Base64: 'base64' },
  readAsStringAsync: async (uri: string, options: { position: number; length: number }) =>
    Buffer.from(disk.files.get(uri)!).subarray(options.position, options.position + options.length).toString('base64'),
  FileSystemSessionType: { FOREGROUND: 1 },
  createDownloadResumable: (url: string, uri: string, options?: { headers?: { Range?: string } }) => ({
    downloadAsync: async () => {
      const range = /^bytes=(\d+)-(\d+)$/.exec(options?.headers?.Range ?? '');
      if (range && disk.ranges) {
        disk.ranges.push(range[0]);
        if (disk.offline) throw new Error('offline');
        disk.files.set(uri, disk.files.get(url)!.slice(Number(range[1]), Number(range[2]) + 1));
        return { uri, status: 206 };
      }
      disk.files.set(uri, disk.files.get(url)!.slice());
      return { uri, status: 200 };
    },
    cancelAsync: async () => {},
  }),
  deleteAsync: async (uri: string) => { disk.files.delete(uri); },
}));
import { createRemoteMediaDiskCache } from '@/session/remoteMediaDiskCache';
import { createExpoRemoteMediaDiskCacheIO } from '@/session/remoteMediaDiskCacheExpo';
import { createPeerFileCache } from "@/device-link/peerFileCache";
import { createMobileHtmlPreviewCache } from '@/session/mobileHtmlPreviewCache';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { File } from 'expo-file-system';
import { peerDownloadResumes } from '@/device-link/peerFileResume';
import { adoptDownloadPrefix } from '@/device-link/videoRangeCache';
import { createPlaybackReader } from '@/device-link/peerMediaRead';
import { FILE_PEER_MAX_BYTES, FILE_PEER_START_BYTES as HEAD, FILE_PEER_WRITE_BATCH_BYTES as BLOCK,
  type FilePeerRange, sharedTaskHostPeer } from '@cindy/device-link';
import { remoteFileMediaUrl } from '@/session/fileBrowserGallery';
import {
  clearPeerMedia,
  peerMediaUri,
  recordPeerMedia,
  releasePeerMedia,
} from "@/device-link/peerFileRegistry";
afterEach(() => {
  setMobileAuthOwner(null);
  peerDownloadResumes.clearAll();
  clearPeerMedia();
  disk.gate = undefined;
  disk.copying = false;
  disk.available = 10 * 1024 ** 3;
  disk.ranges = undefined;
  disk.offline = false;
});

it('restores preview bytes offline, isolates account/device/SSH, and rejects a copy crossing an account switch', async () => {
  setMobileAuthOwner('html-owner');
  expect(createMobileHtmlPreviewCache(sharedTaskHostPeer('shared', 'host'), '/site')).toBeUndefined();
  const cache = createMobileHtmlPreviewCache('desktop-a', '/site')!;
  const input = new File('file:///input.html');
  input.writeSync('<p>Cached</p>');
  const transfer = await createPeerFileCache(JSON.stringify(['global', 'html-owner']));
  const meta = { ...metadata, size: input.size };
  const media = { ossKey: '', ...meta };
  recordPeerMedia(media, input.uri, () => {});
  await transfer.store('desktop-a', remoteFileMediaUrl('/site/index.html', undefined, undefined,
    { baseDir: '/site', maxBytes: FILE_PEER_MAX_BYTES }), meta, media);
  const copy = new File('file:///restored.html');
  expect(await cache.copy('index.html', copy)).toBe(input.size);
  expect(await copy.text()).toBe('<p>Cached</p>');
  expect(await cache.copy('index.html', new File('file:///too-large.html'), 1)).toBeNull();
  expect(disk.files.has('file:///too-large.html')).toBe(false);
  await cache.store('index.html', input, 'text/html');
  expect(await createMobileHtmlPreviewCache('desktop-b', '/site')!.copy('index.html', copy)).toBeNull();
  const ssh = { sessionId: 's', remoteHostId: 'ssh', workdir: '/site' };
  expect(await createMobileHtmlPreviewCache('desktop-a', '/site', ssh)!.copy('index.html', copy)).toBeNull();
  setMobileAuthOwner('other-html-owner');
  expect(await createMobileHtmlPreviewCache('desktop-a', '/site')!.copy('index.html', copy)).toBeNull();
  setMobileAuthOwner('html-owner');
  const restored = createMobileHtmlPreviewCache('desktop-a', '/site')!;
  let release!: () => void;
  disk.gate = new Promise<void>((resolve) => { release = resolve; });
  const pending = restored.copy('index.html', copy);
  await vi.waitFor(() => expect(disk.copying).toBe(true));
  setMobileAuthOwner('other-html-owner');
  release();
  expect(await pending).toBeNull();
  expect(copy.exists).toBe(false);
});

it('restores complete legacy manifests and rejects paths that the preview cannot publish', async () => {
  setMobileAuthOwner('manifest-owner');
  const cache = createMobileHtmlPreviewCache('desktop', '/site')!;
  const temporary = new File('file:///manifest.json');
  const file = { name: 'index.html', relPath: 'index.html', type: 'file' as const, size: 20 };
  await cache.storeManifest('index.html', [file], temporary);
  expect(await cache.manifest('index.html')).toEqual([file]);
  expect(temporary.exists).toBe(false);
  await cache.storeManifest('index.html', [file, { ...file, relPath: '../secret.html' }], temporary);
  expect(await cache.manifest('index.html')).toBeNull();
});
const metadata = { size: 5, mimeType: "text/html", version: "a".repeat(64) };
it('reuses completed OSS downloads through the same cache and does not retain changed-sized bytes', async () => {
  const cache = await createPeerFileCache('oss-owner');
  disk.files.set('https://oss/file', new Uint8Array(5));
  const result = await cache.download('device', 'url', metadata, 'https://oss/file', () => true);
  expect(result).not.toBeNull();
  releasePeerMedia(peerMediaUri(result!)!);
  expect(await cache.read('device', 'url', metadata, () => true)).not.toBeNull();
  expect(await cache.download('device', 'changed', { ...metadata, size: 6 }, 'https://oss/file', () => true)).toBeNull();
  expect(await cache.read('device', 'changed', metadata, () => true)).toBeNull();
});
it.each([0, 5])('shares %s-byte inline files with the durable version cache', async size => {
  const cache = await createPeerFileCache(`inline-${size}`);
  const result = { ossKey: '', ...metadata, size, inlineBase64: Buffer.alloc(size, 7).toString('base64') };
  await cache.storeInline('device', 'url', result);
  expect(await cache.readLatest('device', 'url', () => true)).toEqual(result);
  expect(await cache.readInline('device', 'url', result, () => true)).toEqual(result);
  expect(await cache.readInline('other-device', 'url', result, () => true)).toBeNull();
  expect(await cache.readInline('device', 'url', { ...result, version: 'b'.repeat(64) }, () => true)).toBeNull();
  expect(await cache.readLatest('device', 'url', () => true)).toEqual(result);
});
it.each(['', '<p>Old</p>'])('persists empty preview files after initial content %j', async (initial) => {
  const account = `empty-preview-${initial.length}`;
  const owner = JSON.stringify(['global', account]);
  setMobileAuthOwner(account);
  const cache = createMobileHtmlPreviewCache('desktop', '/site')!;
  const source = new File(`file:///input-${account}.html`);
  const destination = new File(`file:///output-${account}.html`);
  source.writeSync('<p>Old transfer</p>');
  const transfer = await createPeerFileCache(owner);
  const meta = { ...metadata, size: source.size };
  const media = { ossKey: '', ...meta };
  recordPeerMedia(media, source.uri, () => {});
  await transfer.store('desktop', remoteFileMediaUrl('/site/index.html', undefined, undefined,
    { baseDir: '/site', maxBytes: FILE_PEER_MAX_BYTES }), meta, media);
  source.writeSync(initial);
  await cache.store('index.html', source, 'text/html');
  source.writeSync('');
  await cache.store('index.html', source, 'text/html');
  expect(await cache.copy('index.html', destination)).toBe(0);
  expect(await destination.text()).toBe('');
  const namespace = `files-${createHash('sha256').update(owner).digest('hex')}`;
  const reopened = createRemoteMediaDiskCache(createExpoRemoteMediaDiskCacheIO(namespace));
  const identity = JSON.stringify(['desktop', null, '/site', 'resource', 'index.html']);
  const hit = await reopened.lookup(`html-preview:${identity}`);
  expect(hit?.size).toBe(0);
  expect(await new File(hit!.uri).text()).toBe('');
});
async function seed(owner: string) {
  const cache = await createPeerFileCache(owner);
  const uri = `file:///received/${owner}`;
  disk.files.set(uri, Uint8Array.from([1, 2, 3, 4, 5]));
  const media = { ossKey: "", ...metadata };
  recordPeerMedia(media, uri, () => {
    disk.files.delete(uri);
  });
  await cache.store("device", "url", metadata, media);
  releasePeerMedia(uri);
  return cache;
}
it("awaits the asynchronous copy before returning, and consumer disposal leaves the durable copy intact", async () => {
  const cache = await seed("copy-owner");
  const result = await cache.read("device", "url", metadata, () => true);
  const uri = peerMediaUri(result!)!;
  expect(disk.files.get(uri)).toEqual(Uint8Array.from([1, 2, 3, 4, 5]));
  expect(disk.copying).toBe(false);
  releasePeerMedia(uri);
  expect(
    await cache.read("device", "url", metadata, () => true),
  ).not.toBeNull();
  const other = await createPeerFileCache("other-owner");
  expect(await other.read("device", "url", metadata, () => true)).toBeNull();
});
it("discards a copy completed after cancellation and retains only the reusable source", async () => {
  const cache = await seed("cancel-owner");
  let resume!: () => void,
    active = true;
  disk.gate = new Promise((resolve) => {
    resume = resolve;
  });
  const before = new Set(disk.files.keys());
  const read = cache.read("device", "url", metadata, () => active);
  await vi.waitFor(() => expect(disk.copying).toBe(true));
  active = false;
  resume();
  expect(await read).toBeNull();
  expect(new Set(disk.files.keys())).toEqual(before);
});
it("invalidates a bad cache even if the forced transfer later fails, while consumer copies survive", async () => {
  const cache = await seed("refresh-owner");
  const old = await cache.read("device", "url", metadata, () => true);
  const uri = peerMediaUri(old!)!;
  await cache.invalidate("device", "url");
  expect(await cache.read("device", "url", metadata, () => true)).toBeNull();
  expect(disk.files.get(uri)).toEqual(Uint8Array.from([1, 2, 3, 4, 5]));
});

it("reserves only one copy on a hit and preserves its source when space cannot be reclaimed", async () => {
  const cache = await seed("pressure-owner");
  const before = new Set(disk.files.keys());
  const reserve = 256 * 1024 ** 2;
  disk.available = reserve + metadata.size - 1;
  expect(await cache.read("device", "url", metadata, () => true)).toBeNull();
  expect(new Set(disk.files.keys())).toEqual(before);
  disk.available = reserve + metadata.size;
  const result = await cache.read("device", "url", metadata, () => true);
  expect(result).not.toBeNull();
  releasePeerMedia(peerMediaUri(result!)!);
  expect(new Set(disk.files.keys())).toEqual(before);
});

it.each(['download', 'store', 'direct'] as const)('keeps the old version when %s cannot reserve replacement space', async mode => {
  const cache = await seed(`replace-pressure-${mode}`);
  const before = new Set(disk.files.keys());
  const newer = { ...metadata, version: 'b'.repeat(64) };
  disk.available = 256 * 1024 ** 2 + metadata.size - 1;
  if (mode === 'download') {
    expect(await cache.download('device', 'url', newer, 'https://unavailable', () => true)).toBeNull();
  } else if (mode === 'direct') {
    expect(await cache.prune('device', 'url', newer.size)).toBe(false);
  } else {
    const uri = 'file:///replacement';
    disk.files.set(uri, new Uint8Array(newer.size));
    const result = { ossKey: '', ...newer };
    recordPeerMedia(result, uri, () => disk.files.delete(uri));
    await cache.store('device', 'url', newer, result);
    releasePeerMedia(uri);
  }
  expect(new Set(disk.files.keys())).toEqual(before);
  expect(await cache.readLatest('device', 'url', () => true)).toMatchObject(metadata);
});

it('persists avatar bytes in the existing account cache and reads them without a download', async () => {
  const owner = JSON.stringify(['global', 'avatar-owner']);
  const identity = JSON.stringify(['mac', 'cindy-media://blobs/avatar.png']);
  const source = 'file:///fixture-avatar.png';
  disk.files.set(source, new Uint8Array([1, 2, 3, 4]));
  const cache = await createPeerFileCache(owner);
  expect(await cache.storeAvatar(identity, source, 'image/png', () => true)).toBe(true);
  disk.files.delete(source);
  const namespace = `files-${createHash('sha256').update(owner).digest('hex')}`;
  const reopened = createRemoteMediaDiskCache(createExpoRemoteMediaDiskCacheIO(namespace));
  const hit = await reopened.lookup(`companion-avatar:${identity}`);
  expect(hit?.size).toBe(4);
  expect(await new File(hit!.uri).base64()).toBe('AQIDBA==');
  expect((await cache.lookupAvatar(identity))?.uri).toBe(hit!.uri);
  expect(await cache.lookupAvatar(JSON.stringify(['other-mac', 'cindy-media://blobs/avatar.png']))).toBeNull();
  expect(await (await createPeerFileCache('different-avatar-owner')).lookupAvatar(identity)).toBeNull();
  disk.files.set(source, new Uint8Array([5]));
  expect(await cache.storeAvatar('cancelled', source, 'image/png', () => false)).toBe(false);
  expect(await cache.lookupAvatar('cancelled')).toBeNull();
});

it('rejects non-image avatar responses and persists recovered image bytes using their actual MIME', async () => {
  const cache = await createPeerFileCache('avatar-response-owner');
  const url = 'https://avatars.example.invalid/profile';
  disk.files.set(url, new TextEncoder().encode('<html>Temporary outage</html>'));
  expect(await cache.storeAvatar(url, url, 'image/png', () => true)).toBe(false);
  expect(await cache.lookupAvatar(url)).toBeNull();
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  disk.files.set(url, jpeg);
  expect(await cache.storeAvatar(url, url, 'image/png', () => true)).toBe(true);
  const hit = await cache.lookupAvatar(url);
  expect(hit?.mimeType).toBe('image/jpeg');
  expect(await new File(hit!.uri).base64()).toBe(Buffer.from(jpeg).toString('base64'));
  expect([...disk.files.keys()].filter(uri => uri.includes('/remote-media-share/'))).toEqual([]);
});

it('shares only complete video snapshots and counts overlapping and out-of-order bytes once', async () => {
  const cache = await createPeerFileCache('snapshot');
  const video = { ...metadata, size: 6, mimeType: 'video/mp4' };
  const ranges = (await cache.videoRanges('mac', 'clip', video))!;
  expect(ranges.snapshot()).toEqual({ bytes: 0, start: 0, limit: 6 });
  ranges.write(4, new Uint8Array([5, 6]));
  expect(ranges.snapshot()).toEqual({ bytes: 2, start: 0, limit: 4 });
  ranges.write(0, new Uint8Array([1, 2]));
  ranges.write(1, new Uint8Array([2, 3]));
  expect(ranges.snapshot()).toEqual({ bytes: 5, start: 3, limit: 4 });
  ranges.write(3, new Uint8Array([4]));
  const snapshot = ranges.snapshot()!;
  expect(snapshot).toEqual({ bytes: 6, start: 6, limit: 6, uri: expect.stringMatching(/\.part$/) });
  const content = new Uint8Array([1, 2, 3, 4, 5, 6]);
  expect(disk.files.get(snapshot.uri!)).toEqual(content);
  await vi.waitFor(async () => expect((await cache.lookupVideo('mac', 'clip'))?.isOpen()).toBe(true));
  expect(ranges.snapshot()).toEqual(snapshot);
  expect(await ranges.read(0, 5)).toEqual(content);
  ranges.close();
  expect(ranges.snapshot()).toBeUndefined();
});

it('resumes sparse video reads across players and publishes to the download cache only after filling every hole', async () => {
  const cache = await createPeerFileCache('video-playback');
  const content = Buffer.alloc(HEAD + 2 * BLOCK + 11);
  for (let i = 0; i < content.length; i++) content[i] = i % 251;
  const video = { ...metadata, size: content.length, mimeType: 'video/mp4', ossKey: '' };
  const reply = (start: number, end: number) => ({ ...video, playbackOffset: start,
    playbackBase64: content.subarray(start, end + 1).toString('base64') });
  const fetch = vi.fn(async ({ start, end }: FilePeerRange) => reply(start, end));
  const open = async () => {
    const ranges = (await cache.videoRanges('mac', 'clip', video))!;
    const read = createPlaybackReader('mac', reply(0, HEAD - 1), 1, () => true, fetch, ranges)!;
    return { read, close() { read.close(); ranges.close(); } };
  };
  const tail = HEAD + BLOCK * 2;
  const first = await open();
  await first.read(HEAD, HEAD + 4);
  await first.read(tail, tail + 4);
  const second = await open();
  expect(Buffer.from((await second.read(HEAD + 1, HEAD + 5))!)).toEqual(content.subarray(HEAD + 1, HEAD + 6));
  first.close();
  second.close();
  expect(await cache.lookupVideo('mac', 'clip')).toBeUndefined();
  const start = (await cache.lookupVideoStart('mac', 'clip'))!;
  expect(start.version).toBe(video.version);
  expect(start.size).toBe(content.length);
  expect(Buffer.from(start.prefix).equals(content.subarray(0, HEAD))).toBe(true);
  const resumed = await open();
  expect(Buffer.from((await resumed.read(tail, tail + 5))!)).toEqual(content.subarray(tail, tail + 6));
  expect(Buffer.from((await resumed.read(HEAD, HEAD + 5))!)).toEqual(content.subarray(HEAD, HEAD + 6));
  expect(fetch.mock.calls.map(([r]) => r.start)).toEqual([HEAD, tail]);
  await resumed.read(HEAD + BLOCK, HEAD + BLOCK + 1);
  resumed.close();
  expect(fetch.mock.calls.map(([r]) => r.start)).toEqual([HEAD, tail, HEAD + BLOCK]);
  const local = await vi.waitFor(async () => {
    const hit = await cache.lookupVideo('mac', 'clip');
    expect(hit?.isOpen()).toBe(true);
    return hit!;
  });
  const release = local.retain();
  expect(Buffer.from(disk.files.get(local.url)!).equals(content)).toBe(true);
  release();
  const exported = await cache.read('mac', 'clip', video, () => true);
  expect(Buffer.from(disk.files.get(peerMediaUri(exported!)!)!).equals(content)).toBe(true);
});

it('fills just the missing video bytes when a file card saves a previously played original', async () => {
  const cache = await createPeerFileCache('video-save');
  const video = { ...metadata, mimeType: 'video/mp4' };
  const view = 'xdt-file://open?path=%2Fwork%2Ffilm+1.mp4';
  const save = 'xdt-file://local/?path=%2Fwork%2Ffilm%201.mp4&baseDir=%2Fwork';
  const ranges = (await cache.videoRanges('mac', view, video))!;
  ranges.write(0, Uint8Array.of(1, 2));
  ranges.write(4, Uint8Array.of(5));
  ranges.close();
  const fetch = vi.fn(async (_range: FilePeerRange) => Uint8Array.of(3, 4));
  const changed = { ...video, version: 'b'.repeat(64) };
  expect(await cache.resumeDownload('mac', save, changed, () => true, fetch)).toBeUndefined();
  expect(await cache.resumeDownload('mac', save, video, () => false, fetch)).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
  const result = await cache.resumeDownload('mac', save, video, () => true, fetch);
  expect(fetch.mock.calls).toEqual([[{ start: 2, end: 3, version: video.version }]]);
  const uri = peerMediaUri(result!)!;
  expect(disk.files.get(uri)).toEqual(Uint8Array.of(1, 2, 3, 4, 5));
  releasePeerMedia(uri);
  await vi.waitFor(async () => expect((await cache.lookupVideo('mac', view))?.isOpen()).toBe(true));
  expect(await cache.lookupVideo('mac', view + '\u0000videoCompat=mobile')).toBeUndefined();
  expect(await cache.lookupVideo('other', view)).toBeUndefined();
});

it('isolates partial video by account, device, source, version and size, and skips invalid or low-space writes', async () => {
  const cache = await createPeerFileCache('one');
  const other = await createPeerFileCache('two');
  const video = { ...metadata, mimeType: 'video/mp4' };
  const source = (await cache.videoRanges('mac', 'sample', video))!;
  source.write(1, new Uint8Array([4, 3]));
  source.close();
  for (const entry of [
    await other.videoRanges('mac', 'sample', video),
    await cache.videoRanges('mac2', 'sample', video),
    await cache.videoRanges('mac', 'sample-compat', video),
    await cache.videoRanges('mac', 'sample', { ...video, version: 'b'.repeat(64) }),
    await cache.videoRanges('mac', 'sample', { ...video, size: 6 }),
  ]) {
    expect(entry!.read(1, 2)).toBeUndefined();
    entry!.close();
  }
  const original = (await cache.videoRanges('mac', 'sample', video))!;
  expect(await original.read(1, 2)).toEqual(new Uint8Array([4, 3]));
  expect(original.read(0, 2)).toBeUndefined();
  original.close();
  expect(await cache.videoRanges('mac', 'x', { ...video, version: undefined })).toBeUndefined();
  disk.available = 0;
  expect(await cache.videoRanges('mac', 'low', video)).toBeUndefined();
});

it('borrows only verified bytes of an interrupted video download and releases the partial after promotion', async () => {
  const owner = 'partial-download';
  const cache = await createPeerFileCache(owner);
  const video = { ...metadata, mimeType: 'video/mp4' };
  const uri = 'file:///interrupted';
  disk.files.set(uri, new Uint8Array([20, 21, 22]));
  const dispose = vi.fn(() => { disk.files.delete(uri); });
  peerDownloadResumes.save({ owner, device: 'mac', url: 'clip', uri, received: 3, totalSize: video.size,
    version: video.version, mimeType: video.mimeType, dispose });
  const changed = (await cache.videoRanges('mac', 'clip', { ...video, version: 'c'.repeat(64) }))!;
  expect(changed.read(0, 2)).toBeUndefined();
  changed.close();
  const current = (await cache.videoRanges('mac', 'clip', video))!;
  expect(current.read(1, 3)).toBeUndefined();
  expect(await current.read(0, 2)).toEqual(new Uint8Array([20, 21, 22]));
  expect(dispose).not.toHaveBeenCalled();
  current.write(3, new Uint8Array([23, 24]));
  current.close();
  await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
  const complete = (await cache.lookupVideo('mac', 'clip'))!;
  expect(disk.files.get(complete.url)).toEqual(new Uint8Array([20, 21, 22, 23, 24]));
});

it('charges only downloaded bytes for large videos and evicts old idle fragments without interrupting players', async () => {
  const cache = await createPeerFileCache('pressure');
  const video = { ...metadata, size: FILE_PEER_MAX_BYTES, mimeType: 'video/mp4' };
  const open = async (url: string) => (await cache.videoRanges('mac', url, video))!;
  const bytes = new Uint8Array([1, 2]);
  const active = await open('playing');
  active.write(0, bytes);
  for (let i = 0; i < 25; i++) {
    const file = await open(String(i));
    file.write(0, bytes);
    file.close();
  }
  expect(await active.read(0, 1)).toEqual(bytes);
  const recent = await open('23');
  expect(await recent.read(0, 1)).toEqual(bytes);
  recent.close();
  const evicted = await open('0');
  expect(evicted.read(0, 1)).toBeUndefined();
  evicted.close();
  active.close();
});

it('falls back when a partial disappears or its saved ranges no longer fit the file', async () => {
  const cache = await createPeerFileCache('evicted');
  const video = { ...metadata, mimeType: 'video/mp4' };
  const open = async () => (await cache.videoRanges('mac', 'clip', video))!;
  const before = new Set(disk.files.keys());
  const active = await open();
  active.write(0, new Uint8Array([1, 2, 3]));
  active.close();
  const path = [...disk.files.keys()].find(uri => uri.endsWith('.part') && !before.has(uri))!;
  disk.files.set(path, new Uint8Array(1));
  const again = await open();
  expect(again.read(0, 1)).toBeUndefined();
  again.write(0, new Uint8Array([8, 9]));
  disk.files.delete(path);
  expect(again.snapshot()).toBeUndefined();
  await expect(again.read(0, 1)).rejects.toThrow();
  expect(again.read(0, 1)).toBeUndefined();
  again.close();
});

it('never promotes zero-filled holes if the OS truncates an active sparse video', async () => {
  const cache = await createPeerFileCache('truncated-active');
  const video = { ...metadata, size: 6, mimeType: 'video/mp4' };
  const before = new Set(disk.files.keys());
  const active = (await cache.videoRanges('mac', 'clip', video))!;
  active.write(0, new Uint8Array([1, 2, 3]));
  const path = [...disk.files.keys()].find(uri => uri.endsWith('.part') && !before.has(uri))!;
  disk.files.set(path, new Uint8Array(1));
  expect(active.snapshot()).toBeUndefined();
  active.write(3, new Uint8Array([4, 5, 6]));
  expect(active.snapshot()).toBeUndefined();
  expect(active.read(0, 5)).toBeUndefined();
  active.close();
  expect(disk.files.has(path)).toBe(false);
  expect(await cache.lookupVideo('mac', 'clip')).toBeUndefined();
});

it('validates the last watched version first when a video has been replaced at the same path', async () => {
  const cache = await createPeerFileCache('replaced-clip');
  for (const letter of ['a', 'b']) {
    const video = { version: letter.repeat(64), size: HEAD + 1, mimeType: 'video/mp4' };
    const active = (await cache.videoRanges('mac', 'clip', video))!;
    active.write(0, new Uint8Array(HEAD).fill(letter.charCodeAt(0)));
    active.close();
  }
  const start = await cache.lookupVideoStart('mac', 'clip');
  expect(start?.version).toBe('b'.repeat(64));
  expect(start?.prefix[0]).toBe(98);
});

it('reconstructs covered spans and the local playback start from the manifest after a cold start', async () => {
  const owner = 'cold-start';
  const video = { ...metadata, size: HEAD + 20, mimeType: 'video/mp4' };
  const cache = await createPeerFileCache(owner);
  const entry = (await cache.videoRanges('mac', 'clip', video))!;
  entry.write(0, new Uint8Array(HEAD).fill(27));
  entry.write(HEAD + 19, new Uint8Array([82]));
  entry.close();
  // reset-modules: simulate a cold start without the in-memory video range index.
  vi.resetModules();
  const reopened = await (await import('@/device-link/peerFileCache')).createPeerFileCache(owner);
  const start = await reopened.lookupVideoStart('mac', 'clip');
  expect(start?.prefix.length).toBe(HEAD);
  expect(start?.prefix[HEAD - 1]).toBe(27);
  expect(await reopened.lookupVideoStart('another', 'clip')).toBeUndefined();
  const restored = (await reopened.videoRanges('mac', 'clip', video))!;
  expect(restored.read(HEAD, HEAD + 19)).toBeUndefined();
  expect(await restored.read(HEAD + 19, HEAD + 19)).toEqual(new Uint8Array([82]));
  restored.close();
});

const MB = 1024 * 1024;
const pattern = (size: number) => {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < size; index++) bytes[index] = index % 251;
  return bytes;
};
const sameBytes = (uri: string, expected: Uint8Array) => Buffer.compare(disk.files.get(uri)!, expected) === 0;

it.each(['application/zip', 'video/mp4'])('continues an interrupted %s download from the bytes already received', async mimeType => {
  const cache = await createPeerFileCache('adopt-' + mimeType);
  const body = pattern(3 * MB + 10);
  const file = { ...metadata, mimeType, size: body.length };
  const key = (await cache.partialKey('mac', 'archive', file))!;
  disk.files.set('file:///staged', body.slice(0, 2 * MB));
  expect(cache.hasPartial(key)).toBe(false);
  expect(adoptDownloadPrefix(key, 'file:///staged')).toBe(true);
  expect(cache.hasPartial(key)).toBe(true);
  disk.files.set('file:///shorter', body.slice(0, MB));
  expect(adoptDownloadPrefix(key, 'file:///shorter')).toBe(false);

  const asked: number[] = [];
  const progress: number[] = [];
  let online = false;
  const resume = () => cache.resumeDownload('mac', 'archive', file, () => true, async ({ start, end }) => {
    asked.push(start);
    return start === 2 * MB || online ? body.slice(start, end + 1) : null;
  }, loaded => progress.push(loaded));
  expect(await resume()).toBeNull();
  online = true;
  const complete = await resume();
  expect(asked).toEqual([2 * MB, 3 * MB, 3 * MB]);
  expect(progress).toEqual([2 * MB, 3 * MB, 3 * MB, body.length]);
  expect(sameBytes(peerMediaUri(complete!)!, body)).toBe(true);
});

it('keeps the older partial when a newer prefix cannot be adopted', async () => {
  const cache = await createPeerFileCache('adopt-no-room');
  const body = pattern(4 * MB);
  const file = { ...metadata, mimeType: 'application/zip', size: body.length };
  const key = (await cache.partialKey('mac', 'archive', file))!;
  disk.files.set('file:///staged-first', body.slice(0, 2 * MB));
  expect(adoptDownloadPrefix(key, 'file:///staged-first')).toBe(true);
  disk.files.set('file:///staged-longer', body.slice(0, 3 * MB));
  disk.available = 0;
  expect(adoptDownloadPrefix(key, 'file:///staged-longer')).toBe(false);
  disk.available = 10 * 1024 ** 3;
  expect(cache.hasPartial(key)).toBe(true);
  const asked: number[] = [];
  await cache.resumeDownload('mac', 'archive', file, () => true, async ({ start, end }) => {
    asked.push(start);
    return body.slice(start, end + 1);
  });
  expect(asked[0]).toBe(2 * MB);
});

it('keeps nothing of a file that has since changed on the computer', async () => {
  const cache = await createPeerFileCache('adopt-changed');
  const file = { ...metadata, mimeType: 'application/zip', size: 3 * MB };
  disk.files.set('file:///staged-old', pattern(2 * MB));
  expect(adoptDownloadPrefix((await cache.partialKey('mac', 'archive', file))!, 'file:///staged-old')).toBe(true);
  const changed = { ...file, version: 'd'.repeat(64) };
  expect(cache.hasPartial((await cache.partialKey('mac', 'archive', changed))!)).toBe(false);
  expect(await cache.resumeDownload('mac', 'archive', changed, () => true, vi.fn())).toBeUndefined();
});

it('downloads large cloud files in pieces and asks only for the missing ones after a dropped connection', async () => {
  vi.useFakeTimers();
  try {
    const cache = await createPeerFileCache('cloud-pieces');
    const body = pattern(17 * MB);
    const file = { ...metadata, mimeType: 'application/zip', size: body.length };
    disk.files.set('https://oss/large', body);
    disk.ranges = [];
    const progress = vi.fn((loaded: number) => { if (loaded >= 8 * MB) disk.offline = true; });
    const outcome = vi.fn();
    void cache.download('mac', 'large', file, 'https://oss/large', () => true, undefined, progress)
      .then(outcome, (error: Error) => outcome(error.message));
    await vi.waitFor(() => expect(outcome).toHaveBeenCalledExactlyOnceWith('DOWNLOAD_INTERRUPTED'), { interval: 500, timeout: 4_000 });
    vi.useRealTimers();
    expect(new Set(disk.ranges)).toEqual(new Set([`bytes=0-${8 * MB - 1}`, `bytes=${8 * MB}-${16 * MB - 1}`]));
    disk.offline = false;
    disk.ranges = [];
    const complete = await cache.download('mac', 'large', file, 'https://oss/large', () => true);
    expect(disk.ranges).toEqual([`bytes=${8 * MB}-${16 * MB - 1}`, `bytes=${16 * MB}-${17 * MB - 1}`]);
    expect(sameBytes(peerMediaUri(complete!)!, body)).toBe(true);
  } finally { vi.useRealTimers(); }
});
