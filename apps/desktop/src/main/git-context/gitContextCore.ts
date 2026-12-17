import path from 'node:path';
import { eq } from 'drizzle-orm';

import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { optionalNullableString, requireBoundedString, requireString, throwIpcError } from '../utils/ipcValidate.js';
import {
  GIT_CONTEXT_CHANGED_CHANNEL,
  GIT_CONTEXT_GET_CHANNEL,
  GIT_CONTEXT_GET_FOR_SESSION_CHANNEL,
  GIT_CONTEXT_UNWATCH_CHANNEL,
  GIT_CONTEXT_WATCH_CHANNEL,
} from '@cindy/device-link';
import * as worktreeStore from '../worktree/worktreeStore.js';
import {
  GitContextService,
  type GitContextSnapshot,
  type GitWatchAuthorizer,
  type GitWatchOptions,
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

export const GIT_CONTEXT_CORE_INVOKE = {
  GET: GIT_CONTEXT_GET_CHANNEL,
  GET_FOR_SESSION: GIT_CONTEXT_GET_FOR_SESSION_CHANNEL,
  WATCH: GIT_CONTEXT_WATCH_CHANNEL,
  UNWATCH: GIT_CONTEXT_UNWATCH_CHANNEL,
} as const;

const MAX_WATCHES_PER_CONTROLLER = 64;

export interface GitContextCoreDeps {
  onChanged: (snapshot: GitContextSnapshot) => void;
  subscribeFn: GitWatchSubscribeFn;
  unwatchGraceMs?: number;
  resolveRemoteGitHost?: (remoteHostId: string) => Promise<RemoteGitHost | null>;
  isDeviceLinkInvoke?: () => boolean;
}

export interface ParsedGetForSessionInput {
  sessionId: string;
  fallbackWorkingDir: string | null;
  fallbackWorktreePath: string | null;
  requestedRemoteHostId: string | null;
}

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

export async function lookupAuthoritativeSessionGitTarget(
  sessionId: string,
  requestedRemoteHostId: string | null,
  deviceLinkInvoke: boolean,
): Promise<StoredSessionGitTarget | null> {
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
}

export interface SessionGitContextAuthorizers {
  authorizeDir?: (dir: string) => Promise<boolean>;
  authorizeGitDir?: (gitDir: string) => Promise<boolean>;
}

export async function resolveSessionGitContextTarget(
  input: {
    sessionId: string;
    fallbackWorkingDir: string | null;
    fallbackWorktreePath: string | null;
    remoteHostId: string | null;
  },
  resolveRemoteGitHost?: (remoteHostId: string) => Promise<RemoteGitHost | null>,
  authorizers?: SessionGitContextAuthorizers,
): Promise<SessionGitDirResult> {
  if (input.remoteHostId) {
    if (!resolveRemoteGitHost) throwIpcError('PRECONDITION_FAILED', 'Remote Git host resolver is unavailable');
    const host = await resolveRemoteGitHost(input.remoteHostId);
    if (!host) return { workdir: null, head: null, source: null };
    const telemetryPath = await getSessionGitTelemetryCandidateLive(input.sessionId, 'linux');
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
  }, authorizers);
}

export function createGitContextCore(deps: GitContextCoreDeps) {
  const anonWatches = new Map<string, Map<string, string[]>>();
  const namedWatches = new Map<string, Map<string, Set<string>>>();
  let watchSeq = 0;
  let ownerEpoch = 0;
  let disposed = false;

  const service = new GitContextService({
    onChanged: deps.onChanged,
    subscribeFn: deps.subscribeFn,
    unwatchGraceMs: deps.unwatchGraceMs,
  });
  const checkDeviceLink = deps.isDeviceLinkInvoke ?? isDeviceLinkInvoke;

  function countControllerWatches(controllerId: string): number {
    let count = 0;
    const named = namedWatches.get(controllerId);
    if (named) {
      for (const set of named.values()) count += set.size;
    }
    const anonymous = anonWatches.get(controllerId);
    if (anonymous) {
      for (const list of anonymous.values()) count += list.length;
    }
    return count;
  }

  function removeAnonConsumer(controllerId: string, key: string, consumerId: string): void {
    const map = anonWatches.get(controllerId);
    const list = map?.get(key);
    if (!map || !list) return;
    const idx = list.indexOf(consumerId);
    if (idx !== -1) list.splice(idx, 1);
    if (list.length === 0) map.delete(key);
    if (map.size === 0) anonWatches.delete(controllerId);
  }

  function removeNamedConsumer(controllerId: string, key: string, consumerId: string): void {
    const map = namedWatches.get(controllerId);
    const set = map?.get(key);
    if (!map || !set) return;
    set.delete(consumerId);
    if (set.size === 0) map.delete(key);
    if (map.size === 0) namedWatches.delete(controllerId);
  }

  function releaseController(controllerId: string): void {
    const anon = anonWatches.get(controllerId);
    if (anon) {
      anonWatches.delete(controllerId);
      for (const [key, consumers] of anon) {
        for (const consumerId of consumers) {
          void service.unwatch(key, consumerId).catch(() => undefined);
        }
      }
    }
    const named = namedWatches.get(controllerId);
    if (named) {
      namedWatches.delete(controllerId);
      for (const [key, consumers] of named) {
        for (const consumerId of consumers) {
          void service.unwatch(key, consumerId).catch(() => undefined);
        }
      }
    }
  }

  function releaseAllControllers(keep?: (controllerId: string) => boolean): void {
    const ids = new Set<string>([...anonWatches.keys(), ...namedWatches.keys()]);
    for (const controllerId of ids) {
      if (keep?.(controllerId)) continue;
      releaseController(controllerId);
    }
  }

  return {
    service,
    get(workdir: unknown, options?: GitWatchOptions): Promise<GitContextSnapshot> {
      const dir = requireString(workdir, 'workdir');
      return service.get(dir, options);
    },
    async getForSession(payload: unknown, authorizers?: SessionGitContextAuthorizers): Promise<SessionGitDirResult> {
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
        authorizers,
      );
    },
    async watchForController(
      controllerId: string,
      workdir: unknown,
      consumer?: unknown,
      options?: { authorizeGitDir?: GitWatchAuthorizer },
    ): Promise<void> {
      if (disposed) return;
      const dir = requireString(workdir, 'workdir');
      const key = path.resolve(dir);
      const epoch = ownerEpoch;
      const hasExplicitConsumer = consumer !== undefined && consumer !== null && consumer !== '';
      const enforceCap = checkDeviceLink();
      const watchOptions: GitWatchOptions | undefined = options?.authorizeGitDir
        ? { authorizeGitDir: options.authorizeGitDir }
        : undefined;

      if (hasExplicitConsumer) {
        const label = requireBoundedString(consumer, 'watch consumer', 128);
        const consumerId = `remote:${controllerId}:c:${label}`;
        const existingNamed = namedWatches.get(controllerId)?.get(key)?.has(consumerId) ?? false;
        if (enforceCap && !existingNamed && countControllerWatches(controllerId) >= MAX_WATCHES_PER_CONTROLLER) {
          throwIpcError('PRECONDITION_FAILED', 'Too many Git context watches');
        }
        let map = namedWatches.get(controllerId);
        if (!map) {
          map = new Map<string, Set<string>>();
          namedWatches.set(controllerId, map);
        }
        let set = map.get(key);
        if (!set) {
          set = new Set<string>();
          map.set(key, set);
        }
        set.add(consumerId);
        try {
          await service.watch(key, consumerId, watchOptions);
        } catch (error) {
          removeNamedConsumer(controllerId, key, consumerId);
          throw error;
        }
        if (disposed || epoch !== ownerEpoch) {
          removeNamedConsumer(controllerId, key, consumerId);
        }
        return;
      }

      if (enforceCap && countControllerWatches(controllerId) >= MAX_WATCHES_PER_CONTROLLER) {
        throwIpcError('PRECONDITION_FAILED', 'Too many Git context watches');
      }
      const consumerId = `remote:${controllerId}#${++watchSeq}`;
      let map = anonWatches.get(controllerId);
      if (!map) {
        map = new Map<string, string[]>();
        anonWatches.set(controllerId, map);
      }
      let list = map.get(key);
      if (!list) {
        list = [];
        map.set(key, list);
      }
      list.push(consumerId);
      try {
        await service.watch(key, consumerId, watchOptions);
      } catch (error) {
        removeAnonConsumer(controllerId, key, consumerId);
        throw error;
      }
      if (disposed || epoch !== ownerEpoch) {
        removeAnonConsumer(controllerId, key, consumerId);
      }
    },
    async unwatchForController(controllerId: string, workdir: unknown, consumer?: unknown): Promise<void> {
      const dir = requireString(workdir, 'workdir');
      const key = path.resolve(dir);
      const hasExplicitConsumer = consumer !== undefined && consumer !== null && consumer !== '';

      if (hasExplicitConsumer) {
        const label = requireBoundedString(consumer, 'watch consumer', 128);
        const consumerId = `remote:${controllerId}:c:${label}`;
        const map = namedWatches.get(controllerId);
        const set = map?.get(key);
        if (!map || !set || !set.delete(consumerId)) return;
        if (set.size === 0) map.delete(key);
        if (map.size === 0) namedWatches.delete(controllerId);
        await service.unwatch(key, consumerId);
        return;
      }

      const map = anonWatches.get(controllerId);
      const list = map?.get(key);
      if (!map || !list || list.length === 0) return;
      const consumerId = list.pop()!;
      if (list.length === 0) map.delete(key);
      if (map.size === 0) anonWatches.delete(controllerId);
      await service.unwatch(key, consumerId);
    },
    releaseController,
    releaseAllControllers,
    invalidateOwnerWatches(): Promise<void> {
      ownerEpoch += 1;
      anonWatches.clear();
      namedWatches.clear();
      return service.dispose();
    },
    dispose(): Promise<void> {
      disposed = true;
      ownerEpoch += 1;
      anonWatches.clear();
      namedWatches.clear();
      return service.dispose();
    },
  };
}
