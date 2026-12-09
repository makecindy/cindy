import { randomUUID } from 'node:crypto';
import type { LegacyExecutionSnapshot } from './pluginLegacyMaintenance.js';

export const PLUGIN_LIFECYCLE_INVALIDATED = 'PLUGIN_LIFECYCLE_INVALIDATED';

export class PluginLifecycleInvalidated extends Error {
  constructor() { super(PLUGIN_LIFECYCLE_INVALIDATED); }
}

export interface PluginRunIdentity { owner: string; revision: string }
export interface PluginOperation { current(): boolean; generationCurrent(): boolean; release(): void }
export interface PluginRetirementReceipt extends PluginRunIdentity {
  instanceId: string;
  bootId: string;
  epoch: string;
  state: 'retiring' | 'retired' | 'unknown';
  retiredAt: string | null;
  oldWritesDrained: boolean;
  channelsRevoked: boolean;
  confirmationsInvalidated: boolean;
}
export interface PluginRetirementSnapshot {
  protocolVersion: 1;
  bootId: string;
  instanceId: string;
  currentEpoch: string | null;
  currentRevision: string | null;
  previousBoot: 'unknown';
  retirement: PluginRetirementReceipt | null;
  legacyExecution?: LegacyExecutionSnapshot;
}
interface Run {
  identity: PluginRunIdentity;
  epoch: string;
  active: boolean;
  operations: number;
  drained: Set<() => void>;
  retirement?: Promise<void>;
  accountBoundary?: boolean;
  receipt?: PluginRetirementReceipt;
}
export interface PluginRetirementDeps {
  admissionBlocked?(id: string): string | null;
  identity(id: string): PluginRunIdentity | null;
  invalidate(id: string): void;
  revoke(id: string, reason?: 'plugin-update'): Promise<void>;
  scopeOwner?(): string | null;
  now?(): number;
  timeoutMs?: number;
}

export class PluginRetirement {
  readonly bootId = randomUUID();
  private readonly runs = new Map<string, Run>();
  private readonly receipts = new Map<string, PluginRetirementReceipt>();

  constructor(private readonly deps: PluginRetirementDeps) {}

  admit(id: string): string | null {
    const blocked = this.deps.admissionBlocked?.(id);
    if (blocked) return blocked;
    const identity = this.deps.identity(id);
    if (!identity) return PLUGIN_LIFECYCLE_INVALIDATED;
    const key = id;
    const run = this.runs.get(key);
    if (run && !run.active && run.receipt?.state !== 'retired') return PLUGIN_LIFECYCLE_INVALIDATED;
    if (run?.active) return this.matches(run, identity) ? null : PLUGIN_LIFECYCLE_INVALIDATED;
    this.runs.set(key, { identity, epoch: randomUUID(), active: true, operations: 0, drained: new Set() });
    return null;
  }

  begin(id: string): PluginOperation {
    if (this.deps.admissionBlocked?.(id)) throw new PluginLifecycleInvalidated();
    if (!this.runs.has(id)) this.admit(id);
    const key = id;
    const run = this.runs.get(key);
    if (!run?.active || !this.matches(run, this.deps.identity(id))) throw new PluginLifecycleInvalidated();
    run.operations += 1;
    let released = false;
    const generationCurrent = () => run.active && this.runs.get(key) === run &&
      !this.deps.admissionBlocked?.(id) && this.matches(run, this.deps.identity(id));
    return {
      current: () => !released && generationCurrent(),
      generationCurrent,
      release: () => {
        if (released) return;
        released = true;
        run.operations -= 1;
        if (run.operations === 0) { for (const done of run.drained) done(); run.drained.clear(); }
      },
    };
  }

  async run<T>(id: string, current: () => boolean, work: (current: () => boolean) => Promise<T>): Promise<T> {
    if (!current()) throw new PluginLifecycleInvalidated();
    const operation = this.begin(id);
    const valid = () => current() && operation.current();
    try {
      const result = await work(valid);
      if (!valid()) throw new PluginLifecycleInvalidated();
      return result;
    } finally { operation.release(); }
  }

  retireAllForAccountBoundary(): Promise<void> {
    return Promise.allSettled([...this.runs.keys()].map(id => this.retireRun(id, undefined, true))).then(results => {
      const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
      if (errors.length) throw new AggregateError(errors, 'PLUGIN_ACCOUNT_RETIREMENT_FAILED');
    });
  }

  retire(id: string, reason?: 'plugin-update'): Promise<void> {
    return this.retireRun(id, reason, false);
  }

  private retireRun(id: string, reason: 'plugin-update' | undefined, accountBoundary: boolean): Promise<void> {
    const key = id;
    const run = this.runs.get(key);
    if (!run) return Promise.resolve();
    if (accountBoundary && (run.active || run.receipt?.state === 'retiring')) run.accountBoundary = true;
    if (run.retirement) return run.retirement;
    let retiringIdentity: PluginRunIdentity | null = null;
    const scopeOwner = () => this.deps.scopeOwner ? this.deps.scopeOwner() : this.deps.identity(id)?.owner ?? null;
    run.active = false;
    const receipt: PluginRetirementReceipt = {
      ...run.identity, instanceId: id, bootId: this.bootId, epoch: run.epoch,
      state: 'retiring', retiredAt: null, oldWritesDrained: false,
      channelsRevoked: false, confirmationsInvalidated: false,
    };
    run.receipt = receipt;
    this.receipts.set(this.receiptKey(id, run.identity.owner), receipt);
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    run.retirement = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
    let timeout: ReturnType<typeof setTimeout>;
    const fail = (error: unknown) => {
      if (receipt.state !== 'retiring') return;
      receipt.state = 'unknown';
      clearTimeout(timeout);
      run.drained.clear();
      reject(error);
    };
    timeout = setTimeout(() => fail(new Error('PLUGIN_RETIREMENT_TIMEOUT')), this.deps.timeoutMs ?? 15_000);
    try {
      retiringIdentity = run.accountBoundary ? run.identity : this.deps.identity(id);
      if (!run.accountBoundary && scopeOwner() !== run.identity.owner) throw new PluginLifecycleInvalidated();
      this.deps.invalidate(id);
      receipt.confirmationsInvalidated = true;
    } catch (error) { fail(error); return run.retirement; }
    const drained = run.operations === 0 ? Promise.resolve() : new Promise<void>(done => run.drained.add(done));
    void Promise.resolve().then(() => {
      if (!run.accountBoundary && scopeOwner() !== run.identity.owner) throw new PluginLifecycleInvalidated();
      return this.deps.revoke(id, reason);
    }).then(async () => {
      receipt.channelsRevoked = true;
      await drained;
      if (receipt.state !== 'retiring') return;
      const identity = run.accountBoundary ? run.identity : this.deps.identity(id);
      if (this.runs.get(key) !== run || (!run.accountBoundary && (scopeOwner() !== run.identity.owner ||
        identity?.revision !== retiringIdentity?.revision || identity?.owner !== retiringIdentity?.owner)))
        throw new PluginLifecycleInvalidated();
      receipt.oldWritesDrained = true;
      receipt.retiredAt = new Date(this.deps.now?.() ?? Date.now()).toISOString();
      receipt.state = 'retired';
      clearTimeout(timeout);
      resolve();
    }).catch(fail);
    return run.retirement;
  }

  read(id: string): PluginRetirementSnapshot {
    const identity = this.deps.identity(id);
    const key = id;
    const run = this.runs.get(key);
    const receipt = identity ? this.receipts.get(this.receiptKey(id, identity.owner)) : undefined;
    return {
      protocolVersion: 1, bootId: this.bootId, instanceId: id, previousBoot: 'unknown',
      currentEpoch: run?.active && this.matches(run, identity) ? run.epoch : null,
      currentRevision: identity?.revision ?? null,
      retirement: identity && receipt?.owner === identity.owner ? { ...receipt } : null,
    };
  }

  private receiptKey(id: string, owner: string): string { return JSON.stringify([owner, id]); }

  private matches(run: Run, identity: PluginRunIdentity | null): boolean {
    return identity !== null && run.identity.owner === identity.owner && run.identity.revision === identity.revision;
  }
}
