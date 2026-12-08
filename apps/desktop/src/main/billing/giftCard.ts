import {
  GIFT_CARD_ERROR_CODES,
  giftCardFailureForError,
  projectGiftCardPreview,
  projectGiftCardRedemption,
} from '@cindy/maker-shared/gift-card';

import type { BillingGiftCardFailure } from '../../shared/billing.js';
import { ServerApiError } from '../serverApiClient.desktop.js';

export { GIFT_CARD_ERROR_CODES };
export const projectBillingGiftCardPreview = projectGiftCardPreview;
export const projectBillingGiftCardRedemption = projectGiftCardRedemption;

export function giftCardFailureOf(error: unknown): BillingGiftCardFailure | null {
  if (!(error instanceof ServerApiError)) return null;
  return giftCardFailureForError(error.code, error.statusCode);
}
