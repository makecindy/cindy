import { describe, expect, it } from 'vitest';

import { NdjsonLineDecoder, encodeNdjsonFrame } from '../codec.js';

describe('NdjsonLineDecoder', () => {
  it('reassembles frames across arbitrary chunk boundaries', () => {
    const dec = new NdjsonLineDecoder();
    const wire = encodeNdjsonFrame({ id: 1, ok: true, result: { hello: 'world' } });
    const out: unknown[] = [];
    for (const ch of wire) out.push(...dec.push(ch));
    expect(out).toEqual([{ id: 1, ok: true, result: { hello: 'world' } }]);
  });

  it('holds split multi-byte UTF-8 sequences across Buffer pushes', () => {
    const dec = new NdjsonLineDecoder();
    const wire = Buffer.from(encodeNdjsonFrame({ text: '中文😀内容' }), 'utf8');
    const cut = 9;
    const out = [...dec.push(wire.subarray(0, cut)), ...dec.push(wire.subarray(cut))];
    expect(out).toEqual([{ text: '中文😀内容' }]);
  });

  it('reports corrupt lines and keeps decoding subsequent frames', () => {
    const corrupt: string[] = [];
    const dec = new NdjsonLineDecoder({ onCorruptLine: (line) => corrupt.push(line) });
    const out = dec.push('not-json\n{"ok":1}\n');
    expect(corrupt).toEqual(['not-json']);
    expect(out).toEqual([{ ok: 1 }]);
  });

  it('ignores blank lines and CRLF terminators', () => {
    const dec = new NdjsonLineDecoder();
    const out = dec.push('\r\n{"a":1}\r\n\n{"b":2}\n');
    expect(out).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('joins many tiny fragments before decoding adjacent good, corrupt and partial lines', () => {
    const corrupt: string[] = [];
    const dec = new NdjsonLineDecoder({ onCorruptLine: (line) => corrupt.push(line) });
    const text = '🧭中文'.repeat(512);
    const bytes = Buffer.from(JSON.stringify({ text }) + '\r');
    const out: unknown[] = [];
    for (let i = 0; i < bytes.length; i++) out.push(...dec.push(bytes.subarray(i, i + 1)));
    expect(out).toEqual([]);
    expect(dec.push('\n \r\n{"id":2}\nbro')).toEqual([{ text }, { id: 2 }]);
    expect(dec.push(Buffer.from('ken\r'))).toEqual([]);
    expect(dec.push('\n3\n"end')).toEqual([3]);
    expect(corrupt).toEqual(['broken']);
    expect(dec.push('"\n')).toEqual(['end']);
  });

  it('accepts exactly the UTF-16 character limit including the newline', () => {
    const dec = new NdjsonLineDecoder();
    const limit = 16 * 1024 * 1024;
    expect(dec.push(' '.repeat(limit - 5))).toEqual([]);
    expect(dec.push(Buffer.from('"🧭"\n'))).toEqual(['🧭']);
  });

  it('drops the whole overflowing push, reports its bounded preview and recovers', () => {
    const corrupt: string[] = [];
    const dec = new NdjsonLineDecoder({ onCorruptLine: (line) => corrupt.push(line) });
    const limit = 16 * 1024 * 1024;
    expect(dec.push('1')).toEqual([]);
    for (let i = 0; i < 1024; i++) dec.push(' ');
    expect(dec.push(' '.repeat(limit - 1027))).toEqual([]);
    expect(dec.push('\n2\n')).toEqual([]);
    expect(corrupt).toEqual(['1' + ' '.repeat(199) + '…(' + (limit + 1) + ' chars)']);
    expect(dec.push('3\n')).toEqual([3]);
  });
});
