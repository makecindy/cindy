import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { LspJsonRpcClient } from '../lsp/server/jsonrpc.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

function connect(maxMessageBytes?: number) {
  const stdout = new EventEmitter();
  const stdin = { writable: true, write: vi.fn(), end: vi.fn(), on: vi.fn() };
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => queueMicrotask(() => child.emit('exit', null, 'SIGTERM'))),
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcessWithoutNullStreams);
  const logger = { trace: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const client = new LspJsonRpcClient({ command: 'lsp', args: [], spawnOptions: {}, logger, maxMessageBytes });
  client.spawnProcess();
  const send = (chunk: Buffer) => stdout.emit('data', chunk);
  return { client, send, stdin, logger, child };
}

function frame(message: object): Buffer {
  const body = JSON.stringify({ jsonrpc: '2.0', ...message });
  return Buffer.from('Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body);
}

describe('LSP stdout framing', () => {
  it('decodes fragmented UTF-8 and dispatches adjacent notifications, requests and responses in order', async () => {
    const { client, send, stdin } = connect();
    const events: unknown[] = [];
    client.onNotification('progress', value => { events.push(value); });
    client.onRequest('workspace/configuration', value => {
      events.push(value);
      return ['配置'];
    });
    const first = client.request('first');
    const second = client.request('second');
    const body = JSON.stringify({ jsonrpc: '2.0', method: 'progress', params: '中🌱' });
    const start = Buffer.from('Content-Type: application/vscode-jsonrpc; charset=utf-8\r\ncontent-length:\t'
      + Buffer.byteLength(body) + '\r\n\r\n' + body);
    for (const byte of start.subarray(0, -1)) send(Buffer.of(byte));
    expect(events).toEqual([]);
    const last = frame({ id: 1, result: '完成' });
    send(Buffer.concat([
      start.subarray(-1),
      frame({ id: 'srv', method: 'workspace/configuration', params: 2 }),
      frame({ method: 'progress', params: 3 }),
      frame({ id: 2, result: 'ok' }),
      last.subarray(0, 4),
    ]));
    send(last.subarray(4));
    expect(events).toEqual(['中🌱', 2, 3]);
    await expect(Promise.all([first, second])).resolves.toEqual(['完成', 'ok']);
    expect(stdin.write.mock.calls[2][0]).toEqual(frame({ id: 'srv', result: ['配置'] }));
  });

  it('does not concatenate prior chunks or copy a complete frame', () => {
    const { client, send } = connect();
    const received = vi.fn();
    client.onNotification('event', received);
    const small = frame({ method: 'event', params: 1 });
    const value = 'a'.repeat(64 * 1024);
    const large = frame({ method: 'event', params: value });
    const concat = vi.spyOn(Buffer, 'concat');
    const copy = vi.spyOn(Buffer.prototype, 'copy');
    try {
      send(small);
      expect(copy).not.toHaveBeenCalled();
      for (let i = 0; i < large.length; i += 257) send(large.subarray(i, i + 257));
      expect(concat.mock.calls.length).toBe(0);
      const bytes = copy.mock.results.map(result => Number(result.value)).reduce((sum, n) => sum + n, 0);
      expect(bytes).toBeLessThanOrEqual(large.length);
    } finally {
      concat.mockRestore();
      copy.mockRestore();
    }
    expect(received.mock.calls).toEqual([[1], [value]]);
  });

  it('accepts a 16 MiB body and rejects the next oversized declaration immediately', async () => {
    const { client, send } = connect();
    const max = 16 * 1024 * 1024;
    const result = client.request('limit');
    const oversized = client.request('oversized');
    const body = '{"jsonrpc":"2.0","id":1,"result":42}';
    send(Buffer.from('Content-Length: ' + max + '\r\n\r\n' + body));
    send(Buffer.alloc(max - body.length, 32));
    send(Buffer.from('Content-Length: ' + (max + 1) + '\r\n\r\n'));
    await expect(result).resolves.toBe(42);
    await expect(oversized).rejects.toThrow('exceeds max size');
  });

  it('keeps framing after invalid or empty JSON within the configured byte limit', async () => {
    const response = frame({ id: 1, result: '汉' });
    const limit = response.length - response.indexOf('\r\n\r\n') - 4;
    const { client, send, logger } = connect(limit);
    const result = client.request('limit');
    send(Buffer.concat([Buffer.from('Content-Length: 0\r\n\r\nContent-Length: 1\r\n\r\n!'), response]));
    await expect(result).resolves.toBe('汉');
    expect(logger.warn).toHaveBeenCalledTimes(2);
    const tooBig = client.request('tooBig');
    send(Buffer.from('Content-Length: ' + (limit + 1) + '\r\n\r\n'));
    await expect(tooBig).rejects.toThrow('exceeds max size');
  });

  it.each([
    'X-Other: 1',
    'Content-Length: -1',
    'Content-Length: 1.5',
    'Content-Length: 1e3',
    'Content-Length: 9007199254740992',
    'Content-Length: 2\r\nContent-Length: 3',
  ])('closes once on invalid framing (%s) and ignores later data', async header => {
    const { client, send, child } = connect();
    const received = vi.fn();
    client.onNotification('event', received);
    const result = client.request('pending');
    send(Buffer.from(header + '\r\n\r\n{}'));
    send(frame({ method: 'event' }));
    expect(child.kill).toHaveBeenCalledTimes(1);
    await expect(result).rejects.toThrow('LSP frame');
    expect(received).not.toHaveBeenCalled();
  });

  it.each([false, true])('counts the separator in the 16 KiB header limit (split: %s)', async split => {
    const { client, send } = connect();
    const result = client.request('limit');
    const tooBig = client.request('overflow');
    const body = '{"jsonrpc":"2.0","id":1,"result":1}';
    const prefix = 'Content-Length: ' + body.length + '\r\nX-Padding: ';
    const header = prefix.padEnd(16 * 1024 - 4, 'a');
    for (const value of [header, header + 'a']) {
      const data = Buffer.from(value + '\r\n\r\n' + body);
      if (split) send(data.subarray(0, 3));
      send(data.subarray(split ? 3 : 0));
    }
    await expect(result).resolves.toBe(1);
    await expect(tooBig).rejects.toThrow('header');
  });

  it('bounds unterminated headers across chunks', async () => {
    const { client, send, child } = connect();
    const result = client.request('pending');
    for (let i = 0; i < 16; i++) send(Buffer.alloc(1024, 65));
    expect(child.kill).toHaveBeenCalledTimes(1);
    await expect(result).rejects.toThrow('header');
  });
});
