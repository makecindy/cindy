import { describe, expect, it } from 'vitest';
import { hasLocalTaskImages, rewriteTaskImageReferences, taskImageReferences } from '../taskImageMarkdown';

const line = '2026-12-18 10:34:08,541 | INFO | func=createPlan | https://example.com/a_b | ok';
const oversized = '![preview ' + Array.from({ length: 2_600 }, (_, index) => `${line}_${index}`).join('\n');

describe('taskImageMarkdown oversized input', () => {
  it('does not stall while scanning an unclosed oversized image reference', () => {
    const firstStart = performance.now();
    expect(taskImageReferences(oversized)).toEqual([]);
    expect(performance.now() - firstStart).toBeLessThan(1_500);
    const secondStart = performance.now();
    expect(hasLocalTaskImages(oversized)).toBe(false);
    expect(performance.now() - secondStart).toBeLessThan(1_500);
  });

  it('does not stall while rewriting oversized text with no image references', () => {
    const started = performance.now();
    expect(rewriteTaskImageReferences(oversized, new Map([['unused.png', 'cindy-media://blobs/x.png']])))
      .toBe(oversized);
    expect(performance.now() - started).toBeLessThan(2_500);
  });
});
