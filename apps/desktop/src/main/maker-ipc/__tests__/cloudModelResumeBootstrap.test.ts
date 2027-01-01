import { describe, expect, it, vi } from 'vitest';
import { sharedAccountRegisterWiring } from '../../remote-agent/__tests__/poolHarness.js';
import { createProviderGroupService, type ProviderGroupServiceDeps } from '../../provider-group/service.js';
import type { MakerSessionCreateOpts } from '../sessionRequest.js';

describe('restored cloud model during bootstrap', () => {
  it('restores the route when an ordinary remote task only has pending provider-group adoption', async () => {
    const row = {
      id: 'task',
      status: 'active',
      source: 'desktop',
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      agentDeviceId: 'retired',
      sdkSessionId: 'native',
      remoteHostId: null,
      clearedAt: null,
    };
    const service = createProviderGroupService({
      readGroup: () => null,
      readBinding: () => null,
      writeBinding: async () => {},
      readSessionRow: async () => row,
      isReleased: () => false,
      hasLiveSession: () => false,
      now: () => 1_000,
      log: { info: () => {}, warn: () => {} },
      remote: {
        readGroup: async () => undefined,
        readSnapshotGroup: async () => null,
        pick: async () => ({ kind: 'none' }),
        cool: async () => {},
        view: async () => ({ providerId: 'anthropic', config: null, members: [] }),
        invalidate: () => {},
      },
    } as unknown as ProviderGroupServiceDeps);
    let capturedGroupStart: unknown;
    const restore = vi.fn(async (options: { agentDeviceId?: string; resumeSessionId?: string }) => {
      options.agentDeviceId = 'restored';
      options.resumeSessionId = undefined;
    });
    const createSession = vi.fn(async (
      _options: MakerSessionCreateOpts,
      _signal?: AbortSignal,
      _observer?: unknown,
    ) => {
      throw new Error('STOP_AFTER_RECOVERY');
    });
    const wiring = sharedAccountRegisterWiring({
      getSessionRowSnapshotStrict: async () => row,
      setSdkSessionId: () => {},
      providerGroupService: service,
      applyProviderGroupAssignment: async (options: { id: string; agentKind: string; model?: string; agentDeviceId?: string; providerId?: string | null }) => {
        const context = await service.assignBeforeStart({
          sessionId: options.id,
          agentKind: options.agentKind as 'claude-code',
          model: options.model!,
        });
        capturedGroupStart = context;
        if (context?.overrideRoute) {
          options.agentDeviceId = context.route.agentDeviceId ?? undefined;
          options.providerId = context.route.providerId;
        }
        return context;
      },
      restorePersonalModelRoute: restore,
      createSessionWithRuntimePlugins: createSession,
    });
    const options: MakerSessionCreateOpts = {
      id: 'task',
      status: 'active',
      source: 'desktop',
      agentKind: 'claude-code',
      agentDeviceId: 'retired',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      workingDir: '/repo',
      resumeSessionId: 'native',
      permissionMode: 'ask',
    };
    await expect(wiring.bootstrapSession(options)).rejects.toThrow('STOP_AFTER_RECOVERY');
    expect(capturedGroupStart).toMatchObject({
      pendingGroupAdoption: true,
      route: { agentDeviceId: 'retired', providerId: 'anthropic' },
    });
    expect(restore).toHaveBeenCalledOnce();
    expect(createSession).toHaveBeenCalledOnce();
    expect(createSession.mock.calls[0][0]).toMatchObject({ agentDeviceId: 'restored', resumeSessionId: undefined });
  });

  it.each([{ stopped: true, switches: 0 }, { stopped: false, switches: 1 }])(
    'looks for another group member only if the start failed on its own (stopped: $stopped)', async ({ stopped, switches }) => {
      const stop = new AbortController();
      const nextAfterStartFailure = vi.fn(async () => null);
      const wiring = sharedAccountRegisterWiring({
        getSessionRowSnapshotStrict: async () => ({ id: 'task', clearedAt: null }),
        setSdkSessionId: () => {},
        providerGroupService: { nextAfterStartFailure },
        admitLocalSessionRoute: async () => {},
        applyProviderGroupAssignment: async () => ({ agentKind: 'claude-code', overrideRoute: false, route: { agentDeviceId: null, providerId: 'anthropic' } }),
        createSessionWithRuntimePlugins: async () => {
          if (stopped) stop.abort();
          throw new Error('START_ENDED');
        },
      });
      await expect(wiring.bootstrapSession({
        id: 'task', agentKind: 'claude-code', providerId: 'anthropic', model: 'claude-opus-5-5', workingDir: '/repo', startupSignal: stop.signal,
      } as MakerSessionCreateOpts)).rejects.toThrow('START_ENDED');
      expect(nextAfterStartFailure).toHaveBeenCalledTimes(switches);
    });
});
