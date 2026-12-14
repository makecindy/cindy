import {
  giftCardFailureForError,
  projectGiftCardPreview,
  projectGiftCardRedemption,
  type GiftCard,
  type GiftCardCredit,
  type GiftCardFailure,
} from '@cindy/maker-shared/gift-card';

export type GiftCardPost = (path: string, body: { code: string }, signal?: AbortSignal) => Promise<unknown>;

export type GiftCardPreviewResult =
  { ok: true; card: GiftCard } | { ok: false; reason: GiftCardFailure };
export type GiftCardRedeemResult =
  | { ok: true; card: GiftCard; credit: GiftCardCredit }
  | { ok: false; reason: GiftCardFailure };

function failureOf(error: unknown): GiftCardFailure | null {
  const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };
  if (typeof code !== 'string' || typeof status !== 'number') return null;
  return giftCardFailureForError(code, status);
}

export function createGiftCardApi(post: GiftCardPost) {
  return {
    async preview(code: string, signal?: AbortSignal): Promise<GiftCardPreviewResult> {
      let body: unknown;
      try {
        body = await post('/api/gift-cards/preview', { code }, signal);
      } catch (error) {
        const reason = failureOf(error);
        if (reason) return { ok: false, reason };
        throw error;
      }
      return { ok: true, ...projectGiftCardPreview(body) };
    },
    async redeem(code: string, signal?: AbortSignal): Promise<GiftCardRedeemResult> {
      let body: unknown;
      try {
        body = await post('/api/gift-cards/redeem', { code }, signal);
      } catch (error) {
        const reason = failureOf(error);
        if (reason) return { ok: false, reason };
        throw error;
      }
      return { ok: true, ...projectGiftCardRedemption(body) };
    },
  };
}

export type GiftCardApi = ReturnType<typeof createGiftCardApi>;
