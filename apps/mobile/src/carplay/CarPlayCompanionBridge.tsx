import { useEffect, useRef } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { randomUUID } from 'expo-crypto';
import { MOBILE_VISUAL_MOCK_ENABLED } from '@/config/env';
import { useChatClient } from '@/chat/useChatServer';
import type { ChatActor } from '@/chat/chatServerClient';
import { startFocusedTopicSubscription } from '@/device-link/focusedTopicSubscription';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { beginBackgroundWork } from '@/notifications/backgroundWork';
import { isMobileVoiceCallAudioSupported } from '@/session/mobileRealtimeAudio';
import type {
  MobileVoiceCallErrorCode,
  MobileVoiceCallPhase,
} from '@/voice-call/MobileVoiceCallController';
import { mobileVoiceCallStore } from '@/voice-call/mobileVoiceCallStore';
import {
  native,
  type CarPlayCompanionRow,
  type Connection,
} from './native';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { PendingInteraction, RemoteMessage } from '@/session/types';
import { canUseCarPlayRow, carPlayConclusion, carPlayTargets, type CarPlayTarget } from './recent';
import { useCarPlayEnabled } from './useCarPlayEnabled';
import { selectCarPlayCompanion } from './companion';
import {
  buildCarPlayCompanionRow,
  companionMonogram,
  resolveCarPlayCompanionAvatars,
  type CarPlayHostMeta,
} from './avatar';

let preferenceWrite: Promise<unknown> = Promise.resolve();

type CarPlayVoiceState = 'ready' | 'listening' | 'processing' | 'speaking' | 'unavailable';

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

export function CarPlayCompanionBridge() {
  const enabled = useCarPlayEnabled();
  const api = useChatClient();
  const link = useDeviceLink();
  const latest = useRef(link);
  latest.current = link;
  const presenceRefreshRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    presenceRefreshRef.current?.();
  }, [link.presenceVersion, link.lastPresenceSnapshot]);

  useEffect(() => {
    if (MOBILE_VISUAL_MOCK_ENABLED || !enabled || !native) return;
    const car = native;
    const scope = `carplay:${api.owner}:${randomUUID()}`;
    const key = `cindy:carplay:companion:v1:${api.realm}:${api.userId}`;
    const avatarCacheOwner = JSON.stringify([api.realm, api.userId]);
    const cachedAvatarUris = new Map<string, string>();
    const deviceHosts = new Map<string, CarPlayHostMeta>();
    let mounted = true;
    let connected = false;
    let foreground = false;
    let generation = 0;
    let rosterGeneration = 0;
    let avatarGeneration = 0;
    let actors: ChatActor[] = [];
    let selected: ChatActor | null = null;
    let cindyIds: string[] = [];
    let saved: string | null = null;
    let reason = api.enabled ? 'connecting' : 'signIn';
    let baseReason = reason;
    let busyFromLocalCall = false;
    let resolving = false;
    let ownsActiveCall = false;
    let reading: CarPlayTarget | null = null;
    let readPhase: 'speaking' | 'processing' = 'processing';
    let recentSignature = '';
    let rowIDs = new Map<string, string>();
    let nextID = 0;
    let lastPublishedState: CarPlayVoiceState | null = null;
    let lastPublishedMuted: boolean | null = null;
    let lastPublishedSelectedId = '';
    let lastPublishedHadSynthetic = false;
    let releaseSceneConnection: (() => void) | undefined;
    const activitySubscriptions = new Map<string, () => void>();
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
      const syntheticId = !liveTarget.botId ? 'call:session' : `call:${liveTarget.deviceId}:${liveTarget.botId}`;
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

    const blocked = (deviceId: string, sessionId: string) =>
      remoteSessionStore.getSessionLiveActivity(sessionId, deviceId)?.phase === 'needs-interaction' ||
      remoteSessionStore.getPendingInteractions(sessionId, deviceId).length > 0 ||
      mobileVoiceCallStore.isQuestionPending(deviceId, sessionId);

    const recentTargets = () => {
      if (!isConnected() || !foreground || !api.enabled) return [];
      const home = remoteSessionStore.getHomeSessions();
      const nextIDs = new Map<string, string>();
      const targets = carPlayTargets(
        home.length ? home : remoteSessionStore.getVisibleSessions(),
        (deviceId, sessionId) => {
          const key = JSON.stringify([deviceId, sessionId]);
          const token = rowIDs.get(key) ?? nextIDs.get(key) ?? String(++nextID);
          nextIDs.set(key, token);
          return token;
        },
        blocked,
        (deviceId, sessionId) => remoteSessionStore.isSessionRunning(sessionId, deviceId),
        (deviceId) => hostMetaForDevice(deviceId)?.online === false,
      );
      rowIDs = nextIDs;
      return targets;
    };

    const syncActivity = (devices: Set<string>) => {
      for (const [id, stop] of activitySubscriptions) {
        if (devices.has(id)) continue;
        activitySubscriptions.delete(id);
        stop();
      }
      for (const deviceId of devices) {
        if (activitySubscriptions.has(deviceId)) continue;
        const { subscribe, unsubscribe } = latest.current;
        activitySubscriptions.set(deviceId, startFocusedTopicSubscription({
          deviceId, owner: scope, topic: 'sessions', unsubscribe,
          subscribe: (owner, id, topics) => subscribe(owner, id, topics, { backgroundSessions: true }),
        }));
      }
    };

    const publishRecent = () => {
      if (!mounted) return;
      const targets = recentTargets();
      const devices = new Set(targets.map(target => target.deviceId));
      if (isConnected() && foreground && api.enabled) {
        if (selected?.homeDeviceId) devices.add(selected.homeDeviceId);
        const call = mobileVoiceCallStore.getState().target;
        if (call?.origin === 'carplay') devices.add(call.deviceId);
      }
      syncActivity(devices);
      if (!car.setRecent) return;
      const rows = targets.map(({ row }) => row);
      const sig = rows.length ? JSON.stringify(rows) : '[]';
      if (sig === recentSignature) return;
      recentSignature = sig;
      void car.setRecent(scope, rows).catch(() => { recentSignature = ''; });
    };

    const deriveState = (): CarPlayVoiceState => {
      if (!isConnected()) return 'unavailable';
      const call = mobileVoiceCallStore.getState();
      if (call.target && isLiveCallPhase(call.snapshot.phase)) {
        return mapCallPhase(call.snapshot.phase);
      }
      if (reading) return readPhase;
      if (resolving || ownsActiveCall) return 'processing';
      if (!selected || reason !== 'ready') return 'unavailable';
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
      publishRecent();
      void car.update(scope, nextState).catch(() => undefined);
    };

    presenceRefreshRef.current = () => {
      if (!isConnected() || !foreground) return;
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
    };

    const abort = (options?: { endAnyLiveCall?: boolean }) => {
      ++generation;
      ++rosterGeneration;
      resolving = false;
      reading = null;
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

    const unavailable = (next: string, fromLocalCall = false) => {
      busyFromLocalCall = fromLocalCall;
      reason = next;
      publish();
    };

    const unsubscribeCall = mobileVoiceCallStore.subscribe(() => {
      if (!mounted) return;
      const call = mobileVoiceCallStore.getState();
      if (reading && call.target) {
        abort();
        void car.stopReading?.(scope).catch(() => undefined);
      }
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
      if (busyFromLocalCall && (!call.target || isLiveCallPhase(call.snapshot.phase))) {
        busyFromLocalCall = false;
        if (reason === 'busy') reason = baseReason;
        publish();
        return;
      }
      publishStateOnly();
    });

    const syncPending = async (deviceId: string, sessionId: string, valid: () => boolean) => {
      let empty = false;
      const applied = await remoteSessionStore.syncPendingInteractions(
        sessionId,
        deviceId,
        async () => {
          const list = await latest.current.invoke<PendingInteraction[]>(
            deviceId, 'maker:get-pending-interactions', [sessionId], {
              preSend: () => { if (!valid()) throw new Error('CARPLAY_CANCELLED'); },
              background: true,
              noResultCache: true,
            },
          );
          empty = Array.isArray(list) && list.length === 0;
          return list;
        },
        valid,
      );
      return applied && empty;
    };

    const refreshBlocked = (id?: string) => {
      if (resolving || reading || mobileVoiceCallStore.getState().target) return;
      const run = generation;
      const valid = () => isConnected() && foreground && generation === run;
      for (const target of recentTargets()) {
        if (target.row.status !== 'phoneOnly' || (id !== undefined && id !== target.row.id)) continue;
        if (!remoteSessionStore.getPendingInteractions(target.sessionId, target.deviceId).length) continue;
        void syncPending(target.deviceId, target.sessionId, valid).then(() => {
          if (valid()) publishRecent();
        }).catch(() => undefined);
      }
    };

    const start = async (target?: CarPlayTarget, read = false) => {
      if (!isConnected() || !foreground || !api.enabled || resolving || reading) return;
      const existingCall = mobileVoiceCallStore.getState();
      if (busyFromLocalCall && !existingCall.target) {
        busyFromLocalCall = false;
        if (reason === 'busy') reason = baseReason;
      }
      if (!target && (!selected || reason !== 'ready')) return;
      if (existingCall.target) {
        if (read) void car.stopReading?.(scope).catch(() => undefined);
        if (isLiveCallPhase(existingCall.snapshot.phase)) {
          publish();
        } else {
          unavailable('busy', true);
        }
        return;
      }
      if (!read && !isMobileVoiceCallAudioSupported()) {
        unavailable('voiceFailed');
        return;
      }

      const run = ++generation;
      const valid = () => isConnected() && foreground && generation === run;
      const check = () => {
        if (!valid()) throw new Error('CARPLAY_CANCELLED');
      };
      const actorId = selected?.id;
      if (target) reason = baseReason;
      if (read && target) {
        reading = target;
        readPhase = 'processing';
      }
      resolving = true;
      publish();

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

        if (!read && !(await car.microphoneGranted())) throw new Error('CARPLAY_MICROPHONE');
        check();
        let deviceId = target?.deviceId;
        let sessionId = target?.sessionId;
        let botId: string | undefined;
        let botName = target?.row.title;
        const options = { preSend: check, background: true, noResultCache: true };
        if (!target) {
          const actor = (await api.client.actors()).find(
            (item) => item.id === actorId && item.kind === 'bot',
          );
          check();
          if (!actor?.homeDeviceId) throw new Error('CARPLAY_OFFLINE');
          deviceId = actor.homeDeviceId;
          botId = actor.externalId;
          botName = actor.name;
          const profile = await latest.current.invoke<RemoteBotProfile>(
            deviceId, 'local-db:bots:get', [botId], options,
          );
          check();
          if (profile?.status !== 'active') throw new Error('CARPLAY_INVALID_COMPANION');
          sessionId = profile.canonicalSessionId;
        }
        if (!deviceId || !sessionId || !botName) throw new Error('CARPLAY_INVALID_SESSION');
        const messages = read ? await latest.current.invoke<RemoteMessage[]>(
          deviceId, 'local-db:messages:list', [sessionId, { limit: 8 }], options,
        ) : [];
        check();
        const clear = await syncPending(deviceId, sessionId, valid);
        check();
        if (!clear || blocked(deviceId, sessionId)) {
          abort();
          unavailable('phoneOnly');
          return;
        }
        if (target) {
          const fresh = recentTargets().find(({ row }) => row.id === target.row.id);
          if (!fresh || !canUseCarPlayRow(fresh.row, read)) {
            abort();
            unavailable('unavailableTask');
            return;
          }
          if (read) {
            const text = Array.isArray(messages) && carPlayConclusion(messages);
            if (!text || !car.speak || mobileVoiceCallStore.getState().target) {
              abort();
              unavailable('noResult');
              return;
            }
            releaseStartup();
            resolving = false;
            readPhase = 'speaking';
            timer = setTimeout(() => {
              if (valid()) {
                abort();
                unavailable('voiceFailed');
              }
            }, 45_000);
            const accepted = await car.speak(scope, target.row.id, text);
            if (!accepted && valid()) {
              abort();
              unavailable('voiceFailed');
            }
            return;
          }
        }
        const currentCall = mobileVoiceCallStore.getState();
        if (currentCall.target) {
          resolving = false;
          releaseStartup();
          if (isLiveCallPhase(currentCall.snapshot.phase)) {
            publish();
          } else {
            unavailable('busy', true);
          }
          return;
        }

        resolving = false;
        ownsActiveCall = true;
        const started = mobileVoiceCallStore.startCall({
          deviceId,
          deviceName: hostMetaForDevice(deviceId)?.name ?? '',
          ...(botId ? { botId } : { kind: 'session' as const }),
          botName,
          sessionId,
          origin: 'carplay',
        });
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
        resolving || reading ||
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
      let endGrant: (() => void) | undefined;
      let expiry: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      const release = () => {
        if (!finished) {
          finished = true;
          if (expiry) clearTimeout(expiry);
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
            if (!silent) {
              baseReason = 'connectionFailed';
              unavailable('connectionFailed');
            }
          }
          release();
        }, grant.budgetMs);
        saved = await AsyncStorage.getItem(key);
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
        if (!next.some((actor) => actor.id === saved)) {
          cindyIds = await api.client.cindyCompanionIds(next, cindyIds, valid);
          if (valid() && cindyIds.length === 0) {
            for (const actor of next) {
              if (!valid() || !actor.homeDeviceId) break;
              try {
                const profile = await latest.current.invoke<RemoteBotProfile>(
                  actor.homeDeviceId, 'local-db:bots:get', [actor.externalId],
                  { preSend: () => { if (!valid()) throw new Error('CARPLAY_CANCELLED'); }, background: true, noResultCache: true },
                );
                if (profile?.status === 'active' && profile.templateId === 'cindy') {
                  cindyIds = [actor.externalId];
                  break;
                }
              } catch { }
            }
          }
        }
        if (!valid()) return;
        actors = next;
        selected = selectCarPlayCompanion(actors, saved, cindyIds);
        baseReason = selected ? 'ready' : 'noCompanions';
        reason = baseReason;
      } catch {
        if (valid() && !silent) {
          baseReason = 'connectionFailed';
          reason = baseReason;
        }
      } finally {
        release();
        if (valid()) {
          publish();
          syncAvatars();
        }
      }
    };

    let recentTimer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribeSessions = remoteSessionStore.subscribe(() => {
      if (!isConnected() || !foreground) return;
      const current = reading ?? mobileVoiceCallStore.getState().target;
      if ((ownsActiveCall || reading) && current && blocked(current.deviceId, current.sessionId)) {
        abort();
        unavailable('phoneOnly');
      }
      if (!recentTimer) {
        recentTimer = setTimeout(() => {
          recentTimer = undefined;
          if (isConnected() && foreground) publishRecent();
        }, 250);
      }
    });

    const commands = car.addListener('command', (event) => {
      if (event.scope !== scope || !isConnected()) return;
      if (!foreground) return;
      if (reading && event.action === 'readFinished:' + reading.row.id) {
        abort();
        publish();
        return;
      }
      if (event.action.startsWith('read:') || event.action.startsWith('resume:')) {
        if (reading || resolving) return;
        const read = event.action.startsWith('read:');
        const currentCall = mobileVoiceCallStore.getState();
        if (currentCall.target) {
          if (read) void car.stopReading?.(scope).catch(() => undefined);
          if (isLiveCallPhase(currentCall.snapshot.phase)) {
            publish();
          } else {
            unavailable('busy', true);
          }
          return;
        }
        const id = event.action.slice(event.action.indexOf(':') + 1);
        const target = recentTargets().find(({ row }) => row.id === id);
        if (!target || !canUseCarPlayRow(target.row, read)) {
          if (read) void car.stopReading?.(scope).catch(() => undefined);
          unavailable(target?.row.status === 'phoneOnly' ? 'phoneOnly' : 'unavailableTask');
          return;
        }
        ++rosterGeneration;
        releaseRoster?.();
        void start(target, read);
        return;
      }
      if (event.action.startsWith('refreshRecent:')) {
        refreshBlocked(event.action.slice('refreshRecent:'.length));
        return;
      }
      if (event.action === 'refresh') {
        abort();
        refreshBlocked();
        void refresh();
        return;
      }
      if (event.action.startsWith('select:')) {
        const actor = actors.find((item) => item.id === event.action.slice(7));
        if (!actor) return;
        if (reading || resolving || mobileVoiceCallStore.getState().target) return;
        ++rosterGeneration;
        abort();
        selected = actor;
        saved = actor.id;
        baseReason = 'ready';
        reason = baseReason;
        preferenceWrite = preferenceWrite
          .catch(() => undefined)
          .then(() => AsyncStorage.setItem(key, actor.id));
        void preferenceWrite.catch(() => {
          if (isConnected() && selected?.id === actor.id && !ownsActiveCall && !resolving) {
            unavailable('saveFailed');
          }
        });
        publish();
        syncAvatars();
        return;
      }
      if (event.action === 'start') {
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
        abort({ endAnyLiveCall: true });
        publish();
      }
    });

    const releaseScene = () => {
      if (recentTimer) clearTimeout(recentTimer);
      recentTimer = undefined;
      syncActivity(new Set());
      releaseSceneConnection?.();
      releaseSceneConnection = undefined;
    };

    let connectionRevision = 0;
    const connectionChanged = (connection: Connection) => {
      const wasConnected = connected;
      const wasForeground = foreground;
      connected = connection.connected;
      foreground = connection.connected && connection.active;
      mobileVoiceCallStore.setCarPlayConnected(connected);
      if (foreground && api.enabled && ownerCurrent()) {
        releaseSceneConnection ??= latest.current.holdBackgroundConnection?.();
      } else {
        releaseScene();
      }

      if (!connected) {
        ++rosterGeneration;
        ++avatarGeneration;
        abort();
        rowIDs.clear();
        publish();
        return;
      }

      if (!foreground) {
        ++avatarGeneration;
        abort();
        publish();
        return;
      }

      if (!wasConnected || !wasForeground) {
        const call = mobileVoiceCallStore.getState();
        publishRecent();
        void refresh({ silent: Boolean(call.target && isLiveCallPhase(call.snapshot.phase)) });
      }
    };
    const connection = car.addListener('connection', (value) => {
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
      unsubscribeSessions();
      releaseScene();
      abort();
      commands.remove();
      connection.remove();
      void car.detach(scope).catch(() => undefined);
    };
  }, [api, enabled]);

  return null;
}
