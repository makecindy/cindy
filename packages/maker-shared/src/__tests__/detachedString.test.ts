import { describe, expect, it } from 'vitest';
import { sliceDetachedString } from '../detachedString';

describe('sliceDetachedString', () => {
  it('returns short and exact-length strings unchanged without copying', () => {
    const ascii = 'hello world';
    expect(sliceDetachedString(ascii, ascii.length)).toBe(ascii);
    expect(sliceDetachedString(ascii, ascii.length + 100)).toBe(ascii);
    expect(sliceDetachedString(ascii, Number.POSITIVE_INFINITY)).toBe(ascii);
    expect(sliceDetachedString('', 10)).toBe('');
  });

  it('matches String.prototype.slice for zero, fractional, negative, and NaN bounds', () => {
    expect(sliceDetachedString('abcdef', 0)).toBe('');
    expect(sliceDetachedString('abcdef', 0.5)).toBe('');
    expect(sliceDetachedString('abcdef', 2.9)).toBe('ab');
    expect(sliceDetachedString('abcdef', -2)).toBe('abcd');
    expect(sliceDetachedString('abcdef', Number.NaN)).toBe('');
  });

  it('preserves exact UTF-16 code units across ASCII, Chinese, emoji, and lone surrogates', () => {
    const samples = [
      'plain-ascii-0123456789-"quotes"\\slash\n\t'.repeat(300),
      '中文日志输出内容测试一二三四五六七八九十'.repeat(300),
      '😀🚀👨‍👩‍👧‍👦🎉'.repeat(300),
      '日志😀\u0000\ud800\udfff\u2028\u2029终'.repeat(300),
    ];
    for (const sample of samples) {
      expect(sliceDetachedString(sample, 128)).toBe(sample.slice(0, 128));
      expect(sliceDetachedString(sample, 129)).toBe(sample.slice(0, 129));
    }
    const splitEmoji = `abc😀${'z'.repeat(200)}`;
    const cutInSurrogate = sliceDetachedString(splitEmoji, 4);
    expect(cutInSurrogate).toBe(splitEmoji.slice(0, 4));
    expect(cutInSurrogate.charCodeAt(3)).toBe(0xd83d);
  });
});
