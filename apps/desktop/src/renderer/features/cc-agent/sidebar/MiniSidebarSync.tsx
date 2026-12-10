import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  activeMainComposerPoint,
  desktopCatHome,
  representedDesktopCatKey,
  ensureDesktopCatKey,
  setDesktopCatAway,
} from '@/features/bots/desktopCatHome';
import type { Session } from '@/lib/ccAgent.types';
import { formatMiniUnreadSummary } from '../../../cat-mini-text';
import { t } from 'i18next';
import { MINI_THEME_TOKENS, type MiniSidebarRow } from '../../../../shared/catMini';
import {
  getDataOwnerGeneration,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  getRemoteSessionActivity,
  useRemoteSessionActivityRevision,
} from '@/features/device-link/remoteSessionActivityStore';
import { isOrcaWorkerSession } from '@/lib/orcaSessionIdentity';
import {
  canonicalBotSessionId,
  useBotProfiles,
  useBotUnreadCounts,
} from '@/features/bots/botStore';
import {
  setVoiceNoteRecording,
  useCompanionTypingActiveIds,
} from '@/features/bots/companionVoiceActivity';
import { resolveCompanionCatState } from '@/features/bots/companionCatState';
import { useCompanionCloud } from '@/features/bots/companionCloudStore';
import { cloudRemoteBots } from '@/features/bots/companionCloudPresentation';
import { isRemoteBotUnread } from '@/features/bots/remoteBotRoster';
import { useRemoteBots } from '@/features/bots/useRemoteBots';
import { companionCopyIsReadOnly } from '../../../../shared/companionCloud';
import { useLocalSessionDisplayActivity } from '../hooks/useLocalSessionDisplayActivity';
import { useSessionAttentionKindsWithOrcaLeads } from '../lib/orcaLeadWorkerAttention';
import { aggregateSessionLamps } from '../lib/sessionLampAggregation';
import { projectSidebarSessionActivity, resolveSidebarRightStatus } from './sidebarRightStatus';
import {
  miniCompanions,
  miniKey,
  miniHeaderCat,
  miniRowStatus,
  useMiniRowRevision,
} from './miniRowStatus';

function subscribeAppearance(update: () => void) {
  const observer = new MutationObserver(update);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'data-theme'],
  });
  return () => observer.disconnect();
}

function PublishSidebar({
  sessions,
  viewed,
  notifications,
  urgent,
  schedules,
}: {
  sessions: readonly Session[];
  viewed?: string | null;
  notifications: ReadonlySet<string>;
  urgent: ReadonlySet<string>;
  schedules: ReadonlySet<string>;
}) {
  const appearance = useSyncExternalStore(
    subscribeAppearance,
    () =>
      (document.documentElement.dataset.theme ?? '') +
      ':' +
      document.documentElement.classList.contains('dark'),
  );
  const profiles = useBotProfiles();
  const cloud = useCompanionCloud();
  const remoteBots = useRemoteBots();
  const unreadByBot = useBotUnreadCounts();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const { displayRunningSessionIds, localActivities } = useLocalSessionDisplayActivity(sessions);
  const kinds = useSessionAttentionKindsWithOrcaLeads();
  const remoteRev = useRemoteSessionActivityRevision();
  const renderedRev = useMiniRowRevision();
  const typingIds = useCompanionTypingActiveIds();
  const [composerRev, setComposerRev] = useState(0);
  const mainTyping = typingIds.size > 0;
  useEffect(() => {
    if (!mainTyping) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bump = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        setComposerRev((v) => v + 1);
      }, 100);
    };
    document.addEventListener('selectionchange', bump);
    document.addEventListener('input', bump, true);
    window.addEventListener('resize', bump);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('selectionchange', bump);
      document.removeEventListener('input', bump, true);
      window.removeEventListener('resize', bump);
    };
  }, [mainTyping]);
  useEffect(() => {
    ensureDesktopCatKey(viewed);
  }, [viewed, renderedRev, sessions]);
  useLayoutEffect(() => {
    if (!owner.dataOwnerId) return;
    const rows: MiniSidebarRow[] = [];
    const companions = new Map(miniCompanions().map(({ key, name }) => [key, name]));
    const fallbackStates = new Map<string, MiniSidebarRow['cat']>();
    const unreadCompanions = new Map<string, string>();
    const companionPreviews = new Map<string, string>();
    const companionActivityAt = new Map<string, number>();
    for (const profile of profiles) {
      const id = canonicalBotSessionId(profile);
      if (!id) continue;
      const key = miniKey(id);
      if (companionCopyIsReadOnly(cloud, profile.id)) {
        companions.delete(key);
        continue;
      }
      companions.set(key, profile.name);
      const isUnread = (unreadByBot[profile.id] ?? 0) > 0;
      if (isUnread) unreadCompanions.set(key, profile.name);
      fallbackStates.set(
        key,
        resolveCompanionCatState({
          hasPendingChoice: profile.hasPendingChoice,
          activity: localActivities.get(id),
          typingActive: typingIds.has(id),
          status: isUnread ? 'unread' : undefined,
        }),
      );
      const rawReply = profile.lastMessageRole === 'assistant' ? profile.lastMessagePreview : null;
      const summary = formatMiniUnreadSummary(rawReply);
      if (summary) companionPreviews.set(key, summary);
      if (typeof profile.lastMessageAt === 'number' && profile.lastMessageAt > 0) {
        companionActivityAt.set(key, profile.lastMessageAt);
      }
    }
    for (const bot of cloudRemoteBots(cloud, remoteBots)) {
      if (!bot.sessionId) continue;
      const key = miniKey(bot.sessionId, bot.deviceId);
      companions.set(key, bot.name);
      if (isRemoteBotUnread(bot)) unreadCompanions.set(key, bot.name);
      fallbackStates.set(
        key,
        resolveCompanionCatState({
          hasPendingChoice: bot.hasPendingChoice,
          activity: bot.teammateActivity,
          workingPhase: bot.generation?.phase,
          online: bot.online,
          status: isRemoteBotUnread(bot) ? 'unread' : undefined,
        }),
      );
      const summary = formatMiniUnreadSummary(bot.previewRole === 'assistant' ? bot.preview : null);
      if (summary) companionPreviews.set(key, summary);
      const at = bot.lastReplyAt ?? bot.activityAt;
      if (typeof at === 'number' && at > 0) companionActivityAt.set(key, at);
    }

    const lampContext = {
      runningSessionIds: displayRunningSessionIds,
      notifications: new Set([...notifications, ...schedules]),
      attentionKinds: kinds,
      urgentSessionIds: urgent,
    };
    for (const session of sessions) {
      if (session.status !== 'active' || isOrcaWorkerSession(session)) continue;
      const id = session.id,
        device = session.deviceLinkDeviceId,
        key = miniKey(id, device);
      const live = device ? getRemoteSessionActivity(id, device) : localActivities.get(id);
      const lamp = aggregateSessionLamps([session], lampContext);
      const activity = projectSidebarSessionActivity({
        sessionId: id,
        title: session.title,
        interruption: session,
        recordStatus: session.status,
        liveActivity: live,
        attentionKind: lamp.dotTone ?? kinds.get(id),
        isUrgentFromContext: urgent.has(id),
        isRunning: lamp.running,
        hasAttentionNotification: lamp.dotTone !== null,
      });
      const status = miniRowStatus(key) ?? resolveSidebarRightStatus(activity);
      const phase =
        status === 'awaiting'
          ? 'needs-interaction'
          : status === 'done'
            ? 'completed'
            : status === 'error'
              ? 'error'
              : status === 'running'
                ? 'running'
                : 'idle';
      rows.push({
        sessionId: key,
        id,
        deviceId: device,
        local: !device && !session.remoteHostId,
        companion: companions.get(key),
        unread: unreadCompanions.has(key),
        title: session.title ?? t('menubar.ui.tasks'),
        phase,
        cat:
          miniHeaderCat(key) ??
          resolveCompanionCatState({
            activity: { phase, workingPhase: phase === 'running' ? live?.workingPhase : undefined },
            typingActive: typingIds.has(id),
          }),
        preview: unreadCompanions.has(key)
          ? companionPreviews.get(key)
          : formatMiniUnreadSummary(session.preview),
        compactDetail: live?.compactDetail || '',
        lastActivityAt: Math.max(
          (!device && localActivities.get(id)?.lastActivityAtMs) || 0,
          Date.parse(session.updatedAt) || 0,
          companionActivityAt.get(key) || 0,
        ),
        current: id === viewed,
        rowStatus: status,
      });
    }
    const known = new Set(rows.map((row) => row.sessionId));
    for (const [key, name] of companions) {
      if (known.has(key)) continue;
      const [device, id] = JSON.parse(key) as [string | null, string];
      const cat = miniHeaderCat(key) ?? fallbackStates.get(key) ?? 'idle';
      const phase =
        cat === 'awaiting'
          ? 'needs-interaction'
          : cat === 'error'
            ? 'error'
            : cat === 'done' || cat === 'unread'
              ? 'completed'
              : ['working', 'searching', 'replying', 'thinking'].includes(cat)
                ? 'running'
                : 'idle';
      rows.push({
        id,
        sessionId: key,
        deviceId: device ?? undefined,
        current: id === viewed,
        local: !device,
        title: name,
        companion: name,
        unread: unreadCompanions.has(key),
        cat,
        phase,
        rowStatus: cat,
        preview: companionPreviews.get(key) ?? '',
        compactDetail: '',
        lastActivityAt: companionActivityAt.get(key) ?? 0,
      });
    }
    rows.sort(
      (a, b) => Number(b.current) - Number(a.current) || b.lastActivityAt - a.lastActivityAt,
    );
    let recent = 0;
    const published = rows.filter(
      (r) =>
        r.current ||
        r.companion ||
        notifications.has(r.id) ||
        schedules.has(r.id) ||
        r.phase !== 'idle' ||
        recent++ < 8,
    );
    const hasListening = typingIds.size > 0 || published.some((r) => r.cat === 'listening');
    const styles = getComputedStyle(document.documentElement);
    window.electronAPI.catMiniPublish(
      owner,
      published,
      appearance.endsWith(':true'),
      hasListening ? activeMainComposerPoint() : null,
      Object.fromEntries(
        MINI_THEME_TOKENS.map((token) => [token, styles.getPropertyValue('--' + token).trim()]),
      ),
      representedDesktopCatKey(viewed),
    );
  }, [
    sessions,
    viewed,
    notifications,
    urgent,
    schedules,
    owner,
    kinds,
    remoteRev,
    renderedRev,
    displayRunningSessionIds,
    localActivities,
    profiles,
    cloud,
    remoteBots,
    unreadByBot,
    appearance,
    typingIds,
    composerRev,
  ]);
  return null;
}

export function MiniSidebarSync(props: Parameters<typeof PublishSidebar>[0]) {
  const [enabled, setEnabled] = useState(false);
  const viewed = useRef(props.viewed);
  viewed.current = props.viewed;
  const sessions = useRef(props.sessions);
  sessions.current = props.sessions;
  useEffect(() => {
    if (!window.electronAPI?.onCatMiniVisible || !window.electronAPI.catMiniSwitch) return;
    const stopDeliver = window.electronAPI.onCatMiniDeliver?.(async (request) => {
      const { deliverFromDesktopCat } = await import('@/features/bots/catMiniDeliverBridge');
      return deliverFromDesktopCat(request, sessions.current);
    });
    const stopRecording = window.electronAPI.onCatMiniListening?.(setVoiceNoteRecording);
    const stopHome = window.electronAPI.onCatMiniHomeRequest?.(() =>
      desktopCatHome(viewed.current),
    );
    let active = true,
      changed = false;
    const off = window.electronAPI.onCatMiniVisible((value) => {
      changed = true;
      setDesktopCatAway(value, viewed.current);
      setEnabled(value);
    });
    void window.electronAPI
      .catMiniSwitch('read')
      .then((value) => {
        if (!active || changed) return;
        setDesktopCatAway(value, viewed.current);
        setEnabled(value);
      })
      .catch(() => {});
    return () => {
      stopDeliver?.();
      stopRecording?.();
      stopHome?.();
      setVoiceNoteRecording(null);
      setDesktopCatAway(false);
      active = false;
      off();
    };
  }, []);
  return enabled ? <PublishSidebar {...props} /> : null;
}
