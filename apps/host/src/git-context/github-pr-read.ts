import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { GithubClient } from '@cindy/github-client';
import { isPrHost, parseGithubReadArgs, type GithubReadMethod } from '@cindy/maker-shared';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { eq, lt, sql } from 'drizzle-orm';
import { GithubReadService, type Journal } from '../../../desktop/src/main/git-context/githubReadService.js';
import { GithubReadTransport } from '../../../desktop/src/main/git-context/githubReadTransport.js';
import { readGithubDetails, readGithubFirstPages, type Connection } from '../../../desktop/src/main/git-context/githubPrDetails.js';
import { fetchPrRemoteBatchWithFallback, fetchPrRemoteRest, fetchPrRemoteWithFallback } from '../../../desktop/src/main/git-context/prSummary.js';
import {
  createPrStatusBroadcastGate,
  PrStatusService,
  withoutPrMetadata,
  type PrStatusQuery,
  type PrStatusResult,
} from '../../../desktop/src/main/git-context/prStatusService.js';
import { fetchGitlabMrStatus } from '../../../desktop/src/main/git-context/gitlabPrSummary.js';
import { createGitlabTokenChain } from '../../../desktop/src/main/git-context/gitlabTokenChain.js';
import { createGlabCliTokenSource, type GlabTokenResult } from '../../../desktop/src/main/git-context/glabCliTokenSource.js';
import type { GhCliLoginList } from '../../../desktop/src/main/git-context/ghCliTokenSource.js';
import { createRepoAccountResolver } from '../../../desktop/src/main/git-context/repoAccountResolver.js';
import { createRepoAccessProbe } from '../../../desktop/src/main/git-context/repoAccessProbe.js';
import type { GithubTokenReadResult } from '../../../desktop/src/main/git-context/githubToken.desktop.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { githubObservations } from '../../../desktop/src/main/localDb/schema.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { HostIpcOwnerScopeChangedError } from '../typed-error.mjs';
import { addHostIpcReplyCheck } from '../ipc-reply-checks.js';

type Context = Pick<HostIpcHandlerContext, 'owner' | 'signal'>;
export type GitlabCredential = { token: string; isCurrent(): boolean };
export type GitlabCredentialReader = (host: string) => GitlabCredential | null;
export interface PullRequestScope {
  key: string;
  check(): void;
  checkGithub(): void;
  checkWrite(): void;
  held: boolean;
  isHeld?(): boolean;
  holdGeneration: number;
  readToken(allowRefresh?: boolean): Promise<GithubTokenReadResult>;
  fetchGithub: typeof fetch;
  fetchGitlab(origin: string, signal: AbortSignal, isCurrent?: () => boolean): typeof fetch;
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const normalizeHostScopeFailure = (error: unknown): unknown =>
  error instanceof HostIpcOwnerScopeChangedError
  || (error instanceof Error && error.message === 'GITHUB_AUTH_CHANGED')
  || (error as { code?: unknown } | null)?.code === 'GITHUB_AUTH_CHANGED'
    ? Object.assign(new Error('GITHUB_AUTH_CHANGED'), { code: 'GITHUB_AUTH_CHANGED' })
    : error;
const normalizeHostScopeError = async <T>(work: Promise<T>): Promise<T> => {
  try {
    return await work;
  } catch (error) {
    throw normalizeHostScopeFailure(error);
  }
};
const noGithubToken = { ok: false, reason: 'gh-not-logged-in' } as const;
const noGitlabToken = { ok: false, reason: 'no-token' } as const;
type Request = {
  owner: Context['owner'];
  scope: PullRequestScope;
  github: GithubTokenReadResult;
  gitlab: ReadonlyMap<string, GlabTokenResult>;
  gitlabChecks: ReadonlyMap<string, () => boolean>;
  gitlabPluginDigests: ReadonlyMap<string, string>;
  cacheKey: string;
  refresh: boolean;
  credentialGeneration: number;
  scopeGeneration: number;
  needsGithub: boolean;
};

export function parsePullRequestQueries(value: unknown): PrStatusQuery[] {
  if (!Array.isArray(value)) throwIpcError('INVALID_PARAMS', 'Expected a PR query array');
  return value.map((item) => {
    const { owner, repo, prNumber: rawNumber, provider = 'github', host = 'github.com' } = item ?? {};
    const prNumber = Number(rawNumber);
    if (typeof owner !== 'string' || owner.length > 512 || typeof repo !== 'string' || repo.length > 100
        || !Number.isSafeInteger(prNumber) || prNumber < 1
        || (provider !== 'github' && provider !== 'gitlab')
        || !isPrHost(host) || host.length > 253 || (provider === 'github' && host !== 'github.com')
        || !/^[A-Za-z0-9_.-]+$/.test(repo)
        || !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(owner)
        || (provider === 'github' && owner.includes('/'))
        || `${owner}/${repo}`.split('/').some(part => part === '.' || part === '..')) {
      throwIpcError('INVALID_PARAMS', 'Invalid PR identity');
    }
    return { owner, repo, prNumber, ...(provider === 'gitlab' ? { provider, host: host.toLowerCase() } : {}) };
  }).slice(0, 10);
}

export function createHostPullRequestReader(deps: {
  capture(ctx: Context, github: boolean): PullRequestScope;
  deviceId(): string;
  readGitlabToken?(host: string): string | null;
  captureGitlabCredentialReader?(): GitlabCredentialReader | null;
  createGlabTokenSource?(): Parameters<typeof createGitlabTokenChain>[0]['glab'];
  listGhLogins: () => Promise<GhCliLoginList | null>;
  readGhTokenForLogin: (login: string) => Promise<string | null>;
  statusChanged?(owner: Context['owner'], status: PrStatusResult): void;
  observed?(query: PrStatusQuery, result: PrStatusResult): void;
  invalidated?(): void;
}) {
  const requests = new AsyncLocalStorage<Request>();
  let credentialGeneration = 0;
  let scopeGeneration = 0;
  let defaultGithubToken: string | null | undefined;
  const staleRequest = (request: Request) =>
    request.scopeGeneration !== scopeGeneration ||
    (request.needsGithub && request.credentialGeneration !== credentialGeneration);
  function active() {
    const request = requests.getStore();
    if (!request) throw new Error('GITHUB_READ_SCOPE_REQUIRED');
    if (staleRequest(request)) throw new HostIpcOwnerScopeChangedError();
    request.scope.check();
    return request;
  }
  type GitlabTokenEntry = {
    chain: ReturnType<typeof createGitlabTokenChain>;
    rejectedPluginDigest: string | null;
  };
  const gitlabChains = new Map<string, GitlabTokenEntry>();
  const gitlabChainKey = (scopeKey: string, host: string) => digest([scopeKey, host.toLowerCase()]);
  function gitlabChain(scopeKey: string, host: string): GitlabTokenEntry {
    const key = gitlabChainKey(scopeKey, host);
    const entry = gitlabChains.get(key) ?? {
      chain: createGitlabTokenChain({
        glab: (deps.createGlabTokenSource ?? createGlabCliTokenSource)(),
        pluginToken: () => null,
      }),
      rejectedPluginDigest: null,
    };
    gitlabChains.delete(key);
    gitlabChains.set(key, entry);
    if (gitlabChains.size > 64) gitlabChains.delete(gitlabChains.keys().next().value!);
    return entry;
  }
  const transport = new GithubReadTransport(
    (url, init) => active().scope.fetchGithub(url, init), Date.now, undefined, undefined,
    { quotaScope: scope => scope },
  );
  const transportScope = (token: string) => digest([active().scope.key, token]);
  async function run<T>(ctx: Context, github: boolean, hosts: string[], refresh: boolean, work: () => Promise<T>, allowCredentialRefresh = true) {
    let credentialGenerationAtStart = credentialGeneration;
    const scopeGenerationAtStart = scopeGeneration;
    const scope = deps.capture(ctx, github);
    const gitlabChecks = new Map<string, () => boolean>();
    const gitlabPluginDigests = new Map<string, string>();
    let reader: GitlabCredentialReader | null | undefined;
    const readPluginCredential = (host: string) => {
      try {
        if (reader === undefined) reader = deps.captureGitlabCredentialReader?.() ?? null;
        const credential = reader?.(host);
        const raw = credential?.token ?? deps.readGitlabToken?.(host);
        const token = raw?.trim();
        if (!raw || !token) return { ok: true, credential: null } as const;
        const isCurrent = credential?.isCurrent ?? (() => deps.readGitlabToken?.(host) === raw);
        return { ok: true, credential: { token, isCurrent } } as const;
      } catch {
        return { ok: false, credential: null } as const;
      }
    };
    const [token, gitlab] = await Promise.all([
      github ? scope.readToken(allowCredentialRefresh) : noGithubToken,
      Promise.all(hosts.map(async host => {
        const normalizedHost = host.toLowerCase();
        const entry = gitlabChain(scope.key, normalizedHost);
        const { ok: pluginReadSucceeded, credential } = readPluginCredential(host);
        const credentialDigest = credential ? digest(credential.token) : null;
        if (refresh || (pluginReadSucceeded && entry.rejectedPluginDigest !== null && credentialDigest !== entry.rejectedPluginDigest)) {
          entry.rejectedPluginDigest = null;
          entry.chain.invalidateNegativeCache();
        }
        let usedPlugin = false;
        const result = await entry.chain.readTokenDetailed(host, () => {
          if (!credential) return null;
          usedPlugin = true;
          gitlabChecks.set(host, credential.isCurrent);
          addHostIpcReplyCheck(ctx, credential.isCurrent);
          return credential.token;
        });
        if (usedPlugin && credentialDigest && result.ok) {
          gitlabPluginDigests.set(normalizedHost, credentialDigest);
        }
        return [host, result] as const;
      })),
    ]);
    ctx.signal.throwIfAborted();
    scope.checkGithub();
    if (scopeGenerationAtStart !== scopeGeneration || (github && credentialGenerationAtStart !== credentialGeneration))
      throw new HostIpcOwnerScopeChangedError();
    if (github) {
      const transientTokenFailure = !token.ok && (token.reason === 'gh-timeout' || token.reason === 'gh-exec-failed');
      if (!transientTokenFailure) {
        const currentToken = token.ok ? token.token : null;
        if (defaultGithubToken !== undefined && defaultGithubToken !== currentToken) {
          credentialGeneration += 1;
          credentialGenerationAtStart = credentialGeneration;
          for (const { service, needsGithub } of statusServices.values()) if (needsGithub) service.invalidate();
          statusServices.clear();
          repoAccounts.reset();
          transport.invalidate();
        }
        defaultGithubToken = currentToken;
      }
    }
    const cacheKey = digest([scope.key, scope.held, scope.holdGeneration, token.ok ? token.token : token.reason,
      gitlab.map(([host, read]) => [host, read.ok ? read.token : read.reason])]);
    const result = await requests.run(
      { owner: ctx.owner, scope, github: token, gitlab: new Map(gitlab), gitlabChecks, gitlabPluginDigests, cacheKey, refresh,
        credentialGeneration: credentialGenerationAtStart, scopeGeneration: scopeGenerationAtStart, needsGithub: github },
      work,
    );
    ctx.signal.throwIfAborted();
    scope.checkGithub();
    if (scopeGenerationAtStart !== scopeGeneration || (github && credentialGenerationAtStart !== credentialGeneration))
      throw new HostIpcOwnerScopeChangedError();
    if ([...gitlabChecks.values()].some(isCurrent => !isCurrent())) throw new HostIpcOwnerScopeChangedError();
    return result;
  }

  function client(token: string, q: PrStatusQuery, signal: AbortSignal) {
    return new GithubClient({ token, owner: q.owner, repo: q.repo, fetchImpl: async (input, init) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (url.origin !== 'https://api.github.com') throw new Error('INVALID_GITHUB_ORIGIN');
      const payload = await transport.read(transportScope(token), token, url.pathname + url.search, {
        ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) } : {}),
        refresh: active().refresh,
        signal,
      });
      return Response.json(payload);
    } });
  }
  const preferRest = (token: string) => {
    const key = transportScope(token);
    const graphql = transport.getRateLimitPressure(key, 'graphql').level;
    return (graphql === 'critical' || graphql === 'exhausted')
      && transport.getRateLimitPressure(key, 'rest').level !== 'exhausted';
  };
  function transportFetch(token: string, recoverySignal?: AbortSignal): typeof fetch {
    return async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.origin !== 'https://api.github.com') throw new Error('INVALID_GITHUB_ORIGIN');
      const signal = recoverySignal ?? init?.signal ?? undefined;
      const data = await transport.read(transportScope(token), token, url.pathname + url.search, {
        ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) } : {}),
        refresh: active().refresh,
        ttl: 0,
        ...(signal ? { signal } : {}),
      });
      return Response.json(data);
    };
  }
  const repoAccounts = createRepoAccountResolver({
    readToken: async () => active().github,
    listLogins: () => deps.listGhLogins(),
    readTokenForLogin: login => deps.readGhTokenForLogin(login),
    repoAccess: createRepoAccessProbe({
      fetchImpl: (token, signal) => {
        const inner = transportFetch(token, signal);
        return async (input, init) => {
          try {
            return await inner(input, init);
          } catch (error) {
            if (error instanceof HostIpcOwnerScopeChangedError) {
              throw Object.assign(new Error('GITHUB_AUTH_CHANGED'), { code: 'GITHUB_AUTH_CHANGED' });
            }
            throw error;
          }
        };
      },
    }),
  });
  const statusServices = new Map<string, { service: PrStatusService; needsGithub: boolean }>();
  function statusService() {
    const { cacheKey, needsGithub } = active();
    let entry = statusServices.get(cacheKey);
    if (!entry) {
      const broadcaster = createPrStatusBroadcastGate((status) => {
        const req = requests.getStore();
        if (!req || staleRequest(req) || req.scope.held || req.scope.isHeld?.() === true) return;
        deps.statusChanged?.(req.owner, status);
      });
      const service = new PrStatusService({
        readToken: q => repoAccounts.tokenFor(q),
        recoverToken: (q, failedToken, signal) => repoAccounts.recover(q, failedToken, signal),
        readGitlabToken: async host => active().gitlab.get(host) ?? noGitlabToken,
        rejectGitlabToken: host => {
          const request = active();
          const normalizedHost = host.toLowerCase();
          const entry = gitlabChains.get(gitlabChainKey(request.scope.key, normalizedHost));
          if (!entry) return;
          entry.chain.rejectToken(normalizedHost);
          const pluginDigest = request.gitlabPluginDigests.get(normalizedHost);
          if (pluginDigest) entry.rejectedPluginDigest = pluginDigest;
        },
        fetchGitlab: (token, q, signal, authHeader) => {
          const { scope, gitlabChecks } = active();
          const request = scope.fetchGitlab(`https://${q.host}`, signal, gitlabChecks.get(q.host!));
          return normalizeHostScopeError(fetchGitlabMrStatus(token, q, request, authHeader));
        },
        fetchPr: (token, q, signal) => normalizeHostScopeError(
          fetchPrRemoteWithFallback(client(token, q, signal), q, { shouldPreferRest: () => preferRest(token) }),
        ),
        fetchPrBatch: async (token, queries, signal) => {
          const results = await normalizeHostScopeError(fetchPrRemoteBatchWithFallback(queries, {
            executeGraphql: (query, variables) => transport.read(transportScope(token), token, '/graphql', {
              body: { query, variables }, refresh: active().refresh, signal,
            }),
            fetchRest: q => fetchPrRemoteRest(client(token, q, signal), q),
            shouldPreferRest: () => preferRest(token),
          }));
          return results.map(item => item.ok ? item : { ...item, error: normalizeHostScopeFailure(item.error) });
        },
        onInvalidated: () => broadcaster.reset(),
        onObserved: (query, result) => {
          const req = requests.getStore();
          if (!req || staleRequest(req) || req.scope.held || req.scope.isHeld?.() === true) return;
          try {
            req.scope.checkGithub();
            if ([...req.gitlabChecks.values()].some(isCurrent => !isCurrent())) return;
          } catch {
            return;
          }
          deps.observed?.(query, result);
          broadcaster.observe(query, result);
        },
      });
      entry = { service, needsGithub };
    }
    statusServices.delete(cacheKey);
    statusServices.set(cacheKey, entry);
    if (statusServices.size > 8) statusServices.delete(statusServices.keys().next().value!);
    return entry.service;
  }
  function withStatuses<T>(ctx: Context, queries: PrStatusQuery[], refresh: boolean,
    read: (service: PrStatusService, queries: PrStatusQuery[]) => Promise<T>, allowCredentialRefresh = true) {
    const hosts = [...new Set(queries.flatMap(q => q.provider === 'gitlab' && q.host ? [q.host] : []))].sort();
    return run(ctx, queries.some(q => q.provider !== 'gitlab'), hosts, refresh,
      () => read(statusService(), queries), allowCredentialRefresh);
  }
  const heldJournals = new Map<string, Journal>();
  const read = new GithubReadService(async () => {
    const request = active();
    if (!request.github.ok) throwIpcError('PRECONDITION_FAILED', 'GitHub sign-in is unavailable');
    const token = request.github.token;
    const scope = request.scope;
    const transportKey = transportScope(token);
    const account = getCurrentDbClientSnapshot();
    const db = !scope.held ? account?.client.drizzle : undefined;
    const check = () => {
      scope.checkGithub();
      if (db && account !== getCurrentDbClientSnapshot()) throw new HostIpcOwnerScopeChangedError();
    };
    let prepared: { pages: Record<string, Connection>; observedAt: number } | undefined;
    return {
      scope: db ? createHash('sha256').update(`${account!.userId}:${token}`).digest('hex')
        : digest([transportKey, scope.holdGeneration]),
      observationScope: digest([transportKey, scope.holdGeneration]),
      sourceDevice: deps.deviceId(),
      assertCurrent: async () => check(),
      status: async (pr, refresh, signal) => (await statusService().getStatuses([pr], { refresh, waitForFresh: true, signal }))[0]!,
      async prepareObservation(pr, head, refresh, signal) {
        prepared = await readGithubFirstPages(transport, transportKey, token, pr, head, refresh, signal);
        check();
      },
      details: (pr, kind, head, base, refresh, view, signal) => readGithubDetails({
        transport, scope: transportKey, token, pr, kind, head, base, refresh, view, signal,
        seed: prepared?.pages[kind], seedObservedAt: prepared?.observedAt,
      }),
      async readJournal(key) {
        check();
        if (!db) return structuredClone(heldJournals.get(key) ?? null);
        const row = db.select().from(githubObservations).where(eq(githubObservations.key, key)).get();
        return row ? JSON.parse(row.state) as Journal : null;
      },
      async writeJournal(key, journal) {
        check();
        if (!db) {
          heldJournals.delete(key);
          heldJournals.set(key, structuredClone(journal));
          if (heldJournals.size > 200) heldJournals.delete(heldJournals.keys().next().value!);
          return;
        }
        scope.checkWrite();
        const now = Date.now();
        const state = JSON.stringify(journal);
        db.transaction(tx => {
          tx.insert(githubObservations).values({ key, state, updatedAt: now })
            .onConflictDoUpdate({ target: githubObservations.key, set: { state, updatedAt: now } }).run();
          tx.delete(githubObservations).where(lt(githubObservations.updatedAt, now - 30 * 86400_000)).run();
          tx.delete(githubObservations).where(
            sql`${githubObservations.key} in (select key from github_observations order by updated_at desc limit -1 offset 200)`,
          ).run();
        });
      },
    };
  });

  function invalidateAll(scope: boolean) {
    if (scope) {
      scopeGeneration += 1;
      for (const { service } of statusServices.values()) service.invalidate();
    } else {
      credentialGeneration += 1;
      for (const { service, needsGithub } of statusServices.values()) if (needsGithub) service.invalidate();
    }
    statusServices.clear();
    repoAccounts.reset();
    transport.invalidate();
    deps.invalidated?.();
  }

  function readStatuses(ctx: Context, value: unknown, refresh: boolean, { allowCredentialRefresh = true } = {}) {
    return withStatuses(ctx, parsePullRequestQueries(value), refresh, (service, queries) =>
      service.getStatuses(queries, { refresh, waitForFresh: true, signal: ctx.signal }), allowCredentialRefresh);
  }

  return {
    invalidateStatuses() {
      invalidateAll(false);
    },
    invalidateScope() {
      invalidateAll(true);
    },
    async statuses(ctx: Context, value: unknown, options: unknown) {
      const refresh = (options as { refresh?: unknown } | null)?.refresh === true;
      return (await readStatuses(ctx, value, refresh)).map(withoutPrMetadata);
    },
    archiveStatuses(ctx: Context, queries: readonly PrStatusQuery[]) {
      return readStatuses(ctx, queries, false, { allowCredentialRefresh: false });
    },
    followed: <Cached extends boolean = false>(
      ctx: Context, queries: readonly PrStatusQuery[], { refresh = false, cached }: { refresh?: boolean; cached?: Cached },
    ) => withStatuses(ctx, [...queries], refresh, async (service, wanted) => (cached
      ? await service.cachedStatuses(wanted)
      : await service.getStatuses(wanted, { refresh, waitForFresh: true, signal: ctx.signal })) as
        Cached extends true ? (PrStatusResult | undefined)[] : PrStatusResult[]),
    read(ctx: Context, method: GithubReadMethod, value: unknown) {
      let args: ReturnType<typeof parseGithubReadArgs>;
      try { args = parseGithubReadArgs(value); }
      catch { throwIpcError('INVALID_PARAMS', 'Invalid GitHub read arguments'); }
      if ((args.device && args.device !== 'local' && args.device !== deps.deviceId())
          || (method === 'get_pr_details' && !args.kind)) {
        throwIpcError('INVALID_PARAMS', 'Invalid GitHub read arguments');
      }
      return run(ctx, true, [], args.freshness === 'refresh', () => {
        const { github } = active();
        if (!github.ok) return Promise.resolve({ ok: false, errorCode: github.reason, source_device: deps.deviceId() });
        return read.read(method, args, ctx.signal);
      });
    },
    resolve(ctx: Context, repository: string, number: number) {
      if (!/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(repository)
          || repository.endsWith('/.') || repository.endsWith('/..')
          || !Number.isSafeInteger(number) || number < 1) return { ok: false, reason: 'not-found' };
      return run(ctx, true, [], false, async () => {
        const { github } = active();
        if (!github.ok) return { ok: false, reason: 'not-connected' };
        try {
          const data = await transport.read(transportScope(github.token), github.token,
            `/repos/${repository.toLowerCase()}/issues/${number}`, { signal: ctx.signal }) as {
              title?: unknown; state?: unknown; pull_request?: unknown;
            };
          return { ok: true, kind: data.pull_request ? 'pr' : 'issue',
            title: typeof data.title === 'string' ? data.title.slice(0, 300) : '',
            state: data.state === 'closed' ? 'closed' : 'open' };
        } catch (error) {
          const status = (error as { status?: number }).status;
          return { ok: false, reason: status === 404 || status === 410 ? 'not-found'
            : status === 401 ? 'not-connected' : 'unavailable' };
        }
      });
    },
  };
}
