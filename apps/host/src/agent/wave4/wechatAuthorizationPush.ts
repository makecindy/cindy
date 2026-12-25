import {
  WECHAT_AUTHORIZATION_PUSH_CHANNEL,
} from '../../../../desktop/src/main/im/regionalPushDelivery.js';
import {
  validateWechatAuthorizationUrl,
} from '../../../../desktop/src/main/im/hostWechatAuthorization.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import type { RegionalPushFrame, SendToDocument } from './imRegionalPush.js';

export { WECHAT_AUTHORIZATION_PUSH_CHANNEL, validateWechatAuthorizationUrl };

const TERMINAL_WECHAT_AUTH_PHASES = new Set([
  'connected',
  'disconnected',
  'needs_reauth',
  'disabled_by_policy',
  'error',
]);

export function isTerminalWechatAuthPhase(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const phase = (payload as { phase?: unknown }).phase;
  return typeof phase === 'string' && TERMINAL_WECHAT_AUTH_PHASES.has(phase);
}

export async function sendWechatAuthorizationUrl(
  sendToDocument: SendToDocument | undefined,
  registration: DocumentRegistration,
  attemptId: string,
  rawUrl: string,
  refreshed: boolean,
  assertCurrent: () => void,
): Promise<void> {
  assertCurrent();
  if (!sendToDocument || registration.signal.aborted) {
    throw new Error('WECHAT_AUTHORIZATION_SCREEN_UNAVAILABLE');
  }
  const url = validateWechatAuthorizationUrl(rawUrl);
  if (!url) {
    throw new Error('WECHAT_AUTHORIZATION_URL_INVALID');
  }
  const frame: RegionalPushFrame = {
    type: 'plugin_push',
    channel: WECHAT_AUTHORIZATION_PUSH_CHANNEL,
    payload: { url, attemptId, refreshed },
    document: registration.document,
    ownerStamp: {
      dataOwnerId: registration.owner.dataOwnerId,
      ownerGeneration: registration.owner.ownerGeneration,
    },
  };
  let delivered = false;
  try {
    delivered = sendToDocument(registration, frame) === true;
  } catch {
    delivered = false;
  }
  if (!delivered) {
    throw new Error('WECHAT_AUTHORIZATION_SCREEN_UNAVAILABLE');
  }
}
