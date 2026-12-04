import type { NativeTurnObservation } from '../base-agent.js';
import type { AgentEvent } from '../../types/events.js';

const LIMIT = 128;
const valid = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 128;

/** Query-local, explicit SDK input echoes only. No active-turn/FIFO/content fallback. */
export class NativeInputObservations {
  private inputs = new Map<string, NativeTurnObservation>();
  private results = new Set<string>();
  private closed = false;
  private claimed = new Set<string>();

  accepted(uuid: unknown, observer: NativeTurnObservation | undefined): void {
    if (this.closed) return;
    if (!valid(uuid) || this.claimed.has(uuid) || this.claimed.size >= LIMIT) {
      if (valid(uuid)) {
        const previous = this.inputs.get(uuid);
        this.inputs.delete(uuid);
        try { previous?.onUnavailable?.('invalid-identity'); } catch { /* diagnostics */ }
      }
      try { observer?.onUnavailable?.(this.claimed.size >= LIMIT ? 'capacity' : 'invalid-identity'); } catch { /* diagnostics */ }
      return;
    }
    this.claimed.add(uuid);
    if (observer) this.inputs.set(uuid, observer);
  }

  /** Only the final SDK result supplies the final consumed input set. */
  terminal(raw: unknown): { onEvent(event: AgentEvent): void; onClosed(): void } | undefined {
    if (this.closed || !raw || typeof raw !== 'object') return;
    const value = raw as Record<string, unknown>;
    if (value.type === 'result' && (!valid(value.user_message_uuid) || !valid(value.uuid) || !valid(value.session_id))) {
      for (const observer of new Set(this.inputs.values())) { try { observer.onUnavailable?.('invalid-identity'); } catch { /* diagnostics */ } }
      return;
    }
    if (value.type !== 'result' || !valid(value.uuid) || !valid(value.session_id)
      || !valid(value.user_message_uuid) || this.results.has(value.uuid)) return;
    // The SDK caps this list at 64. At the cap completeness cannot be proved.
    const members = value.user_message_uuids;
    const unknown = () => { try { this.inputs.get(value.user_message_uuid as string)?.onUnavailable?.('invalid-identity'); } catch { /* diagnostics */ } };
    if (!Array.isArray(members) || members.length === 0 || members.length >= 64
      || !members.every(valid) || new Set(members).size !== members.length
      || members.length > 17 || !members.includes(value.user_message_uuid) || members.some(id => !this.inputs.has(id))) { unknown(); return; }
    if (this.results.size >= LIMIT) return;
    const owner = this.inputs.get(value.user_message_uuid)!;
    this.results.add(value.uuid);
    const linkedObservations = [...new Set(members.filter(id => id !== value.user_message_uuid).map(id => this.inputs.get(id)!))];
    // A result can be replayed under a different result UUID; consumed inputs cannot settle twice.
    for (const id of members) this.inputs.delete(id);
    try {
      return owner.onAccepted({ engine: 'claude-code', threadId: value.session_id,
        turnId: value.uuid, coveragePhase: 'terminal-only' }, { linkedObservations });
    } catch { return; }
  }

  close(): void {
    for (const observer of new Set(this.inputs.values())) { try { observer.onUnavailable?.('invalid-identity'); } catch { /* Missing explicit terminal remains unknown. */ } }
    this.closed = true; this.inputs.clear(); this.results.clear(); this.claimed.clear();
  }
}
