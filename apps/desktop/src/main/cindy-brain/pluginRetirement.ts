import { createIpcError } from '../../shared/ipc-errors.js';
import type { Logger } from '../logger.js';

export const PLUGIN_RETIREMENT_TIMEOUT_MS = 15_000;
export const PLUGIN_LIFECYCLE_INVALIDATED = 'PLUGIN_LIFECYCLE_INVALIDATED';

export class PluginLifecycleInvalidated extends Error {
  constructor() { super(PLUGIN_LIFECYCLE_INVALIDATED); }
}

export interface PluginRunIdentity { owner: string; revision: string }
export interface PluginOperation { current(): boolean; generationCurrent(): boolean; release(): void }
interface Run {
  identity: PluginRunIdentity;
  state: 'active' | 'retiring' | 'retired' | 'failed';
  operations: number;
  drained: Set<() => void>;
  retirement?: Promise<void>;
  accountBoundary?: boolean;
  supersedeUpdate?: () => void;
}
export interface LocalUpdateProcessWait {
  signal: AbortSignal;
  onTimeout(error: Error, stopCurrent: () => boolean): void;
}
export type PluginAdmissionRejectedReason =
  | 'admission-held'
  | 'identity-missing'
  | 'retirement-in-progress'
  | 'retirement-failed'
  | 'identity-mismatch';
export interface PluginRetirementDeps {
  identity(id: string): PluginRunIdentity | null;
  invalidate(id: string): void;
  revoke(id: string, reason?: 'plugin-update', wait?: LocalUpdateProcessWait): Promise<void>;
  scopeOwner?(): string | null;
  timeoutMs?: number;
  onFailed?(id: string): void;
  log: Pick<Logger, 'warn'>;
}

export class PluginRetirement {
  private readonly runs = new Map<string, Run>();
  private readonly admissionHolds = new Map<string, Set<symbol>>();
  private readonly log: Pick<Logger, 'warn'>;

  constructor(private readonly deps: PluginRetirementDeps) {
    this.log = deps.log;
  }

  holdAdmission(id: string): () => void {
    const holds = this.admissionHolds.get(id) ?? new Set<symbol>();
    const token = Symbol();
    holds.add(token);
    this.admissionHolds.set(id, holds);
    return () => {
      if (!holds.delete(token)) return;
      if (holds.size === 0) this.admissionHolds.delete(id);
    };
  }

  admit(id: string): string | null {
    if (this.admissionHolds.has(id)) return this.rejectAdmission('admission-held');
    const identity = this.deps.identity(id);
    if (!identity) return this.rejectAdmission('identity-missing');
    const key = id;
    const run = this.runs.get(key);
    if (run && run.state !== 'active' && run.state !== 'retired') {
      return this.rejectAdmission(run.state === 'failed' ? 'retirement-failed' : 'retirement-in-progress');
    }
    if (run?.state === 'active') {
      return this.matches(run, identity) ? null : this.rejectAdmission('identity-mismatch');
    }
    this.runs.set(key, { identity, state: 'active', operations: 0, drained: new Set() });
    return null;
  }

  private rejectAdmission(reason: PluginAdmissionRejectedReason): string {
    this.log.warn('plugin lifecycle admission rejected', { stage: 'plugin-admission', reason });
    return PLUGIN_LIFECYCLE_INVALIDATED;
  }

  begin(id: string): PluginOperation {
    if (this.admit(id) !== null) throw new PluginLifecycleInvalidated();
    const key = id;
    const run = this.runs.get(key)!;
    run.operations += 1;
    let released = false;
    const generationCurrent = () => run.state === 'active' && this.runs.get(key) === run &&
      this.matches(run, this.deps.identity(id));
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

  retireForLocalUpdate(id: string, installed: () => boolean, released: Promise<void>, resume: () => void): Promise<void> | undefined {
    const run = this.runs.get(id);
    if (run?.state !== 'active') return undefined;
    const controller = new AbortController();
    const deadline = performance.now() + (this.deps.timeoutMs ?? PLUGIN_RETIREMENT_TIMEOUT_MS);
    let stopCurrent: (() => boolean) | undefined;
    let superseded = false;
    const expired = Promise.withResolvers<never>();
    const eligible = () => !superseded && stopCurrent?.() === true && this.matches(run, this.deps.identity(id)) && installed();
    const retired = this.retireRun(id, 'plugin-update', false, {
      signal: controller.signal,
      onTimeout(error, current) {
        stopCurrent = current;
        expired.reject(error);
      },
      canFinish: () => !stopCurrent || (performance.now() < deadline && eligible()),
      waitForRelease: () => stopCurrent ? released : undefined,
    });
    run.supersedeUpdate = () => { superseded = true; };
    void retired.then(() => {
      if (stopCurrent && this.runs.get(id) === run && !this.admissionHolds.has(id) && eligible()) resume();
    }).catch(() => {}).finally(() => {
      controller.abort();
      delete run.supersedeUpdate;
    });
    return Promise.race([expired.promise, retired]);
  }

  private retireRun(id: string, reason: 'plugin-update' | undefined, accountBoundary: boolean,
    update?: LocalUpdateProcessWait & { canFinish(): boolean; waitForRelease(): Promise<void> | undefined }): Promise<void> {
    const key = id;
    const run = this.runs.get(key);
    if (!run) return Promise.resolve();
    if (accountBoundary && (run.state === 'active' || run.state === 'retiring')) run.accountBoundary = true;
    if (run.retirement) { run.supersedeUpdate?.(); return run.retirement; }
    let retiringIdentity: PluginRunIdentity | null = null;
    const scopeOwner = () => this.deps.scopeOwner ? this.deps.scopeOwner() : this.deps.identity(id)?.owner ?? null;
    run.state = 'retiring';
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    run.retirement = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
    let timeout: ReturnType<typeof setTimeout>;
    const fail = (error: unknown) => {
      if (run.state !== 'retiring') return;
      run.state = 'failed';
      clearTimeout(timeout);
      run.drained.clear();
      reject(error);
      this.deps.onFailed?.(id);
    };
    timeout = setTimeout(() => fail(new Error('PLUGIN_RETIREMENT_TIMEOUT')), this.deps.timeoutMs ?? PLUGIN_RETIREMENT_TIMEOUT_MS);
    try {
      retiringIdentity = run.accountBoundary ? run.identity : this.deps.identity(id);
      if (!run.accountBoundary && scopeOwner() !== run.identity.owner) throw new PluginLifecycleInvalidated();
      this.deps.invalidate(id);
    } catch (error) { fail(error); return run.retirement; }
    const drained = run.operations === 0 ? Promise.resolve() : new Promise<void>(done => run.drained.add(done));
    void Promise.resolve().then(() => {
      if (!run.accountBoundary && scopeOwner() !== run.identity.owner) throw new PluginLifecycleInvalidated();
      return this.deps.revoke(id, reason, update);
    }).then(async () => {
      await drained;
      const release = update?.waitForRelease();
      if (release) await release;
      if (run.state !== 'retiring') return;
      const identity = run.accountBoundary ? run.identity : this.deps.identity(id);
      if (update?.canFinish() === false || this.runs.get(key) !== run || (!run.accountBoundary && (scopeOwner() !== run.identity.owner ||
        identity?.revision !== retiringIdentity?.revision || identity?.owner !== retiringIdentity?.owner)))
        throw new PluginLifecycleInvalidated();
      run.state = 'retired';
      clearTimeout(timeout);
      resolve();
    }).catch(fail);
    return run.retirement;
  }

  hasFailed(id?: string): boolean {
    if (id === undefined) {
      for (const run of this.runs.values()) {
        if (run.state === 'failed') return true;
      }
      return false;
    }
    const run = this.runs.get(id);
    return run?.state === 'failed' &&
      run.identity.owner === (this.deps.scopeOwner ? this.deps.scopeOwner() : this.deps.identity(id)?.owner);
  }

  async retireOrRequireRestart(id: string, reason?: 'plugin-update'): Promise<void> {
    try {
      await this.retire(id, reason);
    } catch (error) {
      this.assertRestartNotRequired(id, error);
      throw error;
    }
  }

  assertRestartNotRequired(id: string, cause?: unknown): void {
    if (this.hasFailed(id)) {
      throw createIpcError('GHOST_RESTART_REQUIRED', 'Restart Cindy to use this plugin again', { cause });
    }
  }

  hasOperations(id: string): boolean {
    return (this.runs.get(id)?.operations ?? 0) > 0;
  }

  activeCount(): number {
    let count = 0;
    for (const run of this.runs.values()) {
      count += run.operations + (run.state === 'retiring' ? 1 : 0);
    }
    return count;
  }

  private matches(run: Run, identity: PluginRunIdentity | null): boolean {
    return identity !== null && run.identity.owner === identity.owner && run.identity.revision === identity.revision;
  }
}
