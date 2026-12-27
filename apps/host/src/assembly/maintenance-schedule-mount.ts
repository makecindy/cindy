import { createScheduleTemplateTarget } from '../agent/maintenance/scheduleTemplateCore.js';
import { templateCreateChannel } from '../../../desktop/src/main/maker-ipc/scheduleTemplateCreateCore.js';
import { MAKER_SCHEDULE_RESULT_FIELDS } from '../ipc-bindings/maker-schedule.js';
import type { Maker, MemoryResetResult } from '@cindy/maker-core';
import type { ScheduleWebhookStatus } from '../../../desktop/src/main/scheduler-host/webhook/scheduleWebhookCore.js';
import type { PluginEventSourceStatus } from '../../../desktop/src/main/scheduler-host/webhook/pluginEvents.js';
import type { WebhookAccountEndpoint, WebhookAccountOverview } from '../../../desktop/src/shared/webhookAccount.js';
import type { WorktreeProvisioningProgress, WorktreeProvisioningSnapshot } from '../../../desktop/src/shared/worktreeProvisioning.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createMemoryResetCore } from '../agent/maintenance/memoryMaintenanceCore.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { createMaintenanceServices } from './maintenance-services.js';

type Captured = NonNullable<ReturnType<ReturnType<typeof createMaintenanceServices>['capture']>>;
type WebhookOperations = NonNullable<ReturnType<Captured['webhookReceiver']>>['operations'];

export interface MaintenanceScheduleMountSources {
  capture(): Captured | null;
  getMaker(): Maker | null;
}

declare module './family-ports.js' {
  interface HostFamilySources { readonly maintenanceScheduleMount: MaintenanceScheduleMountSources; }
}

const WEBHOOK_CHANNELS = [
  'maker:schedule:webhook-account', 'maker:schedule:webhook-receiver', 'maker:schedule:webhook-release',
  'maker:schedule:webhook-restore', 'maker:schedule:webhook-rotate-url', 'maker:schedule:webhook-set-secret',
  'maker:schedule:webhook-status',
] as const satisfies readonly (keyof WebhookOperations)[];

export function withScheduleTemplate<T extends object>(operations: T, capture: MaintenanceScheduleMountSources['capture']) {
  return { ...operations, [templateCreateChannel]: createScheduleTemplateTarget(capture).device };
}

export function bindMaintenanceScheduleMount(sources: () => MaintenanceScheduleMountSources): Record<string, HostIpcBinding> {
  const captured = () => {
    const current = sources().capture();
    if (!current) throwIpcError('PRECONDITION_FAILED', 'Maintenance writer admission is required');
    return current;
  };
  const maker = () => {
    const current = sources().getMaker();
    if (!current) throwIpcError('PRECONDITION_FAILED', 'Agent runtime is unavailable');
    return current;
  };
  const webhook = (channel: typeof WEBHOOK_CHANNELS[number]): HostIpcBinding => async args => {
    const current = captured();
    const plugins = channel === 'maker:schedule:webhook-status' && await current.isPluginEventSchedule(args[0]);
    const receiver = current.webhookReceiver(plugins ? 'plugins' : 'webhooks');
    if (!receiver) throwIpcError('PRECONDITION_FAILED', 'Schedule webhooks are unavailable');
    await (plugins ? receiver.startPlugins() : receiver.start());
    const operation = receiver.operations[channel] as (...input: unknown[]) => Promise<unknown>;
    return operation(...args);
  };
  return {
    [templateCreateChannel]: async (args, request) => {
      const { groupDelivery: _groupDelivery, ...schedule } = await createScheduleTemplateTarget(captured).native(args, request);
      return schedule;
    },
    ...Object.fromEntries(WEBHOOK_CHANNELS.map(channel => [channel, webhook(channel)])),
    'maker:memory:reset': async ([kind]) => {
      const current = captured();
      const reset = createMemoryResetCore({ async withLease(_channel, run) {
        const result = await run({ assertCurrent: current.assertCurrent });
        current.deliver();
        return result;
      } }, maker);
      return reset(kind);
    },
    'worktree:provisioning:retry': async ([sessionId]) => {
      if (typeof sessionId !== 'string' || !sessionId.trim()) throwIpcError('INVALID_PARAMS', 'sessionId required');
      const retry = captured().retryProvisioning;
      if (!retry) throwIpcError('PRECONDITION_FAILED', 'Worktree provisioning service is not ready');
      return retry(sessionId.trim());
    },
    'worktree:provisioning:record-failure': async ([input]) => {
      const record = captured().recordProvisioningFailure;
      if (!record) throwIpcError('PRECONDITION_FAILED', 'Worktree provisioning service is not ready');
      return record(input);
    },
    'worktree:provisioning:dismiss': async ([sessionId]) => {
      const dismiss = captured().dismissProvisioning;
      if (!dismiss) throwIpcError('PRECONDITION_FAILED', 'Worktree provisioning service is not ready');
      return dismiss(sessionId);
    },
  };
}

const webhookStatus = {
  receiver: 'required', url: 'optional', hasSecret: 'required', lastReceivedAt: 'optional', received: 'required',
  ignored: 'required', dispatched: 'optional', maxRuns: 'optional', limitReachedAt: 'optional', connected: 'optional',
  problem: 'optional', quotaLimit: 'optional', quotaResetAt: 'optional', plugins: 'optional',
} as const satisfies ResultFields<ScheduleWebhookStatus>;
const pluginSource = {
  plugin: 'required', state: 'required', reportedAt: 'optional', lastEventAt: 'optional',
} as const satisfies ResultFields<PluginEventSourceStatus>;
const endpoint = {
  id: 'required', url: 'required', scheduleId: 'required', scheduleName: 'required', deviceId: 'required',
  deviceName: 'required', currentDevice: 'required', status: 'required', lastReceivedAt: 'required',
} as const satisfies ResultFields<WebhookAccountEndpoint>;
const snapshot = {
  sessionId: 'required', status: 'required', stage: 'optional', name: 'optional', startedAt: 'required',
  progress: 'optional', error: 'optional', interruptedOnRestart: 'optional',
} as const satisfies ResultFields<WorktreeProvisioningSnapshot>;
const progress = {
  phase: 'required', percent: 'optional', filesDone: 'optional', filesTotal: 'optional', bytesText: 'optional',
} as const satisfies ResultFields<WorktreeProvisioningProgress>;
const provisioningFields = {
  result: { ok: 'required', snapshot: 'optional', errorCode: 'optional', message: 'optional' },
  'result.snapshot': snapshot,
  'result.snapshot.progress': progress,
} as const;
export const maintenanceScheduleMountFamily = {
  ports: { maintenanceScheduleMount: 'lazy' },
  family: 'maintenance-schedule-mount',
  resultFields: {
    [templateCreateChannel]: MAKER_SCHEDULE_RESULT_FIELDS['maker:schedule:create'],
    'maker:schedule:webhook-account': {
      result: { used: 'required', limit: 'required', endpoints: 'required' } satisfies ResultFields<WebhookAccountOverview>,
      'result.endpoints[]': endpoint,
    },
    'maker:schedule:webhook-rotate-url': { result: { url: 'required' } },
    'maker:schedule:webhook-set-secret': { result: { secret: 'optional' } },
    'maker:schedule:webhook-status': { result: webhookStatus, 'result.plugins[]': pluginSource },
    'maker:memory:reset': {
      result: { removedEntries: 'optional', removedBytes: 'optional' } satisfies ResultFields<MemoryResetResult>,
    },
    'worktree:provisioning:retry': provisioningFields,
    'worktree:provisioning:record-failure': provisioningFields,
    'worktree:provisioning:dismiss': provisioningFields,
  },
  bind: ctx => bindMaintenanceScheduleMount(() => ctx.maintenanceScheduleMount),
} satisfies HostFamilyAssembly;
