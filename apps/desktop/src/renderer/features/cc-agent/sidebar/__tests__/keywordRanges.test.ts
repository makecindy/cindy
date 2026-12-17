import { describe, expect, it } from 'vitest';

import { keywordRanges } from '../keywordRanges';

describe('keywordRanges', () => {
  it('ASCII 大小写折叠照常高亮', () => {
    expect(keywordRanges('please Login now', 'login')).toEqual([{ start: 7, end: 12 }]);
  });

  it('CJK 照常高亮', () => {
    expect(keywordRanges('请先登录再提交', '登录')).toEqual([{ start: 2, end: 4 }]);
  });

  it('İ（U+0130）折叠膨胀时高亮不错位（UTF-16 下标映射回原文）', () => {
    expect(keywordRanges('İbc', 'bc')).toEqual([{ start: 1, end: 3 }]);
    expect(keywordRanges('İa', 'a')).toEqual([{ start: 1, end: 2 }]);
    expect(keywordRanges('İ', 'İ')).toEqual([{ start: 0, end: 1 }]);
  });

  it('emoji 等多 UTF-16 单元字符不错位', () => {
    expect(keywordRanges('😀登录报错', '登录')).toEqual([{ start: 2, end: 4 }]);
    expect(keywordRanges('😀😀甲乙', '甲乙')).toEqual([{ start: 4, end: 6 }]);
  });

  it('多命中与去重', () => {
    expect(keywordRanges('a a a', 'a')).toEqual([
      { start: 0, end: 1 },
      { start: 2, end: 3 },
      { start: 4, end: 5 },
    ]);
    expect(keywordRanges('foo bar', 'foo foo')).toEqual([{ start: 0, end: 3 }]);
  });

  it('combining mark 后的 ASCII 仍按同源折叠命中', () => {
    expect(keywordRanges('Í ABC', 'ABC')).toEqual([{ start: 3, end: 6 }]);
  });

  it('无命中返回空数组', () => {
    expect(keywordRanges('hello world', 'xyz')).toEqual([]);
    expect(keywordRanges('hello world', '***')).toEqual([]);
    expect(keywordRanges('', 'abc')).toEqual([]);
  });
});
