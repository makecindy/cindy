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

  it('下划线标识符不拆分高亮', () => {
    const text = 'iOS build and ios_build_manifest plus manifest.json';
    const ranges = keywordRanges(text, 'ios_build_manifest');
    expect(ranges.map((r) => text.slice(r.start, r.end))).toEqual(['ios_build_manifest']);
  });

  it('双引号精确短语仅高亮完整短语而不拆分零散词', () => {
    const text = 'login ok then login error and error again';
    const ranges = keywordRanges(text, '"login error"');
    expect(ranges.map((r) => text.slice(r.start, r.end))).toEqual(['login error']);

    const underscoreText = 'iOS build ios_build_manifest manifest';
    const quotedUnderscore = keywordRanges(underscoreText, '"ios_build_manifest"');
    expect(quotedUnderscore.map((r) => underscoreText.slice(r.start, r.end))).toEqual([
      'ios_build_manifest',
    ]);
  });

  it('含标点的整串查询优先整段高亮', () => {
    const text = 'edit Directory.Build.targets now';
    const ranges = keywordRanges(text, 'Directory.Build.targets');
    expect(ranges.map((r) => text.slice(r.start, r.end))).toEqual(['Directory.Build.targets']);
  });

  it('combining mark 下划线、希腊词尾 sigma 与菜单全部匹配查询高亮一致', () => {
    expect(keywordRanges('cafe noise _build', 'cafe\u0301_build')).toEqual([]);
    const combiningText = 'check cafe\u0301_build now';
    expect(
      keywordRanges(combiningText, 'cafe\u0301_build').map((r) => combiningText.slice(r.start, r.end)),
    ).toEqual(['cafe\u0301_build']);

    const greekText = 'prefix ΟΣ login error';
    expect(
      keywordRanges(greekText, '"ΟΣ login error"').map((r) => greekText.slice(r.start, r.end)),
    ).toEqual(['ΟΣ login error']);
    const greekFinalSigma = 'İ prefix ΟΣΑ and οδος suffix';
    expect(
      keywordRanges(greekFinalSigma, 'ΟΣ').map((r) => greekFinalSigma.slice(r.start, r.end)),
    ).toEqual(['ΟΣ', 'ος']);
    expect(
      keywordRanges(greekFinalSigma, 'ΟΔΟΣ').map((r) => greekFinalSigma.slice(r.start, r.end)),
    ).toEqual(['οδος']);
    expect(
      keywordRanges('prefix ΟΔΟΣ suffix', 'οδοσ').map((r) => 'prefix ΟΔΟΣ suffix'.slice(r.start, r.end)),
    ).toEqual(['ΟΔΟΣ']);

    const matchAllText = 'Build step then Directory.Build.targets';
    expect(
      keywordRanges(matchAllText, '+ Directory.Build.targets').map((r) => matchAllText.slice(r.start, r.end)),
    ).toEqual(['Directory.Build.targets']);
    expect(keywordRanges('🔥 error', '+ 🔥')).toEqual([{ start: 0, end: 2 }]);
    expect(keywordRanges('check ALİ profile', 'ali')).toEqual([{ start: 6, end: 9 }]);
    expect(keywordRanges('hello world', '_'.repeat(40_000))).toEqual([]);
  });
});
