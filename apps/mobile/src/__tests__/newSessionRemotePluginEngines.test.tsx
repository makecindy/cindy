// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { useNewSessionRemotePluginEngines } from '@/session/useNewSessionRemotePluginEngines';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// Unit: mount the new-task discovery hook with the real cache and backoff.
// A failed first locations read and a reopen within 5s (same relay epoch)
// must yield a remote model, without polling while open or closed.
it('rediscovers remote models once on reopen even when the first read left the picker empty', async () => {
  vi.useFakeTimers();
  setMobileAuthOwner('new-task-discovery-test');
  const providerId = 'acp-plugin:fixture:engine';
  const modelId = 'remote-model';
  const invoke = vi.fn()
    .mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'DEVICE_LINK_TIMEOUT' }))
    .mockResolvedValueOnce({ locations: [{ agentDeviceId: 'remote', name: 'Remote' }] })
    .mockResolvedValueOnce([{
      providerId, ghostId: 'fixture', harnessId: 'engine', name: 'Fixture',
      availability: { state: 'available' }, remoteUse: { supported: true, enabled: true },
      models: [{ id: modelId, displayName: 'Remote model' }],
    }]);
  const container = document.createElement('div');
  const root = createRoot(container);

  function Picker({ open }: { open: boolean }) {
    const { engines } = useNewSessionRemotePluginEngines({
      controlledDeviceId: 'controlled', eligible: true, pickerOpen: open,
      pushRefreshActive: true, connectionEpoch: 1, invoke: invoke as RemoteInvoke,
    });
    return open ? engines.flatMap((engine) => engine.models.map((model) => model.id)).join(',') : null;
  }
  const render = (open: boolean) => act(async () => root.render(createElement(Picker, { open })));
  try {
    await render(false);
    expect(invoke).not.toHaveBeenCalled();
    await render(true);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('controlled', 'maker:model-catalog:read', [{ op: 'locations' }]);
    expect(container.textContent).toBe('');

    await render(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(invoke).toHaveBeenCalledTimes(1);
    await render(true);
    expect(container.textContent).toBe(modelId);
    expect(invoke).toHaveBeenCalledTimes(3);

    await render(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    await render(false);
    expect(invoke).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
    setMobileAuthOwner(null);
    vi.useRealTimers();
  }
});
