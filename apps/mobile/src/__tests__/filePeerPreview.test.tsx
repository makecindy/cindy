// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteMediaDiskCacheIO } from '@/session/remoteMediaDiskCache';

const h = vi.hoisted(() => {
  const fsFiles = new Map<string, Uint8Array>();
  const indexes = new Map<string, string | null>();
  function makeDiskIo(namespace = 'remote-media'): RemoteMediaDiskCacheIO {
    const prefix = `file:///cache/${namespace}/`;
    const uriOf = (name: string) => `${prefix}${name}`;
    return {
      ensureDir: () => undefined,
      readIndexText: async () => indexes.get(namespace) ?? null,
      writeIndexText: (text: string) => {
        indexes.set(namespace, text);
      },
      fileExists: (name) => fsFiles.has(uriOf(name)),
      fileSize: (name) => fsFiles.get(uriOf(name))?.length ?? -1,
      fileUri: uriOf,
      deleteFile: (name) => {
        fsFiles.delete(uriOf(name));
      },
      download: async (url, name, expectedSize) => {
        const bytes = fsFiles.get(url);
        if (!bytes) return null;
        if (expectedSize !== undefined && bytes.length !== expectedSize) return null;
        fsFiles.set(uriOf(name), bytes.slice());
        return bytes.length;
      },
      writeFileBase64: (name, base64) => {
        const bytes = Uint8Array.from(Buffer.from(base64, 'base64'));
        fsFiles.set(uriOf(name), bytes);
        return bytes.length;
      },
      listFiles: () =>
        [...fsFiles.keys()]
          .filter((uri) => uri.startsWith(prefix))
          .map((uri) => uri.slice(prefix.length)),
    };
  }
  return {
    fsFiles,
    makeDiskIo,
    availableDiskSpace: 10 * 1024 ** 3,
    resetMediaDisk() {
      indexes.clear();
    },
    seq: 0,
    userId: 'owner-preview-test',
    props: null as any,
    rpc: vi.fn(),
    openLink: vi.fn(async () => {}),
    payloadsByTicket: new Map<string, Uint8Array>(),
  };
});

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  View: ({ children }: any) => children,
  AppState: {
    currentState: 'active',
    addEventListener: () => ({ remove() {} }),
  },
}));
vi.mock('react-native-webview', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return {
    WebView: forwardRef((props: any, ref) => {
      h.props = props;
      useImperativeHandle(ref, () => ({
        injectJavaScript(script: string) {
          const match = /^window\.filePeerMessage\((.*)\);true;$/.exec(script);
          if (!match) return;
          const message = JSON.parse(match[1]);
          if (message.type === 'writeReply') return;
          if (message.action === 'receive') {
            const [, ticket, , sink] = message.args as [string, string, number, string];
            const bytes = h.payloadsByTicket.get(ticket) ?? new Uint8Array(0);
            if (bytes.length > 0) {
              props.onMessage({
                nativeEvent: {
                  data: JSON.stringify({
                    type: 'write',
                    id: `w-${++h.seq}`,
                    args: [sink, 0, Buffer.from(bytes).toString('base64')],
                  }),
                },
              });
            }
            props.onMessage({
              nativeEvent: {
                data: JSON.stringify({ type: 'reply', id: message.id, ok: true, result: undefined }),
              },
            });
            return;
          }
          const result = message.action === 'stats' ? JSON.stringify({ path: 'relay' }) : 'v=0';
          props.onMessage({
            nativeEvent: {
              data: JSON.stringify({ type: 'reply', id: message.id, ok: true, result }),
            },
          });
        },
      }));
      return null;
    }),
  };
});
vi.mock('expo-file-system', () => {
  class MockFile {
    uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = parts.map((p) => (typeof p === 'string' ? p : p.uri)).join('/');
    }
    static async downloadFileAsync(url: string, target: { uri: string }) {
      const bytes = h.fsFiles.get(url);
      if (!bytes) throw new Error('missing');
      h.fsFiles.set(target.uri, bytes.slice());
      return new MockFile(target.uri);
    }
    get exists() {
      return h.fsFiles.has(this.uri);
    }
    get name() {
      return this.uri.split('/').at(-1)!;
    }
    get size() {
      return h.fsFiles.get(this.uri)?.length ?? 0;
    }
    create() {
      h.fsFiles.set(this.uri, new Uint8Array(0));
    }
    delete() {
      h.fsFiles.delete(this.uri);
    }
    moveSync(target: { uri: string }) {
      const bytes = h.fsFiles.get(this.uri);
      if (!bytes) throw new Error('missing');
      h.fsFiles.set(target.uri, bytes);
      h.fsFiles.delete(this.uri);
      this.uri = target.uri;
    }
    async copy(target: { uri: string }) {
      const bytes = h.fsFiles.get(this.uri);
      if (!bytes) throw new Error('missing');
      h.fsFiles.set(target.uri, bytes.slice());
    }
    writeSync(value: string | Uint8Array) {
      h.fsFiles.set(
        this.uri,
        typeof value === 'string' ? new TextEncoder().encode(value) : value.slice(),
      );
    }
    async text() {
      return new TextDecoder().decode(h.fsFiles.get(this.uri) ?? new Uint8Array(0));
    }
    async base64() {
      return Buffer.from(h.fsFiles.get(this.uri) ?? new Uint8Array(0)).toString('base64');
    }
    open() {
      const uri = this.uri;
      const chunks: Uint8Array[] = [];
      return {
        offset: 0,
        readBytes: async function (length: number) {
          return (h.fsFiles.get(uri) ?? new Uint8Array(0)).slice(this.offset, this.offset + length);
        },
        writeBytesSync: (bytes: Uint8Array) => {
          chunks.push(bytes.slice());
          const total = chunks.reduce((sum, c) => sum + c.length, 0);
          const merged = new Uint8Array(total);
          let pos = 0;
          for (const c of chunks) {
            merged.set(c, pos);
            pos += c.length;
          }
          h.fsFiles.set(this.uri, merged);
        },
        close() {},
      };
    }
  }
  return {
    Paths: { cache: 'file:///cache', get availableDiskSpace() { return h.availableDiskSpace; } },
    Directory: class {
      uri: string;
      constructor(...parts: Array<string | { uri: string }>) {
        this.uri = parts.map((p) => (typeof p === 'string' ? p : p.uri)).join('/');
      }
      get exists() {
        return true;
      }
      create() {}
      list() {
        return [...h.fsFiles.keys()]
          .filter((uri) => uri.startsWith(`${this.uri}/`))
          .map((uri) => new MockFile(uri));
      }
    },
    File: MockFile,
  };
});
vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'sha256' },
  digestStringAsync: async (_alg: string, text: string) =>
    createHash('sha256').update(text).digest('hex'),
  randomUUID: () => `00000000-0000-0000-0000-${String(++h.seq).padStart(12, '0')}`,
}));
vi.mock('@/session/remoteMediaDiskCacheExpo', async (original) => ({
  ...(await original<typeof import('@/session/remoteMediaDiskCacheExpo')>()),
  createExpoRemoteMediaDiskCacheIO: (namespace?: string) => h.makeDiskIo(namespace),
  withDownloadedRemoteMediaFile: vi.fn(),
}));
vi.mock('@/session/sentAttachmentThumbStore', () => ({
  resolveSentAttachmentThumb: async () => null,
}));
vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => ({
    isAuthenticated: true,
    user: { id: h.userId },
    accountGeneration: 1,
    apiFetch: vi.fn(async () => ({})),
  }),
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({
    connectionEpoch: 1,
    status: 'online',
    invoke: h.rpc,
    openLink: h.openLink,
  }),
}));
vi.mock('@/config/env', () => ({
  DEVICE_LINK_API_BASE_URL: 'https://example.test',
  getActiveMobileSessionRealm: () => 'global',
}));
vi.mock('@cindy/device-link', async (original) => ({
  ...(await original<typeof import('@cindy/device-link')>()),
  resolveDesktopIceServers: async () => [],
}));

import { FILE_PEER_CHANNEL, sharedTaskHostPeer } from '@cindy/device-link';
import { DEVICE_LINK_MEDIA_FETCH_CHANNEL } from '@cindy/maker-shared/device-link-contract';
import type { AuthContextValue } from '@/auth/AuthContext';
import { setMobileAuthOwner, __testing as authOwnerTesting } from '@/auth/authOwnerGeneration';
import { createMobileMakerTransport, type RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { createPeerFileCache } from '@/device-link/peerFileCache';
import { clearPeerMedia, peerMediaUri, recordPeerMedia, releasePeerMedia } from '@/device-link/peerFileRegistry';
import { PeerFileTransport } from '@/device-link/peerFileTransport';
import {
  createCachedRemoteMediaQueue,
  remoteMediaDiskSource,
  resolveImageShareUri,
  sharedRemoteMediaDiskCache,
} from '@/session/cachedRemoteMediaQueue';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, ...Array.from({ length: 120 }, (_, i) => i)]);
const WEBP_PREVIEW_BYTES = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 1, 2, 3, 4]);
const DOC_BYTES = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
const SOURCE_VERSION = 'a'.repeat(64);
const DOC_VERSION = 'b'.repeat(64);

describe('mobile filePeer WebP preview & cache isolation', () => {
  let root: Root;

  beforeEach(() => {
    h.fsFiles.clear();
    h.resetMediaDisk();
    h.payloadsByTicket.clear();
    h.seq = 0;
    h.rpc.mockReset();
    h.openLink.mockClear();
    setMobileAuthOwner(h.userId);
    root = createRoot(document.createElement('div'));
    act(() => root.render(createElement(PeerFileTransport)));
    act(() => h.props.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'ready' }) } }));
  });

  afterEach(() => {
    act(() => root.unmount());
    clearPeerMedia();
    authOwnerTesting.reset();
  });

  function installDesktopPeerMock(mode: 'modern' | 'legacy') {
    const opens: Array<Record<string, unknown>> = [];
    const metadataReads: Array<Record<string, unknown>> = [];
    let ticketSeq = 0;
    let version = SOURCE_VERSION;
    let originalBytes: Uint8Array = PNG_BYTES;
    let previewBytes: Uint8Array = WEBP_PREVIEW_BYTES;
    h.rpc.mockImplementation(async (_device: string, channel: string, [request]: any[]) => {
      if (channel === DEVICE_LINK_MEDIA_FETCH_CHANNEL) {
        metadataReads.push(request);
        const isDoc = String(request.url).endsWith('.pdf');
        return {
          ossKey: '',
          size: isDoc ? DOC_BYTES.length : originalBytes.length,
          mimeType: isDoc ? 'application/pdf' : 'image/png',
          version: isDoc ? DOC_VERSION : version,
          transferRequired: true,
        };
      }
      if (channel === FILE_PEER_CHANNEL) {
        if (request.action === 'caps') {
          return { version: 1, streaming: true, rangeReads: true, idleMs: 300_000, sessionBound: true };
        }
        if (request.action === 'offer') {
          return { connection: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', sdp: 'v=0' };
        }
        if (request.action === 'open') {
          opens.push(request);
          const ticket = `bbbbbbbb-bbbb-bbbb-bbbb-${String(++ticketSeq).padStart(12, '0')}`;
          const isDoc = String(request.url).endsWith('.pdf');
          if (!isDoc && mode === 'modern' && request.preview?.format === 'webp') {
            h.payloadsByTicket.set(ticket, previewBytes);
            return {
              ticket,
              size: previewBytes.length,
              mimeType: 'image/webp',
              preview: true,
            };
          }
          const bytes = isDoc ? DOC_BYTES : originalBytes;
          h.payloadsByTicket.set(ticket, bytes);
          return {
            ticket,
            size: bytes.length,
            mimeType: isDoc ? 'application/pdf' : 'image/png',
            version: isDoc ? DOC_VERSION : version,
          };
        }
        if (request.action === 'close') return { ok: true };
      }
      throw new Error(`Unexpected RPC: ${channel}`);
    });
    return {
      opens,
      metadataReads,
      replaceImage(nextOriginal: Uint8Array, nextPreview: Uint8Array) {
        originalBytes = nextOriginal;
        previewBytes = nextPreview;
        version = createHash('sha256').update(nextOriginal).digest('hex');
      },
    };
  }

  it('rechecks the source when a workspace image changes between prepare and open', async () => {
    const peer = installDesktopPeerMock('modern');
    const maker = createMobileMakerTransport({ deviceId: 'desktop-1', invoke: h.rpc as RemoteInvoke });
    const original = { kind: 'image' as const, url: 'xdt-file://open?path=%2Fworkspace%2Fprepare-race.png' };
    const thumbnail = { ...original, thumbnail: true };
    const openChat = () => createCachedRemoteMediaQueue(() => ({
      deviceId: 'desktop-1',
      fetchRemoteMedia: maker.fetchRemoteMedia,
      apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
      diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
    }));
    const chat = openChat();
    const offline = openChat();
    try {
      const first = await chat.queue.request(thumbnail);
      await chat.queue.request(original);
      const nextOriginal = PNG_BYTES.map((byte, i) => i === 4 ? byte + 1 : byte);
      const nextPreview = WEBP_PREVIEW_BYTES.map((byte, i) => i === 12 ? byte + 1 : byte);
      const rpc = h.rpc.getMockImplementation()!;
      let changed = false;
      h.rpc.mockImplementation(async (...args) => {
        if (!changed && args[1] === FILE_PEER_CHANNEL && args[2][0].action === 'open') {
          changed = true;
          peer.replaceImage(nextOriginal, nextPreview);
        }
        return rpc(...args);
      });
      const second = await chat.queue.request(thumbnail, { forceRefresh: true });
      expect(h.fsFiles.get(second.url)).toEqual(nextPreview);
      expect(second.url).not.toBe(first.url);
      expect(h.fsFiles.get(first.url)).toEqual(WEBP_PREVIEW_BYTES);
      h.rpc.mockRejectedValue(new Error('DEVICE_OFFLINE'));
      await expect(offline.queue.request(original)).rejects.toThrow('DEVICE_OFFLINE');
    } finally {
      chat.releaseAll();
      offline.releaseAll();
    }
  });

  const concurrentReads = [
    { thumbnail: true, peer: false },
    { thumbnail: false, peer: false },
    { thumbnail: true, peer: true },
    { thumbnail: false, peer: true },
  ].flatMap(args => ['current', 'stale', 'offline'].map(outcome => ({ ...args, outcome })));

  it.each(concurrentReads)('checks late $outcome images (thumbnail=$thumbnail, peer=$peer)', async ({ thumbnail, peer, outcome }) => {
    const [lateVersion, earlyVersion] = outcome === 'stale' ? [DOC_VERSION, SOURCE_VERSION] : [SOURCE_VERSION, DOC_VERSION];
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const image = { kind: 'image' as const, url: `xdt-file://open?path=%2Fworkspace%2Flate-${thumbnail}-${peer}-${outcome}.png` };
    const desktop = installDesktopPeerMock('modern');
    const maker = createMobileMakerTransport({ deviceId: 'desktop-1', invoke: h.rpc as RemoteInvoke });
    let offline = false;
    const openChat = () => createCachedRemoteMediaQueue(() => ({
      deviceId: 'desktop-1',
      fetchRemoteMedia: async (url, options) => {
        if (offline) throw new Error('DEVICE_OFFLINE');
        if (options?.metadataOnly) return maker.fetchRemoteMedia(url, options);
        const delayed = !!options?.thumbnail === thumbnail;
        if (delayed) {
          started.resolve();
          await finish.promise;
        }
        const bytes = options?.thumbnail ? WEBP_PREVIEW_BYTES : PNG_BYTES;
        const result = {
          ossKey: '', mimeType: options?.thumbnail ? 'image/webp' : 'image/png',
          version: delayed ? lateVersion : earlyVersion, size: bytes.length,
          ...(options?.thumbnail ? { preview: true } : {}),
        };
        if (!peer) return { ...result, inlineBase64: Buffer.from(bytes).toString('base64') };
        const uri = `file:///staging/late-${result.version}`;
        h.fsFiles.set(uri, bytes);
        recordPeerMedia(result, uri, () => h.fsFiles.delete(uri));
        return result;
      },
      apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
      diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
    }));
    const first = openChat();
    const second = openChat();
    const reopened = openChat();
    try {
      const pending = first.queue.request({ ...image, thumbnail });
      await started.promise;
      const other = { ...image, thumbnail: !thumbnail };
      const saved = await second.queue.request(other);
      if (outcome === 'offline') h.rpc.mockRejectedValue(new Error('DEVICE_OFFLINE'));
      finish.resolve();
      const late = await pending;
      if (peer) expect(h.fsFiles.get(late.url)).toEqual(thumbnail ? WEBP_PREVIEW_BYTES : PNG_BYTES);
      first.releaseAll();
      second.releaseAll();
      offline = true;
      const lateIsCurrent = outcome === 'current';
      const current = lateIsCurrent ? { ...image, thumbnail } : other;
      const expected = lateIsCurrent ? late.url : saved.url;
      expect((await reopened.queue.request(current)).url).toBe(expected);
      if (current.thumbnail) await expect(reopened.queue.request(image)).rejects.toThrow('DEVICE_OFFLINE');
      else expect((await reopened.queue.request({ ...image, thumbnail: true })).url).toBe(expected);
      expect(h.rpc).toHaveBeenCalledTimes(1);
      expect(h.rpc.mock.calls[0].slice(0, 3)).toEqual([
        'desktop-1', DEVICE_LINK_MEDIA_FETCH_CHANNEL, [{ url: image.url, prepareOnly: true, metadataOnly: true }],
      ]);
      expect(desktop.opens).toHaveLength(0);
    } finally {
      finish.resolve();
      first.releaseAll();
      second.releaseAll();
      reopened.releaseAll();
    }
  });

  it('refreshes both cached renditions when the workspace file changes at the same URL', async () => {
    const peer = installDesktopPeerMock('modern');
    const url = 'xdt-file://open?path=%2Fworkspace%2Fmutable.png';
    const maker = createMobileMakerTransport({ deviceId: 'desktop-1', invoke: h.rpc as RemoteInvoke });
    const openChat = () => createCachedRemoteMediaQueue(() => ({
      fetchRemoteMedia: maker.fetchRemoteMedia,
      apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
      diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
    }));
    const original = { kind: 'image' as const, url };
    const thumbnail = { ...original, thumbnail: true };
    const firstChat = openChat();
    const oldThumbnail = await firstChat.queue.request(thumbnail);
    expect(h.fsFiles.get(oldThumbnail.url)).toEqual(WEBP_PREVIEW_BYTES);
    expect(h.fsFiles.get((await firstChat.queue.request(original)).url)).toEqual(PNG_BYTES);
    firstChat.releaseAll();

    const nextOriginal = PNG_BYTES.map((byte, index) => index === 4 ? byte + 1 : byte);
    const nextPreview = WEBP_PREVIEW_BYTES.map((byte, index) => index === 12 ? byte + 1 : byte);
    peer.replaceImage(nextOriginal, nextPreview);
    const reopened = openChat();
    try {
      const refreshed = await reopened.queue.request(thumbnail);
      expect(h.fsFiles.get(refreshed.url)).toEqual(nextPreview);
      expect(refreshed.url).not.toBe(oldThumbnail.url);
      expect(h.fsFiles.get((await reopened.queue.request(original)).url)).toEqual(nextOriginal);
      expect(peer.opens).toHaveLength(4);
    } finally {
      reopened.releaseAll();
    }

    const reopenedAgain = openChat();
    try {
      const metadataBefore = peer.metadataReads.length;
      expect(h.fsFiles.get((await reopenedAgain.queue.request(thumbnail)).url)).toEqual(nextPreview);
      expect(h.fsFiles.get((await reopenedAgain.queue.request(original)).url)).toEqual(nextOriginal);
      expect(peer.metadataReads.length).toBeGreaterThan(metadataBefore);
      expect(peer.metadataReads.slice(metadataBefore)).not.toContainEqual(expect.objectContaining({ mediaStart: 'image' }));
      expect(peer.opens).toHaveLength(4);
    } finally {
      reopenedAgain.releaseAll();
    }
  });

  it.each([true, false])('requires shared task authorization even with a cached workspace image (thumbnail=%s)', async (thumbnail) => {
    const deviceId = sharedTaskHostPeer('joined', 'desktop-1');
    const media = { kind: 'image' as const, url: 'xdt-file://open?path=%2Fworkspace%2Fshared.png', thumbnail };
    const bytes = thumbnail ? WEBP_PREVIEW_BYTES : PNG_BYTES;
    h.rpc.mockResolvedValue({
      ossKey: '', mimeType: thumbnail ? 'image/webp' : 'image/png', size: bytes.length,
      inlineBase64: Buffer.from(bytes).toString('base64'), sourceVersion: SOURCE_VERSION,
    });
    const maker = createMobileMakerTransport({ deviceId, invoke: h.rpc as RemoteInvoke });
    const openChat = () => createCachedRemoteMediaQueue(() => ({
      deviceId,
      fetchRemoteMedia: maker.fetchRemoteMedia,
      apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
      diskSource: (u) => remoteMediaDiskSource(h.userId, deviceId, u),
    }));
    const online = openChat();
    expect(h.fsFiles.get((await online.queue.request(media)).url)).toEqual(bytes);
    online.releaseAll();

    h.rpc.mockRejectedValue(new Error('DEVICE_OFFLINE'));
    const offline = openChat();
    try {
      await expect(offline.queue.request(media)).rejects.toThrow('DEVICE_OFFLINE');
    } finally {
      offline.releaseAll();
    }
  });

  it('marks a cached original fallback only until the workspace image is known to have changed', async () => {
    const peer = installDesktopPeerMock('modern');
    const url = 'xdt-file://open?path=%2Fworkspace%2Fchanged.png';
    const maker = createMobileMakerTransport({ deviceId: 'desktop-1', invoke: h.rpc as RemoteInvoke });
    const openChat = () => createCachedRemoteMediaQueue(() => ({
      deviceId: 'desktop-1',
      fetchRemoteMedia: maker.fetchRemoteMedia,
      apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
      diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
    }));
    const original = { kind: 'image' as const, url };
    const thumbnail = { ...original, thumbnail: true };
    const first = openChat();
    expect(h.fsFiles.get((await first.queue.request(thumbnail)).url)).toEqual(WEBP_PREVIEW_BYTES);
    expect(h.fsFiles.get((await first.queue.request(original)).url)).toEqual(PNG_BYTES);
    first.releaseAll();

    const online = h.rpc.getMockImplementation()!;
    h.rpc.mockRejectedValue(new Error('DEVICE_OFFLINE'));
    const unchanged = openChat();
    try {
      const preview = await unchanged.queue.request(thumbnail);
      expect(h.fsFiles.get(preview.url)).toEqual(WEBP_PREVIEW_BYTES);
      expect(preview.cachedOriginalFallback).toBeUndefined();
      const fallback = await unchanged.queue.request(original);
      expect(h.fsFiles.get(fallback.url)).toEqual(PNG_BYTES);
      expect(fallback.cachedOriginalFallback).toBe(true);

      h.rpc.mockImplementation(online);
      const current = await unchanged.queue.request(original, { forceRefresh: true });
      expect(h.fsFiles.get(current.url)).toEqual(PNG_BYTES);
      expect(current.cachedOriginalFallback).toBeUndefined();
    } finally {
      unchanged.releaseAll();
    }

    const nextOriginal = PNG_BYTES.map((byte, index) => index === 4 ? byte + 1 : byte);
    const nextPreview = WEBP_PREVIEW_BYTES.map((byte, index) => index === 12 ? byte + 1 : byte);
    peer.replaceImage(nextOriginal, nextPreview);
    const refreshed = openChat();
    expect(h.fsFiles.get((await refreshed.queue.request(thumbnail)).url)).toEqual(nextPreview);
    refreshed.releaseAll();

    h.rpc.mockRejectedValue(new Error('DEVICE_OFFLINE'));
    const reopened = openChat();
    try {
      const preview = await reopened.queue.request(thumbnail);
      expect(h.fsFiles.get(preview.url)).toEqual(nextPreview);
      expect(preview.cachedOriginalFallback).toBeUndefined();
      await expect(reopened.queue.request(original)).rejects.toThrow('DEVICE_OFFLINE');

      h.rpc.mockImplementation(online);
      const current = await reopened.queue.request(original, { forceRefresh: true });
      expect(h.fsFiles.get(current.url)).toEqual(nextOriginal);
      expect(current.cachedOriginalFallback).toBeUndefined();
    } finally {
      reopened.releaseAll();
    }
  });

  it('keeps cached workspace images readable when the computer is temporarily unreachable', async () => {
    installDesktopPeerMock('modern');
    const url = 'xdt-file://open?path=%2Fworkspace%2Foffline.png';
    const maker = createMobileMakerTransport({ deviceId: 'desktop-1', invoke: h.rpc as RemoteInvoke });
    const openChat = () => createCachedRemoteMediaQueue(() => ({
      deviceId: 'desktop-1',
      fetchRemoteMedia: maker.fetchRemoteMedia,
      apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
      diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
    }));
    const original = { kind: 'image' as const, url };
    const thumbnail = { ...original, thumbnail: true };
    const firstChat = openChat();
    const cachedThumbnail = await firstChat.queue.request(thumbnail);
    const cachedOriginal = await firstChat.queue.request(original);
    expect(h.fsFiles.get(cachedThumbnail.url)).toEqual(WEBP_PREVIEW_BYTES);
    expect(h.fsFiles.get(cachedOriginal.url)).toEqual(PNG_BYTES);
    firstChat.releaseAll();

    h.rpc.mockImplementation(async () => {
      throw new Error('DEVICE_OFFLINE');
    });
    const offlineChat = openChat();
    try {
      const thumbnailMedia = await offlineChat.queue.request(thumbnail);
      const originalMedia = await offlineChat.queue.request(original);
      expect(h.fsFiles.get(thumbnailMedia.url)).toEqual(WEBP_PREVIEW_BYTES);
      expect(h.fsFiles.get(originalMedia.url)).toEqual(PNG_BYTES);
    } finally {
      offlineChat.releaseAll();
    }
  });

  it('keeps cached workspace images readable when the device circuit breaker is open', async () => {
    installDesktopPeerMock('modern');
    const url = 'xdt-file://open?path=%2Fworkspace%2Fcircuit-open.png';
    const maker = createMobileMakerTransport({ deviceId: 'desktop-1', invoke: h.rpc as RemoteInvoke });
    const openChat = () => createCachedRemoteMediaQueue(() => ({
      deviceId: 'desktop-1',
      fetchRemoteMedia: maker.fetchRemoteMedia,
      apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
      diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
    }));
    const original = { kind: 'image' as const, url };
    const thumbnail = { ...original, thumbnail: true };
    const firstChat = openChat();
    const cachedThumbnail = await firstChat.queue.request(thumbnail);
    const cachedOriginal = await firstChat.queue.request(original);
    expect(h.fsFiles.get(cachedThumbnail.url)).toEqual(WEBP_PREVIEW_BYTES);
    expect(h.fsFiles.get(cachedOriginal.url)).toEqual(PNG_BYTES);
    firstChat.releaseAll();

    h.rpc.mockImplementation(async () => {
      throw Object.assign(new Error('target device desktop-1 is unresponsive (circuit open)'), {
        code: 'DEVICE_UNRESPONSIVE',
      });
    });
    const unresponsiveChat = openChat();
    try {
      const thumbnailMedia = await unresponsiveChat.queue.request(thumbnail);
      const originalMedia = await unresponsiveChat.queue.request(original);
      expect(h.fsFiles.get(thumbnailMedia.url)).toEqual(WEBP_PREVIEW_BYTES);
      expect(h.fsFiles.get(originalMedia.url)).toEqual(PNG_BYTES);
      expect(originalMedia.cachedOriginalFallback).toBe(true);
    } finally {
      unresponsiveChat.releaseAll();
    }
  });

  it.each([
    ['offline', () => new Error('DEVICE_OFFLINE'), 'DEVICE_OFFLINE'],
    [
      'circuit-open',
      () => Object.assign(new Error('target device desktop-1 is unresponsive (circuit open)'), {
        code: 'DEVICE_UNRESPONSIVE',
      }),
      'unresponsive',
    ],
  ] as const)('rejects stale cached original after thumbnail refreshes to a newer version while %s', async (label, makeError, expectedError) => {
    const peer = installDesktopPeerMock('modern');
    const url = `xdt-file://open?path=%2Fworkspace%2Fstale-after-thumb-${label}.png`;
    const maker = createMobileMakerTransport({ deviceId: 'desktop-1', invoke: h.rpc as RemoteInvoke });
    const openChat = () => createCachedRemoteMediaQueue(() => ({
      deviceId: 'desktop-1',
      fetchRemoteMedia: maker.fetchRemoteMedia,
      apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
      diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
    }));
    const original = { kind: 'image' as const, url };
    const thumbnail = { ...original, thumbnail: true };
    const firstChat = openChat();
    expect(h.fsFiles.get((await firstChat.queue.request(thumbnail)).url)).toEqual(WEBP_PREVIEW_BYTES);
    expect(h.fsFiles.get((await firstChat.queue.request(original)).url)).toEqual(PNG_BYTES);
    firstChat.releaseAll();

    const nextOriginal = PNG_BYTES.map((byte, index) => index === 4 ? byte + 1 : byte);
    const nextPreview = WEBP_PREVIEW_BYTES.map((byte, index) => index === 12 ? byte + 1 : byte);
    peer.replaceImage(nextOriginal, nextPreview);
    const refreshedChat = openChat();
    expect(h.fsFiles.get((await refreshedChat.queue.request(thumbnail)).url)).toEqual(nextPreview);
    refreshedChat.releaseAll();

    const onlineImpl = h.rpc.getMockImplementation()!;
    h.rpc.mockRejectedValue(makeError());
    const offlineChat = openChat();
    try {
      expect(h.fsFiles.get((await offlineChat.queue.request(thumbnail)).url)).toEqual(nextPreview);
      await expect(offlineChat.queue.request(original)).rejects.toThrow(expectedError);

      h.rpc.mockImplementation(onlineImpl);
      expect(h.fsFiles.get((await offlineChat.queue.request(original, { forceRefresh: true })).url)).toEqual(nextOriginal);
    } finally {
      offlineChat.releaseAll();
    }
  });

  it('invalidates stale cached original even when thumbnail was not previously cached', async () => {
    const peer = installDesktopPeerMock('modern');
    const url = 'xdt-file://open?path=%2Fworkspace%2Foriginal-first.png';
    const maker = createMobileMakerTransport({ deviceId: 'desktop-1', invoke: h.rpc as RemoteInvoke });
    const openChat = () => createCachedRemoteMediaQueue(() => ({
      deviceId: 'desktop-1',
      fetchRemoteMedia: maker.fetchRemoteMedia,
      apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
      diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
    }));
    const original = { kind: 'image' as const, url };
    const thumbnail = { ...original, thumbnail: true };
    const firstChat = openChat();
    expect(h.fsFiles.get((await firstChat.queue.request(original)).url)).toEqual(PNG_BYTES);
    firstChat.releaseAll();

    const nextOriginal = PNG_BYTES.map((byte, index) => index === 5 ? byte + 1 : byte);
    const nextPreview = WEBP_PREVIEW_BYTES.map((byte, index) => index === 13 ? byte + 1 : byte);
    peer.replaceImage(nextOriginal, nextPreview);
    const refreshedChat = openChat();
    expect(h.fsFiles.get((await refreshedChat.queue.request(thumbnail)).url)).toEqual(nextPreview);
    refreshedChat.releaseAll();

    h.rpc.mockRejectedValue(new Error('DEVICE_OFFLINE'));
    const offlineChat = openChat();
    try {
      expect(h.fsFiles.get((await offlineChat.queue.request(thumbnail)).url)).toEqual(nextPreview);
      await expect(offlineChat.queue.request(original)).rejects.toThrow('DEVICE_OFFLINE');
    } finally {
      offlineChat.releaseAll();
    }
  });

  it('invalidates stale cached thumbnail when original refreshes directly to a newer version', async () => {
    const peer = installDesktopPeerMock('modern');
    const url = 'xdt-file://open?path=%2Fworkspace%2Fthumb-stale-after-original.png';
    const maker = createMobileMakerTransport({ deviceId: 'desktop-1', invoke: h.rpc as RemoteInvoke });
    const openChat = () => createCachedRemoteMediaQueue(() => ({
      deviceId: 'desktop-1',
      fetchRemoteMedia: maker.fetchRemoteMedia,
      apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
      diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
    }));
    const original = { kind: 'image' as const, url };
    const thumbnail = { ...original, thumbnail: true };
    const firstChat = openChat();
    expect(h.fsFiles.get((await firstChat.queue.request(thumbnail)).url)).toEqual(WEBP_PREVIEW_BYTES);
    firstChat.releaseAll();

    const nextOriginal = PNG_BYTES.map((byte, index) => index === 6 ? byte + 1 : byte);
    const nextPreview = WEBP_PREVIEW_BYTES.map((byte, index) => index === 14 ? byte + 1 : byte);
    peer.replaceImage(nextOriginal, nextPreview);
    const refreshedChat = openChat();
    expect(h.fsFiles.get((await refreshedChat.queue.request(original)).url)).toEqual(nextOriginal);
    refreshedChat.releaseAll();

    h.rpc.mockRejectedValue(new Error('DEVICE_OFFLINE'));
    const offlineChat = openChat();
    try {
      expect(h.fsFiles.get((await offlineChat.queue.request(thumbnail)).url)).toEqual(nextOriginal);
      expect(h.fsFiles.get((await offlineChat.queue.request(original)).url)).toEqual(nextOriginal);
    } finally {
      offlineChat.releaseAll();
    }
  });

  it('invalidates stale cached original when versionless inline thumbnail bytes change', async () => {
    const url = 'xdt-file://open?path=%2Fworkspace%2Finline-versionless-thumb.png';
    const original = { kind: 'image' as const, url };
    const thumbnail = { ...original, thumbnail: true };
    let thumbBytes = WEBP_PREVIEW_BYTES;
    let sourceVersion = SOURCE_VERSION;
    let metadataChecks = 0;
    let offline = false;
    const openChat = () => createCachedRemoteMediaQueue(() => ({
      deviceId: 'desktop-1',
      fetchRemoteMedia: async (_u, opts) => {
        if (offline) throw new Error('DEVICE_OFFLINE');
        if (opts?.metadataOnly) {
          metadataChecks++;
          return {
            ossKey: '',
            mimeType: 'image/png',
            size: PNG_BYTES.length,
            version: sourceVersion,
          };
        }
        if (opts?.thumbnail) {
          return {
            ossKey: '',
            mimeType: 'image/webp',
            size: thumbBytes.length,
            inlineBase64: Buffer.from(thumbBytes).toString('base64'),
          };
        }
        return {
          ossKey: '',
          mimeType: 'image/png',
          size: PNG_BYTES.length,
          version: sourceVersion,
          inlineBase64: Buffer.from(PNG_BYTES).toString('base64'),
        };
      },
      apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
      diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
    }));
    const firstChat = openChat();
    expect(h.fsFiles.get((await firstChat.queue.request(thumbnail)).url)).toEqual(WEBP_PREVIEW_BYTES);
    expect(h.fsFiles.get((await firstChat.queue.request(original)).url)).toEqual(PNG_BYTES);
    firstChat.releaseAll();

    const unchangedChat = openChat();
    expect(h.fsFiles.get((await unchangedChat.queue.request(thumbnail)).url)).toEqual(WEBP_PREVIEW_BYTES);
    expect(metadataChecks).toBe(0);
    unchangedChat.releaseAll();

    const nextThumb = WEBP_PREVIEW_BYTES.map((byte, index) => index === 15 ? byte + 1 : byte);
    thumbBytes = nextThumb;
    sourceVersion = DOC_VERSION;
    const refreshedChat = openChat();
    expect(h.fsFiles.get((await refreshedChat.queue.request(thumbnail)).url)).toEqual(nextThumb);
    expect(metadataChecks).toBe(1);
    refreshedChat.releaseAll();

    offline = true;
    const offlineChat = openChat();
    try {
      expect(h.fsFiles.get((await offlineChat.queue.request(thumbnail)).url)).toEqual(nextThumb);
      await expect(offlineChat.queue.request(original)).rejects.toThrow('DEVICE_OFFLINE');
    } finally {
      offlineChat.releaseAll();
    }
  });

  it.each(['versioned', 'versionless'] as const)(
    'preserves already-current %s cached original when versionless inline thumbnail catches up to the new version',
    async (originalKind) => {
      const url = `xdt-file://open?path=%2Fworkspace%2Finline-thumb-catchup-${originalKind}.png`;
      const original = { kind: 'image' as const, url };
      const thumbnail = { ...original, thumbnail: true };
      const nextOriginal = PNG_BYTES.map((byte, index) => index === 5 ? byte + 1 : byte);
      const nextThumb = WEBP_PREVIEW_BYTES.map((byte, index) => index === 15 ? byte + 1 : byte);
      let thumbBytes = WEBP_PREVIEW_BYTES;
      let originalBytes = PNG_BYTES;
      let sourceVersion: string | undefined = originalKind === 'versioned' ? SOURCE_VERSION : undefined;
      let offline = false;
      const openChat = () => createCachedRemoteMediaQueue(() => ({
        deviceId: 'desktop-1',
        fetchRemoteMedia: async (_u, opts) => {
          if (offline) throw new Error('DEVICE_OFFLINE');
          if (opts?.metadataOnly) {
            return {
              ossKey: '',
              mimeType: 'image/png',
              size: originalBytes.length,
              ...(sourceVersion ? { version: sourceVersion } : {}),
            };
          }
          if (opts?.thumbnail) {
            return {
              ossKey: '',
              mimeType: 'image/webp',
              size: thumbBytes.length,
              inlineBase64: Buffer.from(thumbBytes).toString('base64'),
            };
          }
          return {
            ossKey: '',
            mimeType: 'image/png',
            size: originalBytes.length,
            ...(sourceVersion ? { version: sourceVersion } : {}),
            inlineBase64: Buffer.from(originalBytes).toString('base64'),
          };
        },
        apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
        diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
      }));

      const thumbChat = openChat();
      expect(h.fsFiles.get((await thumbChat.queue.request(thumbnail)).url)).toEqual(WEBP_PREVIEW_BYTES);
      thumbChat.releaseAll();

      originalBytes = nextOriginal;
      thumbBytes = nextThumb;
      if (originalKind === 'versioned') sourceVersion = DOC_VERSION;

      const originalChat = openChat();
      expect(h.fsFiles.get((await originalChat.queue.request(original)).url)).toEqual(nextOriginal);
      originalChat.releaseAll();

      const refreshedThumbChat = openChat();
      expect(h.fsFiles.get((await refreshedThumbChat.queue.request(thumbnail)).url)).toEqual(nextThumb);
      refreshedThumbChat.releaseAll();

      offline = true;
      const offlineChat = openChat();
      try {
        expect(h.fsFiles.get((await offlineChat.queue.request(thumbnail)).url)).toEqual(nextThumb);
        expect(h.fsFiles.get((await offlineChat.queue.request(original)).url)).toEqual(nextOriginal);
      } finally {
        offlineChat.releaseAll();
      }
    },
  );

  it.each(['changed', 'unchanged', 'original-current'] as const)(
    'checks a legacy cache pair after a versioned thumbnail refresh (%s)',
    async (scenario) => {
      const peer = installDesktopPeerMock('modern');
      const url = `xdt-file://open?path=%2Fworkspace%2Flegacy-pair-${scenario}.png`;
      const original = { kind: 'image' as const, url };
      const thumbnail = { ...original, thumbnail: true };
      const diskSource = (u: string) => remoteMediaDiskSource(h.userId, 'desktop-1', u);
      const maker = createMobileMakerTransport({ deviceId: 'desktop-1', invoke: h.rpc as RemoteInvoke });
      const openChat = () => createCachedRemoteMediaQueue(() => ({
        deviceId: 'desktop-1',
        fetchRemoteMedia: maker.fetchRemoteMedia,
        apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
        diskSource,
      }));
      const nextOriginal = PNG_BYTES.map((byte, i) => i === 4 ? byte + 1 : byte);
      const nextPreview = WEBP_PREVIEW_BYTES.map((byte, i) => i === 12 ? byte + 1 : byte);
      const alreadyCurrent = scenario === 'original-current';
      const cachedBytes = alreadyCurrent ? nextOriginal : PNG_BYTES;
      const disk = await sharedRemoteMediaDiskCache();
      expect(await disk.storeBytes(
        diskSource(url), Buffer.from(cachedBytes).toString('base64'), 'image/png',
        scenario === 'changed' ? SOURCE_VERSION : createHash('sha256').update(cachedBytes).digest('hex'),
      )).toBe(true);
      expect(await disk.storeBytes(
        'thumb\u0000' + diskSource(url), Buffer.from(WEBP_PREVIEW_BYTES).toString('base64'), 'image/webp',
        createHash('sha256').update(WEBP_PREVIEW_BYTES).digest('hex'),
      )).toBe(true);
      if (scenario !== 'unchanged') peer.replaceImage(nextOriginal, nextPreview);
      const previewBytes = scenario === 'unchanged' ? WEBP_PREVIEW_BYTES : nextPreview;
      const online = openChat();
      try {
        expect(h.fsFiles.get((await online.queue.request(thumbnail)).url)).toEqual(previewBytes);
      } finally {
        online.releaseAll();
      }
      h.rpc.mockRejectedValue(new Error('DEVICE_OFFLINE'));
      const offline = openChat();
      try {
        expect(h.fsFiles.get((await offline.queue.request(thumbnail)).url)).toEqual(previewBytes);
        if (scenario === 'changed') {
          await expect(offline.queue.request(original)).rejects.toThrow('DEVICE_OFFLINE');
        } else {
          const fallback = await offline.queue.request(original);
          expect(fallback.cachedOriginalFallback).toBe(true);
          expect(h.fsFiles.get(fallback.url)).toEqual(cachedBytes);
        }
      } finally {
        offline.releaseAll();
      }
    },
  );

  it.each(['file-hash', 'inline-hash'] as const)(
    'preserves untagged legacy cached original (%s) when unchanged preview refreshes with a source version',
    async (legacyHashKind) => {
      installDesktopPeerMock('modern');
      const url = `xdt-file://open?path=%2Fworkspace%2Flegacy-untagged-${legacyHashKind}.png`;
      const maker = createMobileMakerTransport({ deviceId: 'desktop-1', invoke: h.rpc as RemoteInvoke });
      const original = { kind: 'image' as const, url };
      const thumbnail = { ...original, thumbnail: true };
      const bareSource = remoteMediaDiskSource(h.userId, 'desktop-1', url);
      const base64 = Buffer.from(PNG_BYTES).toString('base64');
      const legacyVersion = createHash('sha256')
        .update(legacyHashKind === 'file-hash' ? PNG_BYTES : base64)
        .digest('hex');
      const disk = await sharedRemoteMediaDiskCache();
      expect(await disk.storeBytes(bareSource, base64, 'image/png', legacyVersion)).toBe(true);

      const openChat = () => createCachedRemoteMediaQueue(() => ({
        deviceId: 'desktop-1',
        fetchRemoteMedia: maker.fetchRemoteMedia,
        apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
        diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
      }));

      const previewChat = openChat();
      expect(h.fsFiles.get((await previewChat.queue.request(thumbnail)).url)).toEqual(WEBP_PREVIEW_BYTES);
      previewChat.releaseAll();

      h.rpc.mockRejectedValue(new Error('DEVICE_OFFLINE'));
      const offlineChat = openChat();
      try {
        expect(h.fsFiles.get((await offlineChat.queue.request(thumbnail)).url)).toEqual(WEBP_PREVIEW_BYTES);
        expect(h.fsFiles.get((await offlineChat.queue.request(original)).url)).toEqual(PNG_BYTES);
      } finally {
        offlineChat.releaseAll();
      }
    },
  );

  it.each([
    'changed', 'unchanged', 'other-format', 'metadata-failed', 'original-current', 'original-refreshed', 'newer-write',
    'original-from-older-desktop',
  ] as const)(
    'checks a legacy cache pair after a versionless inline thumbnail refresh (%s)',
    async (scenario) => {
      const peer = installDesktopPeerMock('modern');
      const url = `xdt-file://open?path=%2Fworkspace%2Flegacy-inline-${scenario}.png`;
      const original = { kind: 'image' as const, url };
      const thumbnail = { ...original, thumbnail: true };
      const diskSource = (u: string) => remoteMediaDiskSource(h.userId, 'desktop-1', u);
      const maker = createMobileMakerTransport({ deviceId: 'desktop-1', invoke: h.rpc as RemoteInvoke });
      const nextOriginal = PNG_BYTES.map((byte, i) => i === 4 ? byte + 1 : byte);
      const newerOriginal = PNG_BYTES.map((byte, i) => i === 4 ? byte + 2 : byte);
      const nextThumb = scenario === 'unchanged'
        ? WEBP_PREVIEW_BYTES
        : WEBP_PREVIEW_BYTES.map((byte, i) => i === 12 ? byte + 1 : byte);
      const cachedOriginal = scenario === 'original-current' ? nextOriginal : PNG_BYTES;
      const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
      const digest = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
      const disk = await sharedRemoteMediaDiskCache();
      const unrelatedSource = diskSource(`xdt-file://open?path=%2Fworkspace%2Funrelated-${scenario}.png`);
      expect(await disk.storeBytes(unrelatedSource, base64(PNG_BYTES), 'image/png', digest(PNG_BYTES))).toBe(true);
      expect(await disk.storeBytes(
        diskSource(url), base64(cachedOriginal), 'image/png', digest(cachedOriginal),
      )).toBe(true);
      expect(await disk.storeBytes(
        'thumb\u0000' + diskSource(url), base64(WEBP_PREVIEW_BYTES),
        scenario === 'other-format' ? 'image/png' : 'image/webp', digest(base64(WEBP_PREVIEW_BYTES)),
      )).toBe(true);
      peer.replaceImage(scenario === 'unchanged' ? PNG_BYTES : nextOriginal, nextThumb);
      let offline = false;
      let olderDesktop = scenario === 'original-from-older-desktop';
      const openChat = () => createCachedRemoteMediaQueue(() => ({
        deviceId: 'desktop-1',
        fetchRemoteMedia: async (u, opts) => {
          if (offline) throw new Error('DEVICE_OFFLINE');
          if (olderDesktop) {
            return { ossKey: '', mimeType: 'image/png', size: nextOriginal.length, inlineBase64: base64(nextOriginal) };
          }
          if (opts?.metadataOnly) {
            if (scenario === 'metadata-failed') throw new Error('DEVICE_OFFLINE');
            if (scenario === 'newer-write') {
              await disk.storeBytes(
                diskSource(url), base64(newerOriginal), 'image/png', digest(newerOriginal), undefined, 'inline',
              );
            }
          }
          if (opts?.thumbnail && !opts.metadataOnly) {
            return { ossKey: '', mimeType: 'image/webp', size: nextThumb.length, inlineBase64: base64(nextThumb) };
          }
          return maker.fetchRemoteMedia(u, opts);
        },
        apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
        diskSource,
      }));

      const online = openChat();
      try {
        if (scenario === 'original-refreshed') await online.queue.request(original);
        if (olderDesktop) {
          await online.queue.request(original);
          const written = await disk.lookup(diskSource(url));
          expect(written?.sourceVersion).toBeUndefined();
          expect(written?.versionKind).toBe('inline');
          olderDesktop = false;
        }
        const preview = await online.queue.request(thumbnail);
        expect(preview.url.startsWith('file://')).toBe(true);
        expect(h.fsFiles.get(preview.url)).toEqual(nextThumb);
      } finally {
        online.releaseAll();
      }

      offline = true;
      const offlineChat = openChat();
      try {
        expect(h.fsFiles.get((await offlineChat.queue.request(thumbnail)).url)).toEqual(nextThumb);
        if (scenario === 'changed') {
          await expect(offlineChat.queue.request(original)).rejects.toThrow('DEVICE_OFFLINE');
        } else {
          const expected = scenario === 'original-refreshed' || scenario === 'original-from-older-desktop' ? nextOriginal
            : scenario === 'newer-write' ? newerOriginal : cachedOriginal;
          expect(h.fsFiles.get((await offlineChat.queue.request(original)).url)).toEqual(expected);
        }
      } finally {
        offlineChat.releaseAll();
      }
      const unrelated = await disk.lookup(unrelatedSource);
      expect(h.fsFiles.get(unrelated!.uri)).toEqual(PNG_BYTES);

      if (scenario === 'changed') {
        offline = false;
        const reopened = openChat();
        try {
          expect(h.fsFiles.get((await reopened.queue.request(original)).url)).toEqual(nextOriginal);
        } finally {
          reopened.releaseAll();
        }
      }
    },
  );

  it.each([
    ['inline', 'inline', 'changed'],
    ['inline', 'versioned', 'changed'],
    ['versioned', 'inline', 'changed'],
    ['versioned', 'versioned', 'changed'],
    ['inline', 'inline', 'same-thumbnail'],
    ['inline', 'inline', 'reencoded'],
    ['inline', 'inline', 'metadata-failed'],
  ] as const)(
    'keeps legacy originals checkable after an unchanged %s thumbnail refresh followed by a %s one (%s)',
    async (first, second, change) => {
      const peer = installDesktopPeerMock('modern');
      const url = `xdt-file://open?path=%2Fworkspace%2Frefreshed-${first}-${second}-${change}.png`;
      const original = { kind: 'image' as const, url };
      const thumbnail = { ...original, thumbnail: true };
      const diskSource = (u: string) => remoteMediaDiskSource(h.userId, 'desktop-1', u);
      const maker = createMobileMakerTransport({ deviceId: 'desktop-1', invoke: h.rpc as RemoteInvoke });
      const nextOriginal = PNG_BYTES.map((byte, i) => i === 4 ? byte + 1 : byte);
      const nextThumb = change === 'same-thumbnail'
        ? WEBP_PREVIEW_BYTES
        : WEBP_PREVIEW_BYTES.map((byte, i) => i === 12 ? byte + 1 : byte);
      const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
      const digest = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
      const disk = await sharedRemoteMediaDiskCache();
      expect(await disk.storeBytes(diskSource(url), base64(PNG_BYTES), 'image/png', digest(PNG_BYTES))).toBe(true);
      expect(await disk.storeBytes(
        'thumb\u0000' + diskSource(url), base64(WEBP_PREVIEW_BYTES), 'image/webp',
        digest(base64(WEBP_PREVIEW_BYTES)),
      )).toBe(true);
      let offline = false;
      let transport: 'inline' | 'versioned' = first;
      let inlineThumb = WEBP_PREVIEW_BYTES;
      let metadataReads = 0;
      const openChat = () => createCachedRemoteMediaQueue(() => ({
        deviceId: 'desktop-1',
        fetchRemoteMedia: async (u, opts) => {
          if (offline) throw new Error('DEVICE_OFFLINE');
          if (opts?.metadataOnly) {
            metadataReads++;
            if (change === 'metadata-failed') throw new Error('DEVICE_OFFLINE');
          }
          if (transport === 'inline' && opts?.thumbnail && !opts.metadataOnly) {
            return { ossKey: '', mimeType: 'image/webp', size: inlineThumb.length, inlineBase64: base64(inlineThumb) };
          }
          return maker.fetchRemoteMedia(u, opts);
        },
        apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
        diskSource,
      }));
      const openTask = async (cached: Uint8Array, refreshed: Uint8Array) => {
        const chat = openChat();
        try {
          const mounted = await chat.queue.request(thumbnail, { cachedOnly: true });
          expect(h.fsFiles.get(mounted.url)).toEqual(cached);
          expect(h.fsFiles.get((await chat.queue.request(thumbnail)).url)).toEqual(refreshed);
        } finally {
          chat.releaseAll();
        }
      };

      await openTask(WEBP_PREVIEW_BYTES, WEBP_PREVIEW_BYTES);
      expect((await disk.lookup(diskSource(url)))?.versionKind).toBeUndefined();
      peer.replaceImage(change === 'reencoded' ? PNG_BYTES : nextOriginal, nextThumb);
      inlineThumb = nextThumb;
      transport = second;
      metadataReads = 0;
      await openTask(WEBP_PREVIEW_BYTES, nextThumb);
      expect(metadataReads).toBe(second === 'inline' && change !== 'same-thumbnail' ? 1 : 0);

      offline = true;
      const offlineChat = openChat();
      try {
        expect(h.fsFiles.get((await offlineChat.queue.request(thumbnail)).url)).toEqual(nextThumb);
        if (change === 'changed') {
          await expect(offlineChat.queue.request(original)).rejects.toThrow('DEVICE_OFFLINE');
        } else {
          expect(h.fsFiles.get((await offlineChat.queue.request(original)).url)).toEqual(PNG_BYTES);
        }
      } finally {
        offlineChat.releaseAll();
      }
    },
  );

  it.each(['unchanged', 'changed', 'metadata-failed'] as const)(
    'verifies source before invalidating original when switching from filePeer preview to versionless inline thumbnail (%s)',
    async (outcome) => {
      const peer = installDesktopPeerMock('modern');
      const url = `xdt-file://open?path=%2Fworkspace%2Fpreview-to-inline-${outcome}.png`;
      const maker = createMobileMakerTransport({ deviceId: 'desktop-1', invoke: h.rpc as RemoteInvoke });
      const original = { kind: 'image' as const, url };
      const thumbnail = { ...original, thumbnail: true };
      let inlineFallback = false;
      let thumbBytes = WEBP_PREVIEW_BYTES;
      let metadataFails = false;
      let offline = false;
      const openChat = () => createCachedRemoteMediaQueue(() => ({
        deviceId: 'desktop-1',
        fetchRemoteMedia: async (u, opts) => {
          if (offline) throw new Error('DEVICE_OFFLINE');
          if (opts?.metadataOnly) {
            if (metadataFails) throw new Error('DEVICE_OFFLINE');
            return maker.fetchRemoteMedia(u, opts);
          }
          if (inlineFallback && opts?.thumbnail) {
            return {
              ossKey: '',
              mimeType: 'image/webp',
              size: thumbBytes.length,
              inlineBase64: Buffer.from(thumbBytes).toString('base64'),
            };
          }
          return maker.fetchRemoteMedia(u, opts);
        },
        apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
        diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
      }));

      const firstChat = openChat();
      expect(h.fsFiles.get((await firstChat.queue.request(thumbnail)).url)).toEqual(WEBP_PREVIEW_BYTES);
      expect(h.fsFiles.get((await firstChat.queue.request(original)).url)).toEqual(PNG_BYTES);
      firstChat.releaseAll();

      inlineFallback = true;
      if (outcome === 'changed') {
        const nextOriginal = PNG_BYTES.map((byte, index) => index === 5 ? byte + 1 : byte);
        thumbBytes = WEBP_PREVIEW_BYTES.map((byte, index) => index === 13 ? byte + 1 : byte);
        peer.replaceImage(nextOriginal, thumbBytes);
      } else if (outcome === 'metadata-failed') {
        metadataFails = true;
      }

      const fallbackChat = openChat();
      expect(h.fsFiles.get((await fallbackChat.queue.request(thumbnail)).url)).toEqual(thumbBytes);
      fallbackChat.releaseAll();

      offline = true;
      const offlineChat = openChat();
      try {
        expect(h.fsFiles.get((await offlineChat.queue.request(thumbnail)).url)).toEqual(thumbBytes);
        if (outcome === 'changed') {
          await expect(offlineChat.queue.request(original)).rejects.toThrow('DEVICE_OFFLINE');
        } else {
          expect(h.fsFiles.get((await offlineChat.queue.request(original)).url)).toEqual(PNG_BYTES);
        }
      } finally {
        offlineChat.releaseAll();
      }
    },
  );

  it.each(['file-to-inline', 'inline-to-file'] as const)(
    'does not cross-compare versionless file and inline hashes when thumbnail transport switches (%s)',
    async (direction) => {
      const url = `xdt-file://open?path=%2Fworkspace%2Fversionless-switch-${direction}.png`;
      const original = { kind: 'image' as const, url };
      const thumbnail = { ...original, thumbnail: true };
      let thumbMode: 'file' | 'inline' = direction === 'file-to-inline' ? 'file' : 'inline';
      let offline = false;
      const openChat = () => createCachedRemoteMediaQueue(() => ({
        deviceId: 'desktop-1',
        fetchRemoteMedia: async (_u, opts) => {
          if (offline) throw new Error('DEVICE_OFFLINE');
          if (opts?.metadataOnly) return { ossKey: '', mimeType: 'image/png', size: PNG_BYTES.length };
          if (opts?.thumbnail) {
            if (thumbMode === 'inline') {
              return {
                ossKey: '',
                mimeType: 'image/webp',
                size: WEBP_PREVIEW_BYTES.length,
                inlineBase64: Buffer.from(WEBP_PREVIEW_BYTES).toString('base64'),
              };
            }
            const uri = `file:///staging/versionless-${direction}-${++h.seq}.webp`;
            h.fsFiles.set(uri, WEBP_PREVIEW_BYTES);
            const result = {
              ossKey: '',
              mimeType: 'image/webp',
              size: WEBP_PREVIEW_BYTES.length,
              preview: true,
            };
            recordPeerMedia(result, uri, () => h.fsFiles.delete(uri));
            return result;
          }
          return {
            ossKey: '',
            mimeType: 'image/png',
            size: PNG_BYTES.length,
            inlineBase64: Buffer.from(PNG_BYTES).toString('base64'),
          };
        },
        apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
        diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
      }));

      const firstChat = openChat();
      expect(h.fsFiles.get((await firstChat.queue.request(thumbnail)).url)).toEqual(WEBP_PREVIEW_BYTES);
      expect(h.fsFiles.get((await firstChat.queue.request(original)).url)).toEqual(PNG_BYTES);
      firstChat.releaseAll();

      thumbMode = direction === 'file-to-inline' ? 'inline' : 'file';
      const switchedChat = openChat();
      expect(h.fsFiles.get((await switchedChat.queue.request(thumbnail)).url)).toEqual(WEBP_PREVIEW_BYTES);
      switchedChat.releaseAll();

      offline = true;
      const offlineChat = openChat();
      try {
        expect(h.fsFiles.get((await offlineChat.queue.request(thumbnail)).url)).toEqual(WEBP_PREVIEW_BYTES);
        expect(h.fsFiles.get((await offlineChat.queue.request(original)).url)).toEqual(PNG_BYTES);
      } finally {
        offlineChat.releaseAll();
      }
    },
  );

  it('invalidates stale versionless inline thumbnail when cloud original refreshes to a newer version', async () => {
    const url = 'xdt-file://open?path=%2Fworkspace%2Fcloud-invalidates-versionless-thumb.png';
    const original = { kind: 'image' as const, url };
    const thumbnail = { ...original, thumbnail: true };
    const nextOriginal = PNG_BYTES.map((byte, index) => index === 7 ? byte + 1 : byte);
    let version = SOURCE_VERSION;
    let bytes = PNG_BYTES;
    let offline = false;
    const signedUrl = (key: string) => `https://oss.example/${key}.png`;
    const openChat = () => createCachedRemoteMediaQueue(() => ({
      deviceId: 'desktop-1',
      fetchRemoteMedia: async (_u, opts) => {
        if (offline) throw new Error('DEVICE_OFFLINE');
        if (opts?.thumbnail) {
          return {
            ossKey: '',
            mimeType: 'image/webp',
            size: WEBP_PREVIEW_BYTES.length,
            inlineBase64: Buffer.from(WEBP_PREVIEW_BYTES).toString('base64'),
          };
        }
        return { ossKey: `cloud-${version}`, mimeType: 'image/png', size: bytes.length, version };
      },
      apiFetch: (async (_path: string, init?: { body?: { key?: string } }) => ({
        getUrl: signedUrl(init?.body?.key ?? 'unknown'),
        expiresAt: '2099-01-01T00:00:00Z',
      })) as unknown as AuthContextValue['apiFetch'],
      diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
    }));

    const firstChat = openChat();
    try {
      expect(h.fsFiles.get((await firstChat.queue.request(thumbnail)).url)).toEqual(WEBP_PREVIEW_BYTES);
      h.fsFiles.set(signedUrl(`cloud-${version}`), bytes);
      await firstChat.queue.request(original);
      await vi.waitFor(async () => {
        const cached = await firstChat.queue.request(original, { cachedOnly: true });
        expect(cached.url).toMatch(/^file:\/\/\/cache\/remote-media\//);
        expect(h.fsFiles.get(cached.url)).toEqual(PNG_BYTES);
      });
    } finally {
      firstChat.releaseAll();
    }

    version = DOC_VERSION;
    bytes = nextOriginal;
    const refreshedChat = openChat();
    try {
      h.fsFiles.set(signedUrl(`cloud-${version}`), bytes);
      await refreshedChat.queue.request(original);
      await vi.waitFor(async () => {
        const cached = await refreshedChat.queue.request(original, { cachedOnly: true });
        expect(cached.url).toMatch(/^file:\/\/\/cache\/remote-media\//);
        expect(h.fsFiles.get(cached.url)).toEqual(nextOriginal);
      });
    } finally {
      refreshedChat.releaseAll();
    }

    offline = true;
    const offlineChat = openChat();
    try {
      expect(h.fsFiles.get((await offlineChat.queue.request(thumbnail)).url)).toEqual(nextOriginal);
      expect(h.fsFiles.get((await offlineChat.queue.request(original)).url)).toEqual(nextOriginal);
    } finally {
      offlineChat.releaseAll();
    }
  });

  it('keeps both cached renditions offline when online thumbnail revalidation confirms the same version', async () => {
    installDesktopPeerMock('modern');
    const url = 'xdt-file://open?path=%2Fworkspace%2Funchanged-revalidated.png';
    const maker = createMobileMakerTransport({ deviceId: 'desktop-1', invoke: h.rpc as RemoteInvoke });
    const openChat = () => createCachedRemoteMediaQueue(() => ({
      deviceId: 'desktop-1',
      fetchRemoteMedia: maker.fetchRemoteMedia,
      apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
      diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
    }));
    const original = { kind: 'image' as const, url };
    const thumbnail = { ...original, thumbnail: true };
    const firstChat = openChat();
    expect(h.fsFiles.get((await firstChat.queue.request(thumbnail)).url)).toEqual(WEBP_PREVIEW_BYTES);
    expect(h.fsFiles.get((await firstChat.queue.request(original)).url)).toEqual(PNG_BYTES);
    firstChat.releaseAll();

    const secondChat = openChat();
    expect(h.fsFiles.get((await secondChat.queue.request(thumbnail)).url)).toEqual(WEBP_PREVIEW_BYTES);
    secondChat.releaseAll();

    h.rpc.mockRejectedValue(new Error('DEVICE_OFFLINE'));
    const offlineChat = openChat();
    try {
      expect(h.fsFiles.get((await offlineChat.queue.request(thumbnail)).url)).toEqual(WEBP_PREVIEW_BYTES);
      expect(h.fsFiles.get((await offlineChat.queue.request(original)).url)).toEqual(PNG_BYTES);
    } finally {
      offlineChat.releaseAll();
    }
  });

  it('shows a local preview during validation without making stale bytes the selected original', async () => {
    const peer = installDesktopPeerMock('modern');
    const maker = createMobileMakerTransport({ deviceId: 'desktop-1', invoke: h.rpc as RemoteInvoke });
    const image = { kind: 'image' as const, url: 'xdt-file://open?path=%2Fworkspace%2Finstant.png' };
    const hold = Promise.withResolvers<void>();
    const validating = Promise.withResolvers<void>();
    const openChat = (wait = false) => createCachedRemoteMediaQueue(() => ({
      deviceId: 'desktop-1',
      fetchRemoteMedia: async (url, options) => {
        if (wait && options?.metadataOnly) {
          validating.resolve();
          await hold.promise;
        }
        return maker.fetchRemoteMedia(url, options);
      },
      apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
      diskSource: url => remoteMediaDiskSource(h.userId, 'desktop-1', url),
    }));
    const initial = openChat();
    const reopened = openChat(true);
    try {
      const original = await initial.queue.request(image);
      initial.releaseAll();
      const next = PNG_BYTES.map((byte, index) => index === 4 ? byte + 1 : byte);
      peer.replaceImage(next, WEBP_PREVIEW_BYTES);
      const request = reopened.queue.request(image, { front: true });
      await validating.promise;
      const preview = await reopened.queue.request({ ...image, thumbnail: true }, { cachedOnly: true });
      expect(preview).toMatchObject({ preview: true, url: original.url });
      expect(reopened.queue.peekFresh(image.url)).toBeNull();
      expect(peer.opens).toHaveLength(1);
      hold.resolve();
      const selected = await request;
      expect(h.fsFiles.get(selected.url)).toEqual(next);
      expect(selected.url).not.toEqual(original.url);
      expect(selected.preview).toBeFalsy();
      const reads = peer.metadataReads.length;
      expect((await reopened.queue.request(image)).url).toBe(selected.url);
      expect(peer.metadataReads).toHaveLength(reads + 1);
      expect(peer.opens).toHaveLength(2);
    } finally {
      hold.resolve();
      initial.releaseAll();
      reopened.releaseAll();
    }
  });

  it('revalidates the selected workspace image when the transfer queue is full', async () => {
    const peer = installDesktopPeerMock('modern');
    const maker = createMobileMakerTransport({ deviceId: 'desktop-1', invoke: h.rpc as RemoteInvoke });
    const image = { kind: 'image' as const, url: 'xdt-file://open?path=%2Fworkspace%2Fqueued.png' };
    const busy = { kind: 'file' as const, url: 'xdt-file://open?path=%2Fworkspace%2Fbusy.pdf' };
    const releaseSlot = Promise.withResolvers<void>();
    const openChat = () => createCachedRemoteMediaQueue(() => ({
      fetchRemoteMedia: async (url, options) => {
        if (url !== busy.url) return maker.fetchRemoteMedia(url, options);
        await releaseSlot.promise;
        return { ossKey: '', mimeType: 'application/pdf', size: DOC_BYTES.length, inlineBase64: Buffer.from(DOC_BYTES).toString('base64') };
      },
      apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
      diskSource: (url) => remoteMediaDiskSource(h.userId, 'desktop-1', url),
    }), { maxConcurrent: 1 });
    const initial = openChat();
    const previous = await initial.queue.request(image);
    expect(h.fsFiles.get(previous.url)).toEqual(PNG_BYTES);
    initial.releaseAll();

    const next = PNG_BYTES.map((byte, index) => index === 4 ? byte + 1 : byte);
    peer.replaceImage(next, WEBP_PREVIEW_BYTES);
    const reopened = openChat();
    const occupying = reopened.queue.request(busy);
    try {
      expect(reopened.queue.stats()).toEqual({ inFlight: 1, queued: 0 });
      const requested = reopened.queue.request(image, { front: true });
      releaseSlot.resolve();
      const [current] = await Promise.all([requested, occupying]);
      expect(current.url).not.toBe(previous.url);
      expect(h.fsFiles.get(current.url)).toEqual(next);
    } finally {
      releaseSlot.resolve();
      reopened.releaseAll();
    }
  });

  it.each(['modern', 'legacy'] as const)('keeps replaced workspace images until all chats using a %s desktop close', async (mode) => {
    const peer = installDesktopPeerMock(mode);
    const url = 'xdt-file://open?path=%2Fworkspace%2Freplaced-while-open.png';
    const maker = createMobileMakerTransport({ deviceId: 'desktop-1', invoke: h.rpc as RemoteInvoke });
    const openChat = () => createCachedRemoteMediaQueue(() => ({
      fetchRemoteMedia: maker.fetchRemoteMedia,
      apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
      diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
    }));
    const firstChat = openChat();
    const secondChat = openChat();
    const original = { kind: 'image' as const, url };
    const thumbnail = { ...original, thumbnail: true };
    const oldThumbnail = mode === 'modern' ? WEBP_PREVIEW_BYTES : PNG_BYTES;
    const nextOriginal = PNG_BYTES.map((byte, index) => index === 4 ? byte + 1 : byte);
    const nextPreview = WEBP_PREVIEW_BYTES.map((byte, index) => index === 12 ? byte + 1 : byte);

    try {
      const first = await firstChat.queue.request(thumbnail);
      expect(h.fsFiles.get(first.url)).toEqual(oldThumbnail);
      expect((await secondChat.queue.request(thumbnail)).url).toBe(first.url);
      const full = await firstChat.queue.request(original);
      expect(h.fsFiles.get(full.url)).toEqual(PNG_BYTES);

      peer.replaceImage(nextOriginal, nextPreview);
      const next = await firstChat.queue.request(thumbnail);
      const nextFull = await firstChat.queue.request(original);
      expect(next.url).not.toBe(first.url);
      expect(nextFull.url).not.toBe(full.url);
      expect(h.fsFiles.get(next.url)).toEqual(mode === 'modern' ? nextPreview : nextOriginal);
      expect(h.fsFiles.get(nextFull.url)).toEqual(nextOriginal);
      expect((await secondChat.queue.request(thumbnail, { cachedOnly: true })).url).toBe(first.url);
      expect(h.fsFiles.get(first.url)).toEqual(oldThumbnail);
      expect(h.fsFiles.get(full.url)).toEqual(PNG_BYTES);

      firstChat.releaseAll();
      expect(h.fsFiles.get(first.url)).toEqual(oldThumbnail);
      secondChat.releaseAll();
      expect(h.fsFiles.has(first.url)).toBe(false);
      expect(h.fsFiles.has(full.url)).toBe(false);
      expect(h.fsFiles.get(nextFull.url)).toEqual(nextOriginal);
    } finally {
      firstChat.releaseAll();
      secondChat.releaseAll();
    }
  });

  it.each(['inline', 'signed'] as const)('retains old %s image copies returned by the chat cache', async (kind) => {
    const url = `xdt-file://open?path=%2Fworkspace%2F${kind}.png`;
    const request = { kind: 'image' as const, url };
    let version = SOURCE_VERSION;
    let bytes = PNG_BYTES;
    const signedUrl = (key: string) => `https://oss.example/${key}`;
    const openChat = () => createCachedRemoteMediaQueue(() => ({
      fetchRemoteMedia: async () => ({
        mimeType: 'image/png', size: bytes.length, version,
        ...(kind === 'inline'
          ? { ossKey: '', inlineBase64: Buffer.from(bytes).toString('base64') }
          : { ossKey: version }),
      }),
      apiFetch: (async (_path: string, { body }: { body: { key: string } }) => ({
        getUrl: signedUrl(body.key), expiresAt: '2099-01-01T00:00:00Z',
      })) as unknown as AuthContextValue['apiFetch'],
      diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
    }));
    const chat = openChat();
    const resolveFile = async (expected: Uint8Array) => {
      h.fsFiles.set(signedUrl(version), expected);
      await chat.queue.request(request);
      return vi.waitFor(async () => {
        const media = await chat.queue.request(request, { cachedOnly: true });
        expect(h.fsFiles.get(media.url)).toEqual(expected);
        expect(media.url).toMatch(/^file:\/\/\/cache\/remote-media\//);
        return media;
      });
    };
    try {
      const old = await resolveFile(bytes);
      version = DOC_VERSION;
      bytes = PNG_BYTES.map((byte, index) => index === 4 ? byte + 1 : byte);
      const current = await resolveFile(bytes);
      expect(h.fsFiles.get(old.url)).toEqual(PNG_BYTES);
      chat.releaseAll();
      expect(h.fsFiles.has(old.url)).toBe(false);
      expect(h.fsFiles.get(current.url)).toEqual(bytes);
    } finally {
      chat.releaseAll();
    }
  });

  it('shares the displayed workspace image when the new signed download cannot replace a cached revision', async () => {
    const media = { kind: 'image' as const, url: 'xdt-file://open?path=%2Fworkspace%2Fshare.png', previewable: false };
    const diskSource = (url: string) => remoteMediaDiskSource(h.userId, 'desktop-1', url);
    const source = diskSource(media.url);
    const disk = await sharedRemoteMediaDiskCache();
    const mimeType = 'image/png';
    await disk.storeBytes(source, Buffer.from(PNG_BYTES).toString('base64'), mimeType, SOURCE_VERSION);
    const next = PNG_BYTES.map((byte, index) => index === 4 ? byte + 1 : byte);
    const signedUrl = 'https://oss.example/share-v2.png';
    h.fsFiles.set(signedUrl, next);
    const chat = createCachedRemoteMediaQueue(() => ({
      fetchRemoteMedia: async () => ({ mimeType, size: next.length, version: DOC_VERSION, ossKey: 'share-v2' }),
      apiFetch: (async () => ({ getUrl: signedUrl, expiresAt: '2099-01-01T00:00:00Z' })) as AuthContextValue['apiFetch'],
      diskSource,
    }));
    const space = h.availableDiskSpace;
    h.availableDiskSpace = 0;
    try {
      const displayed = await chat.queue.request(media);
      expect(displayed).toMatchObject({ url: signedUrl, sourceVersion: DOC_VERSION });
      const share = () => resolveImageShareUri(media, displayed.url, displayed.mimeType, diskSource, displayed.size);
      const copy = await share();
      expect(copy && h.fsFiles.get(copy)).toEqual(next);
      h.fsFiles.delete(signedUrl);
      expect(await share()).toBeNull();
      expect(await disk.lookup(source)).toMatchObject({ version: SOURCE_VERSION });
    } finally {
      h.availableDiskSpace = space;
      chat.releaseAll();
    }
  });

  it('shares local display files directly and still reuses cached ordinary attachments', async () => {
    const media = { kind: 'image' as const, url: 'xdt-image://group/share.png', previewable: false };
    const diskSource = (url: string) => remoteMediaDiskSource(h.userId, 'desktop-1', url);
    const disk = await sharedRemoteMediaDiskCache();
    await disk.storeBytes(diskSource(media.url), Buffer.from(PNG_BYTES).toString('base64'), 'image/png');
    const local = 'file:///cache/displayed.png';
    expect(await resolveImageShareUri({ ...media, url: 'xdt-file://open?path=local.png' }, local, 'image/png', diskSource)).toBe(local);
    const cached = await resolveImageShareUri(media, 'https://oss.example/expired.png', 'image/png', diskSource);
    expect(cached && h.fsFiles.get(cached)).toEqual(PNG_BYTES);
  });

  it.each(['modern', 'legacy'] as const)('keeps live workspace image files on repeated reads from a %s desktop', async (mode) => {
    const peer = installDesktopPeerMock(mode);
    const url = 'xdt-file://open?path=%2Fworkspace%2Flive-image.png';
    const maker = createMobileMakerTransport({ deviceId: 'desktop-1', invoke: h.rpc as RemoteInvoke });
    const mediaQueue = createCachedRemoteMediaQueue(() => ({
      fetchRemoteMedia: maker.fetchRemoteMedia,
      apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
      diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
    }));
    const original = { kind: 'image' as const, url };
    const thumbnail = { ...original, thumbnail: true };
    const thumbnailBytes = mode === 'modern' ? WEBP_PREVIEW_BYTES : PNG_BYTES;
    try {
      const firstThumb = await mediaQueue.queue.request(thumbnail);
      const firstOriginal = await mediaQueue.queue.request(original);
      const opensBeforeRepeat = peer.opens.length;
      expect(h.fsFiles.get(firstThumb.url)).toEqual(thumbnailBytes);
      expect(h.fsFiles.get(firstOriginal.url)).toEqual(PNG_BYTES);
      expect((await mediaQueue.queue.request(thumbnail)).url).toBe(firstThumb.url);
      expect((await mediaQueue.queue.request(original)).url).toBe(firstOriginal.url);
      expect(h.fsFiles.get(firstThumb.url)).toEqual(thumbnailBytes);
      expect(h.fsFiles.get(firstOriginal.url)).toEqual(PNG_BYTES);
      expect(peer.opens).toHaveLength(opensBeforeRepeat);
    } finally {
      mediaQueue.releaseAll();
    }
  });

  it('requests WebP preview for inline chat thumbnails, never sends preview for original/file reads, and isolates caches', async () => {
    const { opens } = installDesktopPeerMock('modern');
    const url = 'xdt-image://session-1/flight-shot.png';
    const maker = createMobileMakerTransport({
      deviceId: 'desktop-1',
      invoke: h.rpc as RemoteInvoke,
    });
    const mediaQueue = createCachedRemoteMediaQueue(() => ({
      fetchRemoteMedia: maker.fetchRemoteMedia,
      apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
      diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
    }));

    const inlinePreview = await mediaQueue.queue.request({
      kind: 'image',
      url,
      thumbnail: true,
    });
    expect(opens).toHaveLength(1);
    expect(opens[0]).toMatchObject({
      action: 'open',
      url,
      preview: { maxWidth: 1024, format: 'webp' },
    });
    expect(inlinePreview.mimeType).toBe('image/webp');
    expect(inlinePreview.size).toBe(WEBP_PREVIEW_BYTES.length);
    expect(inlinePreview.preview).toBe(true);
    expect(inlinePreview.url.startsWith('file:///cache/remote-media/')).toBe(true);
    expect(h.fsFiles.get(inlinePreview.url)).toEqual(WEBP_PREVIEW_BYTES);

    const original = await mediaQueue.queue.request({
      kind: 'image',
      url,
    });
    expect(opens).toHaveLength(2);
    expect(opens[1]).toMatchObject({ action: 'open', url });
    expect(opens[1]).not.toHaveProperty('preview');
    expect(original.mimeType).toBe('image/png');
    expect(original.size).toBe(PNG_BYTES.length);
    expect(original.preview).toBeUndefined();
    expect(original.url).not.toBe(inlinePreview.url);
    expect(h.fsFiles.get(original.url)).toEqual(PNG_BYTES);

    const docUrl = 'xdt-file://open?path=/tmp/spec.pdf';
    const doc = await maker.fetchRemoteMedia(docUrl, { stream: false });
    expect(opens).toHaveLength(3);
    expect(opens[2]).not.toHaveProperty('preview');
    expect(doc.mimeType).toBe('application/pdf');
    expect(doc.size).toBe(DOC_BYTES.length);
    const docUri = peerMediaUri(doc);
    if (docUri) releasePeerMedia(docUri);

    mediaQueue.releaseAll();
  });

  it('smoothly handles an older Desktop that ignores open.preview and returns original PNG bytes', async () => {
    const { opens } = installDesktopPeerMock('legacy');
    const url = 'xdt-image://session-2/legacy-shot.png';
    const maker = createMobileMakerTransport({
      deviceId: 'old-desktop',
      invoke: h.rpc as RemoteInvoke,
    });
    const mediaQueue = createCachedRemoteMediaQueue(() => ({
      fetchRemoteMedia: maker.fetchRemoteMedia,
      apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
      diskSource: (u) => remoteMediaDiskSource(h.userId, 'old-desktop', u),
    }));

    const previewRes = await mediaQueue.queue.request({ kind: 'image', url, thumbnail: true });
    expect(opens).toHaveLength(1);
    expect(opens[0]).toMatchObject({
      action: 'open',
      url,
      preview: { maxWidth: 1024, format: 'webp' },
    });
    expect(previewRes.mimeType).toBe('image/png');
    expect(previewRes.size).toBe(PNG_BYTES.length);
    expect(previewRes.preview).toBeUndefined();

    const fullRes = await mediaQueue.queue.request({ kind: 'image', url });
    expect(opens).toHaveLength(1);
    expect(fullRes.mimeType).toBe('image/png');
    expect(fullRes.size).toBe(PNG_BYTES.length);
    expect(h.fsFiles.get(fullRes.url)).toEqual(PNG_BYTES);

    mediaQueue.releaseAll();
  });

  it('refreshes bounded workspace thumbnails even when the original exceeds the fetch limit', async () => {
    const url = 'xdt-file://open?path=%2Fworkspace%2Flarge.png&maxBytes=2097152';
    const oversizeError = 'Media exceeds the fetch size limit';
    let previewBytes = WEBP_PREVIEW_BYTES;
    h.rpc.mockImplementation(async (_device: string, channel: string, [request]: [Record<string, unknown>]) => {
      if (channel !== DEVICE_LINK_MEDIA_FETCH_CHANNEL || request.url !== url) throw new Error(`Unexpected RPC: ${channel}`);
      if (request.thumbnail !== true) throw new Error(oversizeError);
      return {
        ossKey: '', mimeType: 'image/webp', size: previewBytes.length,
        inlineBase64: Buffer.from(previewBytes).toString('base64'),
      };
    });
    const maker = createMobileMakerTransport({ deviceId: 'desktop-1', invoke: h.rpc as RemoteInvoke });
    const mediaQueue = createCachedRemoteMediaQueue(() => ({
      fetchRemoteMedia: maker.fetchRemoteMedia,
      apiFetch: (async () => ({})) as unknown as AuthContextValue['apiFetch'],
      diskSource: (u) => remoteMediaDiskSource(h.userId, 'desktop-1', u),
    }));
    const original = { kind: 'image' as const, url };
    const thumbnail = { ...original, thumbnail: true };
    try {
      const first = await mediaQueue.queue.request(thumbnail);
      expect(h.fsFiles.get(first.url)).toEqual(WEBP_PREVIEW_BYTES);
      previewBytes = WEBP_PREVIEW_BYTES.map((byte, index) => index === 12 ? byte + 1 : byte);
      const next = await mediaQueue.queue.request(thumbnail);
      expect(next.url).not.toBe(first.url);
      expect(h.fsFiles.get(next.url)).toEqual(previewBytes);
      await expect(mediaQueue.queue.request(original)).rejects.toThrow(oversizeError);
    } finally {
      mediaQueue.releaseAll();
    }
  });

  it.each(['preview', 'original'] as const)('handles a %s relay fallback after thumbnail prepare returned an original', async (kind) => {
    const url = 'xdt-image://session-4/relay.png';
    const metadata = { ossKey: '', size: 128 * 1024, mimeType: 'image/png', version: SOURCE_VERSION, transferRequired: true };
    const preview = { ossKey: '', size: WEBP_PREVIEW_BYTES.length, mimeType: 'image/webp', inlineBase64: Buffer.from(WEBP_PREVIEW_BYTES).toString('base64') };
    const original = { ossKey: 'original/relay.png', size: metadata.size, mimeType: 'image/png' };
    const requests: Array<Record<string, unknown>> = [];
    h.rpc.mockImplementation(async (_device: string, channel: string, [request]: [Record<string, unknown>]) => {
      if (channel === FILE_PEER_CHANNEL && request.action === 'caps') return null;
      if (channel !== DEVICE_LINK_MEDIA_FETCH_CHANNEL) throw new Error(`Unexpected RPC: ${channel}`);
      requests.push(request);
      if (requests.length === 1) return metadata;
      if (request.thumbnail) return kind === 'preview' ? preview : original;
      return metadata;
    });
    const maker = createMobileMakerTransport({ deviceId: 'relay-desktop', invoke: h.rpc as RemoteInvoke });
    const result = await maker.fetchRemoteMedia(url, { thumbnail: true, stream: false });
    expect(result).toEqual(kind === 'preview' ? preview : { ...original, version: SOURCE_VERSION });
    expect(requests).toEqual([
      { url, thumbnail: true, prepareOnly: true },
      { url, thumbnail: true, prepareOnly: false },
      ...(kind === 'original' ? [{ url, prepareOnly: true, metadataOnly: true }] : []),
    ]);
  });

  it('keeps peerFileCache preview entries strictly isolated from original file reads and rejects preview writes to original key', async () => {
    const cache = await createPeerFileCache(JSON.stringify(['global', 'cache-iso-owner']));
    const url = 'xdt-image://session-3/photo.png';
    const previewSpec = { maxWidth: 1024, format: 'webp' as const };
    const metadata = { size: PNG_BYTES.length, mimeType: 'image/png', version: SOURCE_VERSION };

    const stagedUri = 'file:///staging/preview.webp';
    h.fsFiles.set(stagedUri, WEBP_PREVIEW_BYTES);
    const previewMedia = {
      ossKey: '',
      size: WEBP_PREVIEW_BYTES.length,
      mimeType: 'image/webp',
      preview: true,
    };
    recordPeerMedia(previewMedia, stagedUri, () => h.fsFiles.delete(stagedUri));

    await cache.store('desktop-1', url, metadata, previewMedia);
    expect(await cache.read('desktop-1', url, metadata, () => true)).toBeNull();
    expect(await cache.readLatest('desktop-1', url, () => true)).toBeNull();

    await cache.storeImagePreview('desktop-1', url, previewSpec, metadata, previewMedia);
    releasePeerMedia(stagedUri);

    expect(await cache.read('desktop-1', url, metadata, () => true)).toBeNull();
    expect(await cache.readLatest('desktop-1', url, () => true)).toBeNull();

    const previewHit = await cache.readImagePreview('desktop-1', url, previewSpec, metadata, () => true);
    expect(previewHit).toMatchObject({
      size: WEBP_PREVIEW_BYTES.length,
      mimeType: 'image/webp',
      preview: true,
    });
    const hitUri = peerMediaUri(previewHit!)!;
    expect(h.fsFiles.get(hitUri)).toEqual(WEBP_PREVIEW_BYTES);
    releasePeerMedia(hitUri);

    expect(
      await cache.readImagePreview(
        'desktop-1',
        url,
        previewSpec,
        { ...metadata, version: DOC_VERSION },
        () => true,
      ),
    ).toBeNull();
  });
});
