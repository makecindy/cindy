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

function fixture(onInput?: () => void, logsDir?: string) {
  const display = { id: 'left', name: 'Left', x: -1920, y: 100, width: 1920, height: 1080 };
  const adapter = createDefaultPlatformAdapter({
    platform: 'win32',
    inputBinaryPath: process.execPath,
    probeDisplaysOverride: async () => [display],
    onInput,
    logsDir,
  });
  return new RemoteDesktopService({
    adapter: { ...adapter, clipboard: undefined, hostMute: { available: async () => true, set: async () => {} } },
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
