import { createRegionalOwnership, type RegionalControl, type RegionalEvidence, type RegionalGuard,
  type RegionalIdentity, type RegionalReceipt } from './regionalOwnershipCore.js';

export type RegionalPlatform = 'dingtalk' | 'wecom' | 'wechat';
const PLATFORMS: readonly string[] = ['dingtalk', 'wecom', 'wechat'];

export function regionalPlatformOf(name: string): RegionalPlatform | null {
  const head = name.split(':')[0].replace(/Bot$/, '');
  return PLATFORMS.includes(head) ? head as RegionalPlatform : null;
}

export interface RegionalTransport {
  readonly platform: RegionalPlatform;
  identity(): string | null;
  start(): Promise<void>;
  close(): Promise<void>;
}

export interface RegionalDocument { isDestroyed(): boolean }

export interface RegionalProxy {
  authorize(document: RegionalDocument): Promise<unknown>;
  cancelAuthorization(document: RegionalDocument): Promise<unknown>;
  chooseDirectory(document: RegionalDocument, selected: string): Promise<unknown>;
}

export interface RegionalClientPorts {
  identity: RegionalIdentity;
  lifetime: RegionalGuard;
  control: RegionalControl;
  personal: readonly RegionalTransport[];
  proxy?: RegionalProxy;
  imStarted(): boolean;
  serialize<T>(operation: () => Promise<T>): Promise<T>;
  quiesce(): Promise<void>;
}

type Phase = 'idle' | 'booting' | 'local' | 'draining' | 'quarantined' | 'remote';
type Check = () => void;
type Ownership = ReturnType<typeof createRegionalOwnership>;
type Lease = NonNullable<ReturnType<Ownership['recover']>['lease']>;
interface Entry { transport: RegionalTransport; live: boolean; closed: boolean; claim?: { releaseAfterClose(): void }; closing?: Promise<void> }
interface Pending { op: string; epoch: number; finish: 'drained' | 'abort'; resume: Phase; job?: Promise<RegionalReceipt> }
interface TeammateTransport { im: { init(): Promise<void>; dispose(strict?: boolean): Promise<void> } }

function refuse(code = 'REGIONAL_IM_NOT_HELD'): never { throw new Error(`[PRECONDITION_FAILED] ${code}`); }
const noop: Check = () => undefined;
const thenable = (value: unknown): value is Promise<unknown> =>
  typeof (value as { then?: unknown } | null)?.then === 'function';

export function createRegionalClientGate() {
  let ports: RegionalClientPorts | undefined;
  let ownership: Ownership | undefined;
  let lease: Lease | undefined;
  let startup: Check | undefined;
  let phase: Phase = 'idle';
  let generation = 0;
  let pending: Pending | undefined;
  const entries = new Set<Entry>();
  const inflight = new Set<Promise<unknown>>();
  const counts = { starts: 0, closes: 0, conflicts: 0 };

  const evidence: RegionalEvidence = {
    preflight() {
      const proxy = ports?.proxy;
      if (!proxy || [proxy.authorize, proxy.cancelAuthorization, proxy.chooseDirectory].some(f => typeof f !== 'function'))
        refuse('REGIONAL_PROXY_UNAVAILABLE');
      const covered = new Set(ports!.personal.map(transport => transport.platform));
      if (covered.size !== PLATFORMS.length || ports!.personal.length !== PLATFORMS.length) refuse('REGIONAL_TRANSPORT_UNAVAILABLE');
    },
    assertDrained() {
      if (phase !== 'draining' || inflight.size || [...entries].some(entry => entry.live || entry.claim || entry.closing))
        refuse('REGIONAL_IM_NOT_DRAINED');
    },
    assertActive() {
      if (phase !== 'booting') refuse();
    },
    assertRecovery(previous) {
      if (phase === 'remote' ? previous?.phase !== 'abort'
        : phase !== 'idle' || (previous && previous.phase !== 'abort'
          && !(previous.holder === 'desktop' && (previous.phase === 'take' || previous.phase === 'active')))) refuse();
    },
  };

  function required() {
    if (!ports || !ownership) refuse('REGIONAL_HANDOFF_DISABLED');
    return { ports, ownership };
  }

  function capture(starting = false): Check {
    const seen = generation;
    const check = () => {
      if (generation !== seen || !lease || !(phase === 'local' || (starting && phase === 'booting'))) refuse();
      lease.assertCurrent();
    };
    check();
    return check;
  }

  function run<T>(scope: RegionalPlatform | string | null, operation: (check: Check) => T): T {
    const platform = scope && regionalPlatformOf(scope);
    if (!ports || !platform) return operation(noop);
    const result = operation(capture());
    if (thenable(result)) {
      inflight.add(result);
      const done = () => { inflight.delete(result); };
      void result.then(done, done);
    }
    return result;
  }

  function register(transport: RegionalTransport): Entry {
    const entry: Entry = { transport, live: false, closed: true };
    entries.add(entry);
    return entry;
  }

  async function startEntry(entry: Entry, starting = false): Promise<void> {
    const check = capture(starting);
    if (entry.live || entry.closing) return;
    const identity = entry.transport.identity();
    if (!identity) return;
    startup?.();
    try {
      entry.claim = lease!.reserveCredential(entry.transport.platform, identity, () => {
        if (!entry.closed) refuse('IM_TRANSPORT_CLOSE_UNCONFIRMED');
      });
    } catch {
      check();
      counts.conflicts += 1;
      return;
    }
    entry.live = true;
    entry.closed = false;
    counts.starts += 1;
    await entry.transport.start();
    check();
  }

  function closeEntry(entry: Entry): Promise<void> {
    entry.closing ??= entry.transport.close().then(() => {
      entry.closed = true;
      entry.live = false;
      counts.closes += 1;
      entry.claim?.releaseAfterClose();
      entry.claim = undefined;
    }).finally(() => { entry.closing = undefined; });
    return entry.closing;
  }

  async function settle(job: Pending): Promise<RegionalReceipt> {
    const { ports: p, ownership: o } = required();
    phase = 'draining';
    try {
      await p.quiesce();
      while (inflight.size) await Promise.allSettled([...inflight]);
      return await p.serialize(async () => {
        const closed = await Promise.allSettled([...entries].map(closeEntry));
        if (closed.some(result => result.status === 'rejected')) throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
        const receipt = o[job.finish](p.control, job.op, job.epoch);
        phase = job.resume;
        pending = undefined;
        lease = undefined;
        startup = undefined;
        return receipt;
      });
    } catch (error) {
      phase = 'quarantined';
      throw error;
    }
  }

  function retry(job: Pending) {
    job.job ??= settle(job).finally(() => { job.job = undefined; });
    return job.job;
  }

  async function handover(op: string, epoch: number): Promise<RegionalReceipt> {
    const { ports: p, ownership: o } = required();
    if (pending) {
      if (pending.op !== op) refuse();
      return retry(pending);
    }
    if (phase === 'remote') return o.query(p.control, op) ?? refuse();
    if (phase !== 'local') refuse();
    const prepared = o.prepare(p.control, op, epoch);
    pending = { op, epoch: prepared.epoch, finish: 'drained', resume: 'remote' };
    return retry(pending);
  }

  async function reclaim(op: string, expectedEpoch: number): Promise<RegionalReceipt> {
    const { ports: p, ownership: o } = required();
    const prior = phase;
    if (prior !== 'idle' && prior !== 'remote') refuse();
    return p.serialize(async () => {
      if (phase !== prior || pending) refuse();
      const result = o.recover(p.control, op, expectedEpoch);
      if (!result.lease) return result.receipt;
      lease = result.lease;
      phase = 'booting';
      generation += 1;
      try {
        startup = lease.claimStartup();
        if (p.imStarted()) for (const entry of entries) await startEntry(entry, true);
        const receipt = o.active(p.control, op, result.receipt.epoch);
        phase = 'local';
        return receipt;
      } catch (error) {
        generation += 1;
        pending = { op, epoch: result.receipt.epoch, finish: 'abort', resume: prior };
        phase = 'draining';
        void retry(pending).catch(() => undefined);
        throw error;
      }
    });
  }

  function remote<T>(operation: (proxy: RegionalProxy, check: Check) => Promise<T>): Promise<T> | undefined {
    if (!ports || phase !== 'remote') return undefined;
    const proxy = ports.proxy ?? refuse('REGIONAL_PROXY_UNAVAILABLE');
    const seen = generation;
    return operation(proxy, () => { if (phase !== 'remote' || generation !== seen) refuse(); });
  }

  function alive(document: RegionalDocument | undefined): RegionalDocument {
    if (!document || document.isDestroyed()) refuse('REGIONAL_DOCUMENT_UNAVAILABLE');
    return document;
  }

  return {
    enable(next: RegionalClientPorts) {
      if (ports) refuse('REGIONAL_HANDOFF_ENABLED');
      ownership = createRegionalOwnership('desktop', next.identity, next.lifetime, evidence);
      ports = next;
      for (const transport of next.personal) register(transport);
    },
    enabled: () => ports !== undefined,
    phase: () => phase,
    counts: () => ({ ...counts, inflight: inflight.size, live: [...entries].filter(entry => entry.live).length }),
    admits(platform: RegionalPlatform): boolean {
      if (!ports) return true;
      try { capture(); return PLATFORMS.includes(platform); } catch { return false; }
    },
    assert(channel: string): void { run(channel, noop); },
    run,
    authorization<T>(kind: 'authorize' | 'cancel', document: RegionalDocument | undefined, local: (check: Check) => T): T | Promise<unknown> {
      return remote((proxy, check) => {
        check();
        const target = alive(document);
        return kind === 'authorize' ? proxy.authorize(target) : proxy.cancelAuthorization(target);
      }) ?? run('wechat', local);
    },
    chooseDirectory<T>(document: RegionalDocument, pick: () => Promise<string | null>, local: (check: Check) => T) {
      return remote(async (proxy, check) => {
        alive(document);
        const selected = await pick();
        check();
        const target = alive(document);
        if (selected === null) return { canceled: true as const };
        return { canceled: false as const, state: await proxy.chooseDirectory(target, selected) };
      }) ?? run('wechat', local);
    },
    wrapTeammate<T extends TeammateTransport>(channel: string, transport: T, identity: () => string | null): T {
      const platform = regionalPlatformOf(channel);
      if (!ports || !platform) return transport;
      const original = transport.im;
      const entry = register({
        platform, identity,
        start: () => original.init(),
        close: () => original.dispose(true),
      });
      const im = new Proxy(original, {
        get(target, key) {
          if (key === 'init') return () => startEntry(entry);
          if (key === 'dispose') return () => closeEntry(entry).then(() => { entries.delete(entry); });
          const value: unknown = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      return new Proxy(transport, { get: (target, key) => key === 'im' ? im : Reflect.get(target, key) });
    },
    async startLocal(): Promise<void> {
      if (!ports || phase !== 'local') return;
      await Promise.allSettled([...entries].map(entry => startEntry(entry)));
    },
    async closeLocal(): Promise<void> {
      if (!ports) return;
      const closed = await Promise.allSettled([...entries].map(closeEntry));
      if (closed.some(result => result.status === 'rejected')) throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
    },
    reclaim,
    handover,
  };
}

export type RegionalClientGate = ReturnType<typeof createRegionalClientGate>;
export const regionalClientGate = createRegionalClientGate();
