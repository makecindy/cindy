import {
  createSessionReadBindings, SESSION_READ_CHANNELS, SESSION_READS_RESULT_FIELDS, type HostSessionReadPorts,
} from '../ipc-bindings/session-reads.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

declare module './family-ports.js' {
  interface HostFamilySources { readonly sessionReads: HostSessionReadPorts; }
}

export const sessionReadsAssembly = {
  ports: { sessionReads: 'lazy' },
  family: 'session-reads',
  resultFields: SESSION_READS_RESULT_FIELDS,
  bind: ctx => createSessionReadBindings(ctx.sessionReads),
  replyChannels: SESSION_READ_CHANNELS,
  replyScope: () => captureReplyIdentity(),
} satisfies HostFamilyAssembly;
