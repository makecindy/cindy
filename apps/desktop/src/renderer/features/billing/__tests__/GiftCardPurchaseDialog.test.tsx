// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string, params?: Record<string, unknown>) =>
      key === 'billing.giftCardPurchase.termsNote'
        ? '点击「去支付」即表示你已阅读并同意<terms>《礼品卡购买与使用条款》</terms>。'
        : params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));

const api = vi.hoisted(() => ({ getGiftCardPurchasePolicy: vi.fn() }));
vi.mock('../api', () => ({ billingApi: api }));

import type { BillingGiftCardPurchasePolicy } from '../../../../shared/billing';
import { BILLING_CURRENCY } from '../money';
import { LEGAL_LINKS } from '../../../../shared/legalLinks';
import { GiftCardPurchaseDialog } from '../GiftCardPurchaseDialog';
import {
  customGiftCardRange,
  giftCardCheckoutLine,
  giftCardOffersOf,
  giftCardOrderTotal,
  maxGiftCardQuantity,
  parseCustomGiftCardAmount,
  type GiftCardOfferEntry,
} from '../giftCardPurchase';

const offer = (amount: string): GiftCardOfferEntry => ({
  kind: 'fixed',
  offer: {
    code: `gift_card_${amount}`,
    interval: null,
    currency: BILLING_CURRENCY,
    amount,
    minAmount: null,
    maxAmount: null,
    creditAmount: amount,
    rolloverCap: null,
    salesState: 'AVAILABLE',
    purchasable: true,
    unavailableReason: null,
    purchaseOptions: [{ id: 'listing_alipay', provider: 'alipay', capability: 'ONE_TIME_PAYMENT', paymentAction: 'QR_CODE' }],
  },
  purchaseOptions: [{ id: 'listing_alipay', provider: 'alipay', capability: 'ONE_TIME_PAYMENT', paymentAction: 'QR_CODE' }],
});

const customOffer: GiftCardOfferEntry = {
  kind: 'custom',
  offer: {
    code: 'gift_card_custom',
    interval: null,
    currency: BILLING_CURRENCY,
    amount: null,
    minAmount: '50',
    maxAmount: '800',
    creditAmount: null,
    rolloverCap: null,
    salesState: 'AVAILABLE',
    purchasable: true,
    unavailableReason: null,
    purchaseOptions: [{ id: 'listing_alipay', provider: 'alipay', capability: 'ONE_TIME_PAYMENT', paymentAction: 'QR_CODE' }],
  },
  purchaseOptions: [{ id: 'listing_alipay', provider: 'alipay', capability: 'ONE_TIME_PAYMENT', paymentAction: 'QR_CODE' }],
};

const policy: BillingGiftCardPurchasePolicy = {
  currency: BILLING_CURRENCY,
  dailyLimit: 5,
  windowHours: 24,
  remaining: 5,
  maxQuantityPerOrder: 5,
  maxOrderAmount: '1000',
  minFaceValue: '100',
  maxFaceValue: '1000',
  emailCooldownSeconds: 60,
  faces: ['cindy', 'cat', 'bell', 'leap'],
  faceCatalog: [],
  maxSenderNameLength: 40,
  maxMessageLength: 120,
};

function open(accountName: string | null = '小鱼', offers = [offer('100'), offer('500'), offer('1000')]) {
  const onSubmit = vi.fn();
  render(
    <GiftCardPurchaseDialog
      open
      offers={offers}
      accountName={accountName}
      onClose={vi.fn()}
      onSubmit={onSubmit}
    />,
  );
  return { onSubmit };
}

const button = (name: string | RegExp) => screen.getByRole('button', { name });

beforeEach(() => {
  api.getGiftCardPurchasePolicy.mockReset();
});

describe('giftCardOffersOf', () => {
  it('lists fixed face values first and only one buyer-entered option', () => {
    const product = {
      code: 'gift_card', name: 'Cindy 礼品卡', kind: 'GIFT_CARD' as const, level: null, sortOrder: 3,
      offers: [
        customOffer.offer,
        offer('100').offer,
        { ...customOffer.offer, code: 'gift_card_custom_2' },
        { ...offer('200').offer, code: 'gift_card_foreign', currency: BILLING_CURRENCY === 'usd' ? 'eur' : 'usd' },
      ],
    };
    const entries = giftCardOffersOf({ products: [product] } as never);
    expect(entries.map((entry) => [entry.kind, entry.offer.code])).toEqual([
      ['fixed', 'gift_card_100'],
      ['custom', 'gift_card_custom'],
    ]);
  });
});

describe('gift card amounts written at a longer scale', () => {
  it('reads them as the same amount when limiting quantity, range and total', () => {
    expect(maxGiftCardQuantity({ ...policy, maxOrderAmount: '1000.000000000' }, '200.000000000')).toBe(5);
    expect(maxGiftCardQuantity({ ...policy, maxOrderAmount: '1000.000000000' }, '300.000000000')).toBe(3);
    expect(giftCardOrderTotal('100.500000000', 3)).toBe('301.50');
    expect(giftCardOrderTotal('999999999999.91', 99)).toBe('98999999999991.09');
    expect(maxGiftCardQuantity({ ...policy, maxOrderAmount: '999999999999.99' }, '333333333333.33')).toBe(3);
    const range = customGiftCardRange(
      { minAmount: '50.000000000', maxAmount: '500.000000000' },
      { minFaceValue: '100.000000000', maxFaceValue: '1000.000000000' },
    );
    expect(range).toEqual({ min: '100.000000000', max: '500.000000000' });
    if (!range) throw new Error('range expected');
    expect(parseCustomGiftCardAmount('99', range)).toEqual({ issue: 'range' });
    expect(parseCustomGiftCardAmount('250.50', range)).toEqual({ amount: '250.5' });
    expect(parseCustomGiftCardAmount('250.505', range)).toEqual({ issue: 'format' });
    expect(maxGiftCardQuantity({ ...policy, maxOrderAmount: '1000' }, '100.001')).toBe(0);
    expect(parseCustomGiftCardAmount('1.00', { min: '1.005', max: '500' })).toEqual({ issue: 'range' });
  });
});

describe('GiftCardPurchaseDialog', () => {
  it('offers WeChat Pay from the catalog and submits its purchase option', async () => {
    api.getGiftCardPurchasePolicy.mockResolvedValue(policy);
    const selectedOffer = offer('100').offer;
    const offers = giftCardOffersOf({ products: [{
      code: 'gift_card', name: 'Gift card', kind: 'GIFT_CARD', level: null, sortOrder: 3,
      offers: [{ ...selectedOffer, purchaseOptions: [
        ...selectedOffer.purchaseOptions,
        { id: 'listing_wechat_pay', provider: 'wechat_pay', capability: 'ONE_TIME_PAYMENT', paymentAction: 'QR_CODE' },
      ] }],
    }] });
    const { onSubmit } = open('小鱼', offers);
    await screen.findByText(/billing\.giftCardPurchase\.quantityHint/);

    const alipay = button('billing.providers.alipay');
    const wechatPay = button('billing.providers.wechat_pay');
    expect(alipay.querySelector('svg')).toBeTruthy();
    expect(wechatPay.querySelector('svg')).toBeTruthy();
    fireEvent.click(wechatPay);
    expect(wechatPay.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(button('billing.giftCardPurchase.pay'));

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      offerCode: 'gift_card_100', purchaseOptionId: 'listing_wechat_pay',
    }), '100');
  });

  it('preserves the chosen provider when switching face values and falls back when unsupported', async () => {
    api.getGiftCardPurchasePolicy.mockResolvedValue(policy);
    const offer100 = offer('100').offer;
    const offer500 = offer('500').offer;
    const offer1000 = offer('1000').offer;
    const offers = giftCardOffersOf({ products: [{
      code: 'gift_card', name: 'Gift card', kind: 'GIFT_CARD', level: null, sortOrder: 3,
      offers: [
        { ...offer100, purchaseOptions: [
          { id: 'listing_alipay_100', provider: 'alipay', capability: 'ONE_TIME_PAYMENT', paymentAction: 'QR_CODE' },
          { id: 'listing_wechat_100', provider: 'wechat_pay', capability: 'ONE_TIME_PAYMENT', paymentAction: 'QR_CODE' },
        ] },
        { ...offer500, purchaseOptions: [
          { id: 'listing_alipay_500', provider: 'alipay', capability: 'ONE_TIME_PAYMENT', paymentAction: 'QR_CODE' },
          { id: 'listing_wechat_500', provider: 'wechat_pay', capability: 'ONE_TIME_PAYMENT', paymentAction: 'QR_CODE' },
        ] },
        { ...offer1000, purchaseOptions: [
          { id: 'listing_alipay_1000', provider: 'alipay', capability: 'ONE_TIME_PAYMENT', paymentAction: 'QR_CODE' },
        ] },
      ],
    }] });
    const { onSubmit } = open('小鱼', offers);
    await screen.findByText(/billing\.giftCardPurchase\.quantityHint/);

    fireEvent.click(button('billing.providers.wechat_pay'));
    fireEvent.click(button(/^\D*500(\.00)?$/));
    expect(button('billing.providers.wechat_pay').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(button('billing.giftCardPurchase.pay'));
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
      offerCode: 'gift_card_500', purchaseOptionId: 'listing_wechat_500',
    }), '500');

    fireEvent.click(button(/^\D*1,000(\.00)?$/));
    expect(button('billing.providers.alipay').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(button('billing.giftCardPurchase.pay'));
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
      offerCode: 'gift_card_1000', purchaseOptionId: 'listing_alipay_1000',
    }), '1000');

    fireEvent.click(button(/^\D*100(\.00)?$/));
    expect(button('billing.providers.wechat_pay').getAttribute('aria-pressed')).toBe('true');
  });

  it('submits the chosen design, amount, quantity, sender and message', async () => {
    api.getGiftCardPurchasePolicy.mockResolvedValue(policy);
    const { onSubmit } = open();
    await screen.findByText(/billing\.giftCardPurchase\.quantityHint/);

    fireEvent.click(button(/billing\.giftCardPurchase\.faces\.cat/));
    fireEvent.click(button('billing.giftCardPurchase.increase'));
    fireEvent.change(screen.getByPlaceholderText('billing.giftCardPurchase.fields.messagePlaceholder'), {
      target: { value: '  生日快乐  ' },
    });
    fireEvent.click(button('billing.giftCardPurchase.pay'));

    expect(onSubmit).toHaveBeenCalledWith(
      {
        offerCode: 'gift_card_100',
        quantity: 2,
        faceCode: 'cat',
        senderName: '小鱼',
        message: '生日快乐',
        purchaseOptionId: 'listing_alipay',
      },
      '100',
    );
  });

  it('caps the quantity by the per-order total and explains why', async () => {
    api.getGiftCardPurchasePolicy.mockResolvedValue(policy);
    open();
    await screen.findByText(/billing\.giftCardPurchase\.quantityHint/);

    fireEvent.click(button(/^\D*500(\.00)?$/));
    fireEvent.click(button('billing.giftCardPurchase.increase'));
    expect(button('billing.giftCardPurchase.increase').hasAttribute('disabled')).toBe(true);
    expect(screen.getByText(/billing\.giftCardPurchase\.orderAmountCap/)).toBeTruthy();
  });

describe('giftCardCheckoutLine', () => {
  const intent = { unitAmount: '100', quantity: 2 };
  it('describes the created order, not the intent it came from', () => {
    expect(giftCardCheckoutLine(intent, null)).toEqual(intent);
    expect(giftCardCheckoutLine(intent, { amount: '200.00', quantity: 2 })).toEqual(intent);
    expect(giftCardCheckoutLine(intent, { amount: '240', quantity: 2 })).toEqual({ unitAmount: '120', quantity: 2 });
    expect(giftCardCheckoutLine(intent, { amount: '300', quantity: 3 })).toEqual({ unitAmount: '100', quantity: 3 });
    expect(giftCardCheckoutLine(null, { amount: '901.00', quantity: 2 })).toEqual({ unitAmount: '450.5', quantity: 2 });
    expect(giftCardCheckoutLine(intent, { amount: '100.01', quantity: 2 })).toBeNull();
  });
});

  it('disables a buyer-entered offer whose range does not overlap the allowed face values', async () => {
    expect(customGiftCardRange({ minAmount: '20', maxAmount: '100' }, { minFaceValue: '200', maxFaceValue: '500' })).toBeNull();
    expect(customGiftCardRange({ minAmount: '20', maxAmount: '300' }, { minFaceValue: '200', maxFaceValue: '500' }))
      .toEqual({ min: '200', max: '300' });

    api.getGiftCardPurchasePolicy.mockResolvedValue({ ...policy, minFaceValue: '900', maxFaceValue: '1000' });
    open('小鱼', [customOffer]);
    await waitFor(() => expect(button('billing.amount.custom').hasAttribute('disabled')).toBe(true));
    expect(button('billing.giftCardPurchase.pay').hasAttribute('disabled')).toBe(true);
  });

  it('submits a buyer-entered face value inside the allowed range', async () => {
    api.getGiftCardPurchasePolicy.mockResolvedValue(policy);
    const { onSubmit } = open('小鱼', [offer('100'), customOffer]);
    await screen.findByText(/billing\.giftCardPurchase\.quantityHint/);

    fireEvent.click(button('billing.amount.custom'));
    const input = screen.getByRole('textbox', { name: 'billing.amount.custom' }) as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    expect(button('billing.giftCardPurchase.pay').hasAttribute('disabled')).toBe(true);
    expect(screen.getByText(/billing\.amount\.rangeHint/).textContent).toMatch(/100.*800/);

    fireEvent.change(input, { target: { value: '80' } });
    expect(screen.getByText(/billing\.amount\.rangeError/)).toBeTruthy();
    expect(button('billing.giftCardPurchase.pay').hasAttribute('disabled')).toBe(true);
    fireEvent.change(input, { target: { value: '120.555' } });
    expect(screen.getByText(/billing\.amount\.formatError/)).toBeTruthy();

    fireEvent.change(input, { target: { value: '450.50' } });
    fireEvent.click(button('billing.giftCardPurchase.increase'));
    expect(button('billing.giftCardPurchase.increase').hasAttribute('disabled')).toBe(true);
    fireEvent.click(button('billing.giftCardPurchase.pay'));

    expect(onSubmit).toHaveBeenCalledWith(
      {
        offerCode: 'gift_card_custom',
        amount: '450.5',
        quantity: 2,
        faceCode: 'cindy',
        senderName: '小鱼',
        message: null,
        purchaseOptionId: 'listing_alipay',
      },
      '450.5',
    );
  });

  it.each([
    [['cat', 'bell'], 'cat'],
    [['snow'], null],
  ])('only submits a card face the server allows (%j)', async (faces, submitted) => {
    api.getGiftCardPurchasePolicy.mockResolvedValue({ ...policy, faces });
    const { onSubmit } = open();
    await screen.findByText(/billing\.giftCardPurchase\.quantityHint/);
    const sender = screen.getByPlaceholderText('billing.giftCardPurchase.fields.senderPlaceholder') as HTMLInputElement;
    await waitFor(() => expect(sender.value).toBe('小鱼'));
    expect(screen.queryByRole('button', { name: /billing\.giftCardPurchase\.faces\.cindy/ })).toBeNull();
    const pay = button('billing.giftCardPurchase.pay');
    if (submitted === null) {
      expect(pay.hasAttribute('disabled')).toBe(true);
      return;
    }
    fireEvent.click(pay);
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ faceCode: submitted }), '100');
  });

  it('offers a card face the server added after this build was released', async () => {
    const snow = {
      code: 'snow',
      names: { en: 'Snow · Night', 'zh-CN': '雪 · 夜色' },
      imageUrl: 'https://model-access.example.com/api/public/gift-cards/faces/snow.webp?v=0123456789ab',
      amount: { x: 80, baseline: 676, size: 228, maxWidth: 480, color: '#F3EDE2' },
    };
    api.getGiftCardPurchasePolicy.mockResolvedValue({ ...policy, faces: ['snow', 'cindy'], faceCatalog: [snow] });
    const { onSubmit } = open();
    await screen.findByText(/billing\.giftCardPurchase\.quantityHint/);
    const sender = screen.getByPlaceholderText('billing.giftCardPurchase.fields.senderPlaceholder') as HTMLInputElement;
    await waitFor(() => expect(sender.value).toBe('小鱼'));

    const choices = screen.getByRole('group', { name: 'billing.giftCardPurchase.fields.face' });
    expect([...choices.querySelectorAll('button')].map((item) => item.getAttribute('aria-label'))).toEqual([
      'Snow · Night',
      'billing.giftCardPurchase.faces.cindy:{"defaultValue":"cindy"}',
    ]);
    expect(button('Snow · Night').getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelectorAll(`img[src="${snow.imageUrl}"]`).length).toBeGreaterThanOrEqual(2);

    fireEvent.click(button('billing.giftCardPurchase.pay'));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ faceCode: 'snow' }), '100');
  });

  it('states the refund rule before payment', async () => {
    api.getGiftCardPurchasePolicy.mockResolvedValue(policy);
    open();
    await screen.findByText(/billing\.giftCardPurchase\.quantityHint/);
    expect(screen.getByText('billing.giftCardPurchase.refundNote')).toBeTruthy();
  });

  it('links the gift card terms next to the pay button and opens them in the browser', async () => {
    const openExternal = vi.fn(async () => ({ success: true }));
    Object.assign(window, { electronAPI: { ...(window as { electronAPI?: object }).electronAPI, openExternal } });
    api.getGiftCardPurchasePolicy.mockResolvedValue(policy);
    open();
    await screen.findByText(/billing\.giftCardPurchase\.quantityHint/);

    fireEvent.click(screen.getByRole('link', { name: '《礼品卡购买与使用条款》' }));
    expect(openExternal).toHaveBeenCalledWith(LEGAL_LINKS.giftCardTerms);
  });

  it('blocks payment once the 24-hour limit is used up', async () => {
    api.getGiftCardPurchasePolicy.mockResolvedValue({ ...policy, remaining: 0 });
    open();

    await screen.findByText(/billing\.giftCardPurchase\.quantityLimitReached/);
    expect(button('billing.giftCardPurchase.pay').hasAttribute('disabled')).toBe(true);
  });

  it('does not prefill an email address as the sender', async () => {
    api.getGiftCardPurchasePolicy.mockResolvedValue(policy);
    open('someone@example.com');

    await screen.findByText(/billing\.giftCardPurchase\.quantityHint/);
    const sender = screen.getByPlaceholderText('billing.giftCardPurchase.fields.senderPlaceholder') as HTMLInputElement;
    expect(sender.value).toBe('');
    expect(button('billing.giftCardPurchase.pay').hasAttribute('disabled')).toBe(true);
  });

  it('keeps a sender the user typed while the limits were still loading', async () => {
    let resolvePolicy: (value: BillingGiftCardPurchasePolicy) => void = () => undefined;
    api.getGiftCardPurchasePolicy
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(() => new Promise<BillingGiftCardPurchasePolicy>((resolve) => { resolvePolicy = resolve; }));
    open();
    await screen.findByText('billing.giftCardPurchase.loadFailed');
    const sender = screen.getByPlaceholderText('billing.giftCardPurchase.fields.senderPlaceholder') as HTMLInputElement;
    fireEvent.change(sender, { target: { value: '阿杰' } });
    fireEvent.click(button('billing.actions.retry'));
    resolvePolicy(policy);
    await waitFor(() => expect(button('billing.giftCardPurchase.pay').hasAttribute('disabled')).toBe(false));
    expect(sender.value).toBe('阿杰');
  });

  it('checks the sender and message against the limits once they load', async () => {
    let resolvePolicy: (value: BillingGiftCardPurchasePolicy) => void = () => undefined;
    api.getGiftCardPurchasePolicy.mockImplementationOnce(
      () => new Promise<BillingGiftCardPurchasePolicy>((resolve) => { resolvePolicy = resolve; }),
    );
    const { onSubmit } = open();
    const sender = screen.getByPlaceholderText('billing.giftCardPurchase.fields.senderPlaceholder');
    const message = screen.getByPlaceholderText('billing.giftCardPurchase.fields.messagePlaceholder');
    fireEvent.change(sender, { target: { value: '一二三四五六' } });
    fireEvent.change(message, { target: { value: '生日快乐，天天开心' } });
    resolvePolicy({ ...policy, maxSenderNameLength: 4, maxMessageLength: 6 });

    await screen.findByText('billing.giftCardPurchase.fields.tooLong:{"max":4}');
    expect(screen.getByText('billing.giftCardPurchase.fields.tooLong:{"max":6}')).toBeTruthy();
    expect(sender.getAttribute('aria-invalid')).toBe('true');
    const pay = button('billing.giftCardPurchase.pay');
    expect(pay.hasAttribute('disabled')).toBe(true);
    fireEvent.click(pay);
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.change(sender, { target: { value: '一二三四' } });
    fireEvent.change(message, { target: { value: '生日快乐' } });
    await waitFor(() => expect(button('billing.giftCardPurchase.pay').hasAttribute('disabled')).toBe(false));
    expect(screen.queryByText(/billing\.giftCardPurchase\.fields\.tooLong/)).toBeNull();
  });

  it('does not take payment when the limits are in another currency', async () => {
    api.getGiftCardPurchasePolicy.mockResolvedValue({ ...policy, currency: BILLING_CURRENCY === 'usd' ? 'eur' : 'usd' });
    open();
    await screen.findByText('billing.giftCardPurchase.loadFailed');
    expect(button('billing.giftCardPurchase.pay').hasAttribute('disabled')).toBe(true);
  });

  it('keeps payment unavailable and offers a retry when the limits cannot be read', async () => {
    api.getGiftCardPurchasePolicy.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(policy);
    open();

    await screen.findByText('billing.giftCardPurchase.loadFailed');
    expect(button('billing.giftCardPurchase.pay').hasAttribute('disabled')).toBe(true);
    fireEvent.click(button('billing.actions.retry'));
    await waitFor(() => expect(button('billing.giftCardPurchase.pay').hasAttribute('disabled')).toBe(false));
  });
});
