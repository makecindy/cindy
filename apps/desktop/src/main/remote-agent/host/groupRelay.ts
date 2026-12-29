import { createHash, randomBytes } from 'node:crypto';
import { remoteAgentErrorInfo } from '../remoteError.js';

import { parseProviderSharePeer, REMOTE_AGENT_GROUP_SWITCH_STATE_KEY, type RemoteAgentErrorInfo } from '@cindy/device-link';
import { isTerminalAgentErrorEvent, type AgentEvent } from '@cindy/maker-core';

export function isUnexpectedRelayClose(reason: string): boolean {
  return reason !== 'superseded' && reason !== 'controller-disconnected';
}

export function relayKeyFor(guestController: string): string {
  return createHash('sha256').update(`provider-group-relay\0${guestController}`).digest('hex').slice(0, 32);
}

export function reshareKeyFor(shareId: string, memberId: string): string {
  return createHash('sha256').update(`provider-group-reshare\0${shareId}\0${memberId}`).digest('hex').slice(0, 32);
}

export function reshareKeyForGuest(guestController: string): string | undefined {
  const peer = parseProviderSharePeer(guestController);
  return peer?.role === 'guest' ? reshareKeyFor(peer.shareId, peer.memberId) : undefined;
}

export function isRelaySessionId(id: string): boolean {
  return /^g[0-9a-f]{40}$/.test(id);
}

export function relaySessionIdFor(guestController: string, sessionId: string): string {
  return `g${createHash('sha256').update(`${guestController}\0${sessionId}`).digest('hex').slice(0, 40)}`;
}

export function relayDecisionRequestIdFor(guestController: string, requestId: string): string {
  const hex = createHash('sha256').update(`provider-group-decision\0${guestController}\0${requestId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const LOCATION_CODES = /^REMOTE_AGENT_(?:SHARE_PAUSED|SHARE_REMOVED|SHARE_UNAVAILABLE|PROVIDER_NOT_ALLOWED|RESHARE_NOT_ALLOWED|ACCOUNT_CHANGED|PEER_TOO_OLD|DEVICE_UNREACHABLE|BUSY|UNAVAILABLE)$|^(?:ACCESS_REVOKED|REMOTE_DISABLED|CHANNEL_NOT_ALLOWED|UNSUPPORTED_CAPABILITY|DEVICE_OFFLINE|PEER_RESET|TIMEOUT|INVOKE_TIMEOUT|LINK_CLOSED|LINK_NOT_OPEN|NOT_CONNECTED)$/;

export const RELAY_UNAVAILABLE_ERROR: RemoteAgentErrorInfo = {
  code: 'REMOTE_AGENT_UNAVAILABLE',
  message: '[REMOTE_AGENT_UNAVAILABLE] The computer running this task is not available right now.',
};

export const RELAY_RESERVE_ERROR: RemoteAgentErrorInfo = {
  code: 'REMOTE_AGENT_UNAVAILABLE',
  message: '[REMOTE_AGENT_UNAVAILABLE] Request blocked: the shared provider has reached its owner quota reserve.',
};

export function redactGuestReserveError(info: RemoteAgentErrorInfo): RemoteAgentErrorInfo {
  const code = /^\[([A-Z][A-Z0-9_]+)\]/.exec(info.message)?.[1] ?? info.code;
  return code === 'MODEL_SELECTION_UNAVAILABLE' ? { ...RELAY_RESERVE_ERROR } : info;
}

export function relayErrorForGuest(info: RemoteAgentErrorInfo | undefined): RemoteAgentErrorInfo | undefined {
  if (!info) return undefined;
  const code = /^\[([A-Z][A-Z0-9_]+)\]/.exec(info.message)?.[1] ?? info.code;
  if (code === 'MODEL_SELECTION_UNAVAILABLE') return { ...RELAY_RESERVE_ERROR };
  return LOCATION_CODES.test(code) ? { ...RELAY_UNAVAILABLE_ERROR } : info;
}

export function relayErrorInfoFrom(error: unknown): RemoteAgentErrorInfo {
  const info = remoteAgentErrorInfo(error);
  return relayErrorForGuest(info) ?? info;
}

export function relayConnId(attempt: number, connId: string): string {
  return `r${attempt}-${connId}`.slice(0, 64);
}

export const GROUP_SWITCH_STATE_KEY = REMOTE_AGENT_GROUP_SWITCH_STATE_KEY;

export function newGroupSwitchToken(): string {
  return randomBytes(24).toString('base64url');
}

export interface RelayRunFailure {
  message?: string;
  sdkError?: string;
  reason?: string;
  errorStatus?: number;
  usageLimit?: boolean;
  usageResetAt?: number;
  codexErrorInfo?: string;
}

export function relayRunFailureOf(event: unknown): RelayRunFailure | null {
  if (!event || typeof event !== 'object' || typeof (event as { type?: unknown }).type !== 'string') return null;
  const typed = event as AgentEvent;
  if (!isTerminalAgentErrorEvent(typed)) return null;
  const data = typed.data && typeof typed.data === 'object' ? typed.data as Record<string, unknown> : {};
  return {
    ...(typeof data.message === 'string' ? { message: data.message } : {}),
    ...(typeof data.sdkError === 'string' ? { sdkError: data.sdkError } : {}),
    ...(typeof data.reason === 'string' ? { reason: data.reason } : {}),
    ...(typeof data.errorStatus === 'number' ? { errorStatus: data.errorStatus } : {}),
    ...(data.usageLimit === true ? { usageLimit: true } : {}),
    ...(typeof data.usageResetAt === 'number' && Number.isFinite(data.usageResetAt) ? { usageResetAt: data.usageResetAt } : {}),
    ...(typeof data.codexErrorInfo === 'string' ? { codexErrorInfo: data.codexErrorInfo } : {}),
  };
}

export function relayMemberConnId(attempt: number, guestConnId: string): string | null {
  const prefix = `r${attempt}-`;
  return guestConnId.startsWith(prefix) ? guestConnId.slice(prefix.length) : null;
}
