import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useFocusEffect } from 'expo-router';
import { remoteSessionStore } from './remoteSessionStore';
import { startFocusedTopicSubscription } from '@/device-link/focusedTopicSubscription';
import { ActivityIndicator, View, useWindowDimensions } from 'react-native';
import { useTranslation } from 'react-i18next';
import { mobileToolRowWording } from '@/i18n/toolWording';
import { projectBotGroupProcess, readBotGroupProcessMessages, isBotGroupProcessMessageVisible, type BotGroupProcessRef, type BotGroupProcessMessage } from '@cindy/maker-shared/botGroupChat';
import { projectWorkActivities, summarizeTeammateWork, teammateWorkSummaryText } from '@cindy/maker-shared/work-activity-projection';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { Text } from '@/components/AppText';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { useAuth } from '@/auth/AuthContext';
import { useTheme } from '@/theme';
import { spacing, typeScale, lineHeight } from '@/theme/tokens';
import { TeammateProcess, TeammateWorkSegment, useTeammateElapsedTitle } from './TeammateProcess';
import { BotGroupMarkdownText } from './BotGroupMessageText';
import { MessagePayloadModal, WorkToolActivityRow } from './MessageRenderer';
import { buildTextPayload, type MessagePayload } from './messagePayload';
import { ImageLightbox } from './ImageLightbox';
import { InlinePreviewCovered } from './messageHistoryActivity';
import { collectMobileMessageGalleryImages, isLightboxMediaKind, lightboxImagesForPayload } from './messageGallery';
import { useBotGroupRemoteMedia } from './useBotGroupRemoteMedia';
import { normalizeRemoteMessages } from './messageNormalize';
import { buildMessageContentLayout } from './messageContentLayout';
import { fetchMobileToolInputDetail, formatFullToolInput, type MobileToolInputProjection } from './messageToolPayloadProjection';
import type { RemoteMessage } from './types';

type ProcessMessage = BotGroupProcessMessage & Partial<Pick<RemoteMessage, 'id' | 'mobileToolInputProjection'>>;

type ProcessResult = { messages: BotGroupProcessMessage[]; failed: boolean };
type CachedProcess = {
  result: ProcessResult;
  boundary: boolean;
  mirror: readonly RemoteMessage[];
  invalidation: object | undefined;
  subscription: number | null;
  connectionEpoch: number | undefined;
};
const ProcessCache = createContext<Map<string, CachedProcess> | null>(null);

export function BotGroupProcessCacheProvider({ scope, active = true, children }: { scope: string; active?: boolean; children: ReactNode }) {
  const { accountGeneration } = useAuth();
  const cache = useMemo(() => new Map<string, CachedProcess>(), [accountGeneration, scope]);
  useFocusEffect(useCallback(() => () => cache.clear(), [cache]));
  useEffect(() => { if (!active) cache.clear(); }, [active, cache]);
  return <ProcessCache.Provider value={cache}>{children}</ProcessCache.Provider>;
}

export function BotGroupProcess({ process, owned, deviceId }: { process: BotGroupProcessRef; owned: boolean; deviceId: string }) {
  const { accountGeneration } = useAuth();
  const cache = useContext(ProcessCache);
  const executionDeviceId = process.deviceId || deviceId;
  const cacheKey = JSON.stringify([accountGeneration, executionDeviceId, process.groupId, process.sessionId, process.clientId, process.executionId]);
  if (!owned || !executionDeviceId) { cache?.delete(cacheKey); return null; }
  return <BotGroupProcessHistory key={cacheKey} cacheKey={cacheKey} process={process} deviceId={executionDeviceId} />;
}
function BotGroupProcessHistory({ process, deviceId, cacheKey }: { process: BotGroupProcessRef; deviceId: string; cacheKey: string }) {
  const cache = useContext(ProcessCache);
  const cachedResult = cache?.get(cacheKey)?.result;
  const cachedDurationMs = useMemo(
    () => (cachedResult ? projectBotGroupProcess(cachedResult.messages, false).durationMs : undefined),
    [cachedResult],
  );
  const [loadedDurationMs, setLoadedDurationMs] = useState<number | undefined>(cachedDurationMs);
  const title = useTeammateElapsedTitle(false, undefined, process.durationMs ?? loadedDurationMs ?? cachedDurationMs);
  return <View style={{ marginTop: 2, marginBottom: spacing.xs }}><TeammateProcess id={`group-process:${process.executionId}`} title={title} compact>
    <BotGroupProcessBody process={process} deviceId={deviceId} cacheKey={cacheKey} onDurationMs={setLoadedDurationMs} />
  </TeammateProcess></View>;
}

function BotGroupProcessBody({ process, deviceId, cacheKey, onDurationMs }: {
  process: BotGroupProcessRef;
  deviceId: string;
  cacheKey: string;
  onDurationMs: (durationMs: number | undefined) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const link = useDeviceLink();
  const { invoke, subscribe, unsubscribe, getSubscriptionIdentity } = link;
  const latestLink = useRef(link); latestLink.current = link;
  const cache = useContext(ProcessCache);
  const subscriptionIdentity = getSubscriptionIdentity?.(deviceId, [`session:${process.sessionId}`]) ?? null;
  const refreshAfterRecovery = useRef<(() => void) | null>(null);
  const observedSubscription = useRef(subscriptionIdentity);
  const [result, setResult] = useState<ProcessResult | undefined>(() => cache?.get(cacheKey)?.result);
  const [attempt, retry] = useState(0);
  const [subscriptionFailed, setSubscriptionFailed] = useState(false);
  const [loading, setLoading] = useState(() => !cache?.get(cacheKey)?.result);
  const projection = useMemo(() => projectBotGroupProcess(result?.messages ?? [], false), [result]);
  useEffect(() => {
    if (projection.durationMs !== undefined) onDurationMs(projection.durationMs);
  }, [onDurationMs, projection.durationMs]);
  useFocusEffect(useCallback(() => {
    let cancelled = false;
    let closed = false;
    setSubscriptionFailed(false);
    const snapshot = () => ({
      mirror: remoteSessionStore.getMessages(process.sessionId),
      invalidation: remoteSessionStore.getHistoryInvalidationToken(process.sessionId),
      subscription: latestLink.current.getSubscriptionIdentity?.(deviceId, [`session:${process.sessionId}`]) ?? null,
      connectionEpoch: latestLink.current.getConnectionState?.(deviceId).connectionEpoch,
    });
    const cached = cache?.get(cacheKey);
    const current = snapshot();
    const reusable = attempt === 0 && cached && cached.invalidation === current.invalidation
      && cached.connectionEpoch === current.connectionEpoch && (cached.boundary
        || cached.mirror === current.mirror && cached.subscription === current.subscription
          && (current.subscription !== null || cached.result.failed));
    if (reusable) {
      cache?.delete(cacheKey); cache?.set(cacheKey, cached);
      setResult(cached.result); setLoading(false);
      if (cached.boundary) return;
    }
    let latestResult = cached?.result ?? result;
    let reading = false;
    let refreshPending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lease = remoteSessionStore.acquireSessionMessageWork(process.sessionId, true);
    const offTopic = startFocusedTopicSubscription({ deviceId, owner: `group-history:${process.executionId}`,
      topic: `session:${process.sessionId}`, unsubscribe,
      subscribe: async (...args) => {
        try {
          await subscribe(...args);
          if (!cancelled && !closed) setSubscriptionFailed(false);
        } catch (error) {
          if (!cancelled && !closed) setSubscriptionFailed(true);
          throw error;
        }
      } });
    const stopUpdates = () => { if (closed) return; closed = true; clearTimeout(timer); off(); offTopic(); lease.release(); if (!cancelled) setSubscriptionFailed(false); };
    const refresh = () => {
      if (cancelled || closed) return;
      if (reading) { refreshPending = true; return; }
      clearTimeout(timer);
      reading = true;
      refreshPending = false;
      const atRead = snapshot();
      const remember = (nextResult: ProcessResult) => {
        latestResult = nextResult;
        cache?.delete(cacheKey);
        cache?.set(cacheKey, { ...atRead, result: nextResult, boundary: closed && !nextResult.failed });
        while (cache && cache.size > 64) cache.delete(cache.keys().next().value!);
        setResult(nextResult); setLoading(false);
      };
      const active = () => !cancelled;
      setLoading(true);
      void readBotGroupProcessMessages(process, clientId => invoke<BotGroupProcessMessage[]>(deviceId,
        'local-db:messages:around-client-id', [process.sessionId, clientId, { radius: 80 }], {
          background: true,
          preSend: () => { if (!active()) throw new Error('Group history read cancelled'); },
        }), () => !active(), () => { if (active()) stopUpdates(); })
        .then(messages => { if (active()) remember({ messages, failed: false }); })
        .catch(() => { if (active()) remember({ messages: latestResult?.messages ?? [], failed: true }); })
        .finally(() => {
          reading = false;
          if (refreshPending) refresh();
        });
    };
    const changed = () => {
      if (cancelled || closed) return;
      if (reading) { refreshPending = true; return; }
      clearTimeout(timer);
      timer = setTimeout(refresh, 50);
    };
    let messages = remoteSessionStore.getMessages(process.sessionId);
    let invalidation = remoteSessionStore.getHistoryInvalidationToken(process.sessionId);
    const off = remoteSessionStore.subscribe(() => {
      const next = remoteSessionStore.getMessages(process.sessionId);
      const nextInvalidation = remoteSessionStore.getHistoryInvalidationToken(process.sessionId);
      const invalidated = nextInvalidation !== undefined && nextInvalidation !== invalidation;
      const origin = remoteSessionStore.getSessionDeviceId(process.sessionId);
      if (cancelled || closed || (next === messages && !invalidated) || (origin && origin !== deviceId)) return;
      messages = next;
      invalidation = nextInvalidation;
      changed();
    });
    refreshAfterRecovery.current = changed;
    if (!reusable) refresh();
    return () => { cancelled = true; refreshAfterRecovery.current = null; stopUpdates(); };
  }, [invoke, subscribe, unsubscribe, deviceId, process.sessionId, process.clientId, process.executionId, attempt, cache, cacheKey]));
  useEffect(() => {
    if (observedSubscription.current === subscriptionIdentity) return;
    observedSubscription.current = subscriptionIdentity;
    if (subscriptionIdentity !== null) {
      setSubscriptionFailed(false);
      refreshAfterRecovery.current?.();
    }
  }, [subscriptionIdentity]);
  const failed = result?.failed || subscriptionFailed;
  return <>
    {loading && <ActivityIndicator color={colors.textSecondary} />}
    {failed && !loading && <>
      <Text style={{ color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption }}>{t('chat.teammateProcess.unavailable')}</Text>
      <MainWindowActionButton action={{ label: t('chat.teammateProcess.retry'), onPress: () => retry(v => v + 1) }} />
    </>}
    {projection.segments.length
      ? <BotGroupProcessEntries messages={result?.messages ?? []} id={`group-process:${process.executionId}`} deviceId={deviceId} sessionId={process.sessionId} />
      : !failed && !loading && <Text style={{ color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption }}>{t('chat.teammateProcess.empty')}</Text>}
  </>;
}

export function BotGroupProcessEntries({ messages, id, deviceId, sessionId, running = false }: { messages: readonly ProcessMessage[]; id: string; deviceId: string; sessionId: string; running?: boolean }) {
  const { t } = useTranslation();
  const projection = useMemo(() => projectBotGroupProcess(messages, running), [messages, running]);
  const { width } = useWindowDimensions();
  const contentLayout = useMemo(() => buildMessageContentLayout({ screenWidth: width }), [width]);
  const [payload, setPayload] = useState<MessagePayload | null>(null);
  const closePayload = useCallback(() => setPayload(null), []);
  const { invoke } = useDeviceLinkActions();
  const loadToolInput = useCallback((ref: MobileToolInputProjection) => fetchMobileToolInputDetail(ref,
    (messageId, options) => invoke<RemoteMessage[]>(deviceId, 'local-db:messages:around', [sessionId, messageId, options])), [invoke, deviceId, sessionId]);
  const resolveMedia = useBotGroupRemoteMedia(deviceId);
  const actions = useMemo(() => ({ isSessionStreaming: running, onOpenPayload: setPayload, onLoadToolInput: loadToolInput,
    onResolveRemoteMedia: resolveMedia }), [running, loadToolInput, resolveMedia]);
  const tools = useMemo(() => new Map(normalizeRemoteMessages(messages
    .filter(isBotGroupProcessMessageVisible)
    .map(message => ({ ...message, id: message.id ?? message.clientId, sessionId,
      role: message.role as RemoteMessage['role'],
      toolUseId: message.toolUseId ?? null, agentMeta: message.agentMeta ?? null,
      createdAt: message.createdAt ?? new Date(0).toISOString(),
    })), { preserveSourceOrder: true, includeInteractionTools: true }).map(tool => [tool.source.clientId, tool])), [messages, sessionId]);
  const lightboxImages = useMemo(() => {
    if (payload?.kind !== 'media' || !isLightboxMediaKind(payload.media.kind)) return null;
    const group = { key: id, type: 'tool_media' as const, tools: [...tools.values()] };
    return lightboxImagesForPayload(collectMobileMessageGalleryImages([group]), payload);
  }, [id, payload, tools]);
  return <InlinePreviewCovered.Provider value={!!payload}><View style={{ gap: spacing.md }}>
    {payload && (lightboxImages && payload.kind === 'media'
      ? <ImageLightbox images={lightboxImages} initialUrl={payload.media.url} onClose={closePayload} onResolveRemoteMedia={resolveMedia} />
      : <MessagePayloadModal payload={payload} onClose={closePayload} onResolveRemoteMedia={resolveMedia} />)}
    {projection.segments.map((segment, index) => {
      if (segment.kind === 'content') return <BotGroupMarkdownText key={segment.key} content={segment.item.text ?? ''} authorKind="bot" />;
      const active = running && index === projection.segments.length - 1;
      const activities = projectWorkActivities(segment.items, active, true).activities;
      const summary = summarizeTeammateWork(activities);
      summary.thinking ||= segment.items.some(item => item.kind === 'thinking');
      return <TeammateWorkSegment key={segment.key} id={`${id}:${segment.key}`} title={teammateWorkSummaryText(summary, active, t, mobileToolRowWording)}
        running={active && (summary.running || !summary.toolCount)} hasTools={summary.toolCount > 0}
        last={index === projection.segments.length - 1}>
        {activities.map(activity => {
          if (activity.kind !== 'tool') return null;
          const normalized = tools.get(activity.message.clientId);
          const tool = normalized?.orcaCard?.variant === 'dispatch'
            ? { ...normalized, secondaryBody: normalized.secondaryBody ?? activity.toolResult }
            : normalized;
          return tool ? <WorkToolActivityRow key={activity.key} actions={actions} contentLayout={contentLayout}
            onOpenInput={!tool.toolInputProjection && activity.message.toolInput != null
              ? () => setPayload(buildTextPayload(t('message.renderer.toolInputTitle', { label: activity.message.toolName ?? tool.label }),
                formatFullToolInput(activity.message.toolInput)))
              : undefined}
            activity={{ ...activity, message: { ...activity.message, normalized: tool } }} /> : null;
        })}
      </TeammateWorkSegment>;
    })}
  </View></InlinePreviewCovered.Provider>;
}
