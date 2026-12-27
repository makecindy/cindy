import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import fs from 'node:fs';
import path from 'node:path';

import { captureImportRequest, withImportRequest, currentImportRequest, importRuntime, importPath, importExecution, ImportAdmissionError } from './sessionImportOwnership.js';

import { isAntigravityEngine } from '@cindy/maker-shared/branding';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../appSessionState.js';
import { recordPrRefsForImportedMessages } from '../git-context/prRefsStore.js';
import { getCurrentDbClientSnapshot, getDbClient } from '../localDb/client/current.js';
import { createLogger } from '../logger.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import { PLUGIN_ENGINE_AGENT_KIND, PLUGIN_ENGINE_DEFAULT_MODEL, type NewTaskPluginEngineSelection, type PluginEngineView } from '../../shared/pluginEngines.js';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import { checkImportDirectory } from './checkImportDirectory.js';
import { buildImportHandoffMarker } from './handoff.js';
import { invalidateImportScan, resolveSourceSessions } from './scan.js';
import { terminalRevision, type TerminalCopy } from './terminalRelay.js';
import { adapterFor } from './sources/index.js';
import type {
  ImportItemIssue,
  ImportItemView,
  ImportJobView,
  NativeMaterialization,
  SourceAdapter,
  SourceSession,
} from './types.js';
import { createMessageSink, runImportTx, writeImportCards } from './writer.js';

const log = createLogger('session-import');
const CONCURRENCY = 2;
const PROGRESS_THROTTLE_MS = 150;

class ImportEmptyError extends Error {
  constructor() {
    super('source produced no messages');
  }
}

class DialogueWorkspaceAllocationError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`DIALOGUE_WORKSPACE_ALLOCATION_FAILED:${code}`);
    this.code = code;
  }
}

function dialogueWorkspaceLeaf(sessionId: string, owner: string, requestId: string): string {
  const scope = createHash('sha256').update(`${owner}\0${requestId}\0${sessionId}`).digest('hex').slice(0, 12);
  return `${sessionId}-${scope}`;
}

const EXPECTED_CLEANUP_CODES = new Set(['ENOENT', 'ENOTDIR', 'ENOTEMPTY', 'EEXIST']);
const ALLOWED_CLEANUP_DIAGNOSTIC_CODES = new Set([
  'EACCES', 'EPERM', 'EROFS', 'EIO', 'EBUSY', 'ELOOP', 'ENAMETOOLONG', 'ENOSPC', 'EMFILE', 'ENFILE',
]);

function cleanupDiagnosticCode(err: unknown): string {
  const code = err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
    ? err.code
    : '';
  return ALLOWED_CLEANUP_DIAGNOSTIC_CODES.has(code) ? code : 'UNKNOWN';
}

async function cleanupCreatedDialogueDir(
  created: { dir: string; identity: { dev: bigint; ino: bigint } } | null,
  admitted: () => boolean,
): Promise<void> {
  if (!created || !admitted()) return;
  if (created.identity.ino === 0n) return;
  let stage: 'lstat' | 'rmdir' = 'lstat';
  try {
    const current = await fsp.lstat(created.dir, { bigint: true });
    if (!admitted()) return;
    if (!current.isDirectory() || current.ino === 0n || current.dev !== created.identity.dev || current.ino !== created.identity.ino) return;
    stage = 'rmdir';
    await fsp.rmdir(created.dir);
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : '';
    if (EXPECTED_CLEANUP_CODES.has(code)) return;
    log.warn('session import dialogue workspace cleanup failed', {
      operation: 'cleanupCreatedDialogueDir',
      stage,
      code: cleanupDiagnosticCode(err),
    });
  }
}

interface Job {
  terminal?: TerminalCopy;
  view: ImportJobView;
  owner: string;
  dbEpoch: number | null;
  ownerId: string | undefined;
  receiptDir: string;
  abandoned: string[];
  persistCancellation(): boolean;
  request: ReturnType<typeof captureImportRequest>;
  runtime: Awaited<ReturnType<typeof importRuntime>>;
  pushStamp: ReturnType<typeof getActiveDataOwnerPushStamp>;
  keys: string[];
  controller: AbortController;
  lastEmit: number;
  emitTimer: NodeJS.Timeout | null;
}

const jobs = new Map<string, Job>();
const recoveredOwners = new Set<string>();
const reservations = new Map<string, Set<string>>();

function receiptDir(): string {
  return ownerScopedUserDataPath('session-imports');
}

function newJob(view: ImportJobView, keys: string[], runtime: Job['runtime']): Job {
  const db = getCurrentDbClientSnapshot();
  const job: Job = {
    view, runtime, request: currentImportRequest() ?? captureImportRequest(),
    owner: activeOwnerScopeKey(),
    dbEpoch: db?.clientEpoch ?? null,
    ownerId: db?.userId,
    receiptDir: receiptDir(),
    abandoned: [],
    persistCancellation: AsyncLocalStorage.bind(() => {
      const abandoned = job.view.items.flatMap(item => isPendingItem(item) && item.sessionId ? [item.sessionId] : []);
      if (!persist(job, false, cancelledView(job.view), abandoned)) return false;
      job.abandoned = abandoned;
      return true;
    }),
    pushStamp: getActiveDataOwnerPushStamp(),
    keys,
    controller: new AbortController(),
    lastEmit: 0,
    emitTimer: null,
  };
  return job;
}

function ownerCurrent(job: Job): boolean {
  return activeOwnerScopeKey() === job.owner && (getCurrentDbClientSnapshot()?.clientEpoch ?? null) === job.dbEpoch;
}

function importAdmitted(job: Job): boolean {
  try {
    job.request.preSend();
    return true;
  } catch {
    return false;
  }
}

function isPendingItem(item: ImportItemView): boolean {
  return item.status === 'queued' || item.status === 'running';
}

function cancelledView(view: ImportJobView): ImportJobView {
  return {
    ...view,
    status: 'cancelled',
    finishedAt: view.finishedAt ?? Date.now(),
    items: view.items.map(item => isPendingItem(item)
      ? { ...item, status: 'cancelled', step: null, sessionId: null, issue: null }
      : item),
  };
}

function persist(job: Job, required = false, view = job.controller.signal.aborted ? cancelledView(job.view) : job.view,
  abandoned = job.abandoned): boolean {
  try {
    job.request.preSend();
    const dir = importPath(job.receiptDir);
    fs.mkdirSync(dir, { recursive: true });
    atomicWriteFileSync(
      importPath(path.join(job.receiptDir, `${job.view.requestId}.json`)),
      JSON.stringify({ keys: job.keys, view, terminal: job.terminal, ...(abandoned.length ? { abandoned } : {}) }),
    );
    return true;
  } catch (err) {
    if (required && importExecution.getStore()) throw err;
    log.warn('session import receipt write failed', { error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

async function abortAbandoned(requestId: string, abandoned: string[]): Promise<void> {
  for (const sessionId of abandoned) await runImportTx({ action: 'abort', sessionId, requestId });
}

function emit(job: Job, force = false): void {
  const now = Date.now();
  const send = () => {
    job.lastEmit = Date.now();
    job.emitTimer = null;
    if (!importAdmitted(job)) return;
    job.runtime.sendProgress(job.view, job.pushStamp);
    for (const listener of progressListeners) listener(job.view);
  };
  if (force || now - job.lastEmit >= PROGRESS_THROTTLE_MS) {
    if (job.emitTimer) clearTimeout(job.emitTimer);
    send();
  } else if (!job.emitTimer) {
    job.emitTimer = setTimeout(send, PROGRESS_THROTTLE_MS - (now - job.lastEmit));
  }
}

const progressListeners = new Set<(view: ImportJobView) => void>();
export function onImportProgress(listener: (view: ImportJobView) => void): () => void {
  progressListeners.add(listener);
  return () => progressListeners.delete(listener);
}

export function importSessionId(source: string, sourceSessionId: string): string {
  const hex = createHash('sha256').update(`${source}\0${sourceSessionId}`).digest('hex').slice(0, 24);
  return `imp-${source}-${hex}`;
}

async function readExistingSession(sessionId: string): Promise<{
  status: string;
  hiddenAt: number | null;
  importStatus?: string | null;
  importMode?: string | null;
  importIssue?: string | null;
} | null> {
  return await (currentImportRequest()?.dbClient ?? getDbClient()).queryOne<{
    status: string;
    hiddenAt: number | null;
    importStatus?: string | null;
    importMode?: string | null;
    importIssue?: string | null;
  }>(
    `SELECT s.status, s.hidden_at AS hiddenAt, i.status AS importStatus, i.mode AS importMode, i.issue AS importIssue
       FROM sessions s
       LEFT JOIN session_imports i ON i.session_id = s.id
      WHERE s.id = ?`,
    [sessionId],
  ) ?? null;
}

async function pickSessionId(source: string, sourceSessionId: string): Promise<string> {
  const base = importSessionId(source, sourceSessionId);
  const row = await readExistingSession(base);
  if (row && row.status === 'deleted' && row.hiddenAt === null) return `${base}-${Date.now().toString(36)}`;
  return base;
}

function isPluginEngineUsable(view: PluginEngineView): boolean {
  return !view.suspended
    && view.availability.state !== 'unavailable'
    && (view.defaultModelAllowed !== false || view.models.length > 0);
}

function isDeepSeekPluginEngine(view: PluginEngineView): boolean {
  const hay = `${view.ghostId} ${view.harnessId} ${view.providerId} ${view.name}`.toLowerCase();
  return hay.includes('deepseek') || /(?:^|[:_-])dsh(?:$|[:_-])/.test(hay);
}

export function pickPluginEngineRoute(
  preferred: SourceAdapter['preferredPluginEngine'],
  selectedPlugin: NewTaskPluginEngineSelection | undefined,
  views: readonly PluginEngineView[],
): {
  agentKind: 'acp';
  model: string;
  providerId: string;
  effort: string;
  permissionMode: string;
  harnessLabel: string;
} | null {
  const usable = views.filter(isPluginEngineUsable);
  if (usable.length === 0) return null;

  let chosen: PluginEngineView | undefined;
  if (preferred === 'antigravity') {
    chosen = usable.find((v) => isAntigravityEngine(v));
  } else if (preferred === 'deepseek') {
    chosen = usable.find(isDeepSeekPluginEngine);
  }
  if (!chosen && selectedPlugin && !selectedPlugin.deviceId) {
    chosen = usable.find((v) => v.providerId === selectedPlugin.providerId);
  }
  if (!chosen) return null;

  const matchingSelection = selectedPlugin && !selectedPlugin.deviceId && selectedPlugin.providerId === chosen.providerId
    ? selectedPlugin
    : undefined;
  const requestedModel = matchingSelection?.modelId?.trim();
  const modelValid = !!requestedModel && (
    (requestedModel === PLUGIN_ENGINE_DEFAULT_MODEL && chosen.defaultModelAllowed !== false)
    || chosen.models.some((m) => m.id === requestedModel)
  );
  const model = modelValid
    ? requestedModel!
    : chosen.defaultModelAllowed !== false
      ? PLUGIN_ENGINE_DEFAULT_MODEL
      : chosen.models[0]?.id ?? PLUGIN_ENGINE_DEFAULT_MODEL;
  const effort = matchingSelection?.effort
    ?? chosen.modelEfforts?.[model]
    ?? chosen.models.find((m) => m.id === model)?.defaultEffort
    ?? '';
  return {
    agentKind: PLUGIN_ENGINE_AGENT_KIND,
    model,
    providerId: chosen.providerId,
    effort,
    permissionMode: matchingSelection?.permissionMode ?? chosen.defaultPermissionMode ?? 'ask',
    harnessLabel: chosen.name,
  };
}

function itemView(job: Job, key: string): ImportItemView {
  const item = job.view.items.find((i) => i.key === key);
  if (!item) throw new Error(`unknown import item ${key}`);
  return item;
}

async function dirExists(dir: string | null): Promise<boolean> {
  if (!dir) return false;
  const stat = await fsp.stat(dir, { bigint: true }).catch(() => null);
  return !!stat?.isDirectory();
}

async function importOne(
  job: Job,
  key: string,
  source: SourceSession,
  checkDirectory: (cwd: string) => Promise<boolean | null>,
): Promise<void> {
  const item = itemView(job, key);
  const adapter = adapterFor(source.source);
  if (!adapter) {
    Object.assign(item, { status: 'failed', issue: 'read-failed' });
    return;
  }
  if (source.unsupportedVersion) {
    Object.assign(item, { status: 'failed', issue: 'unsupported-version' });
    return;
  }
  const signal = job.controller.signal;
  item.status = 'running';
  emit(job);
  const sessionId = item.sessionId ?? (job.terminal
    ? importSessionId(source.source, job.view.requestId)
    : await pickSessionId(source.source, source.sourceSessionId));
  if (signal.aborted) return;
  const route = await job.runtime.resolveRoute(adapter.native, adapter.preferredPluginEngine, pickPluginEngineRoute);
  if (signal.aborted) return;
  if (!importAdmitted(job)) {
    Object.assign(item, { status: 'queued' });
    return;
  }
  const normalizedSourceCwd = normalizeWorkingDirForStorage(source.cwd);
  const isDialogue = source.dialogue === true || !normalizedSourceCwd;
  const now = Date.now();
  item.sessionId = sessionId;
  item.harness = route.agentKind;
  item.harnessLabel = route.harnessLabel ?? null;
  let createdDialogueDir: { dir: string; identity: { dev: bigint; ino: bigint } } | null = null;
  try {
    if (signal.aborted) throw new Error('cancelled');
    job.request.preSend();
    if (job.terminal && job.terminal.revision !== await terminalRevision(source)) throw new Error('Terminal history changed');
    const existing = await readExistingSession(sessionId);
    if (signal.aborted) throw new Error('cancelled');
    job.request.preSend();
    if (existing && existing.hiddenAt === null && existing.status !== 'deleted') {
      Object.assign(item, {
        status: existing.importStatus === 'action' ? 'action' : 'ready',
        step: null,
        mode: existing.importMode === 'native' ? 'native' : 'handoff',
        issue: (existing.importIssue as ImportItemIssue | null) ?? null,
      });
      return;
    }
    let workingDir: string;
    let allocatedDialogueDir: string | null = null;
    let directoryIssue: ImportItemIssue | null;
    if (isDialogue) {
      const stableOwner = job.pushStamp.dataOwnerId ?? job.ownerId ?? 'local';
      const leaf = dialogueWorkspaceLeaf(sessionId, stableOwner, job.view.requestId);
      try {
        allocatedDialogueDir = await job.runtime.allocateDialogueWorkspace(
          leaf,
          job.view.startedAt,
          (dir, identity) => {
            createdDialogueDir = { dir, identity };
          },
          () => {
            if (signal.aborted) throw new Error('cancelled');
            job.request.preSend();
          },
        );
      } catch (allocError) {
        if (allocError instanceof ImportAdmissionError || signal.aborted || !importAdmitted(job)) throw allocError;
        const errnoCode = allocError && typeof allocError === 'object' && 'code' in allocError && typeof allocError.code === 'string'
          ? allocError.code
          : 'UNKNOWN';
        if (errnoCode === 'PRECONDITION_FAILED' || errnoCode === 'OWNER_CHANGED' || errnoCode === 'PROFILE_HELD' || errnoCode === 'PERMISSION_DENIED') {
          throw allocError;
        }
        throw new DialogueWorkspaceAllocationError(errnoCode);
      }
      if (signal.aborted) throw new Error('cancelled');
      job.request.preSend();
      workingDir = normalizeWorkingDirForStorage(allocatedDialogueDir) ?? allocatedDialogueDir;
      directoryIssue = null;
    } else {
      const exists = await checkDirectory(source.cwd!);
      directoryIssue = exists === null ? 'directory-unconfirmed' : exists ? null : 'missing-dir';
      workingDir = normalizedSourceCwd;
    }
    if (signal.aborted) throw new Error('cancelled');
    job.request.preSend();
    await runImportTx({
      action: 'begin',
      now,
      session: {
        id: sessionId,
        title: source.title,
        workingDir,
        workspaceKind: isDialogue ? 'dialogue' : 'project',
        model: route.model || 'default',
        providerId: route.providerId,
        effort: route.effort,
        permissionMode: route.permissionMode,
        status: source.archived ? 'archived' : 'active',
        tokensUsed: 0,
        userSendAt: source.updatedAt,
        agentKind: route.agentKind,
        createdAt: source.createdAt,
        updatedAt: source.updatedAt,
      },
      record: {
        source: source.source,
        sourceSessionId: job.terminal?.recordId ?? source.sourceSessionId,
        fingerprint: job.terminal?.revision ?? `${source.sizeBytes}:${source.updatedAt}`,
        version: source.unsupportedVersion ?? null,
        mode: adapter.native ? 'native' : 'handoff',
        originalCwd: source.cwd,
        requestId: job.view.requestId,
      },
    });

    const effectiveSource = isDialogue && allocatedDialogueDir
      ? { ...source, cwd: allocatedDialogueDir }
      : source;

    let materialized: NativeMaterialization | null = null;
    if (adapter.native && adapter.materialize && (!source.conversationOnly || job.terminal)) {
      item.step = 'copy';
      emit(job);
      materialized = await adapter.materialize(effectiveSource, {
        independentCopy: !!job.terminal,
        cindySessionId: sessionId,
        ownerId: job.ownerId, assertCurrent: job.request.preSend, pathFor: importExecution.getStore()?.pathFor,
        signal,
        route: { providerId: route.providerId, model: route.model },
      });
      job.request.preSend();
    }

    item.step = 'messages';
    emit(job);
    const sink = createMessageSink({
      sessionId,
      agentKind: adapter.native ? route.agentKind : null,
      startAt: source.createdAt || source.updatedAt || now,
      beforeWrite: () => {
        job.request.preSend();
        if (signal.aborted) throw new Error('cancelled');
      },
      onWritten: (count) => {
        item.messagesWritten = count;
        emit(job);
      },
    });
    for await (const message of adapter.read(source, { cindySessionId: sessionId, nativeSessionId: materialized?.sdkSessionId, signal })) {
      if (signal.aborted) throw new Error('cancelled');
      await sink.push(message);
    }
    if (signal.aborted) throw new Error('cancelled');
    await sink.flush();
    item.messagesWritten = sink.written;
    if (sink.written === 0) throw new ImportEmptyError();
    job.request.preSend();
    await recordPrRefsForImportedMessages(sessionId, job.request);

    item.step = 'verify';
    emit(job);
    let mode: 'native' | 'handoff' = 'handoff';
    let marker: Awaited<ReturnType<typeof buildImportHandoffMarker>> | undefined;
    let sdkSessionId: string | null = null;
    let nativeIssue: ImportItemIssue | null = null;
    if (materialized && adapter.verify) {
      const outcome = await adapter.verify(materialized, effectiveSource).catch((err) => ({
        ok: false as const,
        reason: 'native-unloadable' as const,
        detail: err instanceof Error ? err.message : String(err),
      }));
      if (outcome.ok) {
        mode = 'native';
        sdkSessionId = materialized.sdkSessionId;
      } else {
        nativeIssue = 'native-unloadable';
        log.warn('native copy failed verification, falling back to handoff', { key, detail: outcome.detail });
      }
    }
    job.request.preSend();
    if (job.terminal && mode !== 'native') throw new Error('Independent terminal copy unavailable');
    await writeImportCards({
      sessionId,
      agentKind: adapter.native ? route.agentKind : null,
      firstCreatedAt: sink.firstCreatedAt,
      lastCreatedAt: sink.lastCreatedAt,
      meta: {
        source: source.source,
        sourceLabel: adapter.label,
        importedAt: now,
        originalCwd: source.cwd,
        mode,
        harness: route.agentKind,
        ...(route.harnessLabel ? { harnessLabel: route.harnessLabel } : {}),
      },
    });
    if (mode === 'handoff') {
      marker = await buildImportHandoffMarker({
        sessionId,
        fromLabel: adapter.label,
        toHarness: route.agentKind,
        toLabel: route.harnessLabel,
      });
    }
    if (signal.aborted) throw new Error('cancelled');
    if (job.terminal && job.terminal.revision !== await terminalRevision(source)) throw new Error('Terminal history changed');
    job.request.preSend();
    await runImportTx({
      action: 'commit',
      sessionId,
      now: Date.now(),
      status: directoryIssue ? 'action' : 'ready',
      mode,
      issue: directoryIssue ?? nativeIssue,
      unhide: true,
      sessionPatch: {
        sdkSessionId,
        onlyIfHidden: true,
        ...(isDialogue
          ? { workingDir, workspaceKind: 'dialogue' as const }
          : {}),
      },
      ...(marker ? { marker } : {}),
    });
    Object.assign(item, {
      status: directoryIssue ? 'action' : 'ready',
      step: null,
      mode,
      issue: directoryIssue,
    });
  } catch (err) {
    const pause = (error: unknown) => {
      if (!(error instanceof ImportAdmissionError) && importAdmitted(job)) return;
      if (!signal.aborted) Object.assign(item, { status: 'queued', step: null, sessionId: null, messagesWritten: 0 });
      throw error instanceof ImportAdmissionError ? error : new ImportAdmissionError('Import admission changed', { cause: error });
    };
    pause(err);
    if (signal.aborted) {
      await cleanupCreatedDialogueDir(createdDialogueDir, () => importAdmitted(job));
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    log.warn('session import item failed', { key, cancelled: signal.aborted, error: message });
    await runImportTx({ action: 'abort', sessionId, requestId: job.view.requestId }).catch(pause);
    await cleanupCreatedDialogueDir(createdDialogueDir, () => importAdmitted(job));
    const cancelled = signal.aborted;
    Object.assign(item, {
      status: cancelled ? 'cancelled' : 'failed',
      step: null,
      sessionId: null,
      issue: cancelled ? null : err instanceof ImportEmptyError ? 'empty' : (/ENOSPC/.test(message) ? 'disk-full' : 'read-failed'),
    });
  } finally {
    emit(job, true);
    persist(job);
  }
}

function deferImportRecovery(job: Job): void {
  recoveredOwners.delete(JSON.stringify([job.owner, job.dbEpoch]));
  if (jobs.get(job.view.requestId) === job) jobs.delete(job.view.requestId);
}

async function runJob(job: Job): Promise<void> {
  const { signal } = job.controller;
  const sources = await resolveSourceSessions(job.keys, { includeImported: true }).catch(() => new Map<string, SourceSession>());
  const queue = job.keys.filter((k) => {
    const item = itemView(job, k);
    if (signal.aborted || !isPendingItem(item)) return false;
    if (!sources.has(k)) {
      Object.assign(item, { status: 'failed', issue: 'not-found' });
      return false;
    }
    return true;
  });
  const directories = new Map<string, Promise<boolean | null>>();
  const checkDirectory = (cwd: string) => {
    const known = directories.get(cwd);
    if (known) return known;
    const pending = checkImportDirectory(cwd, job.controller.signal);
    directories.set(cwd, pending);
    return pending;
  };
  const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    for (let key = queue.shift(); key; key = queue.shift()) {
      if (signal.aborted || !importAdmitted(job)) return;
      await importOne(job, key, sources.get(key)!, checkDirectory);
    }
  });
  const settled = await Promise.allSettled(workers);
  const failed = settled.find(result => result.status === 'rejected');
  if (!importAdmitted(job) || settled.some(result => result.status === 'rejected' && result.reason instanceof ImportAdmissionError)) {
    deferImportRecovery(job);
    log.info('session import paused by admission change', { requestId: job.view.requestId });
    return;
  }
  if (signal.aborted) {
    try {
      await abortAbandoned(job.view.requestId, job.abandoned);
      job.request.preSend();
      job.abandoned = [];
    } catch (error) {
      deferImportRecovery(job);
      throw error;
    }
    Object.assign(job.view, cancelledView(job.view));
  } else {
    if (failed) throw failed.reason;
    job.view.status = 'done';
    job.view.finishedAt = Date.now();
  }
  invalidateImportScan();
  persist(job);
  const visibleItems = job.view.items.filter(
    (item) => item.sessionId && (item.status === 'ready' || item.status === 'action'),
  );
  const visible = visibleItems[0];
  if (visible?.sessionId) {
    const includeArchived = visibleItems.some((item) => sources.get(item.key)?.archived !== false);
    if (includeArchived) job.runtime.sessionCreated(visible.sessionId, { includeArchived: true });
    else job.runtime.sessionCreated(visible.sessionId);
  }
  emit(job, true);
  log.info('session import job finished', {
    requestId: job.view.requestId,
    items: job.view.items.length,
    ready: job.view.items.filter((i) => i.status === 'ready').length,
    action: job.view.items.filter((i) => i.status === 'action').length,
    failed: job.view.items.filter((i) => i.status === 'failed').length,
  });
}

export async function startImport(keys: string[], terminal?: TerminalCopy): Promise<ImportJobView> {
  const request = captureImportRequest();
  const scope = JSON.stringify([request.owner, request.epoch]);
  const reservedKeys = reservations.get(scope) ?? new Set<string>();
  const inFlight = new Set<string>(reservedKeys);
  for (const other of jobs.values()) {
    if (!ownerCurrent(other) || other.view.status !== 'running') continue;
    for (const item of other.view.items) if (isPendingItem(item)) inFlight.add(item.key);
  }
  const unique = [...new Set(keys)].filter((k) => !inFlight.has(k));
  if (terminal && (keys.length !== 1 || unique.length !== 1)) throw new Error('Terminal import already in progress');
  if (unique.length === 0) {
    const running = [...jobs.values()].find((j) => ownerCurrent(j) && j.view.status === 'running' && keys.some((k) => j.keys.includes(k)));
    if (running) return running.view;
  }
  reservations.set(scope, reservedKeys);
  for (const k of unique) reservedKeys.add(k);
  try {
    return await withImportRequest(request, () => createJob(unique, terminal));
  } finally {
    for (const k of unique) reservedKeys.delete(k);
    if (!reservedKeys.size) reservations.delete(scope);
  }
}

async function createJob(unique: string[], terminal?: TerminalCopy): Promise<ImportJobView> {
  const sources = await resolveSourceSessions(unique, { includeImported: !!terminal });
  const runtime = await importRuntime();
  currentImportRequest()?.preSend();
  const view: ImportJobView = {
    requestId: randomUUID(),
    status: 'running',
    startedAt: Date.now(),
    finishedAt: null,
    items: unique.map((key) => {
      const s = sources.get(key);
      return {
        key,
        source: (s?.source ?? key.split(':')[0]) as ImportItemView['source'],
        title: s?.title ?? key,
        status: s ? 'queued' : 'failed',
        step: null,
        messagesWritten: 0,
        mode: null,
        harness: null,
        issue: s ? null : 'not-found',
        sessionId: null,
      };
    }),
  };
  const job = newJob(view, unique, runtime);
  job.terminal = terminal;
  jobs.set(view.requestId, job);
  try { persist(job, true); } catch (error) { jobs.delete(view.requestId); throw error; }
  launchJob(job);
  return view;
}

function launchJob(job: Job) {
  const result = withImportRequest(job.request, () => runJob(job));
  const flight = importExecution.getStore()?.track(result) ?? result;
  void flight.catch(error => log.warn('session import job interrupted', { error: String(error) }));
}

export function cancelImport(requestId: string): boolean {
  const job = jobs.get(requestId);
  if (!job || !ownerCurrent(job) || job.view.status !== 'running') return false;
  if (job.controller.signal.aborted) return true;
  if (!job.persistCancellation()) return false;
  job.controller.abort();
  return true;
}

export function latestImportJob(): ImportJobView | null {
  let latest: Job | null = null;
  for (const job of jobs.values()) {
    if (ownerCurrent(job) && (!latest || job.view.startedAt > latest.view.startedAt)) latest = job;
  }
  return latest?.view ?? null;
}

export function importJob(requestId: string): ImportJobView | null {
  const job = jobs.get(requestId);
  return job && ownerCurrent(job) ? job.view : null;
}

export function hasImportJob(requestId: string): boolean {
  return jobs.has(requestId);
}

export async function recoverInterruptedImports(): Promise<void> {
  const captured = captureImportRequest();
  const owner = JSON.stringify([captured.owner, captured.epoch]);
  if (recoveredOwners.has(owner)) return;
  const active = recoveries.get(owner);
  if (active) return active;
  const recovery = withImportRequest(captured, recover).then(() => { captured.preSend(); recoveredOwners.add(owner); });
  recoveries.set(owner, recovery);
  try { await recovery; } finally { recoveries.delete(owner); }
}

const recoveries = new Map<string, Promise<void>>();
async function recover() {
  const request = currentImportRequest()!;
  const dir = receiptDir();
  const runtime = await importRuntime();
  request.preSend();
  let names: string[] = [];
  try {
    names = (await fsp.readdir(importPath(dir))).filter((n) => n.endsWith('.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    request.preSend();
    const file = importPath(path.join(dir, name));
    const raw = readAtomicFileSync(file, { repair: false });
    if (!raw) continue;
    let parsed: { keys: string[]; view: ImportJobView; terminal?: TerminalCopy; abandoned?: unknown };
    try {
      parsed = JSON.parse(raw) as typeof parsed;
    } catch {
      continue;
    }
    if (!parsed?.view || !Array.isArray(parsed.keys) || name !== parsed.view.requestId + '.json' || importJob(parsed.view.requestId)) continue;
    const view = parsed.view;
    const abandoned = Array.isArray(parsed.abandoned) ? parsed.abandoned.filter((id): id is string => typeof id === 'string') : [];
    await abortAbandoned(view.requestId, abandoned);
    request.preSend();
    if (view.status !== 'running') {
      if (view.finishedAt && Date.now() - view.finishedAt > 7 * 24 * 3600_000) {
        const expiredFile = importPath(path.join(dir, name));
        await fsp.rm(expiredFile, { force: true }).catch(() => undefined);
        continue;
      }
      const job = newJob(view, parsed.keys, runtime);
      if (abandoned.length) persist(job, true);
      jobs.set(view.requestId, job);
      continue;
    }
    for (const item of view.items) {
      if (item.status === 'running') Object.assign(item, { status: 'queued', step: null });
    }
    const job = newJob(view, parsed.keys, runtime);
    jobs.set(view.requestId, job);
    job.terminal = parsed.terminal;
    log.info('resuming interrupted session import', { requestId: view.requestId });
    launchJob(job);
  }
}

export function beginImportRecovery() {
  const recovery = recoverInterruptedImports();
  const tracked = importExecution.getStore()?.track(recovery) ?? recovery;
  void tracked.catch(error => log.warn('session import recovery deferred', { error: String(error) }));
}

export function hasRunningImport(): boolean {
  for (const job of jobs.values()) if (ownerCurrent(job) && job.view.status === 'running') return true;
  return false;
}

export async function relocateImportedSession(sessionId: string, workingDir: string): Promise<void> {
  const request = captureImportRequest();
  return withImportRequest(request, async () => {
    if (!(await dirExists(workingDir))) throw Object.assign(new Error('folder does not exist'), { code: 'INVALID_PARAMS' });
    request.preSend();
    const record = await request.dbClient.queryOne<{ source: string; sourceSessionId: string }>(
      'SELECT source, source_session_id AS sourceSessionId FROM session_imports WHERE session_id = ?',
      [sessionId],
    );
    if (!record) throw Object.assign(new Error('not an imported task'), { code: 'NOT_FOUND' });
    const dir = normalizeWorkingDirForStorage(workingDir) ?? workingDir;
    let sdkPatch: { sdkSessionId?: string } = {};
    if (record.source === 'pi') {
      const key = `pi:${record.sourceSessionId}`;
      const source = (await resolveSourceSessions([key], { includeImported: true })).get(key);
      const adapter = adapterFor('pi');
      if (!source || !adapter?.materialize) {
        throw Object.assign(new Error('original Pi session is no longer available'), { code: 'NOT_FOUND' });
      }
      request.preSend();
      const copy = await adapter.materialize({ ...source, cwd: dir }, {
        cindySessionId: sessionId,
        ownerId: request.ownerId, assertCurrent: request.preSend, pathFor: importExecution.getStore()?.pathFor,
      });
      if (copy) sdkPatch = { sdkSessionId: copy.sdkSessionId };
    }
    await runImportTx({
      action: 'commit',
      sessionId,
      now: Date.now(),
      status: 'ready',
      issue: null,
      unhide: true,
      sessionPatch: { ...sdkPatch, workingDir: dir },
    });
    for (const job of jobs.values()) {
      if (!ownerCurrent(job)) continue;
      const item = job.view.items.find((i) => i.sessionId === sessionId);
      if (item) {
        Object.assign(item, { status: 'ready', issue: null });
        emit(job, true);
        persist(job);
      }
    }
  });
}
