import { describe, expect, it } from 'vitest';

import {
  optionalBoundedString,
  optionalNullableString,
  requireBoundedString,
  requireNonNegativeInt,
  requireNullableString,
  requireObject,
  throwIpcError,
} from '../ipcValidate.js';

it('keeps the IPC error shape and preserves the optional cause', () => {
  const cause = new Error('diagnostic cause');
  expect(() => throwIpcError('INTERNAL', 'operation failed', { cause })).toThrow(
    expect.objectContaining({ code: 'INTERNAL', message: '[INTERNAL] operation failed', cause }),
  );
  expect(() => throwIpcError('INVALID_PARAMS', 'invalid input')).toThrow('[INVALID_PARAMS] invalid input');
});

describe('requireNullableString', () => {
  it('接受显式 null 与非空字符串', () => {
    expect(requireNullableString(null, 'alias')).toBeNull();
    expect(requireNullableString('cindy', 'alias')).toBe('cindy');
  });

  it('字段缺失即拒 —— 缺字段不等于「清空」', () => {
    expect(() => requireNullableString(undefined, 'alias')).toThrow('alias is required');
    expect(() => requireNullableString(({} as Record<string, unknown>).alias, 'alias')).toThrow(
      'INVALID_PARAMS',
    );
    expect(optionalNullableString(undefined)).toBeUndefined();
  });

  it('非字符串一律拒, 不做 String() 强转', () => {
    expect(() => requireNullableString(123, 'alias')).toThrow('INVALID_PARAMS');
    expect(() => requireNullableString({}, 'alias')).toThrow('INVALID_PARAMS');
    expect(() => requireNullableString(['cindy'], 'alias')).toThrow('INVALID_PARAMS');
  });

  it('空串与纯空白拒 —— 别名不能是空的', () => {
    expect(() => requireNullableString('', 'alias')).toThrow('INVALID_PARAMS');
    expect(() => requireNullableString('   ', 'alias')).toThrow('INVALID_PARAMS');
  });
});

describe('requireObject / requireNonNegativeInt / bounded string validators', () => {
  it('requireObject rejects null, primitives, and arrays with INVALID_PARAMS', () => {
    expect(requireObject({ ok: true })).toEqual({ ok: true });
    for (const bad of [null, undefined, 'str', 42, true, []]) {
      expect(() => requireObject(bad, 'input')).toThrow(/\[INVALID_PARAMS\]/);
    }
  });

  it('requireNonNegativeInt rejects unsafe integers >= 2^53', () => {
    expect(requireNonNegativeInt(0, 'idx')).toBe(0);
    expect(requireNonNegativeInt(Number.MAX_SAFE_INTEGER, 'idx')).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => requireNonNegativeInt(Number.MAX_SAFE_INTEGER + 1, 'idx')).toThrow(/\[INVALID_PARAMS\]/);
    expect(() => requireNonNegativeInt(-1, 'idx')).toThrow(/\[INVALID_PARAMS\]/);
  });

  it('requireBoundedString & optionalBoundedString enforce type and upper length bounds', () => {
    expect(requireBoundedString('abc', 'modelId', 3)).toBe('abc');
    expect(() => requireBoundedString('abcd', 'modelId', 3)).toThrow(/\[INVALID_PARAMS\]/);
    expect(() => requireBoundedString('   ', 'modelId', 10)).toThrow(/\[INVALID_PARAMS\]/);
    expect(optionalBoundedString(undefined, 'providerId', 4)).toBeUndefined();
    expect(optionalBoundedString('   ', 'providerId', 4)).toBeUndefined();
    expect(optionalBoundedString('acp', 'providerId', 4)).toBe('acp');
    expect(() => optionalBoundedString('12345', 'providerId', 4)).toThrow(/\[INVALID_PARAMS\]/);
    expect(() => optionalBoundedString(123, 'providerId', 4)).toThrow(/\[INVALID_PARAMS\]/);
  });
});
