import { describe, expect, it } from 'vitest';
import { estimatedInside, estimatedRow, textThroughRow } from '@/session/sidebarTextPrefix';

const paragraph = (...texts: string[]) => ({ inlines: texts.map(text => ({ type: 'text' as const, text })) });
const through = (blocks: ReturnType<typeof paragraph>[], row: number, ems: number) =>
  textThroughRow(blocks, row, ems).map(block => block.inlines.map(inline => inline.text).join(''));

describe('finding the text that ends on a row', () => {
  it('stops in the middle of the row, moving a word that does not fit to the next one', () => {
    expect(through([paragraph('湖'.repeat(50))], 2.5, 10)).toEqual(['湖'.repeat(25)]);
    expect(through([paragraph('ab '.repeat(50).trim())], 1.5, 6)[0]).toHaveLength(20);
  });

  it('never cuts a word, because half a word may still fit on the row before', () => {
    expect(through([paragraph('one another day')], 0.5, 9)).toEqual(['one another']);
  });

  it.each([
    [1290, [[34, 1383], [41, 1666], [47, 1909]]],
    [2025, [[42, 2714], [57, 3675], [72, 4628]]],
  ] as const)('stays near the middle of the rows Android drew in a %i pixel pane', (pixels, drawn) => {
    const text = Array.from({ length: 72 }, (_, index) =>
      `群聊清晨 ${index + 1}　沿着山路向上走，雾从林间散开，露出对岸的小桥和湖面上倒映的树影。A path follows the water past the reeds. `).join('');
    for (const [row, middle] of drawn) {
      const { length } = through([paragraph(text)], row + 0.5, pixels / 2.625 / 17)[0]!;
      expect(Math.abs(length - middle)).toBeLessThanOrEqual(12);
    }
  });

  it('honours hard line breaks, paragraph gaps and styled pieces', () => {
    const blocks = [paragraph('短句\n', '短句'), paragraph('长'.repeat(40))];
    expect(through(blocks, 1.5, 2)).toEqual(['短句\n短']);
    expect(through(blocks, 3, 10)).toEqual(['短句\n短句', '长'.repeat(5)]);
  });

  it('aims at the middle of a real row after a paragraph gap, and when it steps back over one', () => {
    const blocks = [paragraph('短'), paragraph('长'.repeat(135))];
    const row = estimatedRow(blocks, 2.1 / 4.5, 45.38);
    expect(row).toBe(2);
    expect(through(blocks, row, 45.38)).toEqual(['短', '长'.repeat(23)]);
    expect(through(blocks, row - 1, 45.38)).toEqual(['短']);
    expect(through(blocks, row + 1, 45.38)).toEqual(['短', '长'.repeat(45 + 23)]);
  });

  it('copes with empty text and a pane narrower than one character', () => {
    expect(through([paragraph('')], estimatedRow([paragraph('')], 0.5, 10), 10)).toEqual([]);
    expect(through([paragraph('湖湖湖')], 1.5, 0.2)).toEqual(['湖湖']);
  });

  it('keeps links and images whole', () => {
    const image = { type: 'image' as const, alt: '图'.repeat(30), url: 'https://example.com/a.png' };
    expect(textThroughRow([{ inlines: [image] }], 0.5, 10)).toEqual([{ inlines: [image] }]);
    const link = { type: 'link' as const, text: '链'.repeat(30), url: 'https://example.com' };
    expect(textThroughRow([{ inlines: [link] }], 0.5, 10)).toEqual([{ inlines: [link] }]);
  });

  it('follows the text being read to another width and back', () => {
    const wide = { height: 50, ems: 20 };
    const narrow = { height: 100, ems: 10 };
    expect(estimatedInside([paragraph('湖'.repeat(100))], 35, narrow, wide)).toBe(15);
    const blocks = Array.from({ length: 20 }, (_, index) => paragraph(`${index} 清晨沿着山路向上走，雾从林间散开。A path follows the water past the reeds. `.repeat(1 + index % 3)));
    const from = { height: 1800, ems: 21 };
    const to = { height: 1000, ems: 38 };
    for (let inside = 50; inside < 1800; inside += 97) {
      expect(Math.abs(estimatedInside(blocks, estimatedInside(blocks, inside, from, to), to, from) - inside)).toBeLessThan(40);
    }
  });

  it('turns a height into the middle of the row it falls on', () => {
    expect(estimatedRow([paragraph('湖'.repeat(100))], 0.31, 10)).toBe(3.5);
    expect(estimatedRow([paragraph('短'), paragraph('长'.repeat(20))], 0.9, 10)).toBe(3);
  });
});
