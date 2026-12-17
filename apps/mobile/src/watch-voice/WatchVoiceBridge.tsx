import { useEffect, useRef } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { randomUUID } from 'expo-crypto';
import { useRouter } from 'expo-router';
import { AppState } from 'react-native';
import {
  DL_VOICE_CALL_CHANNEL,
  type RemoteVoiceCallSelection,
} from '@cindy/device-link';
import { useAuth } from '@/auth/AuthContext';
import { decodeJwtExpMs } from '@/auth/jwt';
import {
  deviceLinkWsUrl,
  getOfficialDeviceLinkApiBaseUrl,
  MOBILE_VISUAL_MOCK_ENABLED,
} from '@/config/env';
import { useChatClient } from '@/chat/useChatServer';
import type { ChatActor } from '@/chat/chatServerClient';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { isDesktopDevicePlatform } from '@/device-link/machineStatusPresentation';
import { mobileWolStore, probeMobileWolProxies, wakeMobileOfflineDevice } from '@/device-link/wolStore';
import { getActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import { beginBackgroundWork } from '@/notifications/backgroundWork';
import { buildQueuedTextMessage } from '@/session/inputProjection';
import { isMobileVoiceCallAudioSupported } from '@/session/mobileRealtimeAudio';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { PendingInteraction, RemoteMessage, RemoteSession } from '@/session/types';
import { selectCarPlayCompanion } from '@/carplay/companion';
import { companionMonogram } from '@/carplay/avatar';
import type {
  MobileVoiceCallErrorCode,
  MobileVoiceCallPhase,
  MobileVoiceCallSnapshot,
} from '@/voice-call/MobileVoiceCallController';
import { mobileVoiceCallStore } from '@/voice-call/mobileVoiceCallStore';
import {
  classifyRemoteVoiceSettingsError,
  parseRemoteVoiceSettingsResult,
} from '@/voice-call/mobileVoiceSettingsModel';
import { native as defaultNative, type NativeWatchVoice, type WatchReachabilityStatus } from './native';
import {
  type WatchInteractionCommand,
  buildWatchApprovalsAndSessions,
  projectWatchApprovalItem,
  projectWatchSessionMessages,
  projectWatchVoiceSettings,
  resolveWatchInteractionResilient,
} from './projections';
import {
  projectWatchHosts,
  watchWakeProxies,
} from './taskProjections';
import {
  parseWatchToPhoneCommand,
  WATCH_CONTROL_PROTOCOL_VERSION,
  WATCH_VOICE_MAX_COMPANIONS,
  WATCH_VOICE_MAX_TRANSCRIPT_ITEMS,
  type PhoneToWatchEvent,
  type WatchApprovalItem,
  type WatchQuestionItem,
  type WatchApprovalOutcome,
  type WatchAudioCodec,
  type WatchAudioMode,
  type WatchCallSnapshot,
  type WatchCompanionSummary,
  type WatchSessionSummary,
  type WatchStandaloneAuthBundle,
  type WatchStandaloneAuthStatus,
  type WatchTranscriptItem,
  type WatchUnavailableReason,
  type WatchVoiceErrorCode,
  type WatchVoicePhase,
  type WatchVoiceSelection,
  type WatchWristState,
} from './protocol';
import { WATCH_STANDALONE_REFRESH_WINDOW_MS } from './standaloneRelay';
import { watchVoiceAudioBridge } from './watchAudioHandle';

type RemoteBotProfile = {
  status?: string;
  canonicalSessionId?: string;
  templateId?: string;
} | null;

type HostMeta = { name?: string; online?: boolean | null; desktop?: boolean };
type FocusedWatchDetail = { deviceId: string; sessionId: string; focusId: string; pending: boolean; initial: boolean };
type HostTaskAgent = 'claude-code' | 'codex' | 'pi';
type HostTaskDefaults = {
  selectedAgentKind?: HostTaskAgent;
  model?: string;
  providerId?: string | null;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
};

let watchPreferenceWrite: Promise<unknown> = Promise.resolve();

function formatWatchClock(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return '';
  const d = new Date(timestampMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function isLivePhase(phase: MobileVoiceCallPhase): boolean {
  return (
    phase === 'connecting' ||
    phase === 'microphone' ||
    phase === 'listening' ||
    phase === 'thinking' ||
    phase === 'preparing' ||
    phase === 'speaking'
  );
}

function mapMobilePhaseToWatch(snapshot: MobileVoiceCallSnapshot): WatchVoicePhase {
  if (snapshot.reconnecting) return 'reconnecting';
  switch (snapshot.phase) {
    case 'idle':
      return 'idle';
    case 'connecting':
    case 'microphone':
      return 'connecting';
    case 'listening':
      return 'listening';
    case 'thinking':
      return 'thinking';
    case 'preparing':
      return 'preparing';
    case 'speaking':
      return 'speaking';
    case 'paused':
      return 'paused';
    case 'error':
      return 'error';
  }
}

function mapMobileErrorToWatch(code: MobileVoiceCallErrorCode | null): WatchVoiceErrorCode | null {
  switch (code) {
    case null:
      return null;
    case 'permission':
      return 'mic_permission';
    case 'microphone':
      return 'microphone';
    case 'host_offline':
      return 'host_offline';
    case 'unsupported_host':
      return 'unsupported_host';
    case 'unsupported_native':
      return 'unsupported_native';
    case 'model_unavailable':
      return 'model_unavailable';
    case 'busy':
      return 'busy';
    case 'invalid_companion':
      return 'invalid_companion';
    case 'connection':
    default:
      return 'connection';
  }
}

function mapMobileErrorToReason(code: MobileVoiceCallErrorCode | null): WatchUnavailableReason {
  switch (code) {
    case 'host_offline':
      return 'offline';
    case 'model_unavailable':
      return 'configureVoice';
    case 'unsupported_host':
      return 'upgradeHost';
    case 'unsupported_native':
      return 'unsupportedNative';
    default:
      return 'connectionFailed';
  }
}

function classifyWatchResolveError(error: unknown): {
  error: WatchVoiceErrorCode;
  reason: WatchUnavailableReason;
} {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : '';
  const msg = error instanceof Error ? error.message : String(error ?? '');
  if (
    msg.includes('WATCH_OFFLINE') ||
    code === 'DEVICE_OFFLINE' ||
    code === 'REMOTE_DISABLED' ||
    code === 'ACCESS_REVOKED' ||
    msg.includes('DEVICE_OFFLINE') ||
    msg.includes('REMOTE_DISABLED') ||
    msg.includes('ACCESS_REVOKED')
  ) {
    return { error: 'host_offline', reason: 'offline' };
  }
  if (
    code === 'CHANNEL_NOT_ALLOWED' ||
    /CHANNEL_NOT_ALLOWED|not.allowed|not.supported|unknown.channel/i.test(msg)
  ) {
    return { error: 'unsupported_host', reason: 'upgradeHost' };
  }
  if (msg.includes('WATCH_INVALID_COMPANION')) {
    return { error: 'invalid_companion', reason: 'connectionFailed' };
  }
  if (msg.includes('WATCH_BUSY')) {
    return { error: 'busy', reason: 'connectionFailed' };
  }
  return { error: 'connection', reason: 'connectionFailed' };
}

export function buildWatchTranscriptItems(
  snapshot: MobileVoiceCallSnapshot,
  isLive: boolean,
): { liveDraft: string; items: WatchTranscriptItem[] } {
  if (!isLive) return { liveDraft: '', items: [] };
  const turns = snapshot.callRecord?.turns ?? [];
  const handoffs = new Map(
    (snapshot.callRecord?.handoffs ?? []).map((h) => [h.inputId, h]),
  );
  const chronological: WatchTranscriptItem[] = [];

  for (const turn of turns) {
    const handoff = handoffs.get(turn.id);
    handoffs.delete(turn.id);
    const text = (turn.text.trim() || handoff?.text.trim() || '').trim();
    if (!text && !handoff) continue;
    chronological.push({
      id: turn.id,
      kind: turn.role,
      text: (text || handoff?.text.trim() || '').slice(0, 512),
      ...(handoff ? { handoffState: handoff.state } : {}),
      ...(turn.failed && turn.role === 'user' && !handoff ? { failed: true } : {}),
      time: formatWatchClock(turn.at),
    });
  }

  for (const handoff of handoffs.values()) {
    const text = handoff.text.trim();
    if (!text) continue;
    chronological.push({
      id: handoff.id,
      kind: 'task',
      text: text.slice(0, 512),
      handoffState: handoff.state,
    });
  }

  return {
    liveDraft: snapshot.transcript.trim().slice(0, 512),
    items: chronological.slice(-WATCH_VOICE_MAX_TRANSCRIPT_ITEMS).reverse(),
  };
}

export type WatchVoiceBridgeProps = {
  nativeModule?: NativeWatchVoice | null;
  unreachableGraceMs?: number;
  standaloneRelayWsUrl?: string;
};

export function WatchVoiceBridge({
  nativeModule,
  unreachableGraceMs,
  standaloneRelayWsUrl,
}: WatchVoiceBridgeProps = {}) {
  const auth = useAuth();
  const api = useChatClient();
  const link = useDeviceLink();
  const latestAuth = useRef(auth);
  latestAuth.current = auth;
  const router = useRouter();
  const latestRouter = useRef(router);
  latestRouter.current = router;
  const latestLink = useRef(link);
  latestLink.current = link;
  const presenceRefreshRef = useRef<(() => void) | null>(null);
  const authSyncRef = useRef<(() => void) | null>(null);
  const syncedWatchAuth = useRef({ accountId: '', expiresAtMs: 0, roster: '', revoked: false });

  useEffect(() => {
    presenceRefreshRef.current?.();
  }, [link.presenceVersion, link.lastPresenceSnapshot]);

  useEffect(() => {
    authSyncRef.current?.();
  }, [auth.initialized, auth.recoveringSession, auth.isAuthenticated, auth.user?.id, auth.accountGeneration]);

  useEffect(() => {
    const watchNative = nativeModule !== undefined ? nativeModule : defaultNative;
    if (MOBILE_VISUAL_MOCK_ENABLED || !watchNative || !watchNative.supported) return;

    const prefKey = `cindy:watch:companion:v1:${api.realm}:${api.userId}`;
    const deviceHosts = new Map<string, HostMeta>();
    const canonicalSessionsByActorId = new Map<string, string>();
    const inFlightInteractions = new Set<string>();
    let publishedApprovals: WatchApprovalItem[] = [];
    let publishedQuestions: WatchQuestionItem[] = [];
    const submittedMessageClientIds = new Set<string>();
    const MAX_CREATED_SESSION_REQUESTS = 64;
    const WATCH_SESSION_ID_RE = /^watch-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    type CreateSessionRequestState =
      | { status: 'in_flight' }
      | {
          status: 'needs_enqueue';
          deviceId: string;
          sessionId: string;
          title: string;
          hostName?: string;
          initialMessage: string;
        }
      | {
          status: 'completed';
          event: Extract<PhoneToWatchEvent, { type: 'session_created' }>;
        };
    const createdSessionRequests = new Map<string, CreateSessionRequestState>();
    const currentAuthScopeKey = () =>
      `${api.realm}:${latestAuth.current.user?.id ?? ''}:${latestAuth.current.accountGeneration}`;
    let activeAuthKey = currentAuthScopeKey();
    const rememberCreateRequest = (requestId: string, state: CreateSessionRequestState) => {
      createdSessionRequests.delete(requestId);
      createdSessionRequests.set(requestId, state);
      if (createdSessionRequests.size <= MAX_CREATED_SESSION_REQUESTS) return;
      for (const [key, entry] of createdSessionRequests) {
        if (createdSessionRequests.size <= MAX_CREATED_SESSION_REQUESTS) break;
        if (entry.status !== 'in_flight') createdSessionRequests.delete(key);
      }
    };
    let mounted = true;
    let reachable = false;
    let paired = false;
    let watchAppInstalled = false;
    let revision = 0;
    let generation = 0;
    let rosterGeneration = 0;
    let actors: ChatActor[] = [];
    let selected: ChatActor | null = null;
    let cindyIds: string[] = [];
    let saved: string | null = null;
    let reason: WatchUnavailableReason = api.enabled ? 'connecting' : 'signIn';
    let resolving = false;
    let ownsActiveCall = false;
    let settlingFailedStart = false;
    let activeWatchStartRequestId: string | undefined;
    let watchSupportsCombinedCreateResult = false;
    let negotiatedCodec: WatchAudioCodec = 'ima_adpcm';
    let watchWristState: WatchWristState = 'raised';
    let lastPublishedCallSig = '';
    let lastPublishedTranscriptSig = '';
    let lastPublishedSessionsSig = '';
    let lastPublishedApprovalsSig = '';
    let lastPublishedQuestionsSig = '';
    let lastPublishedHostsSig = '';
    const syncedAuth = syncedWatchAuth.current;
    let standaloneStatus: WatchStandaloneAuthStatus = {
      provisioned: false,
      valid: false,
      reason: 'not_provisioned',
    };
    let releaseResolveHold: (() => void) | undefined;
    let endResolveWork: (() => void) | undefined;
    let resolveTimer: ReturnType<typeof setTimeout> | undefined;
    let unreachableTimer: ReturnType<typeof setTimeout> | undefined;
    let storePushTimer: ReturnType<typeof setTimeout> | undefined;
    let focusedDetail: FocusedWatchDetail | undefined;
    let readingFocusedDetail = false;
    const watchUnreachableGraceMs = unreachableGraceMs ?? 12_000;

    const clearUnreachableTimer = () => {
      if (unreachableTimer) {
        clearTimeout(unreachableTimer);
        unreachableTimer = undefined;
      }
    };

    const clearStorePushTimer = () => {
      if (storePushTimer) {
        clearTimeout(storePushTimer);
        storePushTimer = undefined;
      }
    };

    const ownerCurrent = () => mounted && api.current();

    const hostMetaForDevice = (deviceId: string | null): HostMeta | undefined => {
      if (!deviceId) return undefined;
      const stored = deviceHosts.get(deviceId);
      const snap = latestLink.current.lastPresenceSnapshot;
      const snapName =
        snap?.deviceId === deviceId
          ? (snap.deviceName || snap.selfName || '').trim()
          : '';
      const liveAvailability = latestLink.current.getPresenceAvailability?.(deviceId);
      const name = snapName || stored?.name || '';
      const online =
        typeof liveAvailability === 'boolean'
          ? liveAvailability
          : stored?.online ??
            (snap?.deviceId === deviceId ? snap.online && snap.remoteControlEnabled !== false : null);
      if (!name && typeof online !== 'boolean') return undefined;
      return {
        ...(name ? { name } : {}),
        ...(typeof online === 'boolean' ? { online } : {}),
      };
    };

    const buildCompanions = (): WatchCompanionSummary[] => {
      const summaries = actors.slice(0, WATCH_VOICE_MAX_COMPANIONS).map((actor) => {
        const meta = hostMetaForDevice(actor.homeDeviceId);
        const canonicalSessionId = canonicalSessionsByActorId.get(actor.id);
        return {
          id: actor.id,
          name: actor.name,
          monogram: companionMonogram(actor.name),
          ...(meta?.name ? { hostName: meta.name } : {}),
          hostOnline: meta?.online !== false,
          ...(actor.homeDeviceId ? { deviceId: actor.homeDeviceId } : {}),
          ...(actor.externalId ? { botId: actor.externalId } : {}),
          ...(canonicalSessionId ? { canonicalSessionId } : {}),
        };
      });
      summaries.sort((a, b) => Number(b.hostOnline) - Number(a.hostOnline));
      return summaries;
    };

    const buildSessionsAndApprovals = () => {
      const rawSessions = remoteSessionStore.getHomeSessions();
      const sourceSessions = rawSessions.length > 0 ? rawSessions : remoteSessionStore.getSessions();
      return buildWatchApprovalsAndSessions({
        sessions: sourceSessions,
        actors,
        getPendingInteractions: (sessionId, deviceId) =>
          remoteSessionStore.getPendingInteractions(sessionId, deviceId),
        isSessionRunning: (sessionId, deviceId) =>
          remoteSessionStore.isSessionRunning(sessionId, deviceId),
        hasTerminalError: (sessionId) =>
          Boolean(remoteSessionStore.getSessionRunStatus(sessionId).hasTerminalError),
        getPreview: (session) =>
          remoteSessionStore.getSessionListMessagePreview(session.id, session) ?? '',
        hostMetaForDevice,
      });
    };

    const listDesktopHosts = () =>
      Array.from(deviceHosts.entries()).flatMap(([deviceId, stored]) => {
        if (stored.desktop === false) return [];
        const meta = hostMetaForDevice(deviceId);
        return [{ deviceId, name: meta?.name || 'Cindy', online: meta?.online === true }];
      });

    const buildHosts = () => projectWatchHosts(listDesktopHosts(), mobileWolStore.getSnapshot().proxyEntries);

    const publishHosts = (force = false) => {
      if (!mounted || !reachable) return;
      const hosts = buildHosts();
      const hostsSig = JSON.stringify(hosts);
      if (!force && hostsSig === lastPublishedHostsSig) return;
      lastPublishedHostsSig = hostsSig;
      void sendEvent({ type: 'hosts_update', hosts });
    };

    const refreshWakeSupport = async () => {
      const hosts = listDesktopHosts();
      if (!ownerCurrent() || !reachable || hosts.every((host) => host.online)) return;
      await probeMobileWolProxies(
        latestLink.current.invoke,
        hosts.filter((host) => host.online).map((host) => host.deviceId),
        { shouldContinue: () => ownerCurrent() && reachable },
      );
    };

    const buildCallSnapshot = (): WatchCallSnapshot | null => {
      const state = mobileVoiceCallStore.getState();
      if (!state.target || state.snapshot.phase === 'idle') return null;
      const matchedActor =
        actors.find(
          (a) =>
            a.externalId === state.target?.botId &&
            (!a.homeDeviceId || a.homeDeviceId === state.target?.deviceId),
        ) ?? actors.find((a) => a.externalId === state.target?.botId);
      const audioMode: WatchAudioMode =
        state.target.origin === 'watch'
          ? state.target.watchAudioMode ?? 'watch_audio'
          : 'phone_audio';
      const emitLevel = watchWristState === 'raised';
      const hostName =
        state.target.deviceName || hostMetaForDevice(state.target.deviceId)?.name || undefined;
      return {
        callId: state.snapshot.callId,
        ...(state.target.origin === 'watch' && activeWatchStartRequestId
          ? { startRequestId: activeWatchStartRequestId }
          : {}),
        phase: mapMobilePhaseToWatch(state.snapshot),
        audioMode,
        companionId: matchedActor?.id ?? selected?.id ?? '',
        companionName: state.target.botName || selected?.name || 'Cindy',
        ...(hostName ? { hostName } : {}),
        muted: state.snapshot.muted,
        level: emitLevel ? state.snapshot.level : 0,
        playbackGeneration: watchVoiceAudioBridge.getPlaybackGeneration(),
        inputGeneration: 0,
        reconnecting: state.snapshot.reconnecting
          ? {
              attempt: state.snapshot.reconnecting.attempt,
              maxAttempts: state.snapshot.reconnecting.maxAttempts,
              source: 'realtime',
            }
          : null,
        exitCountdownSeconds: state.snapshot.exitCountdown?.secondsRemaining ?? null,
        speakerFiltered: state.snapshot.speakerFiltered,
        error: mapMobileErrorToWatch(state.snapshot.error),
      };
    };

    const sendEvent = (event: PhoneToWatchEvent): Promise<boolean> => {
      if (!mounted || !reachable) return Promise.resolve(false);
      return watchNative
        .sendEvent(event as unknown as Record<string, unknown>)
        .catch(() => false);
    };

    const deliverQueuedOrLiveEvent = (event: PhoneToWatchEvent) => {
      if (!mounted) return;
      if (paired && watchAppInstalled && typeof watchNative.transferUserInfo === 'function') {
        void watchNative
          .transferUserInfo(event as unknown as Record<string, unknown>)
          .catch(() => undefined);
      }
      if (reachable) {
        void sendEvent(event);
      }
    };

    const resolveStandaloneRelayUrl = (): string => {
      if (standaloneRelayWsUrl?.trim()) return standaloneRelayWsUrl.trim();
      const base = getOfficialDeviceLinkApiBaseUrl();
      return base ? deviceLinkWsUrl(base) : '';
    };

    const revokeStandaloneAuth = (why: 'logout' | 'self_hosted_relay') => {
      if (syncedAuth.revoked) return;
      const previousAccountId = syncedAuth.accountId;
      syncedAuth.accountId = '';
      syncedAuth.expiresAtMs = 0;
      syncedAuth.roster = '';
      syncedAuth.revoked = true;
      deliverQueuedOrLiveEvent({
        type: 'standalone_auth_revoke',
        reason: why,
        ...(previousAccountId ? { accountId: previousAccountId } : {}),
      });
    };

    const syncStandaloneAuth = async (force = false) => {
      if (!mounted || !paired || !watchAppInstalled) return;
      const currentAuth = latestAuth.current;
      if (!api.enabled || !currentAuth?.isAuthenticated || !currentAuth.user?.id) {
        standaloneStatus = { provisioned: false, valid: false, reason: 'signed_out' };
        const signedOut = currentAuth?.initialized && !currentAuth.recoveringSession && !currentAuth.isAuthenticated;
        if (signedOut) revokeStandaloneAuth('logout');
        return;
      }

      if (getActiveSelfHostedRelay()) {
        standaloneStatus = { provisioned: false, valid: false, reason: 'self_hosted_relay_unsupported' };
        revokeStandaloneAuth('self_hosted_relay');
        return;
      }

      const signedInAccountId = currentAuth.user.id;
      if (syncedAuth.accountId && syncedAuth.accountId !== signedInAccountId) revokeStandaloneAuth('logout');

      if (typeof currentAuth.getAccessToken !== 'function') return;
      const wsUrl = resolveStandaloneRelayUrl();
      if (!wsUrl) return;

      const now = Date.now();
      const accountId = currentAuth.user.id;
      const companions = buildCompanions();
      const roster = JSON.stringify([
        selected?.homeDeviceId ?? '',
        Array.from(deviceHosts.entries()).slice(0, 16).map(([deviceId, meta]) => [deviceId, meta.name ?? '']),
        companions.map(({ id, name, deviceId, botId, canonicalSessionId }) => [id, name, deviceId, botId, canonicalSessionId]),
      ]);
      const needsRefresh =
        force ||
        syncedAuth.accountId !== accountId ||
        syncedAuth.roster !== roster ||
        syncedAuth.expiresAtMs - now <= WATCH_STANDALONE_REFRESH_WINDOW_MS;
      if (!needsRefresh) return;

      const token = await currentAuth.getAccessToken().catch(() => null);
      if (!mounted || !ownerCurrent() || !token) return;
      const expMs = decodeJwtExpMs(token) ?? now + 15 * 60 * 1_000;
      const realm: 'cn' | 'global' = api.realm === 'global' ? 'global' : 'cn';
      const knownHosts = Array.from(deviceHosts.entries())
        .slice(0, 16)
        .map(([deviceId, meta]) => ({
          deviceId,
          name: meta.name || deviceId,
          online: meta.online !== false,
        }));
      const bundle: WatchStandaloneAuthBundle = {
        version: 1,
        accountId,
        realm,
        relayWsUrl: wsUrl,
        authScheme: 'Bearer',
        accessToken: token,
        issuedAtMs: now,
        expiresAtMs: expMs,
        ...(selected?.homeDeviceId ? { primaryDeviceId: selected.homeDeviceId } : {}),
        knownHosts,
        companions,
      };
      syncedAuth.accountId = accountId;
      syncedAuth.expiresAtMs = expMs;
      syncedAuth.roster = roster;
      syncedAuth.revoked = false;
      standaloneStatus = {
        provisioned: true,
        valid: expMs > now,
        expiresAtMs: expMs,
        realm,
        reason: expMs > now ? 'ready' : 'expired',
      };
      deliverQueuedOrLiveEvent({ type: 'standalone_auth_sync', bundle });
    };

    const publishSnapshot = (includeContext = true) => {
      if (!mounted) return;
      const call = buildCallSnapshot();
      const { sessions, approvals, questions } = buildSessionsAndApprovals();
      publishedApprovals = approvals;
      publishedQuestions = questions;
      const hosts = buildHosts();
      const accountId = api.enabled ? latestAuth.current.user?.id : undefined;
      const snapshot: PhoneToWatchEvent = {
        type: 'snapshot',
        protocolVersion: WATCH_CONTROL_PROTOCOL_VERSION,
        revision: ++revision,
        phoneAccountReady: api.enabled,
        reason,
        companions: buildCompanions(),
        selectedCompanionId: selected?.id ?? '',
        ...(accountId ? { accountId } : {}),
        hosts,
        questions,
        sessions,
        approvals,
        call,
        standaloneStatus,
        capabilities: {
          watchAudioSupported: true,
          standaloneSupported: standaloneStatus.provisioned && standaloneStatus.valid,
          supportedCodecs: ['ima_adpcm', 'pcm16'],
          approvalsSupported: true,
          sessionsSupported: true,
          voiceSettingsSupported: true,
        },
      };
      if (includeContext && paired && watchAppInstalled) {
        void watchNative
          .updateApplicationContext(snapshot as unknown as Record<string, unknown>)
          .catch(() => undefined);
      }
      if (reachable) {
        void sendEvent(snapshot);
      }
      lastPublishedCallSig = JSON.stringify(call);
      lastPublishedSessionsSig = JSON.stringify(sessions);
      lastPublishedApprovalsSig = JSON.stringify(approvals);
      lastPublishedQuestionsSig = JSON.stringify(questions);
      lastPublishedHostsSig = JSON.stringify(hosts);
    };

    const publishSessionsAndApprovals = (force = false) => {
      if (!mounted || !reachable) return;
      const { sessions, approvals, questions } = buildSessionsAndApprovals();
      publishedApprovals = approvals;
      publishedQuestions = questions;
      const questionsSig = JSON.stringify(questions);
      if (force || questionsSig !== lastPublishedQuestionsSig) {
        lastPublishedQuestionsSig = questionsSig;
        void sendEvent({ type: 'question_update', questions });
      }
      const approvalsSig = JSON.stringify(approvals);
      if (force || approvalsSig !== lastPublishedApprovalsSig) {
        lastPublishedApprovalsSig = approvalsSig;
        void sendEvent({ type: 'approval_update', approvals });
      }
      const sessionsSig = JSON.stringify(sessions);
      if (force || sessionsSig !== lastPublishedSessionsSig) {
        lastPublishedSessionsSig = sessionsSig;
        void sendEvent({ type: 'sessions_update', sessions });
      }
    };

    const publishCallAndTranscript = (force = false) => {
      if (!mounted || !reachable) return;
      const call = buildCallSnapshot();
      const callSig = JSON.stringify(call);
      if (force || callSig !== lastPublishedCallSig) {
        lastPublishedCallSig = callSig;
        if (call) {
          void sendEvent({ type: 'call_state', call });
        } else {
          publishSnapshot(true);
        }
      }

      const storeState = mobileVoiceCallStore.getState();
      const live = Boolean(storeState.target && isLivePhase(storeState.snapshot.phase));
      const callId = storeState.snapshot.callId;
      if (live && callId && watchWristState === 'raised') {
        const transcript = buildWatchTranscriptItems(storeState.snapshot, true);
        const transcriptSig = JSON.stringify({ callId, ...transcript });
        if (force || transcriptSig !== lastPublishedTranscriptSig) {
          lastPublishedTranscriptSig = transcriptSig;
          void sendEvent({
            type: 'transcript',
            callId,
            liveDraft: transcript.liveDraft,
            items: transcript.items,
          });
        }
      }
    };

    const releaseResolve = () => {
      if (resolveTimer) clearTimeout(resolveTimer);
      resolveTimer = undefined;
      endResolveWork?.();
      endResolveWork = undefined;
      releaseResolveHold?.();
      releaseResolveHold = undefined;
    };

    const abortPending = (options?: { endOwnedCall?: boolean }) => {
      ++generation;
      resolving = false;
      activeWatchStartRequestId = undefined;
      releaseResolve();
      if (options?.endOwnedCall) {
        const current = mobileVoiceCallStore.getState();
        if (ownsActiveCall && current.target?.origin === 'watch') {
          ownsActiveCall = false;
          mobileVoiceCallStore.endCall();
        }
      }
    };

    const refreshRoster = async () => {
      if (!ownerCurrent()) return;
      if (!api.enabled) {
        actors = [];
        selected = null;
        reason = 'signIn';
        publishSnapshot(true);
        return;
      }
      const run = ++rosterGeneration;
      const valid = () => ownerCurrent() && run === rosterGeneration;
      const releaseConn = latestLink.current.holdBackgroundConnection?.();
      try {
        saved = await AsyncStorage.getItem(prefKey).catch(() => null);
        if (!valid()) return;
        const [rawActors, deviceListResult] = await Promise.all([
          api.client.actors(),
          latestLink.current.readDeviceList?.().catch(() => null) ?? Promise.resolve(null),
        ]);
        if (!valid()) return;
        if (deviceListResult?.devices) {
          deviceHosts.clear();
          for (const device of deviceListResult.devices) {
            const name = (device.name || device.selfName || '').trim();
            deviceHosts.set(device.deviceId, {
              ...(name ? { name } : {}),
              online: Boolean(device.online && device.remoteControlEnabled !== false),
              ...(device.platform ? { desktop: isDesktopDevicePlatform(device.platform) } : {}),
            });
          }
        }
        const bots = rawActors.filter((actor) => actor.kind === 'bot' && actor.externalId);
        if (!valid()) return;
        if (!bots.some((actor) => actor.id === saved)) {
          cindyIds = await api.client.cindyCompanionIds(bots, cindyIds, valid);
        }
        if (!valid()) return;
        actors = bots;
        selected = selectCarPlayCompanion(actors, saved, cindyIds) ?? actors[0] ?? null;
        reason = selected ? 'ready' : 'noCompanions';
        publishSnapshot(true);
        void syncStandaloneAuth(false);
        void refreshWakeSupport();
      } catch {
        if (valid()) {
          reason = 'connectionFailed';
          publishSnapshot(true);
        }
      } finally {
        releaseConn?.();
      }
    };

    const startCallFromWatch = async (
      requestedCompanionId: string | undefined,
      audioMode: WatchAudioMode,
      preferredCodec: WatchAudioCodec,
      startRequestId: string | undefined,
    ) => {
      if (!ownerCurrent() || !reachable) return;
      const reportStartFailure = (error: WatchVoiceErrorCode, nextReason?: WatchUnavailableReason) => {
        if (nextReason) reason = nextReason;
        void sendEvent({
          type: 'call_state',
          call: {
            callId: null,
            ...(startRequestId ? { startRequestId } : {}),
            phase: 'error',
            audioMode,
            companionId: selected?.id ?? '',
            companionName: selected?.name ?? 'Cindy',
            muted: false,
            level: 0,
            playbackGeneration: watchVoiceAudioBridge.getPlaybackGeneration(),
            inputGeneration: 0,
            reconnecting: null,
            exitCountdownSeconds: null,
            speakerFiltered: false,
            error,
          },
        });
      };

      if (!api.enabled) {
        reportStartFailure('phone_sign_in_required', 'signIn');
        return;
      }

      if (audioMode === 'phone_audio' && !isMobileVoiceCallAudioSupported()) {
        reportStartFailure('unsupported_native', 'unsupportedNative');
        return;
      }

      const existing = mobileVoiceCallStore.getState();
      if (existing.target && isLivePhase(existing.snapshot.phase)) {
        if (activeWatchStartRequestId && activeWatchStartRequestId !== startRequestId) {
          reportStartFailure('busy');
        } else {
          publishCallAndTranscript(true);
        }
        return;
      }
      if (resolving) {
        if (activeWatchStartRequestId !== startRequestId) reportStartFailure('busy');
        return;
      }

      const run = ++generation;
      const valid = () => ownerCurrent() && reachable && generation === run;
      const check = () => {
        if (!valid()) throw new Error('WATCH_CANCELLED');
      };
      const failPending = (error: WatchVoiceErrorCode, nextReason: WatchUnavailableReason) => {
        if (!valid()) return;
        const handedOff = ownsActiveCall;
        settlingFailedStart = true;
        try {
          abortPending({ endOwnedCall: true });
        } finally {
          settlingFailedStart = false;
        }
        reportStartFailure(error, nextReason);
        if (handedOff) publishSnapshot(true);
      };

      negotiatedCodec = preferredCodec;
      resolving = true;
      activeWatchStartRequestId = startRequestId;
      releaseResolveHold = latestLink.current.holdBackgroundConnection?.();

      try {
        const grant = await beginBackgroundWork(25_000);
        if (!valid()) {
          grant.end();
          return;
        }
        endResolveWork = grant.end;
        resolveTimer = setTimeout(() => failPending('connection', 'connectionFailed'), grant.budgetMs);

        const freshActors = await api.client.actors();
        check();
        const bots = freshActors.filter((item) => item.kind === 'bot' && item.externalId);
        actors = bots;

        let targetActor = requestedCompanionId
          ? bots.find((item) => item.id === requestedCompanionId) ?? null
          : selected
            ? bots.find((item) => item.id === selected?.id) ?? null
            : null;
        if (!targetActor) {
          cindyIds = await api.client.cindyCompanionIds(bots, cindyIds, valid);
          targetActor = selectCarPlayCompanion(bots, saved, cindyIds) ?? bots[0] ?? null;
        }
        check();
        if (!targetActor) {
          failPending('invalid_companion', 'noCompanions');
          return;
        }
        selected = targetActor;
        if (!targetActor.homeDeviceId) throw new Error('WATCH_OFFLINE');
        const deviceId = targetActor.homeDeviceId;

        const profile = await latestLink.current.invoke<RemoteBotProfile>(
          deviceId,
          'local-db:bots:get',
          [targetActor.externalId],
          {
            preSend: check,
            background: true,
            noResultCache: true,
          },
        );
        check();
        if (!profile || profile.status !== 'active' || !profile.canonicalSessionId) {
          throw new Error('WATCH_INVALID_COMPANION');
        }
        canonicalSessionsByActorId.set(targetActor.id, profile.canonicalSessionId);

        const currentCall = mobileVoiceCallStore.getState();
        if (currentCall.target && isLivePhase(currentCall.snapshot.phase)) {
          abortPending();
          publishCallAndTranscript(true);
          return;
        }

        const releaseLookup = releaseResolveHold;
        releaseResolveHold = undefined;
        resolving = false;
        ownsActiveCall = true;
        const started = mobileVoiceCallStore.startCall({
          deviceId,
          deviceName: hostMetaForDevice(deviceId)?.name ?? '',
          botId: targetActor.externalId,
          botName: targetActor.name,
          sessionId: profile.canonicalSessionId,
          origin: 'watch',
          watchAudioMode: audioMode,
        });
        releaseLookup?.();
        if (!started) {
          ownsActiveCall = false;
          throw new Error('WATCH_HOST_UNAVAILABLE');
        }
        publishCallAndTranscript(true);
      } catch (error) {
        const classified = classifyWatchResolveError(error);
        failPending(classified.error, classified.reason);
      }
    };

    watchVoiceAudioBridge.bindTransport({
      sendEvent,
      sendAudioFrame: (base64Frame) =>
        mounted && reachable
          ? watchNative.sendAudioFrame(base64Frame).catch(() => false)
          : Promise.resolve(false),
      isReachable: () => mounted && reachable,
      getNegotiatedCodec: () => negotiatedCodec,
      getActiveCallId: () => mobileVoiceCallStore.getState().snapshot.callId,
    });

    presenceRefreshRef.current = () => {
      if (!ownerCurrent() || actors.length === 0) return;
      const snap = latestLink.current.lastPresenceSnapshot;
      if (snap?.deviceId) {
        const snapName = (snap.deviceName || snap.selfName || '').trim();
        const prev = deviceHosts.get(snap.deviceId);
        deviceHosts.set(snap.deviceId, {
          ...prev,
          name: snapName || prev?.name,
          online: snap.online && snap.remoteControlEnabled !== false,
        });
      }
      publishSnapshot(true);
    };

    const unsubStore = mobileVoiceCallStore.subscribe(() => {
      if (!mounted || settlingFailedStart) return;
      const callState = mobileVoiceCallStore.getState();
      if (!resolving && (callState.target?.origin !== 'watch' || callState.snapshot.phase === 'idle')) {
        activeWatchStartRequestId = undefined;
      }
      if (ownsActiveCall) {
        if (callState.snapshot.phase === 'listening' || callState.snapshot.phase === 'speaking') {
          releaseResolve();
        } else if (callState.snapshot.phase === 'error' && callState.target?.origin === 'watch') {
          ownsActiveCall = false;
          clearUnreachableTimer();
          releaseResolve();
          reason = mapMobileErrorToReason(callState.snapshot.error);
          publishCallAndTranscript(true);
          return;
        } else if (
          callState.target?.origin !== 'watch' ||
          callState.snapshot.phase === 'idle' ||
          callState.snapshot.phase === 'paused'
        ) {
          ownsActiveCall = false;
          clearUnreachableTimer();
          releaseResolve();
        }
      }
      publishCallAndTranscript(false);
    });

    const handleReachability = (status: WatchReachabilityStatus) => {
      if (!mounted) return;
      const wasReachable = reachable;
      paired = status.paired;
      watchAppInstalled = status.watchAppInstalled;
      reachable = status.supported && status.paired && status.watchAppInstalled && status.reachable;
      mobileVoiceCallStore.setWatchConnected(reachable);

      if (reachable) {
        clearUnreachableTimer();
        if (!wasReachable) {
          if (actors.length === 0) {
            void refreshRoster();
          } else {
            publishSnapshot(true);
            publishCallAndTranscript(true);
          }
          void syncStandaloneAuth(false);
        }
        return;
      }

      const currentCall = mobileVoiceCallStore.getState();
      focusedDetail = undefined;
      const hasLiveWatchAudioCall =
        resolving ||
        (currentCall.target?.origin === 'watch' &&
          currentCall.target.watchAudioMode !== 'phone_audio' &&
          isLivePhase(currentCall.snapshot.phase));
      if (hasLiveWatchAudioCall && !unreachableTimer) {
        unreachableTimer = setTimeout(() => {
          unreachableTimer = undefined;
          if (!mounted || reachable) return;
          const latestCall = mobileVoiceCallStore.getState();
          const shouldEnd =
            resolving ||
            (latestCall.target?.origin === 'watch' &&
              latestCall.target.watchAudioMode !== 'phone_audio' &&
              isLivePhase(latestCall.snapshot.phase));
          if (!shouldEnd) return;
          ownsActiveCall = false;
          abortPending();
          if (
            latestCall.target?.origin === 'watch' &&
            latestCall.target.watchAudioMode !== 'phone_audio'
          ) {
            mobileVoiceCallStore.endCall();
          }
          publishSnapshot(true);
        }, watchUnreachableGraceMs);
      }
    };

    const enqueueWatchText = async (deviceId: string, sessionId: string, text: string, clientId: string) => {
      const session = await latestLink.current.invoke<RemoteSession | null>(
        deviceId, 'local-db:sessions:get', [sessionId], { background: true, noResultCache: true },
      );
      if (!ownerCurrent() || !reachable || session?.id !== sessionId || !session.workingDir || !session.model ||
        (session.agentKind !== 'cc' && session.agentKind !== 'codex' && session.agentKind !== 'pi')) {
        throw new Error('session_unavailable');
      }
      const queued = buildQueuedTextMessage(session, text, new Date(), clientId);
      await latestLink.current.invoke(deviceId, 'maker:input:enqueue', [sessionId, queued], { background: true });
    };

    const handleCreateSessionFromWatch = async (cmd: {
      clientRequestId: string;
      deviceId?: string;
      title?: string;
      initialMessage?: string;
    }) => {
      const authGen = latestAuth.current.accountGeneration;
      const authUserId = latestAuth.current.user?.id ?? '';
      const requestActive = () =>
        ownerCurrent() &&
        api.enabled &&
        latestAuth.current.isAuthenticated &&
        latestAuth.current.accountGeneration === authGen &&
        (latestAuth.current.user?.id ?? '') === authUserId;
      if (!requestActive() || !reachable) return;
      const existing = createdSessionRequests.get(cmd.clientRequestId);
      if (existing?.status === 'in_flight') return;
      if (existing?.status === 'completed') {
        let replayEvent = existing.event;
        const cachedSession = replayEvent.session;
        if (cachedSession) {
          const liveSummary = buildSessionsAndApprovals().sessions.find(
            (s) => s.id === cachedSession.id && s.deviceId === cachedSession.deviceId,
          );
          if (liveSummary && liveSummary.updatedAtMs >= cachedSession.updatedAtMs) {
            replayEvent = { ...replayEvent, session: liveSummary };
          }
        }
        rememberCreateRequest(cmd.clientRequestId, { status: 'completed', event: replayEvent });
        void sendEvent(replayEvent);
        return;
      }
      const pendingEnqueue = existing?.status === 'needs_enqueue' ? existing : null;
      const targetDeviceId =
        pendingEnqueue?.deviceId ||
        cmd.deviceId ||
        selected?.homeDeviceId ||
        Array.from(deviceHosts.entries()).find(([, m]) => m.online !== false)?.[0] ||
        '';
      if (!targetDeviceId) {
        void sendEvent({
          type: 'session_created',
          clientRequestId: cmd.clientRequestId,
          ok: false,
          error: 'host_offline',
        });
        return;
      }
      rememberCreateRequest(cmd.clientRequestId, { status: 'in_flight' });
      const releaseConn = latestLink.current.holdBackgroundConnection?.();
      try {
        let resolvedId: string;
        let resolvedTitle: string;
        let hostName: string | undefined;
        let initialMessage: string | undefined;
        if (pendingEnqueue) {
          resolvedId = pendingEnqueue.sessionId;
          resolvedTitle = pendingEnqueue.title;
          hostName = pendingEnqueue.hostName ?? hostMetaForDevice(targetDeviceId)?.name;
          initialMessage = pendingEnqueue.initialMessage;
        } else {
          const readDefaults = (agentKind: HostTaskAgent) => latestLink.current.invoke<HostTaskDefaults>(
            targetDeviceId, 'maker:get-new-maker-defaults', [agentKind], { background: true, noResultCache: true },
          );
          const defaults = await readDefaults('claude-code');
          if (!requestActive()) {
            createdSessionRequests.delete(cmd.clientRequestId);
            return;
          }
          const agentKind = defaults?.selectedAgentKind ?? 'claude-code';
          if (agentKind !== 'claude-code' && agentKind !== 'codex' && agentKind !== 'pi') {
            throw new Error('model_unavailable');
          }
          const route = agentKind === 'claude-code' ? defaults : await readDefaults(agentKind);
          if (!requestActive()) {
            createdSessionRequests.delete(cmd.clientRequestId);
            return;
          }
          if (!reachable || typeof route?.model !== 'string' || !route.model.trim() ||
            (route.selectedAgentKind && route.selectedAgentKind !== agentKind)) throw new Error('model_unavailable');
          const deterministicSessionId = WATCH_SESSION_ID_RE.test(cmd.clientRequestId)
            ? cmd.clientRequestId.toLowerCase()
            : null;
          const sessionId = deterministicSessionId ?? ('watch-' + randomUUID());
          const created = await latestLink.current.invoke<{ id?: string; sessionId?: string; title?: string }>(
            targetDeviceId,
            'maker:create-session',
            [
              {
                id: sessionId,
                workspaceKind: 'dialogue',
                agentKind,
                model: route.model,
                ...(route.providerId ? { providerId: route.providerId } : {}),
                ...(route.effort ? { effort: route.effort } : {}),
                ...(route.fastMode === undefined ? {} : { fastMode: route.fastMode }),
                ...(cmd.title ? { title: cmd.title } : {}),
              },
            ],
            { background: true },
          );
          if (!requestActive()) {
            createdSessionRequests.delete(cmd.clientRequestId);
            return;
          }
          const createdId = created?.sessionId || created?.id;
          if (createdId !== sessionId) throw new Error('create_failed');
          resolvedId = createdId;
          resolvedTitle = (created?.title || cmd.title || 'New session').slice(0, 160);
          hostName = hostMetaForDevice(targetDeviceId)?.name;
          initialMessage = cmd.initialMessage;
        }
        let firstMessageError: string | undefined;
        const clientId = 'watch-init-' + (WATCH_SESSION_ID_RE.test(cmd.clientRequestId) ? resolvedId : cmd.clientRequestId);
        if (initialMessage) {
          try {
            await enqueueWatchText(targetDeviceId, resolvedId, initialMessage, clientId);
          } catch (error) {
            firstMessageError = error instanceof Error ? error.message.slice(0, 160) || 'send_failed' : 'send_failed';
          }
        }
        if (!requestActive()) {
          createdSessionRequests.delete(cmd.clientRequestId);
          return;
        }
        const messageAccepted = Boolean(initialMessage && !firstMessageError);
        const summary: WatchSessionSummary = {
          id: resolvedId,
          deviceId: targetDeviceId,
          ...(hostName ? { hostName } : {}),
          title: resolvedTitle,
          preview: messageAccepted ? initialMessage?.slice(0, 240) ?? '' : '',
          status: messageAccepted ? 'running' : 'idle',
          updatedAtMs: Date.now(),
          pendingApprovalCount: 0,
        };
        if (firstMessageError && initialMessage) {
          if (watchSupportsCombinedCreateResult || WATCH_SESSION_ID_RE.test(cmd.clientRequestId)) {
            rememberCreateRequest(cmd.clientRequestId, {
              status: 'needs_enqueue',
              deviceId: targetDeviceId,
              sessionId: resolvedId,
              title: resolvedTitle,
              ...(hostName ? { hostName } : {}),
              initialMessage,
            });
            await sendEvent({
              type: 'session_created',
              clientRequestId: cmd.clientRequestId,
              ok: false,
              session: summary,
              error: firstMessageError,
            });
            return;
          }
          const legacyEvent: Extract<PhoneToWatchEvent, { type: 'session_created' }> = {
            type: 'session_created',
            clientRequestId: cmd.clientRequestId,
            ok: true,
            session: summary,
          };
          rememberCreateRequest(cmd.clientRequestId, { status: 'completed', event: legacyEvent });
          await sendEvent(legacyEvent);
          if (requestActive()) {
            void sendEvent({
              type: 'session_message_result',
              clientId,
              sessionId: resolvedId,
              ok: false,
              error: firstMessageError,
            });
          }
          return;
        }
        const completedEvent: Extract<PhoneToWatchEvent, { type: 'session_created' }> = {
          type: 'session_created',
          clientRequestId: cmd.clientRequestId,
          ok: true,
          session: summary,
        };
        rememberCreateRequest(cmd.clientRequestId, { status: 'completed', event: completedEvent });
        await sendEvent(completedEvent);
      } catch (err) {
        if (pendingEnqueue) {
          if (requestActive()) rememberCreateRequest(cmd.clientRequestId, pendingEnqueue);
          else createdSessionRequests.delete(cmd.clientRequestId);
        } else {
          createdSessionRequests.delete(cmd.clientRequestId);
        }
        if (!requestActive()) return;
        void sendEvent({
          type: 'session_created',
          clientRequestId: cmd.clientRequestId,
          ok: false,
          error: err instanceof Error ? err.message.slice(0, 160) : 'create_failed',
        });
      } finally {
        releaseConn?.();
      }
    };

    const handleOpenSessionFromWatch = async (deviceId: string, sessionId: string, focus?: FocusedWatchDetail, initial = true) => {
      if (!ownerCurrent() || !reachable) return;
      const releaseConn = latestLink.current.holdBackgroundConnection?.();
      try {
        const getCachedPending = () => remoteSessionStore.getPendingInteractions(sessionId, deviceId);
        const [rawMessages, rawPending] = await Promise.all([
          latestLink.current
            .invoke<RemoteMessage[]>(deviceId, 'local-db:messages:list', [sessionId, { limit: 8 }], {
              background: true,
              noResultCache: true,
            })
            .then((messages) => Array.isArray(messages) ? messages.slice().reverse() : [])
            .catch(() => initial ? (remoteSessionStore.getSessionDeviceId(sessionId) === deviceId
              ? remoteSessionStore.getMessages(sessionId) : []) : null),
          initial ? latestLink.current
            .invoke<PendingInteraction[]>(deviceId, 'maker:get-pending-interactions', [sessionId], {
              background: true,
              noResultCache: true,
            })
            .catch(getCachedPending) : getCachedPending(),
        ]);
        if (!ownerCurrent() || !reachable || !rawMessages
          || (focus && (focusedDetail !== focus || watchWristState !== 'raised'))) return;
        const existingSession = remoteSessionStore
          .getSessions()
          .find((s) => s.id === sessionId && (s.canonicalDeviceId || s.deviceLinkDeviceId) === deviceId);
        const hostName = hostMetaForDevice(deviceId)?.name || existingSession?.deviceLinkDeviceName || undefined;
        const title = (existingSession?.title || 'Session').slice(0, 160);
        const pendingApprovals = (Array.isArray(rawPending) ? rawPending : [])
          .map((item) =>
            projectWatchApprovalItem(item, {
              sessionId,
              deviceId,
              sessionTitle: title,
              hostName,
            }),
          )
          .filter((item): item is NonNullable<typeof item> => item !== null);
        const running = remoteSessionStore.isSessionRunning(sessionId, deviceId);
        const status =
          pendingApprovals.length > 0
            ? 'waiting_approval'
            : running
              ? 'running'
              : remoteSessionStore.getSessionRunStatus(sessionId).hasTerminalError
                ? 'error'
                : 'idle';
        const companionBotId = existingSession?.companion?.id ?? existingSession?.taskTeammate?.id;
        const matchedActor = companionBotId
          ? actors.find((a) => a.externalId === companionBotId)
          : undefined;
        void sendEvent({
          type: 'session_detail',
          ...(focus ? { focusId: focus.focusId } : {}),
          detail: {
            sessionId,
            deviceId,
            title,
            ...(hostName ? { hostName } : {}),
            status,
            ...(matchedActor ? { companionId: matchedActor.id } : {}),
            messages: projectWatchSessionMessages(rawMessages),
            pendingApprovals,
          },
        });
      } finally {
        releaseConn?.();
      }
    };

    const refreshFocusedDetail = async () => {
      if (readingFocusedDetail) return;
      readingFocusedDetail = true;
      try {
        while (ownerCurrent() && reachable && watchWristState === 'raised' && focusedDetail?.pending) {
          const focus = focusedDetail;
          const initial = focus.initial;
          focus.initial = false;
          focus.pending = false;
          await handleOpenSessionFromWatch(focus.deviceId, focus.sessionId, focus, initial);
        }
      } finally {
        readingFocusedDetail = false;
      }
    };

    const invalidateFocusedDetail = (deviceId: string, sessionId: string) => {
      if (focusedDetail?.deviceId !== deviceId || focusedDetail.sessionId !== sessionId) return;
      focusedDetail.pending = true;
      void refreshFocusedDetail();
    };

    const deliverWatchReply = async (
      cmd: { deviceId: string; sessionId: string; clientId: string },
      deliver: () => Promise<unknown>,
    ) => {
      if (!ownerCurrent() || !reachable) return;
      if (submittedMessageClientIds.has(cmd.clientId)) return;
      submittedMessageClientIds.add(cmd.clientId);
      const releaseConn = latestLink.current.holdBackgroundConnection?.();
      const result = { type: 'session_message_result', clientId: cmd.clientId, sessionId: cmd.sessionId } as const;
      try {
        await deliver();
        if (!ownerCurrent()) return;
        void sendEvent({ ...result, ok: true });
        invalidateFocusedDetail(cmd.deviceId, cmd.sessionId);
      } catch (err) {
        submittedMessageClientIds.delete(cmd.clientId);
        if (!ownerCurrent()) return;
        void sendEvent({ ...result, ok: false, error: err instanceof Error ? err.message.slice(0, 160) : 'send_failed' });
      } finally {
        releaseConn?.();
      }
    };

    const handleSendSessionMessageFromWatch = (cmd: {
      deviceId: string;
      sessionId: string;
      text: string;
      clientId: string;
    }) => deliverWatchReply(cmd, () => enqueueWatchText(cmd.deviceId, cmd.sessionId, cmd.text, cmd.clientId));

    const handleStopSessionFromWatch = (cmd: { deviceId: string; sessionId: string; clientId: string }) =>
      deliverWatchReply(cmd, () => latestLink.current.invoke(
        cmd.deviceId,
        'maker:input:stop',
        [cmd.sessionId, { keepQueue: true, pauseQueue: true }],
        { background: true },
      ));

    const handleWatchInteraction = async (cmd: WatchInteractionCommand) => {
      const { requestId, deviceId, sessionId } = cmd;
      if (!ownerCurrent() || inFlightInteractions.has(requestId)) return;
      const cards = cmd.type === 'resolve_approval' ? publishedApprovals : publishedQuestions;
      const shown = cards.find((card) => card.requestId === requestId && card.sessionId === sessionId && card.deviceId === deviceId);
      const generation = latestAuth.current.accountGeneration;
      const active = () => ownerCurrent() && api.enabled && latestAuth.current.isAuthenticated
        && generation === latestAuth.current.accountGeneration && reachable;
      inFlightInteractions.add(requestId);
      const releaseConn = latestLink.current.holdBackgroundConnection?.();
      let outcome: WatchApprovalOutcome = 'failed';
      try {
        if (shown && active()) {
          outcome = await resolveWatchInteractionResilient(cmd, shown, {
            currentPending: () => active() ? remoteSessionStore.getPendingInteractions(sessionId, deviceId) : [],
            getPendingInteractions: () => latestLink.current.invoke<PendingInteraction[]>(
              deviceId, 'maker:get-pending-interactions', [sessionId], { background: true, noResultCache: true },
            ),
            resolveInteraction: (value, preSend) => latestLink.current.invoke(
              deviceId, 'maker:resolve-interaction', [requestId, value], { background: true, preSend },
            ),
          });
          if (active() && outcome !== 'failed') remoteSessionStore.dismissInteraction(sessionId, requestId);
        }
      } catch {
        outcome = 'failed';
      } finally {
        inFlightInteractions.delete(requestId);
        releaseConn?.();
      }
      if (!active()) return;
      void sendEvent({
        type: cmd.type === 'resolve_approval' ? 'approval_result' : 'question_result',
        requestId, sessionId, outcome,
      });
      publishSessionsAndApprovals(true);
    };

    const handleWakeHostFromWatch = async (deviceId: string) => {
      if (!ownerCurrent() || !reachable || !deviceHosts.has(deviceId)) return;
      const releaseConn = latestLink.current.holdBackgroundConnection?.();
      let ok = false;
      try {
        await refreshWakeSupport();
        if (!ownerCurrent()) return;
        const online = listDesktopHosts().filter((host) => host.online).map((host) => host.deviceId);
        const proxies = watchWakeProxies(deviceId, online, mobileWolStore.getSnapshot().proxyEntries);
        ok = proxies.length > 0 && (await wakeMobileOfflineDevice(latestLink.current.invoke, deviceId, proxies)).ok;
      } catch {
        ok = false;
      } finally {
        releaseConn?.();
      }
      if (ownerCurrent()) void sendEvent({ type: 'wake_result', deviceId, ok });
    };

    const handleOpenOnPhoneFromWatch = (deviceId: string, sessionId: string) => {
      if (!ownerCurrent()) return;
      const ok = AppState.currentState === 'active' && latestAuth.current.isAuthenticated
        && remoteSessionStore.getSessions().some((session) => session.id === sessionId
          && (session.canonicalDeviceId || session.deviceLinkDeviceId) === deviceId);
      if (ok) latestRouter.current.push({ pathname: '/sessions/[sessionId]', params: { sessionId, deviceId } });
      void sendEvent({ type: 'open_on_phone_result', deviceId, sessionId, ok });
    };

    const handleVoiceSettingsFromWatch = async (
      companionId: string | undefined,
      update?: { selection: WatchVoiceSelection | null },
    ) => {
      if (!ownerCurrent() || !reachable) return;
      const targetActor =
        (companionId ? actors.find((a) => a.id === companionId) : null) ??
        selected ??
        actors[0] ??
        null;
      if (!targetActor || !targetActor.homeDeviceId || !targetActor.externalId) {
        void sendEvent({
          type: 'voice_settings',
          settings: {
            companionId: companionId ?? '',
            deviceId: '',
            models: [],
            selection: null,
            resolvedDefault: null,
            error: 'offline',
          },
        });
        return;
      }
      const deviceId = targetActor.homeDeviceId;
      const botId = targetActor.externalId;
      const releaseConn = latestLink.current.holdBackgroundConnection?.();
      try {
        const raw = update
          ? await latestLink.current.invoke(
              deviceId,
              DL_VOICE_CALL_CHANNEL,
              [
                {
                  op: 'set-settings',
                  botId,
                  selection: update.selection
                    ? ({
                        mode: 'realtime',
                        ...update.selection,
                      } satisfies RemoteVoiceCallSelection)
                    : null,
                },
              ],
              { background: true },
            )
          : await latestLink.current.invoke(
              deviceId,
              DL_VOICE_CALL_CHANNEL,
              [{ op: 'get-settings', botId }],
              { background: true },
            );
        if (!ownerCurrent()) return;
        const parsed = parseRemoteVoiceSettingsResult(raw);
        if (!parsed) {
          void sendEvent({
            type: 'voice_settings',
            settings: {
              companionId: targetActor.id,
              deviceId,
              models: [],
              selection: null,
              resolvedDefault: null,
              error: 'failed',
            },
          });
          return;
        }
        void sendEvent({
          type: 'voice_settings',
          settings: projectWatchVoiceSettings({
            companionId: targetActor.id,
            deviceId,
            result: parsed,
          }),
        });
      } catch (err) {
        if (!ownerCurrent()) return;
        void sendEvent({
          type: 'voice_settings',
          settings: {
            companionId: targetActor.id,
            deviceId,
            models: [],
            selection: null,
            resolvedDefault: null,
            error: classifyRemoteVoiceSettingsError(err),
          },
        });
      } finally {
        releaseConn?.();
      }
    };

    const reachabilitySub = watchNative.addListener('reachability', handleReachability);
    const unsubHistoryRefresh = remoteSessionStore.onSessionHistoryPrefetchRequested((deviceId, sessionId) => {
      if (sessionId) invalidateFocusedDetail(deviceId, sessionId);
    });
    const unsubSessionRemoval = remoteSessionStore.onSessionRemoved((deviceId, sessionId) => {
      if (focusedDetail?.deviceId === deviceId && focusedDetail.sessionId === sessionId) focusedDetail = undefined;
    });
    const unsubWake = mobileWolStore.subscribe(() => publishHosts());
    const unsubRemoteSessions = remoteSessionStore.subscribe(() => {
      if (!mounted || !reachable) return;
      if (storePushTimer) return;
      storePushTimer = setTimeout(() => {
        storePushTimer = undefined;
        publishSessionsAndApprovals(false);
      }, 150);
    });
    authSyncRef.current = () => {
      const nextAuthKey = currentAuthScopeKey();
      if (!api.enabled || !latestAuth.current.isAuthenticated || nextAuthKey !== activeAuthKey) {
        activeAuthKey = nextAuthKey;
        createdSessionRequests.clear();
      }
      void syncStandaloneAuth(false);
    };
    const commandSub = watchNative.addListener('command', (raw) => {
      if (!mounted) return;
      const cmd = parseWatchToPhoneCommand(raw);
      if (!cmd) {
        if (
          raw &&
          typeof raw === 'object' &&
          !Array.isArray(raw) &&
          (raw as Record<string, unknown>).type === 'create_session'
        ) {
          const rawReqId = (raw as Record<string, unknown>).clientRequestId;
          const clientRequestId = typeof rawReqId === 'string' ? rawReqId.trim() : '';
          if (
            clientRequestId &&
            clientRequestId.length <= 128 &&
            ownerCurrent() &&
            api.enabled &&
            latestAuth.current.isAuthenticated &&
            reachable &&
            !createdSessionRequests.has(clientRequestId)
          ) {
            void sendEvent({
              type: 'session_created',
              clientRequestId,
              ok: false,
              error: 'invalid_request',
            });
          }
        }
        return;
      }
      switch (cmd.type) {
        case 'hello': {
          watchSupportsCombinedCreateResult = cmd.capabilities.supportsCombinedCreateResult === true;
          negotiatedCodec = cmd.capabilities.audioCodecs.includes('ima_adpcm')
            ? 'ima_adpcm'
            : 'pcm16';
          watchWristState = cmd.wristState;
          if (actors.length === 0) {
            void refreshRoster();
          } else {
            publishSnapshot(true);
            publishCallAndTranscript(true);
          }
          void syncStandaloneAuth(true);
          return;
        }
        case 'sync_roster':
          void refreshRoster();
          void syncStandaloneAuth(true);
          return;
        case 'select_companion': {
          const next = actors.find((a) => a.id === cmd.companionId);
          if (!next) return;
          selected = next;
          saved = next.id;
          reason = 'ready';
          watchPreferenceWrite = watchPreferenceWrite
            .catch(() => undefined)
            .then(() => AsyncStorage.setItem(prefKey, next.id));
          publishSnapshot(true);
          return;
        }
        case 'start_call':
        case 'resume_call':
          watchWristState = cmd.wristState;
          void startCallFromWatch(cmd.companionId, cmd.audioMode, cmd.preferredCodec, cmd.startRequestId);
          return;
        case 'cancel_start':
          if (cmd.startRequestId === activeWatchStartRequestId) {
            abortPending({ endOwnedCall: true });
            publishSnapshot(true);
          }
          return;
        case 'set_muted': {
          const current = mobileVoiceCallStore.getState();
          if (
            current.target &&
            isLivePhase(current.snapshot.phase) &&
            (!current.snapshot.callId || current.snapshot.callId === cmd.callId) &&
            current.snapshot.muted !== cmd.muted
          ) {
            mobileVoiceCallStore.toggleMute();
          }
          return;
        }
        case 'interrupt': {
          const current = mobileVoiceCallStore.getState();
          if (
            current.target &&
            isLivePhase(current.snapshot.phase) &&
            (!current.snapshot.callId || current.snapshot.callId === cmd.callId)
          ) {
            watchVoiceAudioBridge.stageWatchInterruptPosition(
              cmd.playbackGeneration,
              cmd.position,
            );
            mobileVoiceCallStore.interrupt();
          }
          return;
        }
        case 'end_call': {
          const current = mobileVoiceCallStore.getState();
          if (current.target && current.snapshot.callId === cmd.callId) {
            ownsActiveCall = false;
            abortPending();
            mobileVoiceCallStore.endCall();
            publishSnapshot(true);
          }
          return;
        }
        case 'wrist_state': {
          const becameVisible = watchWristState !== 'raised' && cmd.state === 'raised';
          watchWristState = cmd.state;
          if (cmd.state === 'raised') {
            publishCallAndTranscript(true);
            publishSessionsAndApprovals(false);
            if (becameVisible && focusedDetail) invalidateFocusedDetail(focusedDetail.deviceId, focusedDetail.sessionId);
          }
          return;
        }
        case 'playback_progress': {
          const current = mobileVoiceCallStore.getState();
          if (current.snapshot.callId && current.snapshot.callId !== cmd.callId) return;
          watchVoiceAudioBridge.handlePlaybackProgress({
            itemId: cmd.itemId,
            playbackGeneration: cmd.playbackGeneration,
            playedMs: cmd.playedMs,
            level: cmd.level,
            finished: cmd.finished,
          });
          return;
        }
        case 'audio_route_changed':
          return;
        case 'ping':
          void sendEvent({
            type: 'pong',
            ...(cmd.callId ? { callId: cmd.callId } : {}),
            sentAtMs: cmd.sentAtMs,
            serverNowMs: Date.now(),
          });
          return;
        case 'create_session':
          void handleCreateSessionFromWatch(cmd);
          return;
        case 'open_session':
          if (cmd.focusId) {
            if (!ownerCurrent() || !reachable || focusedDetail?.focusId === cmd.focusId) return;
            focusedDetail = { deviceId: cmd.deviceId, sessionId: cmd.sessionId, focusId: cmd.focusId, pending: true, initial: true };
            void refreshFocusedDetail();
          } else {
            void handleOpenSessionFromWatch(cmd.deviceId, cmd.sessionId);
          }
          return;
        case 'close_session':
          if (focusedDetail?.focusId === cmd.focusId) focusedDetail = undefined;
          return;
        case 'send_session_message':
          void handleSendSessionMessageFromWatch(cmd);
          return;
        case 'resolve_approval':
        case 'answer_question':
          void handleWatchInteraction(cmd);
          return;
        case 'stop_session':
          void handleStopSessionFromWatch(cmd);
          return;
        case 'wake_host':
          void handleWakeHostFromWatch(cmd.deviceId);
          return;
        case 'open_on_phone':
          handleOpenOnPhoneFromWatch(cmd.deviceId, cmd.sessionId);
          return;
        case 'get_voice_settings':
          void handleVoiceSettingsFromWatch(cmd.companionId);
          return;
        case 'set_voice_settings':
          void handleVoiceSettingsFromWatch(cmd.companionId, { selection: cmd.selection });
          return;
        case 'request_standalone_auth_sync':
          void syncStandaloneAuth(true);
          return;
      }
    });

    const audioSub = watchNative.addListener('audioFrame', ({ base64Frame }) => {
      if (!mounted) return;
      watchVoiceAudioBridge.handleUplinkFrameBase64(base64Frame);
    });

    void watchNative
      .activate()
      .then((status) => {
        if (!mounted) return;
        handleReachability(status);
        if (status.paired && status.watchAppInstalled) {
          void refreshRoster();
          void syncStandaloneAuth(false);
        }
      })
      .catch(() => undefined);

    return () => {
      mounted = false;
      createdSessionRequests.clear();
      clearUnreachableTimer();
      clearStorePushTimer();
      presenceRefreshRef.current = null;
      authSyncRef.current = null;
      unsubStore();
      unsubWake();
      unsubRemoteSessions();
      unsubHistoryRefresh();
      unsubSessionRemoval();
      reachabilitySub.remove();
      commandSub.remove();
      audioSub.remove();
      mobileVoiceCallStore.setWatchConnected(false);
      abortPending({ endOwnedCall: true });
      watchVoiceAudioBridge.bindTransport(null);
    };
  }, [api, nativeModule, standaloneRelayWsUrl, unreachableGraceMs]);

  return null;
}
