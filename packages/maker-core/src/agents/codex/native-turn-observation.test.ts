import { describe, expect, it, vi } from 'vitest';
import { NativeTurnObservations } from './native-turn-observation.js';
import type { NativeTurnObservation } from '../base-agent.js';
import type { AgentEvent } from '../../types/events.js';

const identity = { engine: 'codex' as const, threadId: 'thread-a', turnId: 'turn-a' };
const event: AgentEvent = { type: 'done', source: 'codex', data: {} };
function fixture() {
  const onEvent = vi.fn(), onClosed = vi.fn(), onUnavailable = vi.fn();
  const onAccepted = vi.fn(() => ({ onEvent, onClosed }));
  const observation: NativeTurnObservation = { onAccepted, onUnavailable };
  const native = new NativeTurnObservations();
  return { native, observation, onAccepted, onEvent, onClosed, onUnavailable };
}

describe('Codex native receipt boundary', () => {
  it('retains an accepted observer while completed is buffered, then closes once after consumption', () => {
    const f = fixture();
    f.native.accept(identity, f.observation);
    const handlers = f.native.wrap({ turnCompleted: (_params: unknown) => {} }, { deferTerminalClose: true });
    handlers.turnCompleted({ threadId: identity.threadId, turn: { id: identity.turnId } });
    expect(f.onClosed).not.toHaveBeenCalled();
    f.native.withTurn(identity.threadId, identity.turnId, () => f.native.observe(event));
    f.native.consumeTerminal(identity.threadId, identity.turnId);
    f.native.consumeTerminal(identity.threadId, identity.turnId);
    expect(f.onEvent).toHaveBeenCalledExactlyOnceWith(event);
    expect(f.onClosed).toHaveBeenCalledTimes(1);
  });
  it('does not promote a synthetic product completion to a native terminal', () => {
    const f = fixture();
    f.native.accept(identity, f.observation);
    f.native.consumeTerminal(identity.threadId, identity.turnId);
    expect(f.onClosed).not.toHaveBeenCalled();
  });
  it('reports an unavailable interval when a start ACK arrives after consumed completion', () => {
    const f = fixture();
    const handlers = f.native.wrap({ turnCompleted: (_params: unknown) => {} }, { deferTerminalClose: true });
    handlers.turnCompleted({ threadId: identity.threadId, turn: { id: identity.turnId } });
    f.native.consumeTerminal(identity.threadId, identity.turnId);
    f.native.accept(identity, f.observation);
    expect(f.onAccepted).not.toHaveBeenCalled();
    expect(f.onUnavailable).toHaveBeenCalledWith('invalid-identity');
  });
  it('does not associate foreign or unscoped events with the active observation', () => {
    const f = fixture();
    f.native.accept(identity, f.observation);
    f.native.observe(event);
    f.native.withTurn('foreign-thread', identity.turnId, () => f.native.observe(event));
    expect(f.onEvent).not.toHaveBeenCalled();
    f.native.withTurn(identity.threadId, identity.turnId, () => f.native.observe(event));
    expect(f.onEvent).toHaveBeenCalledTimes(1);
  });
});
