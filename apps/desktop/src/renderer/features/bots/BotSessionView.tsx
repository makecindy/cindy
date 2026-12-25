import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Navigate, useLocation, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { SessionEntryError, sessionEntryFailure } from '@/features/cc-agent/SessionEntryError';
import { RemoteQueueStatus } from '@/components/chat/PendingQueueBubble';
import { makerChatStore } from '@/lib/makerChatStore';
import { Spinner } from '@/components/ui/spinner';
import { useTabGroupHost } from '@/features/right-sidebar/tabGroupHost';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import { companionCopyIsReadOnly } from '../../../shared/companionCloud';
import { useCompanionCloud } from './companionCloudStore';
import { cloudCompanionAt, localCompanionNeedsRecovery, withoutShadowedBots } from './companionCloudPresentation';
import { remoteProjectsStore, useStickyRemoteSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import { useCompanionArrivalNotice } from './useCompanionArrivalNotice';
import { CompanionShadowBanner } from './CompanionShadowBanner';
import type { ComposerBotMention } from '@/lib/fileTypes';
import { getBotLastReadAt, markBotRead } from './botReadState';
import { ensureBotProfilesLoaded, getBotProfiles, getBotUnreadCounts, hasLoadedBotProfiles, useBotProfiles } from './botStore';
import { isBotDirectEntryState } from './botNavigation';
import type { BotChatIdentity } from './BotSessionContentHeader';
import type { BotChatBinding } from './botChatPresentation';
import { BotDmThreadHost } from './BotDmThreadHost';
import { useBotPluginFocusedSession } from './useBotPluginFocusedSession';
import { canonicalBotSession } from './botSessionOwners';
import { standardSessionRoute } from '@/lib/orcaSessionIdentity';

type BotSessionGate =
  | { kind: 'loading' }
  | {
      kind: 'ready';
      mentions: ComposerBotMention[];
      identity: BotChatBinding;
      isCanonical: boolean;
      unreadBoundaryAt: number | null;
      verified: boolean;
    }
  | { kind: 'unavailable' }
  | { kind: 'ordinary' }
  | { kind: 'error'; reason: ReturnType<typeof sessionEntryFailure> };

function readBotChatIdentity(bot: unknown, botId: string): BotChatIdentity {
  const candidate = (bot ?? {}) as { name?: unknown; avatar?: unknown; avatarColor?: unknown; templateId?: unknown };
  return {
    id: botId,
    templateId: typeof candidate.templateId === 'string' ? candidate.templateId : undefined,
    name: typeof candidate.name === 'string' ? candidate.name : '',
    avatar: typeof candidate.avatar === 'string' ? candidate.avatar : null,
    avatarColor: typeof candidate.avatarColor === 'string' ? candidate.avatarColor : null,
  };
}

function readBotMention(value: unknown, currentBotId: string): ComposerBotMention | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as {
    id?: unknown;
    name?: unknown;
    description?: unknown;
    enabled?: unknown;
    status?: unknown;
  };
  if (
    typeof candidate.id !== 'string' ||
    candidate.id === currentBotId ||
    typeof candidate.name !== 'string' ||
    candidate.enabled === false ||
    (candidate.status !== undefined && candidate.status !== 'active')
  ) {
    return null;
  }
  return {
    id: candidate.id,
    name: candidate.name,
    ...(typeof candidate.description === 'string' && candidate.description.trim()
      ? { description: candidate.description }
      : {}),
  };
}

function sameBotIdentity(a: BotChatBinding, b: BotChatBinding): boolean {
  return (
    a.id === b.id &&
    a.sessionId === b.sessionId &&
    a.templateId === b.templateId &&
    a.name === b.name &&
    a.avatar === b.avatar &&
    a.avatarColor === b.avatarColor
  );
}

function sameBotMentions(
  a: readonly ComposerBotMention[],
  b: readonly ComposerBotMention[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].id !== b[i].id || a[i].name !== b[i].name || a[i].description !== b[i].description) {
      return false;
    }
  }
  return true;
}

export function BotSessionView() {
  const { botId, sessionId } = useParams();
  const owner = getDataOwnerGeneration();
  return <BotSessionGateView key={JSON.stringify([owner.dataOwnerId, owner.generation, botId, sessionId])} />;
}

function UnconfirmedOutboxMessages({ sessionId, deviceId }: { sessionId: string; deviceId: string }) {
  const pending = useSyncExternalStore(
    useCallback(notify => makerChatStore.subscribe(sessionId, notify), [sessionId]),
    () => makerChatStore.getSnapshot(sessionId).pendingQueue,
  );
  return pending.map(entry => entry.remoteDelivery?.state === 'unconfirmed'
    && remoteProjectsStore.hasUnverifiedOutboxOrigin(sessionId, deviceId, entry.clientId) ? (
    <div key={entry.clientId} className="mt-3 border-t border-[var(--border-default)] pt-3 text-13 text-[var(--text-secondary)]">
      <p className="mb-1 line-clamp-3 select-text text-left whitespace-pre-wrap break-all">{entry.text}</p>
      <RemoteQueueStatus entry={entry} readOnly={false} hideRetryDelivery onDiscardDelivery={(clientId, delivery) => {
        makerChatStore.discardRemotePendingMessage(sessionId, clientId, delivery, deviceId);
      }} />
    </div>
  ) : null);
}

function BotSessionGateView() {
  const readOwner = useRef(getDataOwnerGeneration());
  const { t } = useTranslation();
  const location = useLocation();
  const { botId, sessionId } = useParams();
  const [reloadVersion, setReloadVersion] = useState(0);
  const [gate, setGate] = useState<BotSessionGate>(() => {
    const profiles = getBotProfiles();
    const profile = profiles.find(bot => bot.id === botId && bot.status === 'active');
    const projection = profile ? canonicalBotSession(profile) : undefined;
    if (!profile || !projection || projection.id !== sessionId || projection.status !== 'active' || !sessionId) return { kind: 'loading' };
    return { kind: 'ready', verified: false, identity: { ...readBotChatIdentity(profile, profile.id), sessionId },
      isCanonical: projection.role === 'canonical', unreadBoundaryAt: projection.role === 'canonical' && (getBotUnreadCounts()[profile.id] ?? 0) > 0 ? getBotLastReadAt(profile.id) : null,
      mentions: profiles.map(bot => readBotMention(bot, profile.id)).filter((bot): bot is ComposerBotMention => bot !== null) };
  });
  const cloud = useCompanionCloud();
  const shadowed = !!botId && companionCopyIsReadOnly(cloud, botId);
  const canonicalHomeHere = gate.kind === 'ready' && gate.isCanonical && !shadowed
    && !!cloudCompanionAt(cloud, cloud.selfDeviceId ?? undefined, botId)
    && !localCompanionNeedsRecovery(cloud, botId);
  const verifiedLocalHome = canonicalHomeHere && gate.verified;
  const setCompanionVerificationPending = useTabGroupHost()?.setCompanionVerificationPending;
  const verifying = !shadowed && (gate.kind === 'loading' || (gate.kind === 'ready' && !gate.verified));
  useLayoutEffect(() => {
    if (!verifying || !setCompanionVerificationPending) return;
    setCompanionVerificationPending(true);
    return () => setCompanionVerificationPending(false);
  }, [setCompanionVerificationPending, verifying]);
  const remoteOrigin = useStickyRemoteSessionDeviceId(canonicalHomeHere ? sessionId : undefined);
  const outboxConflict = useSyncExternalStore(remoteProjectsStore.subscribe, () =>
    canonicalHomeHere && sessionId && botId ? remoteProjectsStore.getCompanionOutboxConflict(sessionId, botId) : undefined);
  const oldRemoteOrigin = outboxConflict ?? remoteOrigin;
  useLayoutEffect(() => {
    if (verifiedLocalHome && sessionId && botId) {
      remoteProjectsStore.claimLocalCompanionSessionOrigin(sessionId, { companionId: botId, owner: readOwner.current });
    }
  }, [verifiedLocalHome, sessionId, botId, remoteOrigin, outboxConflict]);
  const homeActor = shadowed && cloud.enabled
    ? cloud.actors.find(actor => actor.externalId === botId && actor.homeDeviceId && actor.homeDeviceId !== cloud.selfDeviceId)
    : undefined;
  const readyMentions = gate.kind === 'ready' ? gate.mentions : null;
  const mentions = useMemo(() => (readyMentions ? withoutShadowedBots(readyMentions, cloud) : []), [readyMentions, cloud]);
  const ownedSessionId = gate.kind === 'ready' && !oldRemoteOrigin ? sessionId ?? null : null;
  useBotPluginFocusedSession(ownedSessionId);
  const liveProfile = useBotProfiles().find((profile) => profile.id === botId);
  const liveName = homeActor?.name || liveProfile?.name;
  const liveAvatar = liveProfile?.avatar;
  const liveAvatarColor = liveProfile?.avatarColor;
  const liveInvitationStage = liveProfile?.invitation?.stage;
  useCompanionArrivalNotice(gate.kind === 'ready' ? botId : undefined, liveName);
  const gateIdentity = gate.kind === 'ready' ? gate.identity : null;
  const identity = useMemo(
    () =>
      gateIdentity && liveName !== undefined
        ? {
            ...gateIdentity,
            name: liveName,
            avatar: liveAvatar ?? gateIdentity.avatar,
            avatarColor: liveAvatarColor ?? gateIdentity.avatarColor,
          }
        : gateIdentity,
    [gateIdentity, liveName, liveAvatar, liveAvatarColor],
  );
  const canonicalChat = gate.kind === 'ready' && gate.verified && gate.isCanonical && !shadowed;
  const chatIdentity = useMemo(
    () => (gateIdentity ? { ...(identity ?? gateIdentity), canonicalChat, localChatLibrary: gate.kind === 'ready' && gate.verified && !shadowed } : null),
    [gateIdentity, identity, canonicalChat, gate, shadowed],
  );

  useEffect(() => {
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const owner = getDataOwnerGeneration();
    if (!botId || !sessionId) {
      setGate({ kind: 'unavailable' });
      return () => {
        cancelled = true;
      };
    }
    setGate(previous => previous.kind === 'ready' ? { ...previous, verified: false } : { kind: 'loading' });
    const lastReadAt = getBotLastReadAt(botId);
    void Promise.all([
      window.electronAPI.localDb.bots.get(botId).catch((error: unknown) => {
        if (sessionEntryFailure(error) === 'missing') return null;
        throw error;
      }),
      hasLoadedBotProfiles()
        ? Promise.resolve(getBotProfiles())
        : ensureBotProfilesLoaded().then((profiles) => {
          if (!hasLoadedBotProfiles()) throw new Error('Bot roster is not loaded');
          return profiles;
        }),
    ])
      .then(([bot, bots]) => {
        if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
        if (!bot || typeof bot !== 'object') {
          setGate({ kind: 'ordinary' });
          return;
        }
        const sessions = (bot as { sessions?: unknown }).sessions;
        const profileStatus = (bot as { status?: unknown }).status;
        const activeProjection = Array.isArray(sessions)
          ? sessions.find(row => row?.id === sessionId && row.role === 'thread' && row.independentChat === true)
            ?? canonicalBotSession({ sessions: sessions.filter((row) => row && typeof row === 'object') })
          : undefined;
        if (profileStatus !== 'active' || activeProjection?.id !== sessionId || activeProjection?.status !== 'active') {
          setGate({ kind: 'ordinary' });
          return;
        }
        const unreadCount = getBotUnreadCounts()[botId] ?? 0;
        const nextIdentity: BotChatBinding = { ...readBotChatIdentity(bot, botId), sessionId };
        const nextMentions = bots
          .map((candidate) => readBotMention(candidate, botId))
          .filter((candidate): candidate is ComposerBotMention => candidate !== null);
        readOwner.current = owner;
        setGate((previous) => ({
          kind: 'ready',
          verified: true,
          isCanonical: activeProjection?.role === 'canonical',
          unreadBoundaryAt:
            activeProjection?.role === 'canonical' && unreadCount > 0 ? lastReadAt : null,
          identity:
            previous.kind === 'ready' && sameBotIdentity(previous.identity, nextIdentity)
              ? previous.identity
              : nextIdentity,
          mentions:
            previous.kind === 'ready' && sameBotMentions(previous.mentions, nextMentions)
              ? previous.mentions
              : nextMentions,
        }));
      })
      .catch((error: unknown) => {
        if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
        const reason = sessionEntryFailure(error);
        const denied = reason !== 'failed' || /NOT_FOUND|FORBIDDEN|PERMISSION_DENIED/.test(String(error));
        setGate(previous => denied ? { kind: 'error', reason: reason === 'failed' ? 'denied' : reason }
          : previous.kind === 'ready' ? { ...previous, verified: false } : { kind: 'error', reason });
        if (!denied) retry = setTimeout(() => { if (isDataOwnerGenerationCurrent(owner)) setReloadVersion(value => value + 1); }, 5_000);
      });
    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, [botId, reloadVersion, sessionId]);

  const onReadThrough = useCallback((at: number) => {
    if (isDataOwnerGenerationCurrent(readOwner.current) && gate.kind === 'ready' && gate.verified && gate.isCanonical && botId && gate.identity.sessionId === sessionId) markBotRead(botId, at);
  }, [botId, gate, sessionId]);

  if (gate.kind === 'ordinary' && location.state?.companionShortcut === true) {
    return <SessionEntryError reason="missing" onRetry={() => setReloadVersion(value => value + 1)} />;
  }
  if (gate.kind === 'ordinary' && botId && isBotDirectEntryState(location.state)) {
    return <Navigate to={`/bots/${encodeURIComponent(botId)}`} replace />;
  }
  if (gate.kind === 'ordinary' && sessionId) {
    return <Navigate to={`${standardSessionRoute(sessionId)}${location.search ?? ''}`} state={location.state} replace />;
  }
  if (gate.kind === 'loading' || (oldRemoteOrigin && !verifiedLocalHome)) {
    return (
      <main className="flex h-full items-center justify-center bg-[var(--surface)]">
        <Spinner
          size={20}
          className="text-[var(--text-tertiary)]"
          role="status"
          aria-label={t('ccAgent.common.loading')}
        />
      </main>
    );
  }
  if (oldRemoteOrigin) {
    return <SessionEntryError reason="failed" onRetry={() => setReloadVersion((value) => value + 1)}>
      {verifiedLocalHome && sessionId && <UnconfirmedOutboxMessages sessionId={sessionId} deviceId={oldRemoteOrigin} />}
    </SessionEntryError>;
  }
  if (gate.kind !== 'ready' || !sessionId) {
    return <SessionEntryError reason={gate.kind === 'error' ? gate.reason : 'missing'}
      onRetry={() => setReloadVersion((value) => value + 1)} />;
  }
  const threadId = new URLSearchParams(location.search).get('thread');
  const threadJump = threadId && location.state?.searchJump?.sessionId === threadId;
  const readOnly = !gate.verified || (shadowed && gate.isCanonical);
  return (
    <main className="relative flex h-full min-w-0 overflow-hidden bg-[var(--surface)]">
      <BotDmThreadHost key={JSON.stringify([botId, sessionId])} enabled={gate.isCanonical && !readOnly} bot={identity ?? gate.identity}
        rootSessionId={sessionId} mentions={mentions}>
        {shadowed && gate.isCanonical && botId ? <CompanionShadowBanner botId={botId} name={(identity ?? gate.identity).name} /> : null}
        <div className="min-h-0 flex-1">
          <CCAgentSessionView
            searchJumpProp={threadJump ? null : undefined}
            shortcutFocusKey={!readOnly && gate.isCanonical && location.state?.companionShortcut === true
              ? location.key : undefined}
            botMentions={mentions}
            botIdentity={chatIdentity ?? gate.identity}
            botInvitationStage={gate.isCanonical ? liveInvitationStage : undefined}
            botUnreadBoundaryAt={gate.unreadBoundaryAt}
            onBotReadThrough={gate.verified && gate.isCanonical ? onReadThrough : undefined}
            {...(readOnly ? { readOnly: true } : {})}
          />
        </div>
      </BotDmThreadHost>
    </main>
  );
}
