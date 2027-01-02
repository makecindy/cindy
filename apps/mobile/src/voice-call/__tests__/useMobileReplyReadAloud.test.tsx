// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { useMobileReplyReadAloud } from '../useMobileReplyReadAloud';

const h = vi.hoisted(() => ({
  disconnect: vi.fn((_callback: (peer: string) => void) => () => {}), subscribe: vi.fn(), play: vi.fn(), release: vi.fn(), write: vi.fn(), remove: vi.fn(),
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
  subscribeRemoteVoiceCallEvent: h.subscribe, subscribeRemoteVoiceCallHostDisconnected: h.disconnect,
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
  const failed = vi.fn();
  const stopForRecording = { current: null as (() => void) | null };
  function Harness({ enabled = true, sessionId = 'task' }) {
    value = useMobileReplyReadAloud({ enabled, stopForRecording, recordingBusy, invoke: invoke as never, deviceId: 'phone-host',
      owner: 1, sessionId, failed });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  cleanup.push(() => act(() => root.unmount()));
  await act(async () => { root.render(<Harness />); });
  return { current: () => value, invoke, failed, stopForRecording, render: (enabled: boolean, sessionId: string) =>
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
  expect(invoke.mock.calls.map(call => call[2][0].op)).toEqual([
    'probe', 'open-reply', 'read-segment', ...(playing ? ['read-segment'] : []), 'end',
  ]);
});

async function deliver(index: number, samples = 1) {
  await act(async () => { h.subscribe.mock.calls[index][0]('phone-host', { callId: 'call', event: {
    type: 'realtime-audio-chunk', seq: 0, pcmBase64: Buffer.alloc(samples * 2).toString('base64'),
    sampleRate: 24000, itemId: String(index), done: true,
  } }); });
}

async function finish(index: number) {
  await act(async () => { h.listen.mock.calls[index][1]({ didJustFinish: true }); });
}

it('starts each segment before requesting just one successor and waits for host completion', async () => {
  h.subscribe.mockReturnValue(() => {});
  const { current, invoke } = await mount(true);
  const events: string[] = [];
  let acknowledge = () => {};
  const pending = new Promise<void>(resolve => { acknowledge = resolve; });
  invoke.mockImplementation(async (_device, _channel, [req]) => {
    if (req.op === 'read-segment') {
      events.push('request' + req.index);
      if (!req.index) await pending;
    }
    if (req.op === 'end') events.push('end');
    return { count: 3 };
  });
  for (const index of [0, 1, 2]) {
    h.play.mockImplementationOnce(() => events.push('play' + index));
    h.release.mockImplementationOnce(() => events.push('finish' + index));
  }
  await act(async () => { void current()?.start('reply'); });
  await deliver(0);
  expect(events).toEqual(['request0', 'play0']);
  await act(async () => { acknowledge(); });
  await deliver(1);
  expect(events).toEqual(['request0', 'play0', 'request1']);
  await finish(0);
  await deliver(2);
  expect(events).toEqual(['request0', 'play0', 'request1', 'finish0', 'play1', 'request2']);
  await finish(1);
  await finish(2);
  expect(events.slice(6)).toEqual(['finish1', 'play2', 'finish2', 'end']);
  expect(current()?.messageId).toBeNull();
});

it('lets a long segment finish after prefetch fails without pinging the ended call', async () => {
  vi.useFakeTimers();
  h.subscribe.mockReturnValue(() => {});
  const { current, invoke, failed } = await mount(true);
  invoke.mockImplementation(async (_device, _channel, [req]) => {
    if (req.op === 'ping' || (req.op === 'read-segment' && req.index === 1)) throw new Error('call_ended');
    return { count: 3 };
  });
  await act(async () => { void current()?.start('reply'); });
  await deliver(0, 24000 * 35);
  await act(async () => { await vi.advanceTimersByTimeAsync(35000); });
  expect(current()?.messageId).toBe('reply');
  expect(h.release).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
  await finish(0);
  expect(failed).toHaveBeenCalledOnce();
  expect(current()?.messageId).toBeNull();
  expect(invoke.mock.calls.map(call => call[2][0].op)).toEqual([
    'probe', 'open-reply', 'read-segment', 'read-segment', 'end',
  ]);
});

it.each(['resolve', 'reject'])('ignores a pending ping that settles after prefetch fails (%s)', async outcome => {
  vi.useFakeTimers();
  h.subscribe.mockReturnValue(() => {});
  const { current, invoke, failed } = await mount(true);
  let finishPing = () => {};
  const pending = new Promise<void>(resolve => { finishPing = resolve; });
  invoke.mockImplementation(async (_device, _channel, [req]) => {
    if (req.op === 'ping') {
      await pending;
      if (outcome === 'reject') throw new Error('call_ended');
    }
    return { count: 3 };
  });
  await act(async () => { void current()?.start('reply'); });
  await deliver(0, 24000 * 35);
  await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
  expect(invoke.mock.calls.at(-1)?.[2][0].op).toBe('ping');
  await act(async () => {
    h.subscribe.mock.calls[1][0]('phone-host', { callId: 'call', event: { type: 'ended' } });
  });
  await act(async () => { finishPing(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
  expect(invoke.mock.calls.filter(call => call[2][0].op === 'ping')).toHaveLength(1);
  expect(h.release).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
  await finish(0);
  expect(failed).toHaveBeenCalledOnce();
  expect(current()?.messageId).toBeNull();
});

it.each(['stop', 'page', 'disconnect', 'record'])('discards queued and late audio on %s', async reason => {
  const unsubscribe = vi.fn();
  h.subscribe.mockReturnValue(unsubscribe);
  const { current, render, stopForRecording, invoke } = await mount(true);
  invoke.mockImplementation(async () => ({ count: 3 }));
  await act(async () => { void current()?.start('reply'); });
  await deliver(0);
  if (reason === 'page' || reason === 'stop') await deliver(1);
  if (reason === 'page') await render(true, 'another');
  else await act(async () => {
    if (reason === 'disconnect') h.disconnect.mock.calls[0][0]('phone-host');
    else if (reason === 'record') stopForRecording.current?.();
    else await current()?.stop();
  });
  expect(unsubscribe).toHaveBeenCalledTimes(2);
  expect(h.release).toHaveBeenCalledOnce();
  await deliver(1);
  await finish(0);
  expect(h.play).toHaveBeenCalledOnce();
  expect(invoke.mock.calls.filter(call => call[2][0].op === 'read-segment')).toHaveLength(2);
  expect(invoke.mock.calls.filter(call => call[2][0].op === 'end')).toHaveLength(1);
});

it('ignores an already open history menu when microphone acquisition starts', async () => {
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
  await deliver(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(50000); });
  const requests = () => invoke.mock.calls.map(call => call[2][0]);
  expect(requests().filter(req => req.op === 'ping')).toHaveLength(3);
  await act(async () => { h.listen.mock.calls[0][1]({ didJustFinish: true }); });
  expect(requests().filter(req => req.op === 'read-segment').map(req => req.index)).toEqual([0, 1]);
  expect(h.play).toHaveBeenCalledTimes(2);
  await act(async () => { await current()?.stop(); });
  await vi.advanceTimersByTimeAsync(60000);
  expect(requests().at(-1)?.op).toBe('end');
});

it('ignores a menu from an earlier probe after blur, refocus or a session change', async () => {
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
