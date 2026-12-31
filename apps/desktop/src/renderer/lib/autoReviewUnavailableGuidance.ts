import { isCodexModelAccessDeniedMessage } from '@cindy/maker-shared/model-access-error';

export function autoReviewUnavailableGuidanceCode(sessionSource: unknown): string {
  return sessionSource === 'wechat' ? 'AUTO_REVIEW_UNAVAILABLE_WECHAT' : 'AUTO_REVIEW_UNAVAILABLE';
}

export function chatRemoteErrorGuidanceKey(
  code: string | undefined,
  sessionSource: unknown,
  message?: string,
): string | undefined {
  if (!code) return undefined;
  if (code === 'MODEL_SELECTION_UNAVAILABLE' && message && isCodexModelAccessDeniedMessage(message)) {
    return 'chat.errorBanner.modelAccessDenied';
  }
  if (code === 'REMOTE_CODEX_SOURCE_UNSUPPORTED') {
    return 'settings.remote.startSession.unsupportedCodexSource';
  }
  const guidanceCode =
    code === 'AUTO_REVIEW_UNAVAILABLE' ? autoReviewUnavailableGuidanceCode(sessionSource) : code;
  return `chat.remoteError.${guidanceCode}`;
}

export function hasAutoReviewRecoveryActions(key: string | undefined): boolean {
  return key === 'chat.remoteError.AUTO_REVIEW_NO_AVAILABLE_MODEL'
    || key === 'chat.remoteError.AUTO_REVIEW_UNAVAILABLE'
    || key === 'chat.remoteError.AUTO_REVIEW_UNAVAILABLE_WECHAT'
    || key === 'chat.remoteError.AUTO_REVIEW_UNAVAILABLE_QUOTA';
}
