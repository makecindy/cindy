import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { CreateProjectFromTaskResult } from '../../../desktop/src/shared/projectsRoot.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { Wave4DeviceOpsServices } from './wiring/wave4-device-ops.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly captureTaskSharing: Wave4DeviceOpsServices['captureWave4'];
  }
}

const channels = [
  'create-project-from-task:create',
  'device-share:manage',
  'device-share:prepare-project',
  'maker:session:enable-orca',
  'maker:shared-task',
  'shared-task:account',
] as const;

export const wave4TaskSharingFamily = {
  family: 'wave4-task-sharing',
  ports: { captureTaskSharing: 'eager' },
  bind(ctx) {
    const bindings: Record<string, HostIpcBinding> = {};
    for (const name of channels) {
      bindings[name] = (args, request) => {
        const operation = ctx.captureTaskSharing?.(request)?.operation('taskSharing', name);
        if (!operation) throwIpcError('PRECONDITION_FAILED', 'Task sharing operation unavailable');
        return operation(args);
      };
    }
    return bindings;
  },
  replyChannels: channels,
  replyScope(ctx) {
    const owner = ctx.localDbAdmission.readOwnerStamp();
    return () => !ctx.localDbAdmission.isOwnerBoundaryPending() &&
      matchesHostIpcOwnerStamp(owner, ctx.localDbAdmission.readOwnerStamp());
  },
  resultFields: {
    'create-project-from-task:create': {
      result: {
        workingDir: 'required',
        session: 'required',
        movedEntries: 'required',
      } satisfies ResultFields<CreateProjectFromTaskResult>,
      'result.session': {
        workingDir: 'required',
        projectDir: 'required',
      } satisfies ResultFields<CreateProjectFromTaskResult['session']>,
    },
  },
} satisfies HostFamilyAssembly;
