import { OBSERVE_TASK_WRITE, RETRY_TASK_WRITE } from '../../../../packages/maker-shared/src/hostIpcEntries/pluginTaskRecovery.js';
import type { ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { wirePluginTaskRecovery } from './wiring/plugin-task-recovery.js';

type Source = ReturnType<typeof wirePluginTaskRecovery>;
declare module './family-ports.js' {
  interface HostFamilySources extends Source {}
}

const fields = {
  granted: 'required', available: 'required', mode: 'optional',
} satisfies ResultFields<Awaited<ReturnType<Source['recoverTaskWriteAccess']>>>;

export const pluginTaskRecoveryFamily = {
  family: 'plugin-task-recovery',
  ports: { recoverTaskWriteAccess: 'lazy' },
  resultFields: {
    [OBSERVE_TASK_WRITE]: { result: fields },
    [RETRY_TASK_WRITE]: { result: fields },
  },
  bind: ctx => ({
    [OBSERVE_TASK_WRITE]: (args, request) => ctx.recoverTaskWriteAccess(OBSERVE_TASK_WRITE, args, request),
    [RETRY_TASK_WRITE]: (args, request) => ctx.recoverTaskWriteAccess(RETRY_TASK_WRITE, args, request),
  }),
} satisfies HostFamilyAssembly;
