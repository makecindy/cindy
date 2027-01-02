import childProcess from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile as fsReadFile, realpath, rm, symlink, writeFile as fsWriteFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { sharedTaskHostPeer } from '@cindy/device-link';
import {
  clearManualTeammateWriteActivityForTests,
  hasManualTeammateWriteOverlap,
} from '../../maker-ipc/memoryTidyWriteActivityCore.js';
import type { fetchRemoteFileToCache } from '../remote-file-cache.js';
import ts from 'typescript';
import type { IpcMainInvokeEvent } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

const fake = vi.hoisted(() => {
  const registered: string[] = [];
  const ipcMain = {
    _invokeHandlers: new Map<string, Listener>(),
    removeHandler(channel: string) { this._invokeHandlers.delete(channel); },
    handle(channel: string, listener: Listener) {
      if (this._invokeHandlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`);
      registered.push(channel);
      this._invokeHandlers.set(channel, listener);
    },
  };
  return {
    ipcMain,
    registered,
    window: { id: 7, isDestroyed: () => false, webContents: { send: () => undefined } },
  };
});

const spies = vi.hoisted(() => ({
  warn: vi.fn(),
  assertTrusted: vi.fn(),
  remoteInvoke: vi.fn(),
  invalidated: vi.fn(),
  scope: 'a:1',
  getRemoteFileBrowser: vi.fn(),
  getRemoteSshPool: vi.fn(),
  ensureRemoteHostReady: vi.fn(),
  getRemoteWatchRegistry: vi.fn(),
  fetchRemoteFileToCache: vi.fn<typeof fetchRemoteFileToCache>(async () => '/cache/device-copy'),
  putCachedContent: vi.fn(async (_identity: unknown, ..._rest: unknown[]) => undefined),
  watcherStart: vi.fn(async () => undefined),
  watcherStop: vi.fn(async () => undefined),
}));

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), once: vi.fn() },
  ipcMain: fake.ipcMain,
  BrowserWindow: { fromWebContents: () => fake.window, getAllWindows: () => [] },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: spies.warn, error: vi.fn() }),
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: (event: unknown) => spies.assertTrusted(event),
}));
vi.mock('../../maker-host/runtime-configs.js', () => ({ getRipgrepBinaryPath: () => '/nonexistent/rg' }));
vi.mock('../../device-link/index.js', () => ({ remoteInvoke: spies.remoteInvoke }));
vi.mock('../../device-link/filePeer', () => ({ tryPeerFile: vi.fn() }));
vi.mock('../../device-link/peerMediaStream', () => ({ openRemotePeerMediaStream: vi.fn() }));
vi.mock('../../device-link/broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: () => ({ ownerScopeKey: 'guest' }),
  isDataOwnerBroadcastScopeCurrent: () => true,
}));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({ drizzle: {} }) }));
vi.mock('../../cindy-media/ingest.js', () => ({ ingestMedia: vi.fn() }));
vi.mock('../../device-link/mediaTransfer.desktop.js', () => ({ downloadToFile: vi.fn(), removeRemote: vi.fn() }));
vi.mock('../../device-link/peerAttachmentStore.js', () => ({ discardPeerAttachment: vi.fn(), takePeerAttachment: vi.fn() }));
vi.mock('../../device-link/remoteAttachment.js', () => ({ parseRemoteAttachmentRef: vi.fn() }));
vi.mock('../../remote-ssh/index.js', () => ({
  getRemoteSshPool: (...args: unknown[]) => spies.getRemoteSshPool(...args),
  ensureRemoteHostReady: (...args: unknown[]) => spies.ensureRemoteHostReady(...args),
}));
vi.mock('../remote-deps.js', () => ({
  getRemoteFileBrowser: (...args: unknown[]) => spies.getRemoteFileBrowser(...args),
  disposeRemoteFileBrowser: vi.fn(),
}));
vi.mock('../remote-watch.js', () => ({
  getRemoteWatchRegistry: (...args: unknown[]) => spies.getRemoteWatchRegistry(...args),
}));
vi.mock('../remote-file-cache.js', () => ({
  fetchRemoteFileToCache: spies.fetchRemoteFileToCache,
  deviceSshCachePathIdentity: vi.fn(),
  findStaleCached: vi.fn(async () => null),
  isInsideCacheDir: () => false,
  putCachedContent: (identity: unknown, ...rest: unknown[]) => spies.putCachedContent(identity, ...rest),
  sweepCacheOnStartup: vi.fn(async () => undefined),
  stageLocalFileToCache: vi.fn(),
  cleanupOwnedUnpersistedStagedChatAttachments: vi.fn(),
}));
vi.mock('../watcher.js', () => ({
  watcherManager: { start: spies.watcherStart, stop: spies.watcherStop },
}));
vi.mock('../chat-download.js', () => ({ downloadChatEntry: vi.fn() }));
vi.mock('../chat-folder-transfer.js', () => ({ uploadChatFolder: vi.fn() }));
vi.mock('../ssh-media.js', () => ({ makeSshAbsChunkExecutor: vi.fn(), makeSshChunkExecutor: vi.fn() }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => spies.scope,
  onAppSessionInvalidated: (listener: () => void) => { spies.invalidated.mockImplementation(listener); },
  getActiveAppSession: () => ({ dataOwnerId: 'owner-a' }),
  isAppSessionBoundaryPending: () => false,
}));

const versionCopies = vi.hoisted(() => ({ dir: '', files: new Map<string, string>() }));
vi.mock('../../device-link/remoteFileVersionCache', () => ({
  remoteFileVersionCache: (_device: string, url: string, metadata?: { version?: string }) => {
    const key = `${url}:${metadata?.version}`;
    return {
      get: async () => versionCopies.files.get(key) ?? null,
      put: async (source: Buffer) => {
        const file = path.join(versionCopies.dir, `version-${metadata?.version?.[0]}`);
        await fsWriteFile(file, source);
        versionCopies.files.set(key, file);
      },
      invalidate: async () => { versionCopies.files.delete(key); },
    };
  },
}));

import { registerChatDisplayCacheIpc } from '../../maker-ipc/chatDisplayCacheIpc.js';
import { MAKER_INVOKE } from '../../maker-ipc/channels.js';
import { installUnsupportedMakerFallbacks } from '../../host-delegation.js';
import { FILE_BROWSER_INVOKE, registerFileBrowserIpc, registerFileBrowserTreeIpc } from '../index.js';

const TREE_CHANNELS = [
  FILE_BROWSER_INVOKE.FETCH_REMOTE,
  FILE_BROWSER_INVOKE.READ_CACHED,
  FILE_BROWSER_INVOKE.CACHE_PUT,
  FILE_BROWSER_INVOKE.LIST_DIR,
  FILE_BROWSER_INVOKE.LIST_ALL,
  FILE_BROWSER_INVOKE.READ_FILE,
  FILE_BROWSER_INVOKE.WRITE_FILE,
  FILE_BROWSER_INVOKE.CREATE_FILE,
  FILE_BROWSER_INVOKE.CREATE_FOLDER,
  FILE_BROWSER_INVOKE.RENAME_ENTRY,
  FILE_BROWSER_INVOKE.DELETE_ENTRY,
  FILE_BROWSER_INVOKE.STAT,
  FILE_BROWSER_INVOKE.START_WATCH,
  FILE_BROWSER_INVOKE.STOP_WATCH,
];

const bootstrapSource = readFileSync(new URL('../../bootstrap-electron.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

function clientBranch(): string {
  const from = '    if (hostClientMode) {\n      makerIpcsRegistered = true;';
  const start = bootstrapSource.indexOf(from);
  const end = bootstrapSource.indexOf('      return;\n    }\n', start);
  if (start < 0 || end < 0) throw new Error('client-mode branch of registerMakerIpcsAfterSplash not found');
  return bootstrapSource.slice(start, end + '      return;\n    }\n'.length);
}

function runClientBranch(consoleError = vi.fn()): boolean {
  const code = `return () => {\n  let makerIpcsRegistered = false;\n  (() => {\n${clientBranch()}\n  })();\n  return makerIpcsRegistered;\n};`;
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const bindings: Record<string, unknown> = {
    hostClientMode: true,
    ipcMain: fake.ipcMain,
    console: { error: consoleError },
    registerAtContextListIpc: vi.fn(),
    registerClientDesktopCommands: vi.fn(),
    registerChatDisplayCacheIpc,
    registerComputerUseIpc: vi.fn(),
    registerFileBrowserTreeIpc,
    registerRemoteSshInstallCommandIpc: vi.fn(),
    isAppSessionBoundaryPending: () => false,
    projectWindowOwnerStamp: () => null,
  };
  const factory = new Function(...Object.keys(bindings), js) as (...values: unknown[]) => () => boolean;
  return factory(...Object.values(bindings))();
}

function sender() {
  return { id: 1, isDestroyed: () => false, send: vi.fn(), on: vi.fn(), once: vi.fn(), removeListener: vi.fn() };
}

function invoke(channel: string, args: unknown): Promise<unknown> {
  const handler = fake.ipcMain._invokeHandlers.get(channel);
  if (!handler) throw new Error(`no handler for ${channel}`);
  return Promise.resolve().then(() => handler({ sender: sender(), senderFrame: {} } as unknown as IpcMainInvokeEvent, args));
}

function localProbe(channel: string): Record<string, unknown> {
  switch (channel) {
    case FILE_BROWSER_INVOKE.READ_CACHED: return { cachePath: path.join(workdir, 'a.txt') };
    case FILE_BROWSER_INVOKE.WRITE_FILE: return { workdir, relPath: 'a.txt', content: 'hello' };
    case FILE_BROWSER_INVOKE.CREATE_FILE: return { workdir, relPath: 'probe.txt' };
    case FILE_BROWSER_INVOKE.CREATE_FOLDER: return { workdir, relPath: 'probe-dir' };
    case FILE_BROWSER_INVOKE.RENAME_ENTRY: return { workdir, fromRel: 'a.txt', toRel: 'a.txt' };
    case FILE_BROWSER_INVOKE.DELETE_ENTRY: return { workdir, relPath: 'probe.txt' };
    case FILE_BROWSER_INVOKE.CACHE_PUT: return { workdir, relPath: 'a.txt', size: 5, mtimeMs: 1, content: 'hello' };
    case FILE_BROWSER_INVOKE.FETCH_REMOTE: return { workdir, relPath: 'a.txt', size: 5, mtimeMs: 1 };
    default: return { workdir, relPath: 'a.txt' };
  }
}

function sshRoutingCalls(): number {
  return spies.getRemoteFileBrowser.mock.calls.length + spies.getRemoteSshPool.mock.calls.length
    + spies.ensureRemoteHostReady.mock.calls.length + spies.getRemoteWatchRegistry.mock.calls.length;
}

let workdir: string;

beforeEach(async () => {
  fake.ipcMain._invokeHandlers = new Map();
  fake.registered.length = 0;
  vi.clearAllMocks();
  spies.assertTrusted.mockImplementation(() => undefined);
  spies.getRemoteFileBrowser.mockImplementation(() => ({ request: vi.fn(async () => ({ entries: [] })) }));
  workdir = await mkdtemp(path.join(os.tmpdir(), 'fb-client-mode-'));
  await fsWriteFile(path.join(workdir, 'a.txt'), 'hello');
});

afterEach(async () => {
  await rm(workdir, { recursive: true, force: true });
});

describe('file browser in host client mode', () => {
  it('logs ACL command and output failures once per cause across repeated saves', async () => {
    runClientBranch();
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const exec = vi.spyOn(childProcess, 'execFile');
    try {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      exec.mockImplementationOnce(((_bin: string, _args: string[], done: (err: Error) => void) => {
        done(Object.assign(new Error('denied'), { code: 'EACCES' }));
      }) as never).mockImplementation(((_bin: string, _args: string[], done: (err: null, stdout: string) => void) => {
        done(null, 'invalid');
      }) as never);
      const save = () => invoke(FILE_BROWSER_INVOKE.WRITE_FILE, { workdir, relPath: 'a.txt', content: 'edit' });
      const failure = { ok: false, message: expect.stringContaining('FILE_ACCESS_ACL') };
      await expect(save()).resolves.toMatchObject(failure);
      expect(spies.warn.mock.calls).toEqual([['ACL helper failed', { command: 'getfacl', code: 'EACCES' }]]);
      await expect(save()).resolves.toMatchObject(failure);
      await expect(save()).resolves.toMatchObject(failure);
      expect(spies.warn).toHaveBeenCalledTimes(2);
      expect(spies.warn).toHaveBeenLastCalledWith('ACL helper failed', { command: 'getfacl', code: 'INVALID_OUTPUT' });
    } finally {
      exec.mockRestore();
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('registers the fourteen tree channels from the client branch, and local browsing and editing work', async () => {
    const consoleError = vi.fn();
    expect(runClientBranch(consoleError)).toBe(true);
    installUnsupportedMakerFallbacks({ ipcMain: fake.ipcMain });

    const outcomes: Record<string, string> = {};
    for (const channel of TREE_CHANNELS) {
      outcomes[channel] = await invoke(channel, localProbe(channel)).then(
        () => 'served',
        (error: { code?: string }) => (error?.code === 'UNSUPPORTED_CAPABILITY' ? 'unsupported' : 'served'),
      );
    }
    expect(outcomes).toEqual(Object.fromEntries(TREE_CHANNELS.map((channel) => [channel, 'served'])));
    await rm(path.join(workdir, 'probe-dir'), { recursive: true, force: true });
    expect(consoleError).not.toHaveBeenCalled();
    expect([...fake.registered].sort()).toEqual([...TREE_CHANNELS, MAKER_INVOKE.CHAT_DISPLAY_CACHE].sort());

    const listed = await invoke(FILE_BROWSER_INVOKE.LIST_DIR, { workdir, relPath: '', hideMetaFiles: true });
    expect(listed).toEqual([expect.objectContaining({ name: 'a.txt', type: 'file', size: 5 })]);
    await expect(invoke(FILE_BROWSER_INVOKE.READ_FILE, { workdir, relPath: 'a.txt' }))
      .resolves.toMatchObject({ ok: true, data: { content: 'hello', resolvedPath: 'a.txt' } });
    await expect(invoke(FILE_BROWSER_INVOKE.WRITE_FILE, { workdir, relPath: 'a.txt', content: 'edited', expectedResolvedPath: 'a.txt' }))
      .resolves.toMatchObject({ ok: true, size: 6 });
    expect(await fsReadFile(path.join(workdir, 'a.txt'), 'utf8')).toBe('edited');
    await expect(invoke(FILE_BROWSER_INVOKE.CREATE_FOLDER, { workdir, relPath: 'docs' })).resolves.toMatchObject({ ok: true });
    await expect(invoke(FILE_BROWSER_INVOKE.CREATE_FILE, { workdir, relPath: 'docs/b.md' })).resolves.toMatchObject({ ok: true });
    await expect(invoke(FILE_BROWSER_INVOKE.RENAME_ENTRY, { workdir, fromRel: 'docs/b.md', toRel: 'docs/c.md' }))
      .resolves.toMatchObject({ ok: true, stat: { relPath: 'docs/c.md' } });
    await expect(invoke(FILE_BROWSER_INVOKE.STAT, { workdir, relPath: 'docs/c.md' }))
      .resolves.toMatchObject({ relPath: 'docs/c.md', type: 'file' });
    await expect(invoke(FILE_BROWSER_INVOKE.DELETE_ENTRY, { workdir, relPath: 'docs' })).resolves.toEqual({ ok: true });
    await expect(invoke(FILE_BROWSER_INVOKE.START_WATCH, { workdir })).resolves.toEqual({ ok: true });
    await expect(invoke(FILE_BROWSER_INVOKE.STOP_WATCH, { workdir })).resolves.toEqual({ ok: true });
    expect(spies.watcherStart).toHaveBeenCalledTimes(2);
    expect(spies.watcherStop).toHaveBeenCalledWith(fake.window.id, workdir);
    expect(spies.assertTrusted).toHaveBeenCalled();
    expect(sshRoutingCalls()).toBe(0);
  });

  it('returns the physical directory for an explicit local root identity request', async () => {
    runClientBranch();
    installUnsupportedMakerFallbacks({ ipcMain: fake.ipcMain });
    const alias = path.join(workdir, 'workspace-alias');
    await symlink(workdir, alias, 'junction');
    await expect(invoke(FILE_BROWSER_INVOKE.STAT, {
      workdir: alias, relPath: '', canonicalDirectory: true,
    })).resolves.toMatchObject({
      type: 'directory', relPath: '', resolvedPath: await realpath(workdir),
    });
    await expect(invoke(FILE_BROWSER_INVOKE.STAT, {
      workdir: alias, relPath: '',
    })).rejects.toThrow('cannot stat workdir root');
    await expect(invoke(FILE_BROWSER_INVOKE.STAT, {
      workdir: alias, relPath: 'a.txt', canonicalDirectory: true,
    })).resolves.toEqual(expect.objectContaining({ relPath: 'a.txt', type: 'file' }));
    expect(spies.assertTrusted).toHaveBeenCalled();
    expect(sshRoutingCalls()).toBe(0);
  });

  it('refuses every SSH-routed request without touching the desktop SSH pool or configuration', async () => {
    runClientBranch();
    installUnsupportedMakerFallbacks({ ipcMain: fake.ipcMain });
    const ssh = { workdir: '/srv/project', relPath: 'a.txt', remoteHostId: 'build-box', size: 5, mtimeMs: 1, content: 'x', fromRel: 'a.txt', toRel: 'b.txt' };

    for (const channel of TREE_CHANNELS.filter((name) => name !== FILE_BROWSER_INVOKE.READ_CACHED)) {
      await expect(invoke(channel, ssh), channel).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    }
    for (const channel of [FILE_BROWSER_INVOKE.LIST_DIR, FILE_BROWSER_INVOKE.READ_FILE, FILE_BROWSER_INVOKE.WRITE_FILE]) {
      await expect(invoke(channel, { ...ssh, deviceId: 'peer-1' }), channel).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    }
    expect(sshRoutingCalls()).toBe(0);
    expect(spies.putCachedContent).not.toHaveBeenCalled();
    expect(spies.fetchRemoteFileToCache).not.toHaveBeenCalled();
  });

  it('keeps device-routed cache requests on the device path even when they carry a remote host', async () => {
    runClientBranch();
    const device = { workdir: '/srv/project', relPath: 'a.bin', size: 5, mtimeMs: 1, deviceId: 'peer-1', remoteHostId: 'build-box' };

    await expect(invoke(FILE_BROWSER_INVOKE.FETCH_REMOTE, device))
      .resolves.toEqual({ ok: true, cachePath: '/cache/device-copy', stale: false });
    await expect(invoke(FILE_BROWSER_INVOKE.CACHE_PUT, { ...device, content: 'hello' })).resolves.toEqual({ ok: true });
    expect(spies.fetchRemoteFileToCache.mock.calls[0]?.[0]).toMatchObject({ transport: 'device', endpointId: 'peer-1' });
    expect(spies.putCachedContent.mock.calls[0]?.[0]).toMatchObject({ transport: 'device', endpointId: 'peer-1' });
    expect(sshRoutingCalls()).toBe(0);
  });

  it('rejects untrusted senders before any filesystem change', async () => {
    runClientBranch();
    spies.assertTrusted.mockImplementation(() => { throw Object.assign(new Error('untrusted'), { code: 'PERMISSION_DENIED' }); });

    await expect(invoke(FILE_BROWSER_INVOKE.WRITE_FILE, { workdir, relPath: 'a.txt', content: 'evil' }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(invoke(MAKER_INVOKE.CHAT_DISPLAY_CACHE, {})).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(invoke(FILE_BROWSER_INVOKE.DELETE_ENTRY, { workdir, relPath: 'a.txt' }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(await fsReadFile(path.join(workdir, 'a.txt'), 'utf8')).toBe('hello');
  });

  it('leaves neighbouring families unregistered in client mode', async () => {
    runClientBranch();
    installUnsupportedMakerFallbacks({ ipcMain: fake.ipcMain });

    for (const channel of ['maker:chat-file:fetch', 'maker:chat-folder:upload', 'maker:html-preview:open', 'maker:search:start']) {
      expect(fake.registered).not.toContain(channel);
      await expect(invoke(channel, {}), channel).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    }
    expect(fake.ipcMain._invokeHandlers.get('file-browser:remote-op')).toBeUndefined();
  });

  it('still routes SSH requests to the remote file browser in direct mode', async () => {
    registerFileBrowserTreeIpc();
    const request = vi.fn(async () => ({ entries: [{ name: 'r.txt' }] }));
    spies.getRemoteFileBrowser.mockImplementation(() => ({ request }));

    await expect(invoke(FILE_BROWSER_INVOKE.LIST_DIR, { workdir: '/srv/project', relPath: '', remoteHostId: 'build-box' }))
      .resolves.toEqual([{ name: 'r.txt' }]);
    expect(request).toHaveBeenCalledWith('build-box', 'listDir', expect.objectContaining({ workdir: '/srv/project' }));
    expect(spies.assertTrusted).toHaveBeenCalledOnce();
  });

  it('checks the sender of every tree channel in direct mode before doing any work', async () => {
    registerFileBrowserTreeIpc();
    spies.assertTrusted.mockImplementation(() => { throw Object.assign(new Error('untrusted'), { code: 'PERMISSION_DENIED' }); });

    for (const channel of TREE_CHANNELS) {
      await expect(invoke(channel, localProbe(channel)), channel).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      await expect(invoke(channel, { ...localProbe(channel), remoteHostId: 'build-box' }), channel)
        .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    }
    expect(await readdir(workdir)).toEqual(['a.txt']);
    expect(await fsReadFile(path.join(workdir, 'a.txt'), 'utf8')).toBe('hello');
    expect(sshRoutingCalls()).toBe(0);
    expect(spies.watcherStart).not.toHaveBeenCalled();
    expect(spies.putCachedContent).not.toHaveBeenCalled();
  });
});

describe('device HTML preview IPC', () => {
  const guest = sharedTaskHostPeer('shared', 'host');
  const open = (task: string, absPath: string, deviceId = guest) =>
    invoke('maker:html-preview:open', {
      requestId: 'preview', origin: { kind: 'device', deviceId }, workdir: task, absPath,
    }) as Promise<{ url: string }>;

  beforeEach(() => {
    registerFileBrowserIpc();
    spies.fetchRemoteFileToCache.mockImplementation(async (_identity, execute, progress, signal, options) => {
      expect(options?.revalidate).toBe(true);
      const dest = path.join(workdir, 'download');
      await execute(dest, progress, signal);
      return dest;
    });
  });

  afterEach(async () => {
    await invoke('maker:html-preview:cancel', 'preview');
    spies.fetchRemoteFileToCache.mockResolvedValue('/cache/device-copy');
  });

  it.each([
    ['/task', '', true, guest],
    ['/task', 'demo/', true, guest],
    ['/task', '演示/site/', false, guest],
    ['C:/task', 'demo/', false, guest],
    ['C:/task', '演示/site/', true, guest],
    ['/task', 'demo/', true, 'ordinary'],
  ] as const)('loads %s/%sindex.html and its assets (fileRead=%s, %s)', async (task, sub, fileRead, device) => {
    const root = (task + '/' + sub).replace(/\/$/, '');
    const files = new Map([
      ['index.html', '<link href="assets/site.css"><script src="app.js"></script>'],
      ['assets/site.css', 'body { color: green }'],
      ['app.js', 'window.ready = true'],
    ]);
    let revoked = false;
    const reads: string[] = [];
    spies.remoteInvoke.mockImplementation(async (_device, channel, [request]) => {
      if (revoked) throw new Error('[PERMISSION_DENIED]');
      if (channel === 'file-browser:remote-op') {
        if (request.workdir !== (device === guest ? task : root)) throw new Error('[PERMISSION_DENIED]');
        if (request.op === 'caps') return { ok: true, result: { fileRead } };
        const abs = request.workdir + '/' + request.relPath;
        const body = files.get(abs.slice(root.length + 1));
        if (!abs.startsWith(root + '/') || !body) throw new Error('NOT_FOUND');
        if (request.op === 'stat') return { ok: true, result: {
          relPath: request.relPath, type: 'file', size: body.length, mtimeMs: 1,
        } };
        if (request.op === 'fileUrl') return { ok: true, result: {
          ok: true, url: 'xdt-file://open?' + new URLSearchParams({ path: abs, baseDir: request.workdir }),
        } };
      }
      if (channel !== 'device-link:media:fetch') throw new Error('unexpected transfer');
      const params = new URL(request.url).searchParams;
      const absolute = params.get('path')!.replace(/\\/g, '/');
      expect(params.get('baseDir')!.replace(/\\/g, '/')).toBe(root);
      const body = files.get(absolute.slice(root.length + 1))!;
      reads.push(absolute);
      return { ok: true, result: { ossKey: '', size: body.length, inlineBase64: Buffer.from(body).toString('base64') } };
    });
    const { url } = await open(task, root + '/index.html', device);
    const response = await fetch(url, { redirect: 'manual' });
    const headers = { Cookie: response.headers.get('set-cookie')!.split(';')[0] };
    const get = (name: string) => fetch(new URL('/' + name, url), { headers });
    for (const [name, text] of files) expect(await (await get(name)).text()).toContain(text);
    expect(reads).toEqual([...files.keys()].map(name => root + '/' + name));
    expect((await get('..%2fother.html')).status).toBe(404);
    revoked = true;
    expect((await get('late.js')).status).toBe(502);
    for (const [name, text] of files) {
      const repeated = await get(name);
      if (device === guest) {
        expect(repeated.status).toBe(502);
        expect(await repeated.text()).not.toContain(text);
      } else {
        expect(await repeated.text()).toContain(text);
      }
    }
    expect(reads).toHaveLength(3);
  });

  it('rejects paths outside the shared task before sending and rejects mismatched metadata', async () => {
    spies.remoteInvoke.mockResolvedValue({ ok: true, result: {
      relPath: 'other/index.html', type: 'file', size: 1, mtimeMs: 1,
    } });
    await expect(open('/task', '/task-other/index.html')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(spies.remoteInvoke).not.toHaveBeenCalled();
    await expect(open('/task', '/task/site/index.html')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(spies.fetchRemoteFileToCache).not.toHaveBeenCalled();
  });
});

describe('chat file stat IPC', () => {
  const missing = { ok: false, error: { code: 'IPC_ERROR', message: '[REMOTE_WORKDIR_NOT_FOUND] gone' } };
  const file = { ok: true, result: { type: 'file', size: 10, mtimeMs: 100 } };
  const stat = (name: string, root = '/work', deviceId = 'a') => invoke(FILE_BROWSER_INVOKE.CHAT_FILE_STAT, {
    origin: { kind: 'device', deviceId }, workdir: root, absPath: root + '/' + name,
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    spies.scope = 'a:1';
    spies.remoteInvoke.mockReset().mockResolvedValue(missing);
    registerFileBrowserIpc();
  });

  afterEach(() => { vi.useRealTimers(); });

  it('shares one guard rejection across 100 files without refreshing its deadline on hits', async () => {
    const start = Date.now();
    for (let i = 0; i < 100; i++) await stat(String(i));
    expect(spies.remoteInvoke).toHaveBeenCalledTimes(1);
    expect(spies.remoteInvoke).toHaveBeenCalledWith('a', 'file-browser:remote-op',
      [{ op: 'stat', workdir: '/work', relPath: '0' }], expect.objectContaining({ background: true }));
    vi.setSystemTime(start + 29_999);
    await expect(stat('last', '/work/')).resolves.toEqual({ verdict: 'nonfile', workdirMissingUntil: start + 30_000 });
    expect(spies.remoteInvoke).toHaveBeenCalledTimes(1);
    spies.remoteInvoke.mockResolvedValue(file);
    await expect(stat('other', '/Work')).resolves.toEqual({ verdict: 'file' });
    await expect(stat('other', '/work', 'b')).resolves.toEqual({ verdict: 'file' });
    vi.setSystemTime(start + 30_000);
    await expect(stat('0')).resolves.toEqual({ verdict: 'file' });
    expect(spies.remoteInvoke).toHaveBeenCalledTimes(4);
  });

  it('bounds missing roots and scopes them to the active generation', async () => {
    spies.remoteInvoke.mockResolvedValue({ ok: false, error: {
      code: 'IPC_ERROR', message: '[REMOTE_WORKDIR_NOT_DIRECTORY] invalid root',
    } });
    for (let i = 0; i < 129; i++) await stat('x', '/w' + i);
    spies.remoteInvoke.mockResolvedValue(file);
    await expect(stat('y', '/w0')).resolves.toEqual({ verdict: 'file' });
    await expect(stat('y', '/w128')).resolves.toEqual({
      verdict: 'unknown', workdirMissingUntil: Date.now() + 30_000,
    });
    spies.invalidated();
    spies.scope = 'a:2';
    await expect(stat('y', '/w128')).resolves.toEqual({ verdict: 'file' });
  });

  it('rejects a late reply after switching accounts without caching it', async () => {
    spies.remoteInvoke.mockImplementationOnce(async () => {
      spies.invalidated();
      spies.scope = 'b:2';
      return missing;
    }).mockResolvedValue(file);
    await expect(stat('first')).rejects.toThrow('OWNER_CHANGED');
    await expect(stat('second')).resolves.toEqual({ verdict: 'file' });
  });

  it.each([
    ['ENOENT: file not found', 'nonfile'],
    ['[NOT_FOUND] REMOTE_WORKDIR_NOT_FOUND.txt', 'nonfile'],
    ['[PERMISSION_DENIED] cannot read', 'forbidden'],
    ['[REMOTE_WORKDIR_UNAVAILABLE] timeout', 'unknown'],
  ])('does not cache %s for siblings', async (message, verdict) => {
    spies.remoteInvoke.mockResolvedValueOnce({ ok: false, error: { code: 'IPC_ERROR', message } }).mockResolvedValue(file);
    await expect(stat('first')).resolves.toEqual({ verdict });
    await expect(stat('second')).resolves.toEqual({ verdict: 'file' });
  });
});

describe.skipIf(process.platform === 'win32')('POSIX file tree selection with literal backslashes', () => {
  const name = 'docs\\report.txt';
  const selected = async () => {
    registerFileBrowserTreeIpc({ hostClientMode: true });
    await fsWriteFile(path.join(workdir, name), 'selected');
    const entries = await invoke(FILE_BROWSER_INVOKE.LIST_DIR, { workdir, relPath: '' }) as
      Array<{ name: string; relPath: string; type: string }>;
    const entry = entries.find(item => item.name === name);
    expect(entry).toMatchObject({ type: 'file', relPath: name });
    return { workdir, relPath: entry!.relPath };
  };

  it.each([false, true])('reads the displayed file with collision=%s', async collision => {
    if (collision) {
      await mkdir(path.join(workdir, 'docs'));
      await fsWriteFile(path.join(workdir, 'docs/report.txt'), 'unrelated');
    }
    const result = await invoke(FILE_BROWSER_INVOKE.READ_FILE, await selected());
    expect(result).toMatchObject({ ok: true, data: { content: 'selected' } });
  });

  it.each(['file', 'directory'])('deletes only the selected file and preserves the other %s', async kind => {
    const other = path.join(workdir, 'docs/report.txt', kind === 'file' ? '' : 'keep.txt');
    await mkdir(path.dirname(other), { recursive: true });
    await fsWriteFile(other, 'unrelated');
    const args = await selected();
    const result = await invoke(FILE_BROWSER_INVOKE.DELETE_ENTRY, args);
    const read = (file: string) => fsReadFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => error.code);
    const actual = { result, selected: await read(path.join(workdir, name)), other: await read(other) };
    expect(actual).toEqual({ result: { ok: true }, selected: 'ENOENT', other: 'unrelated' });
  });

  it('deletes the nested file when explicitly selected', async () => {
    await mkdir(path.join(workdir, 'docs'));
    await fsWriteFile(path.join(workdir, 'docs/report.txt'), 'nested');
    await selected();
    const entries = await invoke(FILE_BROWSER_INVOKE.LIST_DIR, { workdir, relPath: 'docs' }) as Array<{ relPath: string }>;
    expect(entries).toHaveLength(1);
    await expect(invoke(FILE_BROWSER_INVOKE.DELETE_ENTRY, { workdir, relPath: entries[0]!.relPath })).resolves.toEqual({ ok: true });
    await expect(fsReadFile(path.join(workdir, name), 'utf8')).resolves.toBe('selected');
    await expect(fsReadFile(path.join(workdir, 'docs/report.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('device file outside the workdir', () => {
  it('reopens with the current version instead of the copy read earlier', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'outside-reopen-'));
    versionCopies.dir = root;
    registerFileBrowserIpc();
    let content = 'FAILED';
    spies.remoteInvoke.mockReset().mockImplementation(async (_device, _channel, args) => {
      const request = (args as Array<{ metadataOnly?: boolean }>)[0]!;
      const version = (content === 'FAILED' ? '1' : '2').repeat(64);
      const result = { ossKey: '', size: content.length, mimeType: 'text/plain', version };
      return { ok: true, result: request.metadataOnly
        ? { ...result, transferRequired: true }
        : { ...result, inlineBase64: Buffer.from(content).toString('base64') } };
    });
    const seen: string[] = [];
    spies.fetchRemoteFileToCache.mockImplementation(async (_identity, execute, progress, signal) => {
      const dest = path.join(root, 'shown');
      await execute(dest, progress, signal);
      seen.push(await fsReadFile(dest, 'utf8'));
      return dest;
    });
    const open = () => invoke(FILE_BROWSER_INVOKE.CHAT_FILE_FETCH, {
      origin: { kind: 'device', deviceId: 'outside' }, workdir: '/w', absPath: '/other/status.txt',
    });
    try {
      await open();
      content = 'PASSED';
      await open();
      expect(seen).toEqual(['FAILED', 'PASSED']);
    } finally {
      spies.fetchRemoteFileToCache.mockResolvedValue('/cache/device-copy');
      versionCopies.files.clear();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('file browser manual tidy write tracking', () => {
  it('records write, create, rename, and delete under buddy workspace without matching sibling workspaces', async () => {
    clearManualTeammateWriteActivityForTests();
    const base = await mkdtemp(path.join(os.tmpdir(), 'fb-tidy-track-'));
    const wsA = path.join(base, 'bot-a', 'workspace');
    const wsB = path.join(base, 'bot-b', 'workspace');
    const memA = path.join(wsA, '.cindy', 'memory');
    await mkdir(memA, { recursive: true });
    await mkdir(path.join(wsB, '.cindy', 'memory'), { recursive: true });
    await fsWriteFile(path.join(memA, 'note.md'), 'initial\n', 'utf8');
    registerFileBrowserTreeIpc({ hostClientMode: false });

    try {
      const t0 = Date.now();
      await expect(
        invoke(FILE_BROWSER_INVOKE.WRITE_FILE, { workdir: wsA, relPath: '.cindy/memory/note.md', content: 'edited\n' }),
      ).resolves.toMatchObject({ ok: true });
      const t1 = Date.now();
      expect(hasManualTeammateWriteOverlap('bot-a', wsA, t0, t1)).toBe(true);
      expect(hasManualTeammateWriteOverlap('bot-b', wsB, t0, t1)).toBe(false);
      expect(hasManualTeammateWriteOverlap('bot-a', wsA, t1 + 10, t1 + 100)).toBe(false);

      clearManualTeammateWriteActivityForTests();
      const t2 = Date.now();
      await expect(
        invoke(FILE_BROWSER_INVOKE.CREATE_FILE, { workdir: wsA, relPath: '.cindy/memory/added.md' }),
      ).resolves.toMatchObject({ ok: true });
      await expect(
        invoke(FILE_BROWSER_INVOKE.RENAME_ENTRY, { workdir: wsA, fromRel: '.cindy/memory/added.md', toRel: '.cindy/memory/renamed.md' }),
      ).resolves.toMatchObject({ ok: true });
      await expect(
        invoke(FILE_BROWSER_INVOKE.DELETE_ENTRY, { workdir: wsA, relPath: '.cindy/memory/renamed.md' }),
      ).resolves.toEqual({ ok: true });
      const t3 = Date.now();
      expect(hasManualTeammateWriteOverlap('bot-a', wsA, t2, t3)).toBe(true);
      expect(hasManualTeammateWriteOverlap('bot-b', wsB, t2, t3)).toBe(false);
    } finally {
      clearManualTeammateWriteActivityForTests();
      await rm(base, { recursive: true, force: true });
    }
  });
});
