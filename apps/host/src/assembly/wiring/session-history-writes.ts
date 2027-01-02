import type { HostAssemblySources } from '../context.js';

export type SessionHistoryWritesServices = Record<never, never>;

export function wireSessionHistoryWrites(_ports: SessionHistoryWritesServices) {
  return {} satisfies Partial<HostAssemblySources>;
}
