import { useEffect, useRef } from 'react';
import { AppState, Platform } from 'react-native';
import * as Linking from 'expo-linking';
import { useRouter, useSegments } from 'expo-router';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import type { DeviceView } from '@cindy/device-link';
import { useChatClient } from '@/chat/useChatServer';
import type { ChatActor } from '@/chat/chatServerClient';
import { getActiveMobileSessionRealm, getMobileEndpointForRealm, loadMobileEndpointsForRealm } from '@/config/env';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { createMobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { useSelfHostedRelay } from '@/device-link/selfHostedRelay';
import { beginBackgroundWork } from '@/notifications/backgroundWork';
import { parseTaskBadgeSnapshot } from '@/notifications/taskBadgeSync';
import { uploadMobileAttachmentFromFile } from '@/session/mobileAttachmentUpload';
import { createNewSessionId } from '@/session/newSessionCreation';
import { cancelColdStartRestore } from '@/session/mobileSessionResume';
import { normalizeNewTaskDefaultPermission } from '@/session/newSession';
import { readNewSessionPreferences } from '@/session/newSessionPreferenceStore';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { mobileVoiceCallStore } from '@/voice-call/mobileVoiceCallStore';
import { readUsageWidgetStore, refreshUsageWidgets } from '@/widgets/usageWidgetSync';
import {
  shortcutsNative,
  shortcutsNativeSupported,
  type ShortcutBackgroundRequest,
  type ShortcutStagedAttachment,
} from './native';
import {
  buildShortcutCatalogSnapshot,
  shortcutCatalogSignature,
} from './shortcutCatalog';
import {
  executeShortcutBackgroundRequest,
  executeShortcutForegroundAction,
  type RemoteBotLookupResult,
} from './shortcutExecution';
import {
  armShortcutAutoVoice,
  clearShortcutAutoVoice,
  consumePendingShortcutAction,
  enqueueShortcutForegroundAction,
  parseNativeForegroundAction,
  subscribePendingShortcutAction,
} from './shortcutIntent';

const BACKGROUND_BUDGET_MS = 24_000;
const CATALOG_SYNC_DEBOUNCE_MS = 800;

function parseBackgroundRequest(
  raw: Record<string, unknown> | null | undefined,
): ShortcutBackgroundRequest | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null;
  const kind = raw.kind;
  if (!id) return null;
  const createdAtMs = typeof raw.createdAtMs === 'number' && Number.isFinite(raw.createdAtMs)
    ? raw.createdAtMs
    : undefined;
  const parseAttachments = (input: unknown): ShortcutStagedAttachment[] => {
    if (!Array.isArray(input)) return [];
    const items: ShortcutStagedAttachment[] = [];
    for (const entry of input) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      if (
        typeof record.uri === 'string' &&
        typeof record.name === 'string' &&
        typeof record.size === 'number' &&
        record.size > 0
      ) {
        items.push({
          uri: record.uri,
          name: record.name,
          mimeType:
            typeof record.mimeType === 'string' && record.mimeType
              ? record.mimeType
              : 'application/octet-stream',
          size: record.size,
          kind: record.kind === 'image' ? 'image' : 'file',
        });
      }
    }
    return items;
  };
  if (kind === 'send_task') {
    return {
      id,
      createdAtMs,
      kind: 'send_task',
      prompt: typeof raw.prompt === 'string' ? raw.prompt : '',
      ...(typeof raw.deviceId === 'string' && raw.deviceId ? { deviceId: raw.deviceId } : {}),
      attachments: parseAttachments(raw.attachments),
    };
  }
  if (kind === 'message_companion') {
    return {
      id,
      createdAtMs,
      kind: 'message_companion',
      message: typeof raw.message === 'string' ? raw.message : '',
      ...(typeof raw.companionId === 'string' && raw.companionId
        ? { companionId: raw.companionId }
        : {}),
      ...(typeof raw.botId === 'string' && raw.botId ? { botId: raw.botId } : {}),
      attachments: parseAttachments(raw.attachments),
    };
  }
  if (kind === 'get_task_status') {
    return {
      id,
      createdAtMs,
      kind: 'get_task_status',
      refreshLive: raw.refreshLive !== false,
    };
  }
  if (kind === 'get_quota_summary') {
    return {
      id,
      createdAtMs,
      kind: 'get_quota_summary',
      ...(typeof raw.deviceId === 'string' && raw.deviceId ? { deviceId: raw.deviceId } : {}),
      refreshLive: raw.refreshLive === true,
    };
  }
  return null;
}

function buildSessionDeepLink(deviceId: string, sessionId: string): string {
  return Linking.createURL(`/sessions/${encodeURIComponent(sessionId)}`, {
    queryParams: { deviceId },
  });
}

export function ShortcutsRuntimeBridge() {
  const auth = useAuth();
  const deviceLink = useDeviceLink();
  const chatApi = useChatClient();
  const relay = useSelfHostedRelay();
  const accountId = auth.user?.id ?? null;

  const latestRef = useRef({ auth, deviceLink, chatApi, relay, accountId });
  latestRef.current = { auth, deviceLink, chatApi, relay, accountId };

  const lastSignatureRef = useRef<string | null>(null);
  const catalogDataRef = useRef({
    devices: null as readonly DeviceView[] | null,
    actors: [] as readonly ChatActor[],
    cindyPresetIds: [] as readonly string[],
  });
  const inFlightRequestsRef = useRef(new Map<string, AbortController>());

  useEffect(() => {
    if (!auth.initialized) return;
    const catalogData = catalogDataRef.current;
    catalogData.devices = null;
    catalogData.actors = [];
    catalogData.cindyPresetIds = [];
    const hadCatalog = lastSignatureRef.current !== null;
    lastSignatureRef.current = null;
    if (!auth.isAuthenticated || !accountId) {
      clearShortcutAutoVoice();
      shortcutsNative?.clearCatalog();
      return;
    }
    if (!shortcutsNativeSupported) return;
    try {
      if (hadCatalog) {
        shortcutsNative?.clearCatalog();
        clearShortcutAutoVoice();
        return;
      }
      const storedRaw = shortcutsNative?.readCatalog();
      if (storedRaw) {
        const parsed = JSON.parse(storedRaw) as { accountId?: string | null };
        if (parsed.accountId !== accountId) {
          shortcutsNative?.clearCatalog();
        }
      }
    } catch {
      shortcutsNative?.clearCatalog();
    }
  }, [auth.initialized, auth.isAuthenticated, accountId, auth.accountGeneration]);

  useEffect(() => {
    if (!shortcutsNativeSupported || !auth.initialized || !auth.isAuthenticated || !accountId) {
      return;
    }
    let active = true;
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    const owner = getMobileAuthOwner();
    const current = () => active && isMobileAuthOwnerCurrent(owner) && AppState.currentState === 'active';

    const syncCatalog = async (refreshDirectory: boolean) => {
      if (!current()) return;
      const cur = latestRef.current;
      if (!cur.auth.isAuthenticated || cur.accountId !== accountId) return;
      const data = catalogDataRef.current;

      if (refreshDirectory) {
        const deviceList = await cur.deviceLink.readDeviceList().catch(() => null);
        if (!current()) return;
        data.devices = deviceList?.devices ?? [];
      }
      if (!data.devices) return;
      if (refreshDirectory && cur.chatApi.enabled) {
        const actors = await cur.chatApi.client.actors().catch(() => null);
        if (!current()) return;
        if (actors) {
          const presets = await cur.chatApi.client
            .cindyCompanionIds(actors, data.cindyPresetIds, current)
            .catch(() => data.cindyPresetIds);
          if (!current()) return;
          data.actors = actors;
          data.cindyPresetIds = presets;
        }
      }

      const usageStore = readUsageWidgetStore();
      const preferredDeviceId =
        usageStore?.accountId === accountId ? usageStore.autoDeviceId : null;
      const snapshot = buildShortcutCatalogSnapshot({
        accountId,
        devices: data.devices,
        actors: data.actors,
        cindyPresetIds: data.cindyPresetIds,
        preferredDeviceId,
        sessions: remoteSessionStore.getHomeSessions(),
        getActivity: (session) =>
          remoteSessionStore.getSessionLiveActivity(session.id, session.deviceLinkDeviceId),
        buildSessionLink: buildSessionDeepLink,
      });
      const sig = shortcutCatalogSignature(snapshot);
      if (sig === lastSignatureRef.current) return;
      if (shortcutsNative?.writeCatalog(JSON.stringify(snapshot))) {
        lastSignatureRef.current = sig;
      }
    };

    const scheduleSync = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        void syncCatalog(false).catch(() => undefined);
      }, CATALOG_SYNC_DEBOUNCE_MS);
    };

    void syncCatalog(true).catch(() => undefined);
    const unsubSessions = remoteSessionStore.subscribeHomeStatus(scheduleSync);
    const appStateSub = AppState.addEventListener('change', (next) => {
      if (next === 'active') void syncCatalog(true).catch(() => undefined);
    });

    return () => {
      active = false;
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubSessions();
      appStateSub.remove();
    };
  }, [
    auth.initialized,
    auth.isAuthenticated,
    accountId,
    auth.accountGeneration,
    deviceLink.status,
    deviceLink.presenceVersion,
    deviceLink.rosterVersion,
    chatApi.enabled,
  ]);

  useEffect(() => {
    if (!auth.initialized || !shortcutsNativeSupported || !shortcutsNative) return;
    let mounted = true;
    const native = shortcutsNative;
    const inFlight = inFlightRequestsRef.current;

    const handleRaw = (raw: Record<string, unknown>) => {
      const request = parseBackgroundRequest(raw);
      if (!request || inFlight.has(request.id)) return;
      const isRequestPending = () => native.isRequestPending?.(request.id) ?? true;
      if (!isRequestPending()) return;
      const abort = new AbortController();
      inFlight.set(request.id, abort);
      const cur = latestRef.current;
      const owner = getMobileAuthOwner();

      void (async () => {
        const work = await beginBackgroundWork(BACKGROUND_BUDGET_MS);
        const now = Date.now();
        const untilMs = Math.min(now + work.budgetMs, (request.createdAtMs ?? now) + BACKGROUND_BUDGET_MS);
        const timeoutTimer = setTimeout(() => abort.abort(), Math.max(0, untilMs - now));
        const releaseHold = cur.deviceLink.holdBackgroundConnection?.() ?? (() => {});
        try {
          const isCurrent = () => mounted && !abort.signal.aborted && isRequestPending()
            && isMobileAuthOwnerCurrent(owner);
          const response = await executeShortcutBackgroundRequest(
            request,
            {
              isAuthenticated: () => {
                const latest = latestRef.current;
                return mounted && isMobileAuthOwnerCurrent(owner)
                  && latest.auth.isAuthenticated && !!latest.accountId && owner.accountId === latest.accountId;
              },
              readDeviceList: async () => {
                const res = await cur.deviceLink.readDeviceList?.();
                return res?.devices ?? [];
              },
              openLink: (deviceId) => cur.deviceLink.openLink(deviceId),
              makerFor: (deviceId, preSend) =>
                createMobileMakerTransport({
                  deviceId,
                  invoke: (target, channel, args) =>
                    cur.deviceLink.invoke(target, channel, args, { preSend, background: true }),
                }),
              invokeBotGet: (deviceId, botId, preSend) =>
                cur.deviceLink.invoke<RemoteBotLookupResult | null>(
                  deviceId,
                  'local-db:bots:get',
                  [botId],
                  { preSend, background: true, noResultCache: true },
                ),
              listActors: async () => {
                if (!cur.chatApi.enabled) return [];
                return cur.chatApi.client.actors();
              },
              cindyPresetIds: (actors) => cur.chatApi.client.cindyCompanionIds(actors, [], isCurrent),
              getPreferredDeviceId: () => {
                const store = readUsageWidgetStore();
                return store?.accountId === cur.accountId ? store.autoDeviceId : null;
              },
              readDefaultPermission: async () => normalizeNewTaskDefaultPermission((await readNewSessionPreferences()).defaultPermissionMode),
              uploadAttachment: async (file, deviceId, signal) => {
                const token = await cur.auth.getAccessToken();
                return uploadMobileAttachmentFromFile(
                  { name: file.name, size: file.size, mimeType: file.mimeType },
                  file.uri,
                  { token, deviceId, signal, isActive: isCurrent },
                );
              },
              cleanupAttachments: (requestId) => native.cleanupAttachments(requestId),
              buildSessionLink: buildSessionDeepLink,
              readHomeSessions: () => remoteSessionStore.getHomeSessions(),
              getSessionActivity: (session) =>
                remoteSessionStore.getSessionLiveActivity(session.id, session.deviceLinkDeviceId),
              fetchTaskActivityCounts: async () => {
                if (cur.relay || !cur.accountId) return null;
                const realm = getActiveMobileSessionRealm();
                await loadMobileEndpointsForRealm(realm);
                const data = await cur.auth.apiFetch<unknown>('/api/device-link/task-activity', {
                  baseUrl: getMobileEndpointForRealm(realm, 'deviceLinkApiBaseUrl'),
                  cache: 'no-store',
                  signal: abort.signal,
                });
                const parsed = parseTaskBadgeSnapshot(data, cur.accountId);
                return parsed
                  ? {
                      waitingCount: parsed.waitingCount,
                      unreadCount: parsed.unreadCount,
                      runningCount: parsed.runningCount,
                    }
                  : null;
              },
              refreshUsageWidgets: async () => {
                const uid = cur.accountId;
                if (!uid) return false;
                const gen = cur.auth.accountGeneration;
                return refreshUsageWidgets(
                  {
                    current: {
                      invoke: cur.deviceLink.invoke,
                      readDeviceList: cur.deviceLink.readDeviceList,
                      accountGeneration: gen,
                      userId: uid,
                    },
                  },
                  gen,
                  isCurrent,
                );
              },
              readUsageWidgetStore: () => {
                const store = readUsageWidgetStore();
                return store?.accountId === cur.accountId ? store : null;
              },
              createSessionId: createNewSessionId,
            },
            { untilMs, signal: abort.signal, isRequestPending },
          );
          if (request.kind === 'get_task_status' || request.kind === 'get_quota_summary') {
            const latest = latestRef.current;
            const ownerValid = isMobileAuthOwnerCurrent(owner)
              && latest.auth.isAuthenticated
              && !!latest.accountId
              && owner.accountId === latest.accountId;
            const stillValid = mounted
              && !abort.signal.aborted
              && isRequestPending()
              && ownerValid
              && Date.now() < untilMs;
            if (response.ok) {
              if (!stillValid) {
                const errorCode = !ownerValid
                  ? 'not_signed_in'
                  : (abort.signal.aborted || Date.now() >= untilMs ? 'timed_out' : 'failed');
                await native.resolveRequest(request.id, JSON.stringify({ ok: false, errorCode })).catch(() => undefined);
                return;
              }
            } else if (response.errorCode === 'failed') {
              if (stillValid) {
                await native
                  .resolveRequest(request.id, JSON.stringify({ ...response, accountId: latest.accountId }))
                  .catch(() => undefined);
                return;
              }
              const errorCode = !ownerValid
                ? 'not_signed_in'
                : (abort.signal.aborted || Date.now() >= untilMs ? 'timed_out' : 'failed');
              await native.resolveRequest(request.id, JSON.stringify({ ok: false, errorCode })).catch(() => undefined);
              return;
            }
          }
          await native.resolveRequest(request.id, JSON.stringify(response)).catch(() => undefined);
        } catch {
          const latest = latestRef.current;
          const ownerValid = isMobileAuthOwnerCurrent(owner)
            && latest.auth.isAuthenticated
            && !!latest.accountId
            && owner.accountId === latest.accountId;
          const errorCode = !ownerValid
            ? 'not_signed_in'
            : (abort.signal.aborted || Date.now() >= untilMs ? 'timed_out' : 'failed');
          await native
            .resolveRequest(request.id, JSON.stringify({ ok: false, errorCode }))
            .catch(() => undefined);
        } finally {
          clearTimeout(timeoutTimer);
          releaseHold();
          work.end();
          inFlight.delete(request.id);
        }
      })();
    };

    const cancellation = native.isRequestPending
      ? native.addListener?.('onShortcutRequestCancelled', ({ id }) => {
          if (typeof id === 'string') inFlight.get(id)?.abort();
        })
      : undefined;
    const subscription = native.addListener?.('onShortcutRequest', handleRaw);
    for (const pending of native.consumePendingRequests()) {
      handleRaw(pending);
    }
    return () => {
      mounted = false;
      subscription?.remove();
      cancellation?.remove();
      for (const abort of inFlight.values()) abort.abort();
    };
  }, [auth.initialized]);

  return null;
}

export function ShortcutsForegroundBridge() {
  const auth = useAuth();
  const deviceLink = useDeviceLinkActions();
  const chatApi = useChatClient();
  const router = useRouter();
  const segments = useSegments();

  const latestRef = useRef({ auth, deviceLink, chatApi, router, segments });
  latestRef.current = { auth, deviceLink, chatApi, router, segments };

  useEffect(() => {
    if (!shortcutsNativeSupported || !shortcutsNative) return;
    const receive = (raw: Record<string, unknown>) => {
      const parsed = parseNativeForegroundAction(raw);
      if (parsed) enqueueShortcutForegroundAction(parsed);
    };
    const subscription = shortcutsNative.addListener?.('onForegroundAction', receive);
    for (const pending of shortcutsNative.consumePendingForegroundActions()) {
      receive(pending);
    }
    return () => {
      subscription?.remove();
    };
  }, []);

  useEffect(() => {
    if (Platform.OS === 'web') return;
    const sub = Linking.addEventListener('url', ({ url }) => {
      void import('./shortcutIntent').then(({ receiveShortcutDeepLink }) => {
        receiveShortcutDeepLink(url);
      });
    });
    return () => sub.remove();
  }, []);

  const readyToNavigate =
    auth.initialized &&
    auth.isAuthenticated &&
    segments[0] !== '(auth)' &&
    segments[0] !== 'add-account';

  useEffect(() => {
    if (!readyToNavigate) return;
    let active = true;
    let processing = false;
    const owner = getMobileAuthOwner();
    const current = () => active && isMobileAuthOwnerCurrent(owner);

    const drain = async () => {
      if (!current() || processing) return;
      processing = true;
      try {
        while (current()) {
          const action = consumePendingShortcutAction();
          if (!action) break;
          const cur = latestRef.current;
          await executeShortcutForegroundAction(action, {
            navigate: ({ pathname, params }) => {
              if (!current()) return;
              const currentPath = `/${latestRef.current.segments.join('/')}`;
              const hasParams = params && Object.keys(params).length > 0;
              if (currentPath === pathname && !hasParams) return;
              if (pathname === '/devices' || pathname === '/usage' || pathname === '/automations') {
                cur.router.navigate({ pathname: pathname as never, params: params as never });
                return;
              }
              if (pathname === '/sessions/new') {
                const shortcutVoiceId = params?.shortcutVoiceId;
                if (currentPath !== pathname) {
                  cur.router.push({ pathname: pathname as never, params: params as never });
                } else if (params?.deviceExplicit === '1' || !!params?.draft) {
                  cur.router.replace({ pathname: pathname as never, params: params as never });
                } else if (shortcutVoiceId) {
                  cur.router.setParams({ shortcutVoiceId });
                }
                if (shortcutVoiceId && current()) {
                  armShortcutAutoVoice({
                    id: shortcutVoiceId,
                    deviceId: params?.deviceExplicit === '1' ? params.deviceId : undefined,
                  });
                }
                return;
              }
              cur.router.push({ pathname: pathname as never, params: params as never });
            },
            cancelColdStartRestore,
            readDeviceList: async () => {
              const res = await cur.deviceLink.readDeviceList?.();
              return res?.devices ?? [];
            },
            getPreferredDeviceId: () => {
              const store = readUsageWidgetStore();
              const uid = cur.auth.user?.id;
              return store && uid && store.accountId === uid ? store.autoDeviceId : null;
            },
            readHomeSessions: () => remoteSessionStore.getHomeSessions(),
            getSessionActivity: (session) =>
              remoteSessionStore.getSessionLiveActivity(session.id, session.deviceLinkDeviceId),
            buildSessionLink: buildSessionDeepLink,
            listActors: async () => {
              if (!cur.chatApi.enabled) return [];
              return cur.chatApi.client.actors();
            },
            cindyPresetIds: (actors) => cur.chatApi.client.cindyCompanionIds(actors, [], current),
            openLink: (deviceId) => cur.deviceLink.openLink(deviceId),
            invokeBotGet: (deviceId, botId) =>
              cur.deviceLink.invoke<RemoteBotLookupResult | null>(
                deviceId,
                'local-db:bots:get',
                [botId],
                { noResultCache: true },
              ),
            startVoiceCall: (target) => current() && mobileVoiceCallStore.startCall(target),
          });
        }
      } finally {
        processing = false;
      }
    };

    void drain();
    const unsub = subscribePendingShortcutAction(() => {
      void drain();
    });
    return () => {
      active = false;
      unsub();
    };
  }, [readyToNavigate, auth.accountGeneration]);

  return null;
}
