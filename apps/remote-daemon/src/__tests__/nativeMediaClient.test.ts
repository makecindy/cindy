import { ChildProcess, spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { NativeMediaClient } from '../media/nativeMediaClient.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: vi.fn(),
}));

it('reports only numeric video counters from the current running child and never starts a probe process', async () => {
  const child = Object.assign(new ChildProcess(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, pid: 9876, kill: vi.fn(),
  });
  const client = new NativeMediaClient({ binaryPath: process.execPath });
  const emit = (message: object) => child.stdout.write(JSON.stringify(message) + '\n');
  const sample = { stream: '5ba54cc0-317a-4896-bc91-b67e7d4282e7', pid: 9876, hd60: true, directUhdFrames: 600, otherFrames: 0 };
  const replies = [{ ...sample, extra: 'ignored' }, { ...sample, pid: 12 }, { ...sample, otherFrames: -1 }, null];
  const seen: string[] = [];
  child.stdin.on('data', (chunk: Buffer) => {
    const command = JSON.parse(chunk.toString());
    seen.push(command.op, command.lease);
    emit({ type: 'reply', id: command.id, ok: true, value: replies.shift() });
  });
  try {
    await expect(client.videoStats('live')).resolves.toBeNull();
    vi.mocked(spawn).mockReturnValue(child);
    const ready = client.ensureStarted();
    emit({ type: 'ready' });
    await ready;
    await expect(client.videoStats('live')).resolves.toEqual(sample);
    for (let i = 0; i < 3; i++) await expect(client.videoStats('live')).resolves.toBeNull();
    expect(seen).toEqual(Array(4).fill(['video-stats', 'live']).flat());
  } finally {
    client.dispose();
  }
});

it('requires a positive native stop reply and checks the attempt immediately before sending', async () => {
  const child = Object.assign(new ChildProcess(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValue(child);
  const client = new NativeMediaClient({ binaryPath: process.execPath });
  const emit = (message: object) => child.stdout.write(JSON.stringify(message) + '\n');
  const commands: string[] = [];
  child.stdin.on('data', (chunk: Buffer) => {
    const command = JSON.parse(chunk.toString());
    commands.push(command.op, command.lease);
    emit({ type: 'reply', id: command.id, ok: true, value: commands.length === 4 });
  });
  try {
    const ready = client.ensureStarted();
    emit({ type: 'ready' });
    await ready;
    await expect(client.retire('stale', () => { throw new Error('obsolete'); })).rejects.toThrow('obsolete');
    expect(commands).toEqual([]);
    await expect(client.retire('live', vi.fn())).rejects.toThrow('DESKTOP_VIDEO_STOPPED');
    await expect(client.retire('live', vi.fn())).resolves.toBeUndefined();
    expect(commands).toEqual(['stop', 'live', 'stop', 'live']);
  } finally {
    client.dispose();
  }
});

it('keeps fast pointer sequence numbers separate from reliable input', async () => {
  const child = Object.assign(new ChildProcess(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValue(child);
  const onInput = vi.fn();
  const client = new NativeMediaClient({ binaryPath: process.execPath, callbacks: { onInput } });
  const emit = (message: object) => child.stdout.write(JSON.stringify(message) + '\n');
  try {
    const ready = client.ensureStarted();
    emit({ type: 'ready' });
    await ready;
    const move = [{ kind: 'move', x: 0.2, y: 0.5 }];
    const release = [{ kind: 'release' }];
    emit({ type: 'pointer-move', lease: 'lease', sequence: 700, events: move });
    emit({ type: 'input', lease: 'lease', sequence: 2, events: release, unordered: true });
    expect(onInput.mock.calls).toEqual([
      ['lease', 700, move, true],
      ['lease', 2, release, false],
    ]);
  } finally {
    client.dispose();
  }
});

it('sends control commands behind at most one external video update and never replays dropped frames', async () => {
  const child = Object.assign(new ChildProcess(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValue(child);

  const commands: Array<{ op: string; id?: string; jpegBase64?: string }> = [];
  child.stdin.on('data', (chunk: Buffer) => commands.push(JSON.parse(chunk.toString())));
  const emit = (message: object) => child.stdout.write(JSON.stringify(message) + '\n');
  const reply = (id: string | undefined, value: unknown) => emit({ type: 'reply', id, ok: true, value });
  const client = new NativeMediaClient({ binaryPath: process.execPath });
  try {
    const ready = client.ensureStarted();
    emit({ type: 'ready' });
    await ready;

    client.pushJpegFrame('lease', 'first');
    for (const frame of ['stale-1', 'stale-2']) {
      client.pushJpegFrame('lease', frame);
    }
    client.updateCursor('lease', { x: 0.1 });
    const hidden = client.setViewerHidden('lease', true);
    void hidden.catch(() => {});
    await Promise.resolve();
    expect(commands.map(({ op }) => op)).toEqual(['frame-jpeg', 'ping', 'viewer-hidden']);

    reply(commands[1]?.id, 'pong');
    reply(commands[2]?.id, true);
    await expect(hidden).resolves.toBe(true);
    client.pushJpegFrame('lease', 'latest');
    expect(commands.filter(({ op }) => op === 'frame-jpeg').map(({ jpegBase64 }) => jpegBase64))
      .toEqual(['first', 'latest']);
  } finally {
    client.dispose();
  }
});

it('does not send an offer canceled while the native child starts', async () => {
  const child = Object.assign(new ChildProcess(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValue(child);
  const onCommand = vi.fn();
  child.stdin.on('data', onCommand);
  const client = new NativeMediaClient({ binaryPath: process.execPath });
  try {
    let current = true;
    const offer = client.offer({ lease: 'lease', sdp: 'v=0' }, () => {
      if (!current) throw new Error('DESKTOP_LEASE_EXPIRED');
    });
    current = false;
    child.stdout.write('{"type":"ready"}\n');
    await expect(offer).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    expect(onCommand).not.toHaveBeenCalled();
  } finally {
    client.dispose();
  }
});

it('ignores late exit of a timed-out startup child and signals video drain to listeners', async () => {
  vi.useFakeTimers();
  const makeChild = () => Object.assign(new ChildProcess(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn(),
  });
  const child1 = makeChild();
  const child2 = makeChild();
  vi.mocked(spawn).mockReset();
  vi.mocked(spawn).mockReturnValueOnce(child1).mockReturnValueOnce(child2);

  const onExit = vi.fn();
  const client = new NativeMediaClient({ binaryPath: process.execPath, callbacks: { onExit } });
  const commands2: Array<{ op: string; id?: string }> = [];
  child2.stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().split('\n').filter(Boolean)) {
      commands2.push(JSON.parse(line));
    }
  });
  try {
    const firstStart = client.ensureStarted();
    const caught = firstStart.catch((err) => err);
    await vi.advanceTimersByTimeAsync(8_001);
    expect(await caught).toBeInstanceOf(Error);
    expect(child1.kill).toHaveBeenCalledWith('SIGTERM');

    const secondStart = client.ensureStarted();
    child2.stdout.write('{"type":"ready"}\n');
    await secondStart;

    child1.emit('exit', 1, 'SIGTERM');
    expect(onExit).not.toHaveBeenCalled();
    expect(client.isRunning).toBe(true);
    expect(client.canAcceptVideoUpdate()).toBe(true);

    let drained = 0;
    const offDrain = client.onVideoDrain(() => { drained += 1; });
    expect(client.pushJpegFrame('lease-1', 'abc')).toBe(true);
    expect(client.canAcceptVideoUpdate()).toBe(false);
    const pingCmd = commands2.find((c) => c.op === 'ping');
    expect(pingCmd?.id).toBeTruthy();

    child2.stdout.write(JSON.stringify({ type: 'reply', id: pingCmd!.id, ok: true, value: 'pong' }) + '\n');
    await vi.advanceTimersByTimeAsync(0);
    expect(drained).toBe(1);
    expect(client.canAcceptVideoUpdate()).toBe(true);
    offDrain();

    await vi.advanceTimersByTimeAsync(3_001);
    expect(child1.kill).not.toHaveBeenCalledWith('SIGKILL');

    client.dispose();
    expect(child2.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(3_001);
    expect(child2.kill).toHaveBeenCalledWith('SIGKILL');
  } finally {
    client.dispose();
    vi.useRealTimers();
  }
});

it('clears the SIGKILL escalation timer when a terminated child emits error without exit', async () => {
  vi.useFakeTimers();
  const child = Object.assign(new ChildProcess(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn(),
  });
  vi.mocked(spawn).mockReset();
  vi.mocked(spawn).mockReturnValueOnce(child);

  const client = new NativeMediaClient({ binaryPath: process.execPath });
  try {
    const start = client.ensureStarted();
    child.stdout.write('{"type":"ready"}\n');
    await start;

    client.dispose();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
    await vi.advanceTimersByTimeAsync(3_001);
    expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');
  } finally {
    client.dispose();
    vi.useRealTimers();
  }
});
