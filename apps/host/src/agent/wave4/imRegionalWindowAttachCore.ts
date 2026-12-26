import type { KeyObject } from 'node:crypto';
import type { RegionalInputs } from './imRegionalRuntimeCore.js';

export interface RegionalWindowKeySource {
  read(): KeyObject | undefined;
  subscribe?(listener: () => void): () => void;
}

export interface RegionalWindowAttachment {
  readonly regional: RegionalInputs | undefined;
}

export interface RegionalWindowAttachPorts {
  readKey(): KeyObject | undefined;
  current(): boolean;
  attach(key: KeyObject): RegionalWindowAttachment | undefined;
  retire(): Promise<void>;
  warn(message: string): void;
}

type StartTeam = Parameters<NonNullable<RegionalInputs['bindStartup']>>[0];

function notActive(): never {
  throw Error('[PRECONDITION_FAILED] Regional IM not active');
}

export function isRegionalWindowKeySource(value: unknown): value is RegionalWindowKeySource {
  return typeof value === 'object' && value !== null && typeof (value as RegionalWindowKeySource).read === 'function';
}

export function createRegionalWindowAttach(ports: RegionalWindowAttachPorts) {
  let attached: { key: KeyObject; regional: RegionalInputs } | null = null;
  let startTeam: StartTeam | undefined;
  let closed = false;
  let pendingRetirement = false;
  let chain: Promise<void> = Promise.resolve();
  let queued: Promise<void> | null = null;

  function live(): RegionalInputs {
    return attached?.regional ?? notActive();
  }

  function attachCurrentKey(): void {
    if (closed || attached || pendingRetirement || !ports.current()) return;
    const key = ports.readKey();
    if (!key) return;
    const inputs = ports.attach(key)?.regional;
    if (!inputs || closed) return;
    attached = { key, regional: inputs };
    if (startTeam) inputs.bindStartup?.(startTeam);
  }

  const regional: RegionalInputs = {
    captureTerm() {
      return (live().captureTerm ?? notActive())();
    },
    bindStartup(start) {
      if (startTeam) notActive();
      startTeam = start;
      attached?.regional.bindStartup?.(start);
    },
    get runtime() { return live().runtime; },
    get transports() { return live().transports; },
    get registration() { return live().registration; },
    get personal() { return live().personal; },
    adopt(...args) { return live().adopt(...args); },
  };

  return {
    regional,
    attached: () => attached !== null,
    start(): void {
      attachCurrentKey();
    },
    reconcile(): Promise<void> {
      if (closed) return chain;
      if (queued) return queued;
      const key = ports.readKey();
      if (!pendingRetirement && attached && key && attached.key.equals(key)) return chain;
      const run = chain.then(async () => {
        queued = null;
        if (closed) return;
        const live = ports.readKey();
        if (!pendingRetirement && attached && live && attached.key.equals(live)) return;
        if (attached) {
          attached = null;
          pendingRetirement = true;
        }
        if (pendingRetirement) {
          await ports.retire();
          pendingRetirement = false;
        }
        attachCurrentKey();
      }).catch(() => { ports.warn('Regional IM window attach pending'); });
      queued = run;
      chain = run;
      return run;
    },
    async close(): Promise<void> {
      closed = true;
      attached = null;
      await chain;
    },
  };
}
