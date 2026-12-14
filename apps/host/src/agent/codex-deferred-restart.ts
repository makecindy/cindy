import type { Maker } from '@cindy/maker-core';
import type { CodexAgent } from '@cindy/maker-core/agents/codex';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import {
  DeferredCodexRestartService,
  runMemoryChangeWithCodexRestart,
} from '../../../desktop/src/main/maker-ipc/deferredCodexRestart.js';
import { refreshCodexMcpEnvironment } from '../../../desktop/src/main/maker-ipc/codexMcpRefresh.js';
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
  assertWritable?: () => void;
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

export function createHostDeferredCodexRestart(deps: HostDeferredCodexRestartDeps) {
  let activeGuard: LocalCodexChangeGuard | null = null;
  let preparing = false;

  const listLocalCodexSessions = () =>
    deps.maker
      .listActiveSessions()
      .filter((session) => session.agentKind === 'codex' && !session.remoteHostId);

  function assertRuntimeWritable() {
    if (!deps.isCurrent()) throwIpcError('OWNER_CHANGED', 'Codex runtime belongs to an inactive account');
    deps.assertWritable?.();
  }

  const prepare = async (options: { allLocalHosts?: boolean } = {}): Promise<void> => {
    assertRuntimeWritable();
    if (activeGuard || preparing) {
      throw new Error('Codex credential mode change is already in progress');
    }
    preparing = true;
    let guard: LocalCodexChangeGuard | null = null;
    let prepared = false;
    try {
      guard = deps.codex
        ? await deps.codex.beginLocalHostCredentialChange('Codex spawn config changed', {
            ...options,
            busyError: () => new CodexCredentialModeSwitchBusyError([]),
          })
        : null;
      assertRuntimeWritable();
      await prepareLocalCodexCredentialModeSwitch({
        maker: {
          listActiveSessions: () => deps.maker.listActiveSessions(),
          closeSession: (...args) => {
            assertRuntimeWritable();
            return deps.maker.closeSession(...args);
          },
        },
        isSessionInTurn: deps.isSessionInTurn,
      });
      assertRuntimeWritable();
      guard?.assertIdle();
      if (options.allLocalHosts) {
        await guard?.retireActiveHost();
      }
      activeGuard = guard;
      prepared = true;
    } finally {
      preparing = false;
      if (!prepared) {
        guard?.release();
      }
    }
  };

  const prepareCustomProviderHostChange = async (assertAdmission: () => void) => {
    const assertWritable = () => {
      assertAdmission();
      if (!deps.isCurrent()) throwIpcError('OWNER_CHANGED', 'Codex runtime belongs to an inactive account');
    };
    if (activeGuard || preparing) {
      throw new Error('Codex credential mode change is already in progress');
    }
    preparing = true;
    let guard: LocalCodexChangeGuard | null = null;
    let prepared = false;
    try {
      guard = deps.codex
        ? await deps.codex.beginLocalHostCredentialChange(
            'Codex custom Provider route or credential changed',
            { allLocalHosts: true, forceRetire: true },
          )
        : null;
      assertWritable();
      await guard?.retireActiveHost(assertWritable);
      assertWritable();
      activeGuard = guard;
      prepared = true;
      return {
        finalize: async () => {
          if (!guard || activeGuard !== guard) return;
          assertWritable();
          await finalize();
        },
        cancel: () => { if (guard && activeGuard === guard) cancel(); },
      };
    } finally {
      preparing = false;
      if (!prepared) guard?.release();
    }
  };

  const cancel = (): void => {
    const guard = activeGuard;
    activeGuard = null;
    guard?.release();
  };

  const finalize = async (options: { prepareMcpEnvironment?: boolean } = {}): Promise<void> => {
    const guard = activeGuard;
    if (!deps.isCurrent()) {
      if (activeGuard === guard) activeGuard = null;
      guard?.release();
      return;
    }
    try {
      assertRuntimeWritable();
      if (options.prepareMcpEnvironment && deps.prepareCodexMcp) {
        await deps.prepareCodexMcp();
      }
      if (deps.isCurrent()) deps.assertWritable?.();
    } catch (error) {
      if (activeGuard === guard) activeGuard = null;
      guard?.release();
      throw error;
    }
    if (activeGuard !== guard || !deps.isCurrent()) {
      if (activeGuard === guard) activeGuard = null;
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
      if (deps.isCurrent()) {
        await deps.onAfterFinalize?.();
      }
    }
  };

  const restart = async (applyRuntime: () => Promise<boolean>): Promise<void> => {
    await prepare({ allLocalHosts: true });
    const ownedGuard = activeGuard;
    try {
      assertRuntimeWritable();
      if ((await applyRuntime()) === false) return;
      if (!deps.isCurrent()) return;
      assertRuntimeWritable();
      await deps.shutdownCodexEnvironment?.();
      if (!deps.isCurrent() || activeGuard !== ownedGuard) return;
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
    const prePrepareGated = service.listGatedSessionIds();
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
          const gatedSessionIds = new Set([
            ...prePrepareGated,
            ...service.listGatedSessionIds(),
          ]);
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

  const refreshMcpEnvironment = (reason: string): Promise<{ codexMcpRefreshed: boolean }> =>
    refreshCodexMcpEnvironment({
      restartCodex: async (refreshEnvironment) => {
        await prepare({ allLocalHosts: true });
        const ownedGuard = activeGuard;
        try {
          await refreshEnvironment();
          if (!deps.isCurrent() || activeGuard !== ownedGuard) return;
          await finalize({ prepareMcpEnvironment: true });
        } finally {
          if (activeGuard === ownedGuard) {
            cancel();
          }
        }
      },
      shutdownCodexEnvironment: async () => {
        await deps.shutdownCodexEnvironment?.();
      },
      onDeferred: () => {
        if (deps.isCurrent()) {
          service.schedule(reason);
        }
      },
      logger: deps.logger,
    });

  return {
    service,
    applyCodexSpawnConfigChangeWithRestart,
    refreshMcpEnvironment,
    customProviderHostChange: {
      prepare: prepareCustomProviderHostChange,
      listBusyLocalSessionIds: () => listLocalCodexSessions()
        .filter((session) => isLocalSessionBusy(session, deps.isSessionInTurn))
        .map((session) => session.id),
    },
  };
}
