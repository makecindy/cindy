import type { AgentSessionHandle, EngineKind, MakerDeps, StartSessionOptions } from '@cindy/maker-core';
import { RemoteConnectionPool, type PooledRemoteConnection } from '../../../../desktop/src/main/remote-agent/controller/connectionPool.js';
import type { RemoteAgentPoller, RemoteAgentInvoke } from '../../../../desktop/src/main/remote-agent/controller/poller.js';
import type { SharedAccessTeardown } from '../../../../desktop/src/main/remote-agent/controller/proxyHandle.js';
import { RemoteAgentRunClient } from '../../../../desktop/src/main/remote-agent/controller/runClient.js';
import { dbToMakerAgentKind } from '../../../../desktop/src/shared/agentKindConversion.js';
import { providerGroupMemberKey } from '../../../../desktop/src/shared/providerGroup.js';
import { isProviderShareAgentDeviceId, providerShareIdOfAgentDeviceId } from '../../../../desktop/src/shared/providerShare.js';

export interface ShareSessionTarget {
  readonly memberKey: string;
  readonly providerId: string;
  readonly agentDeviceId: string;
  readonly shareId: string;
}

export interface ShareSessionRow {
  readonly agentKind: string;
  readonly workspaceKind?: string | null;
  readonly workingDir?: string | null;
  readonly remoteHostId?: string | null;
}

export interface ShareSessionTransport {
  readonly shareId: string;
  readonly sessionId: string;
  readonly memberKey?: string;
  readonly wirePeer: string;
  readonly executorDeviceId: string;
  readonly runsOnOwner: boolean;
  readonly generation: number;
  readonly signal: AbortSignal;
  readonly invoke: RemoteAgentInvoke;
  readonly poller: RemoteAgentPoller;
  check(): void;
  alive(): boolean;
  setActiveCheck(check: (() => boolean) | null): void;
  onInvalid(listener: (reason: Error) => void): () => void;
  release(reason?: string): void;
}

export interface ShareSessionOutboundPort {
  acquireTransport(input: {
    readonly shareId: string;
    readonly sessionId: string;
    readonly memberKey?: string;
  }): ShareSessionTransport;
  disposed?(): boolean;
}

export type ShareSessionEndDetail =
  | 'shared-grant-expired'
  | 'shared-executor-changed'
  | 'account-changed'
  | 'profile-held'
  | 'share-access-changed';

export interface ShareSessionDiagnostic {
  readonly sessionId: string;
  readonly shareId: string;
  readonly memberKey: string;
  readonly executorDeviceId: string;
  readonly sharedAccessEnd: SharedAccessTeardown['sharedAccessEnd'];
  readonly detail: ShareSessionEndDetail;
  readonly message: string;
}

export interface ShareSessionRemoteStartInput {
  readonly shareId: string;
  readonly agentKind: Exclude<EngineKind, 'acp'>;
  readonly options: StartSessionOptions;
  readonly transport: ShareSessionTransport;
  readonly pool: RemoteConnectionPool;
  readonly startupSignal: AbortSignal;
  assertStartupCurrent(): void;
  reconnectAuthorization(isCurrent: () => boolean, options?: { force?: boolean }): Promise<void>;
  canRecoverAuthorization(): boolean;
}

export interface ProviderShareSessionStarterDeps {
  readonly deviceStarter: NonNullable<MakerDeps['startDeviceAgentSession']>;
  readonly shareOutbound?: (() => ShareSessionOutboundPort | null) | ShareSessionOutboundPort | null;
  writable(): boolean;
  ownerScope?(): string | null;
  held?(): boolean;
  holdGeneration?(): number;
  readonly changes?: readonly ((listener: () => void) => () => void)[];
  readSession(sessionId: string): ShareSessionRow | null;
  readProviderGroupBinding?(sessionId: string): {
    readonly providerId: string;
    readonly memberKey: string;
    readonly groupDeviceId?: string | null;
  } | null;
  codexPath?(): string | undefined;
  startRemoteSession(input: ShareSessionRemoteStartInput): Promise<AgentSessionHandle>;
  createPool?(
    wirePeer: string,
    readCaps: () => Promise<{ maxRuns: number; idleReclaimMinutes?: number }>,
  ): RemoteConnectionPool;
  onDiagnostic?(diagnostic: ShareSessionDiagnostic): void;
  readonly log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

const MAX_DIAGNOSTICS = 256;

function normalizeSessionAgentKind(raw: string): Exclude<EngineKind, 'acp'> | null {
  if (raw === 'acp') return null;
  if (raw === 'claude-code' || raw === 'codex' || raw === 'pi') return raw;
  if (raw === 'cc') return dbToMakerAgentKind(raw);
  return null;
}

function isSupportedWorkspace(row: ShareSessionRow): boolean {
  if (typeof row.remoteHostId === 'string' && row.remoteHostId.length > 0) return false;
  const kind = row.workspaceKind ?? 'project';
  if (kind !== 'project' && kind !== 'dialogue') return false;
  if (kind === 'project' && row.workingDir !== undefined) {
    return typeof row.workingDir === 'string' && row.workingDir.trim().length > 0;
  }
  return true;
}

function isSupportedEngine(kind: Exclude<EngineKind, 'acp'>, codexPath?: string): boolean {
  return kind !== 'codex' || (typeof codexPath === 'string' && codexPath.length > 0);
}

function shareError(code: string, message: string, closeReason?: ShareSessionEndDetail): Error {
  return Object.assign(new Error(`[${code}] ${message}`), {
    code,
    ...(closeReason ? { closeReason } : {}),
  });
}

function toSharedAccessEnd(detail: ShareSessionEndDetail): SharedAccessTeardown['sharedAccessEnd'] {
  return detail === 'shared-grant-expired' ? 'shared-grant-expired' : 'shared-permission-changed';
}

export function createProviderShareSessionStarterCore(deps: ProviderShareSessionStarterDeps) {
  const diagnostics = new Map<string, ShareSessionDiagnostic>();
  const peerPools = new Map<string, {
    readonly pool: RemoteConnectionPool;
    readonly transports: Set<ShareSessionTransport>;
  }>();

  function resolveOutbound(): ShareSessionOutboundPort | null {
    if (!deps.shareOutbound) return null;
    return typeof deps.shareOutbound === 'function' ? deps.shareOutbound() : deps.shareOutbound;
  }

  function recordDiagnostic(diagnostic: ShareSessionDiagnostic): void {
    diagnostics.delete(diagnostic.sessionId);
    if (diagnostics.size >= MAX_DIAGNOSTICS) {
      diagnostics.delete(diagnostics.keys().next().value!);
    }
    diagnostics.set(diagnostic.sessionId, diagnostic);
    deps.log?.warn('shared remote agent session ended', {
      sessionId: diagnostic.sessionId,
      shareId: diagnostic.shareId,
      memberKey: diagnostic.memberKey,
      executorDeviceId: diagnostic.executorDeviceId,
      sharedAccessEnd: diagnostic.sharedAccessEnd,
      detail: diagnostic.detail,
    });
    try {
      deps.onDiagnostic?.(diagnostic);
    } catch {}
  }

  function poolEntryFor(wirePeer: string): {
    readonly pool: RemoteConnectionPool;
    readonly transports: Set<ShareSessionTransport>;
  } {
    let entry = peerPools.get(wirePeer);
    if (!entry) {
      const transports = new Set<ShareSessionTransport>();
      const readCaps = async () => {
        for (const candidate of transports) {
          if (candidate.alive()) return RemoteAgentRunClient.caps(candidate.invoke);
        }
        throw shareError('REMOTE_AGENT_UNAVAILABLE', 'No live shared transport is available to read capabilities.');
      };
      const pool = deps.createPool
        ? deps.createPool(wirePeer, readCaps)
        : new RemoteConnectionPool({ log: deps.log, readCaps });
      entry = { pool, transports };
      peerPools.set(wirePeer, entry);
    }
    return entry;
  }

  function prunePoolEntry(
    wirePeer: string,
    entry: { readonly pool: RemoteConnectionPool; readonly transports: Set<ShareSessionTransport> },
  ): void {
    if (entry.transports.size === 0 && entry.pool.size === 0 && peerPools.get(wirePeer) === entry) {
      peerPools.delete(wirePeer);
    }
  }

  function wrapPoolForTransport(
    entry: { readonly pool: RemoteConnectionPool; readonly transports: Set<ShareSessionTransport> },
    transport: ShareSessionTransport,
    onLeave: () => void,
  ): RemoteConnectionPool {
    return new Proxy(entry.pool, {
      get(target, property) {
        if (property === 'add') {
          return (member: PooledRemoteConnection) => {
            transport.setActiveCheck(() => member.occupiesSlot());
            const leave = target.add(member);
            return () => {
              transport.setActiveCheck(() => false);
              leave();
              onLeave();
              prunePoolEntry(transport.wirePeer, entry);
            };
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  function canStartShare(target: ShareSessionTarget, sessionId: string): boolean {
    try {
      if (typeof sessionId !== 'string' || !sessionId) return false;
      if (!target || typeof target !== 'object') return false;
      const outbound = resolveOutbound();
      if (!outbound || outbound.disposed?.() === true) return false;
      if (deps.writable() !== true || deps.held?.() === true) return false;
      const shareId = providerShareIdOfAgentDeviceId(target.agentDeviceId);
      if (!shareId || shareId !== target.shareId) return false;
      if (typeof target.providerId !== 'string' || !target.providerId) return false;
      if (target.memberKey !== providerGroupMemberKey(target.agentDeviceId, target.providerId)) return false;
      const row = deps.readSession(sessionId);
      if (!row) return false;
      const engine = normalizeSessionAgentKind(row.agentKind);
      if (!engine || !isSupportedEngine(engine, deps.codexPath?.())) return false;
      return isSupportedWorkspace(row);
    } catch {
      return false;
    }
  }

  const startDeviceAgentSession: NonNullable<MakerDeps['startDeviceAgentSession']> = async input => {
    const shareId = providerShareIdOfAgentDeviceId(input.deviceId);
    if (!shareId) {
      if (isProviderShareAgentDeviceId(input.deviceId)) {
        throw shareError('REMOTE_AGENT_INVALID', 'Invalid shared computer target.');
      }
      return deps.deviceStarter(input);
    }

    const outbound = resolveOutbound();
    if (!outbound || outbound.disposed?.() === true) {
      throw shareError('REMOTE_AGENT_UNAVAILABLE', 'Shared computer execution is unavailable on this Host.');
    }
    const sessionId = input.options.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) {
      throw shareError('REMOTE_AGENT_INVALID', 'Shared remote agent sessions require a session id.');
    }
    if (input.agentKind === 'acp') {
      throw shareError('REMOTE_AGENT_UNSUPPORTED', 'Plugin engines are unavailable on shared computers in Host.');
    }
    if (!isSupportedEngine(input.agentKind, deps.codexPath?.())) {
      throw shareError('REMOTE_AGENT_UNSUPPORTED', 'The Host Codex workspace executor is unavailable.');
    }
    if (typeof input.options.remoteHostId === 'string' && input.options.remoteHostId.length > 0) {
      throw shareError('REMOTE_AGENT_UNSUPPORTED', 'SSH remote workspaces cannot run on a shared computer.');
    }
    if (deps.writable() !== true || deps.held?.() === true) {
      throw shareError(
        'REMOTE_AGENT_UNAVAILABLE',
        'Shared computer execution is unavailable while this profile is not writable.',
        deps.held?.() === true ? 'profile-held' : 'account-changed',
      );
    }

    const providerId = input.options.providerId;
    if (typeof providerId !== 'string' || !providerId) {
      throw shareError('REMOTE_AGENT_UNAVAILABLE', 'Shared computer execution requires a provider id.');
    }
    const computedMemberKey = providerGroupMemberKey(input.deviceId, providerId);
    const binding = deps.readProviderGroupBinding?.(sessionId) ?? null;
    if (binding !== null && binding.memberKey !== computedMemberKey) {
      throw shareError(
        'PERMISSION_DENIED',
        'The shared computer member key does not match the session group binding.',
      );
    }
    const memberKey = computedMemberKey;

    const initialOwnerScope = deps.ownerScope?.();
    const initialHoldGeneration = deps.holdGeneration?.();
    const transport = outbound.acquireTransport({ shareId, sessionId, memberKey });
    const pinnedExecutorDeviceId = transport.executorDeviceId;
    const pinnedModel = input.options.model;
    const startupController = new AbortController();
    let ended = false;
    let manualClosing = false;
    let rawClose: AgentSessionHandle['close'] | null = null;
    let poolEntry: { readonly pool: RemoteConnectionPool; readonly transports: Set<ShareSessionTransport> } | null = null;
    const offs: Array<() => void> = [];

    const classifyDetail = (error?: unknown): ShareSessionEndDetail => {
      if (initialOwnerScope !== undefined && deps.ownerScope?.() !== initialOwnerScope) return 'account-changed';
      if (deps.held?.() === true
        || (initialHoldGeneration !== undefined && deps.holdGeneration?.() !== initialHoldGeneration)) {
        return 'profile-held';
      }
      const closeReason = (error as { closeReason?: unknown } | null)?.closeReason;
      if (closeReason === 'shared-grant-expired') return 'shared-grant-expired';
      if (closeReason === 'shared-executor-changed') return 'shared-executor-changed';
      if (closeReason === 'account-changed') return 'account-changed';
      if (closeReason === 'profile-held') return 'profile-held';
      return 'share-access-changed';
    };

    const assertScopeCurrent = () => {
      if (initialOwnerScope !== undefined && deps.ownerScope?.() !== initialOwnerScope) {
        throw shareError('REMOTE_AGENT_ACCOUNT_CHANGED', 'The signed-in account changed.', 'account-changed');
      }
      if (deps.held?.() === true
        || (initialHoldGeneration !== undefined && deps.holdGeneration?.() !== initialHoldGeneration)) {
        throw shareError('REMOTE_AGENT_UNAVAILABLE', 'This profile is currently held.', 'profile-held');
      }
      if (deps.writable() !== true) {
        throw shareError('REMOTE_AGENT_UNAVAILABLE', 'This profile is no longer writable.', 'share-access-changed');
      }
      transport.check();
      if (transport.executorDeviceId !== pinnedExecutorDeviceId) {
        throw shareError(
          'REMOTE_AGENT_UNAVAILABLE',
          'The shared execution computer changed.',
          'shared-executor-changed',
        );
      }
    };

    const detachAll = () => {
      while (offs.length > 0) {
        const off = offs.pop()!;
        try { off(); } catch {}
      }
      if (poolEntry) {
        poolEntry.transports.delete(transport);
        prunePoolEntry(transport.wirePeer, poolEntry);
      }
    };

    const terminateLive = (reasonError?: unknown): Promise<void> => {
      if (ended) return Promise.resolve();
      ended = true;
      const detail = classifyDetail(reasonError);
      const sharedAccessEnd = toSharedAccessEnd(detail);
      const message = reasonError instanceof Error ? reasonError.message : detail;
      recordDiagnostic({
        sessionId,
        shareId,
        memberKey,
        executorDeviceId: pinnedExecutorDeviceId,
        sharedAccessEnd,
        detail,
        message,
      });
      detachAll();
      if (!startupController.signal.aborted) {
        startupController.abort(reasonError instanceof Error ? reasonError : shareError('REMOTE_AGENT_UNAVAILABLE', message, detail));
      }
      transport.release(detail);
      const closeFn = rawClose;
      if (!closeFn) return Promise.resolve();
      const teardown: SharedAccessTeardown = { reason: 'account-boundary', sharedAccessEnd };
      return closeFn(teardown).catch(error => {
        deps.log?.warn('shared remote agent close notification failed', {
          sessionId,
          sharedAccessEnd,
          detail,
          error: String(error),
        });
      });
    };

    const finishManual = () => {
      if (ended) return;
      ended = true;
      detachAll();
    };

    let handle: AgentSessionHandle;
    try {
      poolEntry = poolEntryFor(transport.wirePeer);
      poolEntry.transports.add(transport);
      offs.push(transport.onInvalid(reason => { void terminateLive(reason); }));
      for (const subscribe of deps.changes ?? []) {
        offs.push(subscribe(() => {
          try {
            assertScopeCurrent();
          } catch (error) {
            void terminateLive(error);
          }
        }));
      }
      assertScopeCurrent();
      handle = await deps.startRemoteSession({
        shareId,
        agentKind: input.agentKind,
        options: input.options,
        transport,
        pool: wrapPoolForTransport(poolEntry, transport, () => {
          if (!manualClosing && !ended) {
            finishManual();
            transport.release('closed');
          }
        }),
        startupSignal: input.options.startupSignal
          ? AbortSignal.any([startupController.signal, input.options.startupSignal]) : startupController.signal,
        assertStartupCurrent: assertScopeCurrent,
        reconnectAuthorization: async (isCurrent) => {
          if (!isCurrent()) {
            throw shareError('REMOTE_AGENT_EXPIRED', 'The shared task has ended on this computer.');
          }
          try {
            assertScopeCurrent();
          } catch (error) {
            void terminateLive(error);
            throw error;
          }
        },
        canRecoverAuthorization: () => {
          try {
            assertScopeCurrent();
            return true;
          } catch {
            return false;
          }
        },
      });
    } catch (error) {
      if (!ended) {
        ended = true;
        detachAll();
        transport.release('shared-start-failed');
      }
      throw error;
    }

    rawClose = handle.close.bind(handle);
    try {
      assertScopeCurrent();
      if (ended) {
        throw shareError('REMOTE_AGENT_UNAVAILABLE', 'Shared computer execution ended during startup.');
      }
    } catch (error) {
      if (!ended) {
        await terminateLive(error);
      } else {
        const diag = diagnostics.get(sessionId);
        const teardown: SharedAccessTeardown = {
          reason: 'account-boundary',
          sharedAccessEnd: diag?.sharedAccessEnd ?? 'shared-permission-changed',
        };
        await rawClose(teardown).catch(() => undefined);
      }
      throw error;
    }

    return new Proxy(handle, {
      get(target, property, receiver) {
        if (property === 'requiresModelSwitchRebuild') {
          const original = target.requiresModelSwitchRebuild;
          if (typeof original !== 'function') return original;
          return async (model: string, options?: Parameters<NonNullable<AgentSessionHandle['requiresModelSwitchRebuild']>>[1]) => {
            assertScopeCurrent();
            if (model !== pinnedModel) return true;
            return original.call(target, model, options);
          };
        }
        if (property === 'setModel') {
          const original = target.setModel;
          if (typeof original !== 'function') return original;
          return async (model: string, options?: Parameters<NonNullable<AgentSessionHandle['setModel']>>[1]) => {
            assertScopeCurrent();
            if (model !== pinnedModel) {
              throw shareError(
                'REMOTE_AGENT_UNAVAILABLE',
                'Shared computer authorization is bound to the current model; start a new turn to switch models.',
              );
            }
            return original.call(target, model, options);
          };
        }
        if (property === 'close') {
          return async (options?: Parameters<AgentSessionHandle['close']>[0]) => {
            manualClosing = true;
            finishManual();
            try {
              await rawClose!(options);
            } finally {
              manualClosing = false;
              transport.release('closed');
              if (poolEntry) prunePoolEntry(transport.wirePeer, poolEntry);
            }
          };
        }
        if (property === 'detach') {
          const original = target.detach;
          if (typeof original !== 'function') return original;
          return async (options?: Parameters<NonNullable<AgentSessionHandle['detach']>>[0]) => {
            manualClosing = true;
            finishManual();
            try {
              await original.call(target, options);
            } finally {
              manualClosing = false;
              transport.release('detached');
              if (poolEntry) prunePoolEntry(transport.wirePeer, poolEntry);
            }
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };

  return {
    startDeviceAgentSession,
    canStartShare,
    lastDiagnostic: (sessionId: string): ShareSessionDiagnostic | null => diagnostics.get(sessionId) ?? null,
    poolForPeer: (wirePeer: string): RemoteConnectionPool | null => peerPools.get(wirePeer)?.pool ?? null,
  };
}

export type ProviderShareSessionStarter = ReturnType<typeof createProviderShareSessionStarterCore>;
