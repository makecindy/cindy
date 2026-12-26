import { isRetryableProbeTransportError } from './chatTransportRecovery.js';

export interface WorkActor { id: string; busy: boolean; ready: boolean; probeWhileBusy?: boolean }
export interface WorkAvailability { botId: string; pending: boolean; enabled: boolean }
export interface WorkError { status?: number; retryAt?: number }

const MAX_PARALLEL_ACTIONS = 4;
const RATE_LIMIT_RECOVERY_MS = 15_000;
const BUSY_PROBE_MS = 30_000;

export class WorkRequestDeferred extends Error {
  constructor(readonly retryAt: number) { super('CHAT_WORK_DEFERRED'); }
}

export function chatWorkBackoffMs(failures: number): number {
  return Math.min(60_000, 2_000 * 2 ** Math.min(failures - 1, 5));
}

export function createWorkRequestGate(errorInfo: (error: unknown) => WorkError) {
  let until = 0, holds = 0, rateLimitUntil = 0;
  const deadline = () => holds ? Math.max(until, Date.now() + 60_000) : until;
  return {
    get until() { return deadline(); },
    get recoveringFromRateLimit() { return rateLimitUntil > 0 && Date.now() < rateLimitUntil + RATE_LIMIT_RECOVERY_MS; },
    hold() {
      holds++;
      let held = true;
      return () => { if (held) { held = false; holds--; } };
    },
    observe(error: unknown) {
      const info = errorInfo(error);
      if (info.status === 401 || info.status === 429) {
        const restriction = Math.max(Date.now() + 60_000, info.retryAt ?? 0);
        until = Math.max(until, restriction);
        if (info.status === 429) rateLimitUntil = Math.max(rateLimitUntil, restriction);
      }
    },
    check() { const at = deadline(); if (Date.now() < at) throw new WorkRequestDeferred(at); },
  };
}

type State = { revision: number; direct: boolean; available: boolean; wakeAt: number; next: number; misses: number; recheckAt?: number;
  actionAfter: number; actionFailures: number; probeAfter: number; probeFailures: number; probedAt: number };

type WorkChange = { type?: string; data?: { botId?: string; status?: string; message?: {
  authorId?: string; author?: { kind?: string }; origin?: string; deleted?: boolean;
  maskAttribution?: unknown; actingFor?: unknown; mentionAudience?: string; mentions?: string[];
} } };

function teammateMentionTargets(changes: readonly unknown[], assistantId: string | null) {
  const targets = new Set<string>();
  for (const change of changes as readonly WorkChange[]) {
    if (change?.type !== 'message.created') continue;
    const message = change.data?.message;
    if (message?.origin !== 'bot' || message.author?.kind !== 'bot' || !message.authorId || message.deleted
      || message.maskAttribution || message.actingFor || message.mentionAudience || !Array.isArray(message.mentions)) continue;
    for (const id of message.mentions) if (id !== message.authorId && id !== assistantId) targets.add(id);
  }
  if (!targets.size) return targets;
  for (const change of changes as readonly WorkChange[]) {
    if (change?.type === 'execution.changed' && change.data?.status === 'queued' && change.data.botId)
      targets.delete(change.data.botId);
  }
  return targets;
}

export function createChatWorkPolling<E>(deps: {
  current(): boolean;
  actors(): WorkActor[];
  gate: ReturnType<typeof createWorkRequestGate>;
  errorInfo(error: unknown): WorkError;
  canProbe(): boolean;
  longIdle(): boolean;
  probe(ids: string[]): Promise<WorkAvailability[]>;
  claim(id: string): Promise<E | null>;
  scan(id: string): Promise<void>;
  unnoticed(id: string): void;
  accept(execution: E): void;
  empty(id: string): void;
  disabled(id: string): void;
  failed(error: unknown, phase: 'probe' | 'claim' | 'scan'): void;
}) {
  const states = new Map<string, State>();
  const probing = new Set<string>();
  const acting = new Set<string>();
  let probes = 0, closed = false;
  let transport = { failures: 0, retryAt: 0 };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timerAt = Infinity;
  const current = () => !closed && deps.current();
  const state = (id: string) => {
    let value = states.get(id);
    if (!value) {
      value = { revision: 0, direct: false, available: false, wakeAt: 0, next: 0, misses: 0,
        actionAfter: 0, actionFailures: 0, probeAfter: 0, probeFailures: 0, probedAt: 0 };
      states.set(id, value);
    }
    return value;
  };
  function schedule(at = Date.now()) {
    if (!current() || (timer && timerAt <= at)) return;
    clearTimeout(timer);
    timerAt = at;
    timer = setTimeout(() => { timer = undefined; timerAt = Infinity; pump(); }, Math.max(0, at - Date.now()));
  }
  function idle(id: string, revision: number, provenEmpty: boolean) {
    const value = state(id);
    if (value.revision !== revision) return;
    value.misses = Math.min(value.misses + 1, 6);
    value.next = Date.now() + Math.min(2_000 * 2 ** (value.misses - 1), provenEmpty && deps.longIdle() ? 60_000 : 15_000) + Math.random() * 1000;
    if (provenEmpty) deps.empty(id);
  }
  function act(actor: WorkActor) {
    if (!current() || acting.has(actor.id) || Date.now() < deps.gate.until) return;
    if (deps.gate.recoveringFromRateLimit ? acting.size + probes >= 1 : acting.size >= MAX_PARALLEL_ACTIONS) return;
    const value = state(actor.id), revision = value.revision;
    const phase = actor.busy ? 'scan' : 'claim';
    acting.add(actor.id); value.direct = false; value.available = false;
    void (async () => {
      deps.gate.check();
      if (actor.busy) {
        await deps.scan(actor.id);
        if (current() && value.revision === revision) value.next = Date.now() + 2_000;
      } else {
        const execution = await deps.claim(actor.id);
        if (!current()) return;
        if (execution) {
          value.misses = 0; value.next = 0;
          deps.accept(execution);
        } else idle(actor.id, revision, false);
      }
      if (current()) { value.actionFailures = 0; value.actionAfter = 0; }
    })().catch(error => {
      if (!current() || error instanceof WorkRequestDeferred) return;
      deps.gate.observe(error);
      value.actionAfter = Date.now() + chatWorkBackoffMs(++value.actionFailures);
      deps.failed(error, phase);
    }).finally(() => { acting.delete(actor.id); schedule(); });
  }
  function probe(ids: string[]) {
    probes++;
    const attempt = transport;
    const revisions = new Map(ids.map(id => {
      probing.add(id);
      const value = state(id);
      value.probedAt = Date.now();
      value.recheckAt = undefined;
      return [id, value.revision] as const;
    }));
    void (async () => {
      deps.gate.check();
      const items = await deps.probe(ids);
      if (!current()) return;
      if (transport === attempt) {
        transport.failures = 0;
        transport.retryAt = 0;
      }
      const actorsById = new Map<string, WorkActor>();
      for (const actor of deps.actors()) if (!actorsById.has(actor.id)) actorsById.set(actor.id, actor);
      for (const item of items) {
        const actor = actorsById.get(item.botId);
        const value = state(item.botId);
        if (!actor || !actor.ready || value.revision !== revisions.get(item.botId)) continue;
        if (actor.busy) {
          value.probeFailures = 0; value.probeAfter = 0;
          if (actor.probeWhileBusy && item.enabled && item.pending) deps.unnoticed(actor.id);
          continue;
        }
        if (acting.has(actor.id)) continue;
        value.probeFailures = 0; value.probeAfter = 0;
        if (!item.enabled) { value.next = Date.now() + 2_000; deps.disabled(actor.id); }
        else if (!item.pending) idle(actor.id, value.revision, true);
        else if (Date.now() >= value.actionAfter) {
          value.available = true;
          value.next = 0;
          act(actor);
        }
      }
    })().catch(error => {
      if (!current() || !deps.canProbe() || error instanceof WorkRequestDeferred) return;
      deps.gate.observe(error);
      if (isRetryableProbeTransportError(error)) {
        if (transport === attempt) {
          const failures = attempt.failures + 1;
          transport = { failures, retryAt: Date.now() + chatWorkBackoffMs(failures) };
        }
      } else {
        for (const id of ids) {
          const value = state(id);
          if (value.revision === revisions.get(id)) {
            value.probeAfter = Date.now() + chatWorkBackoffMs(++value.probeFailures);
          }
        }
      }
      deps.failed(error, 'probe');
    }).finally(() => { probes--; ids.forEach(id => probing.delete(id)); schedule(); });
  }
  function pump() {
    if (!current()) return;
    if (Date.now() < deps.gate.until) { schedule(deps.gate.until); return; }
    const candidates: string[] = [];
    let nextWake = Infinity;
    for (const actor of deps.actors()) {
      const value = state(actor.id);
      if (!actor.ready) continue;
      if (actor.busy && actor.probeWhileBusy && deps.canProbe() && !probing.has(actor.id)
        && Date.now() >= Math.max(value.probeAfter, value.probedAt + BUSY_PROBE_MS)) {
        if (Date.now() < transport.retryAt) nextWake = Math.min(nextWake, transport.retryAt);
        else candidates.push(actor.id);
      }
      if (acting.has(actor.id)) continue;
      if (value.direct && Date.now() < Math.max(value.wakeAt, value.actionAfter)) {
        nextWake = Math.min(nextWake, Math.max(value.wakeAt, value.actionAfter)); continue;
      }
      const next = value.recheckAt !== undefined && !actor.busy && deps.canProbe() ? Math.min(value.next, value.recheckAt) : value.next;
      if (Date.now() < value.actionAfter || (!value.direct && Date.now() < next)) continue;
      if (actor.busy || value.direct || value.available || !deps.canProbe()) act(actor);
      else if (!probing.has(actor.id) && Date.now() >= value.probeAfter) {
        if (Date.now() < transport.retryAt) nextWake = Math.min(nextWake, transport.retryAt);
        else candidates.push(actor.id);
      }
    }
    const probeLimit = deps.gate.recoveringFromRateLimit ? Math.max(0, 1 - acting.size) : 4;
    for (let offset = 0; probes < probeLimit && offset < candidates.length; offset += 128) probe(candidates.slice(offset, offset + 128));
    if (Number.isFinite(nextWake)) schedule(nextWake);
  }
  return {
    tick: () => pump(),
    recheckTeammateMentions(changes: readonly unknown[], assistantId: string | null, noteBusyRoom: (id: string) => void) {
      if (!current()) return;
      const targets = teammateMentionTargets(changes, assistantId);
      if (!targets.size) return;
      for (const actor of deps.actors()) {
        if (!targets.has(actor.id)) continue;
        if (actor.busy) noteBusyRoom(actor.id);
        else if (deps.canProbe()) {
          const value = state(actor.id);
          if (!value.direct) value.recheckAt ??= Date.now() + 2_000;
        }
      }
    },
    wake(ids?: string[]) {
      for (const id of ids ?? deps.actors().map(actor => actor.id)) {
        const value = state(id);
        value.revision++; value.next = 0; value.recheckAt = undefined;
        if (!value.direct) value.wakeAt = Date.now() + 250;
        value.direct = true;
      }
      schedule(Date.now() + 250);
    },
    reset(connectionChanged = false) {
      if (connectionChanged) transport = { failures: 0, retryAt: 0 };
      for (const value of states.values()) {
        value.revision++; value.misses = 0; value.available = false; value.recheckAt = undefined;
        value.next = deps.canProbe() ? 0 : Date.now() + 250;
      }
      if (deps.canProbe()) schedule();
    },
    shortenIdle() {
      for (const value of states.values()) value.next = Math.min(value.next, Date.now() + 15_000);
    },
    dispose() { closed = true; clearTimeout(timer); },
  };
}
