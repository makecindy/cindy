import type { WebhookFormat } from '@cindy/maker-scheduler';

export interface RemoteEndpointView {
  id: string;
  url: string;
  scheduleId: string;
  events: string[];
  format: WebhookFormat | null;
  hasSecret: boolean;
  status: 'active' | 'suspended';
  lastReceivedAt: string | null;
  scheduleName?: string | null;
  deviceName?: string | null;
}

export type RemoteEndpointProblem = 'limit' | 'failed' | 'unsupported' | 'released';
type ManualEndpointProblem = RemoteEndpointProblem | 'suspended';

interface ManualEndpointState {
  wanted: ReadonlyMap<string, { identity: string }>;
  releases: ReadonlyMap<string, string>;
  identities: ReadonlyMap<string, string>;
  views: ReadonlyMap<string, RemoteEndpointView>;
}

export function currentManualEndpoint(scheduleId: string, state: ManualEndpointState): RemoteEndpointView | undefined {
  const wanted = state.wanted.get(scheduleId);
  if (!wanted || state.releases.has(scheduleId) || state.identities.get(scheduleId) !== wanted.identity) return undefined;
  return state.views.get(scheduleId);
}

export function manualEndpointProblem(state: {
  problem: RemoteEndpointProblem | undefined;
  loaded: boolean;
  usable: boolean;
  endpoint: RemoteEndpointView | undefined;
}): ManualEndpointProblem | undefined {
  if (state.problem || !state.loaded || state.usable || !state.endpoint) return state.problem;
  return state.endpoint.status === 'suspended' ? 'suspended' : 'failed';
}

export function manualWebhookStatusProblem(state: {
  suspended: boolean;
  view: RemoteEndpointView | undefined;
  endpointProblem: ManualEndpointProblem | undefined;
  quotaExhausted: boolean;
}): ManualEndpointProblem | 'quota' | undefined {
  if (state.suspended || state.view?.status === 'suspended' || state.endpointProblem === 'suspended') return 'suspended';
  if (state.endpointProblem === 'released') return 'released';
  return state.quotaExhausted ? 'quota' : state.endpointProblem;
}
