import { AsyncResource } from 'node:async_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDeviceLinkInvokeContext, runDeviceLinkInvokeContext } from '../../../device-link/invoke-context.js';
import { assertTaskActionCurrent, createTaskActionAuthorizer, hasTaskActionAuthorization, TaskActionAuthorizationError } from '../../../maker-ipc/taskActionAuthorization.js';
import { withLocalProjectContext } from '../../../mcp-integrations/localProjectContext.js';
import { createBotImConnectionAdd } from '../botImConnectionAddCore.js';
import type { BotImTransportInstance } from '../botImConnectionCore.js';
import { createPersonalAdoption, type PersonalAdoptionPorts } from '../botImPersonalAdoptionCore.js';
import type { ImCompanionSessionTarget } from '../imBotBindingRoute.js';

const mocks = vi.hoisted(() => ({
  ensureLane: vi.fn(),
  warn: vi.fn(),
  client: {},
  ownerGeneration: 1,
  bootstrapImSession: vi.fn(async () => ({ id: 'bootstrapped-session' })),
  rawCreateSession: vi.fn(async () => ({ id: 'raw-session' })),
}));

vi.mock('../../../i18n.desktop.js', () => ({ t: (key: string) => key }));
vi.mock('../../../imageCacheStore.desktop.js', () => ({ resolveSafe: (url: string) => ({ absPath: url }) }));
vi.mock('../../../cindy-media/blobStore.desktop.js', () => ({ resolveSafe: (url: string) => ({ absPath: url }) }));
vi.mock('../../../maker-host/index.js', () => ({
  getMaker: () => ({ createSession: mocks.rawCreateSession }),
}));
vi.mock('../../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopProviderService: () => ({ listProviders: vi.fn(async () => []) }),
}));
vi.mock('../../../maker-ipc/register.js', () => ({
  broadcastSessionCreated: vi.fn(),
  bootstrapImSession: mocks.bootstrapImSession,
  isSessionExecutionPaused: (id: string) => id === 'paused-group',
}));
vi.mock('../../../messagePersistBroadcaster.desktop.js', () => ({
  enqueueDurableWrite: vi.fn(),
  recordStartupError: vi.fn(),
  redactToolInputForUntrustedBoundary: vi.fn(),
}));
vi.mock('../../defaultSettingsStore.js', () => ({ readImDefaultSettings: vi.fn() }));
vi.mock('../../messagePersistence.js', () => ({ persistUserMessage: vi.fn() }));
vi.mock('../../index.js', () => ({ getDesktopCcPrefs: vi.fn() }));
vi.mock('../../../maker-host/model-route-guard-live.js', () => ({
  resolveLenientSessionRoute: vi.fn(),
  resolveNewTaskDefaultModelRoute: vi.fn(),
}));
vi.mock('../../../maker-ipc/pluginEnginesIpc.js', () => ({ listPluginEngineViews: vi.fn() }));
vi.mock('../../../remote-agent/controller/deviceCatalog.js', () => ({ readDeviceProviderViews: vi.fn() }));
vi.mock('../../../remote-agent/controller/deviceCatalog.desktop.js', () => ({ readRemotePluginEngines: vi.fn() }));
vi.mock('../../../device-link/index.js', () => ({ remoteBackgroundInvoke: vi.fn() }));
vi.mock('../../../device-link/settings-store.desktop.js', () => ({
  isPlaceholderDeviceName: () => false,
  readLastKnownDeviceNames: () => ({}),
}));
vi.mock('../../../maker-ipc/agentHandoffPendingSingleton.js', () => ({
  agentHandoffPending: { peek: vi.fn(), consume: vi.fn() },
}));
vi.mock('../../../maker-host/interrupted-turn-auto-resume-store.js', () => ({
  readInterruptedTurnAutoResumeSettings: () => ({ enabled: false }),
}));
vi.mock('../apiKey.js', () => ({ readXdGatewayApiKey: () => null }));
vi.mock('../../../logger.js', () => ({
  createLogger: () => ({ warn: mocks.warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../../appSessionState.js', () => ({
  isAppSessionBoundaryPending: () => false,
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'account', ownerGeneration: mocks.ownerGeneration }),
}));
vi.mock('../../../localDb/ipc/bots.js', () => ({ ensureBotChannelLaneSession: mocks.ensureLane }));
vi.mock('../botImConnectionStore.js', () => ({}));
vi.mock('../../../maker-ipc/botCanonicalSessionRegistry.js', () => ({}));
vi.mock('../../../maker-ipc/botCanonicalSessionEnsure.js', () => ({
  ensureBotCanonicalSession: async () => ({ ok: true, sessionId: 'companion-main' }),
}));
vi.mock('../sessionBroadcast.js', () => ({
  broadcastSessionCreated: vi.fn(),
  broadcastSessionPatched: vi.fn(),
}));
vi.mock('../../remoteProviderRoute.js', () => ({ readImRemoteProviderRoute: vi.fn() }));
vi.mock('../../../cindy-media/taskImageDelivery.js', () => ({ materializeTaskImageText: vi.fn() }));
vi.mock('../../../maker-host/model-visibility-mirror.js', () => ({
  getModelVisibilityOverride: vi.fn(),
  waitForModelVisibilityMirror: vi.fn(async () => undefined),
}));
vi.mock('../../../localDb/client/current.js', () => ({ tryGetDbClient: () => mocks.client }));
vi.mock('../../../localDb/ipc/messages.js', () => ({ readAutoReviewHistoryPage: vi.fn(async () => []) }));

import { bindDesktopImRuntime } from '../runtimePorts.desktop.js';
import { readImRuntimePorts } from '../runtimePorts.js';

async function startFeishuConnection(assertCurrent: () => void) {
  let socket!: AsyncResource;
  let instantiated!: AsyncResource;
  const im = {
    async saveCredentials() {
      await assertTaskActionCurrent();
      socket = new AsyncResource('synthetic-feishu-socket');
      return { verdict: 'connected' };
    },
    getStatus: () => ({ kind: 'connected', appId: 'bot' }),
    getOwnerOpenId: () => 'owner',
  };
  const unexpected = (): never => { throw new Error('unexpected connection operation'); };
  const connections = createBotImConnectionAdd({
    assertWritable: assertCurrent, readBotStatus: async () => 'active', identityInUse: () => false,
    addRecord: async input => ({ ...input, id: '000000000001', botContextId: 'bot', createdAt: 1 }),
    instantiate: () => {
      instantiated = new AsyncResource('synthetic-feishu-transport');
      return { kind: 'feishu', im } as unknown as BotImTransportInstance;
    },
    listPayload: () => ({ connections: [] }), broadcast: vi.fn(), instantiateMissing: false,
    removeRecord: unexpected, updateRecord: unexpected, readRecord: unexpected, live: unexpected,
    release: unexpected, purgeSecrets: unexpected, readSecret: unexpected, secretKeyPrefix: unexpected,
    listKnownGroups: unexpected, withBotLock: unexpected,
  });
  await connections.add({
    botId: 'companion', channel: 'feishu', service: 'feishu', appId: 'bot', appSecret: 'synthetic',
  }, { adoptingSettingsBot: true, ownerUserId: 'owner', assertCurrent });
  return { socket, instantiated };
}

function personalAdoptionPorts(): { ports: PersonalAdoptionPorts; secrets: Map<string, string> } {
  const secrets = new Map<string, string>([
    ['feishu_bot_app_id', 'cli_1'],
    ['feishu_bot_app_secret', 'sec_1'],
    ['feishu_bot_service', 'feishu'],
    ['feishu_bot_owner_open_id', 'ou_owner'],
  ]);
  const ports = {
    secrets: {
      isAvailable: () => true,
      read: (key: string) => secrets.get(key) ?? null,
      write: (key: string, value: string) => { secrets.set(key, value); return true; },
      remove: (key: string) => { secrets.delete(key); },
    },
    keys: { feishu: ['feishu_bot_app_id', 'feishu_bot_app_secret', 'feishu_bot_service', 'feishu_bot_owner_open_id'] },
    assertWritable: () => {},
    activeOwnerScopeKey: () => 'owner',
    isAppSessionBoundaryPending: () => false,
    findBotImConnectionByIdentity: () => null,
    assertBotImConnectionAddable: async () => undefined,
    addBotImConnection: async () => { throw new Error('CONNECT_FAILED'); },
    removeBotImConnection: async () => undefined,
    clearPersonalChannelChoice: () => false,
  } as unknown as PersonalAdoptionPorts;
  return { ports, secrets };
}

function laneCreationProject() {
  const project = vi.fn(async () => ({ ok: true as const, projectDir: '/synthetic/project' }));
  const lanes = new Map<string, string>();
  mocks.ensureLane.mockImplementation(async ({ routeKey }: { routeKey: string }) => {
    const existing = lanes.get(routeKey);
    if (existing) return { ok: true, sessionId: existing, created: false };
    const result = await withLocalProjectContext(undefined, project);
    if (!result.ok) throw new Error(result.message);
    lanes.set(routeKey, 'companion-group');
    return { ok: true, sessionId: 'companion-group', created: true };
  });
  return { project, lanes };
}

describe('bindDesktopImRuntime', () => {
  afterEach(() => {
    mocks.ownerGeneration = 1;
    mocks.ensureLane.mockReset();
    vi.clearAllMocks();
  });

  it('creates and reuses a Feishu group lane after the adoption turn expires', async () => {
    bindDesktopImRuntime();
    const { runInbound, companionRoutes } = readImRuntimePorts();
    const routes = companionRoutes!('companion');
    let current = true;
    const assertCurrentSync = () => { if (!current) throw new TaskActionAuthorizationError(); };
    const authorize = createTaskActionAuthorizer({
      capture: async () => ({
        key: 'adoption', ownerInput: true, delegated: true,
        assertCurrent: async () => assertCurrentSync(), assertCurrentSync,
      }),
      confirm: async () => false,
    });
    const call = {
      sessionId: 'setup', server: 'cindy_helper' as const, tool: 'manage_teammate_channels',
      args: { teammate_id: 'companion', operation: { action: 'adopt_personal_bot', channel: 'feishu' } },
    };
    const decision = await authorize(call);
    if (!decision.ok || !decision.run) throw new Error('expected guarded adoption');
    const { project } = laneCreationProject();
    const { socket: connection, instantiated } = await runDeviceLinkInvokeContext(
      { controllerDeviceId: 'test', channel: 'adopt' },
      () => decision.run!(() => startFeishuConnection(assertCurrentSync)),
    );
    try {
      const receive = (target: ImCompanionSessionTarget) => connection.runInAsyncScope(() =>
        runInbound!('feishu', () => routes.resolveSession({ botId: 'companion', target, create: true }), 'teammate'));
      const group = { kind: 'channel', routeKey: 'im:feishu:bot:g:chat', title: 'Group' } as const;
      expect(instantiated.runInAsyncScope(() => getDeviceLinkInvokeContext())).toBeNull();
      await expect(instantiated.runInAsyncScope(() => assertTaskActionCurrent())).resolves.toBeUndefined();
      expect(connection.runInAsyncScope(() => getDeviceLinkInvokeContext())).toBeNull();
      await expect(connection.runInAsyncScope(() => assertTaskActionCurrent())).resolves.toBeUndefined();
      expect(connection.runInAsyncScope(() => hasTaskActionAuthorization('setup'))).toBe(false);
      await expect(connection.runInAsyncScope(() => withLocalProjectContext(undefined, project))).resolves.toMatchObject({ ok: true });
      project.mockClear();
      current = false;
      await expect(connection.runInAsyncScope(() => assertTaskActionCurrent())).resolves.toBeUndefined();
      await expect(receive({ kind: 'canonical' })).resolves.toEqual({ ok: true, sessionId: 'companion-main', created: false });
      expect(project).not.toHaveBeenCalled();
      await expect(receive(group)).resolves.toEqual({ ok: true, sessionId: 'companion-group', created: true });
      await expect(receive(group)).resolves.toEqual({ ok: true, sessionId: 'companion-group', created: false });
      expect(project).toHaveBeenCalledOnce();
      expect(mocks.ensureLane).toHaveBeenCalledWith({ botId: 'companion', routeKey: group.routeKey, title: group.title });
      expect(connection.runInAsyncScope(() => runInbound!('feishu', getDeviceLinkInvokeContext, 'teammate'))).toBeNull();
      expect(connection.runInAsyncScope(() => getDeviceLinkInvokeContext())).toBeNull();
      expect(connection.runInAsyncScope(() => runInbound!('feishu', () => hasTaskActionAuthorization('setup'), 'personal'))).toBe(false);
      await expect(connection.runInAsyncScope(() => withLocalProjectContext(undefined, project))).resolves.toMatchObject({ ok: true });
      expect(mocks.warn).not.toHaveBeenCalledWith('project operation failed', expect.anything());
      expect(await authorize(call)).toMatchObject({ ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED' });
    } finally {
      connection.emitDestroy();
      instantiated.emitDestroy();
    }
  });

  it('restarts a failed personal bot outside the adoption turn contexts and keeps project lanes reusable', async () => {
    bindDesktopImRuntime();
    const routes = readImRuntimePorts().companionRoutes!('companion');
    let current = true;
    const assertCurrentSync = () => { if (!current) throw new TaskActionAuthorizationError(); };
    const authorize = createTaskActionAuthorizer({
      capture: async () => ({
        key: 'adoption', ownerInput: true, delegated: true,
        assertCurrent: async () => assertCurrentSync(), assertCurrentSync,
      }),
      confirm: async () => false,
    });
    const call = {
      sessionId: 'setup', server: 'cindy_helper' as const, tool: 'manage_teammate_channels',
      args: { teammate_id: 'companion', operation: { action: 'adopt_personal_bot', channel: 'feishu' } },
    };
    const decision = await authorize(call);
    if (!decision.ok || !decision.run) throw new Error('expected guarded adoption');
    let restarted!: AsyncResource;
    const adoption = createPersonalAdoption(personalAdoptionPorts().ports);
    adoption.configureBotImPersonalAdoption({
      isReady: () => true,
      telegramGroupActivation: () => undefined,
      personal: {
        feishu: {
          identity: () => 'cli_1',
          stop: async () => undefined,
          start: async () => { restarted = new AsyncResource('synthetic-personal-feishu'); },
          clear: async () => undefined,
        },
      },
    });
    const { project } = laneCreationProject();
    await expect(runDeviceLinkInvokeContext({ controllerDeviceId: 'test', channel: 'adopt' },
      () => decision.run!(() => adoption.adoptPersonalBot({ botId: 'companion', channel: 'feishu' }))))
      .rejects.toThrow('CONNECT_FAILED');
    try {
      expect(restarted).toBeDefined();
      expect(restarted.runInAsyncScope(() => getDeviceLinkInvokeContext())).toBeNull();
      await expect(restarted.runInAsyncScope(() => assertTaskActionCurrent())).resolves.toBeUndefined();
      current = false;
      const group = { kind: 'channel', routeKey: 'im:feishu:bot:g:chat', title: 'Group' } as const;
      const receive = () => restarted.runInAsyncScope(() =>
        routes.resolveSession({ botId: 'companion', target: group, create: true }));
      await expect(receive()).resolves.toEqual({ ok: true, sessionId: 'companion-group', created: true });
      await expect(receive()).resolves.toEqual({ ok: true, sessionId: 'companion-group', created: false });
      expect(project).toHaveBeenCalledOnce();
      await expect(restarted.runInAsyncScope(() => withLocalProjectContext(undefined, project))).resolves.toMatchObject({ ok: true });
      expect(await authorize(call)).toMatchObject({ ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED' });
    } finally {
      restarted?.emitDestroy();
    }
  });

  it('restarts the personal bot on reply-target switch outside the protected action contexts', async () => {
    let current = true;
    const assertCurrentSync = () => { if (!current) throw new TaskActionAuthorizationError(); };
    const authorize = createTaskActionAuthorizer({
      capture: async () => ({
        key: 'switch', ownerInput: true, delegated: true,
        assertCurrent: async () => assertCurrentSync(), assertCurrentSync,
      }),
      confirm: async () => false,
    });
    const call = {
      sessionId: 'setup', server: 'cindy_helper' as const, tool: 'manage_teammate_channels',
      args: { teammate_id: 'companion', operation: { action: 'set_wechat_companion', assigned: true } },
    };
    const decision = await authorize(call);
    if (!decision.ok || !decision.run) throw new Error('expected guarded switch');
    let restarted!: AsyncResource;
    const adoption = createPersonalAdoption(personalAdoptionPorts().ports);
    adoption.configureBotImPersonalAdoption({
      isReady: () => true,
      telegramGroupActivation: () => undefined,
      personal: {
        feishu: {
          identity: () => 'cli_1',
          stop: async () => undefined,
          start: async () => { restarted = new AsyncResource('synthetic-personal-reply'); },
          clear: async () => undefined,
        },
      },
    });
    await runDeviceLinkInvokeContext({ controllerDeviceId: 'test', channel: 'switch' }, () => decision.run!(async () => {
      await adoption.switchPersonalBotReplyTarget('feishu', () => {}, { assertCurrent: assertCurrentSync });
    }));
    try {
      current = false;
      expect(restarted.runInAsyncScope(() => getDeviceLinkInvokeContext())).toBeNull();
      await expect(restarted.runInAsyncScope(() => assertTaskActionCurrent())).resolves.toBeUndefined();
      expect(await authorize(call)).toMatchObject({ ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED' });
    } finally {
      restarted?.emitDestroy();
    }
  });

  it.each(['feishu', 'telegram', 'discord', 'wecom', 'dingtalk', 'imessage'] as const)(
    'unbinds leaked %s inbound callbacks while keeping project and account checks',
    async channel => {
      bindDesktopImRuntime();
      const { runInbound, companionRoutes } = readImRuntimePorts();
      const routes = companionRoutes!('companion');
      let current = true;
      const assertCurrentSync = () => { if (!current) throw new TaskActionAuthorizationError(); };
      const authorize = createTaskActionAuthorizer({
        capture: async () => ({
          key: 'inbound', ownerInput: true, delegated: true,
          assertCurrent: async () => assertCurrentSync(), assertCurrentSync,
        }),
        confirm: async () => false,
      });
      const call = {
        sessionId: 'setup', server: 'cindy_helper' as const, tool: 'manage_teammate_channels',
        args: { teammate_id: 'companion', operation: { action: 'adopt_personal_bot', channel } },
      };
      const decision = await authorize(call);
      if (!decision.ok || !decision.run) throw new Error('expected guarded admission');
      let leaked!: AsyncResource;
      await runDeviceLinkInvokeContext({ controllerDeviceId: 'test', channel: 'leak' }, () => decision.run!(async () => {
        leaked = new AsyncResource('leaked-inbound');
      }));
      current = false;
      const { project, lanes } = laneCreationProject();
      try {
        for (const source of ['teammate', 'personal', undefined] as const) {
          lanes.clear();
          project.mockClear();
          const group = { kind: 'channel', routeKey: `im:${channel}:bot:g:${source ?? 'none'}:chat`, title: 'Group' } as const;
          const receive = () => leaked.runInAsyncScope(() => runInbound!(channel, async () => {
            await assertTaskActionCurrent();
            expect(getDeviceLinkInvokeContext()).toBeNull();
            expect(hasTaskActionAuthorization('setup')).toBe(false);
            return routes.resolveSession({ botId: 'companion', target: group, create: true });
          }, source));
          await expect(receive()).resolves.toEqual({ ok: true, sessionId: 'companion-group', created: true });
          await expect(receive()).resolves.toEqual({ ok: true, sessionId: 'companion-group', created: false });
          expect(project).toHaveBeenCalledOnce();
          const switched = await leaked.runInAsyncScope(() => runInbound!(channel, () => withLocalProjectContext(undefined, async () => {
            mocks.ownerGeneration++;
            return { ok: true as const };
          }), source));
          expect(switched).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
          mocks.ownerGeneration = 1;
        }
      } finally {
        leaked.emitDestroy();
      }
    },
  );

  it('still rejects an account switch during a teammate Feishu project lookup', async () => {
    bindDesktopImRuntime();
    const result = await readImRuntimePorts().runInbound!('feishu', () => withLocalProjectContext(undefined, async () => {
      mocks.ownerGeneration++;
      return { ok: true as const };
    }), 'teammate');
    expect(result).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
  });

  it('reads the coordinator pause state for the requested session', () => {
    bindDesktopImRuntime();
    const runtime = readImRuntimePorts();
    expect(runtime.isExecutionPaused('paused-group')).toBe(true);
    expect(runtime.isExecutionPaused('other-group')).toBe(false);
  });

  it('routes IM createSession through sessionControl.bootstrapImSession instead of raw Maker.createSession', async () => {
    bindDesktopImRuntime();
    const opts = {
      id: 'telegram_8484645992_g--1001313889252',
      agentKind: 'claude-code' as const,
      workingDir: '/tmp/work',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      agentDeviceId: 'remote-mac-mini',
      resumeSessionId: 'native-1',
    };

    const session = await readImRuntimePorts().createSession(opts);

    expect(session).toEqual({ id: 'bootstrapped-session' });
    expect(mocks.bootstrapImSession).toHaveBeenCalledWith(opts);
    expect(mocks.rawCreateSession).not.toHaveBeenCalled();
  });
});
