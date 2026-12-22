import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installImportRuntime } from '../sessionImportOwnership';
import * as desktopRuntime from '../sessionImportRuntime.desktop';

installImportRuntime(desktopRuntime);

import type { ImportJobView, NormalizedMessage, SourceSession } from '../types';
import { cancelImport, onImportProgress, pickPluginEngineRoute, startImport } from '../executor';
import { createSessionImportRemoteProvider, SESSION_IMPORT_COLLECTION, SESSION_IMPORT_EXTENDED_SOURCES_PRIMITIVE, SESSION_IMPORT_PRIMITIVE } from '../remoteResource';
import type { PluginEngineView } from '../../../shared/pluginEngines';

const h = vi.hoisted(() => ({
  owner: 'owner-a',
  epoch: 1,
  sources: new Map<string, SourceSession>(),
  visible: new Set<string>(),
  visibleAtNotification: [] as Array<{ sessionId: string; visible: string[] }>,
  checkDirectory: vi.fn<() => Promise<boolean | null>>(),
  send: vi.fn(),
  tap: vi.fn(),
  read: vi.fn<(source: SourceSession) => AsyncIterable<NormalizedMessage>>(),
  nativeAdapter: null as null | {
    native: 'codex';
    materialize: (source: SourceSession) => Promise<{ sdkSessionId: string }>;
    verify: (materialized: { sdkSessionId: string }, source: SourceSession) => Promise<{ ok: true }>;
  },
  begins: [] as Array<{ session?: { workingDir: string | null; workspaceKind: string }; record?: { originalCwd: string | null } }>,
  cards: [] as Array<{ originalCwd: string | null }>,
  commits: [] as Array<{ mode?: string; sessionPatch?: { sdkSessionId: string | null; workingDir?: string } }>,
  allocated: [] as Array<{ sessionId: string; nowMs: number; dir: string }>,
  removedDirs: [] as string[],
  dirStats: new Map<string, { dev: bigint; ino: bigint; isDirectory: () => boolean }>(),
  nextIno: 1n,
  settled: () => {},
}));

vi.mock('electron', async original => ({ ...await original<typeof import('electron')>(), BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: h.send } }] } }));
vi.mock('../checkImportDirectory.js', () => ({ checkImportDirectory: h.checkDirectory }));
vi.mock('../../localDb/dialogueWorkspace.js', async original => ({
  ...await original<typeof import('../../localDb/dialogueWorkspace.js')>(),
  ensureDialogueWorkspaceDir: (sessionId: string, nowMs: number, onLeafCreated?: (dir: string, identity: { dev: bigint; ino: bigint }) => void) => {
    const dir = path.posix.join('/managed-dialogues', h.owner, sessionId);
    const identity = { dev: 7n, ino: h.nextIno++ };
    h.dirStats.set(dir, { ...identity, isDirectory: () => true });
    h.allocated.push({ sessionId, nowMs, dir });
    onLeafCreated?.(dir, identity);
    return dir;
  },
}));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    default: {
      ...fs,
      mkdirSync: vi.fn(),
      lstatSync: ((target: unknown, options?: unknown) => {
        const key = String(target);
        if (h.dirStats.has(key)) return h.dirStats.get(key);
        return fs.lstatSync(target as never, options as never);
      }) as typeof fs.lstatSync,
    },
    promises: {
      ...fs.promises,
      stat: async () => null,
      rmdir: async (dir: string) => { h.removedDirs.push(dir); },
    },
  };
});
vi.mock('../../utils/atomicWriteFile.js', () => ({ atomicWriteFileSync: vi.fn(), readAtomicFileSync: vi.fn() }));
vi.mock('../../appSessionState.js', async original => ({
  ...await original<typeof import('../../appSessionState.js')>(),
  activeOwnerScopeKey: () => h.owner,
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: h.owner, ownerGeneration: h.epoch }),
  ownerScopedUserDataPath: () => 'unused-memory-receipts',
}));
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientSnapshot: () => ({ clientEpoch: h.epoch, userId: h.owner }),
  getDbClient: () => ({ queryOne: async () => null }),
}));
vi.mock('../../device-link/broadcast-tap', () => ({ tapWindowBroadcast: h.tap }));
vi.mock('../../localDb/provisionalSessions', () => ({ isProvisionalSession: () => false }));
vi.mock('../../git-context/prRefsStore.js', () => ({ recordPrRefsForImportedMessages: async () => {} }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({
  warn: vi.fn(),
  info: (message: string) => {
    if (message === 'session import job finished' || message === 'session import paused by admission change') h.settled();
  },
}) }));
vi.mock('../../maker-host/model-route-guard-live.js', () => ({
  resolveDefaultScheduleRoute: async () => null,
  resolveNewTaskDefaultModelRoute: async () => null,
}));
vi.mock('../../maker-host/newMakerDefaultsCache.js', () => ({
  getSelectedNewMakerRoute: () => null,
  getSelectedNewMakerPluginEngine: () => null,
  getRemoteNewMakerDefaults: () => ({}),
  getNewMakerModelTuning: () => ({}),
}));
vi.mock('../../maker-ipc/pluginEnginesIpc.js', () => ({
  listPluginEngineViews: () => [],
}));
vi.mock('../scan.js', () => ({
  resolveSourceSessions: async () => new Map(h.sources),
  invalidateImportScan: vi.fn(),
  scanImportSources: async () => ({
    candidates: [
      { key: 'claude:c1', source: 'claude', id: 'c1', title: 'Legacy Claude', cwd: null, groupKey: 'dialogue', groupName: '', groupPath: null, dialogue: true, updatedAt: 200, archived: false, sizeBytes: 10, missingDir: false, hidden: null, unsupportedVersion: null },
      { key: 'antigravity:a1', source: 'antigravity', id: 'a1', title: 'New Antigravity', cwd: null, groupKey: 'dialogue', groupName: '', groupPath: null, dialogue: true, updatedAt: 300, archived: false, sizeBytes: 10, missingDir: false, hidden: null, unsupportedVersion: null },
    ],
    hiddenCounts: { cindy: 0, temp: 0, internal: 0, imported: 0 },
    sources: [],
    sourceErrors: [],
    scannedAt: 1,
  }),
}));
vi.mock('../sources/index.js', () => ({ adapterFor: () => ({ label: 'Example', read: h.read, ...h.nativeAdapter }) }));
vi.mock('../handoff.js', () => ({ buildImportHandoffMarker: async () => undefined }));
vi.mock('../writer.js', () => ({
  runImportTx: async (args: {
    action: string;
    sessionId?: string;
    unhide?: boolean;
    mode?: string;
    session?: { workingDir: string | null; workspaceKind: string };
    record?: { originalCwd: string | null };
    sessionPatch?: { sdkSessionId: string | null; workingDir?: string };
  }) => {
    if (args.action === 'begin') h.begins.push({ session: args.session, record: args.record });
    if (args.action === 'commit') h.commits.push({ mode: args.mode, sessionPatch: args.sessionPatch });
    if (args.action === 'commit' && args.unhide && args.sessionId) h.visible.add(args.sessionId);
  },
  writeImportCards: async (args: { meta: { originalCwd: string | null } }) => {
    h.cards.push({ originalCwd: args.meta.originalCwd });
  },
  createMessageSink: () => ({
    written: 0, firstCreatedAt: 1, lastCreatedAt: 1,
    async push() { this.written++; },
    async flush() {},
  }),
}));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function source(id: string, project = false, archived = false): string {
  const key = `cursor:${id}`;
  h.sources.set(key, {
    source: 'cursor', sourceSessionId: id, title: id, cwd: project ? path.resolve('missing-project') : null,
    dialogue: !project, createdAt: 1, updatedAt: 2, archived, sizeBytes: 10, locator: id,
  });
  return key;
}

beforeEach(() => {
  h.owner = 'owner-a'; h.epoch++;
  h.sources.clear(); h.visible.clear();
  h.nativeAdapter = null; h.begins.length = 0; h.cards.length = 0; h.commits.length = 0;
  h.allocated.length = 0; h.removedDirs.length = 0; h.dirStats.clear(); h.nextIno = 1n;
  h.visibleAtNotification.length = 0;
  h.checkDirectory.mockReset().mockResolvedValue(false);
  h.send.mockReset(); h.tap.mockReset();
  h.read.mockReset().mockImplementation(async function* () {
    yield { key: 'one', role: 'user', content: 'hello', createdAt: 1 };
  });
  h.send.mockImplementation((channel: string, payload: { sessionId: string }) => {
    if (channel === 'local-db:sessions:created') h.visibleAtNotification.push({ sessionId: payload.sessionId, visible: [...h.visible] });
  });
});

function notifications() {
  return h.send.mock.calls.filter(([channel]) => channel === 'local-db:sessions:created');
}

describe('import completion notifications without an import page', () => {
  it('notifies once after a batch with ready and missing-directory tasks becomes visible', async () => {
    const done = deferred(); h.settled = done.resolve;
    const job = await startImport([source('ready'), source('needs-folder', true)]);
    await done.promise;
    expect(job.items.map((item) => item.status)).toEqual(['ready', 'action']);
    expect(job.items[1]?.issue).toBe('missing-dir');
    expect(h.visible.size).toBe(2);
    expect(notifications()).toHaveLength(1);
    expect(h.visibleAtNotification).toEqual([{ sessionId: notifications()[0]![1].sessionId, visible: [...h.visible] }]);
    expect(h.visible.has(h.visibleAtNotification[0]!.sessionId)).toBe(true);
    expect(h.tap.mock.calls).toEqual(notifications());
  });

  it('keeps manually imported history accessible when its directory cannot be confirmed', async () => {
    const done = deferred(); h.settled = done.resolve;
    h.checkDirectory.mockResolvedValue(null);
    const job = await startImport([source('unreachable', true)]);
    await done.promise;
    expect(job.items[0]).toMatchObject({ status: 'action', issue: 'directory-unconfirmed', messagesWritten: 1 });
    expect(h.visible.size).toBe(1);
  });

  it('still notifies for successful tasks when the rest of the batch is cancelled', async () => {
    const reading = deferred(); const release = deferred(); const ready = deferred(); const done = deferred();
    h.settled = done.resolve;
    const good = source('kept'); const slow = source('cancelled');
    h.read.mockImplementation(async function* (item) {
      if (item.sourceSessionId === 'cancelled') { reading.resolve(); await release.promise; }
      yield { key: 'one', role: 'user', content: 'hello', createdAt: 1 };
    });
    const off = onImportProgress((view) => { if (view.items.some((item) => item.status === 'ready')) ready.resolve(); });
    try {
      const job = await startImport([good, slow]);
      await Promise.all([reading.promise, ready.promise]);
      expect(notifications()).toHaveLength(0);
      cancelImport(job.requestId); release.resolve();
      await done.promise;
      expect(job.status).toBe('cancelled');
      expect(h.visible.size).toBe(1);
      expect(notifications()).toHaveLength(1);
      expect(h.tap.mock.calls).toEqual(notifications());
    } finally { off(); release.resolve(); }
  });

  it.each([false, true])('notifies only if a task became visible when another source fails (success=%s)', async (success) => {
    const done = deferred(); h.settled = done.resolve;
    h.read.mockImplementation(async function* (item) {
      if (item.sourceSessionId === 'broken') throw new Error('unreadable source');
      yield { key: 'one', role: 'user', content: 'hello', createdAt: 1 };
    });
    const keys = [source('broken')];
    if (success) keys.push(source('valid'));
    await startImport(keys); await done.promise;
    expect(notifications()).toHaveLength(success ? 1 : 0);
    expect(h.tap.mock.calls).toEqual(notifications());
  });

  it('does not send the previous account completion to a new account', async () => {
    const done = deferred(); h.settled = done.resolve;
    const off = onImportProgress((view: ImportJobView) => {
      if (view.items.some((item) => item.status === 'ready')) { h.owner = 'owner-b'; h.epoch++; }
    });
    try {
      await startImport([source('previous-owner')]); await done.promise;
      expect(h.visible.size).toBe(1);
      expect(notifications()).toHaveLength(0);
      expect(h.tap).not.toHaveBeenCalled();
    } finally { off(); }
  });

  it('sets includeArchived when a completed batch imports any archived source', async () => {
    const done = deferred(); h.settled = done.resolve;
    await startImport([source('active-one', false, false), source('archived-one', false, true)]);
    await done.promise;
    expect(notifications()).toHaveLength(1);
    expect(notifications()[0]![1]).toEqual({
      sessionId: expect.any(String),
      includeArchived: true,
    });
    expect(h.tap.mock.calls).toEqual(notifications());
  });

  it('imports the conversation alone when the native record stays with the task that already owns it', async () => {
    const done = deferred(); h.settled = done.resolve;
    h.nativeAdapter = { native: 'codex', materialize: vi.fn(async () => ({ sdkSessionId: 'shared-thread' })), verify: vi.fn(async () => ({ ok: true as const })) };
    const key = source('held-by-another-task');
    h.sources.set(key, { ...h.sources.get(key)!, conversationOnly: true });
    const job = await startImport([key, source('free-to-continue')]);
    await done.promise;
    expect(job.items.map((item) => [item.status, item.mode])).toEqual([['ready', 'handoff'], ['ready', 'native']]);
    expect(h.nativeAdapter.materialize).toHaveBeenCalledOnce();
    expect(h.nativeAdapter.verify).toHaveBeenCalledOnce();
    expect(h.commits).toEqual([
      { mode: 'handoff', sessionPatch: { sdkSessionId: null, workingDir: expect.stringContaining('/managed-dialogues/owner-a/') } },
      { mode: 'native', sessionPatch: { sdkSessionId: 'shared-thread', workingDir: expect.stringContaining('/managed-dialogues/owner-a/') } },
    ]);
  });

  it('allocates an isolated owner dialogue workspace for imported Cindy dialogues while keeping originalCwd as metadata', async () => {
    const done = deferred(); h.settled = done.resolve;
    const materializedCwds: Array<string | null> = [];
    const verifiedCwds: Array<string | null> = [];
    h.nativeAdapter = {
      native: 'codex',
      materialize: vi.fn(async (src: SourceSession) => {
        materializedCwds.push(src.cwd);
        return { sdkSessionId: 'mat-thread' };
      }),
      verify: vi.fn(async (_mat, src: SourceSession) => {
        verifiedCwds.push(src.cwd);
        return { ok: true as const };
      }),
    };
    const foreignDialogueDir = '/peer-edition/owners/other-user/dialogues/2026-12/chat-1';
    const foreignKey = 'pi:peer-dialogue';
    h.sources.set(foreignKey, {
      source: 'pi', sourceSessionId: 'peer-dialogue', title: 'Peer chat', cwd: foreignDialogueDir,
      dialogue: true, createdAt: 1, updatedAt: 2, archived: false, sizeBytes: 10, locator: 'peer-dialogue',
    });
    const blankCwdKey = 'claude:blank-cwd';
    h.sources.set(blankCwdKey, {
      source: 'claude', sourceSessionId: 'blank-cwd', title: 'Blank cwd', cwd: '   ',
      dialogue: false, createdAt: 1, updatedAt: 2, archived: false, sizeBytes: 10, locator: 'blank-cwd',
    });
    const job = await startImport([foreignKey, blankCwdKey]);
    await done.promise;

    expect(job.items.map((item) => item.status)).toEqual(['ready', 'ready']);
    expect(h.allocated).toHaveLength(2);
    const foreignAlloc = h.allocated[0]!.dir;
    const blankAlloc = h.allocated[1]!.dir;
    expect(foreignAlloc).toContain('/managed-dialogues/owner-a/');
    expect(foreignAlloc).not.toBe(foreignDialogueDir);
    expect(h.begins[0]).toMatchObject({
      session: { workingDir: foreignAlloc, workspaceKind: 'dialogue' },
      record: { originalCwd: foreignDialogueDir },
    });
    expect(h.begins[1]).toMatchObject({
      session: { workingDir: blankAlloc, workspaceKind: 'dialogue' },
      record: { originalCwd: '   ' },
    });
    expect(materializedCwds).toEqual([foreignAlloc, blankAlloc]);
    expect(verifiedCwds).toEqual([foreignAlloc, blankAlloc]);
    expect(h.cards).toEqual([{ originalCwd: foreignDialogueDir }, { originalCwd: '   ' }]);
    expect(h.removedDirs).toEqual([]);
  });

  it('removes a newly created empty dialogue directory only when its filesystem identity still matches', async () => {
    const done = deferred(); h.settled = done.resolve;
    h.read.mockImplementation(async function* () {
      throw new Error('broken stream');
    });
    const job = await startImport([source('fails-empty')]);
    await done.promise;
    expect(job.items[0]?.status).toBe('failed');
    expect(h.allocated).toHaveLength(1);
    expect(h.removedDirs).toEqual([h.allocated[0]!.dir]);

    h.allocated.length = 0;
    h.removedDirs.length = 0;
    const doneReplaced = deferred(); h.settled = doneReplaced.resolve;
    h.read.mockImplementation(async function* () {
      const created = h.allocated[0]!.dir;
      h.dirStats.set(created, { dev: 7n, ino: 9999n, isDirectory: () => true });
      throw new Error('broken stream after replace');
    });
    await startImport([source('fails-replaced')]);
    await doneReplaced.promise;
    expect(h.removedDirs).toEqual([]);
  });

  it('allocates distinct workspace leaves for different owners importing the same dialogue source', async () => {
    const doneA = deferred(); h.settled = doneA.resolve;
    await startImport([source('shared-source')]);
    await doneA.promise;
    const leafA = h.allocated[0]!.sessionId;

    h.owner = 'owner-b';
    h.epoch++;
    const doneB = deferred(); h.settled = doneB.resolve;
    await startImport([source('shared-source')]);
    await doneB.promise;
    const leafB = h.allocated[1]!.sessionId;

    expect(leafA).not.toBe(leafB);
  });

  it('routes preferred ACP plugin engines for Antigravity, DeepSeek, and selected local plugin engine', () => {
    const agyView = {
      ghostId: 'cindy-antigravity-acp',
      harnessId: 'antigravity',
      providerId: 'plugin-engine:antigravity',
      name: 'Antigravity',
      suspended: false,
      availability: { state: 'ready' },
      defaultModelAllowed: true,
      models: [{ id: 'gemini-3-pro', label: 'Gemini 3 Pro', defaultEffort: 'high' }],
    } as unknown as PluginEngineView;
    const dshView = {
      ghostId: 'cindy-deepseek-acp',
      harnessId: 'dsh',
      providerId: 'plugin-engine:dsh',
      name: 'DeepSeek Harness',
      suspended: false,
      availability: { state: 'ready' },
      defaultModelAllowed: true,
      models: [{ id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' }],
    } as unknown as PluginEngineView;
    const disabledView = { ...agyView, providerId: 'plugin-engine:disabled', suspended: true } as unknown as PluginEngineView;

    expect(pickPluginEngineRoute('antigravity', undefined, [disabledView, agyView, dshView])).toMatchObject({
      agentKind: 'acp',
      providerId: 'plugin-engine:antigravity',
      harnessLabel: 'Antigravity',
    });
    expect(pickPluginEngineRoute('deepseek', undefined, [agyView, dshView])).toMatchObject({
      agentKind: 'acp',
      providerId: 'plugin-engine:dsh',
      harnessLabel: 'DeepSeek Harness',
    });
    expect(pickPluginEngineRoute(undefined, { providerId: 'plugin-engine:antigravity', modelId: 'gemini-3-pro', effort: 'high' }, [agyView])).toMatchObject({
      agentKind: 'acp',
      providerId: 'plugin-engine:antigravity',
      model: 'gemini-3-pro',
      effort: 'high',
    });
    expect(pickPluginEngineRoute(undefined, { providerId: 'plugin-engine:antigravity', modelId: 'gemini-3-pro', deviceId: 'remote-mac' }, [agyView])).toBeNull();
  });

  it('gates extended session-import sources behind session-import-sources-v2 for legacy mobile compatibility', async () => {
    const provider = createSessionImportRemoteProvider();
    const legacy = await provider.get!({} as never, {
      ref: { collectionId: SESSION_IMPORT_COLLECTION, kind: 'import', id: 'scan' },
      client: { protocolVersion: 1, primitives: [SESSION_IMPORT_PRIMITIVE], locale: 'en' },
    });
    const legacyData = legacy.blocks![0]!.data as { candidates: Array<{ source: string }> };
    expect(legacyData.candidates.map((c) => c.source)).toEqual(['claude']);

    const modern = await provider.get!({} as never, {
      ref: { collectionId: SESSION_IMPORT_COLLECTION, kind: 'import', id: 'scan' },
      client: { protocolVersion: 1, primitives: [SESSION_IMPORT_PRIMITIVE, SESSION_IMPORT_EXTENDED_SOURCES_PRIMITIVE], locale: 'en' },
    });
    const modernData = modern.blocks![0]!.data as { candidates: Array<{ source: string }> };
    expect(modernData.candidates.map((c) => c.source)).toEqual(['antigravity', 'claude']);
  });
});
