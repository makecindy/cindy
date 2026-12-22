import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';

import {
  WS_GUID,
  computeWsAccept,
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
