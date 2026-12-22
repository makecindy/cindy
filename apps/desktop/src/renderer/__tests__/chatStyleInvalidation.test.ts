import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'postcss';
import { describe, expect, it } from 'vitest';

const globalsSource = readFileSync(resolve(__dirname, '..', 'styles', 'globals.css'), 'utf8').replace(
  /\r\n?/g,
  '\n',
);
const globalsCss = parse(globalsSource);

describe('chat and wallpaper CSS invalidation guards', () => {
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
