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
