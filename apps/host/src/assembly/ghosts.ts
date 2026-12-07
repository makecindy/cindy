import { GHOSTS_RESULT_FIELDS, ghostsIpcBindings } from '../ipc-bindings/ghosts.js';
import type { HostFamilyAssembly } from './context.js';

export const ghostsFamily: HostFamilyAssembly = {
  family: 'ghosts',
  resultFields: GHOSTS_RESULT_FIELDS,
  bind: ctx => ghostsIpcBindings(ctx),
};

/**
 * Opt these results into the route's owner check at HTTP write time. Hold is
 * checked before focus delivery and does not invalidate a committed reply.
 */
export function captureGhostsReplyScope(channel: string) {
  if (channel !== 'ghosts:session-focused' && channel !== 'ghosts:ui-prompts' && channel !== 'ghosts:models:list') return undefined;
  return () => true;
}
