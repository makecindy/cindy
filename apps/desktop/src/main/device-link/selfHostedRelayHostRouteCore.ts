import { throwIpcError } from '../utils/ipcValidate.js';
import type { SelfHostedRelayCommandResult, SelfHostedRelayErrorCode } from '../../shared/selfHostedRelay.js';
import type { DesktopRelayHandoverStatus, DesktopRelayResumeResult, RelayHandoverProof } from './selfHostedRelayHandoverCore.js';

export interface RelayRouteDocument {
  readonly id: string;
  readonly signal: AbortSignal;
}

export type RelayHostHandoverRequest =
  | { action: 'take-over'; port: number; proof: RelayHandoverProof }
  | { action: 'hand-back'; handoverId: string };

export interface RelayHostHandoverReply {
  readonly status: string;
  readonly handoverId?: string;
}

export type RelayDesktopHandOver =
  | RelayHandoverProof
  | { status: 'unconfirmed'; handoverId: string }
  | { status: 'refused' }
  | { status: 'busy' };

export interface RelayHostFacts {
  readonly running: boolean;
  readonly error: SelfHostedRelayErrorCode | null;
}

export interface RelayHostRoutePorts {
  owner(): string | null;
  scope(): string | null;
  handoverPort(): number | null;
  idle(): boolean;
  handOver(owner: string): Promise<RelayDesktopHandOver>;
  handoverStatus(): DesktopRelayHandoverStatus;
  lockFree(): boolean;
  reclaim(handoverId: string): Promise<DesktopRelayResumeResult>;
  supported(): Promise<boolean>;
  currentDocument(): RelayRouteDocument | null;
  hostCommand(raw: unknown, document: RelayRouteDocument): Promise<unknown>;
  hostHandover(request: RelayHostHandoverRequest, document: RelayRouteDocument): Promise<RelayHostHandoverReply>;
  changed(): void;
  later(run: () => void, attempt: number): () => void;
  warn?(message: string, fields?: Record<string, unknown>): void;
}

interface Owner {
  readonly id: string;
  readonly scope: string;
}

interface Held {
  readonly owner: Owner;
  readonly handoverId: string;
  readonly document: RelayRouteDocument;
  facts: RelayHostFacts;
}

interface Target {
  readonly owner: Owner;
  readonly handoverId: string;
  readonly document: RelayRouteDocument | null;
}

export const RELAY_HAND_BACK_ATTEMPTS = 4;
export const RELAY_DESKTOP_READS: ReadonlySet<string> = new Set(['state', 'refresh-account-relays', 'deployment-status', 'export-agent-net-bootstrap']);

export type RelayAttachOutcome = 'held' | 'skipped' | 'retry';

function commandType(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const type = (raw as { type?: unknown }).type;
  return typeof type === 'string' ? type : null;
}

function hostFacts(state: unknown): RelayHostFacts | null {
  const host = state && typeof state === 'object' ? (state as { host?: unknown }).host : null;
  if (!host || typeof host !== 'object') return null;
  const { running, error } = host as { running?: unknown; error?: unknown };
  if (typeof running !== 'boolean' || !(error === null || typeof error === 'string')) return null;
  return { running, error: error as SelfHostedRelayErrorCode | null };
}

function codeOf(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code ?? 'UNCONFIRMED';
}

export function createSelfHostedRelayHostRoute(ports: RelayHostRoutePorts) {
  let held: Held | null = null;
  let attaching: Promise<RelayAttachOutcome> | null = null;
  let returning: { handoverId: string; resume: boolean; done: Promise<boolean> } | null = null;
  let running = 0;
  let closed = false;
  const pending = new Set<() => void>();

  function currentOwner(): Owner | null {
    const id = ports.owner();
    const scope = ports.scope();
    return id && scope ? { id, scope } : null;
  }

  function owns(owner: Owner): boolean {
    return ports.owner() === owner.id && ports.scope() === owner.scope;
  }

  function phaseOf(handoverId: string): 'desktop' | 'returned' | 'open' | 'unknown' {
    const status = ports.handoverStatus();
    if (status.status === 'none') return 'desktop';
    if (status.status === 'unreadable' || status.handoverId !== handoverId) return 'unknown';
    if (status.phase === 'stopping') return 'returned';
    if (status.phase === 'returned') return ports.lockFree() ? 'returned' : 'open';
    return 'open';
  }

  function holding(): Held | null {
    const current = held;
    if (!current) return null;
    const status = ports.handoverStatus();
    if (!owns(current.owner) || current.document.signal.aborted || status.status !== 'record' ||
        status.handoverId !== current.handoverId || status.phase !== 'host-running') {
      return null;
    }
    return current;
  }

  function pause(attempt: number): Promise<void> {
    return new Promise(resolve => {
      let cancel = () => {};
      const wake = () => {
        pending.delete(wake);
        cancel();
        resolve();
      };
      pending.add(wake);
      cancel = ports.later(wake, attempt);
    });
  }

  function usable(document: RelayRouteDocument | null): RelayRouteDocument | null {
    if (document && !document.signal.aborted) return document;
    const current = ports.currentDocument();
    return current && !current.signal.aborted ? current : null;
  }

  async function giveBack(target: Target, resume: boolean): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      if (!owns(target.owner)) return false;
      const phase = phaseOf(target.handoverId);
      if (phase === 'desktop' || phase === 'returned') break;
      if (phase === 'unknown' || attempt >= RELAY_HAND_BACK_ATTEMPTS) return false;
      const document = usable(target.document);
      if (document) {
        try {
          await ports.hostHandover({ action: 'hand-back', handoverId: target.handoverId }, document);
        } catch (error) {
          ports.warn?.('relay hand-back to Desktop was not confirmed', { reason: codeOf(error), attempt });
        }
        const after = phaseOf(target.handoverId);
        if (after === 'desktop' || after === 'returned') break;
      }
      if (closed && !resume) return false;
      await pause(attempt);
    }
    if (held?.handoverId === target.handoverId) held = null;
    if (!resume) return true;
    if (!owns(target.owner)) return false;
    return (await ports.reclaim(target.handoverId)) === 'resumed';
  }

  function returnToDesktop(target: Target, resume = true): Promise<boolean> {
    const current = returning?.handoverId === target.handoverId ? returning : null;
    if (current && (current.resume || !resume)) return current.done;
    const start = current ? current.done.catch(() => false).then(() => giveBack(target, resume)) : giveBack(target, resume);
    const done = start.finally(() => {
      if (returning?.done === done) returning = null;
    });
    returning = { handoverId: target.handoverId, resume, done };
    return done;
  }

  function refresh(holder: Held) {
    void ports.hostCommand({ type: 'state' }, holder.document).then(result => {
      const facts = hostFacts((result as { state?: unknown } | null)?.state);
      if (facts && holding() === holder) {
        holder.facts = facts;
        ports.changed();
      }
    }, error => {
      ports.warn?.('relay state from Host is unavailable', { reason: codeOf(error) });
    });
  }

  async function confirmHeld(holder: Held, caller: RelayRouteDocument, raw: unknown): Promise<boolean> {
    let facts: RelayHostFacts | null = null;
    try {
      facts = hostFacts((await ports.hostCommand(raw, caller) as { state?: unknown } | null)?.state);
    } catch (error) {
      ports.warn?.('relay state from Host is unavailable', { reason: codeOf(error) });
    }
    if (holding() !== holder) return false;
    if (facts?.running) {
      holder.facts = facts;
      return true;
    }
    running += 1;
    let returned = false;
    try {
      returned = await returnToDesktop(holder);
    } catch (error) {
      ports.warn?.('relay Host stopped serving and Desktop could not take the relay back yet', { reason: codeOf(error) });
    } finally {
      running -= 1;
    }
    if (!returned && holding() === holder) {
      holder.facts = { running: false, error: facts?.error ?? null };
      ports.changed();
    }
    return false;
  }

  async function attachOnce(document: RelayRouteDocument): Promise<RelayAttachOutcome> {
    const owner = currentOwner();
    if (closed || !owner || document.signal.aborted) return 'skipped';
    if (returning) return 'retry';
    const holder = holding();
    if (holder) return await confirmHeld(holder, document, { type: 'state' }) ? 'held' : 'retry';
    held = null;
    const status = ports.handoverStatus();
    if (status.status === 'unreadable') return 'skipped';
    if (status.status === 'record' && status.phase !== 'stopping') {
      let returned = false;
      running += 1;
      try {
        returned = await returnToDesktop({ owner, handoverId: status.handoverId, document });
      } finally {
        running -= 1;
      }
      return returned && ports.handoverStatus().status !== 'none' ? 'skipped' : 'retry';
    }
    if (running > 0 || !ports.idle()) return 'retry';
    const port = ports.handoverPort();
    if (port === null || !await ports.supported()) return 'skipped';
    if (closed || !owns(owner) || document.signal.aborted || ports.handoverPort() !== port) return 'skipped';
    if (running > 0 || !ports.idle()) return 'retry';
    const released = await ports.handOver(owner.id);
    if (released.status === 'busy') return 'retry';
    if (released.status === 'refused') return 'skipped';
    const target: Target = { owner, handoverId: released.handoverId, document };
    if (released.status === 'released') {
      let reply: RelayHostHandoverReply | null = null;
      try {
        reply = await ports.hostHandover({ action: 'take-over', port, proof: released }, document);
      } catch (error) {
        ports.warn?.('relay take-over by Host was not confirmed; returning it to Desktop', { reason: codeOf(error) });
      }
      if (reply?.status === 'running' && reply.handoverId === released.handoverId) {
        const holder: Held = { ...target, document, facts: { running: true, error: null } };
        held = holder;
        if (holding() === holder && !closed) {
          ports.changed();
          refresh(holder);
          return 'held';
        }
      }
    }
    if (!await returnToDesktop(target)) {
      ports.warn?.('relay could not be returned to Desktop yet; keeping it stopped and trying again');
      return 'retry';
    }
    return 'skipped';
  }

  function attach(document: RelayRouteDocument): Promise<RelayAttachOutcome> {
    if (attaching) return attaching;
    const run = attachOnce(document).finally(() => {
      if (attaching === run) attaching = null;
    });
    attaching = run;
    return run;
  }

  function assertOwns(owner: Owner | null): asserts owner is Owner {
    if (!owner || !owns(owner)) throwIpcError('OWNER_CHANGED', 'Relay settings account changed');
  }

  async function ensureDesktopHolds(owner: Owner | null): Promise<void> {
    assertOwns(owner);
    await attaching?.catch(() => undefined);
    assertOwns(owner);
    const status = ports.handoverStatus();
    if (status.status === 'none') return;
    if (status.status === 'unreadable') throwIpcError('PRECONDITION_FAILED', 'The local relay handover record is unreadable');
    const document = held?.handoverId === status.handoverId && owns(held.owner) ? held.document : null;
    const returned = await returnToDesktop({ owner, handoverId: status.handoverId, document });
    assertOwns(owner);
    if (!returned) throwIpcError('PRECONDITION_FAILED', 'The local relay is still held by Host');
  }

  async function command(raw: unknown, document: RelayRouteDocument | null,
    local: () => Promise<SelfHostedRelayCommandResult>): Promise<SelfHostedRelayCommandResult> {
    const owner = currentOwner();
    const type = commandType(raw);
    if (type !== null && RELAY_DESKTOP_READS.has(type)) {
      const holder = holding();
      if (holder && type === 'state') {
        await confirmHeld(holder, document && !document.signal.aborted ? document : holder.document, raw);
        if (owner) assertOwns(owner);
      }
      return local();
    }
    running += 1;
    try {
      await ensureDesktopHolds(owner);
      return await local();
    } finally {
      running -= 1;
    }
  }

  function receive(payload: unknown): boolean {
    const holder = holding();
    const facts = hostFacts(payload);
    if (!holder || !facts) return false;
    holder.facts = facts;
    ports.changed();
    return true;
  }

  async function reclaim(): Promise<void> {
    const owner = currentOwner();
    running += 1;
    try {
      await ensureDesktopHolds(owner);
    } finally {
      running -= 1;
    }
  }

  async function quit(): Promise<void> {
    closed = true;
    await attaching?.catch(() => undefined);
    const target = held;
    if (target) await returnToDesktop(target, false).catch(() => false);
    for (const wake of [...pending]) wake();
  }

  return {
    attach,
    command,
    receive,
    reclaim,
    quit,
    view: (): RelayHostFacts | null => holding()?.facts ?? null,
  };
}

export type SelfHostedRelayHostRoute = ReturnType<typeof createSelfHostedRelayHostRoute>;

export function createRelayAttachLoop(input: {
  attach(document: RelayRouteDocument): Promise<RelayAttachOutcome>;
  document(): RelayRouteDocument | null;
  schedule(run: () => void, delayMs: number): () => void;
  warn(message: string, fields?: Record<string, unknown>): void;
}) {
  let cancel: (() => void) | null = null;
  let active: AbortSignal | undefined;
  let again = false;
  let attempt = 0;
  let stopped = false;
  function kick(): void {
    cancel?.();
    cancel = null;
    if (stopped) return;
    const document = input.document();
    if (!document || document.signal.aborted) return;
    if (active === document.signal) {
      again = true;
      return;
    }
    active = document.signal;
    again = false;
    void input.attach(document).then(outcome => outcome === 'retry', error => {
      input.warn('relay handover to Host will retry', { reason: (error as { code?: unknown } | null)?.code ?? 'FAILED' });
      return true;
    }).then(retry => {
      if (active === document.signal) active = undefined;
      if (again && !stopped) {
        again = false;
        kick();
        return;
      }
      if (!retry) attempt = 0;
      if (!retry || stopped || document.signal.aborted) return;
      cancel = input.schedule(kick, Math.min(1_000 * 2 ** attempt++, 30_000));
    });
  }
  return {
    kick,
    stop(): void {
      stopped = true;
      cancel?.();
      cancel = null;
    },
  };
}
