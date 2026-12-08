import { REMOTE_RESOURCE_GET_CHANNEL, REMOTE_RESOURCE_PROTOCOL_VERSION } from '@cindy/device-link';
import { isLegacyMailCard, parseMailCard, readMailCard } from '@cindy/maker-shared/ghost-card-form';
import { GHOST_CARD_HEIGHT_MAX, GHOST_CARD_HEIGHT_MIN, isValidGhostId } from '../../shared/ghost.js';
import { isGhostInstanceId } from '../../shared/pluginIdentity.js';
import { PLUGIN_CARD_HTML_PRIMITIVE } from './cardRemoteResource.js';
import { sanitizeGhostCardHtml } from './cardSanitizer.js';
import { renderMailCard } from './mailCards.js';
import { parseGhostCardPendingView, PLUGIN_CARD_PENDING_PRIMITIVE, type GhostCardPendingView } from '@cindy/maker-shared/ghost-card-action';

export const REMOTE_CARD_PRIMITIVES = ['plugin-card-actions', 'plugin-card-forms', PLUGIN_CARD_HTML_PRIMITIVE, PLUGIN_CARD_PENDING_PRIMITIVE];

export interface RemoteGhostCard {
  ghostId: string;
  html: string;
  height: number;
  revision: string;
  externalLinks: boolean;
  mailUpload?: boolean;
  /** `undefined`: the other computer does not report clicks; `null`: nothing in flight. */
  pending?: GhostCardPendingView | null;
}

type Invoke = (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>;

const ID_MAX = 128;
const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= ID_MAX;

export async function fetchRemoteGhostCard(
  invoke: Invoke, deviceId: unknown, sessionId: unknown, callId: unknown,
): Promise<{ card: RemoteGhostCard } | { card: null; unsupported?: true; failed?: true }> {
  if (!isId(deviceId) || !isId(sessionId) || !isId(callId)) return { card: null };
  const raw = await invoke(deviceId, REMOTE_RESOURCE_GET_CHANNEL, [{
    client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: REMOTE_CARD_PRIMITIVES },
    ref: { collectionId: 'plugin-results', kind: 'card', id: JSON.stringify([sessionId, callId]) },
  }]);
  const reply = raw as { ok?: unknown; result?: { blocks?: unknown } } | null;
  if (reply?.ok !== true) return { card: null, failed: true };
  const blocks = reply.result?.blocks;
  const block = Array.isArray(blocks)
    ? blocks.find((item): item is { primitive: string; data?: unknown } => !!item && typeof item === 'object' && (item as { primitive?: unknown }).primitive === 'plugin-card-actions')
    : undefined;
  const data = block?.data as { pluginId?: unknown; revision?: unknown; card?: unknown; mail?: unknown; legacyMail?: unknown; mailUpload?: unknown } | undefined;
  if (!data) return { card: null, unsupported: true };
  const ghostId = data.pluginId;
  const pending = parseGhostCardPendingView(data);
  const pendingField = pending === undefined ? {} : { pending };
  const validOwner = typeof ghostId === 'string' && (isValidGhostId(ghostId) || isGhostInstanceId(ghostId)) &&
    typeof data.revision === 'string' && data.revision.length <= 128;
  if (data.mail) {
    const mail = parseMailCard(data.mail);
    if (!mail || !validOwner) return { card: null };
    return { card: { ghostId: ghostId as string, html: renderMailCard(mail), height: 100, revision: data.revision as string,
      externalLinks: false, ...(data.mailUpload === true ? { mailUpload: true } : {}), ...pendingField } };
  }
  const card = data.card as { html?: unknown; height?: unknown; externalLinks?: unknown } | undefined;
  if (!card) return data.legacyMail ? { card: null } : { card: null, unsupported: true };
  if (typeof card.html !== 'string' || !validOwner) return { card: null };
  const sanitized = sanitizeGhostCardHtml(card.html);
  if (!sanitized.ok || readMailCard(sanitized.html) || isLegacyMailCard(sanitized.html)) return { card: null };
  const height = typeof card.height === 'number' && Number.isFinite(card.height)
    ? Math.min(GHOST_CARD_HEIGHT_MAX, Math.max(GHOST_CARD_HEIGHT_MIN, Math.round(card.height)))
    : GHOST_CARD_HEIGHT_MIN;
  return { card: { ghostId: ghostId as string, html: sanitized.html, height, revision: data.revision as string, externalLinks: card.externalLinks === true, ...pendingField } };
}
