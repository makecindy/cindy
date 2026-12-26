import { describe, expect, it } from 'vitest';
import { parseMyPluginReview, parsePluginReviewsPage, parsePutMyPluginReview, parsePutMyPluginReviewResponse, parsePluginRatingStatistics } from '../reviews.js';
import { readFileSync } from 'node:fs';
const fixture = JSON.parse(readFileSync(new URL('./fixtures/plugin-review-contract-v1.json', import.meta.url), 'utf8'));

describe('plugin review wire v1', () => {
  it('marks a list entry only when the server explicitly identifies it as mine', () => {
    const item = fixture.page.items[0];
    const mine = { ...item, isMine: true };
    const items = [item, mine, { ...item, isMine: 'true' }];
    expect(parsePluginReviewsPage({ ...fixture.page, items }).items).toEqual([item, mine, item]);
    expect(parsePluginReviewsPage({ ...fixture.page, items, textCount: 2 })).toMatchObject({ items: [item, mine, item], textCount: 2 });
  });
  it('reads absent, star-only, replacement and withdrawal snapshots', () => {
    expect(parseMyPluginReview(fixture.unrated).review).toBeNull();
    expect(parsePluginReviewsPage(fixture.page).items[0].text).toBe('');
    expect(parsePutMyPluginReviewResponse(fixture.replaced).summary.count).toBe(fixture.created.summary.count);
    expect(parseMyPluginReview(fixture.withdrawn).review).toBeNull();
    expect(parsePluginRatingStatistics(undefined)).toBeUndefined();
    expect(parsePluginRatingStatistics({ average: null, count: 0 })).toEqual({ average: null, count: 0 });
  });
  it('requires and preserves the public anonymity flag regardless of the author label', () => {
    const item = { ...fixture.page.items[0], author: { label: '用户', avatarUrl: null } };
    const items = [{ ...item, anonymous: true }, { ...item, anonymous: false }];
    expect(parsePluginReviewsPage({ ...fixture.page, items }).items).toEqual(items);
    for (const anonymous of [undefined, null, 'false', 0]) {
      expect(() => parsePluginReviewsPage({ ...fixture.page, items: [{ ...item, anonymous }] })).toThrow();
    }
  });
  it('trims text, permits 500 UTF-16 units and rejects client identity fields', () => {
    expect(() => parsePutMyPluginReview({ anonymous: true, stars: 5, text: '', installedVersion: '1.0.0', reviewerId: 'forged' })).toThrow();
    expect(parsePutMyPluginReview({ anonymous: true, stars: 5, text: ` ${'文'.repeat(500)} `, installedVersion: '1.0.0' }))
      .toEqual({ anonymous: true, stars: 5, text: '文'.repeat(500), installedVersion: '1.0.0' });
  });
  it('keeps moderation status in the owner response without changing old or public responses', () => {
    const review = { ...fixture.created.review, textModerationStatus: 'pending' };
    expect(parsePutMyPluginReviewResponse({ ...fixture.created, review }).review).toEqual(review);
    expect(parsePluginReviewsPage({ ...fixture.page, items: [review] }).items).toEqual([fixture.created.review]);
    expect(parsePutMyPluginReviewResponse(fixture.created).review).not.toHaveProperty('textModerationStatus');
  });
  it.each([0, 6, 1.5, '5', null])('rejects invalid stars %s', (stars) => {
    expect(() => parsePutMyPluginReview({ anonymous: true, stars, text: '', installedVersion: '1' })).toThrow();
  });
  it('rejects malformed counts, inconsistent distribution, dates and text', () => {
    expect(parseMyPluginReview(fixture.namedMine).review?.anonymous).toBe(false);
    expect(() => parsePutMyPluginReview({ stars: 5, text: '', installedVersion: '1' })).toThrow();
    expect(() => parsePluginReviewsPage({ ...fixture.page, summary: { ...fixture.page.summary, count: 9 } })).toThrow();
    expect(() => parsePutMyPluginReview({ anonymous: true, stars: 3, text: 'x'.repeat(501), installedVersion: '1' })).toThrow();
    expect(() => parseMyPluginReview({ review: { ...fixture.created.review, updatedAt: 'yesterday' } })).toThrow();
    expect(parsePluginRatingStatistics({ average: 0, count: 1 })).toBeUndefined();
  });
});
