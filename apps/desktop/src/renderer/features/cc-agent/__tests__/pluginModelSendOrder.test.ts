import { afterEach, expect, it, vi } from 'vitest';
import { callbacksFromSessionModule } from './loadSidebarCallback';
import * as coordinator from '@/lib/agentSwitchCoordinator';
import { resolvePluginEngineFastMode, resolvePluginEngineSessionSwitchFastMode } from '@/lib/pluginEngineSelection';
import { modelSwitchErrorText } from '@/utils/modelSwitchError';
import { createIpcError } from '../../../../shared/ipc-errors';

const callback = callbacksFromSessionModule('CCAgentSessionView.tsx');
const sessionId = 'plugin-send-order';

afterEach(() => coordinator.__resetAgentSwitchCoordinatorForTests());

function setup(pluginEngineDeviceId: string | null = 'device') {
  const reply = Promise.withResolvers<{ superseded?: boolean }>();
  const api = { setModel: vi.fn(() => reply.promise) };
  const session = { providerId: 'plugin-provider', model: 'A' };
  const ctx = {
    ...coordinator, sessionId, session, pluginEngineDeviceId, pluginEngineOnTaskComputer: true,
    makerApiFor: () => api, refreshServerSession: vi.fn(), modelSwitchErrorText,
    pluginEngineSwitchEligible: true, readOnly: false, remoteWritesBlocked: false,
    makerApiForDevice: () => api, noteSafetyRefusalModelSwitched: vi.fn(), switchablePluginEngines: [],
    resolvePluginEngineSessionSwitchEffort: () => undefined, pluginEngine: null,
    resolvePluginEngineFastMode, resolvePluginEngineSessionSwitchFastMode, runningSessionPluginEngineChoice: null,
    activeSessionPluginEngineChoice: null, pluginEngineTask: true, pluginEngineAgentDeviceId: null,
    makerChatStore: { getAgentSwitchIntent: () => null }, log: { warn: vi.fn() },
    toast: { error: vi.fn() }, t: (key: string) => key,
  };
  const change = callback('handlePluginEngineModelSelect', ctx);
  const deps = { ...ctx, handlePluginEngineModelSelect: change };
  const effort = callback('handlePluginEngineEffortSelect', deps);
  const unified = callback('handlePluginEngineSwitchSelect', deps);
  return { reply, api, change, effort, unified, session, ctx };
}

it('explains an unconfirmed catalog once and retries the same task effort after recovery', async () => {
  const { api, ctx, effort, session } = setup(null);
  api.setModel.mockRejectedValueOnce(new Error(
    "Error invoking remote method 'maker:set-model': Error: [MODEL_CATALOG_UNCONFIRMED] internal",
  )).mockResolvedValueOnce({});

  expect(await effort('high')).toBe(false);
  expect(ctx.toast.error).toHaveBeenCalledExactlyOnceWith('ipcError.MODEL_CATALOG_UNCONFIRMED');
  expect(ctx.noteSafetyRefusalModelSwitched).not.toHaveBeenCalled();
  expect(ctx.refreshServerSession).not.toHaveBeenCalled();
  expect(coordinator.hasPendingAgentSwitchOperation(sessionId)).toBe(false);
  expect(await effort('high')).toBe(true);
  expect(api.setModel.mock.calls).toEqual(Array(2).fill([
    sessionId, 'A', session.providerId, undefined, { effort: 'high', fastMode: false, taskChoice: true },
  ]));
  expect(ctx.refreshServerSession).toHaveBeenCalledOnce();
  expect(ctx.toast.error).toHaveBeenCalledOnce();
});

it('leaves notification to the failure callback when one is supplied', async () => {
  const { api, ctx, change } = setup();
  const onFailure = vi.fn();
  api.setModel.mockRejectedValueOnce(createIpcError('MODEL_CATALOG_UNCONFIRMED', 'internal'));
  expect(await change('B', undefined, undefined, { onFailure })).toBe(false);
  expect(onFailure).toHaveBeenCalledExactlyOnceWith('ipcError.MODEL_CATALOG_UNCONFIRMED');
  expect(ctx.toast.error).not.toHaveBeenCalled();
});

it.each(['panel', 'effort', 'unified', 'rejected', 'superseded'])(
  'shares the send guard across plugin selectors (%s)',
  async (mode) => {
    const { reply, api, change, effort, unified, session, ctx } = setup();
    const result = mode === 'effort' ? effort('high') : mode === 'unified'
      ? unified({ providerId: session.providerId, modelId: 'B' }) : change('B');
    expect(api.setModel).toHaveBeenCalledOnce();
    expect(coordinator.tryBeginAgentSendDispatch(sessionId)).toBeNull();
    expect(await change('C')).toBe(false);
    expect(api.setModel).toHaveBeenCalledOnce();
    if (mode === 'rejected') reply.reject(new Error('offline'));
    else reply.resolve({ superseded: mode === 'superseded' });
    expect(await result).toBe(mode !== 'rejected' && mode !== 'superseded');
    if (mode === 'rejected') expect(ctx.toast.error).toHaveBeenCalledExactlyOnceWith('newChat.pluginEngines.modelChangeFailed');
    else expect(ctx.toast.error).not.toHaveBeenCalled();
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
