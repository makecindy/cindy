// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useRemoteVoiceCapability } from '../useRemoteVoiceCapability';
import { REMOTE_VOICE_ACTION } from '../../../../../shared/remoteCompanionVoice';

it('requires a live capability for the displayed device and ignores a late reply from the previous host', async () => {
  let finish!: (manifest: unknown) => void;
  const supported = { collections: [{ id: 'teammates', actions: [{ id: REMOTE_VOICE_ACTION }] }] };
  const invoke = vi.fn().mockImplementationOnce(() => new Promise(r => { finish = r; }))
    .mockResolvedValueOnce({ collections: [{ id: 'teammates', actions: [{ id: 'management:settings' }] }] })
    .mockResolvedValueOnce(supported);
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { deviceLink: { invoke } } });
  const hook = renderHook(({ device }: { device?: string }) => useRemoteVoiceCapability(device), { initialProps: { device: 'slow' } });
  hook.rerender({ device: 'old' });
  await act(async () => { finish(supported); });
  expect(hook.result.current).toBe(false);
  hook.rerender({ device: 'supported' });
  await waitFor(() => expect(hook.result.current).toBe(true));
  hook.rerender({ device: '' });
  expect(hook.result.current).toBe(false);
  hook.unmount();
});
