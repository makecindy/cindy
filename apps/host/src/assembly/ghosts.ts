import { GHOSTS_RESULT_FIELDS, ghostsIpcBindings } from '../ipc-bindings/ghosts.js';
import type { HostFamilyAssembly } from './context.js';

export const ghostsFamily: HostFamilyAssembly = {
  family: 'ghosts',
  resultFields: GHOSTS_RESULT_FIELDS,
  bind: ctx => ghostsIpcBindings(ctx),
};

/** The route also checks the authoritative owner and generation immediately before sending. */
export function captureGhostsReplyScope(channel: string, profileHoldGeneration: () => number) {
  if (channel !== 'ghosts:session-focused' && channel !== 'ghosts:ui-prompts' && channel !== 'ghosts:models:list') return undefined;
  const generation = profileHoldGeneration();
  return () => generation === profileHoldGeneration();
}
