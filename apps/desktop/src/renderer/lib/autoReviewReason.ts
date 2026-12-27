import type { TFunction } from 'i18next';
import english from '@/i18n/locales/en/common.json';

export function localizeAutoReviewReason(reason: string, t: TFunction): string {
  const prompt = english.newChat.permissionPrompt;
  switch (reason) {
    case prompt.autoReviewNoRequest:
      return t('newChat.permissionPrompt.autoReviewNoRequest');
    case prompt.autoReviewTooLarge:
      return t('newChat.permissionPrompt.autoReviewTooLarge');
    case prompt.autoReviewGuestMemory:
      return t('newChat.permissionPrompt.autoReviewGuestMemory');
    case english.chat.remoteError.AUTO_REVIEW_NO_AVAILABLE_MODEL:
      return t('chat.remoteError.AUTO_REVIEW_NO_AVAILABLE_MODEL');
    case 'Automatic review is unavailable, so this action needs your confirmation.':
    case 'Automatic review could not complete, so this action needs your confirmation.':
    case 'Host could not verify the current authorization; this action needs your confirmation.':
      return t('newChat.permissionPrompt.autoReviewUnavailable');
    default:
      return reason;
  }
}
