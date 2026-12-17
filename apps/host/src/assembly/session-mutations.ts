import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireSessionMutations } from './wiring/session-mutations.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly sessionCompact?: ReturnType<typeof wireSessionMutations>['sessionCompact'];
  }
}

export const sessionMutations = {
  family: 'session-mutations',
  ports: { sessionCompact: 'lazy' },
  resultFields: {},
  bind(ctx) {
    return {
      'maker:compact-session': (args, request) => {
        const execute = ctx.sessionCompact;
        if (!execute) throwIpcError('PRECONDITION_FAILED', 'Original session compaction writer unavailable');
        return execute(request, args);
      },
    };
  },
} satisfies HostFamilyAssembly;
