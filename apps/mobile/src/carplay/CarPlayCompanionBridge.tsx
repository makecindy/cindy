import { useEffect, useRef } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { randomUUID } from 'expo-crypto';
import { MOBILE_VISUAL_MOCK_ENABLED } from '@/config/env';
import { useChatClient } from '@/chat/useChatServer';
import type { ChatActor } from '@/chat/chatServerClient';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { beginBackgroundWork } from '@/notifications/backgroundWork';
import { isMobileVoiceCallAudioSupported } from '@/session/mobileRealtimeAudio';
import type {
  MobileVoiceCallErrorCode,
  MobileVoiceCallPhase,
  MobileVoiceCallSnapshot,
} from '@/voice-call/MobileVoiceCallController';
import { mobileVoiceCallStore } from '@/voice-call/mobileVoiceCallStore';
import {
  native,
  type CarPlayCompanionRow,
  type CarPlayTranscriptEntry,
  type CarPlayTranscriptPayload,
  type Connection,
} from './native';
import { selectCarPlayCompanion } from './companion';
import {
  buildCarPlayCompanionRow,
  companionMonogram,
  resolveCarPlayCompanionAvatars,
  type CarPlayHostMeta,
} from './avatar';

let preferenceWrite: Promise<unknown> = Promise.resolve();

type CarPlayVoiceState = 'ready' | 'listening' | 'processing' | 'speaking' | 'unavailable';

const MAX_CARPLAY_TRANSCRIPT_ITEMS = 24;

function formatCarPlayClock(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return '';
  const d = new Date(timestampMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function buildCarPlayTranscriptPayload(
  snapshot: MobileVoiceCallSnapshot,
  isLive: boolean,
): CarPlayTranscriptPayload {
  if (!isLive) {
    return { liveDraft: '', items: [] };
  }
  const turns = snapshot.callRecord?.turns ?? [];
  const handoffs = new Map(
    (snapshot.callRecord?.handoffs ?? []).map((handoff) => [handoff.inputId, handoff]),
  );
  const chronological: CarPlayTranscriptEntry[] = [];

  for (const turn of turns) {
    const handoff = handoffs.get(turn.id);
    handoffs.delete(turn.id);
    const text = (turn.text.trim() || handoff?.text.trim() || '').trim();
    if (!text && !handoff) continue;
    chronological.push({
      id: turn.id,
      kind: turn.role,
      text: text || handoff?.text.trim() || '',
      ...(handoff ? { handoffState: handoff.state } : {}),
      ...(turn.failed && turn.role === 'user' && !handoff ? { failed: '1' as const } : {}),
      time: formatCarPlayClock(turn.at),
    });
  }

  for (const handoff of handoffs.values()) {
    const text = handoff.text.trim();
    if (!text) continue;
    chronological.push({
      id: handoff.id,
      kind: 'task',
      text,
      handoffState: handoff.state,
    });
  }

  // Newest-first so CarPlay's CPInformationTemplate live captions pin the latest turns at the top.
  const items = chronological.slice(-MAX_CARPLAY_TRANSCRIPT_ITEMS).reverse();
  return {
    liveDraft: snapshot.transcript.trim(),
    items,
  };
}

type RemoteBotProfile = {
  status?: string;
  canonicalSessionId?: string;
  templateId?: string;
} | null;

function isLiveCallPhase(phase: MobileVoiceCallPhase): boolean {
  return (
    phase === 'connecting' ||
    phase === 'microphone' ||
    phase === 'listening' ||
    phase === 'thinking' ||
    phase === 'preparing' ||
    phase === 'speaking'
  );
}

function mapCallPhase(phase: MobileVoiceCallPhase): CarPlayVoiceState {
  switch (phase) {
    case 'listening':
      return 'listening';
    case 'speaking':
      return 'speaking';
    case 'connecting':
    case 'microphone':
    case 'thinking':
    case 'preparing':
      return 'processing';
    default:
      return 'ready';
  }
}

function mapCallError(code: MobileVoiceCallErrorCode | null): string {
  switch (code) {
    case 'permission':
      return 'microphone';
    case 'host_offline':
      return 'offline';
    case 'model_unavailable':
      return 'configureVoice';
    case 'unsupported_host':
      return 'upgradeHost';
    case 'busy':
      return 'busy';
    case 'connection':
      return 'connectionFailed';
    case 'unsupported_native':
    case 'microphone':
    case 'invalid_companion':
    default:
      return 'voiceFailed';
  }
}

function classifyResolveError(error: unknown): string {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : '';
  const msg = error instanceof Error ? error.message : String(error ?? '');
  if (msg.includes('CARPLAY_MICROPHONE')) return 'microphone';
  if (
    msg.includes('CARPLAY_OFFLINE') ||
    code === 'DEVICE_OFFLINE' ||
    code === 'REMOTE_DISABLED' ||
    code === 'ACCESS_REVOKED' ||
    msg.includes('DEVICE_OFFLINE') ||
    msg.includes('REMOTE_DISABLED') ||
    msg.includes('ACCESS_REVOKED')
  ) {
    return 'offline';
  }
  if (
    code === 'CHANNEL_NOT_ALLOWED' ||
    /CHANNEL_NOT_ALLOWED|not.allowed|not.supported|unknown.channel/i.test(msg)
  ) {
    return 'upgradeHost';
  }
  return 'voiceFailed';
}

/**
 * A companion voice surface inside the existing account/connection tree, independent of phone
 * routes, backed by the shared MobileVoiceCallHost / `device-link:voice:call` realtime call stack.
 */
export function CarPlayCompanionBridge() {
  const api = useChatClient();
  const link = useDeviceLink();
  const latest = useRef(link);
  latest.current = link;
  const presenceRefreshRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    presenceRefreshRef.current?.();
  }, [link.presenceVersion, link.lastPresenceSnapshot]);

  useEffect(() => {
    if (MOBILE_VISUAL_MOCK_ENABLED || !native?.enabled) return;
    const car = native;
    const scope = `carplay:${api.owner}:${randomUUID()}`;
    const key = `cindy:carplay:companion:v1:${api.realm}:${api.userId}`;
    const avatarCacheOwner = JSON.stringify([api.realm, api.userId]);
    const cachedAvatarUris = new Map<string, string>();
    const deviceHosts = new Map<string, CarPlayHostMeta>();
    let mounted = true;
    let connected = false;
    let foreground = false;
    let needsRosterRefresh = true;
    let generation = 0;
    let rosterGeneration = 0;
    let avatarGeneration = 0;
    let actors: ChatActor[] = [];
    let selected: ChatActor | null = null;
    let cindyIds: string[] = [];
    let reason = api.enabled ? 'connecting' : 'signIn';
    let resolving = false;
    let ownsActiveCall = false;
    let pendingLaunchAutoConnect = false;
    let hasAutoConnectedInSession = false;
    let userEndedInSession = false;
    let lastPublishedState: CarPlayVoiceState | null = null;
    let lastPublishedMuted: boolean | null = null;
    let lastPublishedSelectedId = '';
    let lastPublishedHadSynthetic = false;
    let lastTranscriptCallRecord: MobileVoiceCallSnapshot['callRecord'] | undefined;
    let lastTranscriptDraft: string | undefined;
    let lastTranscriptLive: boolean | undefined;
    let lastPublishedTranscriptSig: string | null = null;
    let releaseResolveConnection: (() => void) | undefined;
    let releaseRoster: (() => void) | undefined;
    let endWork: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const ownerCurrent = () => mounted && api.current();
    const isConnected = () => ownerCurrent() && connected;

    const hostMetaForDevice = (deviceId: string | null): CarPlayHostMeta | undefined => {
      if (!deviceId) return undefined;
      const stored = deviceHosts.get(deviceId);
      const snap = latest.current.lastPresenceSnapshot;
      const snapName =
        snap?.deviceId === deviceId
          ? (snap.deviceName || snap.selfName || '').trim()
          : '';
      const liveAvailability = latest.current.getPresenceAvailability?.(deviceId);
      const name = snapName || stored?.name || '';
      const online =
        typeof liveAvailability === 'boolean'
          ? liveAvailability
          : stored?.online ?? (snap?.deviceId === deviceId ? snap.online && snap.remoteControlEnabled !== false : null);
      if (!name && typeof online !== 'boolean') return undefined;
      return {
        ...(name ? { name } : {}),
        ...(typeof online === 'boolean' ? { online } : {}),
      };
    };

    const resolveDisplayCompanions = (): {
      rows: CarPlayCompanionRow[];
      selectedId: string;
    } => {
      const rows = actors.map((actor) =>
        buildCarPlayCompanionRow(
          actor,
          cindyIds,
          cachedAvatarUris,
          api.userId,
          hostMetaForDevice(actor.homeDeviceId),
        ),
      );
      const call = mobileVoiceCallStore.getState();
      const liveTarget =
        call.target && isLiveCallPhase(call.snapshot.phase) ? call.target : null;
      if (!liveTarget) {
        return { rows, selectedId: selected?.id ?? '' };
      }
      const matched =
        actors.find(
          (actor) =>
            actor.externalId === liveTarget.botId &&
            (!actor.homeDeviceId || actor.homeDeviceId === liveTarget.deviceId),
        ) ?? actors.find((actor) => actor.externalId === liveTarget.botId);
      if (matched) {
        return { rows, selectedId: matched.id };
      }
      const syntheticId = `call:${liveTarget.deviceId}:${liveTarget.botId}`;
      const displayName = liveTarget.botName.trim() || 'Cindy';
      const hostName = (liveTarget.deviceName || hostMetaForDevice(liveTarget.deviceId)?.name || '').trim();
      const syntheticRow: CarPlayCompanionRow = {
        id: syntheticId,
        name: displayName,
        avatarText: companionMonogram(displayName),
        ...(hostName ? { hostName } : {}),
        hostOnline: '1',
      };
      return { rows: [syntheticRow, ...rows], selectedId: syntheticId };
    };

    const deriveMuted = (): boolean => {
      const call = mobileVoiceCallStore.getState();
      return Boolean(call.target && isLiveCallPhase(call.snapshot.phase) && call.snapshot.muted);
    };

    const publishTranscriptIfChanged = (force = false) => {
      if (!mounted || !car.setTranscript) return;
      const call = mobileVoiceCallStore.getState();
      const live = Boolean(call.target && isLiveCallPhase(call.snapshot.phase));
      if (
        !force &&
        live === lastTranscriptLive &&
        call.snapshot.callRecord === lastTranscriptCallRecord &&
        call.snapshot.transcript === lastTranscriptDraft
      ) {
        return;
      }
      lastTranscriptLive = live;
      lastTranscriptCallRecord = call.snapshot.callRecord;
      lastTranscriptDraft = call.snapshot.transcript;
      const payload = buildCarPlayTranscriptPayload(call.snapshot, live);
      const sig = JSON.stringify(payload);
      if (!force && sig === lastPublishedTranscriptSig) return;
      lastPublishedTranscriptSig = sig;
      void car.setTranscript(scope, payload).catch(() => undefined);
    };

    const deriveState = (): CarPlayVoiceState => {
      if (!isConnected()) return 'unavailable';
      const call = mobileVoiceCallStore.getState();
      if (call.target && isLiveCallPhase(call.snapshot.phase)) {
        return mapCallPhase(call.snapshot.phase);
      }
      if (!selected || reason !== 'ready') return 'unavailable';
      if (resolving || ownsActiveCall) return 'processing';
      return 'ready';
    };

    const publish = () => {
      if (!mounted) return;
      const nextState = deriveState();
      const nextMuted = deriveMuted();
      const display = resolveDisplayCompanions();
      lastPublishedState = nextState;
      lastPublishedMuted = nextMuted;
      lastPublishedSelectedId = display.selectedId;
      lastPublishedHadSynthetic = display.selectedId.startsWith('call:');
      void car
        .configure(scope, display.rows, display.selectedId, reason)
        .catch(() => undefined);
      void car.setMuted?.(scope, nextMuted)?.catch(() => undefined);
      publishTranscriptIfChanged(true);
      void car.update(scope, nextState).catch(() => undefined);
    };

    presenceRefreshRef.current = () => {
      if (!isConnected() || actors.length === 0) return;
      const snap = latest.current.lastPresenceSnapshot;
      if (snap?.deviceId) {
        const snapName = (snap.deviceName || snap.selfName || '').trim();
        const prev = deviceHosts.get(snap.deviceId);
        deviceHosts.set(snap.deviceId, {
          name: snapName || prev?.name,
          online: snap.online && snap.remoteControlEnabled !== false,
        });
      }
      publish();
    };

    const syncAvatars = () => {
      if (!api.userId || actors.length === 0 || !isConnected()) return;
      const run = ++avatarGeneration;
      void resolveCarPlayCompanionAvatars({
        owner: avatarCacheOwner,
        userId: api.userId,
        actors,
        selectedId: resolveDisplayCompanions().selectedId || (selected?.id ?? null),
        cindyIds,
        cachedUris: cachedAvatarUris,
        isCurrent: () => isConnected() && run === avatarGeneration,
        onUpdate: publish,
      }).catch(() => undefined);
    };

    const publishStateOnly = () => {
      if (!mounted) return;
      const display = resolveDisplayCompanions();
      if (
        display.selectedId !== lastPublishedSelectedId ||
        display.selectedId.startsWith('call:') !== lastPublishedHadSynthetic
      ) {
        publish();
        return;
      }
      const nextState = deriveState();
      const nextMuted = deriveMuted();
      if (nextMuted !== lastPublishedMuted) {
        lastPublishedMuted = nextMuted;
        void car.setMuted?.(scope, nextMuted)?.catch(() => undefined);
      }
      publishTranscriptIfChanged(false);
      if (nextState !== lastPublishedState) {
        lastPublishedState = nextState;
        void car.update(scope, nextState).catch(() => undefined);
      }
    };

    const releaseStartup = () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      endWork?.();
      endWork = undefined;
      releaseResolveConnection?.();
      releaseResolveConnection = undefined;
    };

    const abort = (options?: { endAnyLiveCall?: boolean }) => {
      ++generation;
      ++rosterGeneration;
      resolving = false;
      pendingLaunchAutoConnect = false;
      releaseStartup();
      releaseRoster?.();
      const call = mobileVoiceCallStore.getState();
      const shouldEnd =
        (ownsActiveCall && call.target?.origin === 'carplay') ||
        Boolean(options?.endAnyLiveCall && call.target && isLiveCallPhase(call.snapshot.phase));
      ownsActiveCall = false;
      if (shouldEnd) {
        mobileVoiceCallStore.endCall();
      }
    };

    const unavailable = (next: string) => {
      reason = next;
      publish();
    };

    const unsubscribeCall = mobileVoiceCallStore.subscribe(() => {
      if (!mounted) return;
      const call = mobileVoiceCallStore.getState();
      if (ownsActiveCall) {
        if (call.snapshot.phase === 'listening' || call.snapshot.phase === 'speaking') {
          releaseStartup();
        } else if (call.snapshot.phase === 'error' && call.target?.origin === 'carplay') {
          const nextReason = mapCallError(call.snapshot.error);
          ownsActiveCall = false;
          releaseStartup();
          unavailable(nextReason);
          queueMicrotask(() => {
            const latestCall = mobileVoiceCallStore.getState();
            if (
              latestCall.target?.origin === 'carplay' &&
              latestCall.snapshot.phase === 'error'
            ) {
              mobileVoiceCallStore.endCall();
            }
          });
          return;
        } else if (
          call.target?.origin !== 'carplay' ||
          call.snapshot.phase === 'idle' ||
          call.snapshot.phase === 'paused'
        ) {
          ownsActiveCall = false;
          releaseStartup();
        }
      }
      publishStateOnly();
    });

    const start = async () => {
      if (!isConnected() || !selected || reason !== 'ready' || resolving) return;
      const existing = mobileVoiceCallStore.getState();
      if (existing.target) return;
      if (!isMobileVoiceCallAudioSupported()) {
        unavailable('voiceFailed');
        return;
      }

      const run = ++generation;
      const valid = () => isConnected() && generation === run;
      const check = () => {
        if (!valid()) throw new Error('CARPLAY_CANCELLED');
      };
      const actorId = selected.id;
      resolving = true;
      publish();
      releaseResolveConnection = latest.current.holdBackgroundConnection?.();

      try {
        const grant = await beginBackgroundWork(25_000);
        if (!valid()) {
          grant.end();
          return;
        }
        endWork = grant.end;
        timer = setTimeout(() => {
          if (valid()) {
            abort();
            unavailable('connectionFailed');
          }
        }, grant.budgetMs);

        if (!(await car.microphoneGranted())) throw new Error('CARPLAY_MICROPHONE');
        check();

        const actor = (await api.client.actors()).find(
          (item) => item.id === actorId && item.kind === 'bot',
        );
        check();
        if (!actor?.homeDeviceId) throw new Error('CARPLAY_OFFLINE');
        const deviceId = actor.homeDeviceId;

        const profile = await latest.current.invoke<RemoteBotProfile>(
          deviceId,
          'local-db:bots:get',
          [actor.externalId],
          {
            preSend: check,
            background: true,
            noResultCache: true,
          },
        );
        check();
        if (!profile || profile.status !== 'active' || !profile.canonicalSessionId) {
          throw new Error('CARPLAY_INVALID_COMPANION');
        }
        const currentCall = mobileVoiceCallStore.getState();
        if (currentCall.target) {
          resolving = false;
          releaseStartup();
          if (isLiveCallPhase(currentCall.snapshot.phase)) {
            publish();
          } else {
            unavailable('busy');
          }
          return;
        }

        // Release the bridge's lookup hold right as MobileVoiceCallHost takes over
        // the call-lifetime background hold.
        const releaseLookupHold = releaseResolveConnection;
        releaseResolveConnection = undefined;
        resolving = false;
        ownsActiveCall = true;
        const started = mobileVoiceCallStore.startCall({
          deviceId,
          deviceName: hostMetaForDevice(deviceId)?.name ?? '',
          botId: actor.externalId,
          botName: actor.name,
          sessionId: profile.canonicalSessionId,
          origin: 'carplay',
        });
        releaseLookupHold?.();
        if (!started) {
          ownsActiveCall = false;
          throw new Error('CARPLAY_HOST_UNAVAILABLE');
        }
        publishStateOnly();
      } catch (error) {
        if (!valid()) return;
        abort();
        unavailable(classifyResolveError(error));
      }
    };

    const refresh = async (options?: { silent?: boolean }) => {
      const activeCall = mobileVoiceCallStore.getState();
      const hasLiveCall = Boolean(
        activeCall.target && isLiveCallPhase(activeCall.snapshot.phase),
      );
      const silent = Boolean(options?.silent && hasLiveCall);
      if (
        !isConnected() ||
        !api.enabled ||
        resolving ||
        ownsActiveCall ||
        (hasLiveCall && !silent)
      ) {
        publish();
        return;
      }
      const run = ++rosterGeneration;
      releaseRoster?.();
      if (!silent) {
        unavailable('connecting');
      }
      const valid = () => isConnected() && run === rosterGeneration;
      const releaseConnection = latest.current.holdBackgroundConnection?.();
      let endGrant: (() => void) | undefined;
      let expiry: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      const release = () => {
        if (!finished) {
          finished = true;
          if (expiry) clearTimeout(expiry);
          releaseConnection?.();
          endGrant?.();
          if (releaseRoster === release) releaseRoster = undefined;
        }
      };
      releaseRoster = release;
      try {
        const grant = await beginBackgroundWork(20_000);
        if (finished || !valid()) {
          grant.end();
          return;
        }
        endGrant = grant.end;
        expiry = setTimeout(() => {
          if (valid()) {
            ++rosterGeneration;
            if (!silent) unavailable('connectionFailed');
          }
          release();
        }, grant.budgetMs);
        const saved = await AsyncStorage.getItem(key);
        if (!valid()) return;
        const [rawActors, deviceListResult] = await Promise.all([
          api.client.actors(),
          latest.current.readDeviceList?.().catch(() => null) ?? Promise.resolve(null),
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
        const next = rawActors.filter(
          (actor) => actor.kind === 'bot' && actor.externalId,
        );
        if (!valid()) return;
        let nextCindyIds = cindyIds;
        if (!next.some((actor) => actor.id === saved)) {
          nextCindyIds = await api.client.cindyCompanionIds(next, cindyIds, valid);
          if (nextCindyIds.length === 0) {
            // Bucket-only cloud profiles hide the preset. Ask the owning computer
            // for metadata only when the cloud cannot identify a default Cindy.
            for (const actor of next) {
              if (!valid()) break;
              if (!actor.homeDeviceId) continue;
              try {
                const profile = await latest.current.invoke<RemoteBotProfile>(
                  actor.homeDeviceId, 'local-db:bots:get', [actor.externalId],
                  { preSend: () => { if (!valid()) throw new Error('CARPLAY_CANCELLED'); }, background: true, noResultCache: true },
                );
                if (profile?.status === 'active' && profile.templateId === 'cindy') {
                  nextCindyIds = [actor.externalId];
                  break;
                }
              } catch { /* An offline companion cannot identify the default. */ }
            }
          }
        }
        if (!valid()) return;
        actors = next;
        cindyIds = nextCindyIds;
        selected = selectCarPlayCompanion(actors, saved, cindyIds);
        reason = selected ? 'ready' : 'noCompanions';
      } catch {
        if (valid() && !silent) reason = 'connectionFailed';
      } finally {
        release();
        if (valid()) {
          needsRosterRefresh = false;
          const latestCall = mobileVoiceCallStore.getState();
          const stillLive = Boolean(
            latestCall.target && isLiveCallPhase(latestCall.snapshot.phase),
          );
          const shouldAutoStart =
            pendingLaunchAutoConnect &&
            !hasAutoConnectedInSession &&
            !userEndedInSession &&
            selected &&
            reason === 'ready' &&
            !resolving &&
            !ownsActiveCall &&
            !stillLive &&
            !latestCall.target &&
            isMobileVoiceCallAudioSupported();
          pendingLaunchAutoConnect = false;
          if (shouldAutoStart) {
            hasAutoConnectedInSession = true;
            syncAvatars();
            void start();
          } else {
            publish();
            syncAvatars();
          }
        }
      }
    };

    const commands = car.addListener('command', (event) => {
      if (event.scope !== scope || !isConnected()) return;
      if (event.action === 'refresh') {
        abort();
        void refresh();
        return;
      }
      if (event.action.startsWith('select:')) {
        const actor = actors.find((item) => item.id === event.action.slice(7));
        if (!actor) return;
        const activeCall = mobileVoiceCallStore.getState();
        const hasLiveCall = Boolean(
          activeCall.target && isLiveCallPhase(activeCall.snapshot.phase),
        );
        const wasInCall = ownsActiveCall || resolving || hasLiveCall;
        const activeSelectedId = resolveDisplayCompanions().selectedId;
        if (actor.id === activeSelectedId && wasInCall) {
          return;
        }
        ++rosterGeneration;
        userEndedInSession = false;
        abort({ endAnyLiveCall: true });
        selected = actor;
        reason = 'ready';
        preferenceWrite = preferenceWrite
          .catch(() => undefined)
          .then(() => AsyncStorage.setItem(key, actor.id));
        void preferenceWrite.catch(() => {
          if (isConnected() && selected?.id === actor.id && !ownsActiveCall && !resolving) {
            unavailable('saveFailed');
          }
        });
        if (
          wasInCall &&
          isMobileVoiceCallAudioSupported() &&
          !mobileVoiceCallStore.getState().target
        ) {
          hasAutoConnectedInSession = true;
          syncAvatars();
          void start();
        } else {
          publish();
          syncAvatars();
        }
        return;
      }
      if (event.action === 'start') {
        userEndedInSession = false;
        hasAutoConnectedInSession = true;
        void start();
        return;
      }
      if (event.action === 'toggleMute') {
        const call = mobileVoiceCallStore.getState();
        if (call.target && isLiveCallPhase(call.snapshot.phase)) {
          mobileVoiceCallStore.toggleMute();
        }
        return;
      }
      if (event.action === 'cancel') {
        userEndedInSession = true;
        hasAutoConnectedInSession = true;
        abort({ endAnyLiveCall: true });
        publish();
      }
    });

    let connectionRevision = 0;
    const connectionChanged = (connection: Connection) => {
      const wasConnected = connected;
      const wasForeground = foreground;
      connected = connection.connected;
      foreground = connection.connected && connection.active;
      mobileVoiceCallStore.setCarPlayConnected(connected);

      if (!connected) {
        needsRosterRefresh = true;
        ++rosterGeneration;
        ++avatarGeneration;
        userEndedInSession = false;
        hasAutoConnectedInSession = false;
        abort();
        publish();
        return;
      }

      const call = mobileVoiceCallStore.getState();
      const hasLiveCall = Boolean(call.target && isLiveCallPhase(call.snapshot.phase));

      if (!foreground) {
        if (!resolving && !ownsActiveCall && !hasLiveCall) {
          // A previous connection may have left rows to display, but an interrupted
          // lookup still needs to be restarted the next time the car scene is visible.
          if (releaseRoster) needsRosterRefresh = true;
          ++rosterGeneration;
          ++avatarGeneration;
          releaseRoster?.();
        }
        publishStateOnly();
        return;
      }

      if (
        !wasConnected ||
        (!wasForeground && (needsRosterRefresh || actors.length === 0) && !resolving && !ownsActiveCall)
      ) {
        if (!hasAutoConnectedInSession && !userEndedInSession && !hasLiveCall) {
          pendingLaunchAutoConnect = true;
        }
        void refresh({ silent: hasLiveCall });
      } else if (!wasForeground) {
        if (
          !hasLiveCall &&
          !resolving &&
          !ownsActiveCall &&
          !hasAutoConnectedInSession &&
          !userEndedInSession &&
          selected &&
          reason === 'ready' &&
          isMobileVoiceCallAudioSupported()
        ) {
          hasAutoConnectedInSession = true;
          void start();
        } else {
          publish();
        }
      }
    };
    const connection = car.addListener('connection', (value) => {
      // Accept unscoped events from older CarPlay binaries.
      if (value.scope !== undefined && value.scope !== scope) return;
      ++connectionRevision;
      connectionChanged(value);
    });

    void car
      .attach(scope)
      .then(async () => {
        if (!mounted) return;
        await car.markReady();
        const revision = connectionRevision;
        const value = await car.getConnection();
        if (mounted && revision === connectionRevision) connectionChanged(value);
        publish();
      })
      .catch(() => undefined);

    return () => {
      mounted = false;
      connected = false;
      foreground = false;
      mobileVoiceCallStore.setCarPlayConnected(false);
      presenceRefreshRef.current = null;
      ++rosterGeneration;
      ++avatarGeneration;
      unsubscribeCall();
      abort();
      commands.remove();
      connection.remove();
      void car.detach(scope).catch(() => undefined);
    };
  }, [api]);

  return null;
}
