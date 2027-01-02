import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError, DL_SESSION_HANDOFF_CHANNEL } from '@cindy/device-link';
import { NotSupportedError, type PermissionMode, type Session } from '@cindy/maker-core';
import { matchSupportedPermissionMode } from '@cindy/maker-shared/permission-mode';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { setRemoteBotSessionLookup } from '../../device-link/remoteBotSessionBoundary.js';
import { getCurrentDbClientSnapshot } from '../../localDb/client/current.js';
import { createSessionControlService, type SessionControlServiceDeps } from '../../maker-ipc/sessionControlService.js';
import { registerSessionHandoffHandlers, type SessionHandoffControlDeps } from '../../maker-ipc/sessionHandoffCore.js';
import { commitSessionPermissionModeWith } from '../../maker-ipc/sessionPermissionSettings.js';
import { createRemoteSessionControl } from '../sessionControlRemote.js';

vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: vi.fn() }));
vi.mock('../../remote-agent/executor/credentialGrants.js', () => ({ forgetCredentialGrants: vi.fn() }));

function fixture(receipt: 'deliver' | 'drop' | 'post-commit-error' = 'deliver') {
  const sessionId = 'synthetic-pi';
  const deviceId = 'synthetic-device';
  const generation = 9;
  let mode: PermissionMode = 'bypassPermissions';
  const permissionModes = [{ id: 'ask' }, { id: 'auto' }, { id: 'bypassPermissions' }] as const;
  const writeHandle = vi.fn(async (_mode: PermissionMode) => {});
  const setPermissionMode = vi.fn(async (requested: PermissionMode) => {
    const supported = matchSupportedPermissionMode(requested, permissionModes.map(option => option.id));
    if (!supported) throw new NotSupportedError('permissionMode', { supported: false, reason: 'sdk-missing' });
    await writeHandle(supported);
  });
  const live = {
    agentKind: 'pi', getStatus: () => 'active', hasStartedClosing: () => false, capabilities: {
      permissionModes, setPermissionModeMidSession: { supported: true }, sameTurnSteer: { supported: true },
    },
    setPermissionMode, getTurnControlSnapshot: () => ({ active: false }),
  };
  const readRow = async () => [{ agentKind: 'pi', permissionMode: mode, scheduledModelBaseline: null }];
  const tx = vi.fn(async (_op: string, input: { mode: PermissionMode }) => {
    mode = input.mode;
    return { updated: true };
  });
  const snapshot = { client: {
    query: async () => [], tx,
    drizzle: { select: () => ({ from: () => ({ where: () => ({ limit: readRow }) }) }) },
  } };
  vi.mocked(getCurrentDbClientSnapshot).mockReturnValue(snapshot as never);
  const writeRuntime = vi.fn();
  const sync = vi.fn(async () => {
    if (receipt === 'post-commit-error') throw new NotSupportedError('later operation', { supported: false, reason: 'sdk-missing' });
  });
  const serviceDeps: Partial<SessionControlServiceDeps> = {
    getLiveSession: () => live as unknown as Session,
    isPluginEngineTask: async () => false,
    readQueueBlock: async () => undefined,
    getSessionActivitySnapshot: vi.fn(async () => ({ source: 'live' } as never)),
    getSessionRuntimeDetails: vi.fn(async () => ({
      runtimeGeneration: generation, effectiveProfile: { agentKind: 'pi', model: 'fixture' },
      pendingMutation: null, permissionMode: mode,
    }) as never),
    setSessionRuntime: writeRuntime,
    setSessionPermissionMode: ({ sessionId, mode, beforeMutation, reportUnsupportedPiPermissionMode }) =>
      commitSessionPermissionModeWith({
        maker: { getSession: () => live as unknown as Session },
        assertPermissionSettingsEditable: async () => {},
        broadcastSessionPatched: vi.fn(),
        syncBotLinkedLanePermissions: sync,
        onBotPermissionChanged: vi.fn(),
        markRemoteSettingPersistedInsideHandler: vi.fn(),
        log: { warn: vi.fn() } as never,
      }, sessionId, mode, false, beforeMutation, reportUnsupportedPiPermissionMode),
  };
  const control = createSessionControlService(serviceDeps as SessionControlServiceDeps);
  const handlers = new Map<string, (_event: unknown, payload: unknown) => Promise<unknown>>();
  registerSessionHandoffHandlers({ handle: (channel, handler) => {
    handlers.set(channel, handler as (_event: unknown, payload: unknown) => Promise<unknown>);
  } }, {
    send: vi.fn(), sessionControl: control as unknown as SessionHandoffControlDeps,
  });
  const sends = vi.fn();
  const remote = createRemoteSessionControl({
    captureAccess: () => () => {}, resolveSender: async () => ({ sessionId }),
    invoke: async (_device, channel, [request], options) => {
      expect(channel).toBe(DL_SESSION_HANDOFF_CHANNEL);
      options?.preSend?.();
      const isWrite = (request as { action: string }).action === 'set-runtime';
      if (isWrite) sends();
      try {
        const result = await runDeviceLinkInvokeContext({ controllerDeviceId: deviceId, channel },
          () => handlers.get(channel)!(null, request));
        if (isWrite && receipt === 'drop') {
          throw Object.assign(new DeviceLinkError('INVOKE_TIMEOUT', 'receipt lost'), { inFlight: true });
        }
        return { ok: true, result };
      } catch (error) {
        if (error instanceof DeviceLinkError) throw error;
        return { ok: false, error: { code: 'IPC_ERROR', message: (error as Error).message } };
      }
    },
  });
  return {
    set: (patch: Parameters<typeof remote.setSessionRuntime>[0]['patch'], expectedGeneration = generation) =>
      remote.setSessionRuntime({ deviceId, sessionId, expectedGeneration, patch }),
    read: () => remote.getSessionRuntime(deviceId, sessionId),
    control, sessionId, generation, tx, setPermissionMode, writeHandle, writeRuntime, sends,
  };
}

describe('cross-computer permissions for a live Pi session', () => {
  beforeEach(() => setRemoteBotSessionLookup(async () => 'ordinary'));
  afterEach(() => {
    setRemoteBotSessionLookup(null);
    vi.mocked(getCurrentDbClientSnapshot).mockReset();
  });

  it.each([
    ['pure unsupported permission', { permissionMode: 'plan' }, 9, 'UNSUPPORTED_CAPABILITY'],
    ['mixed unsupported permission', { permissionMode: 'plan', effort: 'high' }, 9, 'UNSUPPORTED_CAPABILITY'],
    ['stale pure permission', { permissionMode: 'plan' }, 8, 'CONFLICT'],
  ] as const)('returns the admitted rejection for %s before either write', async (_name, patch, generation, code) => {
    const f = fixture();
    expect(await f.set(patch, generation)).toMatchObject({ ok: false, errorCode: code });
    expect(await f.read()).toMatchObject({ ok: true, runtime: { permissionMode: 'bypassPermissions', runtimeGeneration: 9 } });
    expect(f.setPermissionMode).not.toHaveBeenCalled();
    expect(f.writeHandle).not.toHaveBeenCalled();
    expect(f.tx).not.toHaveBeenCalled();
    expect(f.writeRuntime).not.toHaveBeenCalled();
    expect(f.sends).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['deliver', 'ask', { ok: true, permissionMode: 'ask', generation: 9 }],
    ['deliver', 'default', { ok: true, permissionMode: 'default', generation: 9 }],
    ['drop', 'ask', { ok: false, errorCode: 'REMOTE_RESULT_UNKNOWN' }],
    ['post-commit-error', 'ask', { ok: false, errorCode: 'REMOTE_RESULT_UNKNOWN' }],
  ] as const)('preserves the %s response for %s', async (receipt, permissionMode, expected) => {
    const f = fixture(receipt);
    expect(await f.set({ permissionMode })).toMatchObject(expected);
    expect(await f.read()).toMatchObject({ ok: true, runtime: { permissionMode, runtimeGeneration: 9 } });
    expect(f.writeHandle).toHaveBeenCalledExactlyOnceWith('ask');
    expect(f.tx).toHaveBeenCalledExactlyOnceWith('bots.persistSessionPermission', { sessionId: f.sessionId, mode: permissionMode });
    expect(f.writeRuntime).not.toHaveBeenCalled();
    expect(f.sends).toHaveBeenCalledTimes(1);
  });

  it('keeps the local pure-permission rejection path', async () => {
    const f = fixture();
    await expect(f.control.setSessionRuntime({
      targetSessionId: f.sessionId, expectedGeneration: f.generation, patch: { permissionMode: 'plan' },
    })).rejects.toBeInstanceOf(NotSupportedError);
    expect(f.writeHandle).not.toHaveBeenCalled();
    expect(f.tx).not.toHaveBeenCalled();
  });
});
