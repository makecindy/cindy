import type { ProviderAccountUsageResult } from '../../shared/providerAccountUsage.js';
import { parseBailianCodingUsage } from '../../shared/bailianCodingUsage.js';
import { readBoundBailianPersonalQuota } from './bailian-personal-usage.js';

interface BailianSessionPorts {
  prepare(): Promise<string | undefined>;
  createProfile(): Promise<string>;
  removeProfile(dir: string): Promise<void>;
  runCli(input: { executable: string; dir: string; signal: AbortSignal }, args: string[], timeout: number): {
    output: Promise<{ stdout: string }>;
    closed?: Promise<void>;
  };
}

const TTL = 5 * 60_000;
const MIN_RETRY = 15_000;
type Result = ProviderAccountUsageResult;
interface Session {
  owner: string;
  dir: string;
  executable: string;
  abort: AbortController;
  connected: boolean;
  cleanupFailed?: boolean;
  cleanup?: Promise<boolean>;
  child?: Promise<unknown>;
  pending?: Promise<Result>;
  last?: { result: Result; until: number; readAt: number };
}

const unavailable = (error: Extract<Result, { status: 'unavailable' }>['error']): Result => ({ status: 'unavailable', error });

export type BailianPlan = 'token-plan' | 'coding-plan';

function createBailianUsageSession(
  currentOwner: () => string,
  plan: BailianPlan,
  ports: BailianSessionPorts,
) {
  let active: Session | undefined;
  let starting: Promise<Result> | undefined;
  let clearing: Promise<boolean> | undefined;
  async function clear(session = active): Promise<boolean> {
    if (!session) return clearing ?? true;
    if (session.cleanup) return session.cleanup;
    session.connected = false;
    session.abort.abort();
    const cleanup = (async () => {
      await session.child?.catch(() => {});
      try {
        await ports.removeProfile(session.dir);
        if (active === session) active = undefined;
        session.cleanupFailed = false;
        return true;
      } catch {
        session.cleanupFailed = true;
        return false;
      }
    })();
    session.cleanup = cleanup;
    clearing = cleanup;
    const removed = await cleanup;
    if (session.cleanup === cleanup) session.cleanup = undefined;
    if (clearing === cleanup) clearing = undefined;
    return removed;
  }
  function command(session: Session, args: string[], timeout: number) {
    const { output, closed } = ports.runCli({ executable: session.executable, dir: session.dir, signal: session.abort.signal }, args, timeout);
    session.child = closed;
    return output;
  }

  async function read(owner: string, force: boolean): Promise<Result> {
    const session = active;
    if (!session || owner !== currentOwner() || owner !== session.owner) {
      if (session && session.owner !== currentOwner()) await clear(session);
      return unavailable('no-credentials');
    }
    if (!session.connected) {
      if (plan === 'coding-plan' && session.cleanupFailed && session.last?.result.status === 'ready') {
        return { ...session.last.result, stale: true };
      }
      return unavailable('updating');
    }
    if (session.pending) return session.pending;
    const now = Date.now();
    if (session.last && now < session.last.until && (!force || now < session.last.readAt + MIN_RETRY)) {
      return session.last.result;
    }
    session.pending = (async (): Promise<Result> => {
      let authFailed = false;
      const bindingRevision = () => active === session && session.connected && owner === currentOwner() ? session.dir : undefined;
      const readOfficialCli = async () => {
        try {
          const { stdout } = await command(session, ['usage', plan, '--output', 'json', '--timeout', '10'], 12_000);
          return JSON.parse(stdout) as unknown;
        } catch (error) {
          authFailed = (error as { code?: number }).code === 3;
          throw error;
        }
      };
      if (plan === 'coding-plan') {
        const revision = bindingRevision();
        const raw = await readOfficialCli().catch(() => undefined);
        if (!revision || bindingRevision() !== revision) return unavailable('no-credentials');
        if (authFailed) {
          return await clear(session) ? unavailable('auth') : {
            ...unavailable('unknown'), bailianCodingBinding: { state: 'disconnect-required' },
          };
        }
        const fetchedAt = Date.now();
        const snapshot = parseBailianCodingUsage(raw, fetchedAt);
        const previousReady = session.last?.result.status === 'ready' ? session.last.result : null;
        const result: Result = snapshot
          ? { status: 'ready', stale: false, snapshot }
          : previousReady
            ? { ...previousReady, stale: true, error: 'invalid-response' }
            : unavailable('invalid-response');
        session.last = { result, readAt: fetchedAt, until: snapshot
          ? Math.min(fetchedAt + TTL, ...snapshot.windows.map(window => window.resetsAt ?? Infinity))
          : fetchedAt + MIN_RETRY };
        return result;
      }
      const response = await readBoundBailianPersonalQuota({
        bindingRevision,
        readOfficialCli,
        now: Date.now,
      });
      if (response.status === 'unbound') return unavailable('no-credentials');
      if (authFailed) {
        await clear(session);
        return owner !== currentOwner() ? unavailable('no-credentials') : unavailable('auth');
      }
      const fetchedAt = Date.now();
      const previousReady = session.last?.result.status === 'ready' ? session.last.result : null;
      const result: Result = response.status === 'ready'
        ? { status: 'ready', stale: false, snapshot: { kind: 'bailian-personal-quota', ...response.quota, fetchedAt } }
        : previousReady
          ? { ...previousReady, stale: true, error: 'invalid-response' }
          : unavailable('invalid-response');
      session.last = {
        result, readAt: fetchedAt,
        until: response.status === 'ready'
          ? Math.min(fetchedAt + TTL, response.quota.resetsAt ?? Infinity)
          : fetchedAt + MIN_RETRY,
      };
      return result;
    })().finally(() => { session.pending = undefined; });
    return session.pending;
  }

  function connect(owner: string): Promise<Result> {
    if (owner !== currentOwner()) return Promise.resolve(unavailable('no-credentials'));
    if (starting) return Promise.resolve(unavailable('updating'));
    if (active?.owner === owner && active.connected) return read(owner, true);
    starting = (async (): Promise<Result> => {
      if (!(await clear())) return unavailable('unknown');
      const executable = await ports.prepare();
      if (owner !== currentOwner()) return unavailable('no-credentials');
      if (!executable) return unavailable('official-cli-missing');
      const dir = await ports.createProfile();
      const session: Session = { owner, dir, executable, abort: new AbortController(), connected: false };
      active = session;
      try {
        if (owner !== currentOwner()) return unavailable('no-credentials');
        await command(session, ['auth', 'login', '--oauth', '--console-region', 'cn-beijing'], 5 * 60_000);
        if (active !== session || owner !== currentOwner()) return unavailable('no-credentials');
        session.connected = true;
        return await read(owner, true);
      } catch {
        return unavailable(owner === currentOwner() ? 'auth' : 'no-credentials');
      } finally {
        if (!session.connected) await clear(session);
      }
    })().catch(() => unavailable('unknown')).finally(() => { starting = undefined; });
    return starting;
  }

  async function retire(): Promise<boolean> {
    const first = await clear();
    if (!starting) return first;
    await starting;
    return clear();
  }

  return { read, connect, clear, retire, async disconnect(owner: string): Promise<Result> {
    if (owner === currentOwner() && active?.owner === owner && !(await clear())) return unavailable('unknown');
    return unavailable('no-credentials');
  } };
}

export function createBailianUsageCore(
  currentOwner: () => string,
  plan: BailianPlan,
  connectionStamp: ((providerId: string) => string | undefined) | undefined,
  ports: BailianSessionPorts,
) {
  const create = (scopeOwner: () => string) => createBailianUsageSession(scopeOwner, plan, ports);
  const coding = plan === 'coding-plan' ? create(currentOwner) : undefined;

  interface Binding {
    owner: string;
    stamp: string;
    retired: boolean;
    retirement?: Promise<boolean>;
    session: ReturnType<typeof create>;
  }
  const bindings = new Map<string, Binding>();
  const isCurrent = (id: string, binding: Binding) => !binding.retired
    && binding.owner === currentOwner() && connectionStamp?.(id) === binding.stamp;

  function retire(id: string, binding: Binding): Promise<boolean> {
    if (binding.retirement) return binding.retirement;
    binding.retired = true;
    binding.retirement = binding.session.retire().then(removed => {
      if (removed && bindings.get(id) === binding) bindings.delete(id);
      return removed;
    }).finally(() => { binding.retirement = undefined; });
    return binding.retirement;
  }

  async function clear(): Promise<boolean> {
    if (coding) return coding.clear();
    const results = await Promise.all(Array.from(bindings, ([id, binding]) => retire(id, binding)));
    return results.every(Boolean);
  }

  async function clearIneligible(onInvalidated?: () => void): Promise<void> {
    const pending = Array.from(bindings).filter(([id, binding]) => !isCurrent(id, binding));
    const retired = pending.map(([id, binding]) => retire(id, binding));
    if (retired.length) onInvalidated?.();
    await Promise.all(retired);
  }

  return {
    clear,
    clearIneligible,
    async read(owner: string, force: boolean, providerId?: string): Promise<Result> {
      if (coding) return coding.read(owner, force);
      if (providerId === undefined || owner !== currentOwner()) return unavailable('no-credentials');
      const binding = bindings.get(providerId);
      if (binding && isCurrent(providerId, binding)) return binding.session.read(owner, force);
      if (binding && !binding.retired) await retire(providerId, binding);
      if (binding?.owner === owner) {
        await binding.retirement;
        if (owner === currentOwner() && bindings.get(providerId) === binding) return unavailable('unknown');
      }
      return unavailable('no-credentials');
    },
    async connect(owner: string, providerId?: string): Promise<Result> {
      if (coding) return coding.connect(owner);
      if (providerId === undefined || owner !== currentOwner()) return unavailable('no-credentials');
      const stamp = connectionStamp?.(providerId);
      if (!stamp) return unavailable('no-credentials');
      const previous = bindings.get(providerId);
      if (previous) {
        if (isCurrent(providerId, previous)) return previous.session.connect(owner);
        if (!(await retire(providerId, previous))) return unavailable('unknown');
        if (bindings.has(providerId)) return unavailable('updating');
      }
      if (owner !== currentOwner() || connectionStamp?.(providerId) !== stamp) return unavailable('no-credentials');
      const binding: Binding = {
        owner, stamp, retired: false,
        session: create(() => isCurrent(providerId, binding) ? owner : ''),
      };
      bindings.set(providerId, binding);
      return binding.session.connect(owner);
    },
    async disconnect(owner: string, providerId?: string): Promise<Result> {
      if (coding) return coding.disconnect(owner);
      if (providerId === undefined || owner !== currentOwner()) return unavailable('no-credentials');
      const binding = bindings.get(providerId);
      if (binding?.owner === owner && !(await retire(providerId, binding))) return unavailable('unknown');
      return unavailable('no-credentials');
    },
  };
}
