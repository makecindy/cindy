import { AsyncLocalStorage } from 'node:async_hooks';
import { homedir } from 'node:os';
import { redactSshSensitiveText } from '@cindy/maker-remote-ssh';
import {
  createLiziMcpProviders,
  getLiziMcpSessionContext,
  type LiziMcpProvider,
  type LiziMcpSessionContext,
  type SshAddHostInput,
  type SshHostSnapshotLike,
  type SshPoolLike,
  type ToolCallAuthorizer,
} from '@cindy/mcps';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { createPluginRegistry, type PluginRegistry } from '../../../desktop/src/main/maker-host/plugins/index.js';
import { getPluginHostToolCaller } from '../../../desktop/src/main/mcp-integrations/hostToolCaller.js';
import { gateBuiltinMcpProviders } from '../../../desktop/src/main/mcp-integrations/provider-gate.js';
import { readSshHostPrefsSnapshot } from '../../../desktop/src/main/remote-ssh/sshHostPrefsCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { holdError, holdRefusal, type ProfileHold } from '../agent/profile-hold.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import { createSshSettingsMutator, type SshSettingsPorts } from '../agent/wave4/sshSettingsCore.js';
import type { createHostSshRuntime } from '../ssh/runtime.js';
import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';
import { releasedSshLaunchFence } from './ssh-local-references.js';

const quiet = { warn() {} };

export interface HostBuiltinSshPorts {
  profileDir: string;
  homeDir?: string;
  current(): boolean;
  profileHold(): ProfileHold | null;
  profileHoldGeneration(): number;
  onProfileHold?(listener: () => void): () => void;
  isSharedGuest(sessionId: string | undefined): boolean;
  isCallerBlocked?: (sessionId: string | undefined) => boolean;
  getSshRuntime(): ReturnType<typeof createHostSshRuntime> | null;
  ensureManagement(): NonNullable<ReturnType<typeof createHostSshRuntime>['management']> | null;
  admission(): DomainAdmissionLease | null;
  taskWriteAdmission: HostTaskWriteAdmissionDeps;
  noSessionReferences(id: string): void;
  captureLaunchFence?: SshSettingsPorts['directory']['captureLaunchFence'];
  getPluginRegistry?: () => PluginRegistry;
}

export function createHostBuiltinSshProvider(ports: HostBuiltinSshPorts): {
  providers: LiziMcpProvider[];
  close(): void;
} {
  const lifetime = new AbortController();
  const activeCallScope = new AsyncLocalStorage<{ sessionId: string | undefined; execDispatched: boolean }>();
  let closed = false;
  const active = () => !closed && !lifetime.signal.aborted && ports.current();
  const isBlockedCaller = (sessionId: string | undefined) =>
    Boolean(sessionId && (ports.isSharedGuest(sessionId) || ports.isCallerBlocked?.(sessionId)));
  const getPluginRegistry = ports.getPluginRegistry ?? createPluginRegistry;
  const home = () => ports.homeDir ?? homedir();

  function assertPluginCurrent(plugin = getPluginHostToolCaller()): boolean {
    if (!plugin) return true;
    try {
      plugin.assertCurrent();
      return true;
    } catch {
      return false;
    }
  }

  function withOperationScope<T>(
    run: (signal: AbortSignal, assertCurrent: () => void) => Promise<T>,
  ): Promise<T> {
    const db = getCurrentDbClientSnapshot();
    const holdGen = ports.profileHoldGeneration();
    const plugin = getPluginHostToolCaller();
    const sessionId = activeCallScope.getStore()?.sessionId ?? getLiziMcpSessionContext()?.sessionId;
    const runtime = ports.getSshRuntime();
    const assertCurrent = () => {
      if (!active() || !runtime || ports.getSshRuntime() !== runtime) {
        throw new Error('OWNER_SCOPE_CHANGED');
      }
      if (db !== null && db !== getCurrentDbClientSnapshot()) {
        throw new Error('OWNER_SCOPE_CHANGED');
      }
      if (!assertPluginCurrent(plugin)) {
        throw new Error('OWNER_SCOPE_CHANGED');
      }
      if (isBlockedCaller(sessionId)) {
        throw new Error('PERMISSION_DENIED');
      }
      const held = ports.profileHold();
      if (held) throw holdError(held);
      if (ports.profileHoldGeneration() !== holdGen) {
        throwIpcError('PRECONDITION_FAILED', 'Host profile changed while SSH operation was in progress');
      }
    };
    assertCurrent();
    const opAbort = new AbortController();
    const onLifetimeAbort = () => opAbort.abort(new Error('OWNER_SCOPE_CHANGED'));
    lifetime.signal.addEventListener('abort', onLifetimeAbort, { once: true });
    const offHold = ports.onProfileHold?.(() => {
      const held = ports.profileHold();
      opAbort.abort(held ? holdError(held) : new Error('HOST_PROFILE_HELD'));
    });
    return run(opAbort.signal, assertCurrent).finally(() => {
      lifetime.signal.removeEventListener('abort', onLifetimeAbort);
      offHold?.();
    });
  }

  function requireRuntimeAndManagement(assertCurrent: () => void) {
    assertCurrent();
    const runtime = ports.getSshRuntime();
    if (!runtime) throwIpcError('PRECONDITION_FAILED', 'SSH runtime is unavailable');
    const management = runtime.management ?? ports.ensureManagement();
    if (!management) throwIpcError('PRECONDITION_FAILED', 'SSH runtime ownership is unavailable');
    return { runtime, management };
  }

  async function runSettingsMutationInScope(
    signal: AbortSignal,
    assertCurrent: () => void,
    change: 'add' | 'update' | 'remove',
    raw: unknown,
  ) {
    const { runtime, management } = requireRuntimeAndManagement(assertCurrent);
    const lease = ports.admission();
    if (!lease) throwIpcError('PRECONDITION_FAILED', 'SSH writer admission is unavailable');
    const checkLease = captureDomainAdmission(ports.profileDir, lease);
    const checkAll = () => {
      signal.throwIfAborted();
      assertCurrent();
      checkLease();
    };
    const mutate = createSshSettingsMutator(
      {
        pool: runtime.pool,
        directory: {
          profileDir: ports.profileDir,
          homeDir: home(),
          captureWriteAdmission: () =>
            captureHostTaskWriteAdmission(ports.taskWriteAdmission, {
              owner: ports.taskWriteAdmission.readOwnerStamp(),
            }),
          captureLaunchFence: ports.captureLaunchFence ?? releasedSshLaunchFence,
        },
        assertSettingsIdentity: () => {
          checkAll();
          runtime.pool.assertReplyIdentity();
        },
        noSessionReferences: (id) => {
          checkAll();
          ports.noSessionReferences(id);
        },
        refreshAfterEdit: async (id, kind, before, check) => {
          const validate = () => {
            checkAll();
            check();
          };
          validate();
          if (runtime.pool.get(id) !== before) throwIpcError('PRECONDITION_FAILED', 'SSH pool entry changed');
          const snapshot = await management.withCaller(validate, () => management.reload());
          validate();
          const host = snapshot.hosts.find((row) => row.config.id === id);
          if (snapshot.diagnostic || (kind === 'remove' ? Boolean(host) : !host)) {
            throwIpcError('SSH_CONFIG_RELOAD_REQUIRED', 'SSH configuration reload did not observe expected host');
          }
          return host ?? null;
        },
      },
      {
        check: checkAll,
        storage: checkAll,
        delivery: checkAll,
      },
    );
    const result = await mutate(change, raw);
    checkAll();
    return result;
  }

  async function runSettingsMutation(change: 'add' | 'update' | 'remove', raw: unknown) {
    return withOperationScope((signal, assertCurrent) =>
      runSettingsMutationInScope(signal, assertCurrent, change, raw),
    );
  }

  const authorizeCall: ToolCallAuthorizer = async (call) => {
    const plugin = getPluginHostToolCaller();
    if (!active() || !assertPluginCurrent(plugin)) {
      return { ok: false, errorCode: 'OWNER_SCOPE_CHANGED', message: 'Host account changed.' };
    }
    if (isBlockedCaller(call.sessionId)) {
      return { ok: false, errorCode: 'PERMISSION_DENIED', message: '当前会话无权使用 SSH 工具。' };
    }
    const held = ports.profileHold();
    if (held) {
      const { code: errorCode, ...detail } = holdRefusal(held);
      return { ok: false, errorCode, ...detail };
    }
    const db = getCurrentDbClientSnapshot();
    const holdGen = ports.profileHoldGeneration();
    const assertScope = () => {
      if (!active() || (db !== null && db !== getCurrentDbClientSnapshot()) || !assertPluginCurrent(plugin)) {
        throw new Error('OWNER_SCOPE_CHANGED');
      }
      if (isBlockedCaller(call.sessionId)) {
        throw new Error('PERMISSION_DENIED');
      }
      const occupied = ports.profileHold();
      if (occupied) throw holdError(occupied);
      if (ports.profileHoldGeneration() !== holdGen) {
        throwIpcError('PRECONDITION_FAILED', 'Host profile changed while SSH tool was running');
      }
    };
    return {
      ok: true,
      run: async (operation) => {
        const callScope = { sessionId: call.sessionId, execDispatched: false };
        return activeCallScope.run(callScope, async () => {
          assertScope();
          const result = await operation();
          if (!callScope.execDispatched) assertScope();
          return result;
        });
      },
    };
  };

  async function listHosts(): Promise<SshHostSnapshotLike[]> {
    return withOperationScope(async (_signal, assertCurrent) => {
      const { management } = requireRuntimeAndManagement(assertCurrent);
      const snapshot = await management.withCaller(assertCurrent, () => management.list());
      assertCurrent();
      return snapshot.hosts;
    });
  }

  async function getPool(): Promise<SshPoolLike> {
    return withOperationScope(async (_signal, assertCurrent) => {
      const { runtime, management } = requireRuntimeAndManagement(assertCurrent);
      const hydrated = await management.withCaller(assertCurrent, () => management.list());
      assertCurrent();
      const projected = new Map(hydrated.hosts.map((row) => [row.config.id, row]));
      return {
        list() {
          assertCurrent();
          const { prefs } = readSshHostPrefsSnapshot(ports.profileDir, quiet);
          return runtime.pool.directory.list().map((row) => {
            const pref = prefs[row.config.id];
            const prev = projected.get(row.config.id);
            const displayName = pref?.displayName?.trim() || prev?.config.displayName || row.config.id;
            return { ...row, config: { ...row.config, displayName } };
          });
        },
        get(id: string) {
          assertCurrent();
          const remote = runtime.pool.get(id);
          if (!remote) return undefined;
          return {
            exec(cmd, opts) {
              return withOperationScope(async (signal, assertExecCurrent) => {
                const checkDispatch = () => {
                  signal.throwIfAborted();
                  assertExecCurrent();
                  if (runtime.pool.get(id) !== remote) {
                    throwIpcError('SSH_HOST_NOT_FOUND', `Host "${id}" changed in pool`);
                  }
                };
                checkDispatch();
                const callScope = activeCallScope.getStore();
                let dispatched = false;
                let interruptedAfterDispatch: string | null = null;
                try {
                  return await remote.exec(cmd, {
                    ...opts,
                    signal,
                    beforeDispatch: () => {
                      checkDispatch();
                      dispatched = true;
                      if (callScope) callScope.execDispatched = true;
                    },
                    beforeInput: () => {
                      try {
                        checkDispatch();
                      } catch {
                        interruptedAfterDispatch = !active() || ports.getSshRuntime() !== runtime
                          ? '账号切换'
                          : runtime.pool.get(id) !== remote
                            ? '连接池主机变更'
                            : '资料交给桌面端接管';
                        throw new Error('POST_DISPATCH_INTERRUPTED');
                      }
                    },
                  });
                } catch (error) {
                  if (dispatched && (signal.aborted || interruptedAfterDispatch !== null)) {
                    const reason = interruptedAfterDispatch
                      ?? (!active() || ports.getSshRuntime() !== runtime
                        ? '账号切换'
                        : '资料交给桌面端接管');
                    throw new Error(
                      `[RESULT_UNKNOWN] SSH 命令已发往远端，因${reason}中途中断，结果未知。请先核对远端状态再决定是否重试，不要直接重跑。`,
                    );
                  }
                  throw error;
                }
              });
            },
          };
        },
      };
    });
  }

  async function ensureReady(id: string): Promise<void> {
    await withOperationScope(async (signal, assertCurrent) => {
      const { runtime, management } = requireRuntimeAndManagement(assertCurrent);
      await management.withCaller(assertCurrent, () => management.list());
      assertCurrent();
      await runtime.pool.connectForExplicitAction(id, signal);
      assertCurrent();
    });
  }

  async function addHost(input: SshAddHostInput): Promise<void> {
    await runSettingsMutation('add', input);
  }

  async function updateHost(
    input: { id: string } & Partial<Omit<SshAddHostInput, 'id'>>,
  ): Promise<SshHostSnapshotLike> {
    return withOperationScope(async (signal, assertCurrent) => {
      const { runtime, management } = requireRuntimeAndManagement(assertCurrent);
      await management.withCaller(assertCurrent, () => management.list());
      assertCurrent();
      const existing = runtime.pool.get(input.id);
      if (!existing) throwIpcError('SSH_HOST_NOT_FOUND', `unknown host: ${input.id}`);
      const existingPref = readSshHostPrefsSnapshot(ports.profileDir, quiet).prefs[input.id];
      const merged = {
        hostname: existing.config.hostname,
        port: existing.config.port,
        user: existing.config.user,
        authMethod: existing.config.authMethod,
        displayName: existingPref?.displayName?.trim() || input.id,
        ...(existing.config.identityFile && input.identityFile === undefined
          ? { identityFileUnchanged: true }
          : {}),
        ...input,
      };
      const result = await runSettingsMutationInScope(signal, assertCurrent, 'update', merged) as { host?: SshHostSnapshotLike };
      if (!result.host) throwIpcError('SSH_CONFIG_RELOAD_REQUIRED', 'Updated SSH host snapshot unavailable');
      return result.host;
    });
  }

  async function removeHost(id: string): Promise<void> {
    await runSettingsMutation('remove', { id });
  }

  async function reloadConfig(): Promise<{ diagnostic: string | null; warningCount: number }> {
    return withOperationScope(async (_signal, assertCurrent) => {
      const { management } = requireRuntimeAndManagement(assertCurrent);
      const result = await management.withCaller(assertCurrent, () => management.reload());
      assertCurrent();
      return { diagnostic: result.diagnostic?.kind ?? null, warningCount: result.warningCount };
    });
  }

  const rawProviders = createLiziMcpProviders({
    enabled: ['cindy_ssh'],
    ssh: {
      getPool,
      ensureReady,
      addHost,
      updateHost,
      removeHost,
      listHosts,
      reloadConfig,
      redactSensitiveText: (snapshot, text) => redactSshSensitiveText(snapshot.config, text),
      authorizeCall,
      logger: createLogger('mcp/cindy_ssh'),
    },
  });

  const providers = gateBuiltinMcpProviders(rawProviders, getPluginRegistry).map((provider) => {
    const prevIsEnabled = provider.isEnabled;
    return {
      ...provider,
      isEnabled: (ctx: LiziMcpSessionContext) => {
        if (!active()) return false;
        if (ctx.sessionId && ports.isSharedGuest(ctx.sessionId)) return false;
        return prevIsEnabled ? prevIsEnabled(ctx) : true;
      },
    };
  });

  return {
    providers,
    close() {
      if (closed) return;
      closed = true;
      lifetime.abort(new Error('OWNER_SCOPE_CHANGED'));
    },
  };
}
