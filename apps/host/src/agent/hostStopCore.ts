export type HostStopIntent = 'upgrade' | 'uninstall' | 'user';
export type HostStopSource =
  | 'control'
  | 'sigterm'
  | 'sigint'
  | 'ownership'
  | 'internal'
  | 'windows-shutdown';

export type HostStopOwner = Readonly<{
  source: HostStopSource;
  intent: HostStopIntent | null;
  handoff: boolean;
}>;

export type HostStopIntentRead =
  | Readonly<{ ok: true; intent: HostStopIntent }>
  | Readonly<{ ok: false; error: 'stop_intent_conflict' }>;

export type HostStopClaim =
  | Readonly<{ status: 'accepted'; start(): void; withdraw(): void }>
  | Readonly<{ status: 'conflict' }>
  | Readonly<{ status: 'stopping' }>;

export type HostRequestDrain = Readonly<{ drained: boolean }>;

export type HostStopOutcome = Readonly<{
  status: 'completed' | 'failed' | 'aborted';
  owner: HostStopOwner;
  errors: readonly unknown[];
}>;

export type HostStopTerminalPorts = {
  shutdown(): Promise<void>;
  finishClean(): Promise<void>;
  closeAfter(): Promise<void>;
  ownershipLost(): boolean;
  canRecordCleanExit?(): boolean;
};

export type HostStopHandoffGates = {
  authClosed: boolean;
  authenticated: boolean;
  identityReady: boolean;
  boundaryPending: boolean;
  ownershipLost: boolean;
  revocationInProgress?: boolean;
};

export type HostRemoteDaemonStopPorts = {
  owner: HostStopOwner;
  drained: boolean;
  gates(): HostStopHandoffGates;
  hasBridge(): boolean;
  handoff(): boolean;
  retire(): Promise<{ status?: string } | undefined>;
};

const CONFLICT: HostStopIntentRead = Object.freeze({ ok: false, error: 'stop_intent_conflict' });
const INTENTS: ReadonlySet<unknown> = new Set<HostStopIntent>(['upgrade', 'uninstall', 'user']);

export class HostStopDrainError extends Error {
  readonly code = 'HOST_STOP_DRAIN_TIMEOUT';
  constructor() { super('Host requests did not drain before the shutdown deadline'); }
}

export function readControlStopIntent(body: unknown): HostStopIntentRead {
  const fields = body !== null && typeof body === 'object' ? body as Record<string, unknown> : {};
  const { upgrade, reason } = fields;
  if (upgrade !== undefined && typeof upgrade !== 'boolean') return CONFLICT;
  if (reason !== undefined && !INTENTS.has(reason)) return CONFLICT;
  if (upgrade === true && reason !== undefined && reason !== 'upgrade') return CONFLICT;
  if (upgrade === false && reason === 'upgrade') return CONFLICT;
  const intent = (reason as HostStopIntent | undefined) ?? (upgrade === true ? 'upgrade' : 'user');
  return Object.freeze({ ok: true, intent });
}

export function createHostStopArbiter(run: (owner: HostStopOwner) => void) {
  let owner: HostStopOwner | undefined;
  let holders = 0;
  let running = false;
  const begin = () => {
    if (running || !owner) return;
    running = true;
    run(owner);
  };
  function accept(intent: HostStopIntent): HostStopClaim {
    if (owner && (owner.source !== 'control' || owner.intent !== intent)) {
      return Object.freeze({ status: running ? 'stopping' : 'conflict' });
    }
    owner ??= Object.freeze({ source: 'control', intent, handoff: intent === 'upgrade' });
    holders++;
    let settled = false;
    return Object.freeze({
      status: 'accepted',
      start() {
        if (settled) return;
        settled = true;
        begin();
      },
      withdraw() {
        if (settled) return;
        settled = true;
        holders--;
        if (!holders && !running) owner = undefined;
      },
    });
  }
  function request(source: Exclude<HostStopSource, 'control' | 'windows-shutdown'>) {
    owner ??= Object.freeze({ source, intent: null, handoff: source === 'sigterm' });
    begin();
  }
  function requestWindowsShutdown(): boolean {
    if (running) return false;
    owner = Object.freeze({ source: 'windows-shutdown', intent: null, handoff: false });
    running = true;
    return true;
  }
  return { accept, request, requestWindowsShutdown, owner: () => owner, running: () => running };
}

export function remoteEdgeHandoffAllowed(owner: HostStopOwner, gates: HostStopHandoffGates) {
  const eligible = owner.source === 'sigterm' || (owner.source === 'control' && owner.intent === 'upgrade');
  return owner.handoff && eligible && !gates.authClosed && gates.authenticated
    && gates.identityReady && !gates.boundaryPending && !gates.ownershipLost
    && gates.revocationInProgress !== true;
}

export async function settleHostRemoteDaemonStop(
  ports: HostRemoteDaemonStopPorts,
): Promise<'handed-off' | 'retired' | 'failed'> {
  if (ports.drained && ports.hasBridge() && remoteEdgeHandoffAllowed(ports.owner, ports.gates()) && ports.handoff()) {
    return 'handed-off';
  }
  const receipt = await ports.retire();
  return receipt?.status === 'failed' ? 'failed' : 'retired';
}

export function requestDrainFailure(drain: unknown): HostStopDrainError | null {
  const drained = drain !== null && typeof drain === 'object' && (drain as HostRequestDrain).drained === true;
  return drained ? null : new HostStopDrainError();
}

export async function settleHostStop(owner: HostStopOwner, ports: HostStopTerminalPorts): Promise<HostStopOutcome> {
  const errors: unknown[] = [];
  let lost = false;
  let cleanAllowed = true;
  try {
    await ports.shutdown();
    lost = ports.ownershipLost();
    cleanAllowed = ports.canRecordCleanExit ? ports.canRecordCleanExit() : true;
    if (!lost && cleanAllowed) await ports.finishClean();
  } catch (error) {
    errors.push(error);
  }
  try {
    await ports.closeAfter();
  } catch (error) {
    errors.push(error);
  }
  const status = errors.length ? 'failed' : (lost || !cleanAllowed) ? 'aborted' : 'completed';
  return Object.freeze({ status, owner, errors: Object.freeze(errors) });
}

export function hostStopExitReport(outcome: HostStopOutcome): Readonly<{ exitCode: 1; message: string }> | null {
  if (outcome.status === 'failed') {
    const first = outcome.errors[0];
    return Object.freeze({ exitCode: 1, message: 'cindy-host shutdown failed: ' + (first instanceof Error ? first.message : String(first)) });
  }
  if (outcome.status === 'aborted' && outcome.owner.source !== 'ownership') {
    return Object.freeze({ exitCode: 1, message: 'cindy-host shutdown lost profile ownership before it finished' });
  }
  return null;
}
