import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Alert, AppState, StyleSheet, View } from 'react-native';
import { useIsFocused, useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { BOT_DM_THREAD_ANCHOR_PREFIX, type BotDmThreadSummary } from '@cindy/maker-shared';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { useDeviceLinkPeerConnection } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { getSelfHostedRelayRouteGeneration, subscribeSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import { Text } from '@/components/AppText';
import { fontWeight, lineHeight, spacing, typeScale, useThemedStyles, type ThemeColors } from '@/theme';
import { companionChatScope, recallCompanionChat, rememberCompanionChat } from './companionChatMemory';
import { isSessionDeniedError } from './coldStartSessionDeviceResolver';
import { useRemoteCompanionQuery } from './useRemoteCompanionQuery';
import { ChatThreadSummary } from './ChatThreadSummary';
import { BotGroupMarkdownText } from './BotGroupMessageText';
import { normalizeRemoteMessages, type NormalizedRemoteMessage } from './messageNormalize';
import { companionThreadRoute } from './companionThreadRoute';
import { remoteSessionStore } from './remoteSessionStore';
import type { RemoteMessage, RemoteSession } from './types';

export interface CompanionThreads {
  threads: ReadonlyMap<string, BotDmThreadSummary>;
  avatar: ReactNode;
  busy: boolean;
  open(message: NormalizedRemoteMessage): void;
}

const CONTROLS_UNREADY_DISPLAY_DELAY_MS = 1_500;

function isCachedTopicList(value: unknown): value is BotDmThreadSummary[] {
  return Array.isArray(value) && value.every(topic => topic && typeof topic === 'object'
    && typeof topic.sessionId === 'string' && typeof topic.rootClientId === 'string' && typeof topic.replyCount === 'number');
}

export function useCompanionThreads({ deviceId, deviceName, botId: loadedBotId, sessionId, enabled, avatar: loadedAvatar, controlsReady = true, active = true }: {
  deviceId: string; deviceName: string; botId: string; sessionId: string; enabled: boolean; avatar: ReactNode; controlsReady?: boolean; active?: boolean;
}): CompanionThreads | undefined {
  const { accountGeneration } = useAuth();
  const { invoke } = useDeviceLinkActions();
  const { connectionEpoch } = useDeviceLinkPeerConnection();
  const focused = useIsFocused();
  const router = useRouter();
  const { t } = useTranslation();
  const chatScope = companionChatScope(accountGeneration, deviceId, sessionId);
  const botId = loadedBotId || (enabled ? recallCompanionChat(chatScope).botId ?? '' : '');
  const lastLoaded = useRef({ botId: loadedBotId, avatar: loadedAvatar });
  if (loadedBotId) lastLoaded.current = { botId: loadedBotId, avatar: loadedAvatar };
  const avatar = !loadedBotId && lastLoaded.current.botId === botId ? lastLoaded.current.avatar : loadedAvatar;
  const profile = useRemoteCompanionQuery<{ dmThreadsSupported?: boolean; canonicalSessionId?: string }>(
    deviceId, 'local-db:bots:get', [botId], { enabled: enabled && !!botId, active });
  const denied = enabled && isSessionDeniedError(profile.cause);
  const supported = enabled && !denied && profile.value?.dmThreadsSupported === true && profile.value.canonicalSessionId === sessionId;
  useEffect(() => {
    const rememberedBotId = recallCompanionChat(chatScope).botId;
    if (supported) rememberCompanionChat(chatScope, { botId });
    else if (rememberedBotId && (denied || (loadedBotId && rememberedBotId !== loadedBotId))) rememberCompanionChat(chatScope, { botId: undefined });
  }, [supported, denied, chatScope, botId, loadedBotId]);
  const query = useRemoteCompanionQuery<BotDmThreadSummary[]>(deviceId, 'local-db:bots:dm-thread:list', [{ botId, rootSessionId: sessionId }],
    { enabled: enabled && !!botId && !!sessionId && !denied && (supported || profile.value === null), active: active && supported, refreshIntervalMs: 10_000,
      persist: { key: `dm-topics:${sessionId}:${botId}`, validate: isCachedTopicList } });
  const known = supported || (enabled && !denied && profile.value === null && query.value !== null);
  const companionLoaded = !!loadedBotId;
  const threads = useMemo(() => new Map((query.value ?? []).map(thread => [thread.rootClientId, thread])), [query.value]);
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const listScope = JSON.stringify([accountGeneration, connectionEpoch, deviceId, botId, sessionId]);
  const listCheck = useRef({ scope: listScope, settled: 0, confirmed: false });
  if (listCheck.current.scope !== listScope) listCheck.current = { scope: listScope, settled: query.settledRevision, confirmed: false };
  if (listCheck.current.settled !== query.settledRevision) {
    listCheck.current = { scope: listScope, settled: query.settledRevision, confirmed: listCheck.current.confirmed || !query.error };
  }
  const scope = JSON.stringify([accountGeneration, connectionEpoch, deviceId, botId, sessionId, companionLoaded, enabled, controlsReady, query.online, focused, active]);
  const current = useRef(scope); current.current = scope;
  const pending = useRef<string | null>(null);
  const attempt = useRef(0);
  const [busyScope, setBusyScope] = useState<string | null>(null);
  useEffect(() => { pending.current = null; setBusyScope(null); return () => { attempt.current += 1; }; }, [scope]);
  const open = useCallback((message: NormalizedRemoteMessage) => {
    if (!supported || !companionLoaded || !controlsReady || !focused || !active || !query.online || pending.current === scope) return;
    const rootClientId = message.source.clientId || message.source.id;
    if (!listCheck.current.confirmed && threadsRef.current.has(rootClientId)) return;
    pending.current = scope; setBusyScope(scope);
    const request = ++attempt.current;
    const valid = () => current.current === scope && attempt.current === request && AppState.currentState === 'active';
    void (async () => {
      try {
        const result = await invoke<{ ok: boolean; sessionId?: string }>(deviceId, 'local-db:bots:dm-thread:ensure', [{
          botId, rootSessionId: sessionId, rootClientId, title: message.body.replace(/\s+/g, ' ').trim().slice(0, 60),
        }]);
        if (!valid()) return;
        if (!result.ok || !result.sessionId) throw new Error('Topic unavailable');
        const task = await invoke<RemoteSession>(deviceId, 'local-db:sessions:get', [result.sessionId]);
        if (!valid()) return;
        if (!task || task.id !== result.sessionId || task.source !== 'bot') throw new Error('Topic unavailable');
        remoteSessionStore.upsertDeviceSession(deviceId, deviceName, task);
        router.push(companionThreadRoute(deviceId, deviceName, botId, task.id, sessionId, rootClientId));
      } catch {
        if (valid()) Alert.alert(t('groupChat.thread.title'), t('groupChat.thread.openFailed'));
      } finally {
        if (pending.current === scope && attempt.current === request) pending.current = null;
        if (current.current === scope && attempt.current === request) setBusyScope(null);
      }
    })();
  }, [active, botId, companionLoaded, controlsReady, deviceId, deviceName, focused, invoke, query.online, router, scope, sessionId, supported, t]);
  const openRef = useRef(open);
  openRef.current = open;
  const stableOpen = useCallback((message: NormalizedRemoteMessage) => openRef.current(message), []);
  const readyScope = JSON.stringify([accountGeneration, connectionEpoch, deviceId, botId, sessionId, enabled, query.online, focused, active]);
  const validatedScopeRef = useRef<string | null>(controlsReady ? readyScope : null);
  if (controlsReady) validatedScopeRef.current = readyScope;
  const [recentlyReady, setRecentlyReady] = useState(controlsReady);
  useEffect(() => {
    if (controlsReady) {
      setRecentlyReady(true);
      return undefined;
    }
    const timer = setTimeout(() => setRecentlyReady(false), CONTROLS_UNREADY_DISPLAY_DELAY_MS);
    return () => clearTimeout(timer);
  }, [controlsReady]);
  const shownReady = controlsReady || (recentlyReady && validatedScopeRef.current === readyScope);
  const busy = busyScope === scope || !supported || !companionLoaded || !query.online || !shownReady || !active;
  return useMemo(() => known ? { threads, avatar, busy, open: stableOpen } : undefined,
    [known, threads, avatar, busy, stableOpen]);
}

export function CompanionThreadSummary({ message, topics }: { message: NormalizedRemoteMessage; topics: CompanionThreads }) {
  const thread = topics.threads.get(message.source.clientId || message.source.id);
  return thread ? <ChatThreadSummary avatars={topics.avatar ? [topics.avatar] : []} replyCount={thread.replyCount}
    lastReplyAt={thread.lastReplyAt} onPress={() => topics.open(message)} testID={`companion.thread.${thread.rootClientId}`} showEmpty={thread.rootClientId.startsWith(BOT_DM_THREAD_ANCHOR_PREFIX)} /> : null;
}

export function CompanionThreadRoot({ deviceId, rootSessionId, rootClientId, companionName, enabled, revoked = false }: {
  deviceId: string; rootSessionId: string; rootClientId: string; companionName: string; enabled: boolean; revoked?: boolean;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { accountGeneration } = useAuth();
  const authOwner = useSyncExternalStore(subscribeMobileAuthOwner, getMobileAuthOwner);
  const relayGeneration = useSyncExternalStore(subscribeSelfHostedRelayRoute, getSelfHostedRelayRouteGeneration);
  const allowDisplay = !revoked && !authOwner.switching;
  const queryEnabled = enabled && allowDisplay;
  const identity = JSON.stringify([
    authOwner.accountKey,
    authOwner.generation,
    relayGeneration,
    accountGeneration,
    deviceId,
    rootSessionId,
    rootClientId,
  ]);
  const query = useRemoteCompanionQuery<RemoteMessage[]>(deviceId, 'local-db:messages:around-client-id',
    [rootSessionId, rootClientId, { radius: 0 }], { enabled: queryEnabled });
  const denied = isSessionDeniedError(query.cause);
  const canDisplay = allowDisplay && !denied;
  const liveRoot = useMemo(() => normalizeRemoteMessages(query.value ?? [], { sessionSource: 'bot' })
    .find(row => row.source.clientId === rootClientId && (row.kind === 'user' || row.kind === 'assistant')), [query.value, rootClientId]);
  const retainedRef = useRef<{ identity: string; root: NormalizedRemoteMessage } | null>(null);
  if (!canDisplay || (retainedRef.current && retainedRef.current.identity !== identity)) {
    retainedRef.current = null;
  } else if (queryEnabled && liveRoot) {
    retainedRef.current = { identity, root: liveRoot };
  } else if (queryEnabled && query.value != null && !liveRoot) {
    retainedRef.current = null;
  }
  const root = canDisplay ? (liveRoot ?? (retainedRef.current?.identity === identity ? retainedRef.current.root : undefined)) : undefined;
  return <View style={styles.root} testID="companion.thread.root">
    {root ? <>
      <Text style={styles.author}>{root.kind === 'user' ? t('message.renderer.you') : companionName}</Text>
      <BotGroupMarkdownText content={root.body} authorKind={root.kind === 'user' ? 'user' : 'bot'} />
      {root.attachments?.map((attachment, index) => <Text key={index} style={styles.author}>{attachment.name}</Text>)}
    </> : <Text style={styles.author}>{t(revoked || denied || query.value || query.error ? 'groupChat.thread.sourceUnavailable' : 'groupChat.thread.sourceLoading')}</Text>}
    <Text style={styles.divider}>{t('groupChat.thread.replies')}</Text>
  </View>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  root: { gap: spacing.xs, paddingBottom: spacing.md },
  author: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, color: colors.textSecondary },
  divider: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, color: colors.textTertiary, borderTopWidth: 1, borderColor: colors.border, marginTop: spacing.md, paddingTop: spacing.md },
});
