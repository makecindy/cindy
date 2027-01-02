import { resolveResumeSource } from '@/session/mobileSessionResume';
import { subscribeHomeViewPreferences } from '@/session/homeViewPreferenceStore';
import { homeNavigationOwner } from '@/session/useHomeMode';
import { NotificationReconciliationBridge } from './NotificationReconciliationBridge';
import { useGlobalSearchParams, usePathname, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef } from 'react';
import { AppState } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/auth/AuthContext';
import { useSelfHostedRelay } from '@/device-link/selfHostedRelay';
import { useMobileAgentNetPreferences } from '@/device-link/agentNetPreferences';
import { mobileAgentNetPushScope, mobileAgentNetPushSelected, subscribeMobileAgentNetPushScope } from '@/device-link/agentNetPushRegistry';
import Notifications from './nativeNotifications';
import { ChatBackgroundBridge } from './ChatBackgroundBridge';
import { isNotificationRouteVisible } from './notificationBadge';
import { notificationRecoveryRoute, parseNotificationResponseDeepLink } from './pushRegistrationModel';
import { handleNotificationActionResponse } from './notificationActionRunner';
import {
  captureActivePushTokenRead,
  configureForegroundNotificationBehavior,
  invalidateRotatedPushRegistration,
  registerNotificationActionCategories,
  isPushSupported,
  readPushEnabled,
  retryPendingUnregister,
  setPushTaskBadgePreferenceOwner,
  syncPushRegistration,
} from './pushNotifications';

const consumedNotificationResponseKeys = new Set<string>();
type NotificationResponse = Parameters<
  Parameters<typeof Notifications.addNotificationResponseReceivedListener>[0]
>[0];

export function PushNotificationsBridge() {
  const auth = useAuth();
  const pushAccountId = auth.user?.id;
  const preferenceOwner = homeNavigationOwner(auth.user ?? null);
  const previousProfile = useRef(auth.user);
  const onProfileRefresh = useRef<(() => void) | null>(null);
  const { i18n: { language } } = useTranslation();
  const router = useRouter();
  const pathname = usePathname();
  const { threadRootId, deviceId } = useGlobalSearchParams<{ threadRootId?: string; deviceId?: string }>();
  const visibleChat = useRef({ pathname, threadRootId, deviceId });
  visibleChat.current = { pathname, threadRootId, deviceId };
  const routerRef = useRef(router);
  routerRef.current = router;
  const pendingDeepLinkRef = useRef<string | null>(null);
  const pendingAgentNetScopeRef = useRef<string | null>(null);
  const authStateRef = useRef({
    initialized: auth.initialized,
    isAuthenticated: auth.isAuthenticated,
  });
  authStateRef.current = {
    initialized: auth.initialized,
    isAuthenticated: auth.isAuthenticated,
  };
  const apiFetchRef = useRef(auth.apiFetch);
  apiFetchRef.current = auth.apiFetch;
  const selfHostedRelay = useSelfHostedRelay();
  const agentNetPreferences = useMobileAgentNetPreferences();

  useEffect(() => {
    if (!isPushSupported()) return;
    configureForegroundNotificationBehavior(route => {
      return AppState.currentState === 'active' && isNotificationRouteVisible(route, visibleChat.current);
    }, () => authStateRef.current.initialized && authStateRef.current.isAuthenticated);
  }, []);

  useEffect(() => {
    if (!isPushSupported()) return;
    void registerNotificationActionCategories().catch(() => undefined);
  }, [language]);

  useEffect(() => {
    if (!isPushSupported()) return;
    if (!auth.initialized || !auth.isAuthenticated || !pushAccountId) {
      setPushTaskBadgePreferenceOwner?.('');
      return;
    }
    setPushTaskBadgePreferenceOwner?.(preferenceOwner);
    let cancelled = false;
    let running = false;
    let replay = false;
    let profileRetryAvailable = true;
    async function reconcile(skipConfirmed: boolean) {
      if (running) { replay = true; return; }
      running = true;
      try {
        const unregistered = await retryPendingUnregister(apiFetchRef.current);
        if (cancelled) return;
        const enabled = await readPushEnabled();
        if (cancelled) return;
        if (enabled) {
          if (mobileAgentNetPushSelected() && !mobileAgentNetPushScope()) return;
          const result = await syncPushRegistration({ enabled, apiFetch: apiFetchRef.current, skipConfirmed });
          if (result === 'registered') profileRetryAvailable = true;
        } else if (unregistered) {
          profileRetryAvailable = true;
        }
      } catch {
      } finally {
        running = false;
        if (replay && !cancelled) { replay = false; void reconcile(true); }
      }
    }
    onProfileRefresh.current = () => {
      if (!profileRetryAvailable) return;
      profileRetryAvailable = false;
      void reconcile(true);
    };
    const unsubscribeScope = subscribeMobileAgentNetPushScope(() => {
      if (cancelled || !mobileAgentNetPushScope()) return;
      void reconcile(true);
    }, { reconcilesRegistration: true });
    const unsubscribePreferences = subscribeHomeViewPreferences(preferenceOwner, () => {
      if (!cancelled) void reconcile(true);
    });
    const foreground = AppState.addEventListener('change', state => {
      if (state !== 'active') return;
      profileRetryAvailable = true;
      void reconcile(true);
    });
    void reconcile(false);
    return () => {
      cancelled = true;
      onProfileRefresh.current = null;
      setPushTaskBadgePreferenceOwner?.('');
      unsubscribeScope();
      unsubscribePreferences();
      foreground.remove();
    };
  }, [auth.accountGeneration, auth.initialized, auth.isAuthenticated, pushAccountId, preferenceOwner, selfHostedRelay, agentNetPreferences.generation]);

  useEffect(() => {
    if (previousProfile.current?.id === auth.user?.id && previousProfile.current !== auth.user) {
      onProfileRefresh.current?.();
    }
    previousProfile.current = auth.user;
  }, [auth.user]);

  useEffect(() => {
    if (!isPushSupported()) return;
    if (!auth.initialized || !auth.isAuthenticated) return;
    let lastToken: string | undefined;
    let cancelled = false;
    const sub = Notifications.addPushTokenListener((deviceToken) => {
      const tokenRead = captureActivePushTokenRead();
      if (typeof deviceToken.data !== 'string' || !deviceToken.data.trim()) return;
      const token = `${deviceToken.type}:${deviceToken.data}`;
      if (lastToken === token) return;
      lastToken = token;
      void (async () => {
        const enabled = await readPushEnabled();
        if (cancelled) return;
        if (!enabled) { if (lastToken === token) lastToken = undefined; return; }
        if (mobileAgentNetPushSelected() && !mobileAgentNetPushScope()) {
          if (lastToken === token) lastToken = undefined;
          await invalidateRotatedPushRegistration(deviceToken.data);
          return;
        }
        await syncPushRegistration({ enabled, apiFetch: apiFetchRef.current, deviceToken, tokenRead });
      })().catch(() => undefined);
    });
    return () => { cancelled = true; sub.remove(); };
  }, [auth.accountGeneration, auth.initialized, auth.isAuthenticated]);

  const flushPendingDeepLink = useCallback((): void => {
    const target = pendingDeepLinkRef.current;
    if (!target) return;
    const { initialized, isAuthenticated } = authStateRef.current;
    if (!initialized || !isAuthenticated) return;
    const scope = pendingAgentNetScopeRef.current;
    if (scope) {
      const current = mobileAgentNetPushScope();
      if (!current && mobileAgentNetPushSelected()) return;
      if (scope !== current) { pendingDeepLinkRef.current = null; pendingAgentNetScopeRef.current = null; return; }
    }
    pendingDeepLinkRef.current = null;
    pendingAgentNetScopeRef.current = null;
    routerRef.current.push(target as never);
  }, []);
  useEffect(() => subscribeMobileAgentNetPushScope(flushPendingDeepLink), [flushPendingDeepLink]);

  useEffect(() => {
    if (!isPushSupported()) { resolveResumeSource('push', false); return; }
    const consumeResponse = (response: NotificationResponse): void => {
      resolveResumeSource('push', true);
      if (handleNotificationActionResponse(response)) return;
      const deepLink = parseNotificationResponseDeepLink(response);
      if (!deepLink) return;
      const identifier = response.notification.request.identifier;
      const date = response.notification.date;
      const dedupeKey = identifier ? `id:${identifier}${date ? `@${date}` : ''}` : `deepLink:${deepLink}`;
      if (consumedNotificationResponseKeys.has(dedupeKey)) return;
      consumedNotificationResponseKeys.add(dedupeKey);
      void Notifications.clearLastNotificationResponseAsync?.()?.catch(() => undefined);
      pendingDeepLinkRef.current = notificationRecoveryRoute(deepLink, dedupeKey);
      const data = response.notification.request.content.data;
      pendingAgentNetScopeRef.current = typeof data?.agentNetScope === 'string' ? data.agentNetScope : null;
      flushPendingDeepLink();
    };

    const readLastResponse = (): void => {
      void Notifications.getLastNotificationResponseAsync()
        .then((response) => {
          if (response) consumeResponse(response);
          else resolveResumeSource('push', false);
        })
        .catch(() => resolveResumeSource('push', true));
    };

    const sub = Notifications.addNotificationResponseReceivedListener((response) => {
      consumeResponse(response);
    });
    readLastResponse();
    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') readLastResponse();
    });
    return () => {
      sub.remove();
      appStateSub.remove();
    };
  }, [flushPendingDeepLink]);

  useEffect(() => {
    flushPendingDeepLink();
  }, [auth.initialized, auth.isAuthenticated, flushPendingDeepLink]);

  return <><ChatBackgroundBridge /><NotificationReconciliationBridge /></>;
}
