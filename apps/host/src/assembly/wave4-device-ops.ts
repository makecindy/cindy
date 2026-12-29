import { matchesHostIpcOwnerStamp, VIEWER_RELAY_IPC, SETUP_HOST_EXECUTION_CHANNEL } from '@cindy/maker-shared/host-ipc-registry';
import type { AndroidAdbPreparationState, AndroidConnectedDevice, AndroidStatusSummary } from '@cindy/mcps';
import type { SetupMigrationChecklistItem, SetupMigrationFirstRunGuide, SetupMigrationPlan,
  SetupMigrationPreviewSummary, SetupMigrationSource, SetupMigrationState } from '../../../desktop/src/shared/setupMigration.js';
import type { TaskExportDirectoryState } from '../../../desktop/src/shared/taskExportDirectory.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { CindyPackageReceipt } from '../agent/wave4/cindyFileImportCore.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { savedSettingsFamily } from './saved-settings.js';
import type { SharedWiringServices } from './wiring/services.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly captureDeviceOps?: SharedWiringServices['captureWave4'];
  }
}

const channels = [
  'cindy-files:open',
  'maker:android:prepare-adb', 'maker:android:set-adb-path', 'maker:android:set-default-device', 'maker:android:status',
  'setup-migration:dismiss', 'setup-migration:first-run-guide', 'setup-migration:preview', 'setup-migration:sources',
  'task-copy:request', 'task-export-directory:reset', 'task-management:request',
] as const;
const settings = savedSettingsFamily.resultFields['maker:android:get-config'];
const preparation = {
  supported: 'required', ready: 'required', platform: 'required', path: 'required', source: 'required', error: 'optional',
} satisfies ResultFields<AndroidAdbPreparationState>;

const source = {
  deviceId: 'required', name: 'required', platform: 'required', online: 'required', lastSeenAt: 'required', unavailable: 'optional',
} satisfies ResultFields<SetupMigrationSource>;

function deviceOperation(ctx: HostAssemblyContext, name: string): HostIpcBinding {
  return (args, request) => {
    const operation = ctx.captureDeviceOps?.(request)?.operation('deviceOps', name);
    if (!operation) throwIpcError('PRECONDITION_FAILED', 'Device operation unavailable');
    return operation(args);
  };
}

export const wave4DeviceOpsFamily = {
  family: 'wave4-device-ops',
  ports: { captureDeviceOps: 'eager' },
  bind(ctx) {
    const bindings: Record<string, HostIpcBinding> = {};
    for (const name of channels) bindings[name] = deviceOperation(ctx, name);
    return bindings;
  },
  nativeInternal: ctx => ({
    [VIEWER_RELAY_IPC.channel]: deviceOperation(ctx, VIEWER_RELAY_IPC.channel),
    [SETUP_HOST_EXECUTION_CHANNEL]: deviceOperation(ctx, SETUP_HOST_EXECUTION_CHANNEL),
  }),
  replyChannels: channels,
  replyScope(ctx) {
    const owner = ctx.localDbAdmission.readOwnerStamp();
    return () => !ctx.localDbAdmission.isOwnerBoundaryPending() &&
      matchesHostIpcOwnerStamp(owner, ctx.localDbAdmission.readOwnerStamp());
  },
  resultFields: {
    'cindy-files:open': {
      'result|0': { type: 'required', packageSha256: 'required' } satisfies ResultFields<Extract<CindyPackageReceipt, { type: 'plugin' }>>,
      'result|1': { type: 'required', names: 'required' } satisfies ResultFields<Extract<CindyPackageReceipt, { type: 'theme' }>>,
      'result|2': { type: 'required' } satisfies ResultFields<Exclude<CindyPackageReceipt, { type: 'plugin' | 'theme' }>>,
    },
    'maker:android:prepare-adb': { result: preparation },
    'maker:android:set-adb-path': settings,
    'maker:android:set-default-device': settings,
    'maker:android:status': {
      result: {
        adb_available: 'required', adb_path: 'required', adb_path_source: 'optional', adb_preparation: 'optional',
        version: 'required', devices: 'required', default_device_serial: 'optional',
        configured_default_device_serial: 'optional', issue: 'optional', error: 'optional',
      } satisfies ResultFields<AndroidStatusSummary>,
      'result.adb_preparation': preparation,
      'result.devices[]': {
        device_serial: 'required', state: 'required', product: 'optional', model: 'optional', device: 'optional',
        transport_id: 'optional', usb: 'optional',
      } satisfies ResultFields<AndroidConnectedDevice>,
    },
    'setup-migration:dismiss': {
      result: { lastRun: 'required', pendingMigrationOffer: 'optional' } satisfies ResultFields<SetupMigrationState>,
      'result.lastRun': {
        sourceName: 'required', finishedAt: 'required', checklist: 'required',
      } satisfies ResultFields<NonNullable<SetupMigrationState['lastRun']>>,
      'result.lastRun.checklist[]': {
        id: 'required', kind: 'required', label: 'required', ref: 'optional', details: 'optional', done: 'optional',
        mcpCredentialsCopied: 'optional', providerConnectionCopied: 'optional', sshAddedUnverified: 'optional',
      } satisfies ResultFields<SetupMigrationChecklistItem>,
    },
    'setup-migration:first-run-guide': {
      result: {
        show: 'required', migration: 'required', legacyMigrated: 'required', hasOtherDesktops: 'optional',
        recommendedSource: 'optional', otherDesktops: 'optional',
      } satisfies ResultFields<SetupMigrationFirstRunGuide>,
      'result.otherDesktops[]': source,
      'result.recommendedSource': {
        deviceId: 'required', name: 'required', platform: 'required', plugins: 'required', skills: 'required',
        providers: 'required', mcpServers: 'required', sshHosts: 'required', settings: 'required',
      } satisfies ResultFields<SetupMigrationPreviewSummary>,
    },
    'setup-migration:preview': { result: { planId: 'required' } satisfies ResultFields<Pick<SetupMigrationPlan, 'planId'>> },
    'setup-migration:sources': { 'result[]': source },
    'task-export-directory:reset': {
      result: { path: 'required', exists: 'required', unreadable: 'required' } satisfies ResultFields<TaskExportDirectoryState>,
    },
    'task-management:request': {
      'result|0': { enabled: 'required', days: 'required' },
      'result|1': { candidateCount: 'required', keptCount: 'required', lastCheckAt: 'required' },
      'result|2': { restored: 'required' },
    },
  },
} satisfies HostFamilyAssembly;
