import { parseAgentErrorCode } from '@cindy/maker-shared/error-redaction';

export function parseDesktopChatErrorCode(message: string) {
  return parseAgentErrorCode(message, ['SSH_EXEC_FAILED']);
}

export function autoReviewUnavailableGuidanceCode(sessionSource: unknown): string {
  return sessionSource === 'wechat' ? 'AUTO_REVIEW_UNAVAILABLE_WECHAT' : 'AUTO_REVIEW_UNAVAILABLE';
}

export function chatRemoteErrorGuidanceKey(
  code: string | undefined,
  sessionSource: unknown,
): string | undefined {
  if (!code) return undefined;
  if (code === 'SSH_EXEC_FAILED') return 'ipcError.SSH_EXEC_FAILED';
  if (code === 'REMOTE_CODEX_SOURCE_UNSUPPORTED') {
    return 'settings.remote.startSession.unsupportedCodexSource';
  }
  const guidanceCode =
    code === 'AUTO_REVIEW_UNAVAILABLE' ? autoReviewUnavailableGuidanceCode(sessionSource) : code;
  return `chat.remoteError.${guidanceCode}`;
}
