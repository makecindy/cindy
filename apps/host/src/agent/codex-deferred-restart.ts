import type { Maker } from '@cindy/maker-core';
import type { CodexAgent } from '@cindy/maker-core/agents/codex';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import {
  DeferredCodexRestartService,
  runMemoryChangeWithCodexRestart,
} from '../../../desktop/src/main/maker-ipc/deferredCodexRestart.js';
import { createDeferredRestartSettledWake } from '../../../desktop/src/main/maker-ipc/deferredRestartQueueWiring.js';
import {
  CodexCredentialModeSwitchBusyError,
  isCredentialModeSwitchBusyError,
  isLocalSessionBusy,
  prepareLocalCodexCredentialModeSwitch,
} from '../../../desktop/src/main/maker-host/codex-credential-switch.js';

type LocalCodexChangeGuard = Awaited<ReturnType<CodexAgent['beginLocalHostCredentialChange']>>;

export interface HostDeferredCodexRestartDeps {
  maker: Pick<Maker, 'listActiveSessions' | 'closeSession'>;
  codex: Pick<CodexAgent, 'beginLocalHostCredentialChange' | 'disposeLocalHostForCredentialChange'> | null;
  isCurrent: () => boolean;
  isSessionInTurn: (sessionId: string) => boolean;
  wakeSession: (sessionId: string, reason: string) => void;
  prepareCodexMcp?: () => Promise<unknown>;
  shutdownCodexEnvironment?: () => Promise<void>;
  onAfterFinalize?: () => Promise<void> | void;
  logger?: {
    info: (message: string, meta?: Record<string, unknown>) => void;
    warn: (message: string, meta?: Record<string, unknown>) => void;
  };
}

/**
 * Host counterpart to Desktop's `DeferredCodexRestartService` + `applyCodexSpawnConfigChangeWithRestart`
 * (`register.ts:3909-3964`, `25164-25188` and `maker-host/index.ts:3361-3503`).
 *
 * When a spawn-time Codex configuration change (e.g. `maker:subagent-model-settings:set/reset`)
 * runs while no local Codex session is in a turn, it soft-closes idle local Codex sessions,
 * retires the shared app-server, commits the change, and finalizes the restart. When any local
 * Codex session is busy, the setting is persisted immediately and the soft restart is deferred
 * until all local Codex sessions settle.
 */
export function createHostDeferredCodexRestart(deps: HostDeferredCodexRestartDeps) {
  let activeGuard: LocalCodexChangeGuard | null = null;

  const listLocalCodexSessions = () =>
    deps.maker
      .listActiveSessions()
      .filter((session) => session.agentKind === 'codex' && !session.remoteHostId);

  const prepare = async (options: { allLocalHosts?: boolean } = {}): Promise<void> => {
    if (activeGuard) {
      throw new Error('Codex credential mode change is already in progress');
    }
    const guard = deps.codex
      ? await deps.codex.beginLocalHostCredentialChange('Codex spawn config changed', {
          ...options,
          busyError: () => new CodexCredentialModeSwitchBusyError([]),
        })
      : null;
    let prepared = false;
    try {
      await prepareLocalCodexCredentialModeSwitch({
        maker: deps.maker,
        isSessionInTurn: deps.isSessionInTurn,
      });
      guard?.assertIdle();
      if (options.allLocalHosts) {
        await guard?.retireActiveHost();
      }
      activeGuard = guard;
      prepared = true;
    } finally {
      if (!prepared) {
        guard?.release();
      }
    }
  };

  const cancel = (): void => {
    const guard = activeGuard;
    activeGuard = null;
    guard?.release();
  };

  const finalize = async (options: { prepareMcpEnvironment?: boolean } = {}): Promise<void> => {
    const guard = activeGuard;
    try {
      if (options.prepareMcpEnvironment && deps.prepareCodexMcp) {
        await deps.prepareCodexMcp();
      }
    } catch (error) {
      if (activeGuard === guard) activeGuard = null;
      guard?.release();
      throw error;
    }
    if (activeGuard !== guard) {
      guard?.release();
      return;
    }
    activeGuard = null;
    if (guard || deps.codex) {
      if (guard) {
        await guard.finalize();
      } else {
        await deps.codex?.disposeLocalHostForCredentialChange();
      }
      await deps.onAfterFinalize?.();
    }
  };

  const restart = async (applyRuntime: () => Promise<boolean>): Promise<void> => {
    await prepare({ allLocalHosts: true });
    const ownedGuard = activeGuard;
    try {
      if ((await applyRuntime()) === false) return;
      if (!deps.isCurrent()) return;
      await deps.shutdownCodexEnvironment?.();
      if (activeGuard !== ownedGuard) return;
      await finalize({ prepareMcpEnvironment: true });
    } finally {
      if (activeGuard === ownedGuard) {
        cancel();
      }
    }
  };

  const service = new DeferredCodexRestartService({
    restart,
    hasBusyLocalCodexSession: () =>
      listLocalCodexSessions().some((session) => isLocalSessionBusy(session, deps.isSessionInTurn)),
    listLocalCodexSessionIds: () => listLocalCodexSessions().map((session) => session.id),
    onQueueGateReleased: createDeferredRestartSettledWake({
      wakeSession: deps.wakeSession,
    }),
    logger: deps.logger,
  });

  const applyCodexSpawnConfigChangeWithRestart = async <T extends object>(
    persist: () => Promise<T>,
    stillValid?: () => boolean,
  ): Promise<T & { codexRestartDeferred: boolean }> => {
    const gatedSessionIds = service.listGatedSessionIds();
    return runMemoryChangeWithCodexRestart(
      {
        prepare: async () => {
          try {
            await prepare({ allLocalHosts: true });
          } catch (error) {
            if (isCredentialModeSwitchBusyError(error)) throw error;
            throwIpcError('INTERNAL', error instanceof Error ? error.message : String(error));
          }
        },
        finalize: () => finalize({ prepareMcpEnvironment: true }),
        cancel,
        scheduleDeferredRestart: (reason, applyRuntime) => {
          service.schedule(reason, applyRuntime);
        },
        clearDeferredRestart: () => {
          service.clear();
          for (const sessionId of gatedSessionIds) {
            deps.wakeSession(sessionId, 'deferred-codex-restart-superseded');
          }
        },
        takePendingApplyRuntime: () => service.takePendingApplyRuntime(),
        logger: deps.logger,
      },
      {
        persist,
        reason: 'subagent-spawn-config-change',
        stillValid,
      },
    );
  };

  return {
    service,
    applyCodexSpawnConfigChangeWithRestart,
  };
}
