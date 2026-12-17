import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireSessionMutations } from './wiring/session-mutations.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly sessionCompact?: ReturnType<typeof wireSessionMutations>['sessionCompact'];
    readonly sessionBranches?: ReturnType<typeof wireSessionMutations>['sessionBranches'];
  }
}

export const sessionMutations = {
  family: 'session-mutations',
  ports: { sessionCompact: 'lazy', sessionBranches: 'lazy' },
  resultFields: {},
  bind(ctx) {
    const branches = () => ctx.sessionBranches ?? throwIpcError('PRECONDITION_FAILED', 'Original session history writer unavailable');
    return {
      'maker:compact-session': (args, request) => {
        const execute = ctx.sessionCompact;
        if (!execute) throwIpcError('PRECONDITION_FAILED', 'Original session compaction writer unavailable');
        return execute(request, args);
      },
      'maker:fork': (args, request) => branches().fork(request, args),
      'maker:side-chat:v1': (args, request) => branches().sideChat(request, args),
      'maker:fork-strip-encrypted': (args, request) => branches().forkStripEncrypted(request, args),
    };
  },
} satisfies HostFamilyAssembly;
