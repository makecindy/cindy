/**
 * Electron-free Git context core (`get`, `get-for-session`, `watch`, `unwatch`).
 *
 * Shared by Desktop (`git-context/ipc.ts`) and the Node Host (`apps/host`).
 * Intentionally excludes PR badges (`pr-refs`, `pr-status`, `mr-status`) and
 * GitHub/GitLab token chains so Host never loads `electron`, `BrowserWindow`,
 * `githubToken.desktop`, or `outbound-fetch.desktop`.
 */

import path from 'node:path';
import { eq } from 'drizzle-orm';

import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import type { DataOwnerBroadcastScope } from '../device-link/broadcastTapCore.js';
import { createLogger } from '../logger.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { optionalNullableString, requireString } from '../utils/ipcValidate.js';
import * as worktreeStore from '../worktree/worktreeStore.js';
import {
  GitContextService,
  type GitContextSnapshot,
  type GitWatchSubscribeFn,
} from './GitContextService.js';
import {
  getSessionGitTelemetryCandidateLive,
  resolveSessionGitDirLive,
  type SessionGitDirResult,
} from './sessionDirResolver.js';
import {
  resolveAuthoritativeSessionGitTarget,
  resolveRemoteSessionGitDir,
  type RemoteGitHost,
  type StoredSessionGitTarget,
} from './remoteSessionDirResolver.js';

const log = createLogger('git-context/core');

export const GIT_CONTEXT_CORE_INVOKE = {
  GET: 'git-context:get',
  GET_FOR_SESSION: 'git-context:get-for-session',
  WATCH: 'git-context:watch',
  UNWATCH: 'git-context:unwatch',
} as const;

export const GIT_CONTEXT_CHANGED_CHANNEL = 'git-context:changed';

export interface GitContextWatchOwnerScopePort {
  capture(): DataOwnerBroadcastScope;
  isCurrent(scope: DataOwnerBroadcastScope): boolean;
}

export interface GitContextCoreDeps {
  onChanged: (snapshot: GitContextSnapshot, ownerStamp?: DataOwnerPushStamp) => void;
  subscribeFn?: GitWatchSubscribeFn;
  unwatchGraceMs?: number;
  resolveRemoteGitHost?: (remoteHostId: string) => Promise<RemoteGitHost | null>;
  isDeviceLinkInvoke?: () => boolean;
  /**
   * Optional account-scope binding for long-lived Desktop watchers.
   * When supplied, each watch captures the active account push stamp and
   * late events from invalidated accounts are dropped before broadcasting.
   */
  watchOwnerScope?: GitContextWatchOwnerScopePort;
}

export interface ParsedGetForSessionInput {
  sessionId: string;
  fallbackWorkingDir: string | null;
  fallbackWorktreePath: string | null;
  requestedRemoteHostId: string | null;
}

/** Validate and normalize the `git-context:get-for-session` IPC payload. */
export function parseGetForSessionPayload(payload: unknown): ParsedGetForSessionInput {
  const obj = payload as {
    sessionId?: unknown;
    workingDir?: unknown;
    worktreePath?: unknown;
    remoteHostId?: unknown;
  };
  const sessionId = requireString(obj?.sessionId, 'sessionId');
  const fallbackWorkingDir =
    typeof obj?.workingDir === 'string' && obj.workingDir !== '' ? obj.workingDir : null;
  const fallbackWorktreePath =
    typeof obj?.worktreePath === 'string' && obj.worktreePath !== '' ? obj.worktreePath : null;
  const requestedRemoteHostId = optionalNullableString(obj?.remoteHostId) ?? null;
  return { sessionId, fallbackWorkingDir, fallbackWorktreePath, requestedRemoteHostId };
}

/**
 * Resolve the authoritative local/SSH git target from DB session state.
 * Fails closed (`null`) when the session row is missing, mismatched, or DB lookup fails.
 */
export async function lookupAuthoritativeSessionGitTarget(
  sessionId: string,
  requestedRemoteHostId: string | null,
  deviceLinkInvoke: boolean,
): Promise<StoredSessionGitTarget | null> {
  try {
    const db = getDbClient().drizzle;
    const [row] = await db
      .select({
        workingDir: sessions.workingDir,
        worktreePath: sessions.worktreePath,
        remoteHostId: sessions.remoteHostId,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (!row) return null;
    return resolveAuthoritativeSessionGitTarget({
      stored: row,
      requestedRemoteHostId,
      isDeviceLink: deviceLinkInvoke,
      liveLocalWorktreePath: worktreeStore.get(sessionId)?.path ?? null,
    });
  } catch (err) {
    log.warn('remote git context session lookup failed', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** Resolve git context for an already-authorized local or SSH session target. */
export async function resolveSessionGitContextTarget(
  input: {
    sessionId: string;
    fallbackWorkingDir: string | null;
    fallbackWorktreePath: string | null;
    remoteHostId: string | null;
  },
  resolveRemoteGitHost?: (remoteHostId: string) => Promise<RemoteGitHost | null>,
): Promise<SessionGitDirResult> {
  if (input.remoteHostId) {
    if (!resolveRemoteGitHost) return { workdir: null, head: null, source: null };
    const host = await resolveRemoteGitHost(input.remoteHostId);
    if (!host) return { workdir: null, head: null, source: null };
    const telemetryPath = await getSessionGitTelemetryCandidateLive(
      input.sessionId,
      // SSH sessions run through the bash-based remote runtime; a
      // device-link session without nested SSH probes its controlled
      // host filesystem and must retain that process platform.
      'linux',
    );
    return resolveRemoteSessionGitDir({
      telemetryPath,
      fallbackWorktreePath: input.fallbackWorktreePath,
      fallbackWorkingDir: input.fallbackWorkingDir,
      host,
    });
  }
  return resolveSessionGitDirLive({
    sessionId: input.sessionId,
    fallbackWorktreePath: input.fallbackWorktreePath,
    fallbackWorkingDir: input.fallbackWorkingDir,
  });
}

/**
 * Create Electron-free handlers for `git-context:get`, `get-for-session`,
 * `watch`, and `unwatch`, backed by a dedicated `GitContextService` instance.
 */
export function createGitContextCore(deps: GitContextCoreDeps) {
  const watchedScopes = new Map<string, DataOwnerBroadcastScope>();
  interface ControllerWatchToken {
    workdir: string;
    released: boolean;
  }
  const controllerWatches = new Map<string, Map<string, ControllerWatchToken[]>>();
  let ownerEpoch = 0;
  let disposed = false;

  const service = new GitContextService({
    onChanged: (snapshot) => {
      if (deps.watchOwnerScope) {
        const scope = watchedScopes.get(snapshot.workdir);
        if (!scope || !deps.watchOwnerScope.isCurrent(scope)) return;
        deps.onChanged(snapshot, scope.ownerStamp);
        return;
      }
      deps.onChanged(snapshot);
    },
    subscribeFn: deps.subscribeFn,
    unwatchGraceMs: deps.unwatchGraceMs,
  });
  const checkDeviceLink = deps.isDeviceLinkInvoke ?? isDeviceLinkInvoke;

  function removeControllerToken(controllerId: string, key: string, token: ControllerWatchToken): void {
    const map = controllerWatches.get(controllerId);
    const list = map?.get(key);
    if (!map || !list) return;
    const idx = list.indexOf(token);
    if (idx !== -1) list.splice(idx, 1);
    if (list.length === 0) map.delete(key);
    if (map.size === 0) controllerWatches.delete(controllerId);
  }

  function releaseControllerToken(token: ControllerWatchToken, callUnwatch: boolean): void {
    if (token.released) return;
    token.released = true;
    if (callUnwatch) {
      void service.unwatch(token.workdir).catch(() => undefined);
    }
  }

  function clearAllControllerTokens(): void {
    for (const entries of controllerWatches.values()) {
      for (const tokens of entries.values()) {
        for (const token of tokens) token.released = true;
      }
    }
    controllerWatches.clear();
  }

  function releaseController(controllerId: string): void {
    const entries = controllerWatches.get(controllerId);
    if (!entries) return;
    controllerWatches.delete(controllerId);
    for (const tokens of entries.values()) {
      for (const token of tokens) {
        releaseControllerToken(token, true);
      }
    }
  }

  function releaseAllControllers(keep?: (controllerId: string) => boolean): void {
    for (const controllerId of [...controllerWatches.keys()]) {
      if (keep?.(controllerId)) continue;
      releaseController(controllerId);
    }
  }

  return {
    service,
    get(workdir: unknown): Promise<GitContextSnapshot> {
      const dir = requireString(workdir, 'workdir');
      return service.get(dir);
    },
    async getForSession(payload: unknown): Promise<SessionGitDirResult> {
      const parsed = parseGetForSessionPayload(payload);
      let { fallbackWorkingDir, fallbackWorktreePath } = parsed;
      let remoteHostId = parsed.requestedRemoteHostId;
      const deviceLinkInvoke = checkDeviceLink();

      if (deviceLinkInvoke || parsed.requestedRemoteHostId) {
        const target = await lookupAuthoritativeSessionGitTarget(
          parsed.sessionId,
          parsed.requestedRemoteHostId,
          deviceLinkInvoke,
        );
        if (!target) return { workdir: null, head: null, source: null };
        fallbackWorkingDir = target.workingDir;
        fallbackWorktreePath = target.worktreePath;
        remoteHostId = target.remoteHostId;
      }

      return resolveSessionGitContextTarget(
        {
          sessionId: parsed.sessionId,
          fallbackWorkingDir,
          fallbackWorktreePath,
          remoteHostId,
        },
        deps.resolveRemoteGitHost,
      );
    },
    async watch(workdir: unknown): Promise<void> {
      if (disposed) return;
      const dir = requireString(workdir, 'workdir');
      const key = path.resolve(dir);
      if (deps.watchOwnerScope) {
        const epoch = ownerEpoch;
        const scope = deps.watchOwnerScope.capture();
        if (!deps.watchOwnerScope.isCurrent(scope)) return;
        watchedScopes.set(key, scope);
        await service.watch(key);
        // If invalidateOwnerWatches()/dispose() ran while `service.watch` awaited,
        // `service.dispose()` already tore down our entry; avoid calling `unwatch`
        // on a replacement watch registered by the next account for the same dir.
        if (epoch === ownerEpoch && !deps.watchOwnerScope.isCurrent(scope)) {
          if (watchedScopes.get(key) === scope) watchedScopes.delete(key);
          await service.unwatch(key).catch(() => undefined);
        }
        return;
      }
      await service.watch(key);
    },
    async unwatch(workdir: unknown): Promise<void> {
      const dir = requireString(workdir, 'workdir');
      await service.unwatch(dir);
    },
    /**
     * Controller-isolated watch with single-release tokens so remote controllers
     * cannot decrement local window or sibling controller refcounts, and permanent
     * disconnects or in-flight watch races settle each reference strictly once.
     */
    async watchForController(controllerId: string, workdir: unknown): Promise<void> {
      if (disposed) return;
      const dir = requireString(workdir, 'workdir');
      const key = path.resolve(dir);
      const epoch = ownerEpoch;
      let scope: DataOwnerBroadcastScope | undefined;
      if (deps.watchOwnerScope) {
        scope = deps.watchOwnerScope.capture();
        if (!deps.watchOwnerScope.isCurrent(scope)) return;
        watchedScopes.set(key, scope);
      }
      const token: ControllerWatchToken = { workdir: key, released: false };
      let map = controllerWatches.get(controllerId);
      if (!map) {
        map = new Map<string, ControllerWatchToken[]>();
        controllerWatches.set(controllerId, map);
      }
      let list = map.get(key);
      if (!list) {
        list = [];
        map.set(key, list);
      }
      list.push(token);

      try {
        await service.watch(key);
      } catch (error) {
        removeControllerToken(controllerId, key, token);
        releaseControllerToken(token, false);
        throw error;
      }

      if (disposed || epoch !== ownerEpoch) {
        removeControllerToken(controllerId, key, token);
        token.released = true;
        return;
      }
      if (scope && !deps.watchOwnerScope!.isCurrent(scope)) {
        if (watchedScopes.get(key) === scope) watchedScopes.delete(key);
        removeControllerToken(controllerId, key, token);
        releaseControllerToken(token, true);
      }
    },
    async unwatchForController(controllerId: string, workdir: unknown): Promise<void> {
      const dir = requireString(workdir, 'workdir');
      const key = path.resolve(dir);
      const map = controllerWatches.get(controllerId);
      const list = map?.get(key);
      if (!map || !list || list.length === 0) return;
      const token = list.pop()!;
      if (list.length === 0) map.delete(key);
      if (map.size === 0) controllerWatches.delete(controllerId);
      if (!token.released) {
        token.released = true;
        await service.unwatch(key);
      }
    },
    releaseController,
    releaseAllControllers,
    invalidateOwnerWatches(): Promise<void> {
      ownerEpoch += 1;
      clearAllControllerTokens();
      watchedScopes.clear();
      return service.dispose();
    },
    dispose(): Promise<void> {
      disposed = true;
      ownerEpoch += 1;
      clearAllControllerTokens();
      watchedScopes.clear();
      return service.dispose();
    },
  };
}
