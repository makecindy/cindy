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
} from '@/voice-call/MobileVoiceCallController';
import { mobileVoiceCallStore } from '@/voice-call/mobileVoiceCallStore';
import { native, type Connection } from './native';
import { selectCarPlayCompanion } from './companion';

let preferenceWrite: Promise<unknown> = Promise.resolve();

type CarPlayVoiceState = 'ready' | 'listening' | 'processing' | 'speaking' | 'unavailable';

type RemoteBotProfile = {
  status?: string;
  canonicalSessionId?: string;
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

  useEffect(() => {
    if (MOBILE_VISUAL_MOCK_ENABLED || !native?.enabled) return;
    const car = native;
    const scope = `carplay:${api.owner}:${randomUUID()}`;
    const key = `cindy:carplay:companion:v1:${api.realm}:${api.userId}`;
    let mounted = true;
    let active = false;
    let generation = 0;
    let rosterGeneration = 0;
    let actors: ChatActor[] = [];
    let selected: ChatActor | null = null;
    let saved: string | null = null;
    let reason = api.enabled ? 'connecting' : 'signIn';
    let resolving = false;
    let ownsActiveCall = false;
    let releaseResolveConnection: (() => void) | undefined;
    let endWork: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const ownerCurrent = () => mounted && api.current();
    const current = () => ownerCurrent() && active;

    const deriveState = (): CarPlayVoiceState => {
      if (!current() || !selected || reason !== 'ready') return 'unavailable';
      if (resolving) return 'processing';
      const call = mobileVoiceCallStore.getState();
      if (call.target && isLiveCallPhase(call.snapshot.phase)) {
        return mapCallPhase(call.snapshot.phase);
      }
      if (ownsActiveCall) return 'processing';
      return 'ready';
    };

    const publish = () => {
      if (!mounted) return;
      void car
        .configure(
          scope,
          actors.map(({ id, name }) => ({ id, name })),
          selected?.id ?? '',
          reason,
        )
        .catch(() => undefined);
      void car.update(scope, deriveState()).catch(() => undefined);
    };

    const publishStateOnly = () => {
      if (!mounted) return;
      void car.update(scope, deriveState()).catch(() => undefined);
    };

    const releaseStartup = () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      endWork?.();
      endWork = undefined;
      releaseResolveConnection?.();
      releaseResolveConnection = undefined;
    };

    const abort = (endPhoneCall = false) => {
      ++generation;
      resolving = false;
      releaseStartup();
      const call = mobileVoiceCallStore.getState();
      const shouldEnd =
        ownsActiveCall ||
        call.target?.origin === 'carplay' ||
        (endPhoneCall && Boolean(call.target && isLiveCallPhase(call.snapshot.phase)));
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
      if (!current() || !selected || reason !== 'ready' || resolving) return;
      const existing = mobileVoiceCallStore.getState();
      if (existing.target && isLiveCallPhase(existing.snapshot.phase)) return;
      if (!isMobileVoiceCallAudioSupported()) {
        unavailable('voiceFailed');
        return;
      }

      const run = ++generation;
      const valid = () => current() && generation === run;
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
            abort(false);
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

        // Release the bridge's lookup hold right as MobileVoiceCallHost takes over
        // the call-lifetime background hold.
        const releaseLookupHold = releaseResolveConnection;
        releaseResolveConnection = undefined;
        resolving = false;
        ownsActiveCall = true;
        const started = mobileVoiceCallStore.startCall({
          deviceId,
          deviceName: '',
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
        abort(false);
        unavailable(classifyResolveError(error));
      }
    };

    const refresh = async () => {
      if (!current() || !api.enabled || resolving || ownsActiveCall) {
        publish();
        return;
      }
      const run = ++rosterGeneration;
      unavailable('connecting');
      const valid = () => current() && run === rosterGeneration;
      const releaseConnection = latest.current.holdBackgroundConnection?.();
      const grant = await beginBackgroundWork(20_000);
      let finished = false;
      const release = () => {
        if (!finished) {
          finished = true;
          releaseConnection?.();
          grant.end();
        }
      };
      if (!valid()) {
        release();
        return;
      }
      const expiry = setTimeout(() => {
        if (valid()) {
          ++rosterGeneration;
          unavailable('connectionFailed');
        }
        release();
      }, grant.budgetMs);
      try {
        saved = await AsyncStorage.getItem(key);
        if (!valid()) return;
        const next = (await api.client.actors()).filter(
          (actor) => actor.kind === 'bot' && actor.externalId,
        );
        if (!valid()) return;
        const cindyIds = next.some((actor) => actor.id === saved)
          ? []
          : await api.client.cindyCompanionIds(next, [], valid);
        if (!valid()) return;
        actors = next;
        selected = selectCarPlayCompanion(actors, saved, cindyIds);
        reason = selected ? 'ready' : 'noCompanions';
      } catch {
        if (valid()) reason = 'connectionFailed';
      } finally {
        clearTimeout(expiry);
        release();
        if (valid()) publish();
      }
    };

    const commands = car.addListener('command', (event) => {
      if (event.scope !== scope || !current()) return;
      if (event.action === 'refresh') {
        abort(true);
        void refresh();
        return;
      }
      if (event.action.startsWith('select:')) {
        const actor = actors.find((item) => item.id === event.action.slice(7));
        if (!actor) return;
        ++rosterGeneration;
        abort(true);
        selected = actor;
        saved = actor.id;
        reason = 'ready';
        publish();
        preferenceWrite = preferenceWrite
          .catch(() => undefined)
          .then(() => AsyncStorage.setItem(key, actor.id));
        void preferenceWrite.catch(() => {
          if (current() && selected?.id === actor.id) unavailable('saveFailed');
        });
        return;
      }
      if (event.action === 'start') void start();
      if (event.action === 'cancel') {
        abort(true);
        publish();
      }
    });

    let connectionRevision = 0;
    const connectionChanged = (connection: Connection) => {
      const wasActive = active;
      active = connection.connected && connection.active;
      if (!active) {
        ++rosterGeneration;
        abort(false);
        publish();
      } else if (!wasActive) {
        void refresh();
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
      active = false;
      ++rosterGeneration;
      unsubscribeCall();
      abort(false);
      commands.remove();
      connection.remove();
      void car.detach(scope).catch(() => undefined);
    };
  }, [api]);

  return null;
}
