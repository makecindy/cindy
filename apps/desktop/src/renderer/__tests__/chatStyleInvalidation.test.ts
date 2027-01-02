import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse, type Node, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

const globalsSource = readFileSync(resolve(__dirname, '..', 'styles', 'globals.css'), 'utf8').replace(
  /\r\n?/g,
  '\n',
);
const globalsCss = parse(globalsSource);
const rendererRoot = resolve(__dirname, '..');

function expandNesting(rule: Rule): string[] {
  let container: Node | undefined = rule.parent;
  while (container && container.type !== 'rule') container = container.parent;
  if (!container) return rule.selectors;
  const parents = expandNesting(container as Rule);
  return rule.selectors.flatMap((selector) =>
    parents.map((parent) =>
      selector.includes('&') ? selector.replaceAll('&', parent) : `${parent} ${selector}`,
    ),
  );
}

function splitCompounds(selector: string): { combinator: string; compound: string }[] {
  const compounds = [{ combinator: '', compound: '' }];
  let depth = 0;
  for (const char of selector.trim()) {
    if (char === '(' || char === '[') depth += 1;
    else if (char === ')' || char === ']') depth -= 1;
    const last = compounds[compounds.length - 1];
    if (depth === 0 && /[\s>+~]/.test(char)) {
      if (last.compound) compounds.push({ combinator: char.trim(), compound: '' });
      else last.combinator ||= char.trim();
    } else {
      last.compound += char;
    }
  }
  return compounds;
}

function matchesGenericElements(compound: string): boolean {
  let named = '';
  let depth = 0;
  for (const char of compound.replace(/::?[\w-]+/g, (pseudo) => (/^:(is|where)$/.test(pseudo) ? '' : ':'))) {
    if (char === '(' && (depth > 0 || named.endsWith(':'))) depth += 1;
    if (depth === 0) named += char;
    if (char === ')' && depth > 0) depth -= 1;
  }
  return !/[.#[]/.test(named);
}

function invalidatesWholeSubtree(selector: string): boolean {
  const compounds = splitCompounds(selector);
  const subject = compounds[compounds.length - 1].compound;
  return matchesGenericElements(subject) && compounds.some(({ compound }, index) =>
    index < compounds.length - 1 && compound.includes(':has(') && !/[+~]/.test(compounds[index + 1].combinator),
  );
}

describe('chat and wallpaper CSS invalidation guards', () => {
  it.each([
    ['.a:has(> .b) > *', true],
    ['.a:has(> .b) > :not(.b)', true],
    ['.a:has(> .b) .c:not(:where(.d *)) > :first-child', true],
    ['.a:has(> .b) > ::before', true],
    ['.a:has(> .b) > svg:last-child', true],
    ['.a:has(> .b) > svg.c', false],
    ['.a:has(> .b) + [data-c] > :not(:first-child)', false],
    ['.a:has(> .b) > .c:not(.b)', false],
    ['.a:has(> .b) > :is(.c, .d)', false],
    ['.a > *', false],
    ['.a > :has(.b)', false],
  ])('classifies %s as whole-subtree invalidation: %s', (selector, expected) => {
    expect(invalidatesWholeSubtree(selector)).toBe(expected);
  });

  it('never styles arbitrary elements or bare tags behind an ancestor :has(), which recalculates the whole page on every overlay', () => {
    const offenders: string[] = [];
    for (const file of readdirSync(rendererRoot, { recursive: true, encoding: 'utf8' })) {
      if (!file.endsWith('.css')) continue;
      parse(readFileSync(resolve(rendererRoot, file), 'utf8')).walkRules((rule) => {
        for (const selector of expandNesting(rule)) {
          if (invalidatesWholeSubtree(selector)) offenders.push(`${file}: ${selector.replace(/\s+/g, ' ')}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it('keeps the injected scroll lock size from invalidating every descendant of body', () => {
    const registration: Record<string, string> = {};
    globalsCss.walkAtRules('property', (rule) => {
      if (rule.params !== '--removed-body-scroll-bar-size') return;
      rule.walkDecls((decl) => {
        registration[decl.prop] = decl.value;
      });
    });
    expect(registration).toEqual({ syntax: "'<length>'", inherits: 'false', 'initial-value': '0px' });
  });

  it('keeps focus scrolling from moving the window title bar with the app root', () => {
    let overflow: string | undefined;
    globalsCss.walkRules((rule) => {
      if (!rule.selectors.includes('#root')) return;
      rule.walkDecls('overflow', (decl) => {
        overflow = decl.value;
      });
    });
    expect(overflow).toBe('clip');
  });

  it('gates automation inline layout behind an explicit container attribute without :has() on .msg-stream-items', () => {
    const selectors: string[] = [];
    globalsCss.walkRules((rule) => {
      for (const selector of rule.selectors) {
        if (selector.includes('.msg-stream-items')) selectors.push(selector);
      }
    });

    expect(
      selectors.some((selector) =>
        selector.includes('.msg-stream-items[data-automation-inline-layout]'),
      ),
    ).toBe(true);
    expect(
      selectors.some(
        (selector) =>
          selector.includes('.msg-stream-items') &&
          selector.includes(':has(') &&
          selector.includes('data-automation-summary'),
      ),
    ).toBe(false);
  });

  it('avoids broad [class~=...] and [class^=hljs-] attribute selectors in wallpaper glass rules', () => {
    expect(globalsSource).not.toMatch(/\[class~=['"]bg-\[var\(--/);
    expect(globalsSource).not.toContain("[class^='hljs-']");
    expect(globalsSource).not.toContain('[class^="hljs-"]');
    expect(globalsSource).toContain('.bg-\\[var\\(--msg-user-bg\\)\\]');
    expect(globalsSource).toContain(':has(.hljs)');
  });
});
