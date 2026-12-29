import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import type { RemoteDesktopLease } from '@cindy/device-link';
import { createDefaultPlatformAdapter } from '../platform/defaultAdapter.js';
import { RemoteDesktopService } from '../remoteDesktopService.js';

const native = vi.hoisted(() => ({ exec: vi.fn(), spawn: vi.fn() }));
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: native.exec,
  spawn: native.spawn,
}));
afterEach(() => vi.resetAllMocks());

function fixture(onInput?: () => void, logsDir?: string, platform: 'win32' | 'darwin' = 'win32') {
  const display = { id: 'left', name: 'Left', x: -1920, y: 100, width: 1920, height: 1080 };
  const adapter = createDefaultPlatformAdapter({
    platform,
    inputBinaryPath: process.execPath,
    probeDisplaysOverride: async () => [display],
    onInput,
    logsDir,
  });
  return new RemoteDesktopService({
    adapter: {
      ...adapter,
      clipboard: undefined,
      displayModesAvailable: undefined,
      viewerDisplayAvailable: undefined,
      systemAudioAvailable: undefined,
      hostMute: { available: async () => true, set: async () => {} },
    },
    getSettings: () => ({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] }),
  });
}

it('omits editableClick for an old native helper and injected test input', async () => {
  const end = vi.fn();
  native.exec.mockImplementation((_file, _args, _options, done) => {
    done(null, 'ready\n');
    return { stdin: { end } };
  });
  for (const handler of [undefined, vi.fn()]) {
    const service = fixture(handler);
    try {
      expect(await service.handleRequest('phone', { op: 'capabilities' })).not.toHaveProperty('editableClick');
    } finally {
      service.dispose();
    }
  }
  expect(end).toHaveBeenCalledTimes(1);
});

function acknowledge(writes: string[], normalDesktop: () => boolean) {
  native.spawn.mockImplementation(() => {
    const stdout = new PassThrough();
    const stdin = new Writable({
      write(line, _encoding, done) {
        writes.push(line.toString());
        stdout.write(normalDesktop() ? 'ok normal-desktop\n' : 'ok\n');
        done();
      },
    });
    stdout.write('ready\n');
    return Object.assign(new EventEmitter(), { stdout, stdin, stderr: new PassThrough() });
  });
}

it('keeps the Mac keyboard manual for an old helper or an injected input handler', async () => {
  native.exec.mockImplementation((_file, _args, _options, done) => {
    done(null, { stdout: 'ready\n' });
    return { stdin: { end: vi.fn() } };
  });
  for (const onInput of [undefined, vi.fn()]) {
    const service = fixture(onInput, undefined, 'darwin');
    try {
      const caps = await service.handleRequest('phone', { op: 'capabilities' });
      expect(caps).toMatchObject({ canControl: true });
      expect(caps).not.toHaveProperty('editableClick');
    } finally {
      service.dispose();
    }
  }
  expect(native.exec.mock.calls.filter(call => call[1][0] === '--editable-check')).toHaveLength(1);
});

it('checks the acknowledged Mac click at its actual screen point only once', async () => {
  const writes: string[] = [];
  acknowledge(writes, () => false);
  const end = vi.fn();
  native.exec.mockImplementation((_file, args, _options, done) => {
    const stdout = args[0] === '--editable-check' ? 'editable-v1' : args[0] === '--editable-at' ? 'editable' : 'ready';
    done(null, { stdout });
    return { stdin: { end } };
  });
  const service = fixture(undefined, undefined, 'darwin');
  try {
    expect(await service.handleRequest('phone', { op: 'capabilities' })).toMatchObject({ editableClick: true });
    const { lease } = await service.handleRequest('phone', {
      op: 'start', displayId: 'left', control: true, lockOnExit: false,
    }) as RemoteDesktopLease;
    const events = [true, false].map((down) => ({ kind: 'button', button: 0, down, x: 0.5, y: 0.5 }));
    const click = (sequence: number, batch = events) =>
      service.handleRequest('phone', { op: 'input', lease, sequence, events: batch });
    const query = (sequence: number) => service.handleRequest('phone', { op: 'editableClick', lease, sequence });
    await click(1, [events[0]]);
    await click(2, [events[1]]);
    expect(await query(1)).toEqual({ editable: false });
    expect(await query(2)).toEqual({ editable: true });
    expect(await query(2)).toEqual({ editable: false });
    await click(3, [events[1]]);
    expect(await query(3)).toEqual({ editable: false });
    expect(native.spawn.mock.calls[0][1]).toEqual([]);
    expect(JSON.parse(writes[1])[0]).toMatchObject({ x: -960, y: 640 });
    expect(native.exec.mock.calls.map(call => call[1]).filter(args => args[0] === '--editable-at'))
      .toEqual([['--editable-at', '-960', '640']]);
    expect(end).not.toHaveBeenCalled();
  } finally {
    service.dispose();
  }
});

it('logs only controlled query failures to the standby log and keeps serving input', async () => {
  const logs = await fs.mkdtemp(path.join(os.tmpdir(), 'editable-query-'));
  acknowledge([], () => true);
  const replies = ['other', 'exit', 'exit', 'synthetic-private', 'editable'];
  native.exec.mockImplementation((_file, args, _options, done) => {
    const reply = args[0] === '--editable-check' ? 'editable-v1' : replies.shift();
    const error = reply === 'exit' ? Object.assign(new Error('synthetic-private'), { code: 9 }) : null;
    done(error, reply);
    return { stdin: { end: vi.fn() } };
  });
  const service = fixture(undefined, logs);
  try {
    await service.handleRequest('phone', { op: 'capabilities' });
    const { lease } = await service.handleRequest('phone', {
      op: 'start', displayId: 'left', control: true, lockOnExit: false,
    }) as RemoteDesktopLease;
    const events = [true, false].map((down) => ({ kind: 'button', button: 0, down, x: 0.5, y: 0.5 }));
    for (let sequence = 1; sequence <= 5; sequence++) {
      await service.handleRequest('phone', { op: 'input', lease, sequence, events });
      expect(await service.handleRequest('phone', { op: 'editableClick', lease, sequence }))
        .toEqual({ editable: sequence === 5 });
    }
    await vi.waitFor(async () => {
      const text = await fs.readFile(path.join(logs, 'editable-click.log'), 'utf8');
      expect(text.trim().split('\n').map((line) => JSON.parse(line))).toEqual([
        { level: 'warn', operation: 'editableClick', stage: 'query', code: 'UNEXPECTED_EXIT' },
        { level: 'warn', operation: 'editableClick', stage: 'reply', code: 'INVALID_REPLY' },
      ]);
    });
  } finally {
    service.dispose();
    await fs.rm(logs, { recursive: true, force: true });
  }
});

it('uses acknowledged pixels from the native bridge and rejects stale or replayed queries', async () => {
  const writes: string[] = [];
  let normalDesktop = true;
  acknowledge(writes, () => normalDesktop);
  native.exec.mockImplementation((_file, args, _options, done) => {
    done(null, args[0] === '--editable-check' ? 'editable-v1\n' : 'editable\n');
    return { stdin: { end: vi.fn() } };
  });
  const service = fixture();
  try {
    expect(await service.handleRequest('phone', { op: 'capabilities' })).toMatchObject({ editableClick: true, hostMute: true });
    const { lease } = await service.handleRequest('phone', {
      op: 'start', displayId: 'left', control: true, lockOnExit: false,
    }) as RemoteDesktopLease;
    const events = [true, false].map((down) => ({ kind: 'button', button: 0, down, x: 0.5, y: 0.5 }));
    await service.handleRequest('phone', { op: 'input', lease, sequence: 2, events });
    const query = { op: 'editableClick', lease, sequence: 2 };
    expect(await service.handleRequest('phone', { ...query, sequence: 1 })).toEqual({ editable: false });
    expect(await service.handleRequest('phone', query)).toEqual({ editable: true });
    expect(JSON.parse(writes[0])).toEqual(events.map((event) => ({ ...event, x: -960, y: 640 })));
    expect(native.exec.mock.calls[1][1]).toEqual(['--editable-at', '-960', '640']);
    expect(await service.handleRequest('phone', query)).toEqual({ editable: false });
    expect(native.exec).toHaveBeenCalledTimes(2);
    expect(native.spawn.mock.calls[0][1]).toEqual(['--editable-input']);

    const send = (sequence: number, batch = events) =>
      service.handleRequest('phone', { op: 'input', lease, sequence, events: batch });
    const read = (sequence: number) => service.handleRequest('phone', { ...query, sequence });
    normalDesktop = false;
    expect(await send(3)).toEqual({ ok: true });
    expect(await read(3)).toEqual({ editable: false });
    await send(4, [events[0]]);
    normalDesktop = true;
    await send(5, [events[1]]);
    expect(await read(5)).toEqual({ editable: false });
    expect(native.exec).toHaveBeenCalledTimes(2);
    await send(6);
    expect(await read(6)).toEqual({ editable: true });
    expect(await read(6)).toEqual({ editable: false });
    expect(native.exec).toHaveBeenCalledTimes(3);
  } finally {
    service.dispose();
  }
});

it('checks a new tap while an earlier editable query is still in flight', async () => {
  acknowledge([], () => true);
  const pending: Array<{ finish: (reply: string) => void }> = [];
  native.exec.mockImplementation((_file, args, _options, done) => {
    if (args[0] === '--editable-at') pending.push({ finish: (reply) => done(null, reply) });
    else done(null, args[0] === '--editable-check' ? 'editable-v1' : 'ready\n');
    return { stdin: { end: vi.fn() } };
  });
  const service = fixture();
  try {
    await service.handleRequest('phone', { op: 'capabilities' });
    const { lease } = await service.handleRequest('phone', {
      op: 'start', displayId: 'left', control: true, lockOnExit: false,
    }) as RemoteDesktopLease;
    const events = (x: number) => [true, false].map((down) => ({
      kind: 'button', button: 0, down, x, y: 0.5,
    }));
    await service.handleRequest('phone', { op: 'input', lease, sequence: 1, events: events(0.4) });
    const first = service.handleRequest('phone', { op: 'editableClick', lease, sequence: 1 });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    await service.handleRequest('phone', { op: 'input', lease, sequence: 2, events: events(0.6) });
    const second = service.handleRequest('phone', { op: 'editableClick', lease, sequence: 2 });
    void first.catch(() => {});
    void second.catch(() => {});
    let secondResult: unknown;
    void second.then((result) => { secondResult = result; });
    await vi.waitFor(() => {
      if (pending.length < 2 && secondResult === undefined) throw new Error('waiting');
    });
    if (pending.length < 2) pending[0].finish('editable');
    expect(pending).toHaveLength(2);
    pending[1].finish('editable');
    pending[0].finish('editable');
    expect(await first).toEqual({ editable: false });
    expect(await second).toEqual({ editable: true });
  } finally {
    service.dispose();
  }
});
