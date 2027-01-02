import { githubAppAuthorization, configureGithubAppRefresh } from '../../git-context/githubAppAuthorization.desktop.js';
import { app, BrowserWindow, Notification, powerMonitor } from 'electron';
import type { Scheduler } from '@cindy/maker-scheduler';
import { ScheduleWebhookHost, type ScheduleWebhookReceiver } from './index.js';
import type { RemoteWebhookQuota } from './remote.js';
import { deviceName } from '../../device-link/deviceName.js';
import { showLocalDesktopNotification } from '../../localDesktopNotification.js';

type Logger = ConstructorParameters<typeof ScheduleWebhookHost>[1];

let host: ScheduleWebhookHost | null = null;
let generation = 0;
let stopWatchingAuth: (() => void) | null = null;
let stopWatchingPower: (() => void) | null = null;

function localIngressEnabled(): boolean {
  return !app.isPackaged && process.env.XDT_SCHEDULE_WEBHOOK_LOCAL === '1';
}

async function notifyQuotaExhausted({ limit, resetAt }: RemoteWebhookQuota): Promise<void> {
  const [{ getDesktopNotificationsEnabled }, { isLocalPrivacyScreenActive }, { t }] = await Promise.all([
    import('../../notificationService.js'),
    import('../../remote-desktop/privacyScreenPresence.js'),
    import('../../i18n.desktop.js'),
  ]);
  if (!getDesktopNotificationsEnabled() || isLocalPrivacyScreenActive() || !Notification.isSupported()) return;
  const body = t('scheduler.webhook.quotaExhausted')
    .replaceAll('{{limit}}', String(limit))
    .replaceAll('{{time}}', new Date(resetAt).toLocaleString());
  const notification = new Notification({ title: t('scheduler.webhook.quotaNotifyTitle'), body });
  notification.on('click', () => {
    const window = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed());
    if (window?.isMinimized()) window.restore();
    window?.show();
    window?.focus();
  });
  showLocalDesktopNotification(notification);
}

export async function startScheduleWebhooks(scheduler: Scheduler, logger: Logger): Promise<void> {
  if (host) return;
  const startingGeneration = generation;
  const [authManager, { getAppCapabilities }, { getClientEndpoint }, { createOutboundHttpAgent, outboundFetch }] =
    await Promise.all([
      import('../../authManager.js'),
      import('../../appCapabilities.js'),
      import('../../clientEndpointsService.js'),
      import('../../maker-host/outbound-fetch.desktop.js'),
    ]);
  if (host || startingGeneration !== generation) return;
  const isSignedIn = (): boolean => getAppCapabilities().canUseCindyAccountServices;
  const next = new ScheduleWebhookHost(scheduler, logger, {
    local: localIngressEnabled(),
    onQuotaExhausted: (quota) => {
      void notifyQuotaExhausted(quota).catch((error: unknown) => {
        logger.warn?.('[schedule-webhook] quota notification failed', { error: String(error) });
      });
    },
    remote: {
      onGithubAuthorized: grant => githubAppAuthorization.save(grant),
      onGithubDisconnected: () => githubAppAuthorization.clear(),
      githubPrHeads: async urls => {
        const { githubPrHeads } = await import('../../git-context/ipc.js');
        return githubPrHeads(urls);
      },
      onGithubPrs: async (urls, isCurrent, refresh) => {
        const { notifyGithubPrEvents } = await import('../../git-context/ipc.js');
        await notifyGithubPrEvents(urls, isCurrent, refresh);
      },
      deviceName,
      isSignedIn,
      baseUrl: () => getClientEndpoint('webhookApiBaseUrl'),
      getAccessToken: async () => {
        if (!isSignedIn()) return null;
        const token = authManager.getAccessToken();
        if (token) return token;
        const refreshed = await authManager.refresh().catch(() => false);
        return refreshed ? authManager.getAccessToken() : null;
      },
      refreshAccessToken: () => (isSignedIn() ? authManager.refresh().catch(() => false) : Promise.resolve(false)),
      fetch: outboundFetch,
      socketOptions: async (url) => ({ agent: await createOutboundHttpAgent(url) }),
      logger,
    },
  });
  host = next;
  configureGithubAppRefresh(credential => next.refreshGithubAuthorization(credential));
  let ownerGeneration = authManager.getAuthState().ownerGeneration;
  stopWatchingAuth = authManager.onAuthStateChange((state) => {
    const changed = ownerGeneration !== state.ownerGeneration || !state.isAuthenticated;
    ownerGeneration = state.ownerGeneration;
    next.authChanged(changed);
  });
  const onSystemResume = () => {
    next.checkConnectionHealth();
  };
  if (typeof powerMonitor?.on === 'function') {
    try {
      powerMonitor.on('resume', onSystemResume);
      stopWatchingPower = () => powerMonitor.removeListener('resume', onSystemResume);
    } catch (error) {
      logger.warn?.('[schedule-webhook] power monitor unavailable for resume check', { error: String(error) });
    }
  }
  try {
    await next.start();
  } catch (error) {
    if (host === next) {
      try {
        await stopScheduleWebhooks();
      } catch (stopError) {
        logger.warn?.('[schedule-webhook] failed startup cleanup failed', { error: String(stopError) });
      }
    }
    throw error;
  }
}

export async function stopScheduleWebhooks(): Promise<void> {
  generation += 1;
  const current = host;
  host = null;
  stopWatchingAuth?.();
  stopWatchingAuth = null;
  stopWatchingPower?.();
  stopWatchingPower = null;
  await current?.stop();
}

export function getScheduleWebhookHost(): ScheduleWebhookHost | null {
  return host;
}

export function scheduleWebhookReceiver(): ScheduleWebhookReceiver {
  return host?.receiver() ?? 'unavailable';
}
