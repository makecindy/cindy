import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { createMobileMakerTransport, type RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { clearComposerPluginIconDiskCache, COMPOSER_ICON_DISK_MAX_DATA_URL_CHARS, COMPOSER_ICON_DISK_MAX_DEVICES, flushComposerPluginIconDiskCacheForTests } from '@/session/composerPluginIconDiskCache';
import { clearComposerPluginCache, evictComposerPluginCacheForDevice, hydrateComposerPluginIcons } from '@/session/remoteComposerPlugins';

const fsState = vi.hoisted(() => ({ files: new Map<string, string>(), reads: 0, writes: 0, failWrite: false, holdRead: null as null | (() => Promise<void>) }));
vi.mock('expo-file-system', () => {
  class Directory {
    uri: string;
    constructor(parent: Directory | string, name: string) { this.uri = `${typeof parent === 'string' ? parent : parent.uri}/${name}`; }
    create() {}
    get exists() { return [...fsState.files.keys()].some((key) => key.startsWith(`${this.uri}/`)); }
    delete() { for (const key of [...fsState.files.keys()]) if (key.startsWith(`${this.uri}/`)) fsState.files.delete(key); }
  }
  class File {
    uri: string;
    constructor(parent: Directory | string, name?: string) { this.uri = name ? `${typeof parent === 'string' ? parent : parent.uri}/${name}` : String(parent); }
    get exists() { return fsState.files.has(this.uri); }
    get size() { return fsState.files.get(this.uri)?.length ?? 0; }
    async text() { fsState.reads += 1; const body = fsState.files.get(this.uri) ?? ''; if (fsState.holdRead) await fsState.holdRead(); return body; }
    writeSync(text: string) { if (fsState.failWrite) throw new Error('disk full'); fsState.files.set(this.uri, text); }
    moveSync(dest: File) { fsState.writes += 1; fsState.files.set(dest.uri, fsState.files.get(this.uri) ?? ''); fsState.files.delete(this.uri); this.uri = dest.uri; }
    delete() { fsState.files.delete(this.uri); }
  }
  return { Directory, File, Paths: { cache: 'file:///cache' } };
});

const artPlugin = { manifest: { id: 'art', name: 'Art', command: 'art', tools: [{ name: 'draw', description: 'Draw', parameters: { type: 'object' } }] }, enabled: true };
const validIconRef = 'a1'.repeat(16);
const validIconDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const makerFor = (deviceId: string, invoke: RemoteInvoke) => createMobileMakerTransport({ deviceId, invoke });
const iconInvoke = (ref = validIconRef, dataUrl = validIconDataUrl) => vi.fn(async (_d: string, _c: string, args?: unknown[]) =>
  (args?.[1] as { knownIcons?: string[] } | undefined)?.knownIcons?.includes(ref) ? [{ ...artPlugin, iconRef: ref }] : [{ ...artPlugin, iconRef: ref, iconDataUrl: dataUrl }]);

beforeEach(async () => {
  await flushComposerPluginIconDiskCacheForTests();
  fsState.files.clear(); fsState.reads = 0; fsState.writes = 0; fsState.failWrite = false; fsState.holdRead = null;
  setMobileAuthOwner(null); clearComposerPluginCache();
  await flushComposerPluginIconDiskCacheForTests();
});
afterEach(async () => {
  fsState.failWrite = false; fsState.holdRead = null; setMobileAuthOwner(null);
  await clearComposerPluginIconDiskCache();
  await flushComposerPluginIconDiskCacheForTests();
});

describe('mobile composer plugin icon disk cache', () => {
  it('persists icons across cold start, sends knownIcons on first cold fetch, and avoids redundant rewrites', async () => {
    setMobileAuthOwner('owner-cold-1');
    const invoke = iconInvoke();
    const first = await makerFor('mac-1', invoke as RemoteInvoke).listComposerPlugins('/project');
    await flushComposerPluginIconDiskCacheForTests();
    expect(invoke).toHaveBeenNthCalledWith(1, 'mac-1', 'ghosts:composer-list', ['/project', { iconRefs: 1 }]);
    expect(first[0]?.iconDataUrl).toBe(validIconDataUrl); expect(fsState.writes).toBe(1);
    clearComposerPluginCache();
    const second = await makerFor('mac-1', invoke as RemoteInvoke).listComposerPlugins('/project');
    await flushComposerPluginIconDiskCacheForTests();
    expect(invoke).toHaveBeenNthCalledWith(2, 'mac-1', 'ghosts:composer-list', ['/project', { iconRefs: 1, knownIcons: [validIconRef] }]);
    expect(second[0]?.iconDataUrl).toBe(validIconDataUrl); expect(fsState.writes).toBe(1);
  });

  it('evicts only the revoked device from disk and clears previous owner icons on account switch', async () => {
    setMobileAuthOwner('owner-a');
    const refA = 'a'.repeat(32); const refB = 'b'.repeat(32);
    const invoke = vi.fn(async (device: string, _c: string, args?: unknown[]) => {
      const ref = device === 'host-a' ? refA : refB;
      const dataUrl = device === 'host-a' ? 'data:image/png;base64,QUFBQQ==' : 'data:image/png;base64,QkJCQg==';
      return (args?.[1] as { knownIcons?: string[] } | undefined)?.knownIcons?.includes(ref) ? [{ ...artPlugin, iconRef: ref }] : [{ ...artPlugin, iconRef: ref, iconDataUrl: dataUrl }];
    });
    await makerFor('host-a', invoke as RemoteInvoke).listComposerPlugins('/p');
    await makerFor('host-b', invoke as RemoteInvoke).listComposerPlugins('/p');
    await flushComposerPluginIconDiskCacheForTests();
    evictComposerPluginCacheForDevice('host-a');
    await flushComposerPluginIconDiskCacheForTests();
    clearComposerPluginCache(); invoke.mockClear();
    await makerFor('host-a', invoke as RemoteInvoke).listComposerPlugins('/p');
    await makerFor('host-b', invoke as RemoteInvoke).listComposerPlugins('/p');
    await flushComposerPluginIconDiskCacheForTests();
    expect(invoke).toHaveBeenNthCalledWith(1, 'host-a', 'ghosts:composer-list', ['/p', { iconRefs: 1 }]);
    expect(invoke).toHaveBeenNthCalledWith(2, 'host-b', 'ghosts:composer-list', ['/p', { iconRefs: 1, knownIcons: [refB] }]);
    setMobileAuthOwner('owner-b');
    await flushComposerPluginIconDiskCacheForTests();
    expect(fsState.files.size).toBe(0); invoke.mockClear();
    await makerFor('host-b', invoke as RemoteInvoke).listComposerPlugins('/p');
    expect(invoke).toHaveBeenNthCalledWith(1, 'host-b', 'ghosts:composer-list', ['/p', { iconRefs: 1 }]);
  });

  it('ignores corrupt, unsafe, or oversized icons and skips disk I/O for send-time omitIcons calls', async () => {
    setMobileAuthOwner('owner-safe');
    const hugeDataUrl = `data:image/png;base64,${'A'.repeat(COMPOSER_ICON_DISK_MAX_DATA_URL_CHARS + 16)}`;
    const invoke = vi.fn(async (_d: string, channel: string, args?: unknown[]) => {
      if (channel !== 'ghosts:composer-list') return { accepted: true };
      if ((args?.[1] as { omitIcons?: boolean } | undefined)?.omitIcons) return [{ ...artPlugin, iconRef: validIconRef }];
      return [
        { ...artPlugin, iconRef: validIconRef, iconDataUrl: validIconDataUrl },
        { manifest: { id: 'bad', name: 'Bad', command: 'bad' }, enabled: true, iconRef: 'c'.repeat(32), iconDataUrl: 'file:///etc/passwd' },
        { manifest: { id: 'huge', name: 'Huge', command: 'huge' }, enabled: true, iconRef: 'd'.repeat(32), iconDataUrl: hugeDataUrl },
      ];
    });
    await makerFor('safe-host', invoke as RemoteInvoke).listComposerPlugins('/p');
    await flushComposerPluginIconDiskCacheForTests();
    const persistedPath = [...fsState.files.keys()][0]!;
    expect(Object.keys(JSON.parse(fsState.files.get(persistedPath)!).icons)).toEqual([validIconRef]);
    fsState.files.set(persistedPath, '{not-valid-json');
    clearComposerPluginCache(); invoke.mockClear();
    await makerFor('safe-host', invoke as RemoteInvoke).listComposerPlugins('/p');
    await flushComposerPluginIconDiskCacheForTests();
    expect(invoke).toHaveBeenNthCalledWith(1, 'safe-host', 'ghosts:composer-list', ['/p', { iconRefs: 1 }]);
    clearComposerPluginCache(); fsState.reads = 0; fsState.writes = 0;
    await makerFor('safe-host', invoke as RemoteInvoke).input.enqueue('sess-1', {
      clientId: 'c1', text: '$art hello', persistedContent: JSON.stringify({ text: '$art hello', images: [] }),
      workingDir: '/p', model: 'm', effort: '', permissionMode: 'auto',
      createOpts: { agentKind: 'pi', workingDir: '/p', model: 'm', agentDeviceId: 'safe-host' },
      chatMessage: { clientId: 'c1', role: 'user', content: '$art hello', isStreaming: false, createdAt: '2026-12-13T00:00:00Z' },
    });
    await flushComposerPluginIconDiskCacheForTests();
    expect(fsState.reads).toBe(0); expect(fsState.writes).toBe(0);
    await clearComposerPluginIconDiskCache(); expect(fsState.files.size).toBe(0);
  });

  it('bounds persisted devices to COMPOSER_ICON_DISK_MAX_DEVICES and prunes orphaned icons', async () => {
    setMobileAuthOwner('owner-caps');
    const totalDevices = COMPOSER_ICON_DISK_MAX_DEVICES + 2;
    const invoke = vi.fn(async (device: string) => {
      const idx = Number(device.replace('dev-', ''));
      return [{ ...artPlugin, iconRef: idx.toString(16).padStart(32, '0'), iconDataUrl: `data:image/png;base64,${Buffer.from(`icon-${idx}`).toString('base64')}` }];
    });
    for (let i = 0; i < totalDevices; i += 1) await makerFor(`dev-${i}`, invoke as RemoteInvoke).listComposerPlugins('/p');
    await flushComposerPluginIconDiskCacheForTests();
    const persisted = JSON.parse(fsState.files.get([...fsState.files.keys()][0]!)!);
    expect(Object.keys(persisted.deviceRefs)).toHaveLength(COMPOSER_ICON_DISK_MAX_DEVICES);
    expect(persisted.deviceRefs['dev-0']).toBeUndefined(); expect(persisted.deviceRefs['dev-1']).toBeUndefined();
    expect(persisted.deviceRefs[`dev-${totalDevices - 1}`]).toBeDefined();
    expect(Object.keys(persisted.icons)).toHaveLength(COMPOSER_ICON_DISK_MAX_DEVICES);
    expect(persisted.icons['0'.repeat(32)]).toBeUndefined();
  });

  it('prevents stale resurrection when cleared mid-read and retries persisting after a failed disk write', async () => {
    setMobileAuthOwner('owner-coherency');
    const invoke = iconInvoke();
    await makerFor('mac-coh', invoke as RemoteInvoke).listComposerPlugins('/p');
    await flushComposerPluginIconDiskCacheForTests();
    clearComposerPluginCache();
    let releaseRead!: () => void; let readEntered!: () => void;
    const entered = new Promise<void>((r) => { readEntered = r; });
    fsState.holdRead = () => { readEntered(); return new Promise<void>((r) => { releaseRead = r; }); };
    const midReadHydrate = hydrateComposerPluginIcons('mac-coh', getMobileAuthOwner());
    await entered;
    const clearing = clearComposerPluginIconDiskCache();
    releaseRead();
    await Promise.all([midReadHydrate, clearing]);
    fsState.holdRead = null; invoke.mockClear(); fsState.writes = 0;
    await makerFor('mac-coh', invoke as RemoteInvoke).listComposerPlugins('/p');
    await flushComposerPluginIconDiskCacheForTests();
    expect(invoke).toHaveBeenNthCalledWith(1, 'mac-coh', 'ghosts:composer-list', ['/p', { iconRefs: 1 }]);
    expect(fsState.writes).toBe(1);
    await clearComposerPluginIconDiskCache();
    fsState.writes = 0; fsState.failWrite = true;
    await makerFor('mac-retry', invoke as RemoteInvoke).listComposerPlugins('/p');
    await flushComposerPluginIconDiskCacheForTests();
    expect(fsState.writes).toBe(0); fsState.failWrite = false;
    await makerFor('mac-retry', invoke as RemoteInvoke).listComposerPlugins('/p');
    await flushComposerPluginIconDiskCacheForTests();
    expect(fsState.writes).toBe(1); clearComposerPluginCache(); invoke.mockClear();
    await makerFor('mac-retry', invoke as RemoteInvoke).listComposerPlugins('/p');
    expect(invoke).toHaveBeenNthCalledWith(1, 'mac-retry', 'ghosts:composer-list', ['/p', { iconRefs: 1, knownIcons: [validIconRef] }]);
  });
});
