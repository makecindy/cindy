vi.mock('../../mcp-integrations/moveSession', () => ({ moveSessionProjectFromHost: vi.fn() }));
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import Database from 'better-sqlite3';
import syncFs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { prepareMoveContinuation } from '../arrivalDispatchCore';
import { agentNetMediaDestination } from '../../device-link/agentNetMediaRouting';
import {
  parseAttachmentOssRef,
  TASK_MIGRATION_ESTIMATE_TIMEOUT_MS,
  TASK_MIGRATION_LOCAL_CHANNEL,
  TASK_MIGRATION_MAX_FILES,
  TASK_MIGRATION_MAX_TRANSCRIPTS,
} from '@cindy/device-link';

import type { ProviderView } from '@cindy/model-providers';
import type { ShareImportDraftPrefs } from '../../session-share/sessionShareImportCore';

const state = vi.hoisted(() => ({
  root: '',
  context: null as unknown as AsyncLocalStorage<{ device: string; peer?: string }>,
  dbs: new Map<string, { query: ReturnType<typeof vi.fn>; queryOne: ReturnType<typeof vi.fn> }>(),
  rows: new Map<string, Map<string, Record<string, unknown>>>(),
  files: new Map<string, string>(),
  uploadDestinations: [] as Array<string | undefined>,
  peerUploadAttempts: [] as Array<[unknown, unknown]>,
  peerPartLimit: null as number | null,
  uploadSizes: [] as number[],
  uploadedBytes: new Map<string, Buffer>(),
  imports: vi.fn(),
  created: vi.fn(),
  snapshot: vi.fn(),
  close: vi.fn(),
  remove: vi.fn(),
  boundaryBusy: false,
  drain: vi.fn(),
  exported: vi.fn(),
  uploadedProgress: vi.fn(),
  stallUpload: undefined as undefined | (() => void),
  stallPartLimitProbe: undefined as undefined | (() => void),
  loseReply: '' as string,
  refuseReceive: 0,
  importsFail: false,
  afterImport: undefined as (() => void) | undefined,
  revoked: false,
  importRejects: null as string | null,
  siblingRunning: false,
  noSpace: false,
  noSpaceTimes: 0,
  queueQuietMs: 60_000,
  missingTranscript: false,
  sentAsText: false,
  arrivalNote: undefined as string | undefined,
  packedFiles: vi.fn(),
  restoresFail: false,
  exportMedia: { mediaMissing: 0, mediaDropped: 0 },
  sharingLatest: [] as Array<{
    shared_task_id: string;
    session_id: string;
    terminal: number;
    snapshot: null;
  }>,
  workers: [] as string[],
  estimateLimits: [] as number[],
  timeoutAction: '' as string,
  offlineError: null as Error | null,
  exclusions: [] as string[],
  skipped: [] as Array<{ path: string; code: string }>,
  migrationWarn: vi.fn(),
  transcript: '' as string,
  transcriptCount: 1,
  exportOversize: null as null | {
    totalBytes: number;
    limitBytes: number;
    transcriptBytes: number;
    transcriptFileBytes?: number[];
  },
  oldTarget: false,
  copyOnlyTarget: false,
  oldTargetNoAcp: false,
  noAnyModelTarget: false,
  noPartialMoveTarget: false,
  providers: new Map<string, ProviderView[]>(),
  deviceReads: [] as string[],
  unreadableDevice: '' as string,
  fallbackModel: { model: 'target-model', providerId: 'target-provider' } as null | { model: string; providerId: string },
  onlyEngine: null as null | string,
  importPrefs: new Map<string, ShareImportDraftPrefs | undefined>(),
  acpHarnesses: new Map<
    string,
    Array<{ key: string; availability: { state: 'available' | 'unavailable' | 'unknown' } }>
  >(),
  importedTranscripts: [] as Array<{ path: string; content: string }>,
  recentProjects: [] as string[],
  archiveDownloadFails: false,
  archiveDownloadGate: undefined as (() => Promise<void>) | undefined,
  lastReceive: null as unknown,
  oldCancelTarget: false,
  gitMove: false,
  gitMoveSnapshot: vi.fn(),
  gitMoveRepository: null as null | { root: string; remote: string },
  cloneUnavailable: false,
  overlayFails: false,
  noGitMoveTarget: false,
  worktrees: new Map<string, { path: string; baseRepo: string; branch: string }>(),
  createdWorktree: vi.fn(),
  removedWorktree: vi.fn(),
  deletedBranch: vi.fn(),
}));
vi.mock('../../logger', async (original) => {
  const actual = await original<typeof import('../../logger')>();
  return {
    ...actual,
    createLogger: (scope: string) =>
      scope === 'task-migration'
        ? { ...actual.createLogger(scope), warn: state.migrationWarn }
        : actual.createLogger(scope),
  };
});
vi.mock('../../localDb/ipc/sessionCreatedBroadcast', () => ({
  emitSessionCreated: (id: string, opts?: unknown) => state.created(id, opts),
}));
vi.mock('electron', () => ({ app: { getPath: () => state.root }, ipcMain: { handle: vi.fn() } }));
vi.mock('../../dialogue-workspace-settings', () => ({
  readDialogueWorkspaceSettings: () => ({
    directory: path.join(state.root, 'dialogues'),
    isCustomized: false,
  }),
}));
vi.mock('../../localDb/ipc/recentWorkdirs', () => ({
  upsertRecentWorkdir: (dir: string) => state.recentProjects.push(dir),
}));
vi.mock('../resources', async (original) => {
  const actual = await original<typeof import('../resources')>();
  return {
    ...actual,
    assertDiskCapacity: async (allocations: Parameters<typeof actual.assertDiskCapacity>[0]) => {
      if (state.noSpace && device() === 'B') throw new Error('MIGRATION_NO_SPACE');
      if (state.noSpaceTimes > 0 && device() === 'B') {
        state.noSpaceTimes--;
        throw new Error('MIGRATION_NO_SPACE');
      }
      return actual.assertDiskCapacity(allocations);
    },
  };
});
function device() {
  return state.context.getStore()?.device ?? 'A';
}
function packagedFidelity() {
  const rows = state.rows.get('A');
  const members = ['fork', ...state.workers]
    .map((id) => rows?.get(id))
    .filter((row): row is Record<string, unknown> => Boolean(row));
  const withTranscript = members.filter(
    (row) => row.agentKind !== 'acp' && !row.agentDeviceId && !state.sentAsText,
  );
  if (withTranscript.length === members.length) return 'full';
  return withTranscript.length ? 'partial' : 'db-only';
}
vi.mock('../../appSessionState', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => path.join(state.root, device(), ...parts),
  activeOwnerScopeKey: () => `${device()}:owner`,
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../ownerContext', () => ({
  ownerScopedPath: (...parts: string[]) => path.join(state.root, device(), ...parts),
  activeDataOwnerId: () => `${device()}:owner`,
  ownerGeneration: () => 1,
}));
vi.mock('../../localDb/client/current', () => ({
  getDbClient: () => state.dbs.get(device()),
  tryGetDbClient: () => state.dbs.get(device()),
}));
vi.mock('../../localDb/sessionRouteLock', () => ({
  withSessionRouteLock: (_id: string, fn: () => unknown) => fn(),
  withSessionRouteLocks: (_ids: string[], fn: () => unknown) => fn(),
}));
vi.mock('../../localDb/orcaTeamStore', () => ({
  getActiveTeamByLead: async () => ({ id: 'team' }),
}));
vi.mock('../../device-link/invoke-context', () => ({
  runOutsideDeviceLinkInvokeContext: (fn: () => unknown) =>
    state.context.run({ device: device() }, fn),
  getDeviceLinkInvokeContext: () => {
    const peer = state.context.getStore()?.peer;
    return peer ? { controllerDeviceId: peer } : null;
  },
}));
vi.mock('../../device-link/settings-store.desktop', () => ({
  readDeviceLinkSettings: () => ({ remoteControlEnabled: true, revokedControllers: state.revoked ? ['A'] : [] }),
}));
vi.mock('../../device-link', () => ({
  getSelfDeviceId: device,
  remoteInvoke: async (
    target: string,
    _channel: string,
    args: Array<{ action: string }>,
    opts?: { preSend(): void },
  ) => {
    opts?.preSend();
    if (state.offlineError) throw state.offlineError;
    if (state.oldCancelTarget && args[0].action === 'cancel-receive')
      return { ok: false, error: { code: 'IPC_ERROR', message: 'MIGRATION_INVALID_REQUEST' } };
    if (state.timeoutAction === args[0].action) {
      const { DeviceLinkError } = await import('@cindy/device-link');
      throw new DeviceLinkError('INVOKE_TIMEOUT', 'no invoke-result within 180000ms');
    }
    const peer = device();
    if (args[0].action === 'receive') {
      state.lastReceive = args[0];
      if (state.refuseReceive > 0) {
        state.refuseReceive--;
        return { ok: false, error: { code: 'IPC_ERROR', message: 'download interrupted' } };
      }
    }
    const result = await state.context.run({ device: target, peer }, () =>
      requestTaskMigration(args[0]),
    );
    if (state.oldTarget && args[0].action === 'caps') delete result.externalTranscripts;
    if (state.copyOnlyTarget && args[0].action === 'caps') delete result.taskMove;
    if (state.noGitMoveTarget && args[0].action === 'caps') delete result.gitMove;
    if (state.noAnyModelTarget && args[0].action === 'caps') {
      delete result.anyModel;
      delete result.partialMove;
    }
    if (state.noPartialMoveTarget && args[0].action === 'caps') delete result.partialMove;
    if (state.oldTargetNoAcp && args[0].action === 'caps' && Array.isArray(result.agents)) {
      result.agents = result.agents.filter((a) => a !== 'acp');
      delete result.acpProviders;
    }
    if (state.loseReply === args[0].action) {
      state.loseReply = '';
      throw new Error('connection lost after commit');
    }
    return { ok: true, result };
  },
  remoteBackgroundInvoke: async (
    target: string,
    _channel: string,
    _args: unknown[],
    opts?: { preSend?(): void },
  ) => {
    opts?.preSend?.();
    expect(state.context.getStore()?.peer).toBeUndefined();
    state.deviceReads.push(target);
    if (state.unreadableDevice === target) throw new Error('device went offline');
    return { ok: true, result: { providers: state.providers.get(target) ?? [] } };
  },
}));
vi.mock('../../remote-agent/controller/deviceCatalog.desktop', () => ({
  readRemotePluginEngines: async (target: string, opts: { preSend(): void }) => {
    opts.preSend();
    state.deviceReads.push(target);
    return (state.acpHarnesses.get(target) ?? []).map((engine) => ({
      ...engine,
      name: engine.key,
      models: [{ id: 'plugin-model', label: 'Plugin model' }],
      permissionModes: [{ id: 'ask' }, { id: 'acceptEdits' }],
      defaultPermissionMode: 'ask',
    }));
  },
}));
vi.mock('../../device-link/filePeer', () => ({ tryUploadPeerAttachment: async (...args: unknown[]) => {
  state.peerUploadAttempts.push([args[0], args[6]]);
  return null;
}, taskCopyPeerPartLimit: async (_device: string, _invoke: unknown, signal?: AbortSignal) => {
  if (state.stallPartLimitProbe) {
    state.stallPartLimitProbe();
    await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }));
    return null;
  }
  return state.peerPartLimit;
} }));
vi.mock('../../device-link/mediaTransfer.desktop', () => ({
  MAX_MEDIA_BYTES: 2 * 1024 ** 3,
  removeRemote: (key: string) => state.remove(key),
  uploadLocalFile: async (
    file: string,
    opts: { onProgress?: (bytes: number) => void; signal?: AbortSignal },
  ) => {
    state.uploadDestinations.push(agentNetMediaDestination());
    if (state.stallUpload) {
      state.stallUpload();
      await new Promise((_, reject) =>
        opts.signal?.addEventListener('abort', () => reject(new Error('UPLOAD_CANCELLED'))),
      );
    }
    const bytes = await fs.readFile(file),
      key = `migration/${state.files.size}`;
    opts.onProgress?.(bytes.length);
    await state.uploadedProgress(bytes.length);
    state.files.set(key, file);
    state.uploadedBytes.set(key, bytes);
    state.uploadSizes.push(bytes.length);
    return { key, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  },
}));
vi.mock('../../device-link/remoteAttachment', () => ({
  parseRemoteAttachmentRef: (ref: string) => parseAttachmentOssRef(ref),
  materializeRemoteAttachment: async (ref: { ossKey: string }, destination: string) => {
    if (destination.endsWith('.tar.gz.enc')) await state.archiveDownloadGate?.();
    if (state.archiveDownloadFails && destination.endsWith('.tar.gz.enc')) {
      state.archiveDownloadFails = false;
      throw new Error('download interrupted');
    }
    await fs.writeFile(destination, state.uploadedBytes.get(ref.ossKey)!);
  },
}));
vi.mock('../moveRetryCore', async (original) => ({
  ...(await original<typeof import('../moveRetryCore')>()),
  MOVE_RETRY_DELAYS_MS: [1, 1, 1],
  get QUEUE_QUIET_MS() {
    return state.queueQuietMs;
  },
}));
vi.mock('../../security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent() {} }));
vi.mock('../../cindy-media/refCompensationJournal.desktop', () => ({
  captureMediaRefCompensationScope: () => ({}),
}));
vi.mock('../../im/binding', () => ({ bindingStore: { findByTarget: () => null } }));
vi.mock('../../maker-host', () => ({
  getMakerIfReady: () => ({
    getSession: () => null,
    closeSession: state.close,
    getCapabilities: () => ({ availableModels: [] }),
    listActiveSessions: () =>
      state.siblingRunning ? [{ id: 'sibling', isTurnRunning: () => true }] : [],
  }),
}));
vi.mock('../../maker-host/createDesktopProviderService', () => ({
  getDesktopProviderService: () => ({ listProviders: async () => state.providers.get(device()) ?? [] }),
}));
vi.mock('../../maker-host/model-route-guard', async (original) => ({
  ...(await original<typeof import('../../maker-host/model-route-guard')>()),
  pickEnabledFallbackModel: (_views: unknown, agent: string) =>
    state.onlyEngine && agent !== state.onlyEngine ? null : state.fallbackModel,
}));
vi.mock('../../cindy-brain/pluginHarnesses', () => ({
  getPluginHarnessRegistry: () => ({
    list: () => state.acpHarnesses.get(device()) ?? [],
  }),
}));
vi.mock('../../worktree/resourceLock', async (original) => ({
  ...(await original<typeof import('../../worktree/resourceLock')>()),
  withWorktreeResourceLock: (_cwd: string, fn: () => unknown) => fn(),
  withWorktreeResourceLocks: (_cwds: string[], fn: () => unknown) => fn(),
}));
vi.mock('../../session-share/sessionShareExport', () => ({
  exportSessionShare: async (opts: {
    targetPath: string;
    externalTranscripts?: { dir: string; minBytes: number };
    partialHistory?: { textOnly: ReadonlySet<string> };
  }) => {
    state.exported(opts);
    state.sentAsText = opts.partialHistory?.textOnly.has('fork') === true;
    if (state.exportOversize) return { status: 'oversize', mediaBytes: 0, ...state.exportOversize };
    await fs.writeFile(opts.targetPath, 'conversation');
    const external = opts.externalTranscripts;
    const staged =
      external && state.transcript
        ? Array.from({ length: state.transcriptCount }, (_, index) => ({
            path: index
              ? `transcripts/codex/rollout-${index}.jsonl`
              : 'transcripts/codex/rollout.jsonl',
            file: `transcript-${index}-0a1b2c3d.jsonl`,
            bytes: Buffer.byteLength(state.transcript),
            sha256: createHash('sha256').update(state.transcript).digest('hex'),
          }))
        : [];
    for (const transcript of staged)
      await fs.writeFile(path.join(external!.dir, transcript.file), state.transcript);
    return {
      status: 'ok',
      fidelity: packagedFidelity(),
      missingTranscripts: [],
      ...(state.missingTranscript && !state.sentAsText ? { membersWithoutTranscript: ['fork'] } : {}),
      ...state.exportMedia,
      ...(external ? { externalTranscripts: staged } : {}),
    };
  },
}));
vi.mock('../../session-share/sessionShareImport', () => ({
  inspectShareFile: async () => {
    const sourceRow = state.rows.get('A')?.get('fork');
    const workerRows = state.workers
      .map((id) => state.rows.get('A')?.get(id))
      .filter((row): row is Record<string, unknown> => Boolean(row));
    const agentKind = (sourceRow?.agentKind as 'cc' | 'codex' | 'pi' | 'acp') ?? 'cc';
    const acpWorkers = workerRows.filter((row) => row.agentKind === 'acp');
    const hasAcpWorker = acpWorkers.length > 0;
    return {
      draftId: 'draft',
      encrypted: false,
      preview: {
        fidelity: packagedFidelity(),
        orcaWorkerCount: state.workers.length,
        agentKind,
        ...(agentKind === 'acp'
          ? { providerId: (sourceRow?.providerId as string | null) ?? null }
          : {}),
        ...(hasAcpWorker
          ? {
              hasAcpWorker: true,
              acpWorkerProviderIds: acpWorkers.map(
                (row) => (row.providerId as string | null) ?? null,
              ),
            }
          : {}),
      },
    };
  },
  cancelShareDraft() {},
  commitShareImport: async (
    opts: { draftPrefs?: ShareImportDraftPrefs },
    scope: {
      migration: {
        memberPrefs?: ReadonlyMap<string, ShareImportDraftPrefs>;
        sessionId: string;
        workingDir: string;
        workers?: Array<{ sessionId: string; sourceSessionId: string; workingDir: string }>;
        externalTranscripts?: ReadonlyMap<string, string>;
        arrivalNote?: string;
        worktreePath?: string;
        beforeCommit?: () => void;
      };
    },
  ) => {
    state.imports();
    state.arrivalNote = scope.migration.arrivalNote;
    state.importPrefs = new Map([[scope.migration.sessionId, opts.draftPrefs], ...(scope.migration.memberPrefs ?? [])]);
    scope.migration.beforeCommit?.();
    if (state.importRejects) {
      const code = state.importRejects;
      state.importRejects = null;
      throw Object.assign(new Error('import stopped'), { code });
    }
    for (const [transcriptPath, file] of scope.migration.externalTranscripts ?? [])
      state.importedTranscripts.push({
        path: transcriptPath,
        content: await fs.readFile(file, 'utf8'),
      });
    const sourceRow = state.rows.get('A')?.get('fork');
    const agentKind = (sourceRow?.agentKind as 'cc' | 'codex' | 'pi' | 'acp') ?? 'cc';
    const { sessionId, workingDir } = scope.migration;
    state.rows.get(device())!.set(sessionId, {
      id: sessionId,
      workingDir,
      worktreePath: scope.migration.worktreePath ?? null,
      remoteHostId: null,
      status: 'active',
      source: 'shared',
      agentKind,
      providerId: (sourceRow?.providerId as string | null) ?? null,
      orcaRole: null,
    });
    for (const worker of scope.migration.workers ?? []) {
      const sourceWorker = state.rows.get('A')?.get(worker.sourceSessionId);
      state.rows.get(device())!.set(worker.sessionId, {
        id: worker.sessionId,
        workingDir: worker.workingDir,
        remoteHostId: null,
        status: 'active',
        source: 'shared',
        agentKind: (sourceWorker?.agentKind as string) ?? 'cc',
        providerId: (sourceWorker?.providerId as string | null) ?? null,
        orcaRole: 'worker',
      });
    }
    state.afterImport?.();
    if (state.importsFail) {
      state.importsFail = false;
      throw new Error('DB committed but acknowledgement lost');
    }
    return { fidelity: packagedFidelity() };
  },
}));
vi.mock('../workspace', async (original) => ({
  isExcludedFromWorkspace: (await original<typeof import('../workspace')>())
    .isExcludedFromWorkspace,
  MigrationPathError: (await original<typeof import('../workspace')>()).MigrationPathError,
  managedWorktreeExclusions: async () => state.exclusions,
  estimateWorkspace: async (_root: string, check: () => void, maxFiles: number) => {
    state.estimateLimits.push(maxFiles);
    check();
    return { fileCount: 1, bytes: 8 };
  },
  snapshotWorkspace: async (source: string, directory: string) => {
    state.snapshot();
    await fs.mkdir(directory, { recursive: true });
    await fs.copyFile(path.join(source, 'draft'), path.join(directory, 'a.tar.gz.enc'));
    return {
      unpackedBytes: 8,
      archive: { file: 'a.tar.gz.enc', files: {} },
      skipped: state.skipped,
    };
  },
  packWorkspace: async (source: string, directory: string, _id: string, exclude: string[]) => {
    const draft = await fs.readFile(path.join(source, 'draft')).catch(() => null);
    state.packedFiles(exclude, draft !== null);
    await fs.writeFile(path.join(directory, 'a.tar.gz.enc'), draft ?? 'no files');
    return { unpackedBytes: draft?.length ?? 0, archive: { file: 'a.tar.gz.enc', files: {} }, skipped: [] };
  },
  restoreWorkspace: async (_manifest: unknown, directory: string, target: string) => {
    if ((await fs.readFile(path.join(directory, 'a.tar.gz.enc'), 'utf8')) === 'no files') return;
    await fs.copyFile(path.join(directory, 'a.tar.gz.enc'), path.join(target, 'draft'));
    if (state.restoresFail) throw new Error('restore interrupted');
  },
}));
vi.mock('../gitMove', () => ({
  assertGitMove() {},
  sourceRemote: async () => null,
  estimateGitMove: async () => (state.gitMove ? { fileCount: 2, bytes: 5, commits: 1 } : null),
  snapshotGitMove: async (source: string, directory: string) => {
    state.gitMoveSnapshot();
    if (!state.gitMove) return null;
    await fs.mkdir(directory, { recursive: true });
    await fs.copyFile(path.join(source, 'draft'), path.join(directory, 'a.tar.gz.enc'));
    await fs.writeFile(path.join(directory, 'repository.bundle'), 'local commits');
    return {
      unpackedBytes: 8,
      archive: { file: 'a.tar.gz.enc', files: {} },
      git: { head: 'head', headRef: 'refs/heads/cindy/fix-login', indexTree: 'index', ref: 'ref' },
      gitMove: {
        url: 'https://git.example.test/app.git',
        prerequisites: [],
        tree: 'tree',
        upstream: 'cindy/fix-login',
      },
      skipped: [],
    };
  },
  findMoveRepository: async () => state.gitMoveRepository,
  deleteMoveBranch: async (root: string, branch: string) => state.deletedBranch(root, branch),
  restoreIntoRepository: async (
    _snapshot: unknown,
    directory: string,
    repository: { root: string },
    create: (base: string, name: string, head: string) => Promise<{ path: string; branch: string }>,
  ) => {
    const worktree = await create(repository.root, 'fix-login-2', 'head');
    await fs.copyFile(path.join(directory, 'a.tar.gz.enc'), path.join(worktree.path, 'draft'));
    if (state.overlayFails) {
      state.overlayFails = false;
      throw new Error('overlay interrupted');
    }
    return worktree;
  },
  restoreByCloning: async (_snapshot: unknown, directory: string, target: string) => {
    if (state.cloneUnavailable) throw new Error('MIGRATION_REPOSITORY_UNAVAILABLE');
    await fs.copyFile(path.join(directory, 'a.tar.gz.enc'), path.join(target, 'draft'));
  },
}));
vi.mock('../../worktree/WorktreeManager', () => ({
  createWorktree: async (request: { sessionId: string; baseRepo: string; name: string }) => {
    state.createdWorktree(request);
    const dir = path.join(request.baseRepo, '.cindy-worktrees', request.name);
    await fs.mkdir(dir, { recursive: true });
    const meta = { path: dir, baseRepo: request.baseRepo, branch: `cindy/${request.name}` };
    state.worktrees.set(request.sessionId, meta);
    return { ok: true, meta };
  },
  getForSession: (id: string) => state.worktrees.get(id) ?? null,
  removeWorktreeForSession: async (id: string, options: { canRemove(): Promise<boolean> }) => {
    const allowed = await options.canRemove();
    state.removedWorktree(id, allowed);
    if (allowed) {
      await fs.rm(state.worktrees.get(id)!.path, { recursive: true, force: true });
      state.worktrees.delete(id);
    }
  },
}));
import {
  recoverTaskMoveArrivals,
  requestTaskMigration,
  registerTaskMigrationIpc,
  setTaskMoveHost,
  type TaskMoveHost,
} from '../service';
import { assertTaskAcceptsInput, readTaskMoveState } from '../moveFence';
import { moveSessionProjectFromHost } from '../../mcp-integrations/moveSession';
import { migrationScope } from '../journal';
import { withCrossProcessLock } from '../../device-link/crossProcessLock';

async function settled(sessionId = 'fork') {
  await vi.waitFor(
    async () => {
      const status = await requestTaskMigration({ action: 'status', sessionId });
      expect(status.running).not.toBe(true);
    },
    { timeout: process.platform === 'win32' ? 60_000 : 5_000 },
  );
  return requestTaskMigration({ action: 'status', sessionId });
}
describe('resumable cross-computer copy', () => {
  beforeEach(async () => {
    registerTaskMigrationIpc(
      (id, dir, authority) => moveSessionProjectFromHost(() => false, id, dir, authority),
      { isBusy: () => state.boundaryBusy, drain: state.drain },
    );
    state.boundaryBusy = false;
    state.drain.mockReset();
    state.exported.mockClear();
    state.uploadedProgress.mockReset();
    state.stallUpload = undefined;
    state.stallPartLimitProbe = undefined;
    state.root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-migration-service-')),
    );
    state.context = new AsyncLocalStorage();
    state.rows.clear();
    state.dbs.clear();
    state.files.clear();
    state.uploadDestinations = [];
    state.peerUploadAttempts = [];
    state.peerPartLimit = null;
    state.uploadSizes = [];
    state.uploadedBytes.clear();
    state.imports.mockClear();
    state.created.mockReset();
    state.snapshot.mockClear();
    state.skipped = [];
    state.close.mockClear();
    state.remove.mockReset();
    state.loseReply = '';
    state.refuseReceive = 0;
    state.importsFail = false;
    state.afterImport = undefined;
    state.revoked = false;
    state.importRejects = null;
    state.siblingRunning = false;
    state.noSpace = false;
    state.noSpaceTimes = 0;
    state.queueQuietMs = 60_000;
    state.missingTranscript = false;
    state.sentAsText = false;
    state.arrivalNote = undefined;
    state.packedFiles.mockClear();
    state.restoresFail = false;
    state.exportMedia = { mediaMissing: 0, mediaDropped: 0 };
    state.sharingLatest = [];
    state.workers = [];
    state.estimateLimits = [];
    state.oldTargetNoAcp = false;
    state.noAnyModelTarget = false;
    state.noPartialMoveTarget = false;
    state.providers.clear();
    state.deviceReads = [];
    state.unreadableDevice = '';
    state.fallbackModel = { model: 'target-model', providerId: 'target-provider' };
    state.importPrefs.clear();
    state.onlyEngine = null;
    state.acpHarnesses.clear();
    state.timeoutAction = '';
    state.offlineError = null;
    state.exclusions = [];
    state.transcript = '';
    state.transcriptCount = 1;
    state.exportOversize = null;
    state.oldTarget = false;
    state.copyOnlyTarget = false;
    state.importedTranscripts = [];
    state.recentProjects = [];
    state.archiveDownloadFails = false;
    state.archiveDownloadGate = undefined;
    state.lastReceive = null;
    state.oldCancelTarget = false;
    state.gitMove = false;
    state.gitMoveSnapshot.mockClear();
    state.gitMoveRepository = null;
    state.cloneUnavailable = false;
    state.overlayFails = false;
    state.noGitMoveTarget = false;
    state.worktrees.clear();
    state.createdWorktree.mockClear();
    state.removedWorktree.mockClear();
    state.deletedBranch.mockClear();
    state.migrationWarn.mockClear();
    const cwd = path.join(state.root, 'shared');
    await fs.mkdir(cwd);
    await fs.writeFile(path.join(cwd, 'draft'), 'original');
    for (const d of ['A', 'B', 'C']) {
      const rows = new Map<string, Record<string, unknown>>();
      state.rows.set(d, rows);
      state.dbs.set(d, {
        query: vi.fn(async (sql: string) =>
          sql.includes('shared_task_events')
            ? state.sharingLatest
            : sql.includes('FROM orca_workers')
              ? state.workers.map((sessionId) => ({ sessionId }))
              : [],
        ),
        queryOne: vi.fn(async (sql: string, args: string[]) =>
          sql.includes(' AS n') ? { n: 0 } : (rows.get(args[0]) ?? null),
        ),
      });
    }
    for (const id of ['fork', 'sibling'])
      state.rows.get('A')!.set(id, {
        id,
        workingDir: cwd,
        remoteHostId: null,
        status: 'active',
        source: 'desktop',
        agentKind: 'cc',
        orcaRole: null,
      });
  });
  afterEach(async () => {
    for (const [device, rows] of state.rows) {
      await state.context.run({ device }, async () => {
        for (const id of rows.keys()) await settled(id);
      });
    }
    await fs.rm(state.root, { recursive: true, force: true });
  });
  const start = () =>
    requestTaskMigration({ action: 'start', sessionId: 'fork', targetDeviceId: 'B' });

  async function team() {
    const rows = state.rows.get('A')!;
    rows.get('fork')!.orcaRole = 'lead';
    const separate = path.join(state.root, 'worker-project');
    await fs.mkdir(separate);
    await fs.writeFile(path.join(separate, 'draft'), 'worker files');
    state.workers = ['shared-worker', 'separate-worker'];
    for (const id of state.workers)
      rows.set(id, {
        ...rows.get('fork'),
        id,
        orcaRole: 'worker',
        workingDir: id === 'shared-worker' ? rows.get('fork')!.workingDir : separate,
      });
    return separate;
  }

  it('binds every outbound fallback upload to the migration destination', async () => {
    await start();
    expect((await settled()).stage).toBe('complete');
    expect(state.peerUploadAttempts.length).toBe(state.uploadDestinations.length);
    expect(new Set(state.peerUploadAttempts.map(([device, purpose]) => `${device}:${purpose}`))).toEqual(new Set(['B:task-copy']));
    expect(state.uploadDestinations.length).toBeGreaterThan(0);
    expect(new Set(state.uploadDestinations)).toEqual(new Set(['B']));
    expect(agentNetMediaDestination()).toBeUndefined();
  });

  it('splits every file to the task attachment limit a Host target advertises and still completes', async () => {
    state.peerPartLimit = 64;
    await start();
    expect((await settled()).stage).toBe('complete');
    expect(Math.max(...state.uploadSizes)).toBeLessThanOrEqual(64);
    expect(state.uploadSizes).toContain(64);
  });

  it('flushes journal files using writable handles without truncation', async () => {
    const open = vi.spyOn(syncFs, 'openSync');
    const flush = syncFs.fsyncSync.bind(syncFs);
    const fsync = vi.spyOn(syncFs, 'fsyncSync').mockImplementation((fd) => {
      const index = open.mock.results.findLastIndex(
        (result) => result.type === 'return' && result.value === fd,
      );
      if (syncFs.fstatSync(fd).isFile()) {
        expect(open.mock.calls[index]?.[1]).toBe('r+');
      }
      flush(fd);
    });
    try {
      await start();
      const result = await settled();
      expect(result.stage).toBe('complete');
      expect(migrationScope().read('fork')?.stage).toBe('complete');
      expect(fsync).toHaveBeenCalled();
    } finally {
      fsync.mockRestore();
      open.mockRestore();
    }
  });
  it('routes a remote project move through the source host helper without starting a transfer', async () => {
    vi.mocked(moveSessionProjectFromHost).mockResolvedValueOnce({
      ok: true,
      sessionId: 'fork',
      workingDir: '/repo/.cindy-worktrees/task',
      projectDir: '/another',
      workspaceKind: 'project',
    });
    const result = await state.context.run({ device: 'A', peer: 'B' }, () =>
      requestTaskMigration({ action: 'move-project', sessionId: 'fork', workingDir: '/another' }),
    );
    expect(moveSessionProjectFromHost).toHaveBeenLastCalledWith(
      expect.any(Function),
      'fork',
      '/another',
      expect.any(Function),
    );
    expect(result).toMatchObject({
      deviceId: 'A',
      projectMove: { sessionId: 'fork', workingDir: '/repo/.cindy-worktrees/task', projectDir: '/another', workspaceKind: 'project' },
    });
    expect(state.snapshot).not.toHaveBeenCalled();
    expect(state.imports).not.toHaveBeenCalled();
  });
  it('replaces only preparation staging on retry instead of accumulating archive copies', async () => {
    state.noSpace = true;
    await start();
    const first = await settled();
    expect(first.stage).toBe('preparing');
    const dir = path.join(migrationScope().root, 'outgoing', first.targetSessionId!);
    await fs.writeFile(path.join(dir, 'superseded.tar.gz.enc'), 'old snapshot');
    await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
    await settled();
    await expect(fs.stat(path.join(dir, 'superseded.tar.gz.enc'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await fs.readFile(path.join(state.root, 'shared', 'draft'), 'utf8')).toBe('original');
  });
  async function registerProject(durable = false) {
    const parent = path.join(state.root, 'selected');
    await fs.mkdir(parent);
    await fs.writeFile(path.join(parent, 'keep'), 'previous');
    const db = new Database(path.join(state.root, 'target.db'));
    db.exec('CREATE TABLE recent_workdirs(path TEXT PRIMARY KEY, last_used_at INTEGER NOT NULL)');
    db.prepare('INSERT INTO recent_workdirs VALUES (?, 1)').run(parent);
    if (durable) {
      db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY, working_dir TEXT, remote_host_id TEXT, agent_device_id TEXT, status TEXT, source TEXT)');
    } else db.table('sessions', {
      columns: ['id', 'working_dir', 'remote_host_id', 'agent_device_id', 'status', 'source'],
      rows: function* () {
        for (const row of state.rows.get('B')!.values()) {
          yield [row.id, row.workingDir, row.remoteHostId ?? null, row.agentDeviceId ?? null, row.status, row.source];
        }
      },
    });
    const target = state.dbs.get('B')!;
    const query = target.query.getMockImplementation()!;
    target.query.mockImplementation(async (sql: string, params: unknown[] = []) =>
      sql.includes('recent_workdirs') ? db.prepare(sql).all(...params) : query(sql, params));
    Object.assign(target, { withMemberDatabase: (read: (handle: Database.Database) => unknown) => read(db) });
    return { db, parent };
  }

  function addNewerProjects(db: Database.Database, parent: string) {
    const add = db.prepare('INSERT INTO recent_workdirs VALUES (?, 3)');
    db.transaction(() => {
      for (let index = 0; index < 101; index++) add.run(path.join(parent, String(index)));
    })();
  }

  describe('explicit project', () => {
    let db: Database.Database;
    let parent: string;
    const send = () => requestTaskMigration({
      action: 'start', sessionId: 'fork', targetDeviceId: 'B', targetProject: parent,
    });
    const received = () => migrationScope().readIncoming((state.lastReceive as { id: string }).id)!;

    beforeEach(async () => {
      ({ db, parent } = await registerProject());
    });
    afterEach(() => { db?.close(); });

    it.each(['registration', 'parent', 'child', 'occupied'])('rejects a changed %s during download', async edge => {
      let child = '';
      state.archiveDownloadGate = async () => {
        child = received().workingDir;
        if (edge === 'registration') db.exec('UPDATE recent_workdirs SET last_used_at = 2');
        if (edge === 'parent') {
          await fs.rename(parent, parent + '-old');
          await fs.mkdir(parent);
          await fs.mkdir(child);
        }
        if (edge === 'child') {
          await fs.rename(child, child + '-old');
          await fs.mkdir(child);
        }
        if (edge === 'occupied') await fs.writeFile(path.join(child, 'draft'), 'another writer');
      };
      await send();
      expect((await settled()).stage).toBe('transferring');
      expect(path.dirname(child)).toBe(parent);
      expect(state.imports).not.toHaveBeenCalled();
      expect(state.created).not.toHaveBeenCalled();
      if (edge === 'occupied') expect(await fs.readFile(path.join(child, 'draft'), 'utf8')).toBe('another writer');
      else if (edge !== 'registration') expect(await fs.readdir(child)).toEqual([]);
      expect(await fs.readFile(path.join(edge === 'parent' ? parent + '-old' : parent, 'keep'), 'utf8')).toBe('previous');
    });

    it('keeps the concurrent winner and uses the next managed name', async () => {
      const mkdir = syncFs.mkdirSync;
      let taken = '';
      const spy = vi.spyOn(syncFs, 'mkdirSync').mockImplementation((file, options) => {
        const name = path.basename(String(file));
        if (!taken && name.startsWith('cindy-') && name.includes((state.lastReceive as { id: string })?.id.slice(0, 8))) {
          taken = path.join(parent, name);
          mkdir(taken);
          syncFs.writeFileSync(path.join(taken, 'mine'), 'keep');
        }
        return mkdir(file, options);
      });
      try {
        await send();
        expect((await settled()).stage).toBe('complete');
      } finally {
        spy.mockRestore();
      }
      const record = state.context.run({ device: 'B' }, received);
      expect(record.workingDir).toBe(taken + ' 2');
      expect(await fs.readFile(path.join(taken, 'mine'), 'utf8')).toBe('keep');
      expect(await fs.readdir(taken)).toEqual(['mine']);
      expect(await fs.readFile(path.join(record.workingDir, 'draft'), 'utf8')).toBe('original');
    });

    it('rechecks the registered project in the import commit hook', async () => {
      state.imports.mockImplementationOnce(() => db.exec('DELETE FROM recent_workdirs'));
      await send();
      const status = await settled();
      expect(status.stage).toBe('transferring');
      expect(state.imports).toHaveBeenCalledOnce();
      expect(state.rows.get('B')!.has(status.targetSessionId!)).toBe(false);
      expect(state.created).not.toHaveBeenCalled();
    });

    it('leaves a partially restored folder intact when the transfer is cancelled', async () => {
      state.restoresFail = true;
      await send();
      const status = await settled();
      expect(status.stage).toBe('transferring');
      const child = state.context.run({ device: 'B' }, received).workingDir;
      await expect(state.context.run({ device: 'B', peer: 'A' }, () =>
        requestTaskMigration({ action: 'cancel-receive', id: status.targetSessionId, sourceSessionId: 'fork' }),
      )).resolves.toMatchObject({ stage: 'cancelled' });
      expect(await fs.readFile(path.join(child, 'draft'), 'utf8')).toBe('original');
      expect(await fs.readFile(path.join(parent, 'keep'), 'utf8')).toBe('previous');
      expect(state.imports).not.toHaveBeenCalled();
    });

    it('requires the original directory to reconcile a lost import reply', async () => {
      state.importsFail = true;
      await send();
      expect((await settled()).stage).toBe('transferring');
      const child = state.context.run({ device: 'B' }, received).workingDir;
      await fs.rename(child, child + '-old');
      await fs.mkdir(child);
      await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
      expect((await settled()).stage).toBe('transferring');
      expect(state.created).not.toHaveBeenCalled();
      await fs.rmdir(child);
      await fs.rename(child + '-old', child);
      await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
      expect((await settled()).stage).toBe('complete');
      expect(state.imports).toHaveBeenCalledOnce();
      expect(state.created).toHaveBeenCalledOnce();
    });

    it('keeps an unknown commit pending across writer retirement, retry and cancellation', async () => {
      state.importRejects = 'DB_TRANSPORT_OUTCOME_UNKNOWN';
      await send();
      expect((await settled()).stage).toBe('transferring');
      const pending = state.context.run({ device: 'B', peer: 'A' }, () => {
        const record = { ...received(), commitWriter: { pid: process.pid, nonce: 'prior-run' } };
        migrationScope().save(record);
        return record;
      });
      expect(pending.commitPending).toBe(true);
      await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
      expect((await settled()).stage).toBe('transferring');
      await state.context.run({ device: 'B', peer: 'A' }, async () => {
        for (const request of [
          state.lastReceive,
          { action: 'cancel-receive', id: pending.id, sourceSessionId: 'fork' },
        ]) await expect(requestTaskMigration(request)).rejects.toThrow('MIGRATION_CANNOT_CANCEL');
        expect(received()).toEqual(pending);
      });
      expect(state.imports).toHaveBeenCalledOnce();
      expect(state.created).not.toHaveBeenCalled();
    });

    it('rolls back only the new empty directory and retries once under the original registration', async () => {
      state.archiveDownloadFails = true;
      await send();
      const interrupted = await settled();
      expect(interrupted.stage).toBe('transferring');
      expect(await fs.readdir(parent)).toEqual(['keep']);
      await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
      expect((await settled()).stage).toBe('complete');
      const record = state.context.run({ device: 'B' }, received);
      expect(record.id).toBe(interrupted.targetSessionId);
      expect(path.dirname(record.workingDir)).toBe(parent);
      expect(await fs.readFile(path.join(record.workingDir, 'draft'), 'utf8')).toBe('original');
      expect(state.imports).toHaveBeenCalledOnce();
      expect(await fs.readFile(path.join(parent, 'keep'), 'utf8')).toBe('previous');
    });
  });

  it('filters stale project history and rechecks a directory removed after listing', async () => {
    const existing = path.join(state.root, 'shared');
    const missing = path.join(state.root, 'missing');
    const file = path.join(existing, 'draft');
    const removable = path.join(state.root, 'removable');
    await fs.mkdir(removable);
    state.dbs
      .get('B')!
      .query.mockResolvedValue([existing, missing, file, removable].map((path) => ({ path })));
    const caps = await state.context.run({ device: 'B' }, () =>
      requestTaskMigration({ action: 'caps' }),
    );
    expect(caps.projects).toEqual([existing, removable]);
    await fs.rmdir(removable);
    await expect(
      state.context.run({ device: 'B' }, () =>
        requestTaskMigration({
          action: 'preflight',
          targetProject: removable,
          resources: {
            transferBytes: 0,
            unpackedBytes: 0,
            contextBytes: 0,
            manifestBytes: 0,
            repositoryBytes: 0,
            entries: 0,
          },
        }),
      ),
    ).rejects.toThrow('MIGRATION_TARGET_UNKNOWN');
    await expect(
      requestTaskMigration({
        action: 'start',
        sessionId: 'fork',
        targetDeviceId: 'B',
        targetProject: file,
      }),
    ).rejects.toThrow('MIGRATION_TARGET_UNKNOWN');
    expect(state.snapshot).not.toHaveBeenCalled();
  });

  it('rejects a worker task opened here by another computer’s collaboration lead', async () => {
    state.rows.get('A')!.get('fork')!.orcaRemoteLead = JSON.stringify({
      leadDeviceId: 'C',
      leadSessionId: 'lead-on-c',
      workerLabel: '转写',
    });
    await expect(start()).rejects.toThrow('MIGRATION_TASK_UNSUPPORTED');
    expect(state.exported).not.toHaveBeenCalled();
  });

  it('copies no task whose agent runs on another computer, while estimates and same-machine project moves stay available', async () => {
    const row = state.rows.get('A')!.get('fork')!;
    row.agentDeviceId = 'B';
    await expect(start()).rejects.toThrow('MIGRATION_REMOTE_AGENT_UNSUPPORTED');
    expect(
      (await requestTaskMigration({ action: 'estimate', sessionId: 'fork' })).estimate,
    ).toMatchObject({ fileCount: 1, bytes: 8 });
    expect(state.exported).not.toHaveBeenCalled();
    expect(state.snapshot).not.toHaveBeenCalled();

    vi.mocked(moveSessionProjectFromHost).mockResolvedValueOnce({
      ok: true,
      sessionId: 'fork',
      workingDir: '/another',
      projectDir: '/another',
      workspaceKind: 'project',
    });
    const moved = await requestTaskMigration({
      action: 'move-project',
      sessionId: 'fork',
      workingDir: '/another',
    });
    expect(moved.projectMove).toMatchObject({ sessionId: 'fork', workingDir: '/another' });

    row.status = 'archived';
    await expect(start()).rejects.toThrow('MIGRATION_TASK_UNSUPPORTED');
  });

  it('rejects an idle runtime whose terminal delivery or accepted queue is still pending', async () => {
    state.boundaryBusy = true;
    await expect(start()).rejects.toThrow('MIGRATION_TASK_RUNNING');
    expect(state.close).not.toHaveBeenCalled();
    expect(state.exported).not.toHaveBeenCalled();
  });
  it('waits for pending message persistence before exporting the conversation', async () => {
    let release!: () => void;
    state.drain.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await start();
    await vi.waitFor(() => expect(state.drain).toHaveBeenCalledOnce());
    expect(state.exported).not.toHaveBeenCalled();
    release();
    expect((await settled()).stage).toBe('complete');
    expect(state.exported).toHaveBeenCalledOnce();
  });

  it('keeps cleanup failures replayable without importing again or touching source files', async () => {
    state.remove.mockRejectedValueOnce(new Error('cleanup interrupted'));
    await start();
    const interrupted = await settled();
    expect(interrupted.stage).toBe('transferring');
    const directory = path.join(migrationScope().root, 'outgoing', interrupted.targetSessionId!);
    expect(await fs.readdir(directory)).toContain('workspace.json');
    const imports = state.imports.mock.calls.length;
    await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
    expect((await settled()).stage).toBe('complete');
    await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(state.imports.mock.calls.length).toBe(imports);
    expect(await fs.readFile(path.join(state.root, 'shared', 'draft'), 'utf8')).toBe('original');
  });

  it('retains every failed receive directory in the existing receipt after a successful retry', async () => {
    state.restoresFail = true;
    await start();
    const first = await settled();
    expect(first.stage).toBe('transferring');
    const receipt = () =>
      state.context.run({ device: 'B' }, () =>
        migrationScope().readIncoming(first.targetSessionId!)!,
      );
    const firstDir = receipt().workingDir;
    await fs.writeFile(path.join(firstDir, 'draft'), 'user recovery edit');
    await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
    await settled();
    const secondDir = receipt().workingDir;
    expect(receipt().retainedWorkingDirs).toEqual([firstDir]);
    state.restoresFail = false;
    await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
    expect((await settled()).stage).toBe('complete');
    expect(receipt().retainedWorkingDirs).toEqual([firstDir, secondDir]);
    expect(await fs.readFile(path.join(firstDir, 'draft'), 'utf8')).toBe('user recovery edit');
    expect(await fs.readFile(path.join(secondDir, 'draft'), 'utf8')).toBe('original');
    expect(receipt().workingDir).not.toBe(firstDir);
    expect(receipt().workingDir).not.toBe(secondDir);
  });
  it('estimates each physical team workspace once without exporting or uploading', async () => {
    await team();
    const result = await requestTaskMigration({ action: 'estimate', sessionId: 'fork' });
    expect(result.estimate).toEqual({ fileCount: 2, bytes: 16 });
    expect(state.estimateLimits).toEqual([TASK_MIGRATION_MAX_FILES, TASK_MIGRATION_MAX_FILES]);
    expect(state.exported).not.toHaveBeenCalled();
    expect(state.files.size).toBe(0);
  });
  it('estimates only the changes a move would send, and the whole folder otherwise', async () => {
    const estimate = async (changesOnly?: true) =>
      (
        await requestTaskMigration({
          action: 'estimate',
          sessionId: 'fork',
          ...(changesOnly ? { changesOnly } : {}),
        })
      ).estimate;
    state.gitMove = true;
    expect(await estimate(true)).toEqual({ fileCount: 2, bytes: 5, changesOnly: { commits: 1 } });
    expect(state.estimateLimits).toEqual([]);
    expect(await estimate()).toEqual({ fileCount: 1, bytes: 8 });
    state.rows.get('A')!.get('fork')!.workspaceKind = 'dialogue';
    expect(await estimate(true)).toEqual({ fileCount: 1, bytes: 8 });
    state.rows.get('A')!.get('fork')!.workspaceKind = 'project';
    await team();
    expect(await estimate(true)).toEqual({ fileCount: 2, bytes: 16 });
  });
  it('stops a local estimate at the same budget the remote wait uses', async () => {
    const start = Date.now();
    const now = vi
      .spyOn(Date, 'now')
      .mockReturnValueOnce(start)
      .mockReturnValue(start + TASK_MIGRATION_ESTIMATE_TIMEOUT_MS + 1);
    try {
      await expect(requestTaskMigration({ action: 'estimate', sessionId: 'fork' })).rejects.toThrow(
        'MIGRATION_TIMEOUT',
      );
    } finally {
      now.mockRestore();
    }
  });
  it('reports a timed-out remote request as MIGRATION_TIMEOUT instead of a generic failure', async () => {
    const { ipcMain } = await import('electron');
    const handler = vi
      .mocked(ipcMain.handle)
      .mock.calls.findLast(([channel]) => channel === TASK_MIGRATION_LOCAL_CHANNEL)![1];
    state.timeoutAction = 'estimate';
    await expect(
      handler({} as never, 'B', { action: 'estimate', sessionId: 'fork' }),
    ).rejects.toThrow('MIGRATION_TIMEOUT');
  });
  it.each(['sdk', 'desktop'])(
    'preserves the offline reason across migration IPC (%s)',
    async (kind) => {
      const { ipcMain } = await import('electron');
      const { DeviceLinkError } = await import('@cindy/device-link');
      const handler = vi
        .mocked(ipcMain.handle)
        .mock.calls.findLast(([channel]) => channel === TASK_MIGRATION_LOCAL_CHANNEL)![1];
      state.offlineError =
        kind === 'sdk'
          ? new DeviceLinkError('DEVICE_OFFLINE', 'route unavailable')
          : new Error('[DEVICE_LINK_DEVICE_OFFLINE] route unavailable');
      await expect(
        handler({} as never, 'B', { action: 'status', sessionId: 'fork' }),
      ).rejects.toThrow(kind === 'sdk' ? 'DEVICE_OFFLINE' : 'DEVICE_LINK_DEVICE_OFFLINE');
    },
  );
  it('ignores tasks running in other registered worktrees under the copied root', async () => {
    const rows = state.rows.get('A')!;
    const cwd = rows.get('fork')!.workingDir as string;
    const managed = path.join(cwd, '.cindy-worktrees', 'other');
    await fs.mkdir(managed, { recursive: true });
    state.exclusions = [path.join('.cindy-worktrees', 'other')];
    rows.get('sibling')!.workingDir = managed;
    state.siblingRunning = true;
    await start();
    expect((await settled()).stage).toBe('complete');
  });
  it('still refuses while another task runs in an ordinary subdirectory of the copied root', async () => {
    const rows = state.rows.get('A')!;
    const nested = path.join(rows.get('fork')!.workingDir as string, 'packages');
    await fs.mkdir(nested);
    rows.get('sibling')!.workingDir = nested;
    state.siblingRunning = true;
    await start();
    expect((await settled()).error).toBe('MIGRATION_SHARED_DIRECTORY_BUSY');
  });
  it('acknowledges start and retry with the registered running state', async () => {
    state.noSpace = true;
    expect((await start()).running).toBe(true);
    expect((await settled()).error).toBe('MIGRATION_NO_SPACE');
    const retry = await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
    expect(retry.running).toBe(true);
    await settled();
  });
  it('reports actual upload bytes across files, then drops live telemetry on completion', async () => {
    let sent = 0;
    state.uploadedProgress.mockImplementation(async (size: number) => {
      sent += size;
      const status = await requestTaskMigration({ action: 'status', sessionId: 'fork' });
      expect(status.running).toBe(true);
      expect(status.progress?.phase).toBe('sending');
      expect(status.progress?.sentBytes).toBe(sent);
      expect(status.progress!.totalBytes).toBeGreaterThanOrEqual(sent);
      expect(status.progress!.bytesPerSecond).toBeGreaterThan(0);
    });
    await start();
    const result = await settled();
    expect(result.stage).toBe('complete');
    expect(state.uploadedProgress).toHaveBeenCalled();
    expect(result.progress).toBeUndefined();
  });
  it('cancels a running upload before the target receives it and removes source staging', async () => {
    let cancel: Promise<Awaited<ReturnType<typeof requestTaskMigration>>> | undefined;
    state.uploadedProgress.mockImplementation(async () => {
      cancel ??= requestTaskMigration({ action: 'cancel', sessionId: 'fork' });
    });
    expect((await start()).cancellable).toBe(true);
    const status = await settled();
    expect(await cancel).toMatchObject({ running: true, cancelling: true });
    expect(status.stage).toBe('cancelled');
    expect(status.error).toBeUndefined();
    expect(state.imports).not.toHaveBeenCalled();
    expect(state.remove.mock.calls.map(([key]) => key)).toEqual([...state.files.keys()]);
    await expect(
      fs.stat(path.join(state.root, 'A', 'task-copies', 'outgoing', status.targetSessionId!)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(state.root, 'shared', 'draft'), 'utf8')).toBe('original');
    state.uploadedProgress.mockReset();
    await start();
    expect((await settled()).stage).toBe('complete');
  });
  it('cancelling stops the file in flight instead of waiting for it to finish', async () => {
    let started!: () => void;
    const uploading = new Promise<void>((resolve) => (started = resolve));
    state.stallUpload = () => started();
    expect((await start()).cancellable).toBe(true);
    await uploading;
    expect(await requestTaskMigration({ action: 'cancel', sessionId: 'fork' })).toMatchObject({
      running: true,
      cancelling: true,
    });
    const status = await settled();
    expect(status.stage).toBe('cancelled');
    expect(status.error).toBeUndefined();
    expect(state.files.size).toBe(0);
    expect(state.imports).not.toHaveBeenCalled();
    await expect(
      fs.stat(path.join(state.root, 'A', 'task-copies', 'outgoing', status.targetSessionId!)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    state.stallUpload = undefined;
    await start();
    expect((await settled()).stage).toBe('complete');
  });
  it('cancelling while the Host part-limit probe is stalled stops the copy without waiting for the probe', async () => {
    let probing!: () => void;
    const stalled = new Promise<void>((resolve) => (probing = resolve));
    state.stallPartLimitProbe = () => probing();
    expect((await start()).cancellable).toBe(true);
    await stalled;
    expect(await requestTaskMigration({ action: 'cancel', sessionId: 'fork' })).toMatchObject({
      running: true,
      cancelling: true,
    });
    const status = await settled();
    expect(status.stage).toBe('cancelled');
    expect(status.error).toBeUndefined();
    expect(state.peerUploadAttempts).toEqual([]);
    expect(state.files.size).toBe(0);
    state.stallPartLimitProbe = undefined;
    await start();
    expect((await settled()).stage).toBe('complete');
  });
  it('closing a failed transfer removes source staging without deleting an already committed target', async () => {
    state.loseReply = 'receive';
    await start();
    const result = await settled();
    expect(result.stage).toBe('transferring');
    const target = state.rows.get('B')!.get(result.targetSessionId!)!;
    const targetFile = path.join(target.workingDir as string, 'draft');
    expect(await fs.readFile(targetFile, 'utf8')).toBe('original');
    const uploadedKeys = [...state.files.keys()];
    expect(uploadedKeys.length).toBeGreaterThan(0);
    state.remove.mockClear();
    expect((await requestTaskMigration({ action: 'cancel', sessionId: 'fork' })).stage).toBe(
      'cancelled',
    );
    expect(state.remove.mock.calls.map(([key]) => key)).toEqual(uploadedKeys);
    await expect(
      fs.stat(path.join(state.root, 'A', 'task-copies', 'outgoing', result.targetSessionId!)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(targetFile, 'utf8')).toBe('original');
    expect(await fs.readFile(path.join(state.root, 'shared', 'draft'), 'utf8')).toBe('original');
    await start();
    expect((await settled()).stage).toBe('complete');
  });
  it('rejects insufficient destination space before uploading and remains cancellable', async () => {
    state.noSpace = true;
    await start();
    const status = await settled();
    expect(status.stage).toBe('preparing');
    expect(status.error).toBe('MIGRATION_NO_SPACE');
    expect(state.migrationWarn).toHaveBeenCalledWith(
      'task copy failed',
      expect.objectContaining({ copyId: status.targetSessionId, code: 'MIGRATION_NO_SPACE' }),
    );
    expect(state.files.size).toBe(0);
    expect(state.imports).not.toHaveBeenCalled();
    const cancelled = await requestTaskMigration({ action: 'cancel', sessionId: 'fork' });
    expect(cancelled).toMatchObject({ stage: 'cancelled', error: 'MIGRATION_NO_SPACE' });
    expect(await fs.readFile(path.join(state.root, 'shared', 'draft'), 'utf8')).toBe('original');
  });
  it('keeps cancellation retryable when staging cleanup fails', async () => {
    state.noSpace = true;
    await start();
    const status = await settled();
    const directory = path.join(
      state.root,
      'A',
      'task-copies',
      'outgoing',
      status.targetSessionId!,
    );
    const snapshot = await fs.readFile(path.join(directory, 'session.cshare'));
    const remove = fs.rm.bind(fs);
    const failCleanup = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (String(file) === directory) throw new Error('cleanup denied');
      return remove(file, options);
    });
    try {
      await expect(requestTaskMigration({ action: 'cancel', sessionId: 'fork' })).rejects.toThrow(
        'cleanup denied',
      );
      expect((await settled()).stage).toBe('preparing');
      await expect(start()).rejects.toThrow('MIGRATION_ALREADY_STARTED');
      expect(await fs.readFile(path.join(directory, 'session.cshare'))).toEqual(snapshot);
    } finally {
      failCleanup.mockRestore();
    }
    expect((await requestTaskMigration({ action: 'cancel', sessionId: 'fork' })).stage).toBe(
      'cancelled',
    );
    await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(state.root, 'shared', 'draft'), 'utf8')).toBe('original');
    state.noSpace = false;
    await start();
    expect((await settled()).stage).toBe('complete');
  });
  it('reclaims interrupted upload parts before resource checks, preserving snapshots and other handoffs', async () => {
    const workerDir = await team();
    state.restoresFail = true;
    await start();
    const interrupted = await settled();
    expect(interrupted.stage).toBe('transferring');
    const directory = path.join(
      state.root,
      'A',
      'task-copies',
      'outgoing',
      interrupted.targetSessionId!,
    );
    const leftovers = [directory, path.join(directory, '1')].map((dir) =>
      path.join(dir, 'parts-Ab12Cd'),
    );
    const unrelated = path.join(
      state.root,
      'A',
      'task-copies',
      'outgoing',
      'another-handoff',
      'parts-Ab12Cd',
    );
    const sourceParts = path.join(workerDir, 'parts-Ab12Cd');
    for (const dir of [...leftovers, unrelated, sourceParts]) {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'part'), 'retained bytes');
    }
    const snapshot = await fs.readFile(path.join(directory, 'session.cshare'));
    const uploads = state.files.size;
    const remove = fs.rm.bind(fs);
    const failCleanup = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (String(file) === leftovers[0]) throw new Error('cleanup denied');
      return remove(file, options);
    });
    try {
      await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
      expect((await settled()).stage).toBe('transferring');
      expect(state.files.size).toBe(uploads);
      expect(await fs.readFile(path.join(leftovers[0], 'part'), 'utf8')).toBe('retained bytes');
    } finally {
      failCleanup.mockRestore();
    }
    state.noSpace = true;
    await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
    expect((await settled()).error).toBe('MIGRATION_NO_SPACE');
    for (const dir of leftovers)
      await expect(fs.stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(directory, 'session.cshare'))).toEqual(snapshot);
    expect(state.files.size).toBe(uploads);
    state.noSpace = false;
    state.restoresFail = false;
    await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
    expect((await settled()).stage).toBe('complete');
    for (const dir of [unrelated, sourceParts])
      expect(await fs.readFile(path.join(dir, 'part'), 'utf8')).toBe('retained bytes');
    expect(await fs.readFile(path.join(workerDir, 'draft'), 'utf8')).toBe('worker files');
  });
  it('adopts a committed import after its database reply is lost', async () => {
    state.importsFail = true;
    await start();
    expect((await settled()).stage).toBe('transferring');
    expect(state.recentProjects).toEqual([]);
    await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
    expect((await settled()).stage).toBe('complete');
    expect(state.imports).toHaveBeenCalledTimes(1);
    expect(state.recentProjects).toEqual([path.join(state.root, 'shared 2')]);
  });

  it('copies tasks with automation bindings without modifying the source', async () => {
    const db = state.dbs.get('A')!;
    const original = db.queryOne.getMockImplementation()!;
    db.queryOne.mockImplementation(async (sql, args) =>
      sql.includes('schedules') ? { n: 4 } : original(sql, args),
    );
    const before = structuredClone(state.rows.get('A')!.get('fork'));
    await start();
    const result = await settled();
    expect(result.stage).toBe('complete');
    expect(state.rows.get('A')!.get('fork')).toEqual(before);
    expect(state.close).not.toHaveBeenCalled();
    expect(db.queryOne.mock.calls.some(([sql]) => sql.includes('schedules'))).toBe(false);
    expect(await fs.readFile(path.join(state.root, 'shared', 'draft'), 'utf8')).toBe('original');
  });
  it('copies a project task into a new project at the same home-relative path without overwriting', async () => {
    await start();
    const result = await settled();
    expect(result.stage).toBe('complete');
    const receipt = state.context.run({ device: 'B' }, () =>
      migrationScope().readIncoming(result.targetSessionId!)!,
    );
    expect(receipt.workingDir).toBe(path.join(state.root, 'shared 2'));
    expect(state.recentProjects).toEqual([receipt.workingDir]);
    expect(await fs.readFile(path.join(state.root, 'shared', 'draft'), 'utf8')).toBe('original');
  });
  it('copies the whole folder even when the repository could move as its changes', async () => {
    state.gitMove = true;
    await start();
    expect((await settled()).stage).toBe('complete');
    expect(state.gitMoveSnapshot).not.toHaveBeenCalled();
    expect(state.snapshot).toHaveBeenCalledTimes(1);
  });
  it('reuses its own empty folder on retry instead of leaving a numbered copy behind', async () => {
    state.archiveDownloadFails = true;
    await start();
    expect((await settled()).stage).toBe('transferring');
    expect(await fs.readdir(path.join(state.root, 'shared 2'))).toEqual([]);
    await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
    const result = await settled();
    expect(result.stage).toBe('complete');
    const receipt = state.context.run({ device: 'B' }, () =>
      migrationScope().readIncoming(result.targetSessionId!)!,
    );
    expect(receipt.workingDir).toBe(path.join(state.root, 'shared 2'));
    expect(receipt.retainedWorkingDirs ?? []).toEqual([]);
    await expect(fs.stat(path.join(state.root, 'shared 3'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
  async function moveSource(...segments: string[]) {
    const cwd = path.join(state.root, ...segments);
    await fs.mkdir(cwd, { recursive: true });
    await fs.writeFile(path.join(cwd, 'draft'), 'original');
    state.rows.get('A')!.get('fork')!.workingDir = cwd;
  }
  const copiedDir = async () => {
    const result = await settled();
    expect(result.stage).toBe('complete');
    return state.context.run(
      { device: 'B' },
      () => migrationScope().readIncoming(result.targetSessionId!)!.workingDir,
    );
  };
  it('names a worktree task copy after the project it belongs to', async () => {
    await moveSource('app', '.cindy-worktrees', 'feature');
    await start();
    expect(await copiedDir()).toBe(path.join(state.root, 'app 2'));
  });
  it.each([['products', 'Chosen'], ['app', '.worktrees', 'feature']])(
    'copies explicit project identity independently of the checkout: %j',
    async (...segments) => {
      await moveSource('tmp', 'checkout');
      const projectDir = path.join(state.root, ...segments);
      await fs.mkdir(projectDir, { recursive: true });
      await fs.writeFile(path.join(projectDir, 'draft'), 'project files');
      state.rows.get('A')!.get('fork')!.projectDir = projectDir;
      await start();
      const copied = await copiedDir();
      expect(copied).toBe(path.join(path.dirname(projectDir), `${path.basename(projectDir)} 2`));
      expect(state.recentProjects).toEqual([copied]);
      expect(await fs.readFile(path.join(copied, 'draft'), 'utf8')).toBe('original');
    },
  );
  it.each([
    ['parent', ['Code']],
    ['folder', ['Code', 'app 2']],
  ])(
    'falls back to the project folder name when the mirrored %s cannot be created',
    async (_kind, blockedPath) => {
      await moveSource('Code', 'app');
      const blocked = path.join(state.root, ...blockedPath);
      const mkdir = fs.mkdir.bind(fs);
      const spy = vi
        .spyOn(fs, 'mkdir')
        .mockImplementation(((dir, options) =>
          dir === blocked
            ? Promise.reject(Object.assign(new Error('refused'), { code: 'EINVAL' }))
            : mkdir(dir, options)) as typeof fs.mkdir);
      try {
        await start();
        const dir = await copiedDir();
        expect(dir).toBe(path.join(state.root, 'app'));
        expect(state.recentProjects).toEqual([dir]);
      } finally {
        spy.mockRestore();
      }
    },
  );
  it('copies a chat task into the dialogue workspace without adding a project', async () => {
    state.rows.get('A')!.get('fork')!.workspaceKind = 'dialogue';
    await start();
    const result = await settled();
    expect(result.stage).toBe('complete');
    const receipt = state.context.run({ device: 'B' }, () =>
      migrationScope().readIncoming(result.targetSessionId!)!,
    );
    const day = path.dirname(receipt.workingDir);
    expect(path.dirname(day)).toBe(path.join(state.root, 'dialogues'));
    expect(path.basename(day)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(path.basename(receipt.workingDir)).toBe(result.targetSessionId);
    expect(state.recentProjects).toEqual([]);
  });
  it('copies the complete team and keeps independent target directories', async () => {
    const separate = await team();
    const before = structuredClone([...state.rows.get('A')!]);
    await start();
    const result = await settled();
    expect(result.stage).toBe('complete');
    expect(state.snapshot).toHaveBeenCalledTimes(2);
    expect([...state.rows.get('A')!]).toEqual(before);
    const receipt = state.context.run({ device: 'B' }, () =>
      migrationScope().readIncoming(result.targetSessionId!)!,
    );
    expect(receipt.stage).toBe('active');
    expect(receipt.workers).toHaveLength(2);
    expect(receipt.workers![0].workingDir).toBe(receipt.workingDir);
    expect(receipt.workers![1].workingDir).not.toBe(separate);
    expect(await fs.readFile(path.join(separate, 'draft'), 'utf8')).toBe('worker files');
    expect(state.created).toHaveBeenCalledTimes(3);
    expect(state.created).toHaveBeenNthCalledWith(1, result.targetSessionId, undefined);
    expect(state.created).toHaveBeenNthCalledWith(2, receipt.workers![0].sessionId, { includeArchived: true });
    expect(state.created).toHaveBeenNthCalledWith(3, receipt.workers![1].sessionId, { includeArchived: true });
  });
  it('recovers a lost receive reply without a second import or source retirement', async () => {
    state.loseReply = 'receive';
    await start();
    const interrupted = await settled();
    expect(interrupted.stage).toBe('transferring');
    const receipt = state.context.run({ device: 'B' }, () =>
      migrationScope().readIncoming(interrupted.targetSessionId!)!,
    );
    expect(receipt.stage).toBe('active');
    expect(state.rows.get('A')!.get('fork')!.status).toBe('active');
    await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
    expect((await settled()).stage).toBe('complete');
    expect(state.imports).toHaveBeenCalledTimes(1);
  });
  it('refuses to cancel a resumed transfer before its receipt rules out a target import', async () => {
    state.loseReply = 'receive';
    await start();
    expect((await settled()).stage).toBe('transferring');
    const retry = await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
    expect(retry.running).toBe(true);
    expect(retry.cancellable).toBeUndefined();
    await expect(requestTaskMigration({ action: 'cancel', sessionId: 'fork' })).rejects.toThrow(
      'MIGRATION_CANNOT_CANCEL',
    );
    expect((await settled()).stage).toBe('complete');
    expect(state.imports).toHaveBeenCalledTimes(1);
  });
  it('finishes despite skipped entries and reports them until the next copy', async () => {
    state.skipped = [{ path: 'Pods/out.h', code: 'MIGRATION_EXTERNAL_LINK' }];
    await start();
    const first = await settled();
    expect(first.stage).toBe('complete');
    expect(first.error).toBeUndefined();
    expect(first.skipped).toEqual({ total: 1, entries: state.skipped });
    state.skipped = [];
    await start();
    const second = await settled();
    expect(second.stage).toBe('complete');
    expect(second.skipped).toBeUndefined();
  });
  it('allows another independent copy after completion', async () => {
    await start();
    const first = await settled();
    await start();
    const second = await settled();
    expect(second.stage).toBe('complete');
    expect(second.targetSessionId).not.toBe(first.targetSessionId);
    expect(state.rows.get('B')!.size).toBe(2);
  });
  it('does not scan unrelated or legacy journals when reading copy progress', async () => {
    const root = migrationScope().root;
    await fs.mkdir(path.join(root, 'records'), { recursive: true });
    await fs.writeFile(path.join(root, 'records', 'unrelated.json'), '{broken');
    expect(migrationScope().read('fork')).toBeNull();
    await start();
    expect((await settled()).stage).toBe('complete');
  });
  it('adopts the complete team after a lost import acknowledgement without duplicating workers', async () => {
    await team();
    state.importsFail = true;
    await start();
    expect((await settled()).stage).toBe('transferring');
    await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
    expect((await settled()).stage).toBe('complete');
    expect(state.imports).toHaveBeenCalledTimes(1);
    expect(state.rows.get('B')!.size).toBe(3);
  });

  it('rejects the whole team when any worker has queued input and keeps the lead writable', async () => {
    await team();
    state.rows.get('A')!.get('separate-worker')!.payload = JSON.stringify([{ text: 'pending' }]);
    await expect(start()).rejects.toThrow('MIGRATION_TASK_QUEUED');
    expect(state.exported).not.toHaveBeenCalled();
  });

  it('copies an empty stopped task but rejects a message or unknown metadata beside the marker', async () => {
    const row = state.rows.get('A')!.get('fork')!;
    const marker = { type: 'orca-report-stop', version: 1 };
    for (const other of [{ text: 'pending' }, { type: 'unknown' }, { ...marker, clientId: 'input' }]) {
      row.payload = JSON.stringify([marker, other]);
      await expect(start()).rejects.toThrow('MIGRATION_TASK_QUEUED');
    }
    row.payload = JSON.stringify([marker]);
    await start();
    expect((await settled()).stage).toBe('complete');
  });

  it.each(['receiving', 'committed', 'imported'])(
    'reclaims interrupted receive staging before retrying a %s receipt',
    async (stage) => {
      state.restoresFail = stage === 'receiving';
      state.importsFail = stage === 'committed';
      const remove = fs.rm.bind(fs);
      let staging = '';
      const cleanup = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
        if (
          device() === 'B' &&
          (await fs.stat(path.join(String(target), 'workspace.json')).catch(() => null))
        ) {
          staging = String(target);
          throw new Error('receive cleanup interrupted');
        }
        return remove(target, options);
      });
      try {
        await start();
        const interrupted = await settled();
        expect(interrupted.stage).toBe('transferring');
        expect(staging).not.toBe('');
        const receipt = state.context.run({ device: 'B' }, () =>
          migrationScope().readIncoming(interrupted.targetSessionId!)!,
        );
        expect(receipt.stage).toBe('receiving');
        const otherStaging = path.join(path.dirname(staging), 'other-migration');
        await fs.mkdir(otherStaging);
        await fs.writeFile(path.join(otherStaging, 'keep'), 'other transfer');
        await fs.writeFile(path.join(receipt.workingDir, 'draft'), 'user recovery edit');
        expect(await fs.readdir(staging)).toContain('workspace.json');
        const imports = state.imports.mock.calls.length;
        await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
        expect((await settled()).stage).toBe('transferring');
        expect(state.imports).toHaveBeenCalledTimes(imports);
        cleanup.mockRestore();
        state.restoresFail = false;
        await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
        expect((await settled()).stage).toBe('complete');
        await expect(fs.stat(staging)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await fs.readFile(path.join(otherStaging, 'keep'), 'utf8')).toBe('other transfer');
        expect(state.imports).toHaveBeenCalledTimes(1);
        expect(await fs.readFile(path.join(receipt.workingDir, 'draft'), 'utf8')).toBe(
          'user recovery edit',
        );
        expect(await fs.readFile(path.join(state.root, 'shared', 'draft'), 'utf8')).toBe(
          'original',
        );
      } finally {
        cleanup.mockRestore();
      }
    },
  );

  it('copies a Feishu task while leaving its source identity intact', async () => {
    state.rows.get('A')!.get('fork')!.source = 'feishu';
    await start();
    const result = await settled();
    expect(result.stage).toBe('complete');
    expect(state.rows.get('A')!.get('fork')!.source).toBe('feishu');
    expect(state.rows.get('B')!.get(result.targetSessionId!)!.source).toBe('shared');
  });
  it('does not disclose another source device receipt', async () => {
    await start();
    const result = await settled();
    await expect(
      state.context.run({ device: 'B', peer: 'C' }, () =>
        requestTaskMigration({
          action: 'receipt',
          id: result.targetSessionId!,
          sourceSessionId: 'fork',
        }),
      ),
    ).rejects.toThrow('MIGRATION_ID_CONFLICT');
  });

  it('copies a task whose only missing media were already missing on the source', async () => {
    state.exportMedia = { mediaMissing: 3, mediaDropped: 0 };
    await start();
    expect((await settled()).stage).toBe('complete');
  });
  it('stops copying when source media exists but could not be packaged', async () => {
    state.exportMedia = { mediaMissing: 1, mediaDropped: 1 };
    await start();
    expect(await settled()).toMatchObject({
      stage: 'preparing',
      error: 'MIGRATION_INCOMPLETE_CONTEXT',
    });
    expect(state.imports).not.toHaveBeenCalled();
  });
  it('discards a snapshot when a new turn finishes during preparation', async () => {
    state.snapshot.mockImplementationOnce(() => {
      state.rows.get('A')!.get('fork')!.updatedAt = 123;
    });
    await start();
    expect(await settled()).toMatchObject({
      stage: 'preparing',
      error: 'MIGRATION_SOURCE_CHANGED',
    });
    expect(state.imports).not.toHaveBeenCalled();
    expect(state.files.size).toBe(0);
    await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
    expect((await settled()).stage).toBe('complete');
  });
  it('reports which project entry blocked packing until a retry succeeds', async () => {
    const { MigrationPathError } = await import('../workspace');
    state.snapshot.mockImplementationOnce(() => {
      throw new MigrationPathError('MIGRATION_NONPORTABLE_PATH', 'apps/desktop/C:');
    });
    await start();
    expect(await settled()).toMatchObject({
      stage: 'preparing',
      error: 'MIGRATION_NONPORTABLE_PATH',
      errorPath: 'apps/desktop/C:',
    });
    expect(state.migrationWarn).toHaveBeenCalledWith(
      'task copy failed',
      expect.objectContaining({
        code: 'MIGRATION_NONPORTABLE_PATH',
        error: expect.stringContaining('apps/desktop/C:'),
      }),
    );
    await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
    const done = await settled();
    expect(done.stage).toBe('complete');
    expect(done.error).toBeUndefined();
    expect(done.errorPath).toBeUndefined();
  });
  it('sends a large native transcript beside the package and restores it', async () => {
    state.transcript = '{"type":"session_meta"}\n'.repeat(4);
    await start();
    expect((await settled()).stage).toBe('complete');
    expect(state.exported.mock.calls[0][0].externalTranscripts).toMatchObject({
      minBytes: 32 * 1024 * 1024,
    });
    expect(state.importedTranscripts).toEqual([
      { path: 'transcripts/codex/rollout.jsonl', content: state.transcript },
    ]);
    const transcriptKey = [...state.files].find(([, file]) => file.includes('transcript-0-'))![0];
    expect(state.remove.mock.calls.map(([key]) => key)).toContain(transcriptKey);
  });
  it('stops before uploading more transcripts than the target accepts', async () => {
    state.transcript = 'native history';
    state.transcriptCount = TASK_MIGRATION_MAX_TRANSCRIPTS + 1;
    await start();
    expect(await settled()).toMatchObject({ stage: 'preparing', error: 'MIGRATION_NO_MEMORY' });
    expect(state.files.size).toBe(0);
  });
  it('keeps transcripts inside the package for a target without the capability', async () => {
    state.transcript = 'native history';
    state.oldTarget = true;
    await start();
    expect((await settled()).stage).toBe('complete');
    expect(state.exported.mock.calls[0][0].externalTranscripts).toBeUndefined();
    expect(state.importedTranscripts).toEqual([]);
  });
  it('explains a package that exceeds the memory budget until a retry succeeds', async () => {
    state.exportOversize = { totalBytes: 900, limitBytes: 100, transcriptBytes: 0 };
    await start();
    expect(await settled()).toMatchObject({
      stage: 'preparing',
      error: 'MIGRATION_NO_MEMORY',
      errorSize: { needed: 900, limit: 100 },
    });
    expect(state.migrationWarn).toHaveBeenCalledWith(
      'task copy package exceeds the memory budget',
      expect.objectContaining({
        totalBytes: 900,
        limitBytes: 100,
        budget: expect.objectContaining({ budget: expect.any(Number) }),
      }),
    );
    state.exportOversize = null;
    await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
    const done = await settled();
    expect(done.stage).toBe('complete');
    expect(done.errorSize).toBeUndefined();
  });
  it('asks to update an older target only when moving large transcripts would fit', async () => {
    const MB = 1024 ** 2;
    state.oldTarget = true;
    state.exportOversize = {
      totalBytes: 900 * MB,
      limitBytes: 100 * MB,
      transcriptBytes: 850 * MB,
      transcriptFileBytes: [850 * MB],
    };
    await start();
    expect(await settled()).toMatchObject({ error: 'MIGRATION_UNSUPPORTED' });
    expect((await settled()).errorSize).toBeUndefined();
  });
  it('reports the size when an updated target would still keep small transcripts inside', async () => {
    const MB = 1024 ** 2;
    state.oldTarget = true;
    state.exportOversize = {
      totalBytes: 900 * MB,
      limitBytes: 100 * MB,
      transcriptBytes: 840 * MB,
      transcriptFileBytes: Array.from({ length: 30 }, () => 28 * MB),
    };
    await start();
    expect(await settled()).toMatchObject({
      error: 'MIGRATION_NO_MEMORY',
      errorSize: { needed: 900 * MB, limit: 100 * MB },
    });
  });
  it('serializes admission even without process-local route locks', async () => {
    const results = await Promise.allSettled([start(), start()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await settled()).stage).toBe('complete');
    expect(state.imports).toHaveBeenCalledTimes(1);
  });

  it('migrates an ACP plugin-engine task via DB-only handoff when target has the required plugin', async () => {
    state.acpHarnesses.set('B', [
      { key: 'dsh-acp:dsh', availability: { state: 'available' } },
    ]);
    state.rows.get('A')!.get('fork')!.agentKind = 'acp';
    state.rows.get('A')!.get('fork')!.providerId = 'acp-plugin:dsh-acp:dsh~ab12cd34';
    await start();
    const done = await settled();
    expect(done.stage).toBe('complete');
    expect(state.rows.get('B')!.get(done.targetSessionId!)?.agentKind).toBe('acp');
  });

  it('rejects migrating an ACP task to an older target whose caps omit acp', async () => {
    state.acpHarnesses.set('B', [
      { key: 'dsh-acp:dsh', availability: { state: 'available' } },
    ]);
    state.oldTargetNoAcp = true;
    state.rows.get('A')!.get('fork')!.agentKind = 'acp';
    state.rows.get('A')!.get('fork')!.providerId = 'acp-plugin:dsh-acp:dsh';
    try {
      await expect(start()).rejects.toThrow('MIGRATION_TARGET_MODEL_UNAVAILABLE');
      expect(state.imports).not.toHaveBeenCalled();
    } finally {
      state.oldTargetNoAcp = false;
    }
  });

  it('rejects migrating an ACP lead or ACP worker when the target lacks or disables that specific plugin', async () => {
    state.rows.get('A')!.get('fork')!.agentKind = 'acp';
    state.rows.get('A')!.get('fork')!.providerId = 'acp-plugin:dsh-acp:dsh';
    const emptyCaps = await state.context.run({ device: 'B' }, () =>
      requestTaskMigration({ action: 'caps' }),
    );
    expect(emptyCaps.agents).not.toContain('acp');
    expect(emptyCaps.acpProviders).toEqual([]);
    await expect(start()).rejects.toThrow('MIGRATION_TARGET_MODEL_UNAVAILABLE');
    expect(state.imports).not.toHaveBeenCalled();

    state.acpHarnesses.set('B', [
      { key: 'agy:agy', availability: { state: 'available' } },
      { key: 'dsh-acp:dsh', availability: { state: 'unavailable' } },
    ]);
    await expect(start()).rejects.toThrow('MIGRATION_TARGET_MODEL_UNAVAILABLE');
    expect(state.imports).not.toHaveBeenCalled();

    state.rows.get('A')!.get('fork')!.agentKind = 'cc';
    state.rows.get('A')!.get('fork')!.providerId = null;
    await team();
    state.rows.get('A')!.get('shared-worker')!.agentKind = 'acp';
    state.rows.get('A')!.get('shared-worker')!.providerId = 'acp-plugin:dsh-acp:dsh';
    await expect(start()).rejects.toThrow('MIGRATION_TARGET_MODEL_UNAVAILABLE');
    expect(state.imports).not.toHaveBeenCalled();

    state.acpHarnesses.set('B', [
      { key: 'dsh-acp:dsh', availability: { state: 'available' } },
    ]);
    state.snapshot.mockImplementationOnce(() => {
      state.acpHarnesses.set('B', []);
    });
    await start();
    expect(await settled()).toMatchObject({
      stage: 'transferring',
      error: 'MIGRATION_TARGET_MODEL_UNAVAILABLE',
    });
    expect(state.imports).not.toHaveBeenCalled();
  });

  describe('moving a task to another computer', () => {
    const names: Record<string, string> = { A: 'Laptop', B: 'Studio' };
    let idle: (sessionId: string) => void = () => {};
    let host: {
      [K in keyof TaskMoveHost]: K extends 'bindings'
        ? Record<'list' | 'pack' | 'restore' | 'settle' | 'resumeGoals', ReturnType<typeof vi.fn>>
        : ReturnType<typeof vi.fn>;
    };
    beforeEach(() => {
      host = {
        onIdle: vi.fn((listener: (sessionId: string) => void) => {
          idle = listener;
          return () => {};
        }),
        stopTurn: vi.fn(async (sessionId: string) => {
          state.boundaryBusy = false;
          idle(sessionId);
        }),
        hasInputSince: vi.fn(async () => false),
        continueTask: vi.fn(async () => {}),
        writeDivider: vi.fn(async () => {}),
        bindings: {
          list: vi.fn(async () => []),
          pack: vi.fn(async () => ({ bundle: { schedules: [], goals: [] }, basis: { schedules: [], goals: [] } })),
          restore: vi.fn(async () => ({ schedules: [], goals: [] })),
          settle: vi.fn(async () => ({ moved: [], paused: [] })),
          resumeGoals: vi.fn(async () => {}),
        },
        patched: vi.fn(),
        closeRuntime: vi.fn(async () => {}),
        deviceName: vi.fn((id: string) => names[id]),
        selfName: vi.fn(() => names[device()]),
      };
      setTaskMoveHost(host as unknown as TaskMoveHost);
    });
    const startMove = (move: { autoContinue: boolean; whenRunning?: 'wait' | 'stop' }) =>
      requestTaskMigration({ action: 'start', sessionId: 'fork', targetDeviceId: 'B', move });
    const whileLocked = (run: () => Promise<unknown>) =>
      withCrossProcessLock(
        path.join(migrationScope().root, 'source-fork.lock'),
        { label: 'test', waitMs: 0 },
        async (lock) => {
          expect(lock.held).toBe(true);
          await run();
        },
      );
    async function moved() {
      await vi.waitFor(
        async () => {
          const status = await requestTaskMigration({ action: 'status', sessionId: 'fork' });
          expect(status.stage).toBe('complete');
          expect(migrationScope().read('fork')).toMatchObject({ finalized: true });
        },
        { timeout: process.platform === 'win32' ? 60_000 : 5_000 },
      );
      return requestTaskMigration({ action: 'status', sessionId: 'fork' });
    }

    it.each(['unchanged', 'child', 'parent', 'after-divider', 'restore', 'dispatch'] as const)(
      'explicit project arrival rechecks %s before resuming',
      async (edge) => {
        const { db, parent } = await registerProject();
        try {
          host.continueTask.mockRejectedValue(new Error('temporarily unavailable'));
          await requestTaskMigration({
            action: 'start',
            sessionId: 'fork',
            targetDeviceId: 'B',
            targetProject: parent,
            move: { autoContinue: true },
          });
          const target = (await moved()).targetSessionId!;
          await vi.waitFor(() => expect(host.continueTask).toHaveBeenCalledTimes(1));
          await state.context.run({ device: 'B' }, async () => {
            const receipt = migrationScope().readIncoming(target)!;
            expect(receipt.stage).toBe('active');
            expect(receipt.move?.continued).toBeUndefined();
            expect(receipt.move?.divided).toBe(true);
            if (edge === 'unchanged') {
              state.revoked = true;
              host.continueTask.mockClear();
              await recoverTaskMoveArrivals();
              expect(host.continueTask).not.toHaveBeenCalled();
              expect(migrationScope().readIncoming(target)).toEqual(receipt);
              state.revoked = false;
            }
            const child = receipt.workingDir;
            expect(await fs.readFile(path.join(child, 'draft'), 'utf8')).toBe('original');
            const replace = async () => {
              const dir = edge === 'parent' ? parent : child;
              await fs.rename(dir, dir + '-old');
              await fs.mkdir(child, { recursive: true });
              await fs.writeFile(path.join(child, 'unrelated'), 'different project');
            };
            if (edge === 'child' || edge === 'parent') await replace();
            if (edge === 'after-divider') {
              migrationScope().save({ ...receipt, move: { ...receipt.move!, divided: undefined } });
              host.writeDivider.mockImplementationOnce(replace);
            }
            const enqueue = vi.fn();
            const duringResume = edge === 'restore' || edge === 'dispatch';
            let interrupt = true;
            host.continueTask.mockClear().mockImplementation(async () => {
              const swap = interrupt;
              interrupt = false;
              const check = await prepareMoveContinuation(async () => {
                if (edge === 'restore' && swap) await replace();
              });
              if (edge === 'dispatch' && swap) await replace();
              check?.();
              enqueue();
            });
            db.exec('UPDATE recent_workdirs SET last_used_at = 2');
            await recoverTaskMoveArrivals();
            const continued = migrationScope().readIncoming(target)?.move?.continued;
            expect(host.continueTask).toHaveBeenCalledTimes(
              edge === 'unchanged' || duringResume ? 1 : 0,
            );
            expect(enqueue).toHaveBeenCalledTimes(edge === 'unchanged' ? 1 : 0);
            expect(!!continued).toBe(edge === 'unchanged');
            if (edge !== 'unchanged') {
              const dir = edge === 'parent' ? parent : child;
              await fs.rename(dir, dir + '-other');
              await fs.rename(dir + '-old', dir);
              expect(await fs.readFile(path.join(child, 'draft'), 'utf8')).toBe('original');
              await recoverTaskMoveArrivals();
              await recoverTaskMoveArrivals();
              expect(host.continueTask).toHaveBeenCalledTimes(duringResume ? 2 : 1);
              expect(enqueue).toHaveBeenCalledOnce();
              expect(migrationScope().readIncoming(target)?.move?.continued).toBe(true);
            }
            expect(state.imports).toHaveBeenCalledTimes(1);
          });
        } finally {
          db.close();
        }
      },
    );

    it.each(['opened', 'evicted', 'restart', 'member', 'revoked', 'database'] as const)(
      'explicit project first activation after SQLite commit: %s',
      async edge => {
        const project = await registerProject(true);
        const { parent } = project;
        let db = project.db;
        const target = state.dbs.get('B')!;
        Object.assign(target, { withMemberDatabase: (read: (handle: Database.Database) => unknown) => read(db) });
        target.query.mockImplementation(async (sql: string) => sql.includes('recent_workdirs') ? db.prepare(sql).all() : []);
        target.queryOne.mockImplementation(async (sql: string, args: string[]) => db.prepare(sql).get(...args));
        const restart = edge !== 'opened' && edge !== 'evicted';
        try {
          if (edge === 'member') await team();
          state.afterImport = () => {
            const insert = db.prepare('INSERT INTO sessions VALUES (?, ?, NULL, NULL, ?, ?)');
            db.transaction(() => {
              for (const row of state.rows.get('B')!.values())
                insert.run(row.id, row.workingDir, row.status, row.source);
            })();
            db.exec('UPDATE recent_workdirs SET last_used_at = 2');
            if (edge !== 'opened') addNewerProjects(db, parent);
            if (restart) throw Object.assign(new Error('lost commit'), { code: 'DB_TRANSPORT_OUTCOME_UNKNOWN' });
          };
          await requestTaskMigration({
            action: 'start', sessionId: 'fork', targetDeviceId: 'B', targetProject: parent,
            move: { autoContinue: false },
          });
          const result = await settled();
          const id = result.targetSessionId!;
          const read = () => state.context.run({ device: 'B' }, () => migrationScope().readIncoming(id)!);
          expect(state.imports).toHaveBeenCalledOnce();
          const count = () => db.prepare('SELECT COUNT(*) AS n FROM sessions').get();
          expect(count()).toEqual({ n: edge === 'member' ? 3 : 1 });
          if (restart) {
            expect(result.stage).toBe('transferring');
            const pending = read();
            expect(pending).toMatchObject({ stage: 'receiving', commitPending: true });
            const file = db.name;
            db.close();
            if (edge === 'database') {
              await fs.rename(file, file + '.saved');
              await fs.copyFile(file + '.saved', file);
            }
            db = new Database(file, { fileMustExist: true });
            state.context.run({ device: 'B' }, () => migrationScope().save({
              ...pending, commitWriter: { pid: process.pid, nonce: 'prior-run' },
            }));
            const original = read();
            const uploads = state.uploadDestinations.length;
            if (edge !== 'restart') {
              state.revoked = edge === 'revoked';
              if (edge === 'member')
                db.prepare("UPDATE sessions SET agent_device_id = 'other' WHERE id = ?").run(pending.workers![0].sessionId);
              await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
              expect((await settled()).stage).toBe('transferring');
              expect(read()).toEqual(original);
              expect(host.closeRuntime).not.toHaveBeenCalled();
              expect(state.created).not.toHaveBeenCalled();
              state.revoked = false;
              if (edge === 'member') db.exec('UPDATE sessions SET agent_device_id = NULL');
              if (edge === 'database') {
                db.close();
                await fs.rename(file, file + '.other');
                await fs.rename(file + '.saved', file);
                db = new Database(file, { fileMustExist: true });
              }
            }
            await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
            expect((await settled()).stage).toBe('complete');
            expect(state.uploadDestinations).toHaveLength(uploads);
          } else expect(result.stage).toBe('complete');
          await moved();
          expect(read().stage).toBe('active');
          expect(state.imports).toHaveBeenCalledOnce();
          expect(state.created).toHaveBeenCalledTimes(edge === 'member' ? 3 : 1);
          expect(host.closeRuntime).toHaveBeenCalledTimes(edge === 'member' ? 3 : 1);
        } finally {
          if (db.open) db.close();
        }
      },
    );

    it.each(['unchanged', 'child'] as const)(
      'explicit project lost receive acknowledgement with %s',
      async (edge) => {
        const { db, parent } = await registerProject();
        try {
          state.loseReply = 'receive';
          await requestTaskMigration({
            action: 'start',
            sessionId: 'fork',
            targetDeviceId: 'B',
            targetProject: parent,
            move: { autoContinue: false },
          });
          const status = await settled();
          expect(status).toMatchObject({ stage: 'transferring', confirming: true });
          const target = status.targetSessionId!;
          const incoming = state.context.run({ device: 'B' }, () =>
            migrationScope().readIncoming(target)!,
          );
          expect(incoming.stage).toBe('active');
          const child = incoming.workingDir;
          expect(await fs.readFile(path.join(child, 'draft'), 'utf8')).toBe('original');
          if (edge === 'child') {
            await fs.rename(child, child + '-old');
            await fs.mkdir(child);
            await fs.writeFile(path.join(child, 'unrelated'), 'different project');
            await state.context.run({ device: 'B', peer: 'A' }, async () => {
              for (const request of [
                state.lastReceive,
                { action: 'receipt', id: target, sourceSessionId: 'fork' },
                { action: 'cancel-receive', id: target, sourceSessionId: 'fork' },
              ])
                await expect(requestTaskMigration(request)).rejects.toThrow('MIGRATION_TARGET_UNKNOWN');
              expect(migrationScope().readIncoming(target)).toEqual(incoming);
            });
            expect(await fs.readFile(path.join(child, 'unrelated'), 'utf8')).toBe('different project');
          } else {
            db.exec('UPDATE recent_workdirs SET last_used_at = 2');
            addNewerProjects(db, parent);
          }
          await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
          const result = await settled();
          expect(state.imports).toHaveBeenCalledTimes(1);
          expect(result.stage).toBe(edge === 'unchanged' ? 'complete' : 'transferring');
          if (edge === 'child') {
            expect(host.closeRuntime).not.toHaveBeenCalled();
            expect(readTaskMoveState('fork')?.state).toBe('moving');
            await fs.rename(child, child + '-other');
            await fs.rename(child + '-old', child);
            await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
            await moved();
            expect(host.closeRuntime).toHaveBeenCalledTimes(1);
            expect(state.imports).toHaveBeenCalledTimes(1);
          }
        } finally {
          db.close();
        }
      },
    );

    it('explicit project receipt checks registration and every member, including separate worker folders', async () => {
      const { db, parent } = await registerProject();
      try {
        await team();
        await requestTaskMigration({
          action: 'start',
          sessionId: 'fork',
          targetDeviceId: 'B',
          targetProject: parent,
          move: { autoContinue: false },
        });
        const id = (await moved()).targetSessionId!;
        await state.context.run({ device: 'B', peer: 'A' }, async () => {
          const query = () => requestTaskMigration({ action: 'receipt', id, sourceSessionId: 'fork' });
          const receipt = migrationScope().readIncoming(id)!;
          const worker = receipt.workers!.find((member) => member.workingDir !== receipt.workingDir)!;
          const row = state.rows.get('B')!.get(worker.sessionId)!;
          row.workingDir = receipt.workingDir;
          await expect(query()).rejects.toThrow('MIGRATION_TARGET_UNKNOWN');
          row.workingDir = worker.workingDir;
          await fs.rename(worker.workingDir, worker.workingDir + '-old');
          await fs.mkdir(worker.workingDir);
          await expect(query()).rejects.toThrow('MIGRATION_TARGET_UNKNOWN');
          await fs.rmdir(worker.workingDir);
          await fs.rename(worker.workingDir + '-old', worker.workingDir);
          db.exec('UPDATE recent_workdirs SET rowid = 2');
          await expect(query()).rejects.toThrow('MIGRATION_TARGET_UNKNOWN');
          db.exec('UPDATE recent_workdirs SET rowid = 1');
          await expect(query()).resolves.toMatchObject({ stage: 'active' });
          expect(state.imports).toHaveBeenCalledOnce();
        });
      } finally {
        db.close();
      }
    });

    it.each([false, true])('guards explicit project move finalization with replacement=%s', async replace => {
      const { db, parent } = await registerProject();
      try {
        if (replace) state.archiveDownloadGate = async () => {
          await fs.rename(parent, parent + '-old');
          await fs.mkdir(parent);
        };
        await requestTaskMigration({
          action: 'start', sessionId: 'fork', targetDeviceId: 'B', targetProject: parent,
          move: { autoContinue: false },
        });
        if (replace) {
          expect((await settled()).stage).toBe('transferring');
          expect(host.closeRuntime).not.toHaveBeenCalled();
          expect(state.imports).not.toHaveBeenCalled();
          expect(await fs.readdir(parent)).toEqual([]);
          await expect(requestTaskMigration({ action: 'cancel', sessionId: 'fork' }))
            .resolves.toMatchObject({ stage: 'cancelled' });
          expect(readTaskMoveState('fork')).toBeNull();
        } else {
          const done = await moved();
          const child = state.rows.get('B')!.get(done.targetSessionId!)!.workingDir as string;
          expect(path.dirname(child)).toBe(parent);
          expect(await fs.readFile(path.join(child, 'draft'), 'utf8')).toBe('original');
          expect(host.closeRuntime).toHaveBeenCalledExactlyOnceWith('fork');
        }
        expect(await fs.readFile(path.join(replace ? parent + '-old' : parent, 'keep'), 'utf8')).toBe('previous');
      } finally {
        db.close();
      }
    });

    let currentPair: Record<string, any>;
    let currentGoals: Record<string, Map<string, Record<string, unknown>>> | null = null;
    let beforeSettle: ((id: string) => Promise<void>) | undefined;
    const bindingScenarios = ['unchanged', 'edited', 'during-settle', 'replaced', 'added', 'legacy', 'normal', 'restart'] as const;
    it.each(bindingScenarios)('settles moved automations by what was packed when the source changes them (%s)', scenario =>
      settleMovedBindings(scenario, false));
    it.each(bindingScenarios)('settles automations of a task moved into an existing project without touching edited ones (%s)', scenario =>
      settleMovedBindings(scenario, true));
    async function settleMovedBindings(scenario: typeof bindingScenarios[number], intoProject: boolean) {
      const { default: Database } = await import('better-sqlite3');
      const { drizzle } = await import('drizzle-orm/better-sqlite3');
      const { getTableConfig, SQLiteTable } = await import('drizzle-orm/sqlite-core');
      const { is } = await import('drizzle-orm');
      const schema = await import('../../localDb/schema');
      const { Scheduler } = await import('@cindy/maker-scheduler');
      const { DrizzleScheduleStorage } = await import('../../scheduler-host/storage');
      const { createScheduleOperations, settleMovedSchedule } = await import('../../maker-ipc/scheduleOperationsCore');
      const make = () => {
        const raw = new Database(':memory:');
        for (const table of Object.values(schema)) {
          if (!is(table, SQLiteTable)) continue;
          const { name, columns } = getTableConfig(table);
          if (!/^schedule|^sessions$/.test(name)) continue;
          raw.exec('CREATE TABLE IF NOT EXISTS "' + name + '" (' + columns.map(c => '"' + c.name + '" ' + c.getSQLType() +
            (c.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
        }
        const db = drizzle(raw, { schema });
        const storage = new DrizzleScheduleStorage(() => db as never, vi.fn());
        const scheduler = new Scheduler({ storage, runner: { fire: vi.fn() } });
        const ops = createScheduleOperations({ withScheduler: fn => fn({ storage, scheduler }),
          isRemoteInvoke: () => false, hookPathDeps: {} as never, broadcast() {}, warn() {} });
        return { raw, storage, scheduler, ops };
      };
      const a = make();
      const b = make();
      currentPair = { A: a, B: b };
      beforeSettle = undefined;
      const here = () => currentPair[device()];
      a.raw.prepare("INSERT INTO sessions (id, status, agent_kind) VALUES (?, 'active', 'acp')").run('fork');
      const existing = intoProject ? await registerProject() : null;
      const goalRecord = { status: 'active', objective: 'Ship it', budgetTokens: null, maxTurns: 20, noProgressLimit: 3,
        turnsUsed: 4, tokensUsed: 1200, startedAt: 1000 };
      currentGoals = existing ? { A: new Map([['fork', goalRecord]]), B: new Map() } : null;
      const goalsHere = () => currentGoals![device()];
      const goalController = {
        getStatus: async (id: string) => {
          const goal = goalsHere().get(id);
          return goal ? { sessionId: id, ...goal } : null;
        },
        pauseGoal: async (id: string, reason: string) => {
          goalsHere().set(id, { ...goalsHere().get(id), status: 'paused', lastReason: reason });
        },
        settleMovedGoal: async (id: string, decide: (state: Record<string, unknown> | null) => string, reason: string) => {
          const goal = goalsHere().get(id);
          if (decide(goal ? { sessionId: id, ...goal } : null) !== 'pause') return 'kept';
          goalsHere().set(id, { ...goal, status: 'paused', lastReason: reason });
          return 'paused';
        },
        importMovedGoal: async (input: { sessionId: string }) => {
          if (goalsHere().has(input.sessionId)) return false;
          const { sessionId: _id, ...goal } = input;
          goalsHere().set(input.sessionId, goal);
          return true;
        },
        resumeGoal: async () => {},
      };
      try {
        vi.doMock('../../maker-ipc/schedule', () => ({
          scheduleHostAccess: {
            list: () => here().scheduler.list(),
            settleMoved: async (id: string, decide: Parameters<typeof settleMovedSchedule>[3]) => {
              await beforeSettle?.(id);
              return settleMovedSchedule(fn => fn({ storage: here().storage, scheduler: here().scheduler }),
                { broadcast() {}, warn() {} }, id, decide);
            },
            restoreMoved: (input: any, move: any) => {
              here().raw.prepare("INSERT OR IGNORE INTO sessions (id, status, agent_kind) VALUES (?, 'active', 'acp')").run(input.targetSessionId);
              return here().scheduler.restoreMovedSchedule(input, move);
            },
          },
          pauseScheduleClearingUnread: (id: string) => here().scheduler.pause(id),
        }));
        vi.doMock('../../goal-host', () => ({ getGoalController: () => currentGoals ? goalController : null }));
        vi.doMock('../../hook-control/taskCards', () => ({ hasOfficialBoundTask: () => false }));
        vi.doMock('../../device-link/sharedTaskRuntime', () => ({ closeSharedTaskForTask: vi.fn() }));
        vi.doMock('../../im/shared/orchestrator', () => ({ getImOrchestrator: vi.fn() }));
        vi.doMock('../../im/shared/taskMoveNotice', () => ({ taskMoveImNotice: vi.fn() }));
        const real = await import('../moveBindings');
        host.bindings.list.mockImplementation(real.listTaskMoveBindings);
        host.bindings.pack.mockImplementation((ids: string[]) => real.packTaskMoveBindings(ids));
        host.bindings.restore.mockImplementation(real.restoreTaskMoveBindings);
        host.bindings.settle.mockImplementation(real.settleTaskMoveBindings);
        const base = { prompt: 'check in', kind: 'cron', timezone: 'UTC', agentKind: 'acp', useWorktree: false,
          targetSessionId: 'fork', notify: { desktop: false, feishu: false }, recurring: true } as const;
        const original = await a.scheduler.create({ ...base, name: 'Weekly', cronExpr: '0 9 * * 1' });
        const daily = scenario === 'restart' ? await a.scheduler.create({ ...base, name: 'Daily', cronExpr: '0 9 * * *' }) : null;
        if (scenario !== 'normal') state.loseReply = 'receive';
        if (existing) await requestTaskMigration({
          action: 'start', sessionId: 'fork', targetDeviceId: 'B', targetProject: existing.parent, move: { autoContinue: false },
        });
        else await startMove({ autoContinue: false });
        let result: Awaited<ReturnType<typeof requestTaskMigration>>;
        let kept: string | null = null;
        let added: string | null = null;
        const edited = 'Edited after receipt loss';
        if (scenario === 'normal') result = await moved();
        else {
          expect(await settled()).toMatchObject({ stage: 'transferring', confirming: true });
          expect(readTaskMoveState('fork')?.state).toBe('moving');
          const pending = migrationScope().read('fork');
          if (pending?.kind !== 'outgoing') throw new Error('Expected an outgoing move');
          expect(pending.bindingBasis?.schedules.map(item => item.id)).toEqual([original.id, ...(daily ? [daily.id] : [])]);
          const editGoal = () => currentGoals?.A.set('fork', { ...currentGoals.A.get('fork'), objective: 'Ship it later' });
          if (scenario === 'edited' || scenario === 'restart') {
            await a.ops['maker:schedule:update'](original.id, { name: edited });
            editGoal();
            kept = original.id;
          }
          if (scenario === 'during-settle') beforeSettle = async id => {
            beforeSettle = undefined;
            await a.ops['maker:schedule:update'](id, { name: edited });
            editGoal();
            kept = id;
          };
          if (scenario === 'replaced') {
            await a.ops['maker:schedule:delete'](original.id);
            added = (await a.scheduler.create({ ...base, name: 'Weekly', cronExpr: '0 9 * * 1' })).id;
          }
          if (scenario === 'added') added = (await a.scheduler.create({ ...base, name: 'Added', cronExpr: '0 9 * * 2' })).id;
          if (scenario === 'legacy') {
            const { bindingBasis: _basis, ...legacy } = pending;
            migrationScope().save(legacy);
            kept = original.id;
          }
          result = await requestTaskMigration({ action: 'cancel', sessionId: 'fork' });
        }
        const record = migrationScope().read('fork');
        if (record?.kind !== 'outgoing') throw new Error('Expected an outgoing move');
        expect(record).toMatchObject({ stage: 'complete', finalized: true });
        expect(syncFs.existsSync(path.join(migrationScope().root, 'outgoing', record.id))).toBe(false);
        expect((await b.scheduler.list()).map(x => x.name).sort()).toEqual(['Weekly', ...(daily ? ['Daily'] : [])].sort());
        expect(state.imports).toHaveBeenCalledTimes(1);
        expect(readTaskMoveState('fork')?.state).toBe('moved');
        const source = async () => (await a.scheduler.list()).map(x => [x.id, x.name, x.status]).sort();
        const expectedSource = [
          ...(kept ? [[kept, scenario === 'legacy' ? 'Weekly' : edited, 'active']] : []),
          ...(added ? [[added, scenario === 'added' ? 'Added' : 'Weekly', 'active']] : []),
        ].sort();
        expect(await source()).toEqual(expectedSource);
        const movedNames = [...(kept ? [] : ['Weekly']), ...(daily ? ['Daily'] : [])];
        const goalKept = ['edited', 'restart', 'during-settle', 'legacy'].includes(scenario);
        const goalMoved = existing && !goalKept ? [{ kind: 'goal', moves: true }] : [];
        expect(result.movedBindings ?? []).toEqual([...movedNames.map(name => ({ kind: 'schedule', name, moves: true })), ...goalMoved]);
        expect(result.pausedBindings ?? []).toEqual([]);
        if (scenario === 'restart') {
          migrationScope().save({ ...record, finalized: undefined, movedBindings: undefined, pausedBindings: undefined });
          host.bindings.settle.mockClear();
          await vi.waitFor(async () => {
            await requestTaskMigration({ action: 'status', sessionId: 'fork' });
            expect(migrationScope().read('fork')).toMatchObject({ finalized: true });
          });
          expect(host.bindings.settle).toHaveBeenCalledOnce();
          expect(await source()).toEqual(expectedSource);
          expect((await requestTaskMigration({ action: 'status', sessionId: 'fork' })).movedBindings)
            .toEqual([{ kind: 'schedule', name: 'Daily', moves: true }]);
          expect(state.imports).toHaveBeenCalledTimes(1);
        }
        if (existing) {
          expect(await fs.readFile(path.join(existing.parent, 'keep'), 'utf8')).toBe('previous');
          const incoming = state.context.run({ device: 'B' }, () => migrationScope().readIncoming(record.targetSessionId)!);
          expect(path.dirname(incoming.workingDir)).toBe(existing.parent);
          expect(incoming.selectedProject).toMatchObject({ project: existing.parent });
          expect(await fs.readFile(path.join(incoming.workingDir, 'draft'), 'utf8')).toBe('original');
          expect(host.closeRuntime.mock.calls).toEqual(Array(scenario === 'restart' ? 2 : 1).fill(['fork']));
          expect(currentGoals!.A.get('fork')).toMatchObject(goalKept
            ? { status: 'active', objective: scenario === 'legacy' ? 'Ship it' : 'Ship it later' }
            : { status: 'paused', objective: 'Ship it', lastReason: 'paused: task moved to another computer' });
          const arrived = currentGoals!.B.get(record.targetSessionId);
          expect(arrived).toMatchObject({ status: 'paused', objective: 'Ship it', lastReason: 'paused: task moved to this computer' });
        }
        const digests = (record.bindingBasis?.schedules ?? []).map(item => item.digest);
        expect(digests.length).toBe(scenario === 'legacy' ? 0 : daily ? 2 : 1);
        const targetFiles: string[] = [];
        const walk = (dir: string) => {
          for (const entry of syncFs.readdirSync(dir, { withFileTypes: true })) {
            const file = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(file);
            else targetFiles.push(syncFs.readFileSync(file, 'latin1'));
          }
        };
        walk(state.context.run({ device: 'B' }, () => migrationScope().root));
        expect(targetFiles.length).toBeGreaterThan(0);
        for (const text of targetFiles) {
          expect(text).not.toContain('bindingBasis');
          for (const digest of digests) expect(text).not.toContain(digest);
        }
      } finally {
        beforeSettle = undefined;
        currentGoals = null;
        existing?.db.close();
        for (const instance of [a, b]) {
          await instance.scheduler.stop();
          instance.raw.close();
        }
      }
    }

    it('moves the task, locks this copy for good and continues it on arrival', async () => {
      const goal = {
        sessionId: 'fork',
        objective: 'Ship it',
        status: 'active',
        budgetTokens: null,
        maxTurns: 20,
        noProgressLimit: null,
        turnsUsed: 2,
        tokensUsed: 10,
        startedAt: 1,
      };
      const basis = {
        schedules: ['s1', 's2'].map((id, index) => ({ id, digest: String(index).repeat(64), status: 'active',
          binding: { kind: 'schedule', name: index ? 'Hourly' : 'Nightly', moves: true } })),
        goals: [{ sessionId: 'fork', digest: 'f'.repeat(64) }],
      };
      host.bindings.pack.mockResolvedValue({
        bundle: {
          schedules: [
            { id: 's1', sessionId: 'fork', paused: false, input: { name: 'Nightly' } },
            { id: 's2', sessionId: 'fork', paused: false, input: { name: 'Hourly' } },
          ],
          goals: [goal],
        },
        basis,
      });
      host.bindings.restore.mockResolvedValue({ schedules: ['s1'], goals: ['fork'] });
      host.bindings.settle.mockResolvedValue({
        moved: [
          { kind: 'schedule', name: 'Nightly', moves: true },
          { kind: 'goal', moves: true },
        ],
        paused: [{ kind: 'schedule', name: 'Hourly', reason: 'failed' }],
      });
      const started = await startMove({ autoContinue: true });
      expect(started).toMatchObject({ moving: true, targetDeviceName: 'Studio' });
      const done = await moved();
      const target = done.targetSessionId!;
      expect(done).toMatchObject({
        moving: true,
        movedBindings: [
          { kind: 'schedule', name: 'Nightly', moves: true },
          { kind: 'goal', moves: true },
        ],
        pausedBindings: [{ kind: 'schedule', name: 'Hourly', reason: 'failed' }],
      });
      expect(host.bindings.pack).toHaveBeenCalledWith(['fork'], target);
      expect(host.bindings.restore).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ goals: [goal] }),
        new Map([['fork', {
          sessionId: target,
          folders: { from: path.join(state.root, 'shared'), to: expect.any(String) },
        }]]),
      );
      expect(host.bindings.settle).toHaveBeenCalledWith(['fork'], {
        schedules: ['s1'],
        goals: ['fork'],
      }, basis);
      expect(JSON.stringify(host.bindings.restore.mock.calls[0][0])).not.toContain('f'.repeat(64));
      expect(host.closeRuntime).toHaveBeenCalledExactlyOnceWith('fork');
      expect(host.writeDivider).toHaveBeenCalledWith('fork', `task-move:${target}:out`, {
        direction: 'out',
        from: 'Laptop',
        to: 'Studio',
      });
      await vi.waitFor(() =>
        expect(host.continueTask).toHaveBeenCalledWith(
          target,
          `task-move-continue:${target}`,
          expect.stringContaining('moved from "Laptop" to this computer ("Studio")'),
        ),
      );
      expect(host.writeDivider).toHaveBeenCalledWith(
        target,
        `task-move:${target}:in`,
        expect.objectContaining({ direction: 'in', from: 'Laptop', to: 'Studio' }),
      );
      expect(readTaskMoveState('fork')).toEqual({
        state: 'moved',
        deviceId: 'B',
        deviceName: 'Studio',
        sessionId: target,
      });
      expect(() => assertTaskAcceptsInput('fork')).toThrow(/TASK_MOVED/);
      expect(() => assertTaskAcceptsInput('sibling')).not.toThrow();
      await expect(startMove({ autoContinue: true })).rejects.toThrow('MIGRATION_TASK_MOVED');
      expect(
        (await requestTaskMigration({ action: 'move-info', sessionId: 'fork' })).moveInfo,
      ).toMatchObject({ blocked: 'MIGRATION_TASK_MOVED' });
      expect(host.patched).toHaveBeenCalledWith('fork');
      await vi.waitFor(() => expect(host.bindings.resumeGoals).toHaveBeenCalledWith([target]));
      await requestTaskMigration({ action: 'status', sessionId: 'fork' });
      expect(host.bindings.settle).toHaveBeenCalledTimes(1);
    });

    it('leaves the moved task waiting for the next message when asked to', async () => {
      await startMove({ autoContinue: false });
      const done = await moved();
      expect(done.pausedBindings).toEqual([]);
      const target = done.targetSessionId!;
      await vi.waitFor(() =>
        expect(host.writeDivider).toHaveBeenCalledWith(
          target,
          `task-move:${target}:in`,
          expect.anything(),
        ),
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(host.continueTask).not.toHaveBeenCalled();
    });

    it('recovers an unfinished arrival at startup without replaying completed steps', async () => {
      host.bindings.pack.mockResolvedValue({
        bundle: {
          schedules: [],
          goals: [{
            sessionId: 'fork', objective: 'Run checks', status: 'paused',
            budgetTokens: null, maxTurns: 20, noProgressLimit: null,
            turnsUsed: 2, tokensUsed: 10, startedAt: 1,
          }],
        },
        basis: { schedules: [], goals: [] },
      });
      host.bindings.restore.mockResolvedValue({ schedules: [], goals: ['fork'] });
      host.continueTask.mockRejectedValue(new Error('temporarily unavailable'));
      await startMove({ autoContinue: true });
      const target = (await moved()).targetSessionId!;
      await vi.waitFor(() => expect(host.continueTask).toHaveBeenCalled());
      await state.context.run({ device: 'B' }, async () => {
        expect(migrationScope().readIncoming(target)?.move).toMatchObject({ divided: true });
        expect(migrationScope().readIncoming(target)?.move?.continued).toBeUndefined();
        host.continueTask.mockResolvedValue(undefined);
        await recoverTaskMoveArrivals();
        expect(migrationScope().readIncoming(target)?.move?.continued).toBe(true);
        await recoverTaskMoveArrivals();
      });
      expect(host.continueTask).toHaveBeenCalledTimes(2);
      expect(host.continueTask.mock.calls[0]).toEqual(host.continueTask.mock.calls[1]);
      expect(host.writeDivider.mock.calls.filter(([id]) => id === target)).toHaveLength(1);
      expect(host.bindings.resumeGoals).not.toHaveBeenCalled();
    });

    it('moves after the turn finishes even when the initiating IPC frame has changed', async () => {
      state.boundaryBusy = true;
      const info = await requestTaskMigration({ action: 'move-info', sessionId: 'fork' });
      expect(info.moveInfo).toMatchObject({ running: true, bindings: [] });
      const { ipcMain } = await import('electron');
      const handler = vi.mocked(ipcMain.handle).mock.calls
        .findLast(([channel]) => channel === TASK_MIGRATION_LOCAL_CHANNEL)![1];
      const event = { senderFrame: {} };
      const waiting = await handler(event as never, null, {
        action: 'start', sessionId: 'fork', targetDeviceId: 'B', move: { autoContinue: true },
      });
      expect(waiting).toMatchObject({ stage: 'preparing', waitingForTurn: true });
      expect(readTaskMoveState('fork')).toBeNull();
      await new Promise((resolve) => setImmediate(resolve));
      expect(state.snapshot).not.toHaveBeenCalled();
      event.senderFrame = {};
      state.boundaryBusy = false;
      idle('fork');
      await vi.waitFor(() => expect(state.snapshot).toHaveBeenCalledTimes(1));
      expect((await moved()).waitingForTurn).toBeUndefined();
    });

    it('finishes a direct move when the initiating IPC frame changes during transfer', async () => {
      const { ipcMain } = await import('electron');
      const handler = vi.mocked(ipcMain.handle).mock.calls
        .findLast(([channel]) => channel === TASK_MIGRATION_LOCAL_CHANNEL)![1];
      const event = { senderFrame: {} };
      state.archiveDownloadGate = vi.fn(async () => { event.senderFrame = {}; });

      await handler(event as never, null, {
        action: 'start', sessionId: 'fork', targetDeviceId: 'B', move: { autoContinue: false },
      });

      await vi.waitFor(
        () => expect(migrationScope().read('fork')).toMatchObject({ stage: 'complete', finalized: true }),
        { timeout: process.platform === 'win32' ? 60_000 : 5_000 },
      );
      expect(state.archiveDownloadGate).toHaveBeenCalledOnce();
      expect(host.bindings.settle).toHaveBeenCalledOnce();
    });

    it('finishes status-triggered settlement when the polling IPC frame changes', async () => {
      await startMove({ autoContinue: false });
      await moved();
      await vi.waitFor(async () =>
        expect(await requestTaskMigration({ action: 'status', sessionId: 'fork' })).toMatchObject({ running: false }),
      );
      const journal = migrationScope();
      const record = journal.read('fork');
      if (record?.kind !== 'outgoing') throw new Error('Expected an outgoing move');
      journal.save({ ...record, finalized: undefined });
      host.bindings.settle.mockClear();
      const { ipcMain } = await import('electron');
      const handler = vi.mocked(ipcMain.handle).mock.calls
        .findLast(([channel]) => channel === TASK_MIGRATION_LOCAL_CHANNEL)![1];
      const event = { senderFrame: {} };
      host.writeDivider.mockImplementation(async (sessionId) => {
        if (sessionId === 'fork') event.senderFrame = {};
      });

      await handler(event as never, null, { action: 'status', sessionId: 'fork' });

      await vi.waitFor(() => expect(journal.read('fork')).toMatchObject({ finalized: true }));
      expect(host.bindings.settle).toHaveBeenCalledOnce();
    });

    it('keeps cancellation busy only for the committing record until the source lock returns', async () => {
      state.boundaryBusy = true;
      const waiting = await startMove({ autoContinue: false });
      const journal = migrationScope();
      const file = path.join(journal.root, 'source-fork.lock');
      const status = () => requestTaskMigration({ action: 'status', sessionId: 'fork' });
      const entered = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const rename = fs.rename;
      const hold = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (from === file && String(to).startsWith(file + '.release-')) {
          entered.resolve();
          await finish.promise;
        }
        return rename(from, to);
      });
      try {
        host.hasInputSince.mockResolvedValue(true);
        state.boundaryBusy = false;
        idle('fork');
        await entered.promise;
        expect(syncFs.existsSync(file)).toBe(true);
        const old = journal.read('fork')!;
        expect(old).toMatchObject({ stage: 'cancelled', id: waiting.targetSessionId });
        const projected = await status();
        await expect(requestTaskMigration({ action: 'retry', sessionId: 'fork' })).rejects.toThrow('MIGRATION_TASK_BUSY');
        await expect(startMove({ autoContinue: false })).rejects.toThrow('MIGRATION_TASK_BUSY');
        expect(journal.read('fork')).toEqual(old);
        await state.context.run({ device: 'C' }, async () => {
          migrationScope().save(old);
          expect(await status()).toMatchObject({ stage: 'cancelled', running: false });
        });
        const original = state.dbs.get('A')!;
        state.dbs.set('A', state.dbs.get('C')!);
        try {
          expect(await status()).toMatchObject({ stage: 'cancelled', running: false });
        } finally { state.dbs.set('A', original); }
        expect(projected).toMatchObject({ stage: 'cancelled', running: true });
        expect(projected.cancellable).toBeUndefined();
      } finally {
        finish.resolve();
        hold.mockRestore();
        await vi.waitFor(() => expect(syncFs.existsSync(file)).toBe(false));
      }
      expect(await settled()).toMatchObject({ stage: 'cancelled', running: false });
      host.hasInputSince.mockResolvedValue(false);
      const next = await startMove({ autoContinue: false });
      expect(next.targetSessionId).not.toBe(waiting.targetSessionId);
      expect(await moved()).toMatchObject({ targetSessionId: next.targetSessionId });
      expect(state.imports).toHaveBeenCalledOnce();
    });

    it('keeps the task here when the user writes to it before the turn ends', async () => {
      state.boundaryBusy = true;
      await startMove({ autoContinue: true });
      host.hasInputSince.mockResolvedValue(true);
      let duringCommit: ReturnType<typeof requestTaskMigration> | undefined;
      host.patched.mockImplementationOnce(() => {
        duringCommit = requestTaskMigration({ action: 'status', sessionId: 'fork' });
      });
      state.boundaryBusy = false;
      idle('fork');
      await vi.waitFor(async () =>
        expect(await requestTaskMigration({ action: 'status', sessionId: 'fork' })).toMatchObject(
          { stage: 'cancelled', error: 'MIGRATION_KEPT_HERE' },
        ),
      );
      expect(await duringCommit).toMatchObject({ stage: 'cancelled', running: true });
      expect(await settled()).toMatchObject({ stage: 'cancelled', running: false });
      expect(host.hasInputSince).toHaveBeenCalledWith(['fork'], expect.any(Number));
      expect(state.snapshot).not.toHaveBeenCalled();
      expect(readTaskMoveState('fork')).toBeNull();
      expect(state.imports).not.toHaveBeenCalled();
    });

    it('keeps the task here when new input arrives during the idle check', async () => {
      state.boundaryBusy = true;
      await startMove({ autoContinue: true });
      state.drain.mockImplementationOnce(async () => {
        host.hasInputSince.mockResolvedValue(true);
      });
      state.boundaryBusy = false;
      idle('fork');
      await vi.waitFor(async () =>
        expect(await requestTaskMigration({ action: 'status', sessionId: 'fork' })).toMatchObject(
          { stage: 'cancelled', error: 'MIGRATION_KEPT_HERE' },
        ),
      );
      expect(state.drain).toHaveBeenCalled();
      expect(state.snapshot).not.toHaveBeenCalled();
    });

    const queued = JSON.stringify([{
      clientId: 'queued', text: 'pending', persistedContent: '"pending"', chatMessage: {},
      createOpts: { agentKind: 'claude-code' },
    }]);

    it('lets queued messages finish first, then moves without asking again', async () => {
      const row = state.rows.get('A')!.get('fork')!;
      row.payload = queued;
      state.boundaryBusy = true;
      host.hasInputSince.mockResolvedValue(true);
      expect(
        (await requestTaskMigration({ action: 'move-info', sessionId: 'fork' })).moveInfo,
      ).toMatchObject({ running: true, queued: true });
      expect(await startMove({ autoContinue: false, whenRunning: 'stop' })).toMatchObject({
        waitingForTurn: true, waitingFor: 'queue',
      });
      expect(host.stopTurn).not.toHaveBeenCalled();
      state.boundaryBusy = false;
      idle('fork');
      await vi.waitFor(() => expect(state.drain).toHaveBeenCalled());
      await new Promise((resolve) => setImmediate(resolve));
      expect(migrationScope().read('fork')).toMatchObject({ stage: 'preparing', waitingFor: 'queue' });
      expect(state.snapshot).not.toHaveBeenCalled();
      row.payload = '[]';
      idle('fork');
      expect(await moved()).not.toHaveProperty('waitingFor');
    });

    it.each([true, false])('takes along queued messages that nothing will send (continue there=%s)', async (autoContinue) => {
      state.rows.get('A')!.get('fork')!.payload = queued;
      const { moveInfo } = await requestTaskMigration({ action: 'move-info', sessionId: 'fork' });
      expect(moveInfo).toMatchObject({ running: false, queued: true });
      expect(moveInfo).not.toHaveProperty('blocked');
      expect(await startMove({ autoContinue })).not.toHaveProperty('waitingForTurn');
      const target = (await moved()).targetSessionId!;
      if (autoContinue) {
        await vi.waitFor(() => expect(host.continueTask).toHaveBeenCalledOnce());
        expect(host.continueTask.mock.calls[0][0]).toBe(target);
        expect(host.continueTask.mock.calls[0][2]).toContain('1. pending');
        expect(state.arrivalNote).toBeUndefined();
      } else {
        expect(state.arrivalNote).toContain('1. pending');
        expect(host.continueTask).not.toHaveBeenCalled();
      }
    });

    it('leaves queued messages alone when the other computer could not pass them on', async () => {
      state.noAnyModelTarget = true;
      state.rows.get('A')!.get('fork')!.payload = queued;
      await expect(startMove({ autoContinue: true })).rejects.toThrow('MIGRATION_TASK_QUEUED');
      expect(readTaskMoveState('fork')).toBeNull();
    });

    it('keeps the old queue rules for a computer that takes any model but cannot pass queued messages on', async () => {
      state.noPartialMoveTarget = true;
      state.rows.get('A')!.get('fork')!.payload = queued;
      await expect(startMove({ autoContinue: true })).rejects.toThrow('MIGRATION_TASK_QUEUED');
      state.rows.get('A')!.get('fork')!.payload = '{not json';
      await expect(startMove({ autoContinue: true })).rejects.toThrow('MIGRATION_TASK_QUEUED');
      expect(readTaskMoveState('fork')).toBeNull();
    });

    it('still rejects an unreadable queue when the other computer could not pass it on', async () => {
      state.noAnyModelTarget = true;
      state.rows.get('A')!.get('fork')!.payload = '{not json';
      await expect(startMove({ autoContinue: true })).rejects.toThrow('MIGRATION_TASK_QUEUED');
      expect(readTaskMoveState('fork')).toBeNull();
    });

    it('refuses a queue that became unreadable meanwhile when the other computer cannot pass it on', async () => {
      state.noAnyModelTarget = true;
      state.boundaryBusy = true;
      await startMove({ autoContinue: false });
      state.rows.get('A')!.get('fork')!.payload = '{not json';
      state.boundaryBusy = false;
      idle('fork');
      await vi.waitFor(async () =>
        expect(await requestTaskMigration({ action: 'status', sessionId: 'fork' })).toMatchObject({
          stage: 'cancelled', error: 'MIGRATION_TASK_QUEUED',
        }),
      );
      expect(state.imports).not.toHaveBeenCalled();
    });

    it('moves with its queued messages once a stopped queue stays quiet', async () => {
      state.queueQuietMs = 20;
      state.rows.get('A')!.get('fork')!.payload = queued;
      state.boundaryBusy = true;
      expect(await startMove({ autoContinue: true })).toMatchObject({ waitingFor: 'queue' });
      state.boundaryBusy = false;
      idle('fork');
      await vi.waitFor(() => expect(migrationScope().read('fork')?.stage).toBe('complete'));
      await moved();
      await vi.waitFor(() => expect(host.continueTask).toHaveBeenCalledOnce());
      expect(host.continueTask.mock.calls[0][2]).toContain('1. pending');
    });

    it('sends the conversation as text when its history file is gone', async () => {
      state.missingTranscript = true;
      await startMove({ autoContinue: true });
      const target = (await moved()).targetSessionId!;
      expect(state.exported).toHaveBeenCalledTimes(2);
      expect(state.importPrefs.get(target)).toMatchObject({ handoffOnly: true });
    });

    it('moves without the files when the other computer has no room for them', async () => {
      state.noSpaceTimes = 2;
      await startMove({ autoContinue: true });
      const done = await moved();
      expect(done.left).toEqual({ files: 'all' });
      expect(state.packedFiles).toHaveBeenCalledExactlyOnceWith([], false);
      const project = state.rows.get('B')!.get(done.targetSessionId!)!.workingDir as string;
      expect(await fs.readdir(project)).toEqual([]);
      await vi.waitFor(() => expect(host.continueTask).toHaveBeenCalledOnce());
      expect(host.continueTask.mock.calls[0][2].toLowerCase()).toContain(
        `The files of ${path.join(state.root, 'shared')} did not come along`.toLowerCase(),
      );
      await vi.waitFor(() => expect(host.writeDivider).toHaveBeenCalledWith(
        done.targetSessionId,
        `task-move:${done.targetSessionId}:in`,
        expect.objectContaining({ left: { files: 'all' } }),
      ));
    });

    it('moves a task whose project folder no longer exists', async () => {
      state.rows.get('A')!.get('fork')!.workingDir = path.join(state.root, 'deleted');
      await startMove({ autoContinue: false });
      expect((await moved()).left).toEqual({ files: 'all' });
      expect(state.snapshot).not.toHaveBeenCalled();
      expect(state.arrivalNote).toContain('did not come along');
    });

    it.each(['before', 'while'] as const)(
      'waits for another task in the same folder that started %s the move began',
      async (when) => {
        if (when === 'before') state.siblingRunning = true;
        else host.patched.mockImplementationOnce(() => { state.siblingRunning = true; });
        await startMove({ autoContinue: false });
        await vi.waitFor(async () =>
          expect(await requestTaskMigration({ action: 'status', sessionId: 'fork' })).toMatchObject({
            stage: 'preparing', waitingForTurn: true, waitingFor: 'directory', running: false,
          }),
        );
        expect(readTaskMoveState('fork')).toBeNull();
        expect(state.snapshot).not.toHaveBeenCalled();
        state.siblingRunning = false;
        idle('sibling');
        await moved();
        expect(state.imports).toHaveBeenCalledOnce();
      },
    );

    it('says it is waiting for the folder when another task takes it before the turn ends', async () => {
      state.boundaryBusy = true;
      await startMove({ autoContinue: false });
      state.siblingRunning = true;
      state.boundaryBusy = false;
      host.patched.mockClear();
      idle('fork');
      await vi.waitFor(() => expect(host.patched).toHaveBeenCalledWith('fork'));
      await vi.waitFor(async () =>
        expect(await requestTaskMigration({ action: 'status', sessionId: 'fork' })).toMatchObject({
          stage: 'preparing', waitingForTurn: true, waitingFor: 'directory',
        }),
      );
      state.siblingRunning = false;
      idle('sibling');
      await moved();
    });

    it('resumes by itself after Cindy restarted while packing', async () => {
      state.boundaryBusy = true;
      await startMove({ autoContinue: false });
      const journal = migrationScope();
      const record = journal.read('fork');
      if (record?.kind !== 'outgoing') throw new Error('Expected an outgoing move');
      journal.save({ ...record, waitingForTurn: undefined });
      state.boundaryBusy = false;
      const status = () => requestTaskMigration({ action: 'status', sessionId: 'fork' });
      expect(await status()).toMatchObject({ stage: 'preparing', running: false });
      expect(await status()).toMatchObject({ stage: 'preparing', running: false });
      const clock = vi.spyOn(Date, 'now');
      const resumeAfter = async (ms: number) => {
        clock.mockReturnValue(started + ms);
        expect((await status()).running).toBe(true);
      };
      const started = Date.now();
      try {
        await whileLocked(async () => {
          await resumeAfter(11_000);
          await vi.waitFor(async () => expect((await status()).running).toBe(false));
          expect(await status()).toMatchObject({ stage: 'preparing', running: false });
        });
        await resumeAfter(22_000);
      } finally {
        clock.mockRestore();
      }
      await moved();
      expect(state.imports).toHaveBeenCalledOnce();
    });

    it('packs again by itself when the project changes underneath it', async () => {
      state.snapshot.mockImplementationOnce(() => { throw new Error('MIGRATION_WORKSPACE_CHANGED'); });
      await startMove({ autoContinue: false });
      await moved();
      expect(state.snapshot).toHaveBeenCalledTimes(2);
      expect(state.imports).toHaveBeenCalledOnce();
    });

    it('sends again by itself after a dropped connection', async () => {
      const { DeviceLinkError } = await import('@cindy/device-link');
      state.uploadedProgress.mockRejectedValueOnce(new DeviceLinkError('PEER_RESET', 'peer reset'));
      await startMove({ autoContinue: false });
      await moved();
      expect(state.snapshot).toHaveBeenCalledOnce();
      expect(state.imports).toHaveBeenCalledOnce();
    });

    it('sends again by itself when the other computer could not finish receiving', async () => {
      state.refuseReceive = 2;
      await startMove({ autoContinue: false });
      await moved();
      expect(state.refuseReceive).toBe(0);
      expect(state.snapshot).toHaveBeenCalledOnce();
      expect(state.imports).toHaveBeenCalledOnce();
    });

    it('unlocks the task here when the other computer never became reachable', async () => {
      const { DeviceLinkError } = await import('@cindy/device-link');
      await startMove({ autoContinue: false });
      state.offlineError = new DeviceLinkError('DEVICE_OFFLINE', 'offline');
      expect(await settled()).toMatchObject({ stage: 'cancelled', error: 'DEVICE_OFFLINE' });
      expect(readTaskMoveState('fork')).toBeNull();
      expect(state.imports).not.toHaveBeenCalled();
    });

    describe('when it is unclear whether the task arrived', () => {
      const checkAfter = async (ms: number, done: () => Promise<unknown> = async () => {}) => {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + ms);
        try {
          await requestTaskMigration({ action: 'status', sessionId: 'fork' });
          await done();
        } finally {
          clock.mockRestore();
        }
        return settled();
      };

      it('finds out by itself, without sending the project twice', async () => {
        state.loseReply = 'receive';
        await startMove({ autoContinue: false });
        expect(await settled()).toMatchObject({ stage: 'transferring', confirming: true });
        const sent = state.uploadSizes.length;
        await checkAfter(31_000);
        await moved();
        expect(state.uploadSizes).toHaveLength(sent);
        expect(state.imports).toHaveBeenCalledOnce();
      });

      it('sends it once more when the other computer stopped halfway', async () => {
        state.importsFail = true;
        await startMove({ autoContinue: false });
        expect(await settled()).toMatchObject({ stage: 'transferring', confirming: true });
        const sent = state.uploadSizes.length;
        expect(await checkAfter(31_000)).toMatchObject({ stage: 'transferring', confirming: true });
        expect(await checkAfter(61_000)).toMatchObject({ stage: 'transferring', confirming: true });
        await whileLocked(() => checkAfter(121_000, settled));
        expect(state.uploadSizes).toHaveLength(sent);
        await checkAfter(243_000);
        await moved();
        expect(state.uploadSizes).toHaveLength(sent * 2);
        expect(state.imports).toHaveBeenCalledOnce();
      });
    });

    it('stops trying as soon as the user cancels', async () => {
      const retryCore = await import('../moveRetryCore');
      const assertCurrent = vi.fn();
      const abort = new AbortController();
      const step = vi.fn(async () => { throw new Error('MIGRATION_TIMEOUT'); });
      const attempt = retryCore.withMoveRetries(step, {
        delays: [3_600_000], signal: abort.signal, assertCurrent, mayRecover: () => true, retrying: () => {
          assertCurrent.mockImplementation(() => { throw new Error('MIGRATION_CANCELLED'); });
          abort.abort();
        },
      });
      await expect(attempt).rejects.toThrow('MIGRATION_CANCELLED');
      expect(step).toHaveBeenCalledOnce();
    });

    it('stops the running turn when asked to and then moves', async () => {
      state.boundaryBusy = true;
      const started = await startMove({ autoContinue: true, whenRunning: 'stop' });
      expect(host.stopTurn).toHaveBeenCalledWith('fork', started.targetSessionId);
      await moved();
      expect(host.bindings.pack).toHaveBeenCalledWith(['fork'], started.targetSessionId);
      expect(state.imports).toHaveBeenCalledTimes(1);
    });

    it('releases the task again when the move fails before the target could have it', async () => {
      state.noSpace = true;
      await startMove({ autoContinue: true });
      expect(await settled()).toMatchObject({
        stage: 'cancelled',
        moving: true,
        error: 'MIGRATION_NO_SPACE',
      });
      expect(readTaskMoveState('fork')).toBeNull();
      expect(() => assertTaskAcceptsInput('fork')).not.toThrow();
      state.noSpace = false;
      await startMove({ autoContinue: true });
      await moved();
      expect(state.snapshot).toHaveBeenCalledTimes(3);
    });

    it.each([false, true])('stays locked after a lost reply until the target confirms it has the task (old target=%s)', async (oldCancelTarget) => {
      state.oldCancelTarget = oldCancelTarget;
      state.loseReply = 'receive';
      const restored = { schedules: ['nightly'], goals: [] };
      host.bindings.restore.mockResolvedValue(restored);
      await startMove({ autoContinue: true });
      expect(await settled()).toMatchObject({ stage: 'transferring', confirming: true });
      expect(readTaskMoveState('fork')?.state).toBe('moving');
      expect(() => assertTaskAcceptsInput('fork')).toThrow(/TASK_MOVING/);
      const kept = await requestTaskMigration({ action: 'cancel', sessionId: 'fork' });
      expect(kept.stage).toBe('complete');
      expect(readTaskMoveState('fork')?.state).toBe('moved');
      expect(state.imports).toHaveBeenCalledTimes(1);
      expect(host.bindings.settle).toHaveBeenCalledExactlyOnceWith(['fork'], restored, { schedules: [], goals: [] });
    });

    it('returns the completed move when the cancelling IPC frame changes during settlement', async () => {
      state.loseReply = 'receive';
      await startMove({ autoContinue: false });
      expect(await settled()).toMatchObject({ stage: 'transferring', confirming: true });
      const { ipcMain } = await import('electron');
      const handler = vi.mocked(ipcMain.handle).mock.calls
        .findLast(([channel]) => channel === TASK_MIGRATION_LOCAL_CHANNEL)![1];
      const event = { senderFrame: {} };
      host.bindings.settle.mockImplementation(async () => {
        event.senderFrame = {};
        return { moved: [], paused: [] };
      });

      await expect(handler(event as never, null, { action: 'cancel', sessionId: 'fork' }))
        .resolves.toMatchObject({ stage: 'complete', pausedBindings: [] });
      expect(migrationScope().read('fork')).toMatchObject({ stage: 'complete', finalized: true });
      expect(host.closeRuntime).toHaveBeenCalledExactlyOnceWith('fork');
    });

    it('only releases the source after a durable cancellation, never during receive or on a lost reply', async () => {
      let entered!: () => void;
      let release!: () => void;
      const receiving = new Promise<void>((resolve) => { entered = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      state.archiveDownloadFails = true;
      state.archiveDownloadGate = () => { entered(); return gate; };
      const started = await startMove({ autoContinue: false });
      const id = started.targetSessionId!;
      const confirm = () => requestTaskMigration({ action: 'cancel', sessionId: 'fork' });
      const askTarget = (peer: string) => state.context.run({ device: 'B', peer }, () =>
        requestTaskMigration({ action: 'cancel-receive', id, sourceSessionId: 'fork' }),
      );
      try {
        await receiving;
        await expect(askTarget('A')).rejects.toThrow('MIGRATION_TARGET_BUSY');
        await expect(confirm()).rejects.toThrow('MIGRATION_CANNOT_CANCEL');
      } finally {
        release();
      }
      expect(await settled()).toMatchObject({ stage: 'transferring', confirming: true });
      await expect(askTarget('C')).rejects.toThrow('MIGRATION_ID_CONFLICT');
      state.oldCancelTarget = true;
      await expect(confirm()).rejects.toThrow('MIGRATION_CANNOT_CANCEL');
      expect(readTaskMoveState('fork')?.state).toBe('moving');
      state.oldCancelTarget = false;
      state.loseReply = 'cancel-receive';
      await expect(confirm()).rejects.toThrow('MIGRATION_TARGET_UNREACHABLE');
      expect(readTaskMoveState('fork')?.state).toBe('moving');
      expect(await confirm()).toMatchObject({ stage: 'cancelled' });
      expect(readTaskMoveState('fork')).toBeNull();
      await expect(state.context.run({ device: 'B', peer: 'A' }, () => requestTaskMigration(state.lastReceive)))
        .resolves.toMatchObject({ stage: 'cancelled' });
      expect(state.imports).not.toHaveBeenCalled();
      expect(state.rows.get('B')!.has(id)).toBe(false);
    });

    it('can cancel after a pre-commit interruption followed by a failed retry', async () => {
      state.archiveDownloadFails = true;
      let interrupted: ReturnType<ReturnType<typeof migrationScope>['readIncoming']> = null;
      state.archiveDownloadGate = async () => {
        const incoming = state.lastReceive as { id: string };
        interrupted = migrationScope().readIncoming(incoming.id);
      };
      await startMove({ autoContinue: false });
      await settled();
      expect(interrupted).toMatchObject({ stage: 'receiving', commitPending: false });
      state.context.run({ device: 'B' }, () => migrationScope().save(interrupted!));
      state.archiveDownloadGate = undefined;
      state.archiveDownloadFails = true;
      await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
      expect(await settled()).toMatchObject({ stage: 'transferring', confirming: true });
      await expect(requestTaskMigration({ action: 'cancel', sessionId: 'fork' })).resolves.toMatchObject({ stage: 'cancelled' });
      expect(readTaskMoveState('fork')).toBeNull();
      expect(state.imports).not.toHaveBeenCalled();
    });

    it('lets the user keep the task once a target that exited mid-commit restarts without the task', async () => {
      state.archiveDownloadFails = true;
      let interrupted: ReturnType<ReturnType<typeof migrationScope>['readIncoming']> = null;
      state.archiveDownloadGate = async () => {
        const incoming = state.lastReceive as { id: string };
        interrupted = migrationScope().readIncoming(incoming.id);
      };
      await startMove({ autoContinue: false });
      expect(await settled()).toMatchObject({ stage: 'transferring' });
      const markedBy = (pid: number) => state.context.run({ device: 'B' }, () => migrationScope().save({
        ...interrupted!, commitPending: true, commitWriter: { pid, nonce: 'another-run' },
      }));
      const keep = () => requestTaskMigration({ action: 'cancel', sessionId: 'fork' });
      markedBy(process.ppid);
      await expect(keep()).rejects.toThrow('MIGRATION_CANNOT_CANCEL');
      expect(readTaskMoveState('fork')?.state).toBe('moving');
      markedBy(2 ** 30);
      await expect(keep()).resolves.toMatchObject({ stage: 'cancelled' });
      expect(readTaskMoveState('fork')).toBeNull();
      expect(state.imports).not.toHaveBeenCalled();
    });

    it('preserves the receipt and the source fence on retry if the database outcome is unknown', async () => {
      state.importRejects = 'DB_TRANSPORT_OUTCOME_UNKNOWN';
      await startMove({ autoContinue: false });
      const failed = await settled();
      const id = failed.targetSessionId!;
      const readReceipt = () => state.context.run({ device: 'B' }, () => migrationScope().readIncoming(id));
      const receipt = readReceipt();
      expect(receipt).toMatchObject({ stage: 'receiving', commitPending: true });
      expect(state.rows.get('B')!.has(id)).toBe(false);
      await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
      expect(await settled()).toMatchObject({ stage: 'transferring', confirming: true });
      expect(readReceipt()).toEqual(receipt);
      expect(state.imports).toHaveBeenCalledTimes(1);
      await expect(requestTaskMigration({ action: 'cancel', sessionId: 'fork' })).rejects.toThrow('MIGRATION_CANNOT_CANCEL');
      expect(readTaskMoveState('fork')?.state).toBe('moving');
    });

    it('refuses targets that would keep a second live copy', async () => {
      state.copyOnlyTarget = true;
      await expect(startMove({ autoContinue: true })).rejects.toThrow('MIGRATION_UNSUPPORTED');
      expect(state.snapshot).not.toHaveBeenCalled();
    });

    it.each(['feishu', 'slack', 'wechat', 'scheduler'])('moves a task that came from %s', async (source) => {
      state.rows.get('A')!.get('fork')!.source = source;
      expect(
        (await requestTaskMigration({ action: 'move-info', sessionId: 'fork' })).moveInfo,
      ).not.toHaveProperty('blocked');
      await startMove({ autoContinue: false });
      await moved();
      expect(readTaskMoveState('fork')?.state).toBe('moved');
    });

    describe('choosing the model a moved task continues with', () => {
      const catalog = (...models: string[]): ProviderView[] => [
        {
          id: 'shared-source',
          name: 'Shared source',
          connected: true,
          remoteInvocationEnabled: true,
          agents: ['claude-code', 'codex'],
          routing: { 'claude-code': {}, codex: {} },
          models: Object.fromEntries(
            ['claude-code', 'codex'].map((agent) => [
              agent,
              models.map((id) => ({ id, name: id, efforts: ['high'], defaultEffort: 'high' })),
            ]),
          ),
        } as unknown as ProviderView,
      ];
      const kept = {
        model: 'opus',
        effort: 'high',
        permissionMode: 'acceptEdits',
        planMode: 1,
        fastMode: 0,
        providerId: 'shared-source',
      };
      const task = (id = 'fork') => state.rows.get('A')!.get(id)!;
      const arrived = (id: string) => state.importPrefs.get(id);
      const arrivalNote = (id: string) =>
        host.writeDivider.mock.calls.find(([session, key]) => session === id && key.endsWith(':in'))?.[2];
      const arrive = async (autoContinue = true) => {
        await startMove({ autoContinue });
        const id = (await moved()).targetSessionId!;
        await vi.waitFor(() => expect(arrivalNote(id)).toBeDefined());
        return id;
      };
      beforeEach(() => Object.assign(task(), kept));

      it('uses the same model on the computer it arrives on without asking the one it left', async () => {
        state.providers.set('A', catalog('opus'));
        state.providers.set('B', catalog('opus'));
        const id = await arrive();
        expect(arrived(id)).toMatchObject({
          model: 'opus', providerId: 'shared-source', permissionMode: 'acceptEdits', planMode: true,
        });
        expect(arrived(id)).not.toHaveProperty('agentDeviceId');
        expect(arrived(id)).not.toHaveProperty('handoffOnly');
        expect(arrivalNote(id)).toEqual({ direction: 'in', from: 'Laptop', to: 'Studio' });
        expect(state.deviceReads).toEqual([]);
        await vi.waitFor(() => expect(host.continueTask).toHaveBeenCalledOnce());
      });

      it('keeps the model of the computer it left when the destination lacks it', async () => {
        state.providers.set('A', catalog('opus'));
        state.providers.set('B', catalog('sonnet'));
        const id = await arrive();
        expect(arrived(id)).toMatchObject({
          model: 'opus', providerId: 'shared-source', permissionMode: 'acceptEdits',
          agentDeviceId: 'A', handoffOnly: true,
        });
        expect(arrivalNote(id)).toEqual({
          direction: 'in', from: 'Laptop', to: 'Studio', modelHost: 'Laptop',
        });
        await vi.waitFor(() => expect(host.continueTask).toHaveBeenCalledOnce());
      });

      it.each(['missing', 'unreachable', 'not open to other computers'] as const)(
        'continues on a local model when the one it used is %s',
        async (reason) => {
          const offered = reason === 'missing' ? [] : catalog('opus');
          if (reason === 'not open to other computers') offered[0].remoteInvocationEnabled = false;
          state.providers.set('A', offered);
          state.unreadableDevice = reason === 'unreachable' ? 'A' : '';
          const id = await arrive();
          expect(arrived(id)).toMatchObject({
            model: 'target-model', providerId: 'target-provider', permissionMode: 'acceptEdits',
          });
          expect(arrived(id)).not.toHaveProperty('agentDeviceId');
          expect(arrivalNote(id)).toMatchObject({ model: { from: 'opus', to: 'target-model' } });
        },
      );

      it('still arrives without any usable model, and waits for one to be chosen', async () => {
        state.fallbackModel = null;
        const id = await arrive();
        expect(state.rows.get('B')!.has(id)).toBe(true);
        expect(arrived(id)).toMatchObject({ model: 'opus', handoffOnly: true });
        expect(arrived(id)).not.toHaveProperty('agentDeviceId');
        expect(arrivalNote(id)).toMatchObject({ needsModel: true });
        expect(host.continueTask).not.toHaveBeenCalled();
        expect(readTaskMoveState('fork')?.state).toBe('moved');
      });

      it('continues on another engine when nothing there runs the one it used', async () => {
        state.onlyEngine = 'codex';
        const id = await arrive();
        expect(arrived(id)).toMatchObject({
          agentKind: 'codex', model: 'target-model', providerId: 'target-provider',
          permissionMode: 'acceptEdits', handoffOnly: true,
        });
        expect(arrivalNote(id)).toMatchObject({ model: { from: 'opus', to: 'target-model' } });
        await vi.waitFor(() => expect(host.continueTask).toHaveBeenCalledOnce());
      });

      it('moves a plugin-engine task to a computer without that plugin', async () => {
        Object.assign(task(), {
          agentKind: 'acp', providerId: 'acp-plugin:dsh-acp:dsh', model: 'plugin-model',
        });
        state.acpHarnesses.set('A', [{ key: 'dsh-acp:dsh', availability: { state: 'available' } }]);
        const id = await arrive();
        expect(arrived(id)).toMatchObject({
          model: 'plugin-model', providerId: 'acp-plugin:dsh-acp:dsh', agentDeviceId: 'A', handoffOnly: true,
        });
        expect(arrivalNote(id)).toMatchObject({ modelHost: 'Laptop' });
      });

      it('keeps using a third computer that already runs the task', async () => {
        names.C = 'Server';
        task().agentDeviceId = 'C';
        state.providers.set('C', catalog('opus'));
        expect(
          (await requestTaskMigration({ action: 'move-info', sessionId: 'fork' })).moveInfo,
        ).toMatchObject({ anyModel: true });
        const id = await arrive();
        expect(state.deviceReads).toEqual(['C']);
        expect(arrived(id)).toMatchObject({ model: 'opus', agentDeviceId: 'C', handoffOnly: true });
        expect(arrivalNote(id)).toMatchObject({ modelHost: 'Server' });
      });

      it('runs locally again once the task reaches the computer that provided its model', async () => {
        task().agentDeviceId = 'B';
        state.providers.set('B', catalog('opus'));
        const id = await arrive();
        expect(arrived(id)).toMatchObject({ model: 'opus', providerId: 'shared-source', handoffOnly: true });
        expect(arrived(id)).not.toHaveProperty('agentDeviceId');
        expect(arrivalNote(id)).toEqual({ direction: 'in', from: 'Laptop', to: 'Studio' });
        expect(state.deviceReads).toEqual([]);
      });

      it('decides separately for every member of a team', async () => {
        await team();
        Object.assign(task('shared-worker'), { model: 'gpt', agentKind: 'codex' });
        state.providers.set('A', catalog('opus', 'gpt'));
        state.providers.set('B', catalog('opus'));
        const id = await arrive();
        const receipt = state.context.run({ device: 'B' }, () => migrationScope().readIncoming(id))!;
        const worker = (source: string) =>
          receipt.workers!.find((member) => member.sourceSessionId === source)!.sessionId;
        expect(arrived(id)).not.toHaveProperty('agentDeviceId');
        expect(arrived(worker('separate-worker'))).not.toHaveProperty('agentDeviceId');
        expect(arrived(worker('shared-worker'))).toMatchObject({ model: 'gpt', agentDeviceId: 'A' });
        expect(arrivalNote(worker('shared-worker'))).toMatchObject({ modelHost: 'Laptop' });
        expect(arrivalNote(worker('separate-worker'))).not.toHaveProperty('modelHost');
      });

      it('asks to update a destination that cannot receive a borrowed model', async () => {
        state.noAnyModelTarget = true;
        task().agentDeviceId = 'C';
        await expect(startMove({ autoContinue: true })).rejects.toThrow('MIGRATION_UNSUPPORTED');
        Object.assign(task(), {
          agentDeviceId: null, agentKind: 'acp', providerId: 'acp-plugin:dsh-acp:dsh',
        });
        await expect(startMove({ autoContinue: true })).rejects.toThrow('MIGRATION_TARGET_MODEL_UNAVAILABLE');
        expect(state.snapshot).not.toHaveBeenCalled();
        expect(readTaskMoveState('fork')).toBeNull();
      });
    });

    it('moves the whole team and locks every member', async () => {
      const separate = await team();
      await startMove({ autoContinue: true });
      const done = await moved();
      for (const id of ['fork', ...state.workers]) {
        expect(readTaskMoveState(id)?.state).toBe('moved');
        expect(host.writeDivider).toHaveBeenCalledWith(
          id,
          `task-move:${done.targetSessionId}:out`,
          expect.objectContaining({ direction: 'out' }),
        );
      }
      expect(host.bindings.settle).toHaveBeenCalledWith(['fork', ...state.workers], {
        schedules: [],
        goals: [],
      }, { schedules: [], goals: [] });
      const receipt = state.context.run({ device: 'B' }, () => migrationScope().readIncoming(done.targetSessionId!))!;
      const [sharedWorker, separateWorker] = receipt.workers!;
      const leadDir = path.join(state.root, 'shared');
      expect(host.bindings.restore.mock.calls[0][1]).toEqual(new Map([
        ['fork', { sessionId: done.targetSessionId, folders: { from: leadDir, to: receipt.workingDir } }],
        ['shared-worker', { sessionId: sharedWorker.sessionId, folders: { from: leadDir, to: receipt.workingDir } }],
        ['separate-worker', { sessionId: separateWorker.sessionId, folders: { from: separate, to: separateWorker.workingDir } }],
      ]));
      expect(readTaskMoveState('shared-worker')?.sessionId).not.toBe(done.targetSessionId);
    });

    describe('sending only the changes of a repository', () => {
      const repo = () => path.join(state.root, 'target-repo');
      const prompt = async (target: string) => {
        await vi.waitFor(() => expect(host.continueTask).toHaveBeenCalled());
        expect(host.continueTask.mock.calls[0][0]).toBe(target);
        return host.continueTask.mock.calls[0][2] as string;
      };
      beforeEach(async () => {
        state.gitMove = true;
        state.gitMoveRepository = { root: repo(), remote: 'origin' };
        await fs.mkdir(repo());
      });

      it('lands in a new worktree of the repository already on the target', async () => {
        await startMove({ autoContinue: true });
        const target = (await moved()).targetSessionId!;
        const dir = path.join(repo(), '.cindy-worktrees', 'fix-login-2');
        expect(state.createdWorktree).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ sessionId: target, baseRepo: repo(), sourceBranch: 'head' }),
        );
        expect(state.rows.get('B')!.get(target)).toMatchObject({
          workingDir: dir,
          worktreePath: dir,
        });
        expect(await fs.readFile(path.join(dir, 'draft'), 'utf8')).toBe('original');
        expect(state.snapshot).not.toHaveBeenCalled();
        expect(state.recentProjects).toEqual([]);
        const text = await prompt(target);
        expect(text).toContain('on branch cindy/fix-login-2');
        expect(text).toContain('Ignored files did not come along');
        expect(text).toContain('git push origin HEAD:cindy/fix-login');
      });

      it('clones into a new project when the target has no copy of the repository', async () => {
        state.gitMoveRepository = null;
        await startMove({ autoContinue: true });
        const target = (await moved()).targetSessionId!;
        const row = state.rows.get('B')!.get(target)!;
        expect(row).toMatchObject({ workingDir: path.join(state.root, 'shared 2'), worktreePath: null });
        expect(state.recentProjects).toEqual([row.workingDir]);
        expect(state.createdWorktree).not.toHaveBeenCalled();
        const text = await prompt(target);
        expect(text).toContain('on branch cindy/fix-login.');
        expect(text).not.toContain('git push');
      });

      it('sends the whole folder instead when the target cannot get the repository', async () => {
        state.gitMoveRepository = null;
        state.cloneUnavailable = true;
        await startMove({ autoContinue: true });
        const target = (await moved()).targetSessionId!;
        expect(state.gitMoveSnapshot).toHaveBeenCalledTimes(1);
        expect(state.snapshot).toHaveBeenCalledTimes(1);
        expect(state.imports).toHaveBeenCalledTimes(1);
        expect(migrationScope().read('fork')).toMatchObject({ wholeFolder: true });
        expect(state.rows.get('B')!.get(target)!.workingDir).toBe(path.join(state.root, 'shared 2'));
        await expect(fs.stat(path.join(state.root, 'shared 3'))).rejects.toMatchObject({
          code: 'ENOENT',
        });
        expect(await prompt(target)).toContain('the project folder came along');
      });

      it('removes a worktree no task has taken when restoring into it fails', async () => {
        state.overlayFails = true;
        await startMove({ autoContinue: true });
        const failed = await settled();
        expect(failed).toMatchObject({ confirming: true });
        const target = failed.targetSessionId!;
        expect(state.removedWorktree).toHaveBeenCalledExactlyOnceWith(target, true);
        expect(state.worktrees.size).toBe(0);
        expect(state.deletedBranch).toHaveBeenCalledExactlyOnceWith(repo(), 'cindy/fix-login-2');
        expect(state.imports).not.toHaveBeenCalled();
        await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
        await moved();
        expect(state.rows.get('B')!.get(target)).toMatchObject({
          worktreePath: path.join(repo(), '.cindy-worktrees', 'fix-login-2'),
        });
      });

      it('keeps the worktree once the import has created its task', async () => {
        state.importsFail = true;
        await startMove({ autoContinue: true });
        const failed = await settled();
        expect(failed).toMatchObject({ confirming: true });
        expect(state.removedWorktree).toHaveBeenCalledExactlyOnceWith(failed.targetSessionId, false);
        expect(state.worktrees.size).toBe(1);
        expect(state.deletedBranch).not.toHaveBeenCalled();
      });

      it('keeps the worktree while the database may still commit the import', async () => {
        state.importRejects = 'DB_TRANSPORT_OUTCOME_UNKNOWN';
        await startMove({ autoContinue: true });
        expect(await settled()).toMatchObject({ confirming: true });
        expect(state.removedWorktree).not.toHaveBeenCalled();
        expect(state.worktrees.size).toBe(1);
        expect(state.deletedBranch).not.toHaveBeenCalled();
      });

      it('removes the worktree when the import is refused before it creates the task', async () => {
        state.importRejects = 'SHARE_IMPORT_FAILED';
        await startMove({ autoContinue: true });
        const failed = await settled();
        expect(failed).toMatchObject({ confirming: true });
        expect(state.removedWorktree).toHaveBeenCalledExactlyOnceWith(failed.targetSessionId, true);
        expect(state.worktrees.size).toBe(0);
        expect(state.deletedBranch).toHaveBeenCalledExactlyOnceWith(repo(), 'cindy/fix-login-2');
        await requestTaskMigration({ action: 'retry', sessionId: 'fork' });
        await moved();
        expect(state.rows.get('B')!.get(failed.targetSessionId!)).toMatchObject({
          worktreePath: path.join(repo(), '.cindy-worktrees', 'fix-login-2'),
        });
      });

      it('moves a chat task whole, so it stays a chat there', async () => {
        state.rows.get('A')!.get('fork')!.workspaceKind = 'dialogue';
        await startMove({ autoContinue: false });
        await moved();
        expect(state.gitMoveSnapshot).not.toHaveBeenCalled();
        expect(state.snapshot).toHaveBeenCalledTimes(1);
      });

      it('packs the whole folder for a target without the capability', async () => {
        state.noGitMoveTarget = true;
        await startMove({ autoContinue: false });
        await moved();
        expect(state.gitMoveSnapshot).not.toHaveBeenCalled();
        expect(state.snapshot).toHaveBeenCalledTimes(1);
      });
    });
  });
});
