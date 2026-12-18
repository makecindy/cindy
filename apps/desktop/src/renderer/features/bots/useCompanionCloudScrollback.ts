import { useCallback, useEffect, useRef, useState } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { makerChatStore, type ChatMessage } from '@/lib/makerChatStore';
import type { CompanionCloudSnapshot, CompanionTranscriptMessage } from '../../../shared/companionCloud';
import { companionCloudApi, useCompanionCloud } from './companionCloudStore';

const CLOUD_HISTORY_CLIENT_PREFIX = 'cloud-history:';
const DIRECT_CLIENT_PREFIX = 'chat-direct:';
const MAX_OVERLAP_SKIP_PAGES = 10;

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
  const kept: ChatMessage[] = [];
  for (const message of cloudMessages) {
    const cloudId = cloudMessageIdOf(message);
    if (cloudId && (seenCloudIds.has(cloudId) || knownIds.has(cloudId))) continue;
    const ms = message.createdAt ? Date.parse(message.createdAt) : Number.NaN;
    if (clearedAtMs !== null && Number.isFinite(ms) && ms <= clearedAtMs) continue;
    if (Number.isFinite(ms) && presentKeys.has(`${message.role}:${ms}`)) continue;
    if (cloudId) seenCloudIds.add(cloudId);
    kept.push(message);
  }
  return kept.length === 0 ? (localMessages as ChatMessage[]) : [...kept, ...localMessages];
}

export interface CompanionCloudScrollbackState {
  eligible: boolean;
  messages: ChatMessage[];
  loading: boolean;
  hasMoreCloud: boolean;
  offlineNotice: boolean;
  loadMore: () => Promise<boolean>;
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
  const eligible = input.enabled && isCompanionCloudScrollbackEligible(cloud, input.botId);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loading, setLoading] = useState(false);
  const [exhausted, setExhausted] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [browserOffline, setBrowserOffline] = useState(() => typeof navigator !== 'undefined' && navigator.onLine === false);
  const nextBeforeRef = useRef<string | undefined>(undefined);
  const loadingRef = useRef(false);
  const messagesRef = useRef<ChatMessage[]>(messages);
  messagesRef.current = messages;
  const epochRef = useRef(0);

  useEffect(() => {
    epochRef.current += 1;
    loadingRef.current = false;
    nextBeforeRef.current = undefined;
    setMessages([]);
    setLoading(false);
    setExhausted(false);
    setLoadFailed(false);
  }, [eligible, input.botId, input.sessionId]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOnline = () => { setBrowserOffline(false); setLoadFailed(false); };
    const onOffline = () => setBrowserOffline(true);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => { window.removeEventListener('online', onOnline); window.removeEventListener('offline', onOffline); };
  }, []);

  const fetchOlder = useCallback(async (forceRetry: boolean): Promise<boolean> => {
    if (!eligible || !input.botId || loadingRef.current) return false;
    if (!forceRetry && (exhausted || loadFailed)) return false;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) { setBrowserOffline(true); setLoadFailed(true); return false; }
    const api = companionCloudApi();
    if (!api || typeof api.getCompanionTranscript !== 'function') return false;
    loadingRef.current = true;
    setLoading(true);
    setLoadFailed(false);
    const epoch = epochRef.current;
    const owner = getDataOwnerGeneration();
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
      for (let pageIndex = 0; pageIndex < MAX_OVERLAP_SKIP_PAGES; pageIndex += 1) {
        const page = await api.getCompanionTranscript(input.botId, cursor);
        if (epochRef.current !== epoch || !isDataOwnerGenerationCurrent(owner)) return false;
        const pageAdded: ChatMessage[] = [];
        let crossedCleared = false;
        for (const item of page.messages) {
          if (input.clearedAtMs !== null && item.createdAt <= input.clearedAtMs) { crossedCleared = true; continue; }
          if (knownIds.has(item.id) || presentKeys.has(`${item.role}:${item.createdAt}`)) continue;
          const mapped = cloudTranscriptMessageToChatMessage(item);
          if (!mapped.content) continue;
          knownIds.add(item.id);
          pageAdded.push(mapped);
        }
        if (pageAdded.length > 0) added = [...pageAdded, ...added];
        if (!page.nextBefore || page.nextBefore === cursor || (crossedCleared && pageAdded.length === 0)) {
          cursor = undefined; reachedEnd = true; break;
        }
        cursor = page.nextBefore;
        if (added.length > 0) break;
      }
      if (epochRef.current !== epoch || !isDataOwnerGenerationCurrent(owner)) return false;
      nextBeforeRef.current = cursor;
      if (reachedEnd) setExhausted(true);
      if (added.length > 0) { setMessages((prev) => [...added, ...prev]); return true; }
      return !reachedEnd;
    } catch {
      if (epochRef.current === epoch && isDataOwnerGenerationCurrent(owner)) setLoadFailed(true);
      return false;
    } finally {
      if (epochRef.current === epoch) { loadingRef.current = false; setLoading(false); }
    }
  }, [eligible, exhausted, input.botId, input.clearedAtMs, input.sessionId, loadFailed]);

  const loadMore = useCallback(() => fetchOlder(false), [fetchOlder]);
  const retry = useCallback(() => fetchOlder(true), [fetchOlder]);
  const offlineNotice = eligible && !input.localHasMore && !exhausted && (loadFailed || browserOffline);
  return { eligible, messages, loading, hasMoreCloud: eligible && !exhausted && !offlineNotice, offlineNotice, loadMore, retry };
}
