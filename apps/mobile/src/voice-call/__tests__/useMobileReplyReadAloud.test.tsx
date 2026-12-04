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
  function Harness() {
    value = useMobileReplyReadAloud({ enabled: true, recordingBusy, invoke: invoke as never, deviceId: 'phone-host',
      owner: 1, sessionId: 'task', failed: vi.fn() });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  cleanup.push(() => act(() => root.unmount()));
  await act(async () => { root.render(<Harness />); });
  return { current: () => value, invoke };
}

// #15500, unit: a configured older host has voice calls yet cannot read selected history.
// The existing call controller tests exercise microphone sessions, not the output-only action.
it('leaves the reply action unavailable on a host without the capability', async () => {
  const { current, invoke } = await mount(false);
  expect(current()).toBeNull();
  expect(invoke).toHaveBeenCalledTimes(1);
});

it.each([false, true])('stops earlier reply playback and ignores late audio (playing=%s)', async playing => {
  h.subscribe.mockReturnValue(() => {});
  const { current, invoke } = await mount(true);
  await act(async () => { void current()?.toggle('earlier'); });
  expect(current()?.messageId).toBe('earlier');
  const frame = () => h.subscribe.mock.calls[0][0]('phone-host', { callId: 'call', event: {
    type: 'realtime-audio-chunk', seq: 0, pcmBase64: 'AAA=', sampleRate: 24000, itemId: '0', done: true,
  } });
  if (playing) {
    await act(async () => { frame(); });
    expect(h.play).toHaveBeenCalledOnce();
  }
  await act(async () => { void current()?.toggle('earlier'); });
  await act(async () => { frame(); });
  expect(current()?.messageId).toBeNull();
  expect(h.play).toHaveBeenCalledTimes(playing ? 1 : 0);
  expect(h.release).toHaveBeenCalledTimes(playing ? 1 : 0);
  expect(invoke.mock.calls.map(call => call[2][0].op)).toEqual(['probe', 'open-reply', 'read-segment', 'end']);
});

it('ignores an already open history menu when microphone acquisition starts', async () => {
  const { current, invoke } = await mount(true, () => true);
  await act(async () => { await current()?.toggle('earlier'); });
  expect(invoke.mock.calls.map(call => call[2][0].op)).toEqual(['probe']);
});

// #15509: transport may split a PCM sample, and local playback can outlast the host lease.
it('keeps the host session alive across a long split PCM segment until the next segment', async () => {
  vi.useFakeTimers();
  h.subscribe.mockReturnValue(() => {});
  const { current, invoke } = await mount(true);
  await act(async () => { void current()?.toggle('earlier'); });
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
  await act(async () => { await current()?.toggle('earlier'); });
  await vi.advanceTimersByTimeAsync(60000);
  expect(requests().at(-1)?.op).toBe('end');
});
