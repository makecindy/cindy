import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import vm from 'node:vm';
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

  it('evaluates getters and stateful toJSON exactly once for literal escapes and lone surrogates', () => {
    let literalGetterCalls = 0;
    const literalGetterPayload = {
      get text() {
        literalGetterCalls += 1;
        return literalGetterCalls === 1 ? '\\ud83d' : 'changed';
      },
    };
    const literalGetterOut = stringifyWellFormedJson(literalGetterPayload);
    expect(literalGetterCalls).toBe(1);
    expect(literalGetterOut).toBe('{"text":"\\\\ud83d"}');
    expect(JSON.parse(literalGetterOut)).toEqual({ text: '\\ud83d' });

    let loneGetterCalls = 0;
    const loneGetterPayload = {
      get text() {
        loneGetterCalls += 1;
        return loneGetterCalls === 1 ? 'a\ud83db' : 'changed';
      },
    };
    const loneGetterOut = stringifyWellFormedJson(loneGetterPayload);
    expect(loneGetterCalls).toBe(1);
    expect(loneGetterOut).toBe('{"text":"a\ufffdb"}');

    let literalToJsonCalls = 0;
    const literalToJsonOut = stringifyWellFormedJson({
      toJSON() {
        literalToJsonCalls += 1;
        return literalToJsonCalls === 1 ? '\\ud83d' : 'changed';
      },
    });
    expect(literalToJsonCalls).toBe(1);
    expect(literalToJsonOut).toBe('"\\\\ud83d"');

    let loneToJsonCalls = 0;
    const loneToJsonOut = stringifyWellFormedJson({
      toJSON() {
        loneToJsonCalls += 1;
        return loneToJsonCalls === 1 ? '\ud83d' : 'changed';
      },
    });
    expect(loneToJsonCalls).toBe(1);
    expect(loneToJsonOut).toBe('"\ufffd"');
  });

  it('sanitizes cross-realm boxed String instances containing lone surrogates', () => {
    const crossRealmBoxed = vm.runInNewContext('new String(String.fromCharCode(0xd800))');
    const encoded = stringifyWellFormedJson(crossRealmBoxed);
    expect(encoded).not.toMatch(/\\ud800/i);
    const parsed = JSON.parse(encoded) as string;
    expect(parsed.isWellFormed()).toBe(true);
    expect(parsed).toBe('\ufffd');
  });

  it('matches toWellFormed across odd/even backslash runs and reversed surrogates', () => {
    const samples = [
      '\\ud83d',
      '\\\ud83d',
      '\\\\ud83d',
      '\\\\\ud83d',
      '\ude00\ud83d',
      '\ud83d\ud83d\ude00',
      'prefix\\\ud83d\\\\ud83d\\\\\ude00suffix',
    ];
    for (const sample of samples) {
      const encoded = stringifyWellFormedJson(sample);
      const parsed = JSON.parse(encoded) as string;
      expect(parsed.isWellFormed()).toBe(true);
      expect(parsed).toBe(sample.toWellFormed());
    }
  });

  it('preserves colliding key entries in valid RFC 8259 JSON without silent key overwrite', () => {
    const encoded = stringifyWellFormedJson({ ['\ufffd']: 'keep', ['\ud800']: 'other' });
    expect(encoded).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
    expect(encoded).toBe('{"\ufffd":"keep","\ufffd":"other"}');
  });

  it('handles long backslash runs in linear time without regex backtracking', () => {
    for (const text of [`\\ud83d${'\\'.repeat(80_000)}`, `\\ud83d${'\\'.repeat(80_000)}\ud83d`]) {
      const encoded = stringifyWellFormedJson({ text });
      const parsed = JSON.parse(encoded) as { text: string };
      expect(parsed.text.isWellFormed()).toBe(true);
      expect(parsed.text).toBe(text.toWellFormed());
    }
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
