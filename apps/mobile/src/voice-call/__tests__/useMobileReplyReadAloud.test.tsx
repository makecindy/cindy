// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { useMobileReplyReadAloud } from '../useMobileReplyReadAloud';

const h = vi.hoisted(() => ({
  subscribe: vi.fn(), play: vi.fn(), release: vi.fn(), write: vi.fn(), remove: vi.fn(),
  listen: vi.fn((_event: string, _listener: (status: { didJustFinish: boolean }) => void) => ({ remove: vi.fn() })),
}));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'call' }));
vi.mock('expo-audio', () => ({ createAudioPlayer: () => ({
  play: h.play, release: h.release, addListener: h.listen,
}) }));
vi.mock('expo-file-system', () => ({ Paths: { cache: 'cache' }, File: class {
  uri = 'cache/example'; exists = true; write = h.write; delete = h.remove;
} }));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  subscribeRemoteVoiceCallEvent: h.subscribe, subscribeRemoteVoiceCallHostDisconnected: () => () => {},
}));
vi.mock('@/session/mobileRealtimeAudio', () => ({
  decodeBase64ToArrayBuffer: (data: string) => Uint8Array.from(Buffer.from(data, 'base64')).buffer,
}));
vi.mock('@/session/mobileVoiceCue', () => ({ buildWav: () => new Uint8Array(46) }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const cleanup: (() => void)[] = [];
afterEach(() => { cleanup.splice(0).forEach(fn => fn()); vi.useRealTimers(); vi.clearAllMocks(); });

async function mount(supported: boolean, recordingBusy = () => false) {
  let value: ReturnType<typeof useMobileReplyReadAloud> = null;
  const invoke = vi.fn(async (_device, _channel, [req]) => {
    if (req.op === 'probe') return supported ? { readAloud: true } : { available: true };
    if (req.op === 'open-reply') return { count: 2 };
    return {};
  });
  const stopForRecording = { current: null as (() => void) | null };
  function Harness({ enabled = true, sessionId = 'task' }) {
    value = useMobileReplyReadAloud({ enabled, stopForRecording, recordingBusy, invoke: invoke as never, deviceId: 'phone-host',
      owner: 1, sessionId, failed: vi.fn() });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  cleanup.push(() => act(() => root.unmount()));
  await act(async () => { root.render(<Harness />); });
  return { current: () => value, invoke, stopForRecording, render: (enabled: boolean, sessionId: string) =>
    act(async () => { root.render(<Harness enabled={enabled} sessionId={sessionId} />); }) };
}

it('leaves the reply action unavailable on a host without the capability', async () => {
  const { current, invoke } = await mount(false);
  expect(current()).toBeNull();
  expect(invoke).toHaveBeenCalledTimes(1);
});

it.each([false, true])('stops earlier reply playback and ignores late audio (playing=%s)', async playing => {
  h.subscribe.mockReturnValue(() => {});
  const { current, invoke } = await mount(true);
  await act(async () => { void current()?.start('earlier'); });
  expect(current()?.messageId).toBe('earlier');
  const frame = () => h.subscribe.mock.calls[0][0]('phone-host', { callId: 'call', event: {
    type: 'realtime-audio-chunk', seq: 0, pcmBase64: 'AAA=', sampleRate: 24000, itemId: '0', done: true,
  } });
  if (playing) {
    await act(async () => { frame(); });
    expect(h.play).toHaveBeenCalledOnce();
  }
  await act(async () => { void current()?.stop(); });
  await act(async () => { frame(); });
  expect(current()?.messageId).toBeNull();
  expect(h.play).toHaveBeenCalledTimes(playing ? 1 : 0);
  expect(h.release).toHaveBeenCalledTimes(playing ? 1 : 0);
  expect(invoke.mock.calls.map(call => call[2][0].op)).toEqual(['probe', 'open-reply', 'read-segment', 'end']);
});

it('ends the previous reply before switching and stops the new one for recording', async () => {
  h.subscribe.mockReturnValue(() => {});
  const { current, invoke, stopForRecording } = await mount(true);
  await act(async () => { void current()?.start('first'); });
  await act(async () => { void current()?.start('second'); });
  expect(current()?.messageId).toBe('second');
  expect(invoke.mock.calls.map(call => call[2][0].op)).toEqual([
    'probe', 'open-reply', 'read-segment', 'end', 'open-reply', 'read-segment',
  ]);
  await act(async () => { stopForRecording.current?.(); });
  expect(current()?.messageId).toBeNull();
  expect(invoke.mock.calls.at(-1)?.[2][0].op).toBe('end');
});

it('ends active playback when the session loses focus and stays idle on return', async () => {
  h.subscribe.mockReturnValue(() => {});
  const { current, invoke, render } = await mount(true);
  await act(async () => { void current()?.start('playing'); });
  expect(current()?.messageId).toBe('playing');
  await render(false, 'task');
  expect(current()).toBeNull();
  expect(invoke.mock.calls.at(-1)?.[2][0].op).toBe('end');
  await render(true, 'task');
  expect(current()?.messageId).toBeNull();
  expect(invoke.mock.calls.filter(call => call[2][0].op === 'open-reply')).toHaveLength(1);
});

it('ignores a read request when microphone acquisition starts', async () => {
  const { current, invoke } = await mount(true, () => true);
  await act(async () => { await current()?.start('earlier'); });
  expect(invoke.mock.calls.map(call => call[2][0].op)).toEqual(['probe']);
});

it('keeps the host session alive across a long split PCM segment until the next segment', async () => {
  vi.useFakeTimers();
  h.subscribe.mockReturnValue(() => {});
  const { current, invoke } = await mount(true);
  await act(async () => { void current()?.start('earlier'); });
  const frame = (seq: number, length: number, done: boolean) => h.subscribe.mock.calls[0][0]('phone-host', {
    callId: 'call', event: { type: 'realtime-audio-chunk', seq, pcmBase64: Buffer.alloc(length).toString('base64'),
      sampleRate: 8000, itemId: '0', done },
  });
  await act(async () => { frame(0, 799999, false); frame(1, 1, true); });
  expect(h.play).toHaveBeenCalledOnce();
  await act(async () => { await vi.advanceTimersByTimeAsync(50000); });
  const requests = () => invoke.mock.calls.map(call => call[2][0]);
  expect(requests().filter(req => req.op === 'ping')).toHaveLength(3);
  await act(async () => { h.listen.mock.calls[0][1]({ didJustFinish: true }); });
  expect(requests().at(-1)).toMatchObject({ op: 'read-segment', index: 1 });
  await act(async () => { await current()?.stop(); });
  await vi.advanceTimersByTimeAsync(60000);
  expect(requests().at(-1)?.op).toBe('end');
});

it('ignores a read request from an earlier probe after blur, refocus or a session change', async () => {
  const { current, render, invoke } = await mount(true);
  const first = current()!;
  await render(false, 'task');
  await first.start('old');
  await render(true, 'task');
  await first.start('old');
  const second = current()!;
  await render(true, 'other');
  await second.start('old');
  expect(invoke.mock.calls.map(call => call[2][0].op)).toEqual(['probe', 'probe', 'probe']);
});

it('keeps a stale stop harmless after natural completion and releases locally before a remote end reply', async () => {
  h.subscribe.mockReturnValue(() => {});
  const { current, invoke, stopForRecording } = await mount(true);
  let finishEnd = () => {};
  const pendingEnd = new Promise<void>(resolve => { finishEnd = resolve; });
  invoke.mockImplementation(async (_device, _channel, [req]) => {
    if (req.op === 'end') await pendingEnd;
    return { count: 1 };
  });
  const play = async (id: string) => {
    await act(async () => { void current()?.start(id); });
    await act(async () => { h.subscribe.mock.calls.at(-1)![0]('phone-host', { callId: 'call', event: {
      type: 'realtime-audio-chunk', seq: 0, pcmBase64: 'AAA=', sampleRate: 24000, itemId: '0', done: true,
    } }); });
  };
  await play('first');
  const menu = current()!;
  await act(async () => { h.listen.mock.calls[0][1]({ didJustFinish: true }); });
  await menu.stop();
  await play('second');
  await menu.stop();
  expect(current()?.messageId).toBe('second');
  act(() => {
    expect(stopForRecording.current?.()).toBeUndefined();
    expect(h.release).toHaveBeenCalledTimes(2);
  });
  expect(invoke.mock.calls.filter(call => call[2][0].op === 'open-reply')).toHaveLength(2);
  expect(invoke.mock.calls.filter(call => call[2][0].op === 'end')).toHaveLength(2);
  finishEnd();
});
