import { CLOUD_CLIENT_CHANNELS } from '../../../desktop/src/shared/cloudSettingsChannels.js';
import { CLOUD_LOGIN_WINDOW, type CloudLoginWindowState } from '../../../desktop/src/shared/cloudLoginWindow.js';
import type { CloudUpgradeOperation } from '../../../desktop/src/shared/cloudInstanceControl.js';
import type { CloudInstanceLoginView } from '../../../desktop/src/shared/cloudInstanceLogin.js';
import type { CloudClientOpen } from '../../../desktop/src/shared/cloudSettingsClient.js';
import { cloudSettingsSessionChannels } from '../agent/presweep/cloudSettingsSessionOwner.js';
import {
  cloudLoginHostChannels,
  type CloudLoginHostOpenResult,
  type CloudLoginHostStepResult,
  type CloudLoginTarget,
} from '../agent/wave4/cloudLoginHostCore.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';

const wave4CloudWindowChannels = Object.freeze([
  ...cloudLoginHostChannels,
  ...cloudSettingsSessionChannels,
] as const);

type Wave4CloudWindowChannel = typeof wave4CloudWindowChannels[number];

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly captureCloudSettingsOperation: (request: HostIpcHandlerContext, channel: Wave4CloudWindowChannel) =>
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

const loginTarget = {
  deviceId: 'required', name: 'required', ordinal: 'required',
} as const satisfies ResultFields<CloudLoginTarget>;

const loginOpen = {
  generation: 'required', target: 'required', reused: 'required',
} as const satisfies ResultFields<CloudLoginHostOpenResult>;

const loginWindowState = {
  generation: 'required', target: 'required',
} as const satisfies ResultFields<CloudLoginWindowState>;

const loginView = {
  handle: 'required', state: 'required', complete: 'required',
  captchaChallengeUrl: 'optional', errorCode: 'optional', retryAt: 'optional',
} as const satisfies ResultFields<CloudInstanceLoginView>;

const loginStep = {
  view: 'required', completed: 'required', openExternalUrl: 'optional',
} as const satisfies ResultFields<CloudLoginHostStepResult>;

export const wave4CloudWindowsAssembly = {
  family: 'wave4-cloud-windows',
  ports: { captureCloudSettingsOperation: 'lazy' },
  resultFields: {
    [CLOUD_LOGIN_WINDOW.open]: { result: loginOpen, 'result.target': loginTarget },
    [CLOUD_LOGIN_WINDOW.ready]: { result: loginWindowState, 'result.target': loginTarget },
    [CLOUD_LOGIN_WINDOW.start]: { result: loginView },
    [CLOUD_LOGIN_WINDOW.dispatch]: { result: loginStep, 'result.view': loginView },
    [CLOUD_LOGIN_WINDOW.poll]: { result: loginStep, 'result.view': loginView },
    [CLOUD_CLIENT_CHANNELS.open]: { result: opened },
    [CLOUD_CLIENT_CHANNELS.instanceUpgrade]: { result: upgradeOperation },
  },
  bind(ctx) {
    return Object.fromEntries(wave4CloudWindowChannels.map(channel => [channel,
      ((args, request) => ctx.captureCloudSettingsOperation(request, channel)(args)) satisfies HostIpcBinding]));
  },
} satisfies HostFamilyAssembly;
