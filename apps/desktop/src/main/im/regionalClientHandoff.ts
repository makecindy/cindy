import { finishRegionalSessions, type createRegionalTeammateDrain } from './regionalTeammateDrainCore.js';
import { createRegionalOwnership, type RegionalControl, type RegionalEvidence, type RegionalGuard,
  type RegionalIdentity, type RegionalReceipt } from './regionalOwnershipCore.js';

export type RegionalPlatform = 'dingtalk' | 'wecom' | 'wechat';
const PLATFORMS: readonly string[] = ['dingtalk', 'wecom', 'wechat'];

export function regionalPlatformOf(name: string): RegionalPlatform | null {
  const head = name.split(':')[0].replace(/Bot$/, '');
  return PLATFORMS.includes(head) ? head as RegionalPlatform : null;
}

export async function quiesceRegionalSessions(sessions: readonly { channel: string; disposeAllSessions(): Promise<void> }[]) {
  const results = await Promise.allSettled(sessions.filter(session => regionalPlatformOf(session.channel)).map(finishRegionalSessions));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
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
  teammates?: ReturnType<typeof createRegionalTeammateDrain> & { start(): Promise<void> };
  imStarted(): boolean;
  serialize<T>(operation: () => Promise<T>): Promise<T>;
  quiesce(): Promise<void>;
}

type Phase = 'idle' | 'booting' | 'local' | 'draining' | 'quarantined' | 'remote';
type Check = () => void;
type Ownership = ReturnType<typeof createRegionalOwnership>;
type Lease = NonNullable<ReturnType<Ownership['recover']>['lease']>;
interface Entry {
  transport: RegionalTransport;
  live: boolean;
  claims: Map<string, ReturnType<Lease['reserveCredential']> & { confirmClosed(): void }>;
  closing?: Promise<void>;
}
interface Pending { closed?: Set<Entry>; op: string; epoch: number; finish: 'drained' | 'abort' | 'retire'; resume: Phase; job?: Promise<RegionalReceipt | null> }
interface TeammateTransport { im: { init(): Promise<void>; dispose(strict?: boolean): Promise<void> } }

function refuse(code = 'REGIONAL_IM_NOT_HELD'): never { throw new Error(`[PRECONDITION_FAILED] ${code}`); }
const noop: Check = () => undefined;
const thenable = (value: unknown): value is Promise<unknown> =>
  typeof (value as { then?: unknown } | null)?.then === 'function';

export function createRegionalClientGate() {
  let ports: RegionalClientPorts | undefined;
  let ownership: Ownership | undefined;
  let lease: Lease | undefined;
  let localReceipt: RegionalReceipt | undefined;
  let startup: Check | undefined;
  let phase: Phase = 'idle';
  let generation = 0;
  let attachedArmed = false;
  let pending: Pending | undefined;
  const entries = new Set<Entry>();
  const personal = new Map<RegionalPlatform, Entry>();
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
    assertDrained(receipt) {
      ports?.teammates?.assertDrained(receipt);
      if (phase !== 'draining' || inflight.size || [...entries].some(entry => entry.live || entry.claims.size || entry.closing))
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
    return track(operation(capture()));
  }

  function runInbound<T>(channel: string, operation: (check?: Check) => T, source?: 'personal' | 'teammate'): T | undefined {
    if (!ports || (!regionalPlatformOf(channel) && (!ports.teammates || source === 'personal'))) return operation();
    let check: Check;
    try { check = capture(); } catch { return; }
    return track(operation(check));
  }

  function track<T>(result: T): T {
    if (thenable(result)) {
      inflight.add(result);
      const done = () => { inflight.delete(result); };
      void result.then(done, done);
    }
    return result;
  }

  function register(transport: RegionalTransport): Entry {
    const entry: Entry = { transport, live: false, claims: new Map() };
    entries.add(entry);
    return entry;
  }

  function releasePrevious(entry: Entry, keep: string | null) {
    for (const [identity, claim] of entry.claims) {
      if (identity === keep) continue;
      claim.confirmClosed();
      claim.releaseAfterClose();
      entry.claims.delete(identity);
    }
  }

  function reserve(entry: Entry, identity: string) {
    if (entry.closing || !entries.has(entry)) refuse();
    const current = entry.claims.get(identity);
    if (current) return current.assertCurrent();
    startup?.();
    let closed = false;
    const claim = lease!.reserveCredential(entry.transport.platform, identity, () => {
      if (!closed) refuse('IM_TRANSPORT_CLOSE_UNCONFIRMED');
    });
    entry.claims.set(identity, { ...claim, confirmClosed() { closed = true; } });
    entry.live = true;
    counts.starts += 1;
  }

  function personalEntry(platform: RegionalPlatform) {
    return personal.get(platform) ?? refuse('REGIONAL_TRANSPORT_UNAVAILABLE');
  }

  function personalOwnership(platform: RegionalPlatform) {
    if (!ports) return undefined;
    return () => {
      const assertCurrent = capture(true);
      const entry = personalEntry(platform);
      return {
        signal: lease!.signal,
        assertCurrent,
        reserveCredential(identity: string | null) {
          assertCurrent();
          if (identity !== null) reserve(entry, identity);
          return () => {
            assertCurrent();
            releasePrevious(entry, identity);
            entry.live = identity !== null;
          };
        },
      };
    };
  }

  async function startEntry(entry: Entry, starting = false): Promise<void> {
    const check = capture(starting);
    if (entry.live || entry.closing) return;
    const identity = entry.transport.identity();
    if (identity) {
      try {
        reserve(entry, identity);
      } catch {
        check();
        counts.conflicts += 1;
        return;
      }
    } else if (personal.get(entry.transport.platform) !== entry) return;
    await entry.transport.start();
    check();
  }

  function closeEntry(entry: Entry): Promise<void> {
    entry.closing ??= entry.transport.close().then(() => {
      releasePrevious(entry, null);
      entry.live = false;
      counts.closes += 1;
    }).finally(() => { entry.closing = undefined; });
    return entry.closing;
  }

  async function settle(job: Pending): Promise<RegionalReceipt | null> {
    const { ports: p, ownership: o } = required();
    phase = 'draining';
    const finish = async () => {
      await p.quiesce();
      while (inflight.size) await Promise.allSettled([...inflight]);
      await p.serialize(async () => undefined);
      const confirmed = job.closed ??= new Set<Entry>();
      const closed = await Promise.allSettled([...entries].map(async entry => {
        if (confirmed.has(entry)) return;
        await closeEntry(entry);
        confirmed.add(entry);
      }));
      if (closed.some(result => result.status === 'rejected')) throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
      await p.quiesce();
      if (inflight.size || [...entries].some(entry => entry.live || entry.claims.size || entry.closing))
        refuse('REGIONAL_IM_NOT_DRAINED');
    };
    try {
      if (p.teammates) await p.teammates.drain({ operationId: job.op, epoch: job.epoch, generation: p.identity.ownerGeneration }, finish, () => [...inflight]);
      else await finish();
      return await p.serialize(async () => {
        const receipt = job.finish === 'retire' ? o.retireCleanly() : o[job.finish](p.control, job.op, job.epoch);
        phase = job.resume;
        pending = undefined;
        lease = undefined;
        localReceipt = undefined;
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
      if (pending.finish === 'retire' || pending.op !== op || (pending.finish === 'drained' && lease?.epoch !== epoch)) refuse();
      return (await retry(pending)) ?? refuse();
    }
    if (phase === 'remote') return o.query(p.control, op) ?? refuse();
    if (phase !== 'local' || !lease || epoch !== lease.epoch) refuse();
    const prepared = o.prepare(p.control, op, epoch);
    if (prepared.phase !== 'prepare' || prepared.epoch !== lease.epoch + 1 || !lease.signal.aborted) refuse();
    pending = { op, epoch: prepared.epoch, finish: 'drained', resume: 'remote' };
    return (await retry(pending)) ?? refuse();
  }

  async function reclaim(
    op: string,
    expectedEpoch: number,
    options?: { skipStart?: boolean },
  ): Promise<RegionalReceipt> {
    const { ports: p, ownership: o } = required();
    const prior = phase;
    if (prior !== 'idle' && prior !== 'remote') refuse();
    const skipStart = options?.skipStart === true;
    if (skipStart && (prior !== 'idle' || [...entries].some(entry => entry.live || entry.claims.size || entry.closing))) {
      refuse();
    }
    return p.serialize(async () => {
      if (phase !== prior || pending) refuse();
      const result = o.recover(p.control, op, expectedEpoch);
      if (!result.lease) return result.receipt;
      lease = result.lease;
      phase = 'booting';
      generation += 1;
      let receipt: RegionalReceipt;
      try {
        startup = lease.claimStartup();
        if (!skipStart && p.imStarted()) for (const entry of entries) await startEntry(entry, true);
        receipt = o.active(p.control, op, result.receipt.epoch);
        localReceipt = receipt;
        phase = 'local';
      } catch (error) {
        generation += 1;
        pending = { op, epoch: result.receipt.epoch, finish: 'abort', resume: prior };
        phase = 'draining';
        void retry(pending).catch(() => undefined);
        throw error;
      }
      if (p.teammates) {
        p.teammates.resume();
        if (!skipStart && p.imStarted()) await p.teammates.start();
      }
      return receipt;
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
    armAttached() {
      attachedArmed = true;
    },
    isAttachedArmed: () => attachedArmed,
    enable(next: RegionalClientPorts) {
      if (ports) refuse('REGIONAL_HANDOFF_ENABLED');
      ownership = createRegionalOwnership('desktop', next.identity, next.lifetime, evidence);
      next.teammates?.enable(() => { capture(); });
      ports = next;
      for (const transport of next.personal) personal.set(transport.platform, register(transport));
    },
    rebind(next: RegionalClientPorts) {
      if (!ports) {
        ownership = createRegionalOwnership('desktop', next.identity, next.lifetime, evidence);
        next.teammates?.enable(() => { capture(); });
        ports = next;
        for (const transport of next.personal) personal.set(transport.platform, register(transport));
        return;
      }
      if ((phase !== 'idle' && phase !== 'remote') || pending || inflight.size > 0
        || [...entries].some(entry => entry.live || entry.claims.size || entry.closing)) {
        refuse('REGIONAL_HANDOFF_BUSY');
      }
      if (next.teammates) {
        if (!next.teammates.enabled()) next.teammates.enable(() => { capture(); });
        else if (next.teammates.drain !== ports.teammates?.drain) refuse('REGIONAL_HANDOFF_BUSY');
      }
      const nextOwnership = createRegionalOwnership('desktop', next.identity, next.lifetime, evidence);
      entries.clear();
      personal.clear();
      lease = undefined;
      localReceipt = undefined;
      startup = undefined;
      phase = 'idle';
      generation += 1;
      ownership = nextOwnership;
      ports = next;
      for (const transport of next.personal) personal.set(transport.platform, register(transport));
    },
    updateControl(control: RegionalControl) {
      if (!ports || pending || (phase !== 'local' && phase !== 'idle' && phase !== 'remote')
        || control.peerInstance !== ports.control.peerInstance) {
        refuse('REGIONAL_HANDOFF_BUSY');
      }
      control.assertCurrent();
      ports = { ...ports, control };
    },
    currentEpoch: () => lease?.epoch ?? null,
    ledgerTail(): RegionalReceipt | null {
      const { ownership: o } = required();
      return o.tail();
    },
    async abandonHandover(): Promise<RegionalReceipt | null> {
      required();
      if (!pending || pending.finish !== 'drained') refuse('REGIONAL_HANDOFF_BUSY');
      const job = pending;
      if (job.job) await job.job.catch(() => undefined);
      if (pending !== job) return null;
      job.finish = 'retire';
      job.resume = 'idle';
      return retry(job);
    },
    abortDrained(op: string, epoch: number): RegionalReceipt | null {
      const { ownership: o } = required();
      if ((phase !== 'idle' && phase !== 'remote') || pending || inflight.size > 0
        || [...entries].some(entry => entry.live || entry.claims.size || entry.closing)) {
        refuse('REGIONAL_HANDOFF_BUSY');
      }
      return o.abortDrained(op, epoch);
    },
    inspectBootEpoch(): number {
      const { ports: p, ownership: o } = required();
      if (phase !== 'idle' || pending || [...entries].some(entry => entry.live || entry.claims.size || entry.closing)) {
        refuse('REGIONAL_HANDOFF_BUSY');
      }
      return o.inspectRecovery(p.control).epoch;
    },
    async retireLocal(): Promise<void> {
      if (!ports || !ownership) return;
      if (pending) {
        if (pending.finish !== 'retire') refuse('REGIONAL_HANDOFF_BUSY');
        await retry(pending);
        return;
      }
      if (phase === 'idle' || phase === 'remote') return;
      if (phase !== 'local' || !lease || !localReceipt) refuse('REGIONAL_HANDOFF_BUSY');
      generation += 1;
      pending = { op: localReceipt.operationId, epoch: localReceipt.epoch, finish: 'retire', resume: 'idle' };
      await retry(pending);
    },
    personalOwnership,
    stopPersonal(platform: RegionalPlatform, fallback: () => Promise<void>) {
      return run(platform, () => ports ? closeEntry(personalEntry(platform)) : fallback());
    },
    startPersonal(platform: RegionalPlatform, fallback: () => Promise<void>) {
      return run(platform, () => ports ? startEntry(personalEntry(platform)) : fallback());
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
    runInbound,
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
        start: () => Reflect.apply(original.init, original, [true]),
        close: () => original.dispose(true),
      });
      const im = new Proxy(original, {
        get(target, key) {
          if (key === 'init' || key === 'initStrict') return () => run(platform, () => startEntry(entry));
          if ((platform === 'wecom' && key === 'setConfig') || (platform === 'dingtalk' && key === 'saveCredentials')) {
            return async (payload: unknown, ...args: unknown[]) => run(platform, async check => {
              const id = payload && typeof payload === 'object' && Reflect.get(payload, platform === 'wecom' ? 'botId' : 'appKey');
              if (typeof id !== 'string' || !id.trim() || entry.live) refuse();
              reserve(entry, id.trim());
              const result = await Reflect.apply(Reflect.get(target, key), target, [payload, ...args]);
              check();
              return result;
            });
          }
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
