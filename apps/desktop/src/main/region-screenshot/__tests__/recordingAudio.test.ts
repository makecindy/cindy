import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi, describe } from 'vitest';
import { RECORDING_AUDIO } from '../../../shared/recordingAudio';

const mocks = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => any>(), sources: vi.fn(), id: 0, windows: 0 }));
vi.mock('electron', () => ({
  ipcMain: { handle: (key: string, handler: (...args: any[]) => any) => mocks.handlers.set(key, handler), on: (key: string, handler: (...args: any[]) => any) => mocks.handlers.set(key, handler) },
  desktopCapturer: { getSources: mocks.sources },
}));
vi.mock('../../remote-desktop/captureWindow', () => ({ DesktopCaptureWindow: class {
  contents: any = { id: ++mocks.id, mainFrame: {}, isDestroyed: () => false, session: { setDisplayMediaRequestHandler: vi.fn() } };
  start = vi.fn(async () => {});
  dispose = vi.fn();
  constructor(_onClose: unknown, _kind: unknown, readonly recordingAudio?: unknown) { mocks.windows += 1; }
  assertSender(event: any) { if (event.sender !== this.contents || event.senderFrame !== this.contents.mainFrame) throw new Error('Wrong owner'); }
  registered(event: any) { this.assertSender(event); }
} }));
import { RecordingAudioHost, registerRecordingAudioIpc, pwRecordRawArgs, resetPwRecordRawArgsForTesting } from '../recordingAudio';

// Unit: real host/IPC lifecycle protects the isolated-media boundary described in
// electron-security-and-process-boundaries.md. Existing window tests cover media
// grants, not PCM ownership, bounded buffering or late display enumeration.
// Minimal failures: forged sender, >100 ms backlog, stop before getSources resolves.
// Measured standalone wall time on Windows: 1.87 s (Vitest 381 ms).
registerRecordingAudioIpc();
const active: RecordingAudioHost[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
  mocks.sources.mockReset();
  mocks.windows = 0;
});
afterEach(() => {
  active.forEach(host => host.stop());
  active.length = 0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function setup() {
  const host = new RecordingAudioHost({ system: true, microphone: false }, 7);
  active.push(host);
  const starting = host.start();
  const owner = host.window!.contents!;
  const event = { sender: owner, senderFrame: owner.mainFrame };
  return { host, starting, owner, event };
}

it('only accepts its registered top frame and returns bounded live PCM once', async () => {
  const { host, starting, owner, event } = setup();
  expect(mocks.handlers.get(RECORDING_AUDIO.REGISTER)!(event)).toEqual({ system: true, microphone: false });
  expect(() => mocks.handlers.get(RECORDING_AUDIO.REGISTER)!({ sender: { id: -1 } })).toThrow();
  mocks.handlers.get(RECORDING_AUDIO.STATE)!(event);
  await starting;
  const send = mocks.handlers.get(RECORDING_AUDIO.DATA)!;
  send({ sender: owner, senderFrame: {} }, new Uint8Array(8).fill(9));
  send({ sender: { id: owner.id, mainFrame: owner.mainFrame }, senderFrame: owner.mainFrame }, new Uint8Array(8).fill(9));
  expect(host.read()).toHaveLength(0);
  send(event, new Uint8Array(38400).fill(1));
  send(event, new Uint8Array(8).fill(2));
  const bytes = host.read();
  expect(bytes.length).toBe(38400);
  expect(bytes[0]).toBe(1);
  expect(Array.from(bytes.slice(-8))).toEqual(Array(8).fill(2));
  expect(host.read()).toHaveLength(0);
  host.stop();
  expect(() => host.read()).toThrow();
  expect(host.window!.dispose).toHaveBeenCalledOnce();
});

it.each(['malformed', 'stalled', 'denied'] as const)('revokes capture and reports %s audio instead of silently saving', async reason => {
  const { host, starting, event } = setup();
  if (reason === 'denied') {
    const rejected = expect(starting).rejects.toThrow('microphoneFailed');
    mocks.handlers.get(RECORDING_AUDIO.STATE)!(event, 'microphoneFailed');
    await rejected;
  } else {
    mocks.handlers.get(RECORDING_AUDIO.STATE)!(event);
    await starting;
    if (reason === 'malformed') mocks.handlers.get(RECORDING_AUDIO.DATA)!(event, new Uint8Array(7));
    else vi.advanceTimersByTime(3001);
    expect(() => host.read()).toThrow();
  }
  expect(host.window!.dispose).toHaveBeenCalledOnce();
});

it('grants only the selected display and refuses a pending request after cancellation', async () => {
  const { host, starting, owner, event } = setup();
  mocks.handlers.get(RECORDING_AUDIO.STATE)!(event);
  await starting;
  const request = vi.mocked(owner.session.setDisplayMediaRequestHandler).mock.calls[0][0]!;
  const callback = vi.fn();
  const args = { frame: owner.mainFrame, videoRequested: true, audioRequested: true } as any;
  mocks.sources.mockResolvedValueOnce([{ display_id: '8' }, { display_id: '7' }]);
  request(args, callback);
  await vi.advanceTimersByTimeAsync(0);
  expect(callback).toHaveBeenLastCalledWith({ video: { display_id: '7' }, audio: 'loopback' });
  let resolve!: (sources: any[]) => void;
  mocks.sources.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  request(args, callback);
  host.stop();
  resolve([{ display_id: '7' }]);
  await vi.advanceTimersByTimeAsync(0);
  expect(callback).toHaveBeenLastCalledWith({});
});

function fakePipewireChild() {
  const emitter = new EventEmitter();
  const child = Object.assign(emitter, {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => {
      emitter.emit('exit', null, 'SIGKILL');
      return true;
    }),
  });
  return child as unknown as ChildProcessWithoutNullStreams & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
}

function f32Bytes(values: number[]): Uint8Array {
  const buf = new ArrayBuffer(values.length * 4);
  const view = new DataView(buf);
  values.forEach((v, i) => view.setFloat32(i * 4, v, true));
  return new Uint8Array(buf);
}

function readF32(bytes: Uint8Array): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: number[] = [];
  for (let i = 0; i + 4 <= view.byteLength; i += 4) out.push(view.getFloat32(i, true));
  return out;
}

// Regression (Linux parity): Electron's setDisplayMediaRequestHandler loopback
// fails on Linux. System-only recording must capture PipeWire default sink PCM
// directly without opening a capture window; system+mic must mix PipeWire PCM
// with microphone-only captureWindow PCM cleanly. Tier: unit (fake pw-record).
it('captures Linux system audio via PipeWire without opening a capture window and fails closed when unavailable', async () => {
  const unavailable = new RecordingAudioHost(
    { system: true, microphone: false },
    7,
    { platform: 'linux', checkPipewire: async () => false },
  );
  active.push(unavailable);
  await expect(unavailable.start()).rejects.toThrow('systemAudioFailed');
  expect(mocks.windows).toBe(0);

  const child = fakePipewireChild();
  const host = new RecordingAudioHost(
    { system: true, microphone: false },
    7,
    { platform: 'linux', checkPipewire: async () => true, spawnPipewire: () => child },
  );
  active.push(host);
  const starting = host.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.windows).toBe(0);
  child.stdout.write(Buffer.from(f32Bytes([0.25, -0.25])));
  await starting;
  expect(readF32(host.read())).toEqual([0.25, -0.25]);

  vi.advanceTimersByTime(3001);
  expect(() => host.read()).toThrow();
  expect(child.kill).toHaveBeenCalledWith('SIGKILL');
});

it('mixes Linux PipeWire system audio with microphone-only capture window and limits peaks', async () => {
  const child = fakePipewireChild();
  const host = new RecordingAudioHost(
    { system: true, microphone: true },
    7,
    { platform: 'linux', checkPipewire: async () => true, spawnPipewire: () => child },
  );
  active.push(host);
  const starting = host.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.windows).toBe(1);
  const owner = host.window!.contents!;
  const event = { sender: owner, senderFrame: owner.mainFrame };
  // Capture window must NOT be granted system loopback on Linux — microphone only.
  expect(mocks.handlers.get(RECORDING_AUDIO.REGISTER)!(event)).toEqual({ system: false, microphone: true });
  expect(owner.session.setDisplayMediaRequestHandler).not.toHaveBeenCalled();

  mocks.handlers.get(RECORDING_AUDIO.STATE)!(event);
  child.stdout.write(Buffer.from(f32Bytes([0.2, 0.8])));
  await starting;

  mocks.handlers.get(RECORDING_AUDIO.DATA)!(event, f32Bytes([0.3, 0.8]));
  const mixed = readF32(host.read());
  expect(mixed).toHaveLength(2);
  expect(mixed[0]).toBeCloseTo(0.5, 4);
  expect(mixed[1]).toBeGreaterThan(0.89);
  expect(mixed[1]).toBeLessThanOrEqual(1);

  host.stop();
  expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  expect(host.window!.dispose).toHaveBeenCalledOnce();
});

function constantStereoChunk(ms: number, value: number): Uint8Array {
  const frames = Math.round(ms * 48);
  const buf = new ArrayBuffer(frames * 8);
  const view = new DataView(buf);
  for (let i = 0; i < frames * 2; i += 1) {
    view.setFloat32(i * 4, value, true);
  }
  return new Uint8Array(buf);
}

// Production entry: RecordingAudioHost.read() when Linux PipeWire system audio and
// microphone capture window run together.
// Basis: Windows/macOS mix both streams inside one 48 kHz WebAudio AudioContext on a shared
// real-time timeline; Linux mixes two independent sources in main and must align them by
// shared capture time so startup lag or stalls never leave fixed skew/echo or mix late audio
// into already-emitted solo spans.
// Gap: Previous head-of-queue mixing paired queue heads regardless of capture time, locking in
// permanent skew whenever one stream started late or flushed solo during a stall.
// Minimal failing input: PipeWire streaming 20 ms chunks from t=20..100ms while microphone
// starts at t=100ms (or stalls past the 25 ms holdback and delivers a late chunk).
// Tier: unit (< 100ms, fake timers + fake pw-record).
describe('Linux dual-stream shared capture-timeline alignment', () => {
  async function startLinuxDualHost() {
    const child = fakePipewireChild();
    const host = new RecordingAudioHost(
      { system: true, microphone: true },
      7,
      { platform: 'linux', checkPipewire: async () => true, spawnPipewire: () => child },
    );
    active.push(host);
    const starting = host.start();
    await vi.advanceTimersByTimeAsync(0);
    const owner = host.window!.contents!;
    const event = { sender: owner, senderFrame: owner.mainFrame };
    mocks.handlers.get(RECORDING_AUDIO.STATE)!(event);
    return { child, host, starting, event };
  }

  it('aligns a late-starting microphone to the shared timeline without permanent offset', async () => {
    const { child, host, starting, event } = await startLinuxDualHost();
    const sendMic = mocks.handlers.get(RECORDING_AUDIO.DATA)!;

    // PipeWire starts immediately at t=20ms..100ms with distinct marker levels per 20ms window.
    vi.advanceTimersByTime(20);
    child.stdout.write(Buffer.from(constantStereoChunk(20, 0.1))); // [0, 20ms)
    await starting;
    expect(host.read()).toHaveLength(0); // Held within 25ms jitter window waiting for mic.

    vi.advanceTimersByTime(20); // t=40ms
    child.stdout.write(Buffer.from(constantStereoChunk(20, 0.2))); // [20, 40ms)
    const flush1 = readF32(host.read()); // Emits [0, 15ms) solo PipeWire
    expect(flush1).toHaveLength(15 * 48 * 2);
    expect(flush1[0]).toBeCloseTo(0.1, 4);

    vi.advanceTimersByTime(20); // t=60ms
    child.stdout.write(Buffer.from(constantStereoChunk(20, 0.3))); // [40, 60ms)
    expect(readF32(host.read())).toHaveLength(20 * 48 * 2); // Emits [15, 35ms) solo

    vi.advanceTimersByTime(20); // t=80ms
    child.stdout.write(Buffer.from(constantStereoChunk(20, 0.4))); // [60, 80ms)
    expect(readF32(host.read())).toHaveLength(20 * 48 * 2); // Emits [35, 55ms) solo; retains [55, 80ms)

    // At t=100ms, PipeWire emits [80, 100ms)=0.5 and mic finally emits its first 20ms chunk=0.25.
    vi.advanceTimersByTime(20);
    child.stdout.write(Buffer.from(constantStereoChunk(20, 0.5)));
    sendMic(event, constantStereoChunk(20, 0.25));
    const alignedBytes = host.read();
    expect(alignedBytes.byteLength).toBeLessThanOrEqual(38400);
    expect(alignedBytes.byteLength % 8).toBe(0);
    const aligned = readF32(alignedBytes);
    // [55, 60ms) solo 0.3, [60, 80ms) solo 0.4, [80, 100ms) mixed 0.5 + 0.25 = 0.75.
    expect(aligned).toHaveLength(45 * 48 * 2);
    expect(aligned[0]).toBeCloseTo(0.3, 4);
    expect(aligned[5 * 48 * 2]).toBeCloseTo(0.4, 4);
    expect(aligned[25 * 48 * 2]).toBeCloseTo(0.75, 4);
    expect(aligned[aligned.length - 1]).toBeCloseTo(0.75, 4);

    // Next aligned window [100, 120ms) stays in lockstep with zero skew.
    vi.advanceTimersByTime(20);
    child.stdout.write(Buffer.from(constantStereoChunk(20, 0.6)));
    sendMic(event, constantStereoChunk(20, 0.25));
    const next = readF32(host.read());
    expect(next).toHaveLength(20 * 48 * 2);
    expect(next[0]).toBeCloseTo(0.85, 4);
    expect(next[next.length - 1]).toBeCloseTo(0.85, 4);
  });

  it('never mixes a late chunk into a time span that was already emitted solo', async () => {
    const { child, host, starting, event } = await startLinuxDualHost();
    const sendMic = mocks.handlers.get(RECORDING_AUDIO.DATA)!;

    // Initial aligned window [0, 20ms) emitted together.
    vi.advanceTimersByTime(20);
    child.stdout.write(Buffer.from(constantStereoChunk(20, 0.1)));
    sendMic(event, constantStereoChunk(20, 0.05));
    await starting;
    const init = readF32(host.read());
    expect(init).toHaveLength(20 * 48 * 2);
    expect(init[0]).toBeCloseTo(0.15, 4);

    // PipeWire advances [20, 60ms) while mic stalls; [20, 35ms) is emitted solo at t=60ms.
    vi.advanceTimersByTime(20); // t=40ms
    child.stdout.write(Buffer.from(constantStereoChunk(20, 0.2))); // [20, 40ms)
    expect(host.read()).toHaveLength(0);

    vi.advanceTimersByTime(20); // t=60ms
    child.stdout.write(Buffer.from(constantStereoChunk(20, 0.3))); // [40, 60ms)
    const solo = readF32(host.read());
    expect(solo).toHaveLength(15 * 48 * 2); // [20, 35ms) emitted solo -> emittedUntil=35ms
    expect(solo[0]).toBeCloseTo(0.2, 4);

    // At t=61ms, mic's delayed [20, 40ms) chunk (within 25ms drift of nextFrame=20ms) arrives.
    // Its [20, 35ms) prefix was already emitted solo and must be dropped, leaving only [35, 40ms).
    vi.advanceTimersByTime(1);
    sendMic(event, constantStereoChunk(20, 0.1));
    const tailOverlap = readF32(host.read());
    expect(tailOverlap).toHaveLength(5 * 48 * 2); // ONLY [35, 40ms), NOT 20ms!
    expect(tailOverlap[0]).toBeCloseTo(0.3, 4); // 0.2 + 0.1
    expect(tailOverlap[tailOverlap.length - 1]).toBeCloseTo(0.3, 4);

    // Mic's following [40, 60ms) chunk mixes cleanly with PipeWire's [40, 60ms)=0.3.
    vi.advanceTimersByTime(1);
    sendMic(event, constantStereoChunk(20, 0.15));
    const resumed = readF32(host.read());
    expect(resumed).toHaveLength(20 * 48 * 2);
    expect(resumed[0]).toBeCloseTo(0.45, 4); // 0.3 + 0.15
    expect(resumed[resumed.length - 1]).toBeCloseTo(0.45, 4);
  });

  it('re-anchors after a long stall and bounds read output to 100ms', async () => {
    const { child, host, starting, event } = await startLinuxDualHost();
    const sendMic = mocks.handlers.get(RECORDING_AUDIO.DATA)!;

    // Initial aligned [0, 20ms).
    vi.advanceTimersByTime(20);
    child.stdout.write(Buffer.from(constantStereoChunk(20, 0.1)));
    sendMic(event, constantStereoChunk(20, 0.1));
    await starting;
    expect(readF32(host.read())).toHaveLength(20 * 48 * 2);

    // Mic stalls for 80ms while PipeWire keeps running [20, 100ms).
    for (const level of [0.2, 0.3, 0.4, 0.5]) {
      vi.advanceTimersByTime(20);
      child.stdout.write(Buffer.from(constantStereoChunk(20, level)));
      const out = host.read();
      expect(out.byteLength).toBeLessThanOrEqual(38400);
      expect(out.byteLength % 8).toBe(0);
    }

    // At t=120ms, both streams deliver live [100, 120ms).
    vi.advanceTimersByTime(20);
    child.stdout.write(Buffer.from(constantStereoChunk(20, 0.6)));
    sendMic(event, constantStereoChunk(20, 0.15));
    const recoveredBytes = host.read();
    expect(recoveredBytes.byteLength).toBeLessThanOrEqual(38400);
    const recovered = readF32(recoveredBytes);
    // [75, 80ms)=0.4 solo, [80, 100ms)=0.5 solo, [100, 120ms)=0.6+0.15=0.75 mixed.
    expect(recovered).toHaveLength(45 * 48 * 2);
    expect(recovered[0]).toBeCloseTo(0.4, 4);
    expect(recovered[5 * 48 * 2]).toBeCloseTo(0.5, 4);
    expect(recovered[25 * 48 * 2]).toBeCloseTo(0.75, 4);
    expect(recovered[recovered.length - 1]).toBeCloseTo(0.75, 4);
  });

  it('aligns phase-shifted packet boundaries and drops chunks entirely behind the emitted cursor', async () => {
    const { child, host, starting, event } = await startLinuxDualHost();
    const sendMic = mocks.handlers.get(RECORDING_AUDIO.DATA)!;

    // PipeWire delivers [0, 20ms)=0.1 at t=20ms; mic delivers [5, 25ms)=0.2 at t=25ms.
    vi.advanceTimersByTime(20);
    child.stdout.write(Buffer.from(constantStereoChunk(20, 0.1)));
    await starting;
    expect(host.read()).toHaveLength(0);

    vi.advanceTimersByTime(5); // t=25ms
    sendMic(event, constantStereoChunk(20, 0.2));
    const first = readF32(host.read());
    // Emits [0, 20ms): [0, 5ms)=0.1 solo, [5, 20ms)=0.3 mixed; mic retains [20, 25ms)=0.2.
    expect(first).toHaveLength(20 * 48 * 2);
    expect(first[0]).toBeCloseTo(0.1, 4);
    expect(first[5 * 48 * 2]).toBeCloseTo(0.3, 4);

    // PipeWire delivers [20, 40ms)=0.4 at t=40ms -> mixes [20, 25ms) as 0.4 + 0.2 = 0.6.
    vi.advanceTimersByTime(15); // t=40ms
    child.stdout.write(Buffer.from(constantStereoChunk(20, 0.4)));
    const overlap = readF32(host.read());
    expect(overlap).toHaveLength(5 * 48 * 2);
    expect(overlap[0]).toBeCloseTo(0.6, 4);

    // PipeWire advances [40, 60ms)=0.5 at t=60ms while mic stalls; [25, 35ms) flushes solo -> emittedUntil=35ms.
    vi.advanceTimersByTime(20); // t=60ms
    child.stdout.write(Buffer.from(constantStereoChunk(20, 0.5)));
    const flushed = readF32(host.read());
    expect(flushed).toHaveLength(10 * 48 * 2); // [25, 35ms)=0.4 solo
    expect(flushed[0]).toBeCloseTo(0.4, 4);

    // At t=59..60ms, a stale 10ms mic chunk for [25, 35ms) (within 25ms drift of nextFrame=25ms)
    // lands completely <= emittedUntil=35ms and must be discarded without touching [35, 60ms).
    sendMic(event, constantStereoChunk(10, 0.7));
    expect(host.read()).toHaveLength(0);

    // Mic's following 25ms chunk [35, 60ms)=0.1 mixes cleanly onto [35, 40ms)=0.4 and [40, 60ms)=0.5.
    sendMic(event, constantStereoChunk(25, 0.1));
    const afterDrop = readF32(host.read());
    expect(afterDrop).toHaveLength(25 * 48 * 2);
    expect(afterDrop[0]).toBeCloseTo(0.5, 4); // 0.4 + 0.1 on [35, 40ms)
    expect(afterDrop[5 * 48 * 2]).toBeCloseTo(0.6, 4); // 0.5 + 0.1 on [40, 60ms)
  });
});

describe('pw-record stdout PCM arguments', () => {
  it.each([
    ['PipeWire 1.0 (Ubuntu 24.04) without --raw', '  -h, --help   Show this help\n  -f, --format  Sample format\n', []],
    ['newer PipeWire with --raw', '  -h, --help   Show this help\n  -a, --raw     RAW mode\n', ['--raw']],
  ])('chooses arguments for %s, probing once', async (_name, help, expected) => {
    resetPwRecordRawArgsForTesting();
    const probe = vi.fn(async () => help);
    expect(await pwRecordRawArgs(probe)).toEqual(expected);
    expect(await pwRecordRawArgs(probe)).toEqual(expected);
    expect(probe).toHaveBeenCalledOnce();
  });

  it('keeps --raw when the help probe fails', async () => {
    resetPwRecordRawArgsForTesting();
    expect(await pwRecordRawArgs(async () => { throw new Error('timeout'); })).toEqual(['--raw']);
    resetPwRecordRawArgsForTesting();
  });
});
