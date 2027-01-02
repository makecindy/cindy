// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import type { RemoteVoiceCallPushPayload } from '@cindy/device-link';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type PushListener = (deviceId: string, payload: RemoteVoiceCallPushPayload) => void;
type PlayerStatus = { didJustFinish: boolean };

const h = vi.hoisted(() => ({
  calls: 0,
  invoke: vi.fn(),
  openLink: vi.fn(async () => undefined),
  pushes: new Set<unknown>(),
  disconnects: new Set<(deviceId: string) => void>(),
  appState: new Set<(state: string) => void>(),
  players: [] as { play: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn>; status: unknown }[],
  deleted: vi.fn(),
  audioMode: vi.fn(async () => undefined),
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      h.appState.add(listener);
      return { remove: () => h.appState.delete(listener) };
    },
  },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('expo-crypto', () => ({ randomUUID: () => `preview-${++h.calls}` }));
vi.mock('expo-audio', () => ({
  setAudioModeAsync: h.audioMode,
  createAudioPlayer: () => {
    const player = { play: vi.fn(), release: vi.fn(), status: undefined as unknown };
    h.players.push(player);
    return {
      ...player,
      addListener: (_event: string, listener: unknown) => {
        player.status = listener;
        return { remove: vi.fn() };
      },
    };
  },
}));
vi.mock('expo-file-system', () => ({
  Paths: { cache: 'cache' },
  File: class { uri = 'cache/preview.wav'; exists = true; write = vi.fn(); delete = h.deleted; },
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  subscribeRemoteVoiceCallEvent: (listener: unknown) => {
    h.pushes.add(listener);
    return () => h.pushes.delete(listener);
  },
  subscribeRemoteVoiceCallHostDisconnected: (listener: (deviceId: string) => void) => {
    h.disconnects.add(listener);
    return () => h.disconnects.delete(listener);
  },
}));
vi.mock('@/device-link/useDeviceLinkActions', () => ({
  useDeviceLinkActions: () => ({ invoke: h.invoke, openLink: h.openLink }),
}));
vi.mock('@/session/mobileRealtimeAudio', () => ({
  decodeBase64ToArrayBuffer: (data: string) => Uint8Array.from(Buffer.from(data, 'base64')).buffer,
}));
vi.mock('@/session/mobileVoiceCue', () => ({ buildWav: () => new Uint8Array(46) }));

import { useVoicePreview } from '../useVoicePreview';

const selection = { mode: 'speech' as const, providerId: 'xd', modelId: 'tts', protocol: 'openai' as const, voice: 'alloy' };
const requests = () => h.invoke.mock.calls.map(([, , [request]]) => request);
const flush = () => act(async () => { await Promise.resolve(); });
const push = (callId: string, patch: object = {}, deviceId = 'mac') => act(async () => {
  for (const listener of [...h.pushes] as PushListener[]) {
    listener(deviceId, {
      callId,
      event: {
        type: 'realtime-audio-chunk', itemId: callId, seq: 0, pcmBase64: 'AAA=', sampleRate: 24_000, done: true, ...patch,
      },
    });
  }
});
const finishPlayback = (index: number) => act(async () => {
  (h.players[index]!.status as (status: PlayerStatus) => void)({ didJustFinish: true });
});

beforeEach(() => {
  h.calls = 0;
  h.players.length = 0;
  h.deleted.mockClear();
  h.audioMode.mockClear();
  h.invoke.mockReset().mockImplementation(() => new Promise(() => undefined));
});
afterEach(cleanup);

async function start(deviceId = 'mac') {
  const hook = renderHook(({ device }) => useVoicePreview(device), { initialProps: { device: deviceId } });
  await act(async () => { void hook.result.current.start('alloy', selection); });
  await flush();
  return hook;
}

it('plays the voice sent by the selected computer and cleans up when it ends', async () => {
  const { result } = await start();
  expect(requests()).toEqual([
    { op: 'preview-voice', callId: 'preview-1', selection, text: 'settings.voice.previewText' },
  ]);
  expect(result.current.state).toEqual({ id: 'alloy', phase: 'preparing' });

  await push('preview-1', {}, 'other-mac');
  await push('someone-else');
  expect(h.players).toHaveLength(0);

  await push('preview-1');
  expect(result.current.state).toEqual({ id: 'alloy', phase: 'playing' });
  expect(h.players[0]!.play).toHaveBeenCalledOnce();

  await finishPlayback(0);
  expect(result.current.state).toBeNull();
  expect(h.players[0]!.release).toHaveBeenCalledOnce();
  expect(h.deleted).toHaveBeenCalledOnce();
  expect(requests()).toHaveLength(1);
});

it('replaces a running preview and ignores its late audio', async () => {
  const { result } = await start();
  await act(async () => { void result.current.start('coral', { ...selection, voice: 'coral' }); });
  await flush();
  expect(requests().map(({ op, callId }) => [op, callId])).toEqual([
    ['preview-voice', 'preview-1'], ['end', 'preview-1'], ['preview-voice', 'preview-2'],
  ]);
  await push('preview-1');
  expect(h.players).toHaveLength(0);
  expect(result.current.state).toEqual({ id: 'coral', phase: 'preparing' });
  await push('preview-2');
  expect(result.current.state).toEqual({ id: 'coral', phase: 'playing' });
});

it.each([
  ['Error: VOICE_CONVERSATION_BUSY: busy', 'busy'],
  ['Error: VOICE_QUOTA_EXCEEDED: quota_exceeded', 'quota'],
  ['Error: VOICE_CALL_FAILED: quota', 'quota'],
  ['Error: VOICE_MODEL_UNAVAILABLE: model_unavailable', 'failed'],
])('explains a refused preview: %s', async (message, failure) => {
  h.invoke.mockRejectedValueOnce(new Error(message));
  const { result } = await start();
  expect(result.current.state).toEqual({ id: 'alloy', phase: 'failed', failure });
  act(() => result.current.stop());
  expect(result.current.state).toBeNull();
});

it.each(['stop', 'disconnect', 'background', 'computer', 'unmount'] as const)(
  'ends a preview on %s',
  async (reason) => {
    const { result, rerender, unmount } = await start();
    await act(async () => {
      if (reason === 'stop') result.current.stop();
      if (reason === 'disconnect') h.disconnects.forEach((listener) => listener('mac'));
      if (reason === 'background') h.appState.forEach((listener) => listener('background'));
      if (reason === 'computer') rerender({ device: 'other-mac' });
      if (reason === 'unmount') unmount();
    });
    expect(requests().at(-1)).toEqual({ op: 'end', callId: 'preview-1' });
    expect(h.pushes.size).toBe(0);
    await push('preview-1');
    expect(h.players).toHaveLength(0);
  },
);

it('is audible with the silent switch on and restores the audio mode afterwards', async () => {
  const { result } = await start();
  expect(h.audioMode).not.toHaveBeenCalled();
  await push('preview-1');
  expect(h.audioMode.mock.calls).toEqual([[{ playsInSilentMode: true, interruptionMode: 'duckOthers' }]]);
  act(() => result.current.stop());
  await flush();
  expect(h.audioMode).toHaveBeenCalledTimes(2);
  expect(h.audioMode).toHaveBeenLastCalledWith({ playsInSilentMode: false, interruptionMode: 'doNotMix' });
});

it('still plays when the audio mode cannot be changed', async () => {
  h.audioMode.mockRejectedValueOnce(new Error('session'));
  const { result } = await start();
  await push('preview-1');
  expect(result.current.state).toEqual({ id: 'alloy', phase: 'playing' });
  expect(h.players[0]!.play).toHaveBeenCalledOnce();
});

it('withdraws a preview that is still queued when it is stopped', async () => {
  const { result } = await start();
  const signal = h.invoke.mock.calls[0]![3].cancelWhileQueued as AbortSignal;
  expect(signal.aborted).toBe(false);
  act(() => result.current.stop());
  expect(signal.aborted).toBe(true);
  expect(requests().at(-1)).toEqual({ op: 'end', callId: 'preview-1' });
  expect(h.invoke.mock.calls.at(-1)![3]).toBeUndefined();
});

it('keeps a preview that finished playing from being withdrawn', async () => {
  await start();
  const signal = h.invoke.mock.calls[0]![3].cancelWhileQueued as AbortSignal;
  await push('preview-1');
  await finishPlayback(0);
  expect(signal.aborted).toBe(false);
});

it('silences a playing preview at once without another request', async () => {
  const { result } = await start();
  await push('preview-1');
  act(() => {
    result.current.stop();
    expect(h.players[0]!.release).toHaveBeenCalledOnce();
  });
  await flush();
  expect(result.current.state).toBeNull();
  expect(h.deleted).toHaveBeenCalledOnce();
  expect(requests()).toHaveLength(1);
});

it.each(['preparing', 'playing', 'failed'] as const)(
  'clears %s state when switching computers and starts cleanly on the new computer',
  async (phase) => {
    if (phase === 'failed') h.invoke.mockRejectedValueOnce(new Error('VOICE_CONVERSATION_BUSY: busy'));
    const { result, rerender } = await start('mac');
    if (phase === 'playing') await push('preview-1', {}, 'mac');
    expect(result.current.state?.phase).toBe(phase);

    await act(async () => { rerender({ device: 'other-mac' }); });
    expect(result.current.state).toBeNull();
    if (phase === 'playing') expect(h.players[0]!.release).toHaveBeenCalledOnce();

    await act(async () => { void result.current.start('alloy', selection); });
    await flush();
    expect(result.current.state).toEqual({ id: 'alloy', phase: 'preparing' });
    expect(h.invoke.mock.calls.at(-1)?.[0]).toBe('other-mac');
    expect(h.invoke.mock.calls.at(-1)?.[2]?.[0]).toEqual({
      op: 'preview-voice', callId: 'preview-2', selection, text: 'settings.voice.previewText',
    });

    await push('preview-2', {}, 'other-mac');
    expect(result.current.state).toEqual({ id: 'alloy', phase: 'playing' });
  },
);

it('resets state when switching away and back to the original computer', async () => {
  const { result, rerender } = await start('mac');
  await push('preview-1', {}, 'mac');
  expect(result.current.state).toEqual({ id: 'alloy', phase: 'playing' });

  await act(async () => { rerender({ device: 'other-mac' }); });
  expect(result.current.state).toBeNull();

  await act(async () => { void result.current.start('coral', { ...selection, voice: 'coral' }); });
  await flush();
  expect(result.current.state).toEqual({ id: 'coral', phase: 'preparing' });

  await act(async () => { rerender({ device: 'mac' }); });
  expect(result.current.state).toBeNull();
  expect(h.invoke.mock.calls.at(-1)?.[0]).toBe('other-mac');
  expect(h.invoke.mock.calls.at(-1)?.[2]?.[0]).toEqual({ op: 'end', callId: 'preview-2' });

  await act(async () => { void result.current.start('alloy', selection); });
  await flush();
  expect(result.current.state).toEqual({ id: 'alloy', phase: 'preparing' });
  expect(h.invoke.mock.calls.at(-1)?.[0]).toBe('mac');
});

it.each(['resolve', 'reject'] as const)(
  'ignores late %s from the previous computer after switching computers',
  async (outcome) => {
    let settleOpen!: (ok: boolean) => void;
    h.openLink.mockImplementationOnce(() => new Promise<undefined>((resolve, reject) => {
      settleOpen = (ok) => (ok ? resolve(undefined) : reject(new Error('VOICE_CONVERSATION_BUSY: busy')));
    }));
    const { result, rerender } = await start('mac');
    expect(result.current.state).toEqual({ id: 'alloy', phase: 'preparing' });

    await act(async () => { rerender({ device: 'other-mac' }); });
    expect(result.current.state).toBeNull();

    await act(async () => { void result.current.start('coral', { ...selection, voice: 'coral' }); });
    await flush();
    expect(result.current.state).toEqual({ id: 'coral', phase: 'preparing' });

    await act(async () => {
      settleOpen(outcome === 'resolve');
      await Promise.resolve();
    });
    await flush();
    expect(result.current.state).toEqual({ id: 'coral', phase: 'preparing' });
    expect(h.invoke.mock.calls.filter(([peer]) => peer === 'mac')).toHaveLength(0);
  },
);

it('ignores late invoke rejection from the previous computer after switching computers', async () => {
  let rejectOldInvoke!: (error: Error) => void;
  h.invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => {
    rejectOldInvoke = reject;
  }));
  const { result, rerender } = await start('mac');
  expect(result.current.state).toEqual({ id: 'alloy', phase: 'preparing' });

  await act(async () => { rerender({ device: 'other-mac' }); });
  expect(result.current.state).toBeNull();

  await act(async () => {
    rejectOldInvoke(new Error('VOICE_QUOTA_EXCEEDED: quota'));
    await Promise.resolve();
  });
  await flush();
  expect(result.current.state).toBeNull();
});

it('does not update state after unmount when an in-flight preview settles late', async () => {
  let rejectOldOpen!: (error: Error) => void;
  h.openLink.mockImplementationOnce(() => new Promise<undefined>((_resolve, reject) => {
    rejectOldOpen = reject;
  }));
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const { unmount } = await start('mac');
    act(() => { unmount(); });
    await act(async () => {
      rejectOldOpen(new Error('VOICE_CONVERSATION_BUSY: busy'));
      await Promise.resolve();
    });
    await flush();
    expect(errorSpy).not.toHaveBeenCalled();
  } finally {
    errorSpy.mockRestore();
  }
});
