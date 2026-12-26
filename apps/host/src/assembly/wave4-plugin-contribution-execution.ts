import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { CONTRIBUTION_TRANSFER_RESULT_FIELDS } from '../ipc-bindings/plugin-author.js';
import type { HostIpcHandlerContext, HostIpcResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireWave4PluginLifecycle } from './wiring/wave4-plugin-lifecycle.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly captureContributionExecution?: ReturnType<typeof wireWave4PluginLifecycle>['captureContributionExecution'];
  }
}

const preparedFields = Object.fromEntries(Object.entries(CONTRIBUTION_TRANSFER_RESULT_FIELDS)
  .filter(([at]) => at.startsWith('result.prepared'))
  .map(([at, fields]) => [at.replace('result.prepared', 'result'), fields])) as HostIpcResultFields[string];

export const wave4PluginContributionExecution = {
  family: 'wave4-plugin-contribution-execution',
  ports: { captureContributionExecution: 'lazy' },
  resultFields: {
    'plugin-contributions:prepare': preparedFields,
    'plugin-contributions:submit': CONTRIBUTION_TRANSFER_RESULT_FIELDS,
  },
  bind: ctx => Object.fromEntries(HOST_IPC_FAMILIES['wave4-plugin-contribution-execution'].map(({ channel }) => [
    channel, (args: readonly unknown[], request: HostIpcHandlerContext) => {
      const invoke = ctx.captureContributionExecution?.(request, channel);
      if (!invoke) throwIpcError('PRECONDITION_FAILED', 'Original contribution executor unavailable');
      return invoke(args[0]);
    },
  ])),
} satisfies HostFamilyAssembly;
