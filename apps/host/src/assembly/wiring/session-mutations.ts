import { createSessionCompactExecutor, type SessionCompactServices } from '../../agent/wave4/sessionCompactCore.js';

export type SessionMutationsServices = SessionCompactServices;

export function wireSessionMutations(ports: SessionMutationsServices) {
  return { sessionCompact: createSessionCompactExecutor(ports) };
}
