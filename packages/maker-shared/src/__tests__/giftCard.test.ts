import { describe, expect, it } from 'vitest';

import {
  formatGiftCardCode,
  giftCardCodeFromInput,
  giftCardCodeRegion,
  giftCardFaceName,
  giftCardFailureForError,
  normalizeGiftCardCode,
  projectGiftCardPreview,
  projectGiftCardRedemption,
} from '../giftCard';

const CODE = 'G0123456789ABCDE';

describe('gift card redeem code', () => {
  it('resolves typed variants of one code to the same canonical form', () => {
    for (const typed of ['g012-3456-789a-bcde', ' GO12 3456 789A BCDE ', 'G0I2-3456-789A-BCDE', 'G0l23456789ABCDE']) {
      expect(normalizeGiftCardCode(typed)).toBe(CODE);
    }
    expect(formatGiftCardCode(CODE)).toBe('G012-3456-789A-BCDE');
    expect(giftCardCodeRegion(CODE)).toBe('global');
    expect(giftCardCodeRegion('C0123456789ABCDE')).toBe('cn');
    expect(giftCardCodeRegion('X0123456789ABCDE')).toBeNull();
  });

  it('takes the code from a gift page link or an app link the user pasted', () => {
    expect(giftCardCodeFromInput('https://share.cindy.app/gift#G012-3456-789A-BCDE')).toBe(CODE);
    expect(giftCardCodeFromInput('https://share.cindy.app/gift?lang=zh-CN#G012-3456-789A-BCDE ')).toBe(CODE);
    expect(giftCardCodeFromInput('cindy://gift/G0123456789ABCDE')).toBe(CODE);
    expect(giftCardCodeFromInput('cindycn://gift/C012-3456-789A-BCDE')).toBe('C0123456789ABCDE');
  });

  it('does not guess a code out of unrelated text', () => {
    for (const input of ['', 'G012-3456-789A-BCD', 'G012-3456-789A-BCDU', 'https://share.cindy.app/gift', 'https://example.com/#not-a-code', 'cindy://session/G0123456789ABCDE']) {
      expect(giftCardCodeFromInput(input)).toBeNull();
    }
  });
});

const card = {
  status: 'AVAILABLE',
  amount: '20.000000000',
  faceCode: 'cindy',
  senderName: 'Cindy Team',
  message: null,
  claimDeadline: '2026-12-31T16:00:00.000Z',
  validityDays: 90,
  claimedAt: null,
};

describe('gift card server responses', () => {
  it('keeps only the fields the redeem surfaces render', () => {
    expect(projectGiftCardPreview({ card: { ...card, claimedByMembershipId: 'member-1' } }))
      .toEqual({ card: { ...card, face: null, destination: 'PROMOTIONAL' } });
    const redeemed = projectGiftCardRedemption({
      card: { ...card, status: 'CLAIMED_BY_YOU', claimedAt: '2026-11-16T12:00:00.000Z' },
      credit: { state: 'PENDING', amount: '20.000000000', expiresAt: null, grantId: 'grant-1' },
    });
    expect(redeemed.credit).toEqual({ state: 'PENDING', amount: '20.000000000', expiresAt: null });
    expect(redeemed.card.status).toBe('CLAIMED_BY_YOU');
  });

  it('rejects a response it cannot render safely instead of showing a wrong amount', () => {
    for (const broken of [
      null,
      {},
      { card: { ...card, amount: '1e3' } },
      { card: { ...card, amount: 20 } },
      { card: { ...card, status: 'SOLD' } },
      { card: { ...card, faceCode: '../x' } },
      { card: { ...card, senderName: '' } },
      { card: { ...card, validityDays: 0 } },
      { card: { ...card, claimDeadline: 'tomorrow' } },
      { card: { ...card, destination: 'PROMOTIONAL', claimDeadline: null } },
      { card: { ...card, destination: 'PROMOTIONAL', validityDays: null } },
      { card: { ...card, source: 'PURCHASE' } },
      { card: { ...card, destination: 'GIFT' } },
    ]) {
      expect(() => projectGiftCardPreview(broken)).toThrow();
    }
    expect(() => projectGiftCardRedemption({ card, credit: { state: 'DONE', amount: '20', expiresAt: null } })).toThrow();
  });

  it.each([
    ['a claim deadline', { claimDeadline: '2026-12-31T16:00:00.000Z' }, null],
    ['validity days', { validityDays: 90 }, null],
    ['a missing claim deadline', { claimDeadline: undefined }, null],
    ['an expiring credit', {}, '2027-01-01T00:00:00.000Z'],
  ])('rejects a purchased card that comes with %s', (_label, terms, creditExpiresAt) => {
    const purchased = {
      ...card, source: 'PURCHASE', destination: 'PURCHASED', claimDeadline: null, validityDays: null, ...terms,
    };
    const claimed = { ...purchased, status: 'CLAIMED_BY_YOU', claimedAt: '2026-11-19T08:00:00.000Z' };
    const credit = { state: 'APPLIED', amount: '20', expiresAt: creditExpiresAt };
    expect(() => projectGiftCardRedemption({ card: claimed, credit })).toThrow();
    if (creditExpiresAt === null) expect(() => projectGiftCardPreview({ card: purchased })).toThrow();
  });

  it.each([
    ['PURCHASE', 'PROMOTIONAL', false],
    ['PLATFORM', 'PURCHASED', false],
    ['GIFT', 'PROMOTIONAL', false],
    ['PLATFORM', 'PROMOTIONAL', true],
    ['PURCHASE', 'PURCHASED', true],
  ])('checks that source %s goes with destination %s', (source, destination, accepted) => {
    const terms = destination === 'PURCHASED' ? { claimDeadline: null, validityDays: null } : {};
    const project = () => projectGiftCardPreview({ card: { ...card, source, destination, ...terms } });
    if (accepted) expect(project().card.destination).toBe(destination);
    else expect(project).toThrow();
  });

  it.each([
    ['20', true],
    ['20.000000000', true],
    ['1', false],
  ])('accepts a purchased redemption crediting %s only when it equals the face value', (creditAmount, accepted) => {
    const redeemed = {
      ...card, source: 'PURCHASE', destination: 'PURCHASED', claimDeadline: null, validityDays: null,
      status: 'CLAIMED_BY_YOU', claimedAt: '2026-11-19T08:00:00.000Z',
    };
    const project = () => projectGiftCardRedemption({ card: redeemed, credit: { state: 'APPLIED', amount: creditAmount, expiresAt: null } });
    if (accepted) expect(project().credit.amount).toBe(creditAmount);
    else expect(project).toThrow();
  });

  it('rejects gift card amounts finer than a cent, however they are written', () => {
    const redeemed = {
      ...card, source: 'PURCHASE', destination: 'PURCHASED', claimDeadline: null, validityDays: null,
      status: 'CLAIMED_BY_YOU', claimedAt: '2026-11-19T08:00:00.000Z',
    };
    const redeem = (amount: string) => projectGiftCardRedemption({
      card: { ...redeemed, amount }, credit: { state: 'APPLIED', amount, expiresAt: null },
    });
    expect(() => redeem('1.005')).toThrow();
    expect(() => redeem('0')).toThrow();
    expect(() => projectGiftCardPreview({ card: { ...card, amount: '0.00' } })).toThrow();
    expect(() => projectGiftCardPreview({ card: { ...card, amount: '1.005' } })).toThrow();
    expect(redeem('1.500000000').card.amount).toBe('1.500000000');
  });

  it('rejects a purchased card reported as expired', () => {
    const expired = {
      ...card, source: 'PURCHASE', destination: 'PURCHASED', claimDeadline: null, validityDays: null, status: 'EXPIRED',
    };
    expect(() => projectGiftCardPreview({ card: expired })).toThrow();
    expect(() => projectGiftCardRedemption({ card: expired, credit: { state: 'APPLIED', amount: '20', expiresAt: null } })).toThrow();
    expect(projectGiftCardPreview({ card: { ...card, status: 'EXPIRED' } }).card.status).toBe('EXPIRED');
  });

  it('accepts a purchased card without a claim deadline or validity days', () => {
    const purchased = {
      ...card, source: 'PURCHASE', destination: 'PURCHASED', claimDeadline: null, validityDays: null,
    };
    expect(projectGiftCardPreview({ card: purchased }).card).toMatchObject({
      destination: 'PURCHASED', claimDeadline: null, validityDays: null,
    });
    expect(projectGiftCardRedemption({
      card: { ...purchased, status: 'CLAIMED_BY_YOU', claimedAt: '2026-11-19T08:00:00.000Z' },
      credit: { state: 'APPLIED', amount: '20', expiresAt: null },
    }).credit).toEqual({ state: 'APPLIED', amount: '20', expiresAt: null });
  });

  it('takes the server card face and drops only face details it cannot draw', () => {
    const snow = {
      code: 'snow',
      names: { en: 'Snow · Night', 'zh-CN': '雪 · 夜色' },
      imageUrl: 'https://model-access.example.com/api/public/gift-cards/faces/snow.webp?v=0123456789ab',
      amount: { x: 80, baseline: 676, size: 228, maxWidth: 480, color: '#F3EDE2' },
    };
    const read = (face: unknown) => projectGiftCardPreview({ card: { ...card, faceCode: 'snow', face } }).card;
    expect(read(snow)).toMatchObject({ faceCode: 'snow', face: snow });
    const local = { ...snow, imageUrl: 'http://localhost:3339/api/public/gift-cards/faces/snow.webp' };
    expect(read(local).face).toEqual(local);
    for (const broken of [
      undefined,
      null,
      'snow',
      { ...snow, code: 'cat' },
      { ...snow, imageUrl: 'http://cdn.example.com/snow.webp' },
      { ...snow, imageUrl: 'javascript:alert(1)' },
      { ...snow, imageUrl: 'https://user:secret@cdn.example.com/snow.webp' },
      { ...snow, names: {} },
      { ...snow, names: { en: '' } },
      { ...snow, names: { en: 'x'.repeat(41) } },
      { ...snow, names: { 'not a tag': 'Snow' } },
      { ...snow, amount: { ...snow.amount, color: 'red' } },
      { ...snow, amount: { ...snow.amount, x: 1200 } },
      { ...snow, amount: { ...snow.amount, baseline: 0 } },
      { ...snow, amount: { ...snow.amount, size: Number.NaN } },
      { ...snow, amount: { ...snow.amount, x: 800, maxWidth: 401 } },
      { ...snow, amount: { ...snow.amount, baseline: 100 } },
      { ...snow, amount: { ...snow.amount, baseline: 757 } },
      { ...snow, amount: null },
    ]) {
      const parsed = read(broken);
      expect(parsed.face).toBeNull();
      expect(parsed.amount).toBe('20.000000000');
    }
  });

  it('picks the card face name for the interface language', () => {
    const names = { 'zh-CN': '雪 · 夜色', 'zh-TW': '雪 · 夜色（繁）', en: 'Snow · Night', 'pt-BR': 'Neve · Noite' };
    for (const [locale, expected] of [
      ['zh-CN', '雪 · 夜色'],
      ['zh-Hant-x-lzh', '雪 · 夜色（繁）'],
      ['zh-Hans-x-lzh', '雪 · 夜色'],
      ['pt-PT', 'Neve · Noite'],
      ['de', 'Snow · Night'],
    ] as const) {
      expect(giftCardFaceName(names, locale)).toBe(expected);
    }
    expect(giftCardFaceName({ 'zh-CN': '雪' }, 'ja')).toBe('雪');
    expect(giftCardFaceName({}, 'en')).toBeNull();
  });

  it('tells a card state the server reported apart from an outage', () => {
    expect(giftCardFailureForError('GIFT_CARD_ALREADY_CLAIMED', 409)).toBe('ALREADY_CLAIMED');
    expect(giftCardFailureForError('GIFT_CARD_WRONG_REGION', 409)).toBe('WRONG_REGION');
    expect(giftCardFailureForError('GIFT_CARD_NOT_FOUND', 404)).toBe('NOT_FOUND');
    expect(giftCardFailureForError('ANYTHING', 429)).toBe('RATE_LIMITED');
    expect(giftCardFailureForError('PERSONAL_ACCOUNT_REQUIRED', 403)).toBe('PERSONAL_REQUIRED');
    for (const [code, status] of [['INTERNAL', 500], ['TOKEN_EXPIRED', 401], ['FORBIDDEN', 403], ['toString', 400]] as const) {
      expect(giftCardFailureForError(code, status)).toBeNull();
    }
  });
});
