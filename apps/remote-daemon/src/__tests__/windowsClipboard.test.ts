import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLIPBOARD_CHUNK_CHARS, CLIPBOARD_MAX_CHARS, type DesktopInput } from '@cindy/device-link';
import { createStandbyClipboard, exchange } from '../platform/standbyClipboard.js';
import { createWindowsDiagnosticLog } from '../platform/windowsDiagnostics.js';
import { RemoteDesktopService } from '../remoteDesktopService.js';

const services: RemoteDesktopService[] = [];
afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
});

const createWindowsClipboard = createStandbyClipboard.bind(null, 'win32');

async function fixture(control = true, supported = true, platform: 'win32' | 'darwin' = 'win32') {
  const revokedControllers: string[] = [];
  const input = vi.fn(async (_events: DesktopInput[]) => true);
  const counter = { read: vi.fn(async () => '42'), stop: vi.fn() };
  const transfer = vi.fn<NonNullable<Parameters<typeof createWindowsClipboard>[2]>>(async (_, request) =>
    JSON.stringify(request.content ? { version: '42' } : { text: 'selected' }),
  );
  const clipboard = createStandbyClipboard(platform, 'fixture', input, transfer, counter, async () => supported);
  const service = new RemoteDesktopService({
    adapter: {
      platform,
      listDisplays: async () => [{ id: 'win', name: 'fixture', width: 320, height: 240 }],
      canControl: async () => true,
      clipboard,
    },
    getSettings: () => ({
      remoteControlEnabled: true,
      remoteDesktopEnabled: true,
      revokedControllers,
    }),
  });
  services.push(service);
  const caps = await service.handleRequest('viewer', { op: 'capabilities' });
  const { lease } = (await service.handleRequest('viewer', {
    op: 'start',
    displayId: 'win',
    control,
    lockOnExit: false,
  })) as { lease: string };
  const send = (op: string, options = {}, peer = 'viewer') =>
    service.handleRequest(peer, { op, lease, ...options });
  const sync = (enabled = true) => send('clipboardSync', { enabled });
  const content = (action: string, options = {}) => send('clipboardContent', { action, ...options });
  return {
    caps,
    input,
    counter,
    transfer,
    send,
    sync,
    content,
    revokedControllers,
  };
}

describe('Mac standby clipboard', () => {
  it('preserves empty, unsupported and unavailable snapshots for the sync engine', async () => {
    const h = await fixture(true, true, 'darwin');
    await h.sync();
    for (const error of ['CLIPBOARD_EMPTY', 'CLIPBOARD_UNSUPPORTED', 'DESKTOP_CLIPBOARD_UNAVAILABLE']) {
      h.transfer.mockResolvedValueOnce(JSON.stringify({ error }));
      await expect(h.content('copy', { sync: true, inline: true, version: '42' })).rejects.toThrow(error);
    }
    expect(h.input).not.toHaveBeenCalled();
  });

  it.each([
    [{ text: 'test 中文' }, 'test 中文'],
    [{ url: 'https://example.org/path?a=1' }, 'https://example.org/path?a=1'],
    [{ text: 'label', url: 'https://example.org/' }, 'label'],
  ] as const)('syncs without keystrokes and pastes once after a verified manual write: %#', async (content, text) => {
    const h = await fixture(true, true, 'darwin');
    expect(h.caps).toMatchObject({ clipboardContent: true, clipboardText: true });
    expect(h.caps).toMatchObject({ clipboardSync: true, clipboardInline: true });
    const data = JSON.stringify(content);
    await expect(h.content('paste', { data, version: '41', sync: true })).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
    await h.sync();
    await expect(h.content('paste', { data, version: '41', sync: true })).resolves.toEqual({ version: '42' });
    expect(h.transfer).toHaveBeenCalledOnce();
    expect(h.transfer.mock.calls[0][1].version).toBe('41');
    expect(h.transfer.mock.calls[0][1].content).toEqual({ text });
    h.transfer.mockClear();
    expect(h.input).not.toHaveBeenCalled();
    const { id } = await h.content('begin', { length: data.length }) as { id: string };
    await h.content('write', { id, offset: 0, data });
    await h.content('commit', { id });
    expect(h.input.mock.calls).toEqual([
      [[{ kind: 'release' }]],
      [[{ kind: 'release' }, { kind: 'key', code: 'MetaLeft', down: true },
        { kind: 'key', code: 'KeyV', down: true }, { kind: 'key', code: 'KeyV', down: false },
        { kind: 'key', code: 'MetaLeft', down: false }]],
    ]);
    expect(h.transfer).toHaveBeenCalledOnce();
    expect(h.transfer.mock.calls[0][1].content).toEqual({ text });
  });

  it('does not advertise or forward clear operations to the Mac text helper', async () => {
    const h = await fixture(true, true, 'darwin');
    expect(h.caps).not.toHaveProperty('clipboardClear');
    expect(h.caps).not.toHaveProperty('clipboardEmptyIsCleared');
    await h.sync();
    await expect(h.content('clear', { sync: true, version: '41' })).rejects.toThrow('CLIPBOARD_UNSUPPORTED');
    expect(h.transfer).not.toHaveBeenCalled();
    expect(h.input).not.toHaveBeenCalled();
  });

  it('does not send file links or non-text entries to the Mac text helper', async () => {
    const h = await fixture(true, true, 'darwin');
    await h.sync();
    for (const content of [{ url: 'file:///fixture' }, { html: '<b>fixture</b>' }]) {
      await expect(h.content('paste', { data: JSON.stringify(content), version: '41', sync: true }))
        .rejects.toThrow('CLIPBOARD_UNSUPPORTED');
    }
    expect(h.transfer).not.toHaveBeenCalled();
    expect(h.input).not.toHaveBeenCalled();
  });

  it('does not paste stale data or advertise a missing Mac helper', async () => {
    const old = await fixture(true, false, 'darwin');
    expect(old.caps).not.toHaveProperty('clipboardSync');
    const h = await fixture(true, true, 'darwin');
    h.counter.read.mockResolvedValueOnce('43');
    await expect(h.send('clipboard', { action: 'paste', text: 'test' })).rejects.toThrow('DESKTOP_CLIPBOARD_CHANGED');
    expect(h.input.mock.calls).toEqual([[[{ kind: 'release' }]]]);
  });
});

describe('Windows standby clipboard', () => {
  it('keeps the old helper unavailable and never sends content to it', async () => {
    const h = await fixture(true, false);
    expect(h.caps).not.toHaveProperty('clipboardSync');
    await expect(h.sync()).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
    await expect(h.send('clipboard', { action: 'copy' })).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
    expect(h.transfer).not.toHaveBeenCalled();
  });

  it('requires the controlling peer and current lease, stops polling on release', async () => {
    const h = await fixture(false);
    expect(h.caps).toMatchObject({
      clipboardText: true,
      clipboardContent: true,
      clipboardSync: true,
      clipboardInline: true,
    });
    await expect(h.sync()).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
    await expect(h.content('copy')).rejects.toThrow('DESKTOP_VIEW_ONLY');
    await h.send('control', { enabled: true });
    await expect(h.content('copy', { sync: true })).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
    await h.sync();
    await expect(h.send('clipboardVersion', {}, 'stranger')).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    await expect(h.send('clipboardVersion')).resolves.toEqual({
      version: '42',
    });
    await h.send('control', { enabled: false });
    expect(h.counter.stop).toHaveBeenCalled();
    await expect(h.send('clipboardVersion')).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
    expect(h.counter.read).toHaveBeenCalledTimes(1);
    expect(h.transfer).not.toHaveBeenCalled();
  });

  it('copies selected text and sends Ctrl+V only for a confirmed manual paste', async () => {
    const h = await fixture();
    await expect(h.send('clipboard', { action: 'copy' })).resolves.toEqual({
      text: 'selected',
    });
    expect(h.transfer.mock.calls[0][1]).toMatchObject({
      textOnly: true,
      selection: true,
    });
    await h.send('clipboard', { action: 'paste', text: 'manual' });
    expect(h.input.mock.calls.at(-1)?.[0]).toEqual([
      { kind: 'release' },
      { kind: 'key', code: 'ControlLeft', down: true },
      { kind: 'key', code: 'KeyV', down: true },
      { kind: 'key', code: 'KeyV', down: false },
      { kind: 'key', code: 'ControlLeft', down: false },
    ]);
    h.counter.read.mockResolvedValueOnce('43');
    await expect(h.send('clipboard', { action: 'paste', text: 'stale' })).rejects.toThrow(
      'DESKTOP_CLIPBOARD_CHANGED',
    );
    expect(h.input.mock.calls.at(-1)?.[0]).toEqual([{ kind: 'release' }]);
    h.transfer.mockResolvedValueOnce('{"error":"DESKTOP_CLIPBOARD_COPY_FAILED"}');
    await expect(h.send('clipboard', { action: 'copy' })).rejects.toThrow('DESKTOP_CLIPBOARD_COPY_FAILED');
  });

  it('asks the helper to hide concealed content from sync but not from a manual copy', async () => {
    const h = await fixture();
    await h.sync();
    await h.content('copy', { sync: true, inline: true, version: '41' });
    expect(h.transfer.mock.calls[0][1]).toMatchObject({ sync: true });
    await h.content('copy');
    expect(h.transfer.mock.calls[1][1]).not.toHaveProperty('sync');
  });

  it('clears a synced copy without typing into the computer', async () => {
    const h = await fixture();
    expect(h.caps).toMatchObject({ clipboardClear: true, clipboardEmptyIsCleared: true });
    await expect(h.content('clear', { sync: true, version: '41' })).rejects.toThrow(
      'DESKTOP_CLIPBOARD_UNAVAILABLE',
    );
    await h.sync();
    h.transfer.mockResolvedValueOnce('{"version":"42"}');
    await expect(h.content('clear', { sync: true, version: '41' })).resolves.toEqual({
      version: '42',
    });
    expect(h.transfer.mock.calls[0][1]).toMatchObject({ clear: true, version: '41' });
    expect(h.input).not.toHaveBeenCalled();
  });

  it('uses versioned inline copies and writes without selection or injected input', async () => {
    const h = await fixture();
    await h.sync();
    const sync = { sync: true, inline: true, version: '41' };
    const data = JSON.stringify({
      text: 'fixture',
      html: '<b>fixture</b>',
      rtf: '{fixture}',
    });
    h.transfer.mockResolvedValueOnce(data);
    await expect(h.content('copy', sync)).resolves.toEqual({
      data,
      length: data.length,
    });
    expect(h.transfer.mock.calls[0][1]).toMatchObject({
      textOnly: false,
      selection: false,
      version: '41',
    });
    await expect(h.content('paste', { ...sync, data })).resolves.toEqual({
      version: '42',
    });
    expect(h.transfer.mock.calls[1][1]).toMatchObject({
      content: JSON.parse(data),
      version: '41',
    });
    await expect(
      h.content('paste', {
        ...sync,
        data: 'a'.repeat(CLIPBOARD_CHUNK_CHARS + 1),
      }),
    ).rejects.toThrow('INVALID_REQUEST');
    await expect(h.content('begin', { length: CLIPBOARD_MAX_CHARS + 1 })).rejects.toThrow('INVALID_REQUEST');
    expect(h.input).not.toHaveBeenCalled();
    expect(h.transfer).toHaveBeenCalledTimes(2);
  });

  it('expires partial transfers on sync disable and refuses stale reads after stop', async () => {
    const h = await fixture();
    await h.sync();
    const sync = { sync: true, version: '41' };
    const data = JSON.stringify({ text: 'a'.repeat(CLIPBOARD_CHUNK_CHARS) });
    h.transfer.mockResolvedValueOnce(data);
    const { id } = (await h.content('copy', { ...sync, inline: true })) as {
      id: string;
    };
    await expect(h.content('read', { ...sync, id, offset: 0 })).resolves.toEqual({
      data: data.slice(0, CLIPBOARD_CHUNK_CHARS),
    });
    await h.sync(false);
    await h.sync();
    await expect(h.content('read', { ...sync, id, offset: 0 })).rejects.toThrow('CLIPBOARD_EXPIRED');
    await h.send('stop');
    await expect(h.content('copy')).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    expect(h.transfer).toHaveBeenCalledTimes(1);
  });

  it('cancels the native transfer when synchronization stops or the lease ends', async () => {
    const h = await fixture();
    await h.sync();
    for (const sync of [true, false]) {
      let started!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      h.transfer.mockImplementationOnce(
        (_binary, _request, _current, signal) =>
          new Promise<string>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('DESKTOP_LEASE_EXPIRED')), {
              once: true,
            });
            started();
          }),
      );
      const pending = expect(h.content('copy', { sync })).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
      await ready;
      if (sync) await h.sync(false);
      else await h.send('stop');
      await pending;
    }
  });

  it('invalidates a pending write before commit when access is revoked', async () => {
    const h = await fixture();
    await h.sync();
    h.transfer.mockImplementationOnce(async (_, _request, current) => {
      h.revokedControllers.push('viewer');
      expect(current()).toBe(false);
      throw new Error('DESKTOP_LEASE_EXPIRED');
    });
    await expect(
      h.content('paste', {
        sync: true,
        version: '41',
        data: '{"text":"test"}',
      }),
    ).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    expect(h.transfer).toHaveBeenCalledOnce();
    expect(h.input).not.toHaveBeenCalled();
  });

  it('reports the failed native stage without content and leaves cancellation silent', async () => {
    const child = () => Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    });
    const request = { textOnly: false, selection: false, content: { text: 'private-text' } };
    const spawnError = Object.assign(new Error('private-path'), { code: 'ENOENT' });
    const cases: [(value: ReturnType<typeof child>, abort: AbortController) => void, string[][]][] = [
      [(value) => value.emit('error', spawnError), [['launch', 'NOT_FOUND']]],
      [(value) => value.stdin.emit('error', new Error('private-pipe')), [['transfer', 'STDIO_FAILED']]],
      [(value) => value.stdout.emit('data', 'old\n'), [['reply', 'INVALID_REPLY']]],
      [(value) => value.emit('close', 9), [['transfer', 'UNEXPECTED_EXIT']]],
      [(_value, abort) => abort.abort(), []],
    ];
    for (const [act, expected] of cases) {
      const value = child();
      const abort = new AbortController();
      const report = vi.fn();
      const pending = exchange('fixture', request, () => true, abort.signal, report, () => value as never);
      const rejected = expect(pending).rejects.toThrow(expected.length ? 'DESKTOP_CLIPBOARD_UNAVAILABLE' : 'DESKTOP_LEASE_EXPIRED');
      act(value, abort);
      value.emit('close', 1);
      await rejected;
      expect(report.mock.calls).toEqual(expected);
    }
  });

  it('reports a synchronous launch failure without exposing the raw error', async () => {
    const report = vi.fn();
    await expect(exchange('fixture', { textOnly: true, selection: false }, () => true,
      new AbortController().signal, report, () => { throw new Error('private-path'); }),
    ).rejects.toThrow(/^DESKTOP_CLIPBOARD_UNAVAILABLE$/);
    expect(report.mock.calls).toEqual([['launch', 'START_FAILED']]);
  });

  it('reports a native transfer timeout', async () => {
    vi.useFakeTimers();
    try {
      const value = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
      });
      const report = vi.fn();
      const rejected = expect(exchange('fixture', { textOnly: true, selection: false }, () => true,
        new AbortController().signal, report, () => value as never)).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
      await vi.advanceTimersByTimeAsync(12_000);
      await rejected;
      expect(report.mock.calls).toEqual([['transfer', 'TIMEOUT']]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['win32', 'darwin'] as const)('throttles controlled %s clipboard diagnostics per minute', async platform => {
    const logs = await fs.mkdtemp(path.join(os.tmpdir(), 'clipboard-log-'));
    const log = createWindowsDiagnosticLog(logs, 'clipboard');
    const writes: unknown[] = [];
    let time = 0;
    let stopping = false;
    const counter = {
      read: vi.fn(async () => {
        if (stopping) clipboard.ports.stopClipboardVersion();
        throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
      }),
      stop: vi.fn(),
    };
    const clipboard = createStandbyClipboard(platform, 'fixture', async () => true,
      async () => '{"error":"private-text"}', counter, async () => true,
      (...failure) => { writes.push(log(...failure)); }, () => time);
    const copy = () => clipboard.ports.clipboardContent('copy', undefined, () => true, { sync: true });
    try {
      for (time of [0, 59_999, 60_000]) {
        await expect(copy()).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
        await expect(clipboard.ports.clipboardVersion()).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
      }
      stopping = true;
      time = 200_000;
      await expect(clipboard.ports.clipboardVersion()).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
      await Promise.all(writes);
      const text = await fs.readFile(path.join(logs, 'clipboard.log'), 'utf8');
      const reply = { level: 'warn', operation: 'clipboard', stage: 'reply', code: 'INVALID_REPLY' };
      const version = { level: 'warn', operation: 'clipboard', stage: 'version', code: 'NATIVE_FAILURE' };
      expect(text.trim().split('\n').map((line) => JSON.parse(line))).toEqual([reply, version, reply, version]);
    } finally {
      await fs.rm(logs, { recursive: true, force: true });
    }
  });

  it.each([
    [Object.assign(new Error('x'), { killed: true }), 'TIMEOUT'],
    [Object.assign(new Error('x'), { code: 3 }), 'UNEXPECTED_EXIT'],
    [Object.assign(new Error('x'), { code: 'EACCES' }), 'ACCESS_DENIED'],
    [undefined, 'INVALID_REPLY'],
  ])('reports why the helper self-check is unavailable: %#', async (error, code) => {
    const report = vi.fn();
    const clipboard = createWindowsClipboard('fixture', async () => true, undefined, undefined,
      async () => { if (error) throw error; return false; }, report);
    expect(await clipboard.supported()).toBe(false);
    expect(await clipboard.supported()).toBe(false);
    expect(report.mock.calls).toEqual([['probe', code]]);
  });
});
