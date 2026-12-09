import { GHOSTS_RESULT_FIELDS, ghostsIpcBindings } from '../ipc-bindings/ghosts.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export const ghostsFamily: HostFamilyAssembly = {
  family: 'ghosts',
  resultFields: GHOSTS_RESULT_FIELDS,
  bind: ctx => ghostsIpcBindings(ctx),
  replyChannels: ['ghosts:session-focused', 'ghosts:ui-prompts', 'ghosts:models:list', 'ghosts:background-tasks:list', 'ghosts:usage-history', 'ghosts:usage-history-summary'],
  replyScope: () => captureReplyIdentity(),
};
