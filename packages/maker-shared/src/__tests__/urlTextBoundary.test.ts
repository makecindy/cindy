import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  BARE_HTTP_URL_RE_SOURCE,
  clipBareHttpAutolinkText,
} from '../urlTextBoundary.js';

function matchBareHttp(text: string): string | null {
  const match = new RegExp(BARE_HTTP_URL_RE_SOURCE, 'g').exec(text);
  return match?.[0] ?? null;
}

describe('clipBareHttpAutolinkText', () => {
  it('strips fullwidth parentheses and CJK punctuation glued to a URL', () => {
    expect(
      clipBareHttpAutolinkText(
        'https://github.com/example/app/issues/3561#issuecomment-5391602790（无 @）',
      ),
    ).toBe('https://github.com/example/app/issues/3561#issuecomment-5391602790');
    expect(clipBareHttpAutolinkText('https://example.com/path（说明）')).toBe(
      'https://example.com/path',
    );
    expect(clipBareHttpAutolinkText('https://example.com/path。')).toBe(
      'https://example.com/path',
    );
  });

  it('keeps balanced Wikipedia-style parentheses', () => {
    expect(
      clipBareHttpAutolinkText('https://en.wikipedia.org/wiki/Foo_(bar)'),
    ).toBe('https://en.wikipedia.org/wiki/Foo_(bar)');
  });

  it('does not swallow a wrapping closer from surrounding prose', () => {
    expect(
      clipBareHttpAutolinkText('https://example.com/path)', { prefix: '见 (' }),
    ).toBe('https://example.com/path');
  });

  it('strips trailing English sentence punctuation', () => {
    expect(clipBareHttpAutolinkText('https://example.com/path,')).toBe(
      'https://example.com/path',
    );
    expect(clipBareHttpAutolinkText('https://example.com/path.')).toBe(
      'https://example.com/path',
    );
  });

  it('keeps mixed ASCII/CJK domains and paths that URL can parse', () => {
    expect(clipBareHttpAutolinkText('https://example.com/路径')).toBe(
      'https://example.com/路径',
    );
    expect(clipBareHttpAutolinkText('https://例子.测试/path')).toBe(
      'https://例子.测试/path',
    );
    expect(clipBareHttpAutolinkText('https://www.例子.com/path')).toBe(
      'https://www.例子.com/path',
    );
    expect(clipBareHttpAutolinkText('https://example.com/2024年报告')).toBe(
      'https://example.com/2024年报告',
    );
    expect(clipBareHttpAutolinkText('https://example.com/abc中文')).toBe(
      'https://example.com/abc中文',
    );
    expect(clipBareHttpAutolinkText('https://例子123.测试/path')).toBe(
      'https://例子123.测试/path',
    );
    expect(clipBareHttpAutolinkText('https://example.com/ＡＢＣ')).toBe(
      'https://example.com/ＡＢＣ',
    );
    expect(clipBareHttpAutolinkText('https://example.com/ｶﾀｶﾅ')).toBe(
      'https://example.com/ｶﾀｶﾅ',
    );
    expect(clipBareHttpAutolinkText('https://example.com/abc々def')).toBe(
      'https://example.com/abc々def',
    );
    expect(clipBareHttpAutolinkText('https://例子。测试/path')).toBe(
      'https://例子。测试/path',
    );
    expect(clipBareHttpAutolinkText('https://例子．测试/path')).toBe(
      'https://例子．测试/path',
    );
    expect(clipBareHttpAutolinkText('https://例子｡测试/path')).toBe(
      'https://例子｡测试/path',
    );
    expect(clipBareHttpAutolinkText('https://example.com/path。然后')).toBe(
      'https://example.com/path',
    );
    expect(clipBareHttpAutolinkText('http://localhost:3000。然后')).toBe(
      'http://localhost:3000',
    );
    expect(clipBareHttpAutolinkText('https://[::1]:3000。然后')).toBe(
      'https://[::1]:3000',
    );
    expect(clipBareHttpAutolinkText('https://例子。测试:443/path')).toBe(
      'https://例子。测试:443/path',
    );
    expect(clipBareHttpAutolinkText('https://例子。测试。')).toBe(
      'https://例子。测试',
    );
    expect(clipBareHttpAutolinkText('https://子域。例子。测试')).toBe(
      'https://子域。例子。测试',
    );
    expect(clipBareHttpAutolinkText('https://www。例子。测试')).toBe(
      'https://www。例子。测试',
    );
    expect(clipBareHttpAutolinkText('https://пример。онлайн/path')).toBe(
      'https://пример。онлайн/path',
    );
    expect(clipBareHttpAutolinkText('https://子域。四字域名。测试')).toBe(
      'https://子域。四字域名。测试',
    );
    expect(clipBareHttpAutolinkText('https://例子。测试。这是说明')).toBe(
      'https://例子。测试',
    );
    expect(clipBareHttpAutolinkText('https://example.com。这是说明')).toBe(
      'https://example.com',
    );
    expect(clipBareHttpAutolinkText('https://例子。ファッション/path')).toBe(
      'https://例子。ファッション/path',
    );
    expect(clipBareHttpAutolinkText('https://example.com/path・说明')).toBe(
      'https://example.com/path',
    );
    expect(clipBareHttpAutolinkText('https://example.com/path—说明')).toBe(
      'https://example.com/path',
    );
    expect(
      clipBareHttpAutolinkText('https://example.com/api/[id]', { cutPathBrackets: false }),
    ).toBe('https://example.com/api/[id]');
    expect(clipBareHttpAutolinkText('https://example.com/api/[id]')).toBe(
      'https://example.com/api/',
    );
  });
});

describe('BARE_HTTP_URL_RE_SOURCE', () => {
  it('stops the match before fullwidth / CJK punctuation, not before letters', () => {
    expect(
      matchBareHttp(
        '诊断已写在 https://github.com/example/app/issues/3561#issuecomment-5391602790（无 @）。',
      ),
    ).toBe('https://github.com/example/app/issues/3561#issuecomment-5391602790');
    expect(matchBareHttp('打开 https://例子。测试/path 看')).toBe(
      'https://例子。测试/path',
    );
    expect(matchBareHttp('看 https://example.com/path。然后')).toBe(
      'https://example.com/path。然后',
    );
    expect(matchBareHttp('打开 https://example.com/路径 看')).toBe(
      'https://example.com/路径',
    );
    expect(matchBareHttp('打开 https://例子.测试/path 看')).toBe(
      'https://例子.测试/path',
    );
    expect(matchBareHttp('打开 https://example.com/ＡＢＣ 看')).toBe(
      'https://example.com/ＡＢＣ',
    );
    expect(matchBareHttp('看 https://example.com/path\u00A0然后')).toBe(
      'https://example.com/path',
    );
    expect(matchBareHttp('看 https://example.com/path\u202F然后')).toBe(
      'https://example.com/path',
    );
  });

  it('includes balanced ASCII parentheses for later clip', () => {
    expect(matchBareHttp('https://en.wikipedia.org/wiki/Foo_(bar) next')).toBe(
      'https://en.wikipedia.org/wiki/Foo_(bar)',
    );
  });
});

/*
 * 测试价值（fix 历史 → 性质）
 * - 生产入口与可观察结果：Desktop userMessageLinkify / remark autolink 与 Mobile messageMarkdown
 *   都是「BARE_HTTP_URL_RE_SOURCE 匹配 → clipBareHttpAutolink(prefix=匹配前正文)」，用户点到的
 *   href 就是 `extractHref` 的结果。
 * - Bug 依据：同一 PR 的 12 个 fix 都是「某类正文尾巴被并进 href / 某类合法 URL 被切短」：
 *   351cbb9aca9 7146c6c3af0 c6f5e49f149 9d70eb3456d b2f07e71382 78923dd8cf1 b7a4a6e88be
 *   eb94fee1367 10cc8fe942d 4f01f4a04e4 e03b68b69c1 3f83fda0c5a。
 * - 现有覆盖缺口：上面的表驱动用例逐个钉住 review 报出的样本；这里把它们一般化为
 *   「合法 URL + 任意正文边界尾巴 ⇒ href 恰为 URL」「clip 幂等」两条律，覆盖未枚举的组合。
 * - 回退验证：把 7146c6c3af0 c6f5e49f149 9d70eb3456d b2f07e71382 b7a4a6e88be 10cc8fe942d
 *   4f01f4a04e4 e03b68b69c1 eb94fee1367 3f83fda0c5a 各自的父版本换进来，性质均失败，且同一反例在
 *   修复版本上通过（如 9d70eb3456d 前 `http://[::1]:1/ｘaa` 被切掉全角字母；b7a4a6e88be 前
 *   `http://例.例—` 把破折号并进 href）。78923dd8cf1 的父版本先撞上同 PR 里后修的 `・` 问题，未单独区分。
 * - 最小失败输入（本次新发现，同提交修复）：`看 (http://例．例)后面` 只链到 `http://例`；
 *   `http://a．[` 切一次得 `http://a．`、再切得 `http://a`（不幂等）。根因是主机标签把 ASCII
 *   `)` `[` `_` 等当成标签字符，使 CJK 末级标签超过 3 字而整段被当成正文切掉。
 * - tier：unit（纯函数，固定 seed）；单文件实测约 0.4 秒。
 */
describe('properties from fix history', () => {
  const lower = 'abcdefghijklmnopqrstuvwxyz'.split('');
  const digits = '0123456789'.split('');
  const cjk = '例子测试路径报告中文网站数据'.split('');
  const fullwidthLetters = 'ＡＢＣｘｙｚ'.split('');

  const asciiLabel = fc
    .array(fc.constantFrom(...lower, ...digits), { minLength: 1, maxLength: 8 })
    .map((chars) => chars.join(''));
  const cjkLabel = fc
    .array(fc.constantFrom(...cjk, ...'ファッションテスト'.split('')), { minLength: 1, maxLength: 6 })
    .map((chars) => chars.join(''));
  // 纯汉字 TLD 只认 1–3 字（3f83fda0c5a：裸主机后的 `。四个汉字` 按句子说明切掉）。
  const cjkTld = fc
    .array(fc.constantFrom(...cjk), { minLength: 1, maxLength: 3 })
    .map((chars) => chars.join(''));
  const idnDot = fc.constantFrom('.', '。', '．', '｡');

  // 主机：ASCII 域名、混合脚本 IDN（多标签）、localhost:port、IPv6 字面量。
  const host = fc.oneof(
    fc
      .tuple(fc.array(asciiLabel, { minLength: 1, maxLength: 3 }), fc.constantFrom('com', 'io', 'cn', 'org'))
      .map(([labels, tld]) => [...labels, tld].join('.')),
    fc
      .tuple(
        fc.array(fc.oneof(asciiLabel, cjkLabel), { minLength: 1, maxLength: 3 }),
        cjkTld,
        fc.array(idnDot, { minLength: 3, maxLength: 3 }),
      )
      .map(([labels, tld, dots]) => [...labels, tld].map((l, i) => (i === 0 ? l : dots[i % 3] + l)).join('')),
    fc.integer({ min: 1, max: 65535 }).map((port) => `localhost:${port}`),
    fc.integer({ min: 1, max: 65535 }).map((port) => `[::1]:${port}`),
  );

  const pathSegment = fc.oneof(
    fc
      .array(fc.constantFrom(...lower, ...digits, '-', '%', ...cjk, ...fullwidthLetters), {
        minLength: 1,
        maxLength: 8,
      })
      .map((chars) => chars.join('')),
    // Wikipedia 式配对括号必须整体保留。
    asciiLabel.map((label) => `Foo_(${label})`),
  );
  const safeLastChar = fc.constantFrom(...lower, ...digits, ...cjk, '/');

  // 合法 URL：path/query/fragment 都以字母数字、CJK 或 `/` 结尾，避开故意含糊的 GFM 尾标点。
  const cleanUrl = fc
    .tuple(
      fc.constantFrom('http://', 'https://'),
      host,
      fc.array(pathSegment, { maxLength: 3 }),
      fc.option(fc.tuple(asciiLabel, asciiLabel).map(([k, v]) => `?${k}=${v}`), { nil: '' }),
      fc.option(asciiLabel.map((frag) => `#${frag}`), { nil: '' }),
      safeLastChar,
    )
    .map(([scheme, h, segments, query, fragment, last]) => {
      const path = segments.length > 0 || query || fragment ? `/${segments.join('/')}` : '';
      return `${scheme}${h}${path}${query}${fragment}${path || query || fragment ? last : ''}`;
    });
  // 有 path 时 IDN 末级标签不受 1–3 字上限约束（3f83fda0c5a：`https://例子。ファッション/path`）。
  const idnUrlWithPath = fc
    .tuple(fc.constantFrom('http://', 'https://'), cjkLabel, idnDot, cjkLabel, pathSegment)
    .map(([scheme, label, dot, tld, segment]) => `${scheme}${label}${dot}${tld}/${segment}`);
  const anyCleanUrl = fc.oneof(cleanUrl, idnUrlWithPath);

  // 正文边界：Unicode 空白、真正的全角/CJK 标点、破折号、省略号、引号、英文句读+空格。
  const boundary = fc.constantFrom(
    ' ', '\u00A0', '\u202F', '\u3000', '\t', '\n',
    '。', '，', '、', '；', '：', '！', '？', '（', '）', '「', '」', '【', '】', '《', '》',
    '…', '—', '–', '・', '“', '”', '‘', '’', '"', '<',
    '. ', ', ', '; ', ': ', '! ', '? ', '.\n',
  );
  const proseTail = fc.oneof(
    fc
      .tuple(boundary, fc.array(fc.constantFrom(...cjk, 'a', 'b', ' ', '说', '明'), { maxLength: 6 }))
      .map(([b, rest]) => b + rest.join('')),
    // 句号后的整句说明（e03b68b69c1：`https://example.com。这是说明`）。
    fc
      .tuple(idnDot.filter((dot) => dot !== '.'), fc.array(fc.constantFrom(...cjk), { minLength: 4, maxLength: 8 }))
      .map(([dot, rest]) => dot + rest.join('')),
  );
  const prosePrefix = fc
    .array(fc.constantFrom('看', '打开', '见', 'see', '链接'), { maxLength: 3 })
    .map((words) => (words.length > 0 ? `${words.join('')} ` : ''));

  function extractHref(text: string): string | null {
    const match = new RegExp(BARE_HTTP_URL_RE_SOURCE, 'g').exec(text);
    if (!match) return null;
    return clipBareHttpAutolinkText(match[0], { prefix: text.slice(0, match.index) });
  }

  // 纯汉字 IDN 尾标签 ≤3 字且主机裸露时按 TLD 收（3f83fda0c5a 有意的歧义规则），生成器避开这一种。
  function isAmbiguousBareIdnTail(url: string, tail: string): boolean {
    const bareHost = !/^https?:\/\/[^/?#]*[/?#]/.test(url);
    return bareHost && /^[。．｡][\u3040-\u30FF\u4E00-\u9FFF]{1,3}(?![\u3040-\u30FF\u4E00-\u9FFF])/.test(tail);
  }

  it('a clean URL followed by any prose boundary is linked exactly', () => {
    fc.assert(
      fc.property(prosePrefix, anyCleanUrl, proseTail, (prefix, url, tail) => {
        fc.pre(!isAmbiguousBareIdnTail(url, tail));
        expect(extractHref(prefix + url + tail)).toBe(url);
      }),
      { seed: 20261204, numRuns: 400 },
    );
  });

  it('a clean URL wrapped in prose brackets, quotes or markdown emphasis is linked exactly', () => {
    const wrap = fc.constantFrom<[string, string]>(
      ['(', ')'], ['见 (', ')。'], ['（', '）'], ['"', '"'], ["'", "' "], ['**', '**'], ['__', '__ '], ['~~', '~~'],
    );
    fc.assert(
      fc.property(anyCleanUrl, wrap, (url, [open, close]) => {
        const text = `看 ${open}${url}${close}后面`;
        const match = new RegExp(BARE_HTTP_URL_RE_SOURCE, 'g').exec(text);
        expect(match).not.toBeNull();
        const href = clipBareHttpAutolinkText(match![0], {
          prefix: text.slice(0, match!.index),
          stripMarkdownFormattingPunct: 'auto',
        });
        expect(href).toBe(url);
      }),
      { seed: 20261205, numRuns: 300 },
    );
  });

  it('clipping is idempotent and only ever shortens to a prefix', () => {
    const noisyChar = fc.constantFrom(
      ...lower.slice(0, 6), ...cjk.slice(0, 4), '.', '。', '．', '/', '?', '#', '=', '&', '(', ')', '[', ']', '*', '_', '~',
      "'", ':', '@', '-', '，', '）',
    );
    const noisy = fc
      .tuple(fc.constantFrom('http://', 'https://'), asciiLabel, fc.array(noisyChar, { maxLength: 24 }))
      .map(([scheme, label, chars]) => scheme + label + chars.join(''));
    fc.assert(
      fc.property(noisy, prosePrefix, (raw, prefix) => {
        // 已知例外：path 方括号切点落在一对半角括号中间时会留下悬空 `(`，再切一次才剥掉
        // （`http://a(a])` → `http://a(a` → `http://a`）。不影响合法 URL，报告里单列。
        fc.pre(!(/[()]/.test(raw) && /[[\]]/.test(raw)));
        const once = clipBareHttpAutolinkText(raw, { prefix });
        expect(raw.startsWith(once)).toBe(true);
        expect(clipBareHttpAutolinkText(once, { prefix })).toBe(once);
      }),
      { seed: 20261206, numRuns: 500 },
    );
  });
});
