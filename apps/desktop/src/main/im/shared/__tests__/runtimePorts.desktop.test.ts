import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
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
  bootstrapImSession: mocks.bootstrapImSession,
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
vi.mock('../imBotBindingRuntime.js', () => ({ createImCompanionRouteDeps: vi.fn() }));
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
vi.mock('../../../localDb/client/current.js', () => ({ tryGetDbClient: () => null }));
vi.mock('../../../localDb/ipc/messages.js', () => ({ readAutoReviewHistoryPage: vi.fn(async () => []) }));

import { bindDesktopImRuntime } from '../runtimePorts.desktop.js';
import { readImRuntimePorts } from '../runtimePorts.js';

describe('bindDesktopImRuntime', () => {
  afterEach(() => {
    vi.clearAllMocks();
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
