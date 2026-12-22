import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { eq } from 'drizzle-orm';
import type { AutoReviewDecision, ReviewableAction } from '@cindy/maker-core';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey } from '../../../../desktop/src/main/appSessionState.js';
import { isPathInsideDir } from '../../../../desktop/src/main/cindy-brain/dirDeposit.js';
import type { GhostGrantConfirmBridge } from '../../../../desktop/src/main/cindy-brain/ghostGrantConfirmBridge.js';
import {
  clampPluginTaskPermissionMode,
  readAllPluginTaskConfigs,
  type PluginTaskConfig,
} from '../../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import { GhostWorkspaceSlot } from '../../../../desktop/src/main/cindy-brain/workspaceSlot.js';
import { getDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createPluginDraftSession, findActiveSessionByWorkdir } from '../../../../desktop/src/main/localDb/ipc/pluginWorkspaceSessions.js';
import { sessions } from '../../../../desktop/src/main/localDb/schema.js';
import { getSessionFsSnapshot } from '../../../../desktop/src/main/localDb/sessionFsSnapshot.js';
import { getSelectedNewMakerRoute } from '../../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import type { GhostPipeWorkspaceResult, InstalledGhost } from '../../../../desktop/src/shared/ghost.js';
import type { HostPromptDocumentTarget } from '../../host-confirmations.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';
import { getHostNewMakerDefaultsByVendor } from '../remote-draft-preferences.js';

export interface HostPluginWorkspacePlatform {
  canOpenPluginWorkspace(): boolean;
  requestPluginPickDialog(request: {
    documentId: string;
    ownerGeneration: number;
    ghostName: string;
    purpose: string | null;
    fileAccess: boolean;
    lane?: 'workspace';
  }, signal: AbortSignal): Promise<{ cancelled: boolean; directory: string | null; assertCurrent(): void }>;
  focusPluginTask(request: {
    documentId: string;
    ownerGeneration: number;
    sessionId: string;
  }, signal: AbortSignal): Promise<{ assertCurrent(): void }>;
}

export interface HostPluginWorkspaceExecution {
  agentKind?: 'cc' | 'codex' | 'pi';
  model?: string;
  providerId?: string | null;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
}

export interface HostPluginWorkspaceCall {
  readonly signal: AbortSignal;
  isLive(): boolean;
  getGhost(id: string): InstalledGhost | null;
  getMutationTarget(id: string): string | null;
  callInfo(callId: string): { ghostId: string; sessionId: string | null; sessionInstanceId?: string } | null;
  captureSessionAuthorization(sessionId: string, instanceId?: string): (() => boolean) | null;
  reviewPermissionAction(sessionId: string, instanceId: string, action: ReviewableAction): Promise<AutoReviewDecision>;
  requestConfirmation: GhostGrantConfirmBridge['request'];
}

export interface HostPluginWorkspaceRequestsPorts {
  selectMainDocument(): HostPromptDocumentTarget | null;
  readOwnerStamp(): HostIpcOwnerStamp | null;
  platform(): HostPluginWorkspacePlatform | null | undefined;
  admission: HostTaskWriteAdmissionDeps;
  sessionCreated(sessionId: string, workdir?: string): void;
  readTaskConfig?(pluginId: string): PluginTaskConfig;
  readSourceExecution?(sessionId: string): Promise<HostPluginWorkspaceExecution>;
  readDefaultExecution?(): Promise<HostPluginWorkspaceExecution | undefined>;
  now?(): number;
  log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface HostPluginWorkspaceRequests {
  available(): boolean;
  handleWorkspaceRequest(id: string, payload: unknown, call: HostPluginWorkspaceCall): Promise<GhostPipeWorkspaceResult>;
  invalidatePlugin(id: string): void;
  invalidateAll(): void;
  close(): void;
}

interface WorkspaceEntry {
  readonly id: string;
  readonly call: HostPluginWorkspaceCall;
  readonly owner: HostIpcOwnerStamp;
  readonly admit: () => void;
  readonly config: PluginTaskConfig;
  readonly cancel: AbortController;
  readonly target?: HostPromptDocumentTarget | null;
}

const WINDOW_UNAVAILABLE = 'PLUGIN_WORKSPACE_WINDOW_UNAVAILABLE';
const PICK_REPLY_REJECTED = 'PLATFORM_PLUGIN_PICK_SCOPE_INVALID';
export const SOURCE_UNAVAILABLE = '无法读取发起任务的本机模型配置，请明确选择新任务的模型';
const LOCAL_AGENTS = new Set(['cc', 'codex', 'pi']);

function notReady(message: string): GhostPipeWorkspaceResult {
  return { ok: false, errorCode: 'HOST_NOT_READY', message };
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  void work.catch(() => undefined);
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function localAgent(value: unknown): 'cc' | 'codex' | 'pi' | undefined {
  const agent = value === 'claude-code' || value === 'claude' ? 'cc' : value;
  return typeof agent === 'string' && LOCAL_AGENTS.has(agent) ? agent as 'cc' | 'codex' | 'pi' : undefined;
}

export async function readStoredExecution(sessionId: string): Promise<HostPluginWorkspaceExecution> {
  const [row] = await getDbClient().drizzle.select({
    agentKind: sessions.agentKind,
    model: sessions.model,
    providerId: sessions.providerId,
    effort: sessions.effort,
    fastMode: sessions.fastMode,
    remoteHostId: sessions.remoteHostId,
    agentDeviceId: sessions.agentDeviceId,
  }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  const agentKind = localAgent(row?.agentKind);
  if (!row || !agentKind || !row.model || row.remoteHostId || row.agentDeviceId) throw new Error(SOURCE_UNAVAILABLE);
  return { agentKind, model: row.model, providerId: row.providerId, effort: row.effort ?? undefined, fastMode: row.fastMode };
}

export async function readHostDefaultExecution(): Promise<HostPluginWorkspaceExecution | undefined> {
  const scope = activeOwnerScopeKey();
  await getHostNewMakerDefaultsByVendor();
  if (activeOwnerScopeKey() !== scope) throw new Error('PLUGIN_WORKSPACE_OWNER_CHANGED');
  const route = getSelectedNewMakerRoute(scope);
  const agentKind = localAgent(route?.harness);
  if (!route || !agentKind || route.agentDeviceId || route.modelGroup) return undefined;
  return { agentKind, model: route.model, providerId: route.providerId, effort: route.effort || undefined, fastMode: route.fastMode };
}

export function savedRouteNeedsDesktop(config: PluginTaskConfig): boolean {
  return Boolean(config.agentDeviceId || config.modelGroup || config.agentKind === 'acp');
}

export function selectExecution(config: PluginTaskConfig, source: HostPluginWorkspaceExecution | undefined) {
  const agentKind = localAgent(config.agentKind) ?? source?.agentKind;
  const model = config.model ?? source?.model;
  const sameIdentity = !!source && source.agentKind === agentKind && source.model === model;
  const providerId = config.providerId ?? (sameIdentity ? source.providerId ?? undefined : undefined);
  const effort = config.effort ?? (sameIdentity ? source.effort : undefined);
  return {
    ...(agentKind ? { agentKind } : {}),
    ...(model ? { model } : {}),
    ...(providerId ? { providerId } : {}),
    effort: effort ?? '',
    fastMode: config.fastMode ?? (sameIdentity ? source.fastMode : false) ?? false,
  };
}

export function createHostPluginWorkspaceRequests(ports: HostPluginWorkspaceRequestsPorts): HostPluginWorkspaceRequests {
  const stop = new AbortController();
  const scope = new AsyncLocalStorage<WorkspaceEntry>();
  const entries = new Set<WorkspaceEntry>();
  const readStoredConfig = ports.readTaskConfig ?? ((id: string) => readAllPluginTaskConfigs({ allowMigrate: false })[id] ?? {});
  const readConfig = (id: string, ghost: InstalledGhost | null): PluginTaskConfig =>
    ghost && ghost.manifest.showTaskPreferences !== false ? readStoredConfig(id) : {};
  const readSource = ports.readSourceExecution ?? readStoredExecution;
  const readDefault = ports.readDefaultExecution ?? readHostDefaultExecution;

  const writable = (entry: WorkspaceEntry) => {
    try {
      entry.admit();
      return true;
    } catch {
      return false;
    }
  };
  const accountCurrent = (entry: WorkspaceEntry) => {
    const owner = ports.readOwnerStamp();
    return !!owner?.dataOwnerId && matchesHostIpcOwnerStamp(owner, entry.owner);
  };
  const windowCurrent = (entry: WorkspaceEntry) => {
    const target = entry.target;
    return target === undefined || (!!target && !target.registration.signal.aborted
      && matchesHostIpcOwnerStamp(target.registration.owner, entry.owner)
      && ports.selectMainDocument()?.registration === target.registration);
  };
  const current = (entry: WorkspaceEntry) => !stop.signal.aborted && !entry.cancel.signal.aborted && entries.has(entry)
    && entry.call.isLive() && accountCurrent(entry) && windowCurrent(entry) && writable(entry);
  const entryFor = (id: string) => {
    const entry = scope.getStore();
    return entry && entry.id === id ? entry : null;
  };

  async function openDialog(params: { ghostName: string; purpose: string | null; ghostId: string; mobilePageId?: string }) {
    const entry = entryFor(params.ghostId);
    const platform = ports.platform();
    const target = entry?.target;
    if (!entry || params.mobilePageId !== undefined || !target || !platform?.canOpenPluginWorkspace()
      || !current(entry)) throw new Error(WINDOW_UNAVAILABLE);
    const signal = AbortSignal.any([stop.signal, entry.cancel.signal, entry.call.signal, target.registration.signal]);
    const request = platform.requestPluginPickDialog({
      documentId: target.registration.document,
      ownerGeneration: entry.owner.ownerGeneration,
      ghostName: params.ghostName,
      purpose: params.purpose,
      fileAccess: false,
      lane: 'workspace',
    }, signal);
    let reply: Awaited<typeof request>;
    try {
      reply = await untilAborted(request, signal);
      reply.assertCurrent();
    } catch (error) {
      if (!current(entry)) return null;
      if (error instanceof Error && error.message === PICK_REPLY_REJECTED) {
        ports.log?.warn('plugin workspace pick reply rejected', { ghostId: entry.id });
        entry.cancel.abort();
        return null;
      }
      throw error;
    }
    return current(entry) && !reply.cancelled ? reply.directory : null;
  }

  function focus(sessionId: string) {
    const entry = scope.getStore();
    const platform = ports.platform();
    const target = ports.selectMainDocument();
    if (!entry || !target || target.registration.signal.aborted || !matchesHostIpcOwnerStamp(target.registration.owner, entry.owner)
      || !platform?.canOpenPluginWorkspace() || !current(entry)) {
      ports.log?.warn('plugin workspace focus skipped', { ghostId: entry?.id });
      return;
    }
    const signal = AbortSignal.any([stop.signal, target.registration.signal]);
    void platform.focusPluginTask({
      documentId: target.registration.document,
      ownerGeneration: entry.owner.ownerGeneration,
      sessionId,
    }, signal).then(reply => reply.assertCurrent()).catch(error => {
      ports.log?.warn('plugin workspace focus failed', {
        ghostId: entry.id,
        err: error instanceof Error ? error.message : String(error),
      });
    });
  }

  const slot = new GhostWorkspaceSlot({
    getGhost: id => entryFor(id)?.call.getGhost(id) ?? null,
    getMutationTarget: id => entryFor(id)?.call.getMutationTarget(id) ?? null,
    showDirectoryDialog: openDialog,
    resolveCallContext: callId => scope.getStore()?.call.callInfo(callId) ?? null,
    getSessionDirInfo: async sessionId => {
      const snapshot = await getSessionFsSnapshot(sessionId);
      return snapshot ? { workingDir: snapshot.workingDir, remoteHostId: snapshot.remoteHostId } : null;
    },
    statDir: async dirAbs => {
      try {
        return (await fs.promises.stat(dirAbs)).isDirectory() ? 'ok' : 'not-directory';
      } catch (error) {
        return (error as NodeJS.ErrnoException)?.code === 'ENOTDIR' ? 'not-directory' : 'not-found';
      }
    },
    isInsideWorkdir: (dirAbs, workdirAbs) => {
      try {
        return isPathInsideDir(fs.realpathSync.native(workdirAbs), fs.realpathSync.native(dirAbs));
      } catch {
        return false;
      }
    },
    confirmDir: async ({ ghostId, sessionId, dirAbs }) => {
      const entry = entryFor(ghostId);
      if (!entry) throw new Error(WINDOW_UNAVAILABLE);
      const decision = await entry.call.requestConfirmation(sessionId, {
        ghostId,
        ghostName: entry.call.getGhost(ghostId)?.manifest.name ?? ghostId,
        lane: 'workspace',
        items: [{ name: path.basename(dirAbs), absPath: dirAbs, size: 0, isDirectory: true }],
      });
      if (decision.confirmed) return { ok: true };
      return {
        ok: false,
        message: decision.reason === 'timeout'
          ? '确认超时:用户未在时限内响应,本次工作区会话请求已取消'
          : '用户拒绝了本次工作区会话请求,不要重试;如确有需要请先与用户沟通',
      };
    },
    ...(ports.now ? { now: ports.now } : {}),
    ...(ports.log ? { log: ports.log } : {}),
  });
  slot.setSessionService({
    captureSessionAuthorization: (sessionId, instanceId) =>
      scope.getStore()?.call.captureSessionAuthorization(sessionId, instanceId) ?? null,
    reviewPermissionAction: async (sessionId, instanceId, action) => {
      const entry = scope.getStore();
      return entry ? entry.call.reviewPermissionAction(sessionId, instanceId, action)
        : { verdict: 'block', reason: 'The workspace request is no longer active.' };
    },
    findActiveSessionByWorkdir,
    createDraftSession: async params => {
      const entry = entryFor(params.ghostId);
      if (!entry) return null;
      const proceed = () => (params.shouldContinue?.() ?? true) && current(entry)
        && isDeepStrictEqual(readConfig(entry.id, entry.call.getGhost(entry.id)), entry.config);
      const config = entry.config;
      const source = config.agentKind && config.model && config.providerId ? undefined
        : params.sourceSessionId ? await readSource(params.sourceSessionId) : await readDefault();
      if (!proceed()) return null;
      return createPluginDraftSession({
        dirAbs: params.dirAbs,
        title: params.title,
        ghostId: params.ghostId,
        shouldContinue: proceed,
        defaults: { ...selectExecution(config, source), permissionMode: clampPluginTaskPermissionMode(config.permissionMode) },
        notifySessionCreated: info => ports.sessionCreated(info.sessionId, info.workdir),
      });
    },
    focusSession: focus,
  });

  const available = () => {
    if (stop.signal.aborted || ports.platform()?.canOpenPluginWorkspace() !== true) return false;
    const owner = ports.readOwnerStamp();
    const target = ports.selectMainDocument();
    return !!owner?.dataOwnerId && !!target && !target.registration.signal.aborted
      && matchesHostIpcOwnerStamp(target.registration.owner, owner);
  };

  return {
    available,
    async handleWorkspaceRequest(id, payload, call) {
      const request = payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload as { mode?: unknown; focus?: unknown; mobilePageId?: unknown } : null;
      const ghost = call.getGhost(id);
      const permitted = ghost?.enabled === true && ghost.manifest.workspace === true && request !== null;
      const config = readConfig(id, ghost);
      const needsWindow = request?.mode === 'pick' || request?.focus === true;
      if (permitted) {
        if (request.mobilePageId !== undefined) return notReady('This Host cannot open a workspace from a phone plugin page');
        if (savedRouteNeedsDesktop(config)) return notReady('This plugin saves a task route that only the original Cindy app can run');
        if (needsWindow && !available()) return notReady('The original Cindy window is unavailable');
      }
      const owner = ports.readOwnerStamp();
      if (!owner?.dataOwnerId || stop.signal.aborted || !call.isLive()) return notReady('The plugin request is no longer active');
      const stamp = { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration };
      let admit: () => void;
      try {
        admit = captureHostTaskWriteAdmission(ports.admission, { owner: stamp, signal: call.signal });
        admit();
      } catch {
        return notReady('This Host is not accepting task changes right now');
      }
      const entry: WorkspaceEntry = {
        id,
        call,
        owner: stamp,
        admit,
        config,
        cancel: new AbortController(),
        ...(permitted && request.mode === 'pick' ? { target: ports.selectMainDocument() } : {}),
      };
      entries.add(entry);
      try {
        return await scope.run(entry, () => slot.handleRequest(id, payload, () => current(entry)));
      } finally {
        entries.delete(entry);
      }
    },
    invalidatePlugin(id) {
      for (const entry of entries) if (entry.id === id) entry.cancel.abort();
    },
    invalidateAll() {
      for (const entry of entries) entry.cancel.abort();
    },
    close() {
      stop.abort();
      for (const entry of entries) entry.cancel.abort();
    },
  };
}
