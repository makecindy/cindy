/**
 * IPC 边界的参数校验判据。
 *
 * 这里只覆盖 requireNullableString —— 它与 optionalNullableString 的差别
 * (缺字段报错 vs 缺字段当 undefined)是 renderer 一次调用疏忽会不会静默清掉
 * 用户设置的分界线,值得单独钉住。
 */

import { describe, expect, it } from 'vitest';

import {
  optionalBoundedString,
  optionalNullableString,
  requireBoundedString,
  requireNonNegativeInt,
  requireNullableString,
  requireObject,
} from '../ipcValidate.js';

describe('requireNullableString', () => {
  it('接受显式 null 与非空字符串', () => {
    expect(requireNullableString(null, 'alias')).toBeNull();
    expect(requireNullableString('cindy', 'alias')).toBe('cindy');
  });

  it('字段缺失即拒 —— 缺字段不等于「清空」', () => {
    // 这条是本函数存在的理由: 把 {} 当成 { alias: null } 会让 renderer 的一次
    // 调用疏忽变成一次静默的破坏性写入(清掉用户已保存的默认工作目录)。
    expect(() => requireNullableString(undefined, 'alias')).toThrow('alias is required');
    expect(() => requireNullableString(({} as Record<string, unknown>).alias, 'alias')).toThrow(
      'INVALID_PARAMS',
    );
    // 对照: optionalNullableString 在这里返回 undefined 而不报错, 所以它不能用在
    // 「null 有破坏性语义」的位置。
    expect(optionalNullableString(undefined)).toBeUndefined();
  });

  it('非字符串一律拒, 不做 String() 强转', () => {
    // 123 强转成 "123" 后可能正好命中一个名叫 "123" 的合法别名。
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
