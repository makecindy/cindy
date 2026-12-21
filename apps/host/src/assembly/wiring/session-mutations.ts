import { createSessionBranchExecutor, type SessionBranchServices } from '../../agent/wave4/sessionBranchesCore.js';
import { createSessionCompactExecutor, type SessionCompactServices } from '../../agent/wave4/sessionCompactCore.js';

export type SessionMutationsServices = SessionCompactServices & SessionBranchServices;

export function wireSessionMutations(ports: SessionMutationsServices) {
  return { sessionCompact: createSessionCompactExecutor(ports), sessionBranches: createSessionBranchExecutor(ports) };
}
