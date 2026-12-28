import { createHash } from 'node:crypto';
import { extractDateHeader } from '@cindy/agent-net-protocol';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import { REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS } from '@cindy/device-link';
import type { DesktopTurnGrant } from '../protocol.js';

export const DESKTOP_TURN_PATH = '/api/device-link/desktop-turn';
const proofPath = '/api/agent-net/desktop-turn';

function proof(client: AgentNetClient, payload: object, now?: number): string {
  if (client.delegation || client.certificate.role !== 'owner' ||
      !client.certificate.networkId.startsWith('account:')) throw new Error('INVALID_TURN_IDENTITY');
  return client.header('POST', proofPath, JSON.stringify(payload), now);
}

export function enableTurnProof(client: AgentNetClient, token: string, now?: number) {
  const accessHash = createHash('sha256').update(token).digest('base64url');
  return { authorization: proof(client, { action: 'enable', accessHash }, now) };
}

export function validateTurnGrant(value: DesktopTurnGrant): DesktopTurnGrant {
  const url = new URL(value.baseUrl);
  if (url.origin !== value.baseUrl || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) ||
      typeof value.grantId !== 'string' || !/^[\w-]{43}$/.test(value.grantId) ||
      !Number.isSafeInteger(value.expiresAt)) throw new Error('INVALID_TURN_GRANT');
  return { baseUrl: url.origin, grantId: value.grantId, expiresAt: value.expiresAt };
}

export async function requestDesktopTurn(
  client: AgentNetClient, grant: DesktopTurnGrant, fetchImpl: typeof fetch,
  operation: { action: 'ice'; peerDeviceId: string } | { action: 'revoke' },
) {
  const { baseUrl, grantId } = validateTurnGrant(grant);
  const revoke = operation.action === 'revoke';
  const body = revoke ? { grantId } : { grantId, peerDeviceId: operation.peerDeviceId };
  const clockOffsets = client.clockOffsetStore();
  const signal = AbortSignal.timeout(revoke ? 3000 : REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS);
  for (let attempt = 0; attempt < 2; attempt++) {
    const signedOffset = clockOffsets.offsetMs(baseUrl);
    const authorization = proof(client, { action: operation.action, ...body }, Date.now() + signedOffset);
    const response = await fetchImpl(baseUrl + DESKTOP_TURN_PATH + (revoke ? '/revoke' : '/ice-servers'), {
      method: 'POST', redirect: 'error', cache: 'no-store',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    const clockAdjusted = response.redirected
      ? clockOffsets.hasDiverged(baseUrl, signedOffset)
      : clockOffsets.syncFromDateHeader(baseUrl, extractDateHeader(response.headers), signedOffset);
    if (!response.ok) {
      await response.body?.cancel();
      if (attempt === 0 && (response.status === 401 || response.status === 403) && clockAdjusted) continue;
      throw new Error('DESKTOP_TURN_DENIED');
    }
    return response.json();
  }
  throw new Error('DESKTOP_TURN_DENIED');
}
