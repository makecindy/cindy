export interface AgentSwitchResponseFreshness {
  cancelled: boolean;
  writeSeqAtStart: number;
  writeSeqNow: number;
  intentRevAtStart: number;
  intentRevNow: number;
}

export function isAgentSwitchResponseFresh(args: AgentSwitchResponseFreshness): boolean {
  if (args.cancelled) return false;
  if (args.writeSeqNow !== args.writeSeqAtStart) return false;
  return args.intentRevNow === args.intentRevAtStart;
}

export type AgentSwitchAckAction =
  | 'apply-intent'
  | 'same-engine-reselect'
  | 'apply-switched'
  | 'discard';

export function isAgentSwitchEchoConfigConsistent(args: {
  authoritative: { effort?: string; fastMode?: boolean | 'ultrafast' } | null;
  requestedEffort: string | undefined;
  requestedFastMode: boolean | 'ultrafast';
}): boolean {
  const { authoritative, requestedEffort, requestedFastMode } = args;
  if (!authoritative) return true;
  const effortConsistent =
    authoritative.effort === undefined ||
    !requestedEffort ||
    authoritative.effort === requestedEffort;
  const fastConsistent =
    authoritative.fastMode === undefined || authoritative.fastMode === requestedFastMode;
  return effortConsistent && fastConsistent;
}

export function resolveAgentSwitchAckAction(args: {
  deferred: boolean;
  switched: boolean;
  sameEngineRevision?: number;
  sameEngineSuperseded?: boolean;
  registeredIntentMatchesCurrent?: boolean;
  freshness: AgentSwitchResponseFreshness;
}): AgentSwitchAckAction {
  const { freshness } = args;
  if (freshness.cancelled) return 'discard';
  if (freshness.writeSeqNow !== freshness.writeSeqAtStart) return 'discard';
  if (args.deferred) {
    if (isAgentSwitchResponseFresh(freshness)) return 'apply-intent';
    return args.registeredIntentMatchesCurrent === true ? 'apply-intent' : 'discard';
  }
  if (!args.switched) {
    if (args.sameEngineSuperseded) return 'discard';
    if (args.sameEngineRevision !== undefined) return 'same-engine-reselect';
    return freshness.intentRevNow === freshness.intentRevAtStart
      ? 'same-engine-reselect'
      : 'discard';
  }
  return isAgentSwitchResponseFresh(freshness) ? 'apply-switched' : 'discard';
}
