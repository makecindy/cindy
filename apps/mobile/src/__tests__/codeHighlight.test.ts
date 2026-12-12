import { describe, expect, it } from 'vitest';

import {
  CODE_HIGHLIGHT_LIMITS,
  tokenizeCode,
  type CodeToken,
  type CodeTokenKind,
} from '@/session/codeHighlight';

function kindTexts(tokens: readonly CodeToken[], kind: CodeTokenKind): string[] {
  return tokens.filter((t) => t.kind === kind).map((t) => t.text);
}

function assertLossless(source: string, language?: string): CodeToken[] {
  const tokens = tokenizeCode(source, language);
  expect(tokens.map((t) => t.text).join('')).toBe(source);
  return tokens;
}

describe('tokenizeCode · 无损与基本分类', () => {
  it('任何语言下拼回 token 都等于原文(不吞字、不重复)', () => {
    const samples: [string, string | undefined][] = [
      ['const a = 1; // hi', 'ts'],
      ['def f(x):\n    return x # c', 'python'],
      ['SELECT * FROM t WHERE a = 1 -- c', 'sql'],
      ['.a { color: red; /* c */ }', 'css'],
      ['<div class="x"><!-- c --></div>', 'html'],
      ['{"a": 1, "b": null}', 'json'],
      ['echo "hi" # c', 'bash'],
      ['无语言标注的文本 `x` 123', undefined],
      ['', 'ts'],
      ['\n\n', 'ts'],
    ];
    for (const [src, lang] of samples) assertLossless(src, lang);
  });

  it('js/ts:关键字、字符串、数字、注释、函数名各归其类', () => {
    const tokens = assertLossless(
      'const n = 42;\n// 说明\nfunction run(a) { return "s"; }',
      'ts',
    );
    expect(kindTexts(tokens, 'keyword')).toEqual(expect.arrayContaining(['const', 'function', 'return']));
    expect(kindTexts(tokens, 'number')).toContain('42');
    expect(kindTexts(tokens, 'comment')).toContain('// 说明');
    expect(kindTexts(tokens, 'string')).toContain('"s"');
    expect(kindTexts(tokens, 'function')).toContain('run');
  });

  it('块注释与未闭合块注释都吃到正确边界', () => {
    const closed = assertLossless('a /* c1 */ b', 'ts');
    expect(kindTexts(closed, 'comment')).toEqual(['/* c1 */']);
    const open = assertLossless('a /* 未闭合', 'ts');
    expect(kindTexts(open, 'comment')).toEqual(['/* 未闭合']);
  });

  it('未闭合的单/双引号只吃到行尾,不把后续整块染成字符串', () => {
    const tokens = assertLossless('a = "未闭合\nconst b = 1', 'ts');
    const strings = kindTexts(tokens, 'string');
    expect(strings).toEqual(['"未闭合']);
    expect(kindTexts(tokens, 'keyword')).toContain('const');
  });

  it('模板字符串可以跨行', () => {
    const tokens = assertLossless('const t = `a\nb`;', 'ts');
    expect(kindTexts(tokens, 'string')).toEqual(['`a\nb`']);
  });

  it('转义引号不提前结束字符串', () => {
    const tokens = assertLossless('const s = "a\\"b";', 'ts');
    expect(kindTexts(tokens, 'string')).toEqual(['"a\\"b"']);
  });

  it('python / bash 用 # 行注释,而不是 //', () => {
    const py = assertLossless('x = 1 # 注释', 'python');
    expect(kindTexts(py, 'comment')).toEqual(['# 注释']);
    const sh = assertLossless('ls -al # 注释', 'bash');
    expect(kindTexts(sh, 'comment')).toEqual(['# 注释']);
  });

  it('sql 关键字大小写不敏感,用 -- 行注释', () => {
    const tokens = assertLossless('select A from T -- c', 'sql');
    expect(kindTexts(tokens, 'keyword')).toEqual(expect.arrayContaining(['select', 'from']));
    expect(kindTexts(tokens, 'comment')).toEqual(['-- c']);
  });

  it('json 不把 // 当注释(JSON 无注释语法),url 里的 // 也不吞', () => {
    const tokens = assertLossless('{"u": "http://a.com"}', 'json');
    expect(kindTexts(tokens, 'comment')).toEqual([]);
    expect(kindTexts(tokens, 'property')).toEqual(['"u"']);
    expect(kindTexts(tokens, 'string')).toEqual(['"http://a.com"']);
  });

  it('未知语言退化为通用词法:仍认字符串 / 数字 / 注释', () => {
    const tokens = assertLossless('foo "bar" 12 # c', 'no-such-lang');
    expect(kindTexts(tokens, 'string')).toEqual(['"bar"']);
    expect(kindTexts(tokens, 'number')).toEqual(['12']);
    expect(kindTexts(tokens, 'comment')).toEqual(['# c']);
  });

  it('相邻同类片段被合并,不产生碎片节点', () => {
    const tokens = tokenizeCode('a b c d', 'ts');
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toEqual({ text: 'a b c d', kind: 'plain' });
  });

  it('中文与 emoji 不被拆坏', () => {
    const src = 'const 名字 = "值 🎉"; // 说明';
    const tokens = assertLossless(src, 'ts');
    expect(kindTexts(tokens, 'string')).toEqual(['"值 🎉"']);
  });
});

describe('tokenizeCode · 属性名(hljs attr 对应类)', () => {
  it('对象字面量的裸 key 归为 property', () => {
    const tokens = assertLossless(
      'markdownInlineCode: {\n  fontFamily: monoFont,\n  fontSize: typeScale.bodySmall,\n}',
      'ts',
    );
    expect(kindTexts(tokens, 'property')).toEqual(
      expect.arrayContaining(['markdownInlineCode', 'fontFamily', 'fontSize']),
    );
    expect(kindTexts(tokens, 'property')).not.toContain('monoFont');
  });

  it('JSON 的带引号 key 归为 property,值仍是 string', () => {
    const tokens = assertLossless('{"name": "cindy", "n": 1}', 'json');
    expect(kindTexts(tokens, 'property')).toEqual(['"name"', '"n"']);
    expect(kindTexts(tokens, 'string')).toEqual(['"cindy"']);
    expect(kindTexts(tokens, 'number')).toEqual(['1']);
  });

  it('css 属性名与 yaml 键都归为 property', () => {
    const css = assertLossless('.a { color: red; }', 'css');
    expect(kindTexts(css, 'property')).toContain('color');
    const yaml = assertLossless('name: cindy\nport: 8081', 'yaml');
    expect(kindTexts(yaml, 'property')).toEqual(expect.arrayContaining(['name', 'port']));
  });

  it('`::` 作用域符不算属性名(Rust / C++)', () => {
    const tokens = assertLossless('std::vec::Vec', 'rust');
    expect(kindTexts(tokens, 'property')).toEqual([]);
  });

  it('关键字优先于属性名(switch 的 default:)', () => {
    const tokens = assertLossless('switch (x) { default: break; }', 'ts');
    expect(kindTexts(tokens, 'keyword')).toEqual(expect.arrayContaining(['switch', 'default', 'break']));
    expect(kindTexts(tokens, 'property')).toEqual([]);
  });
});

describe('tokenizeCode · 大代码块的着色预算', () => {
  it('超长源码整块退回单个 plain token(连分词都不做)', () => {
    const long = 'const a = 1; // c\n'.repeat(
      Math.ceil((CODE_HIGHLIGHT_LIMITS.maxSource + 1000) / 18),
    );
    expect(long.length).toBeGreaterThan(CODE_HIGHLIGHT_LIMITS.maxSource);

    const tokens = assertLossless(long, 'ts');
    expect(tokens).toHaveLength(1);
    expect(tokens[0].kind).toBe('plain');
  });

  it('刚好在长度预算内的源码仍然着色(阈值不过度保守)', () => {
    const unit = 'const a = 1;\n';
    const within = unit.repeat(Math.floor(CODE_HIGHLIGHT_LIMITS.maxSource / unit.length / 2));
    expect(within.length).toBeLessThanOrEqual(CODE_HIGHLIGHT_LIMITS.maxSource);

    const tokens = assertLossless(within, 'ts');
    expect(kindTexts(tokens, 'keyword').length).toBeGreaterThan(0);
  });

  it('token 极密的短源码按 token 数收口,剩余部分并成 plain', () => {
    let dense = '';
    for (let n = 0; dense.length < CODE_HIGHLIGHT_LIMITS.maxSource - 20; n += 1) {
      dense += `a${n}:${n},`;
    }
    expect(dense.length).toBeLessThanOrEqual(CODE_HIGHLIGHT_LIMITS.maxSource);

    const tokens = assertLossless(dense, 'ts');
    expect(tokens.length).toBeLessThanOrEqual(CODE_HIGHLIGHT_LIMITS.maxTokens + 1);
    expect(tokens[tokens.length - 1].kind).toBe('plain');
  });
});

describe('代码块着色 span 的取用方式(源码守护)', () => {
  it('HighlightedCodeText 的调用点必须用 spanFor(...) 提供 SpanComponent', async () => {
    const { readFile } = await import('node:fs/promises');
    const { fileURLToPath } = await import('node:url');
    const path = fileURLToPath(new URL('../session/MessageRenderer.tsx', import.meta.url));
    const src = await readFile(path, 'utf8');

    const callSites = src.match(/<HighlightedCodeText[\s\S]*?\/>/g) ?? [];
    expect(callSites.length, '找不到 HighlightedCodeText 的调用点(重构后请同步本测试)')
      .toBeGreaterThan(0);
    for (const site of callSites) {
      expect(site, 'SpanComponent 必须来自 spanFor(...),不能直接传 RN Text')
        .toMatch(/SpanComponent=\{spanFor\(/);
    }
  });
});
