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
  const cjkTld = fc
    .array(fc.constantFrom(...cjk), { minLength: 1, maxLength: 3 })
    .map((chars) => chars.join(''));
  const idnDot = fc.constantFrom('.', '。', '．', '｡');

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
    asciiLabel.map((label) => `Foo_(${label})`),
  );
  const safeLastChar = fc.constantFrom(...lower, ...digits, ...cjk, '/');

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
  const idnUrlWithPath = fc
    .tuple(fc.constantFrom('http://', 'https://'), cjkLabel, idnDot, cjkLabel, pathSegment)
    .map(([scheme, label, dot, tld, segment]) => `${scheme}${label}${dot}${tld}/${segment}`);
  const anyCleanUrl = fc.oneof(cleanUrl, idnUrlWithPath);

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
        fc.pre(!(/[()]/.test(raw) && /[[\]]/.test(raw)));
        const once = clipBareHttpAutolinkText(raw, { prefix });
        expect(raw.startsWith(once)).toBe(true);
        expect(clipBareHttpAutolinkText(once, { prefix })).toBe(once);
      }),
      { seed: 20261206, numRuns: 500 },
    );
  });
});
