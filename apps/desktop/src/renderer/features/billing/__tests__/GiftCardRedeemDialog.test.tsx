// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));

const api = vi.hoisted(() => ({ previewGiftCard: vi.fn(), redeemGiftCard: vi.fn() }));
vi.mock('../api', () => ({ billingApi: api }));

import type { BillingGiftCard } from '../../../../shared/billing';
import { GiftCardRedeemDialog } from '../GiftCardRedeemDialog';

const CODE = 'G0123456789ABCDE';
const card: BillingGiftCard = {
  status: 'AVAILABLE',
  amount: '20',
  faceCode: 'cindy',
  face: null,
  senderName: 'Cindy Team',
  message: 'Enjoy',
  destination: 'PROMOTIONAL',
  claimDeadline: '2026-12-31T16:00:00.000Z',
  validityDays: 90,
  claimedAt: null,
};

function open(initialCode: string | null = null) {
  const onClose = vi.fn();
  const onRedeemed = vi.fn();
  const onCodeUnusable = vi.fn();
  render(
    <GiftCardRedeemDialog
      open
      initialCode={initialCode}
      onClose={onClose}
      onRedeemed={onRedeemed}
      onCodeUnusable={onCodeUnusable}
    />,
  );
  return { onClose, onRedeemed, onCodeUnusable };
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  api.previewGiftCard.mockReset();
  api.redeemGiftCard.mockReset();
});

describe('GiftCardRedeemDialog', () => {
  it('previews a pasted gift link, redeems after confirmation and reports the credit', async () => {
    api.previewGiftCard.mockResolvedValue({ ok: true, card });
    api.redeemGiftCard.mockResolvedValue({
      ok: true,
      card: { ...card, status: 'CLAIMED_BY_YOU', claimedAt: '2026-11-16T12:00:00.000Z' },
      credit: { state: 'APPLIED', amount: '20', expiresAt: '2027-02-14T12:00:00.000Z' },
    });
    const { onClose, onRedeemed } = open();

    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'https://share.cindy.app/gift#G012-3456-789A-BCDE' },
    });
    click('billing.giftCard.continue');

    await screen.findByText('billing.giftCard.confirmTitle');
    expect(api.previewGiftCard).toHaveBeenCalledWith(CODE);
    expect(screen.getByText('billing.giftCard.from:{"sender":"Cindy Team"}')).toBeTruthy();
    expect(screen.getByText('Enjoy')).toBeTruthy();
    expect(screen.getByText('billing.giftCard.fields.validityValue:{"count":90}')).toBeTruthy();
    expect(api.redeemGiftCard).not.toHaveBeenCalled();

    click('billing.giftCard.confirmAction');

    await screen.findByText(/^billing\.giftCard\.doneTitle/);
    expect(api.redeemGiftCard).toHaveBeenCalledWith(CODE);
    expect(onRedeemed).toHaveBeenCalledExactlyOnceWith(CODE);
    expect(onClose).not.toHaveBeenCalled();
    click('billing.giftCard.done');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('states top-up balance and no expiry for a card someone bought', async () => {
    const purchased: BillingGiftCard = {
      ...card, destination: 'PURCHASED', claimDeadline: null, validityDays: null,
    };
    api.previewGiftCard.mockResolvedValue({ ok: true, card: purchased });
    api.redeemGiftCard.mockResolvedValue({
      ok: true,
      card: { ...purchased, status: 'CLAIMED_BY_YOU', claimedAt: '2026-11-19T12:00:00.000Z' },
      credit: { state: 'APPLIED', amount: '20', expiresAt: null },
    });
    open(CODE);

    await screen.findByText('billing.giftCard.confirmTitle');
    expect(screen.getByText('billing.balance.purchased')).toBeTruthy();
    expect(screen.getByText('billing.giftCard.fields.validityPermanent')).toBeTruthy();
    expect(screen.queryByText('billing.giftCard.fields.claimBy')).toBeNull();
    expect(screen.queryByText('billing.balance.promotional')).toBeNull();

    click('billing.giftCard.confirmAction');
    await screen.findByText('billing.giftCard.doneDescriptionPurchased');
  });

  it('tells the recipient a voided bought card cannot be redeemed right now', async () => {
    const purchased: BillingGiftCard = {
      ...card, destination: 'PURCHASED', claimDeadline: null, validityDays: null,
    };
    api.previewGiftCard.mockResolvedValue({ ok: true, card: { ...purchased, status: 'VOIDED' } });
    open(CODE);
    await screen.findByText('billing.giftCard.errors.voidedPurchased');
    expect(screen.queryByText('billing.giftCard.errors.voided')).toBeNull();
  });

  it('says so when a bought card is voided while the recipient confirms', async () => {
    api.previewGiftCard.mockResolvedValue({
      ok: true, card: { ...card, destination: 'PURCHASED', claimDeadline: null, validityDays: null },
    });
    api.redeemGiftCard.mockResolvedValue({ ok: false, reason: 'VOIDED' });
    open(CODE);
    await screen.findByText('billing.giftCard.confirmTitle');
    click('billing.giftCard.confirmAction');
    await screen.findByText('billing.giftCard.errors.voidedPurchased');
  });

  it.each([
    ['already yours', { ok: true, card: { ...card, status: 'CLAIMED_BY_YOU', claimedAt: '2026-11-19T08:00:00.000Z' } }],
    ['claimed by someone else', { ok: true, card: { ...card, status: 'CLAIMED' } }],
    ['voided', { ok: true, card: { ...card, status: 'VOIDED' } }],
    ['reported as already claimed', { ok: false, reason: 'ALREADY_CLAIMED' }],
  ])('reports a code that can no longer be used when the preview says it is %s', async (_label, preview) => {
    api.previewGiftCard.mockResolvedValue(preview);
    const { onCodeUnusable, onRedeemed } = open(CODE);
    await waitFor(() => expect(onCodeUnusable).toHaveBeenCalledExactlyOnceWith(CODE));
    expect(onRedeemed).not.toHaveBeenCalled();
  });

  it.each([
    ['ALREADY_CLAIMED', 'billing.giftCard.errors.alreadyClaimed', true],
    ['RATE_LIMITED', 'billing.giftCard.errors.rateLimited', false],
  ] as const)('reports a code that fails to redeem with %s only when it can no longer be used', async (reason, text, unusable) => {
    api.previewGiftCard.mockResolvedValue({ ok: true, card });
    api.redeemGiftCard.mockResolvedValue({ ok: false, reason });
    const { onCodeUnusable } = open(CODE);
    await screen.findByText('billing.giftCard.confirmTitle');
    click('billing.giftCard.confirmAction');
    await screen.findByText(text);
    if (unusable) expect(onCodeUnusable).toHaveBeenCalledExactlyOnceWith(CODE);
    else expect(onCodeUnusable).not.toHaveBeenCalled();
  });

  it('goes straight to confirmation for a code handed over by an app link', async () => {
    api.previewGiftCard.mockResolvedValue({ ok: true, card });
    open(CODE);

    await screen.findByText('billing.giftCard.confirmTitle');
    expect(api.previewGiftCard).toHaveBeenCalledWith(CODE);
  });

  it('prints the amount on the card face instead of repeating it below', async () => {
    api.previewGiftCard.mockResolvedValue({ ok: true, card: { ...card, amount: '19.90' } });
    open(CODE);

    const face = await screen.findByRole('img', { name: /^billing\.giftCard\.cardLabel/ });
    const printed = face.querySelector('[data-gift-card-amount]');
    expect(printed?.getAttribute('data-gift-card-amount')).toMatch(/^.19\.9$/);
    expect(printed?.querySelectorAll('path')).toHaveLength(5);
    expect(document.querySelector('.text-28')).toBeNull();
  });

  it('lays the amount out on a face this build does not know as the default face', async () => {
    api.previewGiftCard.mockResolvedValue({ ok: true, card: { ...card, faceCode: 'future-face' } });
    open(CODE);

    const face = await screen.findByRole('img', { name: /^billing\.giftCard\.cardLabel/ });
    expect(face.querySelectorAll('[data-gift-card-amount] path')).toHaveLength(3);
  });

  it('draws a card face the server added, and falls back whole when its image cannot load', async () => {
    const snow = {
      code: 'snow',
      names: { en: 'Snow · Night' },
      imageUrl: 'https://model-access.example.com/api/public/gift-cards/faces/snow.webp?v=0123456789ab',
      amount: { x: 600, baseline: 300, size: 228, maxWidth: 480, color: '#112233' },
    };
    api.previewGiftCard.mockResolvedValue({ ok: true, card: { ...card, faceCode: 'snow', face: snow } });
    open(CODE);

    const face = await screen.findByRole('img', { name: /^billing\.giftCard\.cardLabel/ });
    const remote = () => face.querySelector(`img[src="${snow.imageUrl}"]`);
    const amount = () => face.querySelector('[data-gift-card-amount] g');
    expect(face.querySelectorAll('img')).toHaveLength(1);
    expect(amount()).toBeNull();

    fireEvent.load(remote()!);
    expect(amount()?.getAttribute('fill')).toBe('#112233');
    expect(amount()?.getAttribute('transform')).toMatch(/^translate\(600 300\)/);

    fireEvent.error(remote()!);
    expect(remote()).toBeNull();
    expect(face.querySelectorAll('img')).toHaveLength(1);
    expect(amount()?.getAttribute('fill')).toBe('#F3EDE2');
    expect(amount()?.getAttribute('transform')).toMatch(/^translate\(80 372\)/);
  });

  it('explains which edition a card belongs to and keeps the input for another try', async () => {
    api.previewGiftCard.mockResolvedValue({ ok: false, reason: 'WRONG_REGION' });
    open();

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'C012-3456-789A-BCDE' } });
    click('billing.giftCard.continue');

    await screen.findByText('billing.giftCard.errors.wrongRegionCn');
    expect(screen.getByRole('textbox')).toBeTruthy();
    expect(api.redeemGiftCard).not.toHaveBeenCalled();
  });

  it('tells an organization identity that gift cards are for personal accounts', async () => {
    api.previewGiftCard.mockResolvedValue({ ok: false, reason: 'PERSONAL_REQUIRED' });
    open(CODE);
    await screen.findByText('billing.giftCard.errors.personalRequired');
    expect(api.redeemGiftCard).not.toHaveBeenCalled();
  });

  it('rejects text that is not a redeem code without asking the server', async () => {
    open();

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'not a code' } });
    click('billing.giftCard.continue');

    await screen.findByText('billing.giftCard.errors.notFound');
    expect(api.previewGiftCard).not.toHaveBeenCalled();
  });

  it('stays on confirmation when the redeem outcome is unknown so the user can retry safely', async () => {
    api.previewGiftCard.mockResolvedValue({ ok: true, card });
    api.redeemGiftCard.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce({
      ok: true,
      card: { ...card, status: 'CLAIMED_BY_YOU' },
      credit: { state: 'PENDING', amount: '20', expiresAt: null },
    });
    const { onRedeemed } = open(CODE);

    await screen.findByText('billing.giftCard.confirmTitle');
    click('billing.giftCard.confirmAction');
    await screen.findByText('billing.giftCard.errors.failed');
    expect(onRedeemed).not.toHaveBeenCalled();

    click('billing.giftCard.confirmAction');
    await screen.findByText('billing.giftCard.pendingTitle');
    await waitFor(() => expect(onRedeemed).toHaveBeenCalledOnce());
  });

  it('keeps the card being redeemed when another gift link arrives mid-request', async () => {
    api.previewGiftCard.mockResolvedValue({ ok: true, card });
    let finish!: (value: unknown) => void;
    api.redeemGiftCard.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const onRedeemed = vi.fn();
    const dialog = (code: string) => (
      <GiftCardRedeemDialog open initialCode={code} onClose={vi.fn()} onRedeemed={onRedeemed} />
    );
    const view = render(dialog(CODE));

    await screen.findByText('billing.giftCard.confirmTitle');
    click('billing.giftCard.confirmAction');
    await waitFor(() => expect(api.redeemGiftCard).toHaveBeenCalledWith(CODE));
    view.rerender(dialog('G0123456789ABCDF'));
    finish({
      ok: true,
      card: { ...card, status: 'CLAIMED_BY_YOU' },
      credit: { state: 'APPLIED', amount: '20', expiresAt: '2027-02-14T16:00:00.000Z' },
    });

    await waitFor(() => expect(onRedeemed).toHaveBeenCalledOnce());
    expect(api.previewGiftCard).toHaveBeenCalledTimes(1);
    expect(api.previewGiftCard).toHaveBeenCalledWith(CODE);
  });
});
