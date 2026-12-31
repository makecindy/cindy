import { describe, expect, it } from 'vitest';
import { hasLocalTaskImages, rewriteTaskImageReferences, taskImageReferences } from '../taskImageMarkdown';

const line = '2026-12-18 10:34:08,541 | INFO | func=createPlan | https://example.com/a_b | ok';
const oversized = '![preview ' + Array.from({ length: 2_600 }, (_, index) => `${line}_${index}`).join('\n');

function cpuMillisecondsSince(start: ReturnType<typeof process.threadCpuUsage>): number {
  const usage = process.threadCpuUsage(start);
  return (usage.user + usage.system) / 1_000;
}

describe('taskImageMarkdown oversized input', () => {
  it('does not stall while scanning an unclosed oversized image reference', () => {
    const firstStart = process.threadCpuUsage();
    expect(taskImageReferences(oversized)).toEqual([]);
    expect(cpuMillisecondsSince(firstStart)).toBeLessThan(1_500);
    const secondStart = process.threadCpuUsage();
    expect(hasLocalTaskImages(oversized)).toBe(false);
    expect(cpuMillisecondsSince(secondStart)).toBeLessThan(1_500);
  });

  it('does not stall while rewriting oversized text with no image references', () => {
    const started = process.threadCpuUsage();
    expect(rewriteTaskImageReferences(oversized, new Map([['unused.png', 'cindy-media://blobs/x.png']])))
      .toBe(oversized);
    expect(cpuMillisecondsSince(started)).toBeLessThan(2_500);
  });

  it('keeps taskImageReferences image-only for bare-space local file links and handles repeated unclosed links linearly', () => {
    const image = '/Users/tester/Library/Application Support/Cindy/shot.png';
    const linkOnly =
      `[legal-research.md](file:///Users/tester/Library/Application Support/Cindy/legal-research.md) ` +
      `and [notes](/Users/tester/Library/Application Support/notes.md#L10-L20) ` +
      `and ![shot](${image})`;
    expect(taskImageReferences(linkOnly).map((ref) => ref.url)).toEqual([image]);

    const repeatedUnclosed =
      '[a](/Users/tester/Application Support/ '.repeat(1_500) + `![shot](${image})`;
    const started = process.threadCpuUsage();
    expect(taskImageReferences(repeatedUnclosed).map((ref) => ref.url)).toEqual([image]);
    expect(cpuMillisecondsSince(started)).toBeLessThan(1_500);
  });
});
