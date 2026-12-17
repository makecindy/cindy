import { CLOUD_CLIENT_CHANNELS } from '../../../desktop/src/shared/cloudSettingsChannels.js';
import type { CloudUpgradeOperation } from '../../../desktop/src/shared/cloudInstanceControl.js';
import type { CloudClientOpen } from '../../../desktop/src/shared/cloudSettingsClient.js';
import { cloudSettingsSessionChannels } from '../agent/presweep/cloudSettingsSessionOwner.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';

type CloudSettingsChannel = typeof cloudSettingsSessionChannels[number];

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly captureCloudSettingsOperation: (request: HostIpcHandlerContext, channel: CloudSettingsChannel) =>
      (args: readonly unknown[]) => Promise<unknown>;
  }
}

const opened = {
  runtimeId: 'required', domains: 'required', readBatch: 'optional', managementV1: 'optional', resultWait: 'optional',
  resourceCpuCores: 'optional', handle: 'required', instanceId: 'required', deviceId: 'required', ownerGeneration: 'required',
} as const satisfies ResultFields<CloudClientOpen>;

const upgradeOperation = {
  operationId: 'required', phase: 'required', active: 'required', updatedAtMs: 'required',
} as const satisfies ResultFields<CloudUpgradeOperation>;

export const wave4CloudWindowsAssembly = {
  family: 'wave4-cloud-windows',
  ports: { captureCloudSettingsOperation: 'lazy' },
  resultFields: {
    [CLOUD_CLIENT_CHANNELS.open]: { result: opened },
    [CLOUD_CLIENT_CHANNELS.instanceUpgrade]: { result: upgradeOperation },
  },
  bind(ctx) {
    return Object.fromEntries(cloudSettingsSessionChannels.map(channel => [channel,
      ((args, request) => ctx.captureCloudSettingsOperation(request, channel)(args)) satisfies HostIpcBinding]));
  },
} satisfies HostFamilyAssembly;
