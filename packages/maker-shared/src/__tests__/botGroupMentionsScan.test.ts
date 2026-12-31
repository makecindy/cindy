import { describe, expect, it, vi } from 'vitest';
import { botGroupMentionRanges, resolveBotGroupMentions } from '../botGroupMentions';

function markerScan<T>(run: () => T) {
  const indexOf = String.prototype.indexOf;
  let scanned = 0;
  const spy = vi.spyOn(String.prototype, 'indexOf').mockImplementation(
    function (this: string, needle: string, from = 0) {
      const found = indexOf.call(this, needle, from);
      if (needle === '@' || needle === '＠') scanned += (found < 0 ? this.length : found + 1) - from;
      return found;
    },
  );
  const result = run();
  spy.mockRestore();
  return { result, scanned };
}

describe('mention marker scanning', () => {
  it.each(['@', '＠'])('reads a long text that only has %s at most twice over', (marker) => {
    const count = 2000;
    const text = `${marker}小满 `.repeat(count);
    const input = { members: [{ botId: 'xiaoman', name: '小满' }], allLabels: [] };
    const resolved = markerScan(() => resolveBotGroupMentions(text, input));
    expect(resolved.result.botIds).toEqual(['xiaoman']);
    const ranges = markerScan(() => botGroupMentionRanges(text, '小满'));
    expect(ranges.result).toHaveLength(count);
    for (const { scanned } of [resolved, ranges]) {
      expect(scanned).toBeGreaterThan(0);
      expect(scanned).toBeLessThanOrEqual(text.length * 2);
    }
  });
});
