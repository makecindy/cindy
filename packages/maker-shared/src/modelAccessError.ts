import { parseAgentErrorCode } from './errorRedaction.js';

const CODEX_MODEL_ACCESS_DENIED_DETAIL =
  'Access denied: this connection cannot access the selected model. Choose another available model and retry.';
export const CODEX_MODEL_ACCESS_DENIED_MESSAGE = `[MODEL_SELECTION_UNAVAILABLE] ${CODEX_MODEL_ACCESS_DENIED_DETAIL}`;

export function isCodexModelAccessDeniedMessage(message: string): boolean {
  if (!message.includes(CODEX_MODEL_ACCESS_DENIED_DETAIL)) return false;
  const parsed = parseAgentErrorCode(message);
  return parsed?.code === 'MODEL_SELECTION_UNAVAILABLE'
    && parsed.fallback.replace(/ \(HTTP (?:400|403|404)\)$/, '') === CODEX_MODEL_ACCESS_DENIED_DETAIL;
}
