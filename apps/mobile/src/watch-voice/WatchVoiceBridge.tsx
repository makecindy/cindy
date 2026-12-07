import { useEffect, useRef } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { MOBILE_VISUAL_MOCK_ENABLED } from '@/config/env';
import { useChatClient } from '@/chat/useChatServer';
import type { ChatActor } from '@/chat/chatServerClient';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { beginBackgroundWork } from '@/notifications/backgroundWork';
import { isMobileVoiceCallAudioSupported } from '@/session/mobileRealtimeAudio';
import { selectCarPlayCompanion } from '@/carplay/companion';
import { companionMonogram } from '@/carplay/avatar';
import type {
  MobileVoiceCallErrorCode,
  MobileVoiceCallPhase,
  MobileVoiceCallSnapshot,
} from '@/voice-call/MobileVoiceCallController';
import { mobileVoiceCallStore } from '@/voice-call/mobileVoiceCallStore';
import { native as defaultNative, type NativeWatchVoice, type WatchReachabilityStatus } from './native';
import {
  parseWatchToPhoneCommand,
  WATCH_VOICE_MAX_COMPANIONS,
  WATCH_VOICE_MAX_TRANSCRIPT_ITEMS,
  WATCH_VOICE_PROTOCOL_VERSION,
  type PhoneToWatchEvent,
  type WatchAudioCodec,
  type WatchAudioMode,
  type WatchCallSnapshot,
  type WatchCompanionSummary,
  type WatchTranscriptItem,
  type WatchUnavailableReason,
  type WatchVoiceErrorCode,
  type WatchVoicePhase,
  type WatchWristState,
} from './protocol';
import { watchVoiceAudioBridge } from './watchAudioHandle';

type RemoteBotProfile = {
  status?: string;
  canonicalSessionId?: string;
  templateId?: string;
} | null;

type HostMeta = { name?: string; online?: boolean | null };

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
  /** Optional native module injection for deterministic testing / simulated Watch harness. */
  nativeModule?: NativeWatchVoice | null;
  /** Override Watch unreachable grace window for testing. */
  unreachableGraceMs?: number;
};

/**
 * Root-level iPhone <-> Apple Watch realtime voice bridge.
 *
 * Sits beside `CarPlayCompanionBridge` inside `AuthProvider` / `DeviceLinkProvider`,
 * sharing the same account boundary, buddy roster (`local-db:bots:get`), and
 * `MobileVoiceCallHost` / `device-link:voice:call` stack over Device-Link and Agent-Net.
 * Degrades cleanly to a no-op on Android and on older iOS binaries lacking `CindyWatchVoice`.
 */
export function WatchVoiceBridge({
  nativeModule,
  unreachableGraceMs,
}: WatchVoiceBridgeProps = {}) {
  const api = useChatClient();
  const link = useDeviceLink();
  const latestLink = useRef(link);
  latestLink.current = link;
  const presenceRefreshRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    presenceRefreshRef.current?.();
  }, [link.presenceVersion, link.lastPresenceSnapshot]);

  useEffect(() => {
    const watchNative = nativeModule !== undefined ? nativeModule : defaultNative;
    if (MOBILE_VISUAL_MOCK_ENABLED || !watchNative || !watchNative.supported) return;

    const prefKey = `cindy:watch:companion:v1:${api.realm}:${api.userId}`;
    const deviceHosts = new Map<string, HostMeta>();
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
    let negotiatedCodec: WatchAudioCodec = 'ima_adpcm';
    let watchWristState: WatchWristState = 'raised';
    let lastPublishedCallSig = '';
    let lastPublishedTranscriptSig = '';
    let releaseResolveHold: (() => void) | undefined;
    let endResolveWork: (() => void) | undefined;
    let resolveTimer: ReturnType<typeof setTimeout> | undefined;
    let unreachableTimer: ReturnType<typeof setTimeout> | undefined;
    const watchUnreachableGraceMs = unreachableGraceMs ?? 12_000;

    const clearUnreachableTimer = () => {
      if (unreachableTimer) {
        clearTimeout(unreachableTimer);
        unreachableTimer = undefined;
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
        return {
          id: actor.id,
          name: actor.name,
          monogram: companionMonogram(actor.name),
          ...(meta?.name ? { hostName: meta.name } : {}),
          hostOnline: meta?.online !== false,
        };
      });
      summaries.sort((a, b) => Number(b.hostOnline) - Number(a.hostOnline));
      return summaries;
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

    const publishSnapshot = (includeContext = true) => {
      if (!mounted) return;
      const call = buildCallSnapshot();
      const snapshot: PhoneToWatchEvent = {
        type: 'snapshot',
        protocolVersion: WATCH_VOICE_PROTOCOL_VERSION,
        revision: ++revision,
        phoneAccountReady: api.enabled,
        reason,
        companions: buildCompanions(),
        selectedCompanionId: selected?.id ?? '',
        call,
        capabilities: {
          watchAudioSupported: true,
          standaloneSupported: false,
          supportedCodecs: ['ima_adpcm', 'pcm16'],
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
        }
        return;
      }

      const currentCall = mobileVoiceCallStore.getState();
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

    const reachabilitySub = watchNative.addListener('reachability', handleReachability);
    const commandSub = watchNative.addListener('command', (raw) => {
      if (!mounted) return;
      const cmd = parseWatchToPhoneCommand(raw);
      if (!cmd) return;
      switch (cmd.type) {
        case 'hello': {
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
          return;
        }
        case 'sync_roster':
          void refreshRoster();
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
        case 'wrist_state':
          watchWristState = cmd.state;
          if (cmd.state === 'raised') {
            publishCallAndTranscript(true);
          }
          return;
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
        }
      })
      .catch(() => undefined);

    return () => {
      mounted = false;
      clearUnreachableTimer();
      presenceRefreshRef.current = null;
      unsubStore();
      reachabilitySub.remove();
      commandSub.remove();
      audioSub.remove();
      mobileVoiceCallStore.setWatchConnected(false);
      abortPending({ endOwnedCall: true });
      watchVoiceAudioBridge.bindTransport(null);
    };
  }, [api, nativeModule, unreachableGraceMs]);

  return null;
}
