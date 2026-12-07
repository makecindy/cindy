import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { RemoteHost } from '@cindy/maker-remote-ssh';

import {
  WS_GUID,
  computeWsAccept,
  createSshDaemonTransport,
  shellQuote,
} from '../codex-remote-transport';

describe('computeWsAccept', () => {
  it('matches the RFC 6455 §1.3 sample vector', () => {
    expect(computeWsAccept('dGhlIHNhbXBsZSBub25jZQ==')).toBe('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  });

  it('uses the standard WebSocket GUID', () => {
    expect(WS_GUID).toBe('258EAFA5-E914-47DA-95CA-C5AB0DC85B11');
  });

  it('produces deterministic output for the same key', () => {
    const a = computeWsAccept('AAAAAAAAAAAAAAAAAAAAAA==');
    const b = computeWsAccept('AAAAAAAAAAAAAAAAAAAAAA==');
    expect(a).toBe(b);
  });

  it('produces different output for different keys', () => {
    expect(computeWsAccept('AAAAAAAAAAAAAAAAAAAAAA==')).not.toBe(
      computeWsAccept('BBBBBBBBBBBBBBBBBBBBBA=='),
    );
  });
});

describe('shellQuote', () => {
  it('wraps a plain string in single quotes', () => {
    expect(shellQuote('codex')).toBe(`'codex'`);
  });

  it('preserves spaces inside the quoted argument', () => {
    expect(shellQuote('path with spaces')).toBe(`'path with spaces'`);
  });

  it('escapes embedded single quotes so the shell sees one logical argument', () => {
    expect(shellQuote(`it's`)).toBe(`'it'\\''s'`);
  });

  it('escapes a path attempting to break out of the quoted command', () => {
    const malicious = `/tmp/foo';rm -rf /;:'`;
    const escaped = shellQuote(malicious);
    expect(escaped).toBe(`'/tmp/foo'\\'';rm -rf /;:'\\'''`);
    expect(escaped.startsWith(`'`) && escaped.endsWith(`'`)).toBe(true);
  });

  it('handles an empty string as an empty quoted argument', () => {
    expect(shellQuote('')).toBe(`''`);
  });
});

describe('ws/lib internals (round-trip via require)', () => {
  it('can require Sender and Receiver from ws via absolute path and round-trip a text frame', async () => {
    const wsRequire = createRequire(import.meta.url);
    const wsBase = path.dirname(wsRequire.resolve('ws'));
    const ReceiverCtor = wsRequire(path.join(wsBase, 'lib/receiver.js')) as new (opts: {
      isServer: boolean; binaryType?: string; maxPayload?: number;
    }) => {
      write(chunk: Buffer): boolean;
      on(event: 'message', cb: (data: Buffer | string, isBinary: boolean) => void): unknown;
    };
    const SenderCtor = wsRequire(path.join(wsBase, 'lib/sender.js')) as new (sink: {
      write: (chunk: Buffer, cb?: (err?: Error) => void) => void;
      cork(): void;
      uncork(): void;
    }) => {
      send(
        data: string | Buffer,
        opts: { binary: boolean; fin: boolean; mask: boolean; compress: boolean },
        cb?: (err?: Error) => void,
      ): void;
    };

    const receiver = new ReceiverCtor({ isServer: true, binaryType: 'nodebuffer' });
    const captured: Buffer[] = [];
    const sender = new SenderCtor({
      write: (chunk: Buffer, cb?: (err?: Error) => void) => {
        captured.push(chunk);
        if (cb) cb();
      },
      cork: () => { },
      uncork: () => { },
    });

    const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    await new Promise<void>((resolve, reject) => {
      sender.send(payload, { binary: false, fin: true, mask: true, compress: false }, (err?: Error) => {
        if (err) reject(err); else resolve();
      });
    });
    expect(captured.length).toBeGreaterThan(0);

    const received: string[] = [];
    receiver.on('message', (data) => {
      received.push(typeof data === 'string' ? data : data.toString('utf8'));
    });
    for (const chunk of captured) receiver.write(chunk);
    expect(received).toEqual([payload]);
  });
});


// Unit regression for #7393. Only a new SSH-ready generation may open another
// proxy to the same daemon socket; reconnecting must never restart that daemon.
describe('SSH daemon proxy recovery', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };

  it('waits for the new SSH generation before opening a proxy to the same daemon', async () => {
    let snapshot = { status: 'ready', statusChangedAt: 1 };
    const ready = Promise.withResolvers<void>();
    const exec = vi.fn();
    const channels: Array<{ disconnect: () => void }> = [];
    const execStream = vi.fn(async (_command: string) => {
      let feed: (bytes: Buffer) => void;
      let close: (info: { code: null; signal: undefined }) => void;
      channels.push({ disconnect: () => close({ code: null, signal: undefined }) });
      return {
        onClose: (fn: typeof close) => { close = fn; },
        onStdoutBytes: (fn: typeof feed) => { feed = fn; },
        onStderr: () => {},
        onError: () => {},
        kill: vi.fn(),
        write(bytes: Buffer | string) {
          const key = /Sec-WebSocket-Key: (.+)\r\n/i.exec(bytes.toString())?.[1];
          if (key) {
            const accept = computeWsAccept(key);
            queueMicrotask(() => feed(Buffer.from(
              'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n' +
              'Connection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n',
            )));
          }
        },
      };
    });
    const remoteHost = {
      exec, execStream, snapshot: () => snapshot,
      waitForReconnect: vi.fn(async (previousReadyAt: number) => {
        expect(previousReadyAt).toBe(snapshot.statusChangedAt - (snapshot.status === 'disconnected' ? 1 : 0));
        if (snapshot.status === 'disconnected') throw new Error('SSH host was disconnected');
        await ready.promise;
      }),
    } as unknown as RemoteHost;
    const initial = createSshDaemonTransport({ remoteHost, socketPath: '/tmp/codex.sock', logger });
    let replacement: Awaited<ReturnType<NonNullable<typeof initial.reconnect>>> | undefined;
    try {
      await initial.writeLine('first channel');
      const closed = vi.fn();
      initial.onClose(closed);
      channels[0].disconnect();
      expect(closed).toHaveBeenCalledWith(expect.objectContaining({ reconnectable: true }));
      const pending = initial.reconnect!(AbortSignal.timeout(1000));
      expect(execStream).toHaveBeenCalledTimes(1);
      snapshot = { status: 'ready', statusChangedAt: 2 };
      ready.resolve();
      replacement = await pending;
      await replacement.writeLine('replacement channel');
      expect(execStream).toHaveBeenCalledTimes(2);
      expect(execStream.mock.calls[1][0]).toBe(execStream.mock.calls[0][0]);
      expect(exec).not.toHaveBeenCalled();
      snapshot = { status: 'disconnected', statusChangedAt: 3 };
      await expect(replacement.reconnect!(AbortSignal.timeout(1000))).rejects.toThrow('SSH host was disconnected');
      expect(execStream).toHaveBeenCalledTimes(2);
    } finally {
      await replacement?.close();
      await initial.close();
    }
  });
});
