import { createHash } from 'node:crypto';
import type { PluginTaskReceipt } from './pluginTaskService.js';
import { throwIpcError } from '../utils/ipcValidate.js';

type Mode = 'acceptEdits' | 'auto' | 'bypassPermissions';

export interface RecoveryObservation {
  document: object;
  bindings: readonly [object, object, ...object[]];
  receipt: PluginTaskReceipt;
  revision: number;
  generation: readonly (string | number | undefined)[];
}

interface Observation {
  bindings: WeakRef<object>[];
  stamp: string;
}

interface Attempt {
  identity: string;
  mode: Mode;
  pending: boolean;
  sequence: number;
  observations: WeakMap<object, Observation>;
}

function stamp({ receipt, revision, generation }: RecoveryObservation) {
  return createHash('sha256').update(JSON.stringify([
    receipt.id, receipt.pluginId, receipt.operation, receipt.targetId, receipt.requestKey,
    receipt.fingerprint, receipt.createdAt, receipt.payload, receipt.revision, revision, generation,
  ])).digest('hex');
}

function stale(): never {
  throwIpcError('PERMISSION_DENIED', 'Task permission request changed');
}

export class PluginWriteAccessGate {
  private readonly attempts = new Map<string, Attempt>();

  recoverable(key: string, identity: string): Mode | null {
    const state = this.attempts.get(key);
    return state?.identity === identity && !state.pending ? state.mode : null;
  }

  windowRecovery(key: string, identity: string, scope: RecoveryObservation, retry: boolean) {
    const state = this.attempts.get(key);
    if (!state || state.identity !== identity || state.pending) return null;
    const { document, bindings } = scope;
    const digest = stamp(scope);
    const matches = (entry: Observation | undefined) => entry?.stamp === digest &&
      entry.bindings.length === bindings.length && entry.bindings.every((ref, i) => ref.deref() === bindings[i]);
    if (!retry && !matches(state.observations.get(document))) {
      state.observations.set(document, { bindings: bindings.map(item => new WeakRef(item)), stamp: digest });
    }
    const observed = state.observations.get(document);
    if (!matches(observed)) stale();
    const sequence = state.sequence;
    const beforeRequest = () => {
      if (this.attempts.get(key) !== state || state.pending || state.sequence !== sequence ||
          state.observations.get(document) !== observed) stale();
    };
    return { mode: state.mode, beforeRequest };
  }

  async request<T extends { granted: boolean }>(
    key: string, identity: string, mode: Mode, explicit: boolean, attempt: () => Promise<T>,
  ): Promise<T | { granted: false }> {
    const previous = this.attempts.get(key);
    if (previous?.pending || (!explicit && previous?.identity === identity)) return { granted: false };
    if (explicit && (!previous || previous.identity !== identity || previous.mode !== mode)) stale();
    const state: Attempt = explicit && previous ? previous : {
      identity, mode, sequence: 0, observations: new WeakMap(), pending: false,
    };
    state.pending = true;
    state.sequence++;
    this.attempts.set(key, state);
    try {
      const result = await attempt();
      if (result.granted && this.attempts.get(key) === state) this.attempts.delete(key);
      return result;
    } finally {
      state.pending = false;
    }
  }
}
