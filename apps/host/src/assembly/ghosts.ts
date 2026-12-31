import { readArchiveStatus } from '../plugins/task-archive-status.js';
import { GHOSTS_RESULT_FIELDS, ghostsIpcBindings } from '../ipc-bindings/ghosts.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export const ghostsFamily: HostFamilyAssembly = {
  family: 'ghosts',
  resultFields: GHOSTS_RESULT_FIELDS,
  bind: ctx => ({
    ...ghostsIpcBindings(ctx),
    'ghosts:task-archive-status': ([id], caller) => readArchiveStatus(ctx, caller, id as string),
  }),
  replyChannels: ['ghosts:call-records:list', 'ghosts:call-records:stop', 'ghosts:task-archive-status', 'ghosts:session-focused', 'ghosts:ui-prompts', 'ghosts:models:list', 'ghosts:background-tasks:list', 'ghosts:background-tasks:reveal', 'ghosts:usage-history', 'ghosts:usage-history-summary'],
  replyScope: () => captureReplyIdentity(),
};
