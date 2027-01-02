import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { makerChatStore, type ChatMessage } from '@/lib/makerChatStore';
import type { CompanionCloudSnapshot, CompanionTranscriptMessage } from '../../../shared/companionCloud';
import { companionCloudApi, useCompanionCloud } from './companionCloudStore';

const CLOUD_HISTORY_CLIENT_PREFIX = 'cloud-history:';
const DIRECT_CLIENT_PREFIX = 'chat-direct:';
const MAX_OVERLAP_SKIP_PAGES = 50;

function directClientMessageId(clientId: string): string | null {
  if (!clientId.startsWith(DIRECT_CLIENT_PREFIX)) return null;
  const sep = clientId.indexOf(':', DIRECT_CLIENT_PREFIX.length);
  return sep >= 0 && sep + 1 < clientId.length ? clientId.slice(sep + 1) : null;
}

function cloudMessageIdOf(message: ChatMessage): string | null {
  return message.clientId.startsWith(CLOUD_HISTORY_CLIENT_PREFIX)
    ? message.clientId.slice(CLOUD_HISTORY_CLIENT_PREFIX.length) : null;
}

export function isCloudScrollbackMessage(message: ChatMessage): boolean {
  const id = cloudMessageIdOf(message);
  return !!id && message.id === `cloud:${id}` && (message.role === 'user' || message.role === 'assistant');
}

export function isCompanionCloudScrollbackEligible(snapshot: CompanionCloudSnapshot, botId: string | null | undefined): boolean {
  if (!botId || !snapshot.enabled || !snapshot.selfDeviceId || snapshot.demotedBotIds.includes(botId)) return false;
  if (snapshot.localOnly?.some((entry) => entry.botId === botId)) return false;
  const actor = snapshot.actors.find((candidate) => candidate.externalId === botId);
  return Boolean(actor && actor.homeDeviceId === snapshot.selfDeviceId && actor.localPrunedBefore !== undefined);
}

export function resolveCompanionCloudScrollbackBotId(input: {
  botChatIdentity: { id: string; canonicalChat?: boolean; deviceId?: string | null } | null | undefined;
  session: {
    status?: string | null;
    remoteHostId?: string | null;
    companion?: { id?: string | null; role?: string | null } | null;
  } | null | undefined;
  companionStatus: string | null | undefined;
  remoteDeviceId: string | null | undefined;
  readOnly: boolean;
  sideChatCreatedAt: string | null | undefined;
}): string | null {
  if (input.readOnly || input.sideChatCreatedAt) return null;
  if (input.botChatIdentity) {
    return input.botChatIdentity.canonicalChat && !input.botChatIdentity.deviceId
      ? input.botChatIdentity.id
      : null;
  }
  if (input.remoteDeviceId || input.session?.remoteHostId) return null;
  if (input.session?.status !== 'active') return null;
  if (input.session.companion?.role !== 'canonical' || !input.session.companion.id) return null;
  if (input.companionStatus === 'deleting') return null;
  return input.session.companion.id;
}

export function cloudTranscriptMessageToChatMessage(message: CompanionTranscriptMessage): ChatMessage {
  const attachments = (message.attachments ?? []).map((file) => `[附件: ${file.name}]`);
  return {
    id: `cloud:${message.id}`,
    clientId: `${CLOUD_HISTORY_CLIENT_PREFIX}${message.id}`,
    role: message.role,
    content: [message.text, ...attachments].filter(Boolean).join('\n').trim(),
    createdAt: new Date(message.createdAt).toISOString(),
  };
}

function buildLocalDedupeSets(localMessages: readonly ChatMessage[]) {
  const knownIds = new Set<string>();
  const presentKeys = new Set<string>();
  for (const message of localMessages) {
    const cloudId = cloudMessageIdOf(message);
    if (cloudId) { knownIds.add(cloudId); continue; }
    const directId = directClientMessageId(message.clientId);
    if (directId) { knownIds.add(directId); continue; }
    if ((message.role === 'user' || message.role === 'assistant') && message.createdAt) {
      const ms = Date.parse(message.createdAt);
      if (Number.isFinite(ms)) presentKeys.add(`${message.role}:${ms}`);
    }
  }
  return { knownIds, presentKeys };
}

export function mergeCloudPrependMessages(
  cloudMessages: readonly ChatMessage[],
  localMessages: readonly ChatMessage[],
  clearedAtMs: number | null,
): ChatMessage[] {
  if (cloudMessages.length === 0) return localMessages as ChatMessage[];
  const { knownIds, presentKeys } = buildLocalDedupeSets(localMessages);
  const seenCloudIds = new Set<string>();
  const kept: Array<{ message: ChatMessage; index: number; ms: number }> = [];
  for (const message of cloudMessages) {
    const cloudId = cloudMessageIdOf(message);
    if (cloudId && (seenCloudIds.has(cloudId) || knownIds.has(cloudId))) continue;
    const ms = message.createdAt ? Date.parse(message.createdAt) : Number.NaN;
    if (clearedAtMs !== null && Number.isFinite(ms) && ms <= clearedAtMs) continue;
    if (Number.isFinite(ms) && presentKeys.has(`${message.role}:${ms}`)) continue;
    if (cloudId) seenCloudIds.add(cloudId);
    kept.push({ message, index: kept.length, ms });
  }
  if (kept.length === 0) return localMessages as ChatMessage[];
  if (localMessages.length === 0) return kept.map((entry) => entry.message);

  kept.sort((a, b) => {
    const aFinite = Number.isFinite(a.ms);
    const bFinite = Number.isFinite(b.ms);
    if (aFinite && bFinite && a.ms !== b.ms) return a.ms - b.ms;
    return a.index - b.index;
  });

  const merged: ChatMessage[] = [];
  let cloudIndex = 0;
  for (const local of localMessages) {
    const localMs = local.createdAt ? Date.parse(local.createdAt) : Number.NaN;
    if (Number.isFinite(localMs)) {
      while (cloudIndex < kept.length) {
        const cloudEntry = kept[cloudIndex]!;
        if (!Number.isFinite(cloudEntry.ms) || cloudEntry.ms < localMs) {
          merged.push(cloudEntry.message);
          cloudIndex += 1;
          continue;
        }
        if (cloudEntry.ms === localMs) {
          const cloudBeforeLocal =
            cloudEntry.message.role === 'user'
            || local.role === 'user'
            || local.role === 'assistant';
          if (cloudBeforeLocal) {
            merged.push(cloudEntry.message);
            cloudIndex += 1;
            continue;
          }
        }
        break;
      }
    }
    merged.push(local);
  }
  while (cloudIndex < kept.length) {
    merged.push(kept[cloudIndex]!.message);
    cloudIndex += 1;
  }
  return merged;
}

export interface CompanionCloudScrollbackState {
  eligible: boolean;
  localPrunedBefore: number | undefined;
  messages: ChatMessage[];
  loading: boolean;
  hasMoreCloud: boolean;
  offlineNotice: boolean;
  loadMore: () => Promise<boolean>;
  loadUpToTime: (targetTimeMs: number) => Promise<boolean>;
  loadUntilMessage: (targetClientId: string) => Promise<boolean>;
  retry: () => Promise<boolean>;
}

export function useCompanionCloudScrollback(input: {
  enabled: boolean;
  botId: string | null;
  sessionId: string | undefined;
  localHasMore: boolean;
  clearedAtMs: number | null;
}): CompanionCloudScrollbackState {
  const cloud = useCompanionCloud();
  const baseEligible = input.enabled && isCompanionCloudScrollbackEligible(cloud, input.botId);
  const prunedBefore = baseEligible && input.botId
    ? cloud.actors.find((candidate) => candidate.externalId === input.botId)?.localPrunedBefore
    : undefined;
  const clearedCoversPruned = input.clearedAtMs !== null && prunedBefore !== undefined && prunedBefore <= input.clearedAtMs;
  const eligible = baseEligible && !clearedCoversPruned;
  const localPrunedBefore = eligible ? prunedBefore : undefined;
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loading, setLoading] = useState(false);
  const [exhausted, setExhausted] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [browserOffline, setBrowserOffline] = useState(() => typeof navigator !== 'undefined' && navigator.onLine === false);
  const nextBeforeRef = useRef<string | undefined>(undefined);
  const loadingRef = useRef(false);
  const inFlightRef = useRef<Promise<boolean> | null>(null);
  const exhaustedRef = useRef(false);
  const oldestCloudMsRef = useRef<number | null>(null);
  const messagesRef = useRef<ChatMessage[]>(messages);
  messagesRef.current = messages;
  const epochRef = useRef(0);

  const scope = useMemo(() => ({
    eligible, botId: input.botId, sessionId: input.sessionId, clearedAtMs: input.clearedAtMs,
  }), [eligible, input.botId, input.sessionId, input.clearedAtMs]);
  const activeScope = useRef<typeof scope | null>(null);

  useLayoutEffect(() => {
    activeScope.current = scope;
    loadingRef.current = false;
    inFlightRef.current = null;
    exhaustedRef.current = false;
    oldestCloudMsRef.current = null;
    nextBeforeRef.current = undefined;
    messagesRef.current = [];
    setMessages([]);
    setLoading(false);
    setExhausted(false);
    setLoadFailed(false);
    return () => {
      activeScope.current = null;
      epochRef.current += 1;
    };
  }, [scope]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOnline = () => { setBrowserOffline(false); setLoadFailed(false); };
    const onOffline = () => setBrowserOffline(true);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => { window.removeEventListener('online', onOnline); window.removeEventListener('offline', onOffline); };
  }, []);

  const fetchPages = useCallback(async (options: {
    forceRetry: boolean;
    stopWhen?: (state: { addedCount: number; oldestMs: number | null; foundTarget: boolean }) => boolean;
    targetClientId?: string;
  }): Promise<boolean> => {
    if (activeScope.current !== scope || !eligible || !input.botId) return false;
    if (loadingRef.current) return false;
    if (!options.forceRetry && (exhaustedRef.current || loadFailed)) return false;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) { setBrowserOffline(true); setLoadFailed(true); return false; }
    const api = companionCloudApi();
    if (!api || typeof api.getCompanionTranscript !== 'function') return false;
    loadingRef.current = true;
    setLoading(true);
    setLoadFailed(false);
    const epoch = epochRef.current;
    const owner = getDataOwnerGeneration();
    const run = (async (): Promise<boolean> => {
      try {
        const localMessages = input.sessionId ? makerChatStore.getSnapshot(input.sessionId).messages : [];
        const { knownIds, presentKeys } = buildLocalDedupeSets(localMessages);
        for (const existing of messagesRef.current) {
          const existingId = cloudMessageIdOf(existing);
          if (existingId) knownIds.add(existingId);
        }
        let cursor = nextBeforeRef.current;
        let added: ChatMessage[] = [];
        let reachedEnd = false;
        let oldestMs = oldestCloudMsRef.current;
        let foundTarget = Boolean(
          options.targetClientId
          && (messagesRef.current.some((m) => m.clientId === options.targetClientId)
            || localMessages.some((m) => m.clientId === options.targetClientId)),
        );
        for (let pageIndex = 0; pageIndex < MAX_OVERLAP_SKIP_PAGES && !foundTarget; pageIndex += 1) {
          const page = await api.getCompanionTranscript(input.botId!, cursor);
          if (epochRef.current !== epoch || !isDataOwnerGenerationCurrent(owner)) return false;
          const pageAdded: ChatMessage[] = [];
          let crossedCleared = false;
          for (const item of page.messages) {
            if (oldestMs === null || item.createdAt < oldestMs) oldestMs = item.createdAt;
            if (input.clearedAtMs !== null && item.createdAt <= input.clearedAtMs) { crossedCleared = true; continue; }
            if (knownIds.has(item.id) || presentKeys.has(`${item.role}:${item.createdAt}`)) continue;
            const mapped = cloudTranscriptMessageToChatMessage(item);
            if (!mapped.content) continue;
            knownIds.add(item.id);
            pageAdded.push(mapped);
            if (options.targetClientId && mapped.clientId === options.targetClientId) {
              foundTarget = true;
            }
          }
          if (pageAdded.length > 0) added = [...pageAdded, ...added];
          if (!page.nextBefore || page.nextBefore === cursor || (crossedCleared && pageAdded.length === 0)) {
            cursor = undefined; reachedEnd = true; break;
          }
          cursor = page.nextBefore;
          if (options.stopWhen) {
            if (options.stopWhen({ addedCount: added.length, oldestMs, foundTarget })) break;
          } else if (added.length > 0) {
            break;
          }
        }
        if (epochRef.current !== epoch || !isDataOwnerGenerationCurrent(owner)) return false;
        nextBeforeRef.current = cursor;
        oldestCloudMsRef.current = oldestMs;
        if (reachedEnd) {
          exhaustedRef.current = true;
          setExhausted(true);
        }
        if (added.length > 0) {
          const nextMessages = [...added, ...messagesRef.current];
          messagesRef.current = nextMessages;
          setMessages(nextMessages);
          return options.targetClientId ? foundTarget : true;
        }
        return options.targetClientId ? foundTarget : !reachedEnd;
      } catch {
        if (epochRef.current === epoch && isDataOwnerGenerationCurrent(owner)) setLoadFailed(true);
        return false;
      } finally {
        if (epochRef.current === epoch) {
          loadingRef.current = false;
          inFlightRef.current = null;
          setLoading(false);
        }
      }
    })();
    inFlightRef.current = run;
    return run;
  }, [scope, eligible, input.botId, input.clearedAtMs, input.sessionId, loadFailed]);

  const loadMore = useCallback(() => fetchPages({ forceRetry: false }), [fetchPages]);
  const retry = useCallback(() => fetchPages({ forceRetry: true }), [fetchPages]);
  const loadUpToTime = useCallback(async (targetTimeMs: number): Promise<boolean> => {
    if (!eligible || !Number.isFinite(targetTimeMs)) return false;
    if (oldestCloudMsRef.current !== null && oldestCloudMsRef.current <= targetTimeMs) return false;
    if (inFlightRef.current) {
      await inFlightRef.current;
      if (oldestCloudMsRef.current !== null && oldestCloudMsRef.current <= targetTimeMs) return false;
    }
    return fetchPages({
      forceRetry: false,
      stopWhen: ({ oldestMs }) => oldestMs !== null && oldestMs <= targetTimeMs,
    });
  }, [eligible, fetchPages]);
  const loadUntilMessage = useCallback(async (targetClientId: string): Promise<boolean> => {
    if (activeScope.current !== scope || !targetClientId.startsWith(CLOUD_HISTORY_CLIENT_PREFIX)) return false;
    const hasLocally = () =>
      messagesRef.current.some((m) => m.clientId === targetClientId)
      || Boolean(input.sessionId && makerChatStore.getSnapshot(input.sessionId).messages.some((m) => m.clientId === targetClientId));
    if (hasLocally()) return true;
    if (!eligible) return false;
    if (inFlightRef.current) {
      await inFlightRef.current;
      if (activeScope.current !== scope) return false;
      if (hasLocally()) return true;
    }
    if (exhaustedRef.current) return false;
    return fetchPages({
      forceRetry: true,
      targetClientId,
      stopWhen: ({ foundTarget }) => foundTarget,
    });
  }, [scope, eligible, fetchPages, input.sessionId]);
  const offlineNotice = eligible && !exhausted && (loadFailed || (!input.localHasMore && browserOffline));
  return {
    eligible,
    localPrunedBefore,
    messages,
    loading,
    hasMoreCloud: eligible && !exhausted && !offlineNotice,
    offlineNotice,
    loadMore,
    loadUpToTime,
    loadUntilMessage,
    retry,
  };
}
