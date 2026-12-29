import { GHOST_CARD_HEIGHT_DEFAULT, GHOST_CARD_HEIGHT_MAX, GHOST_CARD_HEIGHT_MIN } from '../../shared/ghost.js';
import type { AssistantRenderCard } from './assistantReplyHook.js';
import { sanitizeGhostCardHtml } from './cardSanitizer.js';

export function buildAssistantRenderCard(sessionId: string, clientId: string, card: AssistantRenderCard) {
  const sanitized = sanitizeGhostCardHtml(card.html);
  if (!sanitized.ok) return { ok: false as const, reason: sanitized.reason };
  const heightRaw =
    typeof card.height === 'number' && Number.isFinite(card.height)
      ? Math.round(card.height)
      : GHOST_CARD_HEIGHT_DEFAULT;
  const shared = {
    callId: clientId,
    ghostId: card.ghostId,
    sessionId,
    html: sanitized.html,
    updatedAt: Date.now(),
    height: Math.min(GHOST_CARD_HEIGHT_MAX, Math.max(GHOST_CARD_HEIGHT_MIN, heightRaw)),
  };
  return {
    ok: true as const,
    row: { ...shared, v: 1 },
    update: { ...shared, toolUseId: null, animatedHtml: null, turnCard: true },
  };
}
