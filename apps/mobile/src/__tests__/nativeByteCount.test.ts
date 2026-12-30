import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { historyExactValueBytes } from '../session/historyDiskStore';
import { utf8ByteLength } from '../session/utf8ByteLength';

function loopJsonBytes(value: string): number {
  let bytes = 2;
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code < 0x20 || code === 0x2028 || code === 0x2029 || (code >= 0xd800 && code <= 0xdfff)) bytes += 6;
    else if (char === '"' || char === '\\') bytes += 2;
    else bytes += Buffer.byteLength(char, 'utf8');
  }
  return bytes;
}

const pieces = ['\ud800', '\udbff', '\udc00', '\udfff', '😀', '\u2028', '\u2029', '\n', '\b', '\f', '\r', '\t',
  '\u0000', '\u001f', '"', '\\', 'é', '中', 'a', '\u007f', '\ufffd', '\uffff'];

function mixedText(length: number, seed: number): string {
  let state = seed;
  const parts: string[] = [];
  for (let i = 0; i < length; i += 1) {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    parts.push(pieces[(state >>> 8) % pieces.length]!);
  }
  return parts.join('');
}

const samples: Array<[string, string]> = [
  ['empty text', ''],
  ['a single lone surrogate', '\ud800'],
  ['text at the short-text limit', '中\n'.repeat(64)],
  ['text just above the short-text limit', `${'中\n'.repeat(64)}a`],
  ['only lone high surrogates', '\ud800'.repeat(20_000)],
  ['only lone low surrogates', '\udc00'.repeat(20_000)],
  ['only control characters', '\u0001'.repeat(20_000)],
  ['only line separators', '\u2028\u2029'.repeat(10_000)],
  ['emoji on even offsets', '😀'.repeat(20_000)],
  ['emoji on odd offsets', `a${'😀'.repeat(20_000)}`],
  ['code with quotes and newlines', '  const a = "b\\n";\n\t'.repeat(5_000)],
  ['Chinese prose', '这条消息记录了执行过程。\n'.repeat(5_000)],
  ...Array.from({ length: 40 }, (_, i): [string, string] => [`mixed text ${i}`, mixedText(50 + i * 700, i + 1)]),
];

describe.each(['native encoder', 'no encoder', 'encoder without encodeInto'])('byte counts with %s', runtime => {
  beforeEach(() => {
    if (runtime === 'no encoder') vi.stubGlobal('TextEncoder', undefined);
    if (runtime === 'encoder without encodeInto') vi.stubGlobal('TextEncoder', class { encode() { return new Uint8Array(); } });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('matches UTF-8 and escaped JSON sizes for every sample', () => {
    for (const [name, text] of samples) {
      expect(utf8ByteLength(text), name).toBe(Buffer.byteLength(text, 'utf8'));
      expect(historyExactValueBytes(text, Infinity), name).toBe(loopJsonBytes(text));
    }
  });

  it('accepts a string that exactly fits and rejects it one byte below', () => {
    for (const [name, text] of samples) {
      const bytes = loopJsonBytes(text);
      expect(historyExactValueBytes(text, bytes), name).toBe(bytes);
      expect(historyExactValueBytes(text, bytes - 1), name).toBe(Infinity);
    }
  });

  it('keeps counting when the limit is reached exactly at the end of a chunk', () => {
    const chunk = '中'.repeat(8192);
    expect(historyExactValueBytes(`${chunk}a`, 2 + 3 * 8192)).toBe(Infinity);
    expect(historyExactValueBytes(chunk, 2 + 3 * 8192)).toBe(2 + 3 * 8192);
  });
});

describe('byte counts of long text', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('neither visits every character nor encodes the whole text at once', () => {
    const text = '记录 "result"\n'.repeat(100_000);
    const visits = [vi.spyOn(String.prototype, 'charCodeAt'), vi.spyOn(String.prototype, 'codePointAt')];
    const encodeInto = vi.spyOn(TextEncoder.prototype, 'encodeInto');
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    utf8ByteLength(text);
    historyExactValueBytes(text, Infinity);
    const visited = visits.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
    const targets = encodeInto.mock.calls.map(([, target]) => target);
    const wholeEncodes = encode.mock.calls.length;
    vi.restoreAllMocks();
    expect(visited).toBeLessThan(text.length / 100);
    expect(wholeEncodes).toBe(0);
    expect(new Set(targets).size).toBe(1);
    expect(targets[0]!.byteLength).toBeLessThanOrEqual(64 * 1024);
  });
});
