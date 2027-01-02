import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireSessionHistoryOps } from './wiring/session-history-ops.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly crossAgent?: ReturnType<typeof wireSessionHistoryOps>['crossAgent'];
  }
}

export const sessionHistoryOps = {
  family: 'session-history-ops',
  ports: { crossAgent: 'lazy' },
  resultFields: {
    'maker:cross-agent:convert': { result: { total: 'required', successCount: 'required', skippedCount: 'required', failedCount: 'required' } },
    'maker:cross-agent:detect': { result: { items: 'required' } },
  },
  bind(ctx) {
    const executor = () => ctx.crossAgent ?? throwIpcError('PRECONDITION_FAILED', 'Original project conversion writer unavailable');
    return {
      'maker:cross-agent:convert': (args, request) => executor().convert(request, args),
      'maker:cross-agent:detect': (args, request) => executor().detect(request, args),
    };
  },
} satisfies HostFamilyAssembly;
