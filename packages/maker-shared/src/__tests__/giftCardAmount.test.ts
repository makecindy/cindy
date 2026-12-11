import { describe, expect, it } from 'vitest';

import {
  bundledGiftCardAmountLayout,
  giftCardAmountArt,
  giftCardAmountArtForLayout,
  giftCardAmountLabel,
  giftCardAmountLayoutFitsCard,
} from '../giftCardAmount';

describe('gift card amount on the face', () => {
  it('writes the amount with the currency symbol and without trailing zeros', () => {
    expect(giftCardAmountLabel('20', 'usd')).toBe('$20');
    expect(giftCardAmountLabel('20.000000000', 'USD')).toBe('$20');
    expect(giftCardAmountLabel('19.990000000', 'usd')).toBe('$19.99');
    expect(giftCardAmountLabel('100', 'cny')).toBe('¥100');
    expect(giftCardAmountLabel('1e3', 'usd')).toBeNull();
    expect(giftCardAmountLabel('', 'usd')).toBeNull();
  });

  it('places glyphs left to right and shrinks long amounts to stay on the card', () => {
    const short = giftCardAmountArt('cindy', '$20');
    const long = giftCardAmountArt('cindy', '$199.99');
    expect(short?.glyphs.map((glyph) => glyph.x)).toEqual([0, 946, 1958]);
    const scaleOf = (transform: string) => Number(/scale\(([\d.]+)\)/.exec(transform)?.[1]);
    expect(scaleOf(long!.transform)).toBeLessThan(scaleOf(short!.transform));
    expect(giftCardAmountArt('leap', '$20')?.fill).not.toBe(short?.fill);
  });

  it('keeps any amount inside the area each face leaves for it', () => {
    const room = { cindy: 430, cat: 480, bell: 440, leap: 500 };
    for (const [face, max] of Object.entries(room)) {
      for (const label of ['$1000', '\u00a51000', '$9999.99', '$100000']) {
        expect(giftCardAmountArt(face, label)!.width).toBeLessThanOrEqual(max);
      }
    }
    const scaleOf = (face: string, label: string) =>
      Number(/scale\(([\d.]+)\)/.exec(giftCardAmountArt(face, label)!.transform)?.[1]);
    for (const face of Object.keys(room)) {
      expect(scaleOf(face, '$100')).toBe(scaleOf(face, '$20'));
    }
    expect(scaleOf('bell', '$1000')).toBeLessThan(scaleOf('bell', '$100'));
  });

  it('prints the amount where a server card face asks for it', () => {
    const art = giftCardAmountArtForLayout({ x: 600, baseline: 300, size: 228, maxWidth: 200, color: '#112233' }, '$1000');
    expect(art?.fill).toBe('#112233');
    expect(art?.transform.startsWith('translate(600 300) ')).toBe(true);
    expect(art!.width).toBeLessThanOrEqual(200);
  });

  it('tells whether a layout keeps every glyph on the card', () => {
    const layout = { x: 80, baseline: 676, size: 228, maxWidth: 480, color: '#F3EDE2' };
    expect(giftCardAmountLayoutFitsCard(layout)).toBe(true);
    expect(giftCardAmountLayoutFitsCard({ ...layout, baseline: 100 })).toBe(false);
    expect(giftCardAmountLayoutFitsCard({ ...layout, baseline: 757 })).toBe(false);
    expect(giftCardAmountLayoutFitsCard({ ...layout, x: 800, maxWidth: 401 })).toBe(false);
    for (const face of ['cindy', 'cat', 'bell', 'leap']) {
      expect(giftCardAmountLayoutFitsCard(bundledGiftCardAmountLayout(face)!)).toBe(true);
    }
  });

  it('declines to print an amount it would have to shrink out of sight', () => {
    const layout = { x: 80, baseline: 676, size: 228, maxWidth: 480, color: '#F3EDE2' };
    expect(giftCardAmountArtForLayout({ ...layout, size: 0.001 }, '$20')).toBeNull();
    expect(giftCardAmountArtForLayout({ ...layout, maxWidth: 1 }, '$20')).toBeNull();
    expect(giftCardAmountArtForLayout(layout, '$20')).not.toBeNull();
  });

  it('declines faces and characters it cannot draw', () => {
    expect(giftCardAmountArt('unknown', '$20')).toBeNull();
    expect(giftCardAmountArt('cindy', 'USD 20')).toBeNull();
    expect(giftCardAmountArt('cindy', '')).toBeNull();
  });
});
