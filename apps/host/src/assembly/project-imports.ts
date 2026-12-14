import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import {
  PROJECT_IMPORTS_CANCEL_CHANNEL,
  PROJECT_IMPORTS_CHANGED_CHANNEL,
  PROJECT_IMPORTS_DISMISS_CHANNEL,
  PROJECT_IMPORTS_LIST_CHANNEL,
  type ProjectCloneProgress,
  type ProjectDirectory,
  type ProjectImportJob,
} from '@cindy/maker-shared/project-alias-sync';
import {
  abortAllProjectImports,
  cancelProjectImport,
  dismissProjectImport,
  listProjectImports,
  subscribeProjectImportRegistered,
  subscribeProjectImportsChanged,
} from '../../../desktop/src/main/projectImportCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcResultFields, ResultFields } from '../ipc-bindings/index.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';

export interface HostProjectImportsAssemblyPorts {
  readonly onOwnerStop: (listener: () => void) => (() => void) | void;
}

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly projectImports?: HostProjectImportsAssemblyPorts;
  }
}

const projectDirectoryFields = {
  path: 'required',
  access: 'required',
} as const satisfies ResultFields<ProjectDirectory>;

const projectCloneProgressFields = {
  phase: 'required',
  percent: 'optional',
  done: 'optional',
  total: 'optional',
  bytes: 'optional',
  bytesText: 'optional',
  rateText: 'optional',
} as const satisfies ResultFields<ProjectCloneProgress>;

const projectImportJobFields = {
  id: 'required',
  name: 'required',
  icon: 'required',
  repositoryUrl: 'required',
  directory: 'required',
  explicitDirectory: 'optional',
  importParent: 'optional',
  directories: 'optional',
  notificationsMuted: 'optional',
  shallow: 'optional',
  status: 'required',
  startedAt: 'required',
  updatedAt: 'required',
  finishedAt: 'optional',
  progress: 'optional',
  createdProjectKey: 'optional',
  errorCode: 'optional',
  errorDetail: 'optional',
} as const satisfies ResultFields<ProjectImportJob>;

const okFields = {
  ok: 'required',
} as const;

const PROJECT_IMPORTS_RESULT_FIELDS: HostIpcResultFields = {
  [PROJECT_IMPORTS_CANCEL_CHANNEL]: { result: okFields },
  [PROJECT_IMPORTS_DISMISS_CHANNEL]: { result: okFields },
  [PROJECT_IMPORTS_LIST_CHANNEL]: {
    'result[]': projectImportJobFields,
    'result[].directories[]': projectDirectoryFields,
    'result[].progress': projectCloneProgressFields,
  },
};

let detachActiveBridge: (() => void) | null = null;

export function detachHostProjectImportsBridgeForTests(): void {
  detachActiveBridge?.();
  detachActiveBridge = null;
}

function attachProjectImportsBridge(ctx: HostAssemblyContext): void {
  detachActiveBridge?.();
  const unsubscribeChanged = subscribeProjectImportsChanged(({ ownerStamp, jobs }) => {
    ctx.publish({
      type: 'plugin_push',
      channel: PROJECT_IMPORTS_CHANGED_CHANNEL,
      payload: { jobs },
      ownerStamp,
    });
  });
  const unsubscribeRegistered = subscribeProjectImportRegistered(() => {
    ctx.publish({ type: 'project_aliases_changed', catalogChanged: true });
  });
  const unsubscribeOwnerStop = ctx.projectImports?.onOwnerStop?.(() => {
    void abortAllProjectImports();
  });
  detachActiveBridge = () => {
    unsubscribeChanged();
    unsubscribeRegistered();
    if (typeof unsubscribeOwnerStop === 'function') {
      unsubscribeOwnerStop();
    }
  };
}

export const projectImportsAssembly = {
  family: 'project-imports',
  ports: { projectImports: 'lazy' },
  nativeOwnerPushChannels: [{ channel: PROJECT_IMPORTS_CHANGED_CHANNEL, stampedOnly: true }],
  replyChannels: [
    PROJECT_IMPORTS_CANCEL_CHANNEL,
    PROJECT_IMPORTS_DISMISS_CHANNEL,
    PROJECT_IMPORTS_LIST_CHANNEL,
  ],
  replyScope: (ctx) => {
    const owner = ctx.localDbAdmission.readOwnerStamp();
    return () =>
      !ctx.localDbAdmission.isOwnerBoundaryPending() &&
      matchesHostIpcOwnerStamp(owner, ctx.localDbAdmission.readOwnerStamp());
  },
  resultFields: PROJECT_IMPORTS_RESULT_FIELDS,
  bind(ctx) {
    attachProjectImportsBridge(ctx);
    const assertOwner = (callOwner: Parameters<typeof matchesHostIpcOwnerStamp>[0]) => {
      if (
        ctx.localDbAdmission.isOwnerBoundaryPending() ||
        !matchesHostIpcOwnerStamp(callOwner, ctx.localDbAdmission.readOwnerStamp())
      ) {
        throwIpcError('OWNER_CHANGED', 'The active account changed');
      }
    };
    return {
      [PROJECT_IMPORTS_LIST_CHANNEL]: async (_args, call) => {
        assertOwner(call.owner);
        return listProjectImports();
      },
      [PROJECT_IMPORTS_CANCEL_CHANNEL]: async ([input], call) => {
        ctx.localDbAdmission.assertWritable();
        assertOwner(call.owner);
        return cancelProjectImport(input);
      },
      [PROJECT_IMPORTS_DISMISS_CHANNEL]: async ([input], call) => {
        ctx.localDbAdmission.assertWritable();
        assertOwner(call.owner);
        return dismissProjectImport(input);
      },
    };
  },
} satisfies HostFamilyAssembly;
