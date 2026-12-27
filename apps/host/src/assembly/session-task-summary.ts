import { sessionTaskSummaryIpcBindings, type SessionTaskSummaryIpcPorts } from '../ipc-bindings/session-task-summary.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

declare module './family-ports.js' {
  interface HostFamilySources { readonly sessionTaskSummary: SessionTaskSummaryIpcPorts; }
}

export const sessionTaskSummaryFamily = {
  ports: { sessionTaskSummary: 'lazy' },
  family: 'session-task-summary',
  resultFields: {
    'maker:session-recap': {
      result: { recap: 'required' },
      'result.recap': { revision: 'required', text: 'required' },
    },
  },
  bind: ctx => sessionTaskSummaryIpcBindings(ctx.sessionTaskSummary),
  replyChannels: ['local-db:sessions:set-pinned-card-summaries', 'maker:session-recap'],
  replyScope: () => captureReplyIdentity(),
} satisfies HostFamilyAssembly;
