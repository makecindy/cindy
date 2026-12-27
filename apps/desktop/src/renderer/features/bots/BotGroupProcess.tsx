import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { isScopedPeer, SESSION_SYNC_CHANNEL } from '@cindy/device-link';
import { getBotGroupProcessTiming, projectBotGroupProcess, readBotGroupProcessMessages, type BotGroupProcessRef, type BotGroupProcessMessage, type BotGroupMemberView } from '../../../shared/botGroupChat';
import { WorkGroupBlock, TeammateWorkSegment, type WorkGroupChild } from '@/components/chat/WorkGroupBlock';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { createRemoteSessionSubscription } from '@/lib/remoteSessionSubscription';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useBotProfiles } from './botStore';
import { companionRunsHere } from './companionCloudPresentation';
import { useCompanionCloud } from './companionCloudStore';

export function resolveOwnedBotGroupProcessOrigin(
  process: BotGroupProcessRef,
  member: BotGroupMemberView | undefined,
  cloud: ReturnType<typeof useCompanionCloud>,
  profiles: ReturnType<typeof useBotProfiles>,
): { deviceId: string | undefined } | null {
  const actor = cloud.actors.find(actor => actor.id === member?.botId || actor.externalId === member?.botId);
  if (!member || member.isOwned === false || (!actor && member.isOwned !== true)) return null;
  const runsHere = companionRunsHere(cloud, profiles.map(bot => bot.id), actor?.externalId ?? member.botId);
  const deviceId = process.deviceId
    ? process.deviceId === cloud.selfDeviceId ? undefined : process.deviceId
    : runsHere ? undefined : actor?.homeDeviceId ?? member.homeDeviceId ?? undefined;
  if (!process.deviceId && !runsHere && !deviceId) return null;
  return { deviceId };
}

export function resolveOpenableBotGroupProcessOrigin(
  process: BotGroupProcessRef,
  member: BotGroupMemberView | undefined,
  cloud: ReturnType<typeof useCompanionCloud>,
  profiles: ReturnType<typeof useBotProfiles>,
): { deviceId: string | undefined } | null {
  const owned = resolveOwnedBotGroupProcessOrigin(process, member, cloud, profiles);
  if (owned) return owned;
  if (process.deviceId && cloud.selfDeviceId && process.deviceId === cloud.selfDeviceId) {
    return { deviceId: undefined };
  }
  return null;
}

export function BotGroupProcess({ process, member }: { process: BotGroupProcessRef; member?: BotGroupMemberView }) {
  const cloud = useCompanionCloud();
  const profiles = useBotProfiles();
  const origin = resolveOwnedBotGroupProcessOrigin(process, member, cloud, profiles);
  if (!origin) return null;
  return <BotGroupProcessHistory key={`${origin.deviceId ?? 'local'}:${process.sessionId}:${process.clientId}:${process.executionId}`} process={process} deviceId={origin.deviceId} />;
}
type BotGroupProcessResult = { messages: BotGroupProcessMessage[]; failed: boolean };
type CachedBotGroupProcess = { result: BotGroupProcessResult; durationMs?: number; closed: boolean };
const BOT_GROUP_PROCESS_CACHE_LIMIT = 128;
const processCache = new Map<string, CachedBotGroupProcess>();
let stopProcessCacheOwner: (() => void) | undefined;

function readCachedBotGroupProcess(cacheKey: string): CachedBotGroupProcess | undefined {
  const entry = processCache.get(cacheKey);
  if (!entry) return undefined;
  processCache.delete(cacheKey);
  processCache.set(cacheKey, entry);
  return entry;
}

function writeCachedBotGroupProcess(cacheKey: string, entry: CachedBotGroupProcess) {
  stopProcessCacheOwner ??= subscribeDataOwnerGeneration(() => processCache.clear());
  processCache.delete(cacheKey);
  processCache.set(cacheKey, entry);
  while (processCache.size > BOT_GROUP_PROCESS_CACHE_LIMIT) {
    processCache.delete(processCache.keys().next().value!);
  }
}

function BotGroupProcessHistory({ process, deviceId }: { process: BotGroupProcessRef; deviceId?: string }) {
  const owner = getDataOwnerGeneration();
  const cacheKey = JSON.stringify([owner.dataOwnerId, owner.generation, deviceId ?? 'local', process.sessionId, process.clientId, process.executionId]);
  const [cachedDurationMs, setCachedDurationMs] = useState<number | undefined>(() => readCachedBotGroupProcess(cacheKey)?.durationMs);
  const handleResult = useCallback((next: BotGroupProcessResult, closed: boolean, durationMs?: number) => {
    writeCachedBotGroupProcess(cacheKey, { result: next, closed, durationMs });
    if (durationMs !== undefined) setCachedDurationMs(previous => (previous === durationMs ? previous : durationMs));
  }, [cacheKey]);
  const childItems = useMemo<WorkGroupChild[]>(() => [{
    kind: 'rendered',
    key: process.executionId,
    renderNode: () => (
      <BotGroupProcessContent
        cacheKey={cacheKey}
        process={process}
        deviceId={deviceId}
        onResult={handleResult}
      />
    ),
  }], [cacheKey, deviceId, handleResult, process]);
  return <WorkGroupBlock pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} blockId={`group-process:${process.executionId}`} journal durationMs={process.durationMs ?? cachedDurationMs}
    childItems={childItems} />;
}

function BotGroupProcessContent({ cacheKey, process, deviceId, onResult }: {
  cacheKey: string;
  process: BotGroupProcessRef;
  deviceId?: string;
  onResult: (result: BotGroupProcessResult, closed: boolean, durationMs?: number) => void;
}) {
  const { t } = useTranslation();
  const initialCached = useMemo(() => readCachedBotGroupProcess(cacheKey), [cacheKey]);
  const [result, setResult] = useState<BotGroupProcessResult | undefined>(initialCached?.result);
  const resultRef = useRef<BotGroupProcessResult | undefined>(result);
  resultRef.current = result;
  const [attempt, retry] = useState(0);
  const [subscriptionFailed, setSubscriptionFailed] = useState(false);
  const [loading, setLoading] = useState(!initialCached?.result);
  const settledCached = attempt === 0 && Boolean(initialCached?.closed && !initialCached.result.failed);
  const revoked = useSyncExternalStore(revokedDevicesStore.subscribe,
    () => !!deviceId && !isScopedPeer(deviceId) && revokedDevicesStore.has(deviceId));
  const wasRevokedRef = useRef(false);
  useEffect(() => {
    const restoredFromRevocation = wasRevokedRef.current && !revoked;
    wasRevokedRef.current = revoked;
    if (revoked) {
      const failedResult = { messages: [], failed: true };
      resultRef.current = failedResult;
      setResult(failedResult);
      onResult(failedResult, false);
      setLoading(false);
      return;
    }
    if (settledCached && !restoredFromRevocation) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setSubscriptionFailed(false);
    const owner = getDataOwnerGeneration();
    const current = () => !cancelled && isDataOwnerGenerationCurrent(owner)
      && (!deviceId || isScopedPeer(deviceId) || !revokedDevicesStore.has(deviceId));
    const read = (clientId: string) => deviceId
      ? window.electronAPI.deviceLink.invoke(deviceId, 'local-db:messages:around-client-id', [process.sessionId, clientId, { radius: 80 }], { background: true }) as Promise<BotGroupProcessMessage[]>
      : window.electronAPI.localDb.messages.aroundClientId(process.sessionId, clientId, { radius: 80 });
    let reading = false;
    let refreshPending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const subscription = deviceId ? createRemoteSessionSubscription(deviceId, process.sessionId) : undefined;
    let closed = false;
    let peerAvailable: boolean | undefined;
    const stopUpdates = () => { if (closed) return; closed = true; clearTimeout(timer); off(); recoveryOffs.forEach(off => off?.()); subscription?.release(); if (current()) setSubscriptionFailed(false); };
    const refresh = () => {
      if (!current() || closed) return;
      if (reading) { refreshPending = true; return; }
      clearTimeout(timer);
      reading = true;
      refreshPending = false;
      const active = () => current();
      setLoading(true);
      void readBotGroupProcessMessages(process, read, () => !active(), () => { if (active()) stopUpdates(); }).then(messages => {
        if (active()) {
          const next = { messages, failed: false };
          resultRef.current = next;
          setResult(next);
          onResult(next, closed, getBotGroupProcessTiming(messages).durationMs);
          setLoading(false);
        }
      }).catch(() => {
        if (active()) {
          const next = { messages: resultRef.current?.messages ?? [], failed: true };
          resultRef.current = next;
          setResult(next);
          onResult(next, false);
          setLoading(false);
        }
      }).finally(() => {
        reading = false;
        if (refreshPending) refresh();
      });
    };
    const changed = (sessionId: unknown) => {
      if (!current() || closed || sessionId !== process.sessionId) return;
      if (reading) { refreshPending = true; return; }
      clearTimeout(timer);
      timer = setTimeout(refresh, 50);
    };
    const off = deviceId
      ? window.electronAPI.deviceLink.onRemotePush((push, stamp) => {
        if (!isDataOwnerPushCurrent(stamp) || push.deviceId !== deviceId) return;
        const payload = push.payload as { sessionId?: string; resyncRequired?: boolean } | null;
        if (push.channel === 'local-db:messages:created'
          || push.channel === SESSION_SYNC_CHANNEL && payload?.resyncRequired === true) changed(payload?.sessionId);
      })
      : window.electronAPI.localDb.messages.onCreated(({ sessionId }, stamp) => {
        if (isDataOwnerPushCurrent(stamp)) changed(sessionId);
      });
    const recover = () => {
      if (!current() || closed) return;
      void subscription?.subscribe({ reuse: true }).then(() => {
        if (current() && !closed) setSubscriptionFailed(false);
        changed(process.sessionId);
      }).catch(() => {
        if (current() && !closed) {
          setSubscriptionFailed(true);
          setLoading(false);
        }
      });
    };
    const recoveryOffs = deviceId ? [
      window.electronAPI.deviceLink.onPeerLinkReset?.(p => {
        if (p.deviceId === deviceId) recover();
      }),
      window.electronAPI.deviceLink.onPresenceChanged?.(p => {
        if (p.deviceId !== deviceId) return;
        const available = p.online && p.remoteControlEnabled;
        const recovered = available && peerAvailable !== true;
        peerAvailable = available;
        if (recovered) recover();
      }),
      window.electronAPI.deviceLink.onResponsivenessChanged?.(p => {
        if (p.deviceId === deviceId && !p.unresponsive && p.recovered !== false) recover();
      }),
      window.electronAPI.deviceLink.onStatusChanged?.(p => {
        if (p.dataPathChangedDeviceId && p.dataPathChangedDeviceId !== deviceId) return;
        if (p.status === 'stopped') peerAvailable = false;
        if (p.status === 'online' || p.directDataDeviceIds?.includes(deviceId)) recover();
      }),
    ] : [];
    void subscription?.subscribe().then(() => {
      if (current() && !closed) peerAvailable ??= true;
    }).catch(() => {
      if (current() && !closed) { peerAvailable = false; setSubscriptionFailed(true); }
    });
    refresh();
    return () => {
      cancelled = true;
      stopUpdates();
    };
  }, [process.sessionId, process.clientId, deviceId, attempt, revoked, onResult]);
  const messages = result?.messages;
  const projection = useMemo(() => messages && projectBotGroupProcess(messages, false), [messages]);
  const failed = result?.failed || subscriptionFailed;
  return <>
    {loading && <Spinner size={14} />}
    {failed && !loading && <>
      <p className="text-14 text-[var(--text-secondary)]">{t('chat.teammateProcess.unavailable')}</p>
      <Button variant="secondary" tone="quiet" size="sm" onClick={() => retry(v => v + 1)}>{t('chat.errorBanner.retry')}</Button>
    </>}
    {projection?.segments.length
      ? <BotGroupProcessSegments projection={projection} id={`group-process:${process.executionId}`} />
      : !failed && !loading && <p className="text-14 text-[var(--text-secondary)]">{t('chat.teammateProcess.empty')}</p>}
  </>;
}

export function BotGroupProcessEntries({ messages, id, running = false }: { messages: readonly BotGroupProcessMessage[]; id: string; running?: boolean }) {
  const projection = useMemo(() => projectBotGroupProcess(messages, running), [messages, running]);
  return <BotGroupProcessSegments projection={projection} id={id} />;
}

function BotGroupProcessSegments({ projection, id }: { projection: ReturnType<typeof projectBotGroupProcess>; id: string }) {
  const { running } = projection;
  return <div data-testid="bot-group-process-notes" className="flex min-w-0 flex-col gap-3">
    {projection.segments.map((segment, index) => segment.kind === 'content'
      ? <MarkdownRenderer key={segment.key} content={segment.item.text ?? ''} workingDir="" />
      : <TeammateWorkSegment pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} key={segment.key} blockId={`${id}:${segment.key}`} active={running && index === projection.segments.length - 1}
          childItems={segment.items.map(item => item.kind === 'thinking'
            ? { kind: 'thinking', key: item.key, message: { clientId: item.key, role: 'thinking', content: '' } }
            : { kind: 'tools', key: item.key, toolCalls: (item.toolCalls ?? []).map(message => ({ ...message, role: 'tool_use' as const })), resultMap: item.resultMap ?? new Map(),
              resultIsErrorMap: item.resultIsErrorMap ?? new Map(), settledIds: item.settledIds ?? new Set() }) as WorkGroupChild[]} />)}
  </div>;
}
