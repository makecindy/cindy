// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { DL_VOICE_CALL_CHANNEL, type RemoteVoiceCallSettingsResult } from '@cindy/device-link';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  openLink: vi.fn(async () => undefined),
  generation: 1,
  foreground: new Set<(state: string) => void>(),
  resetOwner: () => undefined as void,
}));

vi.mock('react-native', () => ({
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      h.foreground.add(listener);
      return { remove: () => h.foreground.delete(listener) };
    },
  },
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined },
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: h.generation }) }));
vi.mock('@/auth/authOwnerGeneration', () => ({
  subscribeMobileAuthOwner: (listener: () => void) => { h.resetOwner = listener; },
}));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({ subscribeSelfHostedRelayRoute: () => undefined }));
vi.mock('@/device-link/useDeviceLinkActions', () => ({
  useDeviceLinkActions: () => ({ invoke: h.invoke, openLink: h.openLink }),
}));

import {
  resetVoiceSettingsStore,
  useCompanionVoiceSettings,
  useGlobalVoiceSettings,
  useSpeechVoiceCatalog,
} from '../voiceSettingsStore';

const settings = (patch: Partial<RemoteVoiceCallSettingsResult> = {}): RemoteVoiceCallSettingsResult => ({
  models: [], selection: null, previousSelection: null, resolvedDefault: null,
  globalMode: 'speech', sentencePlayback: true, openingGreeting: true, ...patch,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const requests = () => h.invoke.mock.calls.map(([, , [request]]) => request);
const flush = () => act(async () => { await Promise.resolve(); });

beforeEach(() => {
  resetVoiceSettingsStore();
  h.generation = 1;
  h.invoke.mockReset().mockResolvedValue(settings());
});
afterEach(cleanup);

it('shows each change at once and sends queued changes one at a time', async () => {
  const { result } = renderHook(() => useGlobalVoiceSettings('mac', true));
  await flush();
  const first = deferred<RemoteVoiceCallSettingsResult>();
  h.invoke.mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(settings({ sentencePlayback: false, openingGreeting: false }));
  act(() => {
    result.current.save({ sentencePlayback: false });
    result.current.save({ openingGreeting: false });
  });
  expect(result.current.settings).toMatchObject({ sentencePlayback: false, openingGreeting: false });
  await flush();
  expect(requests()).toEqual([
    { op: 'get-settings' },
    { op: 'set-settings', scope: 'global', sentencePlayback: false },
  ]);
  await act(async () => first.resolve(settings({ sentencePlayback: false })));
  expect(result.current.settings).toMatchObject({ sentencePlayback: false, openingGreeting: false });
  expect(requests()[2]).toEqual({ op: 'set-settings', scope: 'global', openingGreeting: false });
  expect(result.current.saveFailed).toBe(false);
});

it('returns to the confirmed settings and reads them again when a save fails', async () => {
  const { result } = renderHook(() => useGlobalVoiceSettings('mac', true));
  await flush();
  h.invoke.mockRejectedValueOnce(new Error('boom'));
  act(() => {
    result.current.save({ sentencePlayback: false });
    result.current.save({ openingGreeting: false });
  });
  await flush();
  expect(result.current.saveFailed).toBe(true);
  expect(result.current.settings).toMatchObject({ sentencePlayback: true, openingGreeting: true });
  expect(requests().map((request) => request.op)).toEqual(['get-settings', 'set-settings', 'get-settings']);
});

it('opens with the last content and refreshes it without going blank', async () => {
  const first = renderHook(() => useGlobalVoiceSettings('mac', true));
  expect(first.result.current).toMatchObject({ settings: null, loading: true });
  await flush();
  first.unmount();

  const refresh = deferred<RemoteVoiceCallSettingsResult>();
  h.invoke.mockReturnValueOnce(refresh.promise);
  const { result } = renderHook(() => useGlobalVoiceSettings('mac', true));
  expect(result.current.settings?.sentencePlayback).toBe(true);
  await act(async () => refresh.resolve(settings({ sentencePlayback: false })));
  expect(result.current.settings?.sentencePlayback).toBe(false);
});

it('keeps the last content readable but not editable after the computer goes offline', async () => {
  const { result, rerender } = renderHook(({ online }) => useGlobalVoiceSettings('mac', online), {
    initialProps: { online: true },
  });
  await flush();
  rerender({ online: false });
  act(() => result.current.save({ sentencePlayback: false }));
  await flush();
  expect(result.current.settings?.sentencePlayback).toBe(true);
  expect(h.invoke).toHaveBeenCalledTimes(1);
  rerender({ online: true });
  await flush();
  expect(h.invoke).toHaveBeenCalledTimes(2);
});

it('refreshes when the app returns to the foreground', async () => {
  renderHook(() => useGlobalVoiceSettings('mac', true));
  await flush();
  await act(async () => h.foreground.forEach((listener) => listener('active')));
  expect(requests()).toEqual([{ op: 'get-settings' }, { op: 'get-settings' }]);
});

it('drops content and pending changes when the signed-in account changes', async () => {
  const { result } = renderHook(() => useGlobalVoiceSettings('mac', true));
  await flush();
  const save = deferred<RemoteVoiceCallSettingsResult>();
  h.invoke.mockReturnValueOnce(save.promise);
  act(() => {
    result.current.save({ sentencePlayback: false });
    result.current.save({ openingGreeting: false });
  });
  await flush();
  const next = deferred<RemoteVoiceCallSettingsResult>();
  h.invoke.mockReturnValueOnce(next.promise);
  await act(async () => h.resetOwner());
  expect(result.current.settings).toBeNull();
  await act(async () => save.resolve(settings({ sentencePlayback: false })));
  expect(result.current.settings).toBeNull();
  await act(async () => next.resolve(settings()));
  expect(result.current.settings).toMatchObject({ sentencePlayback: true, openingGreeting: true });
  expect(requests().map((request) => request.op)).toEqual(['get-settings', 'set-settings', 'get-settings']);
});

it('asks for an upgrade when the computer cannot read the request', async () => {
  h.invoke.mockResolvedValue({ models: [] });
  const { result } = renderHook(() => useGlobalVoiceSettings('mac', true));
  await flush();
  expect(result.current).toMatchObject({ settings: null, error: 'unsupported_host', loading: false });
});

it('lists voices only when needed and keeps them after a later failure', async () => {
  const request = { providerId: 'xd', modelId: 'tts', protocol: 'openai' as const };
  h.invoke.mockResolvedValue({ voices: [{ id: 'a', name: 'A' }], source: 'provider' });
  const { result, rerender } = renderHook(
    ({ active }) => useSpeechVoiceCatalog('mac', { ...request }, active),
    { initialProps: { active: false } },
  );
  await flush();
  expect(h.invoke).not.toHaveBeenCalled();
  rerender({ active: true });
  await flush();
  expect(h.invoke).toHaveBeenCalledExactlyOnceWith('mac', DL_VOICE_CALL_CHANNEL, [{ op: 'get-voices', ...request }]);
  expect(result.current).toEqual({ voices: [{ id: 'a', name: 'A' }], settled: true });
  h.invoke.mockRejectedValue(new Error('boom'));
  rerender({ active: false });
  rerender({ active: true });
  await flush();
  expect(result.current.voices).toEqual([{ id: 'a', name: 'A' }]);
});

it('reads a buddy only while its panel is open and keeps it apart from the global settings', async () => {
  h.invoke.mockImplementation(async (_device: string, _channel: string, [request]: [{ botId?: string }]) =>
    settings(request.botId ? { companionOverride: { mode: 'speech' } } : {}));
  const global = renderHook(() => useGlobalVoiceSettings('mac', true));
  const buddy = renderHook(
    ({ active }) => useCompanionVoiceSettings({ active, botId: 'bot', deviceId: 'mac', online: true }),
    { initialProps: { active: false } },
  );
  await flush();
  expect(requests()).toEqual([{ op: 'get-settings' }]);
  buddy.rerender({ active: true });
  await flush();
  expect(requests()[1]).toEqual({ op: 'get-settings', botId: 'bot' });
  expect(buddy.result.current.settings?.companionOverride).toEqual({ mode: 'speech' });
  expect(global.result.current.settings?.companionOverride).toBeUndefined();
});

it('shows a buddy change at once and restores the confirmed one when saving fails', async () => {
  h.invoke.mockResolvedValue(settings({ companionOverride: null }));
  const { result, rerender } = renderHook(
    ({ active }) => useCompanionVoiceSettings({ active, botId: 'bot', deviceId: 'mac', online: true }),
    { initialProps: { active: true } },
  );
  await flush();
  const saving = deferred<RemoteVoiceCallSettingsResult>();
  h.invoke.mockReturnValueOnce(saving.promise);
  act(() => result.current.save({ override: { mode: 'speech' } }));
  expect(result.current.settings?.companionOverride).toEqual({ mode: 'speech' });
  await flush();
  expect(requests().at(-1)).toEqual({ op: 'set-settings', botId: 'bot', override: { mode: 'speech' } });
  await act(async () => saving.reject(new Error('boom')));
  expect(result.current.settings?.companionOverride).toBeNull();
  expect(result.current.saveFailed).toBe(true);
  rerender({ active: false });
  expect(result.current.saveFailed).toBe(false);
});

it('still reads and saves a buddy on a computer without global settings', async () => {
  const older = (selection: RemoteVoiceCallSettingsResult['selection']) =>
    ({ models: [], selection, previousSelection: null, resolvedDefault: null });
  const selection = {
    mode: 'realtime' as const, providerId: 'xd', modelId: 'live', protocol: 'openai-realtime' as const, voice: 'marin',
  };
  h.invoke.mockResolvedValueOnce(older(null)).mockResolvedValueOnce(older(selection));
  const { result } = renderHook(() =>
    useCompanionVoiceSettings({ active: true, botId: 'bot', deviceId: 'mac', online: true }));
  await flush();
  expect(result.current).toMatchObject({ error: null, settings: { selection: null } });
  act(() => result.current.save({ selection }));
  await flush();
  expect(requests().at(-1)).toEqual({ op: 'set-settings', botId: 'bot', selection });
  expect(result.current).toMatchObject({ error: null, saveFailed: false, settings: { selection } });
});
