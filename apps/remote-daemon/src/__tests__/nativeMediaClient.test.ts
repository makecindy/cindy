import { ChildProcess, spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { NativeMediaClient } from '../media/nativeMediaClient.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: vi.fn(),
}));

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
