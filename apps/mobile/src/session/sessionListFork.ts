import AsyncStorage from '@react-native-async-storage/async-storage';
import { randomUUID } from 'expo-crypto';
import { isSharedTaskPeer } from '@cindy/device-link';
import {
  forkChoiceKey, extractForkErrorCode, isForkTransportFailure, recoverForkRequest, shouldForgetForkRequest,
  type ForkRequest,
} from '@cindy/maker-shared/fork-request';
import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { isHostManagedSession } from './hostManagedSession';
import { compareMessageOrder, hasMoreOlderMessages } from './messagePaging';
import type { RemoteSession } from './types';

export function sessionAllowsListFork(session: RemoteSession | null | undefined): boolean {
  return !!session && session.status === 'active' && !session.remoteHostId
    && !session.cacheSeeded && !session.pendingLocalCreation && session._count?.messages !== 0
    && !isHostManagedSession(session) && session.source !== 'review' && session.source !== 'plugin-page'
    && session.source !== 'group-chat' && (session.source !== 'side-chat' || session.sideChatPromoted === true)
    && !isSharedTaskPeer(session.deviceLinkDeviceId ?? '') && !isSharedTaskPeer(session.canonicalDeviceId ?? '');
}

type ForkMaker = Pick<MobileMakerTransport, 'getSession' | 'listMessages' | 'getForkCapabilities' | 'requestFork' | 'fork'>;
type ListForkResult =
  | { state: 'complete'; session: RemoteSession }
  | { state: 'busy' | 'pending' | 'check-list' };
const inFlight = new Set<string>();

export async function latestCompletedReply(maker: ForkMaker, sessionId: string, assertCurrent: () => void): Promise<string> {
  const session = await maker.getSession(sessionId);
  assertCurrent();
  if (session?.id !== sessionId || !sessionAllowsListFork(session)) throw new Error('[FORK_UNSUPPORTED_HISTORY]');
  const started = session.activeTurnStartedAt ?? 0;
  const ended = session.lastTurnEndedAt ?? 0;
  const beforeTs = started > ended ? (ended ? ended + 1 : started) : undefined;
  const clearedAt = session.clearedAt ? Date.parse(session.clearedAt) : -Infinity;
  const limit = 100;
  let before: string | undefined;
  for (let page = 0; page < 3; page++) {
    const rows = await maker.listMessages(sessionId, before ? { limit, before } : { limit, beforeTs });
    assertCurrent();
    const newestFirst = rows.slice().sort((left, right) => compareMessageOrder(right, left));
    const anchor = newestFirst.find(row => {
      const time = Date.parse(row.createdAt);
      return row.sessionId === sessionId && row.role === 'assistant' && row.clientId?.trim()
        && !('rewindAt' in row && row.rewindAt != null)
        && time > clearedAt && (beforeTs === undefined || time < beforeTs);
    });
    if (anchor) return anchor.clientId.trim();
    const oldest = newestFirst.at(-1);
    if (!oldest?.id || before === oldest.id || Date.parse(oldest.createdAt) <= clearedAt
      || !hasMoreOlderMessages(rows, limit)) break;
    before = oldest.id;
  }
  throw new Error('[NO_PRIOR_ASSISTANT]');
}

function restoreRequest(saved: string, sessionId: string): ForkRequest {
  if (saved.length <= 8192) {
    try {
      const request = JSON.parse(saved) as ForkRequest;
      if (request.version === 1 && request.action === 'status' && request.sourceSessionId === sessionId
        && typeof request.requestId === 'string' && request.requestId
        && typeof request.messageClientId === 'string' && request.messageClientId && !request.target) return request;
    } catch { }
  }
  throw new Error('[FORK_RECEIPT_UNAVAILABLE]');
}

export async function forkLatestSessionReply(
  maker: ForkMaker, deviceId: string, sessionId: string, assertCurrent: () => void, checkOnly: boolean, forkTeamContext?: true | 'handoff', confirmedAnchor?: string,
): Promise<ListForkResult> {
  const legacyKey = `cindy.list-fork.v1:${JSON.stringify([getMobileAuthOwner().accountKey, deviceId, sessionId])}`;
  const choice = { ...(forkTeamContext ? { forkTeamContext: true as const } : {}), ...(forkTeamContext === 'handoff' ? { allowPluginHandoff: true as const } : {}) };
  const mode = forkChoiceKey(choice);
  const key = legacyKey + JSON.stringify([confirmedAnchor ?? null, mode]);
  if (inFlight.has(legacyKey)) return { state: 'busy' };
  inFlight.add(legacyKey);
  try {
    const legacy = await AsyncStorage.getItem(legacyKey);
    assertCurrent();
    if (legacy) {
      const prior = restoreRequest(legacy, sessionId);
      if (forkChoiceKey(prior) === mode && (!confirmedAnchor || prior.messageClientId === confirmedAnchor)) {
        if (!await AsyncStorage.getItem(key)) await AsyncStorage.setItem(key, legacy);
        await AsyncStorage.removeItem(legacyKey);
      }
    }
    const saved = await AsyncStorage.getItem(key);
    assertCurrent();
    if (checkOnly && saved === null) return { state: 'check-list' };
    let supportsReceipts = false;
    try {
      const capabilities = await maker.getForkCapabilities(forkTeamContext ? sessionId : undefined);
      supportsReceipts = capabilities?.forkRequestVersion === 1;
      if (forkTeamContext && !capabilities?.forkTeamContext) throw new Error('[FORK_TEAM_UNAVAILABLE]');
    } catch (error) {
      const code = extractForkErrorCode(error)?.replace(/^DEVICE_LINK_/, '');
      if (code !== 'INVALID_PARAMS' && code !== 'UNSUPPORTED_CAPABILITY' && code !== 'CHANNEL_NOT_ALLOWED') throw error;
    }
    assertCurrent();
    if (forkTeamContext && !supportsReceipts) throw new Error('[FORK_TEAM_UNAVAILABLE]');
    if (!supportsReceipts) {
      if (saved !== null) throw new Error('[FORK_RECEIPT_UNAVAILABLE]');
      const anchor = confirmedAnchor ?? await latestCompletedReply(maker, sessionId, assertCurrent);
      assertCurrent();
      try {
        const child = await maker.fork(sessionId, anchor);
        return child?.id ? { state: 'complete', session: child } : { state: 'check-list' };
      } catch (error) {
        if (isForkTransportFailure(error)) return { state: 'check-list' };
        throw error;
      }
    }
    let request: ForkRequest;
    if (saved !== null) {
      request = restoreRequest(saved, sessionId);
      if (forkChoiceKey(request) !== mode || (confirmedAnchor && request.messageClientId !== confirmedAnchor)) throw new Error('[FORK_RECEIPT_UNAVAILABLE]');
    } else {
      const messageClientId = confirmedAnchor ?? await latestCompletedReply(maker, sessionId, assertCurrent);
      assertCurrent();
      request = { version: 1, action: 'create', requestId: randomUUID(), sourceSessionId: sessionId, messageClientId, ...choice };
      await AsyncStorage.setItem(key, JSON.stringify({ ...request, action: 'status' }));
    }
    assertCurrent();
    const receipt = await recoverForkRequest(request, attempt => {
      assertCurrent();
      return maker.requestFork(attempt);
    }).catch(async (error: unknown) => {
      assertCurrent();
      if (shouldForgetForkRequest(request.action, error)) await AsyncStorage.removeItem(key);
      throw error;
    });
    assertCurrent();
    if (receipt.state === 'complete' && receipt.session?.id) {
      await AsyncStorage.removeItem(key).catch(() => undefined);
      return { state: 'complete', session: receipt.session };
    }
    if (receipt.state === 'failed' || receipt.state === 'not-sent') {
      await AsyncStorage.removeItem(key);
      throw receipt.failure ?? new Error('[FORK_FAILED]');
    }
    return { state: 'pending' };
  } finally {
    inFlight.delete(legacyKey);
  }
}
