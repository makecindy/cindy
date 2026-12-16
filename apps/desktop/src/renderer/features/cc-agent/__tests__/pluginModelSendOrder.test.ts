import { afterEach, expect, it, vi } from 'vitest';
import { callbacksFromSessionModule } from './loadSidebarCallback';
import * as coordinator from '@/lib/agentSwitchCoordinator';

const callback = callbacksFromSessionModule('CCAgentSessionView.tsx');
const sessionId = 'plugin-send-order';

afterEach(() => coordinator.__resetAgentSwitchCoordinatorForTests());

function setup() {
  const reply = Promise.withResolvers<{ superseded?: boolean }>();
  const api = { setModel: vi.fn(() => reply.promise) };
  const session = { providerId: 'plugin-provider', model: 'A' };
  const ctx = {
    ...coordinator, sessionId, session, pluginEngineDeviceId: 'device', pluginEngineOnTaskComputer: true,
    pluginEngineSwitchEligible: true, readOnly: false, remoteWritesBlocked: false,
    makerApiForDevice: () => api, noteSafetyRefusalModelSwitched: vi.fn(), switchablePluginEngines: [],
    resolvePluginEngineSessionSwitchEffort: () => undefined, runningSessionPluginEngineChoice: null,
    activeSessionPluginEngineChoice: null, pluginEngineTask: true, pluginEngineAgentDeviceId: null,
    makerChatStore: { getAgentSwitchIntent: () => null }, log: { warn: vi.fn() },
    toast: { error: vi.fn() }, t: (key: string) => key,
  };
  const change = callback('handlePluginEngineModelSelect', ctx);
  const deps = { ...ctx, handlePluginEngineModelSelect: change };
  const effort = callback('handlePluginEngineEffortSelect', deps);
  const unified = callback('handlePluginEngineSwitchSelect', deps);
  return { reply, api, change, effort, unified, session, toast: ctx.toast };
}

it.each(['panel', 'effort', 'unified', 'rejected', 'superseded'])(
  'shares the send guard across plugin selectors (%s)',
  async (mode) => {
    const { reply, api, change, effort, unified, session, toast } = setup();
    const result = mode === 'effort' ? effort('high') : mode === 'unified'
      ? unified({ providerId: session.providerId, modelId: 'B' }) : change('B');
    expect(api.setModel).toHaveBeenCalledOnce();
    expect(coordinator.tryBeginAgentSendDispatch(sessionId)).toBeNull();
    expect(await change('C')).toBe(false);
    expect(api.setModel).toHaveBeenCalledOnce();
    if (mode === 'rejected') reply.reject(new Error('offline'));
    else reply.resolve({ superseded: mode === 'superseded' });
    expect(await result).toBe(mode !== 'rejected' && mode !== 'superseded');
    expect(toast.error).toHaveBeenCalledTimes(Number(mode === 'rejected'));
    expect(coordinator.hasPendingAgentSwitchOperation(sessionId)).toBe(false);
  },
);

it('declines direct and legacy changes while sending', async () => {
  const { api, change } = setup();
  const finish = coordinator.beginAgentSendDispatch(sessionId);
  expect(await change('B')).toBe(false);
  expect(await coordinator.runRemoteModelSelection(sessionId, () => change('B'))).toBe(false);
  expect(api.setModel).not.toHaveBeenCalled();
  finish();
});

it('leaves failure feedback to the route picker when it owns the switch', async () => {
  const { reply, unified, session, toast } = setup();
  const finish = coordinator.beginAgentSwitchOperation(sessionId);
  try {
    const result = unified({ providerId: session.providerId, modelId: 'B' }, { alreadyLocked: true, throwOnError: true });
    const failure = new Error('offline');
    reply.reject(failure);
    await expect(result).rejects.toBe(failure);
    expect(toast.error).not.toHaveBeenCalled();
    expect(coordinator.hasPendingAgentSwitchOperation(sessionId)).toBe(true);
  } finally {
    finish();
  }
});
