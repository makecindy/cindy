import type { SharingExecutorInput } from '@cindy/agent-net';
import { createProviderShareApi, providerShareGuestPeer } from '@cindy/device-link';
import type { AgentNetSharingRoute } from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import { agentNetShareOriginKey, sameAgentNetShareOrigin } from './agentNetShareRoutesCore.js';

type Route = Readonly<AgentNetSharingRoute>;
type Input = Readonly<SharingExecutorInput>;
type Active = { active: true; ownerDeviceId: string; generation: string; expiresAt: number; proofId: string };
type Result = Active | { active: false };
type Check = () => void;

export interface ExecutorRouteScope {
  readonly device: string;
  readonly revision: number;
  enabled(): boolean;
  allowLegacy(): boolean;
  pinned(shareId: string): Route | null;
  candidates(): readonly Route[];
  capture(input: Input): { current(): boolean; admit(): void };
  proof(route: Route, input: Input, generation: string): Active | null;
  verify(route: Route, input: Input, check: Check, signal?: AbortSignal): Promise<Result>;
  nativeRoster(route: Route, check: Check, signal: AbortSignal): Promise<unknown>;
  retryAt(route: Route): number | undefined;
  throttle(route: Route, retryAt: number): void;
  commit(previous: Route | null, next: Route | null, check: Check): boolean;
}

type Miss = { share: string; failures: number; until: number; code: string };
const backoff = [60_000, 120_000, 300_000, 900_000, 1_800_000];
const inactive = Object.freeze({ active: false } as const);

function denied(): never {
  throw new Error('AGENT_NET_EXECUTOR_ROUTE_UNAVAILABLE');
}

function clean(route: Route) {
  return route.kind === 'provider-share' && !route.guest && !route.retired &&
    route.seed === undefined && route.memberId === undefined && route.server && route.rootPublicKey &&
    route.networkId && route.hostDeviceId && (route.v === 2 || route.v === 3);
}

function validate(result: Active, generation?: string) {
  return result.active === true && result.generation && result.ownerDeviceId && result.proofId &&
    Number.isSafeInteger(result.expiresAt) && result.expiresAt > Date.now() &&
    (generation === undefined || generation === result.generation);
}

function errorInfo(error: unknown) {
  const row = error && typeof error === 'object' ? error : {};
  const status = 'status' in row ? row.status : 'statusCode' in row ? row.statusCode :
    'httpStatus' in row ? row.httpStatus : undefined;
  const retry = 'retryAt' in row && typeof row.retryAt === 'number' && Number.isFinite(row.retryAt) ? row.retryAt : 0;
  const code = 'code' in row && typeof row.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(row.code) ? row.code : '';
  return { status, retry, code };
}

export function createProviderShareExecutorRouteCore(live: () => ExecutorRouteScope | null) {
  let last: ExecutorRouteScope | null = null;
  let revision = -1;
  let epoch = 0;
  const misses = new Map<string, Miss>();
  const reading = new Set<string>();

  function invalidate(shareId?: string) {
    epoch++;
    for (const [key, value] of misses) if (shareId === undefined || value.share === shareId) misses.delete(key);
  }

  function open(value: Input, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const scope = live() ?? denied();
    const input = Object.freeze({ ...value });
    const share = input.shareId;
    providerShareGuestPeer(share, input.memberId, input.guestDeviceId);
    const device = scope.device;
    const version = scope.revision;
    if (!Number.isSafeInteger(version) || version < 0 || !device || input.executorDeviceId !== device) denied();
    if (scope !== last || revision !== version) {
      invalidate();
      last = scope;
      revision = version;
    }
    const token = epoch;
    const capture = scope.capture(input);
    const enabled = scope.enabled();
    const legacy = scope.allowLegacy();
    const original = scope.pinned(share);
    const pin = original && Object.freeze({ ...original });
    if (pin && (!clean(pin) || pin.resourceId !== share)) denied();

    function receipt(expected: Route | null) {
      signal?.throwIfAborted();
      if (live() !== scope || epoch !== token || scope.device !== device || scope.revision !== version ||
        !capture.current() || enabled !== scope.enabled() || legacy !== scope.allowLegacy()) denied();
      const current = scope.pinned(share);
      if (expected ? !current || !clean(current) || current.resourceId !== share || !sameAgentNetShareOrigin(current, expected) : current) denied();
    }
    function check() {
      receipt(pin);
    }
    check();

    function commit(next: Route | null) {
      function admit() {
        check();
        capture.admit();
        check();
      }
      admit();
      if (!scope.commit(pin, next, admit)) denied();
      for (const [key, value] of misses) if (value.share === share) misses.delete(key);
      receipt(next);
    }

    function sources() {
      if (pin) return [pin];
      const roots = new Map<string, Route>();
      for (const item of scope.candidates()) {
        if (!clean(item)) denied();
        const route = Object.freeze({ ...item, resourceId: share, aliases: undefined });
        const key = agentNetShareOriginKey(route);
        if (!roots.has(key)) roots.set(key, route);
      }
      return [...roots.values()];
    }

    async function native(route: Route) {
      check();
      const key = agentNetShareOriginKey(route);
      const until = scope.retryAt(route);
      if (until !== undefined && (!Number.isFinite(until) || until > Date.now())) return 'unknown';
      if (reading.has(key)) return 'unknown';
      reading.add(key);
      try {
        const timeout = AbortSignal.timeout(5000);
        const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
        function guard() {
          check();
          combined.throwIfAborted();
        }
        const api = createProviderShareApi({
          captureScope: () => ({ isCurrent() { guard(); return true; } }),
          request: async () => {
            guard();
            const response = await new Promise<unknown>((resolve, reject) => {
              const stop = () => reject(combined.reason);
              combined.addEventListener('abort', stop, { once: true });
              try {
                scope.nativeRoster(route, guard, combined).then(resolve, reject)
                  .finally(() => combined.removeEventListener('abort', stop));
              } catch (error) {
                combined.removeEventListener('abort', stop);
                reject(error);
              }
            });
            guard();
            if (!response || typeof response !== 'object' ||
              'authorityIncomplete' in response && response.authorityIncomplete !== false) denied();
            return response;
          },
        });
        const rows = await api.listOwned();
        guard();
        if (rows.retryAfterMs !== undefined) {
          scope.throttle(route, Date.now() + rows.retryAfterMs);
          return 'unknown';
        }
        if (rows.unavailableShareIds?.length || rows.retainedShareIds?.length || rows.shareBudgets?.some(row => row.remainingMs <= 0)) return 'unknown';
        const hits = rows.filter(row => row.shareId === share);
        if (!hits.length) return 'absent';
        return hits.length === 1 && hits[0].hostDeviceId === route.hostDeviceId ? 'native' : 'unknown';
      } catch (error) {
        check();
        const { status, retry, code } = errorInfo(error);
        if (status === 429 || status !== 401 && status !== 403 && code === 'RATE_LIMITED') {
          scope.throttle(route, retry > Date.now() ? retry : Date.now() + 60_000);
        }
        return 'unknown';
      } finally {
        reading.delete(key);
      }
    }
    return { scope, device, pin, input, enabled, legacy, check, commit, sources, native };
  }

  function proof(value: Input, generation: string) {
    const ctx = open(value);
    if (!ctx.enabled || !generation) return null;
    for (const route of ctx.sources()) {
      ctx.check();
      const result = ctx.scope.proof(route, ctx.input, generation);
      ctx.check();
      if (result && validate(result, generation) && (!ctx.pin || result.ownerDeviceId === ctx.pin.hostDeviceId)) return result;
    }
    return null;
  }

  async function check(value: Input, signal?: AbortSignal, generation?: string): Promise<Result | null> {
    const ctx = open(value, signal);
    const { input, pin, legacy, scope } = ctx;
    if (generation === '') denied();
    if (!ctx.enabled) return inactive;
    const routes = ctx.sources();
    let allowFallback = legacy;
    let confirmed = false;
    let failure: unknown;
    for (const route of routes) {
      ctx.check();
      const account = route.v === 2 && route.networkId.startsWith('account:');
      const remote = account && route.hostDeviceId !== ctx.device;
      const key = JSON.stringify([agentNetShareOriginKey(route), input.shareId]);
      let miss = misses.get(key);
      let result: Result | undefined;
      if (!pin && account && generation !== undefined) {
        const local = scope.proof(route, input, generation);
        ctx.check();
        if (local && validate(local, generation)) result = local;
      }
      if (!result && (!miss || Date.now() >= miss.until)) {
        try {
          result = await scope.verify(route, input, ctx.check, signal);
          ctx.check();
          misses.delete(key);
          miss = undefined;
        } catch (error) {
          ctx.check();
          const { status, retry, code } = errorInfo(error);
          if (status !== 404) {
            if (pin) throw error;
            failure = error;
            allowFallback = false;
            continue;
          }
          const failures = (miss?.failures ?? 0) + 1;
          const delay = backoff[Math.min(failures - 1, backoff.length - 1)];
          miss = { share: input.shareId, failures, until: Math.max(retry, Date.now() + delay), code: code || 'NOT_FOUND' };
          if (misses.size >= 512 && !misses.has(key)) {
            const oldest = misses.keys().next();
            if (!oldest.done) misses.delete(oldest.value);
          }
          misses.set(key, miss);
        }
      }
      if (result?.active === true) {
        if (!validate(result) || pin && result.ownerDeviceId !== pin.hostDeviceId) denied();
        if (validate(result, generation)) {
          if (!pin) {
            const next = Object.freeze({ ...route, hostDeviceId: result.ownerDeviceId });
            const bind = !account || generation !== undefined && await ctx.native(next) === 'native';
            ctx.check();
            if (!validate(result, generation)) return inactive;
            if (bind) ctx.commit(next);
          }
          return validate(result, generation) ? result : inactive;
        }
      } else if (!miss && result?.active !== false) denied();
      if (!account && !miss) allowFallback = false;
      if (legacy && account && (!pin || remote)) {
        const status = await ctx.native(route);
        ctx.check();
        if (status === 'absent' && pin) {
          ctx.commit(null);
          return null;
        }
        if (status !== 'absent') allowFallback = false;
        else confirmed = true;
      }
      if (pin) {
        if (miss) throw Object.assign(new Error(miss.code), { status: 404, retryAt: miss.until, code: miss.code });
        return inactive;
      }
    }
    ctx.check();
    if (failure) throw failure;
    return allowFallback && confirmed ? null : inactive;
  }
  return { check, proof, invalidate };
}
