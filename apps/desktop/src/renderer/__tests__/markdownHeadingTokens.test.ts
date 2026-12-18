import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SOURCE = readFileSync(
  resolve(__dirname, '../components/chat/MarkdownRenderer.tsx'),
  'utf8',
);

function classNameFor(tag: string): string {
  const match = new RegExp(`<${tag} className="([^"]*)"`).exec(SOURCE);
  if (!match) throw new Error(`no <${tag} className="..."> found in MarkdownRenderer.tsx`);
  return match[1];
}

const TYPOGRAPHY_CLASS = /^(text-\d|text-\[\d|font-|leading-|my-|mt-|mb-|tracking-)/;
const colorClass = (token: string) => ['text', '-[var(', token, ')]'].join('');

describe('Markdown 标题 · h1–h3 排版 class 冻结', () => {
  it.each([
    ['h1', 'my-3 text-20 leading-[1.4] font-medium', '--md-h1-fg'],
    ['h2', 'my-3 text-18 leading-[1.556] font-medium', '--md-h2-fg'],
    ['h3', 'my-2 text-16 leading-[1.5] font-medium', '--md-h3-fg'],
  ])('%s 保持原排版并只追加颜色 token', (tag, typography, token) => {
    expect(classNameFor(tag)).toBe(`${typography} ${colorClass(token)}`);
  });
});

describe('Markdown 标题 · h4–h6 只带颜色', () => {
  it.each([
    ['h4', '--md-h4-fg'],
    ['h5', '--md-h5-fg'],
    ['h6', '--md-h6-fg'],
  ])('%s 的 class 只有颜色 token', (tag, token) => {
    expect(classNameFor(tag)).toBe(colorClass(token));
  });

  it.each(['h4', 'h5', 'h6'])(
    '%s 不引入任何字号 / 字重 / 行高 / 间距 class（引入前它们走原生继承）',
    (tag) => {
      const offenders = classNameFor(tag)
        .split(/\s+/)
        .filter((c) => TYPOGRAPHY_CLASS.test(c));
      expect(offenders).toEqual([]);
    },
  );
});

it('Markdown 内容 strong 使用绝对700；不追加字号、行高或间距', () => {
  expect(classNameFor('strong')).toBe('font-bold text-[var(--md-strong-fg)]');
  expect(classNameFor('strong').split(/\s+/).filter((c) => TYPOGRAPHY_CLASS.test(c))).toEqual(['font-bold']);
});

describe('Markdown 标题 · 颜色一律走 token,不出现硬编码色值', () => {
  it.each(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong'])(
    '%s 不出现 hex / rgb 硬编码（DESIGN.md §10 token 规则）',
    (tag) => {
      expect(classNameFor(tag)).not.toMatch(/#[0-9a-fA-F]{3,8}|rgba?\(/);
    },
  );

  it('doc-mode 包装仍覆盖 h1–h6（h4–h6 现在有 base renderer 了）', () => {
    for (const tag of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']) {
      expect(SOURCE).toContain(`${tag}: wrapWithSourceLine('${tag}', baseComponents.${tag})`);
    }
  });
});
