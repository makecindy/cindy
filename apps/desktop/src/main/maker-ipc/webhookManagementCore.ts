import type { Schedule, Scheduler } from '@cindy/maker-scheduler';
import type { ScheduleWebhookCore, ScheduleWebhookReceiver } from '../scheduler-host/webhook/scheduleWebhookCore.js';
import { requireString, throwIpcError } from '../utils/ipcValidate.js';

export function createWebhookManagementCore(deps: {
  withScheduler<T>(work: (deps: { scheduler: Pick<Scheduler, 'get'> }) => Promise<T>): Promise<T>;
  getScheduleWebhookHost(): ScheduleWebhookCore | null;
  scheduleWebhookReceiver(): ScheduleWebhookReceiver;
  isDeviceLinkInvoke(): boolean;
  assertCurrent?(): void;
}) {
  const { withScheduler, getScheduleWebhookHost, scheduleWebhookReceiver, isDeviceLinkInvoke } = deps;
  const manageWebhooks = async <T>(run: (host: ScheduleWebhookCore) => Promise<T>): Promise<T> => {
    const host = getScheduleWebhookHost();
    if (!host) throwIpcError('INTERNAL', 'WEBHOOK_MANAGEMENT_UNAVAILABLE');
    deps.assertCurrent?.();
    try {
      return await run(host);
    } catch (error) {
      deps.assertCurrent?.();
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      const message = error instanceof Error ? error.message : '';
      const known = ['WEBHOOK_ENDPOINT_LIMIT', 'WEBHOOK_ENDPOINT_RELEASED', 'WEBHOOK_ACCOUNT_REQUIRED',
        'WEBHOOK_MANAGEMENT_UNAVAILABLE', 'WEBHOOK_ACCOUNT_CHANGED'];
      throwIpcError('INTERNAL', typeof code === 'string' && known.includes(code) ? code
        : known.includes(message) ? message : 'WEBHOOK_MANAGEMENT_FAILED');
    }
  };
  const withWebhookHost = <T>(id: unknown, run: (host: ScheduleWebhookCore, schedule: Schedule) => Promise<T>) => {
    const scheduleId = requireString(id, 'id');
    if (isDeviceLinkInvoke()) throwIpcError('INVALID_PARAMS', 'Webhook endpoints can only be managed on the computer running this schedule');
    return withScheduler(async ({ scheduler }) => {
      const schedule = await scheduler.get(scheduleId);
      if (!schedule) throwIpcError('NOT_FOUND', `Schedule not found: ${scheduleId}`);
      const host = getScheduleWebhookHost();
      if (!host) throwIpcError('INTERNAL', 'Schedule webhooks are not running');
      deps.assertCurrent?.();
      try {
        return await run(host, schedule);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message === 'WEBHOOK_SECRET_INVALID' || message === 'WEBHOOK_UNSIGNED') throwIpcError('INVALID_PARAMS', message);
        throw error;
      }
    });
  };

  return {
    status: async (id: unknown) => {
      const scheduleId = requireString(id, 'id');
      return withScheduler(async ({ scheduler }) => {
        const schedule = await scheduler.get(scheduleId);
        deps.assertCurrent?.();
        await getScheduleWebhookHost()?.refreshStatus();
        deps.assertCurrent?.();
        return schedule ? getScheduleWebhookHost()?.status(schedule) ?? null : null;
      });
    },
    receiver: async () => scheduleWebhookReceiver(),
    account: async () => {
      const result = await manageWebhooks((host) => host.accountOverview());
      deps.assertCurrent?.();
      return result;
    },
    release: (id: unknown) => {
      const endpointId = requireString(id, 'id');
      if (!/^whk_[A-Za-z0-9_-]{1,128}$/.test(endpointId)) throwIpcError('INVALID_PARAMS', 'Invalid endpoint id');
      return manageWebhooks((host) => host.releaseEndpoint(endpointId));
    },
    restore: (id: unknown) => {
      const scheduleId = requireString(id, 'id');
      return withScheduler(async ({ scheduler }) => {
        const schedule = await scheduler.get(scheduleId);
        if (!schedule) throwIpcError('NOT_FOUND', 'Schedule not found');
        return manageWebhooks((host) => host.restoreEndpoint(schedule));
      });
    },
    setSecret: async (id: unknown, secret: unknown) => {
      if (secret !== undefined && typeof secret !== 'string') throwIpcError('INVALID_PARAMS', 'secret must be a string');
      return withWebhookHost(id, (host, schedule) => host.setSecret(schedule, secret === undefined ? undefined : secret.trim()));
    },
    rotateUrl: async (id: unknown) =>
      withWebhookHost(id, (host, schedule) => host.rotateUrl(schedule)),
  };
}
