import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';

import { countCodePoints, sliceByCodePoints } from '../../../shared/codePointSlice.js';
import { HelperRpcClient, type HelperRpcProcess } from '../../ai-virtual-display/helperRpc.js';
import { encodeNativeJsonLine, stringifyWellFormedJson } from '../nativeJson.js';

const LONE_SURROGATE_ESCAPE = /\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f][0-9a-f]{2})|(?<!\\ud[89ab][0-9a-f]{2})\\ud[c-f][0-9a-f]{2}/i;

describe('nativeJson', () => {
  it('sanitizes lone surrogates in values, object keys, boxed strings, and toJSON outputs while preserving valid emoji and literal escapes', () => {
    const arrayWithBadExpando = ['ok', '\ud83d'] as unknown[] & Record<string, unknown>;
    arrayWithBadExpando['expando\ud83d'] = 1;
    const boxedNumber = Object.assign(new Number(42), { ['num\ud83d']: 'ignored' });
    const boxedBool = Object.assign(new Boolean(true), { ['bool\ude00']: 'ignored' });
    const shared = { ['shared\ud83d']: 'v\ude00' };

    const encoded = encodeNativeJsonLine({
      emoji: 'hello 🚀 world',
      literalEscape: '\\ud83d',
      loneHigh: 'abc\ud83d',
      loneLow: '\ude00xyz',
      ['badKey\ud83d']: { nested: '\ud800', ['__proto__']: 'safe' },
      arrayWithBadExpando,
      boxedNumber,
      boxedBool,
      boxedString: new String('box\ud83d'),
      withToJson: { toJSON: () => 'fromToJson\ud83d' },
      withToJsonBadKey: { toJSON: () => ({ ['k\ud83d']: 'v\udc00' }) },
      repeated: [shared, shared],
    });

    expect(encoded.endsWith('\n')).toBe(true);
    expect(encoded.replace(/\\\\ud[89a-f][0-9a-f]{2}/gi, '')).not.toMatch(LONE_SURROGATE_ESCAPE);
    const parsed = JSON.parse(encoded) as Record<string, unknown>;
    expect(parsed.emoji).toBe('hello 🚀 world');
    expect(parsed.literalEscape).toBe('\\ud83d');
    expect(parsed.loneHigh).toBe('abc\ufffd');
    expect(parsed.loneLow).toBe('\ufffdxyz');
    expect(parsed['badKey\ufffd']).toEqual({ nested: '\ufffd', ['__proto__']: 'safe' });
    expect(parsed.arrayWithBadExpando).toEqual(['ok', '\ufffd']);
    expect(parsed.boxedNumber).toBe(42);
    expect(parsed.boxedBool).toBe(true);
    expect(parsed.boxedString).toBe('box\ufffd');
    expect(parsed.withToJson).toBe('fromToJson\ufffd');
    expect(parsed.withToJsonBadKey).toEqual({ ['k\ufffd']: 'v\ufffd' });
    expect(parsed.repeated).toEqual([{ ['shared\ufffd']: 'v\ufffd' }, { ['shared\ufffd']: 'v\ufffd' }]);
  });

  it('rejects unserializable top-level payloads and circular references with malformed keys', () => {
    expect(() => encodeNativeJsonLine(undefined)).toThrow(TypeError);
    expect(() => stringifyWellFormedJson(() => undefined)).toThrow(TypeError);
    const cyclic: Record<string, unknown> = { ['bad\ud83d']: 1 };
    cyclic.self = cyclic;
    expect(() => stringifyWellFormedJson(cyclic)).toThrow(TypeError);
  });

  it('sanitizes lone surrogates sent through HelperRpcClient stdin', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const writes: string[] = [];
    stdin.on('data', (chunk) => {
      const line = String(chunk);
      writes.push(line);
      const parsed = JSON.parse(line) as { reqId: number };
      stdout.write(`${JSON.stringify({ ok: true, reqId: parsed.reqId })}\n`);
    });
    const proc = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      kill: () => true,
    }) as unknown as HelperRpcProcess;
    const rpc = new HelperRpcClient(proc, 'test-helper', 5_000);
    try {
      const reply = await rpc.send({ op: 'move-window', pid: 42, title: 'Window \ud83d Title' });
      expect(reply.ok).toBe(true);
      expect(writes).toHaveLength(1);
      expect(writes[0]).not.toMatch(LONE_SURROGATE_ESCAPE);
      expect(JSON.parse(writes[0]!)).toMatchObject({ op: 'move-window', pid: 42, title: 'Window \ufffd Title' });
    } finally {
      rpc.dispose();
    }
  });
});

describe('codePointSlice', () => {
  it('slices by code points without splitting surrogate pairs', () => {
    expect(sliceByCodePoints('abc', 0)).toBe('');
    expect(sliceByCodePoints('abc', -2)).toBe('');
    expect(sliceByCodePoints('abc', 5)).toBe('abc');
    expect(sliceByCodePoints(`${'a'.repeat(71)}🚀tail`, 72)).toBe(`${'a'.repeat(71)}🚀`);
    expect(sliceByCodePoints(`${'a'.repeat(72)}🚀tail`, 72)).toBe('a'.repeat(72));
    expect(sliceByCodePoints('😀'.repeat(10), 10)).toBe('😀'.repeat(10));
    expect(sliceByCodePoints('😀'.repeat(10), 5)).toBe('😀'.repeat(5));
    expect(countCodePoints('')).toBe(0);
    expect(countCodePoints('a😀b')).toBe(3);
  });
});
