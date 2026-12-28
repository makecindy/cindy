import { describe, expect, it } from 'vitest';

import {
  fuseRRF,
  buildFtsMatch,
  buildMessagesFtsMatch,
  buildMessagesFtsPhrase,
  buildCloudHistorySegmentedCjkFtsMatch,
  buildExplicitAllTokensMessagesFtsMatch,
  buildExplicitCloudHistorySegmentedCjkFtsMatch,
  buildExplicitFallbackMessagesFtsMatch,
  buildExplicitMessagesFtsMatch,
  classifyVisibleFtsMatchTier,
  extractMessagesFtsTokens,
  extractSqlLowerLiteralCompoundTokens,
  isSingleCompoundIdentifier,
  visibleTextContainsLiteralQuery,
  visibleTextMatchesAllMessagesFtsTokens,
  visibleTextMatchesMessagesFtsQuery,
  RRF_K,
} from '../chatHistorySearch.pure';

describe('fuseRRF', () => {
  it('空输入返回空数组', () => {
    expect(fuseRRF([], [])).toEqual([]);
  });

  it('仅 FTS arm: 保序, ftsRank 1-based, vectorRank 为 null', () => {
    const out = fuseRRF(['a', 'b', 'c'], []);
    expect(out.map((e) => e.messageId)).toEqual(['a', 'b', 'c']);
    expect(out[0].ftsRank).toBe(1);
    expect(out[1].ftsRank).toBe(2);
    expect(out[0].vectorRank).toBeNull();
    expect(out[0].score).toBeGreaterThan(out[1].score);
    expect(out[1].score).toBeGreaterThan(out[2].score);
  });

  it('仅向量 arm: vectorRank 1-based, ftsRank 为 null', () => {
    const out = fuseRRF([], ['x', 'y']);
    expect(out.map((e) => e.messageId)).toEqual(['x', 'y']);
    expect(out[0].vectorRank).toBe(1);
    expect(out[0].ftsRank).toBeNull();
  });

  it('两路都命中同一 doc: 分数相加, 双 rank 都填', () => {
    const out = fuseRRF(['shared', 'fOnly'], ['shared', 'vOnly']);
    const shared = out.find((e) => e.messageId === 'shared')!;
    expect(shared.ftsRank).toBe(1);
    expect(shared.vectorRank).toBe(1);
    expect(shared.score).toBeCloseTo(2 / (RRF_K + 1), 10);
    expect(out[0].messageId).toBe('shared');
  });

  it('同分按 messageId 字典序兜底(确定性)', () => {
    const out = fuseRRF(['z'], ['a']);
    expect(out[0].score).toBeCloseTo(out[1].score, 10);
    expect(out.map((e) => e.messageId)).toEqual(['a', 'z']);
  });

  it('k 越大, 头部分数越低(平滑)', () => {
    const small = fuseRRF(['a'], [], 1)[0].score;
    const large = fuseRRF(['a'], [], 1000)[0].score;
    expect(small).toBeGreaterThan(large);
  });
});

describe('buildFtsMatch', () => {
  it('英文多词 → OR 连接的引号 token', () => {
    expect(buildFtsMatch('login bug')).toBe('"login" OR "bug"');
  });

  it('去重 token', () => {
    expect(buildFtsMatch('bug bug fix')).toBe('"bug" OR "fix"');
  });

  it('剥离 FTS 操作符 / 标点(防注入与语法错)', () => {
    expect(buildFtsMatch('foo-bar (baz):*')).toBe('"foo" OR "bar" OR "baz"');
  });

  it('纯标点 / 空串 → null(跳过 FTS arm)', () => {
    expect(buildFtsMatch('')).toBeNull();
    expect(buildFtsMatch('   ')).toBeNull();
    expect(buildFtsMatch('-*:()')).toBeNull();
  });

  it('CJK 连续串作为整体 token(unicode61 分词特性)', () => {
    expect(buildFtsMatch('登录报错')).toBe('"登录报错"');
  });

  it('messages_fts 把 CJK run 收成相邻 phrase；默认多词 OR，session_search 显式 AND', () => {
    expect(buildMessagesFtsMatch('登录报错')).toBe('"登 录 报 错"');
    expect(buildMessagesFtsMatch('边界')).toBe('"边 界"');
    expect(buildMessagesFtsMatch('login crash')).toBe('"login" OR "crash"');
    expect(buildMessagesFtsMatch('修复 login 问题')).toBe('"修 复" OR "login" OR "问 题"');
    expect(buildMessagesFtsMatch('login crash', 'AND')).toBe('"login" AND "crash"');
    expect(buildMessagesFtsMatch('修复 login 问题', 'AND')).toBe(
      '"修 复" AND "login" AND "问 题"',
    );
  });

  it('中英混合: 各自成 token', () => {
    expect(buildFtsMatch('修复 login 问题')).toBe('"修复" OR "login" OR "问题"');
  });

  it('token 数封顶 32, 防超长 MATCH', () => {
    const many = Array.from({ length: 50 }, (_, i) => `t${i}`).join(' ');
    const out = buildFtsMatch(many)!;
    expect(out.split(' OR ')).toHaveLength(32);
  });

  it('combining mark / 变体选择符跟着所属 token，不拆成两半', () => {
    expect(buildMessagesFtsMatch('甲́乙')).toBe('"甲́ 乙"');
    expect(buildMessagesFtsMatch('禰\u{E0100}豆子')).toBe('"禰\u{E0100} 豆 子"');
  });

  it('超长连续汉字截成有限 MATCH，不把整段扩进去', () => {
    const out = buildMessagesFtsMatch('边'.repeat(400))!;
    expect(out.length).toBeLessThanOrEqual(2048);
    expect(out.startsWith('"边 ')).toBe(true);
  });

  it('65~256 字连续汉字整段保留，不截成 64 字前缀', () => {
    const query = '边'.repeat(200) + '界';
    expect(buildMessagesFtsMatch(query)).toBe(`"${'边 '.repeat(200)}界"`);
    expect(buildFtsMatch(query)).toBe(`"${query}"`);
  });

  it('超过 256 字的汉字 run 截到上限，只防御绕过 schema 的输入', () => {
    expect(buildMessagesFtsMatch('边'.repeat(300))).toBe(`"${'边 '.repeat(255)}边"`);
  });

  it('超长 Latin / 数字 token 不截断，quoted MATCH 仍是精确命中', () => {
    const hex = 'a'.repeat(128);
    expect(buildMessagesFtsMatch(hex)).toBe(`"${hex}"`);
    expect(buildFtsMatch(hex)).toBe(`"${hex}"`);
  });
});

describe('visibleTextMatchesMessagesFtsQuery', () => {
  it('跨标点的按字 phrase 仍算可见命中', () => {
    expect(visibleTextMatchesMessagesFtsQuery('边，界', '边界')).toBe(true);
    expect(visibleTextMatchesMessagesFtsQuery('登录报错了', '登录')).toBe(true);
  });

  it('可见正文不含 query 时不算命中，即使隐藏字段会 MATCH', () => {
    expect(visibleTextMatchesMessagesFtsQuery('please inspect the billing flow', 'secret')).toBe(
      false,
    );
    expect(visibleTextMatchesMessagesFtsQuery('结论。', 'turn17search1')).toBe(false);
  });

  it('下划线、点号、冒号与连字符标识符保持整体短语，句尾标点不误伤', () => {
    expect(extractMessagesFtsTokens('ios_build_manifest')).toEqual(['ios_build_manifest']);
    expect(extractMessagesFtsTokens('__init__ hotfix')).toEqual(['__init__', 'hotfix']);
    expect(extractMessagesFtsTokens('Directory.Build.targets')).toEqual(['Directory.Build.targets']);
    expect(extractMessagesFtsTokens('maker:get-session std::vector')).toEqual([
      'maker:get-session',
      'std::vector',
    ]);
    expect(extractMessagesFtsTokens('cindy-github v0.1.202-beta .env --force-with-lease :3000')).toEqual([
      'cindy-github',
      'v0.1.202-beta',
      '.env',
      '--force-with-lease',
      ':3000',
    ]);
    expect(extractMessagesFtsTokens('error: timeout done. 1. first a - b ios_build_manifest.')).toEqual([
      'error',
      'timeout',
      'done',
      '1',
      'first',
      'a',
      'b',
      'ios_build_manifest',
    ]);
    expect(extractMessagesFtsTokens('https://api.github.com/makecindy/cindy')).toEqual([
      'https',
      'api.github.com',
      'makecindy',
      'cindy',
    ]);
    expect(buildMessagesFtsMatch('ios_build_manifest')).toBe('"ios build manifest"');
    expect(buildMessagesFtsMatch('ios_build_manifest hotfix')).toBe('"ios build manifest" OR "hotfix"');
    expect(buildMessagesFtsMatch('Directory.Build.targets')).toBe('"Directory Build targets"');
    expect(buildMessagesFtsMatch('maker:get-session')).toBe('"maker get session"');
    expect(buildMessagesFtsMatch('cindy-github')).toBe('"cindy github"');
    expect(buildMessagesFtsMatch('error: timeout')).toBe('"error" OR "timeout"');
    expect(buildMessagesFtsPhrase('Directory.Build.targets')).toBe('"Directory Build targets"');
    expect(isSingleCompoundIdentifier('ios_build_manifest')).toBe(true);
    expect(isSingleCompoundIdentifier('Directory.Build.targets')).toBe(true);
    expect(isSingleCompoundIdentifier('maker:get-session')).toBe(true);
    expect(isSingleCompoundIdentifier('std::vector')).toBe(true);
    expect(isSingleCompoundIdentifier('cindy-github')).toBe(true);
    expect(isSingleCompoundIdentifier('.env')).toBe(true);
    expect(isSingleCompoundIdentifier('--force-with-lease')).toBe(true);
    expect(isSingleCompoundIdentifier(':3000')).toBe(true);
    expect(isSingleCompoundIdentifier('ios_build_manifest hotfix')).toBe(false);
    expect(isSingleCompoundIdentifier('done.')).toBe(false);
    expect(isSingleCompoundIdentifier('error:')).toBe(false);
    expect(isSingleCompoundIdentifier('___')).toBe(false);
    expect(isSingleCompoundIdentifier('---')).toBe(false);
    expect(isSingleCompoundIdentifier('...')).toBe(false);
    expect(isSingleCompoundIdentifier(':::')).toBe(false);
    expect(visibleTextMatchesMessagesFtsQuery('check ios_build_manifest now', 'ios_build_manifest')).toBe(true);
    expect(visibleTextMatchesMessagesFtsQuery('iOS build manifest without underscore', 'ios_build_manifest')).toBe(false);
    expect(visibleTextMatchesMessagesFtsQuery('edit Directory.Build.targets', 'Directory.Build.targets')).toBe(true);
    expect(visibleTextMatchesMessagesFtsQuery('Directory Build targets', 'Directory.Build.targets')).toBe(false);
    expect(visibleTextMatchesMessagesFtsQuery('call maker:get-session', 'maker:get-session')).toBe(true);
    expect(visibleTextMatchesMessagesFtsQuery('maker get session', 'maker:get-session')).toBe(false);
    expect(visibleTextMatchesMessagesFtsQuery('use cindy-github', 'cindy-github')).toBe(true);
    expect(visibleTextMatchesMessagesFtsQuery('use cindy github', 'cindy-github')).toBe(false);
    expect(visibleTextMatchesMessagesFtsQuery('load .env', '.env')).toBe(true);
    expect(visibleTextMatchesMessagesFtsQuery('load env', '.env')).toBe(false);
    expect(visibleTextContainsLiteralQuery('edit Directory.Build.targets', 'directory.build.targets')).toBe(true);
    expect(visibleTextMatchesAllMessagesFtsTokens('Directory and targets for Build', 'Directory Build targets')).toBe(true);
    expect(visibleTextMatchesAllMessagesFtsTokens('Build only', 'Directory Build targets')).toBe(false);
    expect(classifyVisibleFtsMatchTier('hit login error now', 'login error')).toBe(3);
    expect(classifyVisibleFtsMatchTier('login ok then error', 'login error')).toBe(2);
    expect(classifyVisibleFtsMatchTier('login fine', 'login error')).toBe(1);
    expect(classifyVisibleFtsMatchTier('building targets', 'build target', true)).toBe(1);
    expect(classifyVisibleFtsMatchTier('Done.', 'login error')).toBe(0);
  });

  it('显式引号检索按词项构造 FTS5 短语预筛，不拆成零散 OR', () => {
    expect(buildExplicitMessagesFtsMatch([{ text: 'ios_build_manifest' }], 'OR')).toBe(
      '"ios build manifest"*',
    );
    expect(buildExplicitMessagesFtsMatch([{ text: 'ios_build_man' }], 'OR')).toBe(
      '"ios build man"*',
    );
    expect(buildExplicitMessagesFtsMatch([{ text: 'login error' }], 'OR')).toBe('"login error"*');
    expect(buildExplicitMessagesFtsMatch([{ text: '目录太大了，清理一下' }], 'OR')).toBe(
      '"目 录 太 大 了 清 理 一 下"',
    );
    expect(
      buildExplicitMessagesFtsMatch([{ text: 'ios_build_manifest' }, { text: 'hotfix' }], 'OR'),
    ).toBe('"ios build manifest"* OR "hotfix"');
    expect(
      buildExplicitMessagesFtsMatch([{ text: 'ios_build_manifest' }, { text: 'hotfix' }], 'AND'),
    ).toBe('"ios build manifest"* AND "hotfix"');
    expect(buildExplicitMessagesFtsMatch([{ text: 'running' }], 'OR')).toBe('"running"');
    expect(buildExplicitMessagesFtsMatch([{ text: '🔥' }, { text: 'cache' }], 'OR')).toBeNull();
    expect(buildExplicitMessagesFtsMatch([{ text: '🔥' }, { text: 'cache' }], 'AND')).toBe('"cache"');
    expect(buildExplicitAllTokensMessagesFtsMatch([{ text: 'login error' }], 'AND')).toBe(
      '"login" AND "error"',
    );
    expect(buildExplicitAllTokensMessagesFtsMatch([{ text: 'login error' }], 'OR')).toBe(
      '"login" AND "error"',
    );
    expect(
      buildExplicitAllTokensMessagesFtsMatch([{ text: 'login error' }, { text: 'disk full' }], 'OR'),
    ).toBe('("login" AND "error") OR ("disk" AND "full")');
    expect(
      buildExplicitAllTokensMessagesFtsMatch([{ text: 'login error' }, { text: 'cache' }], 'AND'),
    ).toBe('"login" AND "error" AND "cache"');
    expect(buildExplicitAllTokensMessagesFtsMatch([{ text: '🔥' }, { text: 'cache' }], 'OR')).toBeNull();
    expect(buildExplicitFallbackMessagesFtsMatch([{ text: 'os_build_manifest' }], 'OR')).toBe(
      '"os" OR "build" OR "manifest"',
    );
    expect(
      buildExplicitFallbackMessagesFtsMatch([{ text: 'foo runn' }, { text: 'cache' }], 'AND'),
    ).toBe('("foo" OR "runn") AND "cache"');
    expect(buildExplicitFallbackMessagesFtsMatch([{ text: '🔥' }, { text: 'cache' }], 'OR')).toBeNull();
    const repeatedEchoNeedle = `${'echo '.repeat(32)}needle`;
    expect(buildExplicitAllTokensMessagesFtsMatch([{ text: repeatedEchoNeedle }], 'AND')).toBe(
      '"echo" AND "needle"',
    );
    expect(buildExplicitFallbackMessagesFtsMatch([{ text: repeatedEchoNeedle }], 'OR')).toBe(
      '"echo" OR "needle"',
    );
  });

  it('超长复合标识符在完整子词边界截断且纯连接符长串保持线性返回空', () => {
    for (const sep of ['_', '.', ':', '-'] as const) {
      const overlong = `foo${sep}${'a'.repeat(253)}`;
      expect(extractMessagesFtsTokens(overlong)).toEqual(['foo']);
      expect(buildMessagesFtsMatch(overlong)).toBe('"foo"');
      expect(extractMessagesFtsTokens(sep.repeat(40_000))).toEqual([]);
      expect(extractMessagesFtsTokens(`${sep.repeat(300)}a`)).toEqual([]);
    }
    expect(
      extractSqlLowerLiteralCompoundTokens(
        'IOS_Build_Manifest Directory.Build.targets Maker:Get-Session 中文-Tag Ü-Build',
      ),
    ).toEqual([
      'ios_build_manifest',
      'directory.build.targets',
      'maker:get-session',
      '中文-tag',
    ]);
  });

  it('显式引号中英混排短语保留外置前缀星号，超长截断时抑制星号并按汉/非汉边界拆分兜底', () => {
    expect(buildMessagesFtsPhrase('登录err', { prefix: true })).toBe('"登 录 err"*');
    expect(buildMessagesFtsPhrase('登e', { prefix: true })).toBe('"登 e"*');
    expect(buildMessagesFtsPhrase('登录12', { prefix: true })).toBe('"登 录 12"*');
    expect(buildMessagesFtsPhrase('running', { prefix: true })).toBe('"running"');
    expect(buildMessagesFtsPhrase('登录失败', { prefix: true })).toBe('"登 录 失 败"');
    expect(buildMessagesFtsPhrase('登录err ', { prefix: true })).toBe('"登 录 err"');
    const tokenCapTruncated = buildMessagesFtsPhrase(`${'token '.repeat(40)}tail`, { prefix: true })!;
    expect(tokenCapTruncated.endsWith('*')).toBe(false);
    const charCapTruncated = buildMessagesFtsPhrase(`${`${'a'.repeat(200)} `.repeat(12)}tail`, {
      prefix: true,
    })!;
    expect(charCapTruncated.length).toBeLessThanOrEqual(2048);
    expect(charCapTruncated.endsWith('*')).toBe(false);

    expect(buildExplicitFallbackMessagesFtsMatch([{ text: '登录err' }], 'OR')).toBe(
      '"登 录" OR "err"',
    );
    expect(buildExplicitFallbackMessagesFtsMatch([{ text: '甲\u0301err' }], 'OR')).toBe(
      '"甲\u0301" OR "err"',
    );
    expect(buildExplicitFallbackMessagesFtsMatch([{ text: '登录失败' }], 'OR')).toBe(
      '"登 录 失 败"',
    );
    expect(buildCloudHistorySegmentedCjkFtsMatch(['登录', 'login'])).toBe('"登" AND "录"');
    expect(buildCloudHistorySegmentedCjkFtsMatch(['中文_测试'])).toBe('"中" AND "文" AND "测" AND "试"');
    expect(buildCloudHistorySegmentedCjkFtsMatch(['登登'])).toBe('"登"');
    expect(buildExplicitCloudHistorySegmentedCjkFtsMatch([{ text: 'err登录err' }], 'OR')).toBe(
      '"err"* AND "登" AND "录"',
    );
    expect(buildExplicitCloudHistorySegmentedCjkFtsMatch([{ text: 'wide' }], 'AND')).toBeNull();
  });

  it('希腊终结 sigma 在可见校验与分层打分中与 FTS5 折叠一致', () => {
    expect(visibleTextMatchesMessagesFtsQuery('οσ', 'ΟΣ')).toBe(true);
    expect(visibleTextMatchesMessagesFtsQuery('ΟΣ', 'οσ')).toBe(true);
    expect(visibleTextContainsLiteralQuery('ΟΣΑ', 'ΟΣ')).toBe(true);
    expect(classifyVisibleFtsMatchTier('follow οδος route', 'ΟΔΟΣ')).toBe(3);
    expect(classifyVisibleFtsMatchTier('follow ΟΔΟΣ route', 'οδοσ')).toBe(3);
  });
});
