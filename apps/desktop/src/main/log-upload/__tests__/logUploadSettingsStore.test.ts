import { describe, expect, it } from 'vitest';

import { __testing } from '../logUploadSettingsStore';

const { classifyProbe } = __testing;

describe('classifyProbe', () => {
  it('文件不存在 ⇒ none（从未自定义，跟随默认关闭，不是故障）', () => {
    expect(classifyProbe(null)).toBe('none');
  });

  it('本 writer 会产出的形状 ⇒ valid', () => {
    expect(classifyProbe(JSON.stringify({ crashAutoUploadEnabled: true }))).toBe('valid');
    expect(classifyProbe(JSON.stringify({ crashAutoUploadEnabled: false }))).toBe('valid');
  });

  it('⚠️ 空对象 `{}` ⇒ invalid（writer 在清空 override 时删文件，从不落 `{}`）', () => {
    expect(classifyProbe('{}')).toBe('invalid');
  });

  it('⚠️ crashAutoUploadEnabled 存在但不是 boolean ⇒ invalid（normalize 保证写出的一定是 boolean）', () => {
    expect(classifyProbe(JSON.stringify({ crashAutoUploadEnabled: 'yes' }))).toBe('invalid');
    expect(classifyProbe(JSON.stringify({ crashAutoUploadEnabled: 1 }))).toBe('invalid');
    expect(classifyProbe(JSON.stringify({ crashAutoUploadEnabled: null }))).toBe('invalid');
  });

  it('坏 JSON / 非对象 / 数组 ⇒ invalid', () => {
    expect(classifyProbe('{ not json')).toBe('invalid');
    expect(classifyProbe('42')).toBe('invalid');
    expect(classifyProbe('"a string"')).toBe('invalid');
    expect(classifyProbe('[]')).toBe('invalid');
    expect(classifyProbe('null')).toBe('invalid');
  });

  it('含未知键但形状合法（前向兼容）⇒ valid', () => {
    expect(classifyProbe(JSON.stringify({ crashAutoUploadEnabled: true, futureKey: 1 }))).toBe(
      'valid',
    );
    expect(classifyProbe(JSON.stringify({ futureKey: 1 }))).toBe('valid');
  });
});
