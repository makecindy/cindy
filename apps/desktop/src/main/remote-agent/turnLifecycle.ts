import { isTerminalAgentErrorEvent, type AgentEvent } from '@cindy/maker-core';
import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';

export function startsRemoteProductTurn(event: AgentEvent): boolean {
  if (event.turnScope === 'background') return false;
  const parent = event.agentMeta?.parentUuid;
  if (typeof parent === 'string' && parent.length > 0) return false;
  if (event.type === 'status') {
    const data = event.data as { isRunning?: unknown; providerInitiatedTurn?: unknown } | null;
    return event.source === 'claude-code' && data?.isRunning === true && data.providerInitiatedTurn === true;
  }
  return event.type === 'text' || event.type === 'thinking' || event.type === 'image'
    || event.type === 'tool_use' || event.type === 'tool_result' || event.type === 'tool_result_full';
}

export function endsRemoteProductTurn(event: AgentEvent): boolean {
  if (event.turnScope === 'background') return false;
  return event.type === 'done' ? !isTurnContinuationBoundaryEvent(event) : isTerminalAgentErrorEvent(event);
}

interface TerminalOwnershipState {
  generation: number;
  runningGeneration: number;
  priorGeneration: number | null;
  terminalKind: 'done' | 'error' | 'prior-error' | 'idle' | null;
  priorError: 'settled' | 'unsettled' | null;
  dispatchId: string | undefined;
  active: boolean;
  aborted: boolean;
}

function observeOwnership(state: TerminalOwnershipState, event: AgentEvent): boolean {
  if (event.turnScope === 'background') return false;
  if ((event.type === 'done' || event.type === 'status') && isTurnContinuationBoundaryEvent(event)) return false;
  if (startsRemoteProductTurn(event)) {
    if (!state.aborted) state.active = true;
    state.priorGeneration = null;
    state.terminalKind = null;
  }
  const data = event.data as { isRunning?: unknown; silentStop?: unknown } | null;
  if (event.type === 'status' && !event.agentMeta?.parentUuid && data?.isRunning === true) {
    state.runningGeneration = state.generation;
    state.priorGeneration = null;
    if (state.terminalKind === 'idle') state.terminalKind = null;
  }
  if (event.type === 'status' && !event.agentMeta?.parentUuid && data?.isRunning === false
    && state.terminalKind !== 'done' && state.terminalKind !== 'error' && state.terminalKind !== 'prior-error') {
    state.terminalKind = 'idle';
  }
  if (event.type !== 'done' && !isTerminalAgentErrorEvent(event)) return false;
  if (event.type === 'done' && data?.silentStop !== true && state.priorGeneration !== null) {
    state.priorGeneration = null;
    return false;
  }
  if (event.type === 'error' && state.priorGeneration !== null
    && ((state.dispatchId !== undefined && state.priorError === null && state.terminalKind === 'idle')
      || (state.dispatchId === undefined && state.terminalKind === null))) {
    if (state.dispatchId !== undefined && state.runningGeneration === state.priorGeneration) {
      state.priorGeneration = null;
    }
    state.terminalKind = 'prior-error';
    return false;
  }
  state.terminalKind = event.type === 'done' ? 'done' : 'error';
  state.priorGeneration = null;
  state.active = false;
  state.aborted = false;
  return true;
}

export class RemoteTurnTerminalOwnership {
  private state: TerminalOwnershipState = {
    generation: 0, runningGeneration: 0, priorGeneration: null,
    terminalKind: null, priorError: null, dispatchId: undefined,
    active: false, aborted: false,
  };
  private pending: { callId: string; previous: TerminalOwnershipState } | undefined;

  beginSend(unsettled: boolean, dispatchId: string, previousActive = unsettled, previousAborted = false): void {
    const previous = { ...this.state, active: previousActive, aborted: previousAborted };
    this.pending = { callId: dispatchId, previous };
    this.state = { ...previous };
    this.state.priorError = this.state.terminalKind === 'error' ? (unsettled ? 'unsettled' : 'settled') : null;
    this.state.dispatchId = dispatchId;
    this.state.priorGeneration = this.state.generation > 0 && (unsettled || this.state.terminalKind === 'error')
      ? this.state.generation : null;
    this.state.generation += 1;
    this.state.terminalKind = null;
    this.state.active = true;
    this.state.aborted = false;
  }

  acceptSend(dispatchId: string): void {
    if (this.state.dispatchId !== dispatchId) return;
    if (this.state.priorError === 'settled') this.state.priorGeneration = null;
    this.state.priorError = null;
    this.state.dispatchId = undefined;
    this.pending = undefined;
  }

  isDispatchCurrent(dispatchId: string): boolean {
    return this.state.dispatchId === dispatchId;
  }

  rejectSend(dispatchId: string): { active: boolean; aborted: boolean; terminal: boolean } | undefined {
    if (!this.pending || this.pending.callId !== dispatchId || !this.isDispatchCurrent(dispatchId)) return undefined;
    this.state = this.pending.previous;
    this.pending = undefined;
    return { active: this.state.active, aborted: this.state.aborted,
      terminal: !this.state.aborted && (this.state.terminalKind === 'done' || this.state.terminalKind === 'error') };
  }

  abort(): void {
    this.state.active = false;
    this.state.aborted = true;
    if (this.pending) {
      this.pending.previous.active = false;
      this.pending.previous.aborted = true;
    }
  }

  observe(event: AgentEvent): boolean {
    if (this.pending) observeOwnership(this.pending.previous, event);
    return observeOwnership(this.state, event);
  }
}
