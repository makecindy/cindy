import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(fileURLToPath(new URL('../styles/globals.css', import.meta.url)), 'utf8');

function collectReducedMotionBlocks(source: string): string[] {
  const blocks: string[] = [];
  const re = /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{/g;
  for (let m = re.exec(source); m; m = re.exec(source)) {
    let depth = 1;
    let i = re.lastIndex;
    while (i < source.length && depth > 0) {
      if (source[i] === '{') depth++;
      else if (source[i] === '}') depth--;
      i++;
    }
    blocks.push(source.slice(re.lastIndex, i - 1));
  }
  return blocks;
}

const reduceBlocks = collectReducedMotionBlocks(css);
const reduceCss = reduceBlocks.join('\n');

describe('prefers-reduced-motion 覆盖面(globals.css)', () => {
  it('扫描逻辑确实抓到了 reduce 块(防正则失效空跑)', () => {
    expect(reduceBlocks.length).toBeGreaterThan(0);
    expect(reduceCss).toContain('animation: none');
  });

  it("匹配 Tailwind spinner 的选择器必须是 [class*='animate-spin'](spinner 的子串,一条覆盖两者)", () => {
    expect(reduceCss).toContain("[class*='animate-spin']");
  });

  it("不得回退成只匹配 [class*='animate-spinner'](animate-spin 会逃逸)", () => {
    expect(reduceCss).not.toContain("[class*='animate-spinner']");
  });

  it('keeps the Plan step dot steady under reduced motion', () => {
    expect(reduceCss).toMatch(/\.plan-step-light-breathing,[^{}]*\{[^{}]*animation: none/);
  });

  it('motion token 全档在 reduce 块里归零(变体形态的 animate-* 靠它失效)', () => {
    for (const token of [
      '--motion-instant',
      '--motion-fast',
      '--motion-base',
      '--motion-enter',
      '--motion-exit',
      '--motion-spring-fast',
      '--motion-spring-base',
      '--motion-spring-slow',
      '--motion-spinner-cycle',
      '--motion-stream-word',
    ]) {
      expect(reduceCss, `reduce 块缺少 ${token} 归零`).toMatch(new RegExp(`${token}:\\s*0ms`));
    }
  });

  it('带 forwards/both 的一次性动画不得被 animation: none 整类扑杀(会停在 opacity:0)', () => {
    expect(reduceCss).toMatch(
      /\.animate-confirm-overlay-in[\s\S]*?animation-duration:\s*0ms\s*!important/,
    );
  });
});
