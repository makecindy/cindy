import { GithubClient } from '@cindy/github-client';

import {
  MY_ISSUES_REPOSITORY,
  type MyIssuesDegradedReason,
  type SubmittedIssueRecord,
} from '../../shared/myIssues.js';
import { createLogger } from '../logger.js';
import { parseIssuePage } from './githubIssuePayload.js';
import {
  callCindyGithubOperation,
  CINDY_GITHUB_SECRET_KEY,
  type GithubUserIssueSubmitterDeps,
} from './githubUserIssueSubmitter.js';
import {
  SEARCH_PAGE_SIZE,
  type GithubEnhancementViewer,
  type MyIssuesServiceDeps,
  type PlatformIssuesOutcome,
  type RemoteIssuePage,
} from './myIssuesService.js';

const log = createLogger('github-issue/my-issues-runtime');

export const PLATFORM_MY_ISSUES_PATH = '/api/github/issues/mine';
const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const PLATFORM_FETCH_TIMEOUT_MS = 10_000;
const GHOST_IDENTITY_TIMEOUT_MS = 5_000;
const GHOST_SEARCH_TIMEOUT_MS = 4_000;

export interface MyIssuesPlatformRequest {
  method: 'GET';
  baseUrl: () => string;
  timeoutMs: number;
  signal?: AbortSignal;
  beforeDispatch?: () => void;
  authAdmission?: () => boolean;
}

export interface MyIssuesRequestAdmission {
  readonly signal: AbortSignal;
  assertCurrent(): void;
}

export interface MyIssuesRuntimePorts {
  canUseAccountServices(): boolean;
  platformBaseUrl(): string;
  requestPlatform(path: string, init: MyIssuesPlatformRequest): Promise<unknown>;
  ghostDeps(): GithubUserIssueSubmitterDeps;
  ghostSecretSaved(instanceId: string, key: string): boolean;
  readGhCliToken(): Promise<string | null>;
  fetch: typeof fetch;
  readLedger(): SubmittedIssueRecord[];
}

export type MyIssuesRuntimeDeps = Omit<MyIssuesServiceDeps, 'writeSnapshot' | 'readScope'>;

export function mapPlatformFailure(err: unknown): MyIssuesDegradedReason {
  const statusCode =
    err && typeof err === 'object' && 'statusCode' in err
      ? (err as { statusCode?: unknown }).statusCode
      : undefined;
  if (statusCode === 404 || statusCode === 501) return 'platform-unavailable';
  if (statusCode === 401 || statusCode === 403) return 'not-signed-in';
  return 'fetch-failed';
}

export function authoredSearchParams(login: string): {
  q: string;
  sort: string;
  order: 'desc';
  per_page: number;
} {
  if (!GITHUB_LOGIN_RE.test(login)) {
    throw new Error(`refusing to search with a malformed GitHub login: ${login}`);
  }
  const { owner, repo } = MY_ISSUES_REPOSITORY;
  return {
    q: `repo:${owner}/${repo} is:issue author:${login}`,
    sort: 'created',
    order: 'desc',
    per_page: SEARCH_PAGE_SIZE,
  };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createMyIssuesRuntimeDeps(
  ports: MyIssuesRuntimePorts,
  admission?: MyIssuesRequestAdmission,
): MyIssuesRuntimeDeps {
  const gate = () => {
    if (!admission) return;
    admission.signal.throwIfAborted();
    admission.assertCurrent();
  };
  const admitted = () => {
    try {
      gate();
      return true;
    } catch {
      return false;
    }
  };
  const gatedFetch: typeof fetch = (input, init) => {
    gate();
    if (!admission) return ports.fetch(input, init);
    const signal = init?.signal ? AbortSignal.any([init.signal, admission.signal]) : admission.signal;
    return ports.fetch(input, { ...init, signal });
  };
  const ghost = (): GithubUserIssueSubmitterDeps => {
    const deps = ports.ghostDeps();
    return {
      ...deps,
      resolveInstanceId: (workdir, instanceId) => {
        gate();
        return deps.resolveInstanceId(workdir, instanceId);
      },
      callGhostTool: request => {
        gate();
        return deps.callGhostTool(request);
      },
    };
  };
  const readToken = () => {
    gate();
    return ports.readGhCliToken();
  };
  const repoScopedClient = (token: string) => new GithubClient({
    token,
    owner: MY_ISSUES_REPOSITORY.owner,
    repo: MY_ISSUES_REPOSITORY.repo,
    fetchImpl: gatedFetch,
  });
  const userScopedClient = (token: string) => new GithubClient({ token, fetchImpl: gatedFetch });

  async function fetchPlatformIssues(): Promise<PlatformIssuesOutcome> {
    if (!ports.canUseAccountServices()) {
      return { ok: false, reason: 'not-signed-in' };
    }
    try {
      gate();
      const data = await ports.requestPlatform(PLATFORM_MY_ISSUES_PATH, {
        method: 'GET',
        baseUrl: () => ports.platformBaseUrl(),
        timeoutMs: PLATFORM_FETCH_TIMEOUT_MS,
        ...(admission ? { signal: admission.signal, beforeDispatch: gate, authAdmission: admitted } : {}),
      });
      return { ok: true, page: parseIssuePage(data) };
    } catch (err) {
      const reason = mapPlatformFailure(err);
      log.debug('platform my-issues fetch failed', { reason, error: errorText(err) });
      return { ok: false, reason };
    }
  }

  async function readGhostViewerLogin(deps: GithubUserIssueSubmitterDeps, instanceId: string): Promise<string | null> {
    try {
      const operation = await callCindyGithubOperation(deps, 'get_current_user', {}, {
        timeoutMs: GHOST_IDENTITY_TIMEOUT_MS,
        instanceId,
      });
      if (!operation.ok) {
        log.debug('ghost viewer lookup unavailable', { message: operation.message });
        return null;
      }
      const login = (operation.data as { login?: unknown } | null)?.login;
      return typeof login === 'string' && login.trim().length > 0 ? login.trim() : null;
    } catch (err) {
      log.debug('ghost viewer lookup threw', { error: errorText(err) });
      return null;
    }
  }

  async function resolveGithubEnhancement(): Promise<GithubEnhancementViewer | null> {
    const ghostDeps = ghost();
    const instanceId = await ghostDeps.resolveInstanceId(null);
    const ghostConfigured = instanceId !== null && ports.ghostSecretSaved(instanceId, CINDY_GITHUB_SECRET_KEY);
    if (instanceId !== null) {
      const login = await readGhostViewerLogin(ghostDeps, instanceId);
      if (login) return { source: 'ghost', login, instanceId };
    }
    const token = await readToken();
    if (!token) {
      if (ghostConfigured) {
        throw new Error('github enhancement identity lookup failed on every configured channel');
      }
      return null;
    }
    const user = await userScopedClient(token).getCurrentUser();
    if (typeof user.login !== 'string' || user.login.length === 0) {
      throw new Error('gh cli viewer lookup returned no login');
    }
    return { source: 'gh-cli', login: user.login, token };
  }

  async function searchAuthoredIssues(viewer: GithubEnhancementViewer, login: string): Promise<RemoteIssuePage> {
    const params = authoredSearchParams(login);
    if (viewer.source === 'ghost') {
      const operation = await callCindyGithubOperation(ghost(), 'search_issues_and_prs', params, {
        timeoutMs: GHOST_SEARCH_TIMEOUT_MS,
        instanceId: viewer.instanceId,
      });
      if (!operation.ok) throw new Error(operation.message);
      return parseIssuePage(operation.data);
    }
    if (!viewer.token) throw new Error('gh-cli viewer is missing its token');
    return parseIssuePage(await repoScopedClient(viewer.token).searchIssuesAndPRs(params));
  }

  async function searchAuthoredIssuesFallback(login: string): Promise<RemoteIssuePage | null> {
    const token = await readToken();
    if (!token) return null;
    return parseIssuePage(await repoScopedClient(token).searchIssuesAndPRs(authoredSearchParams(login)));
  }

  return {
    readLedger: () => {
      gate();
      return ports.readLedger();
    },
    fetchPlatformIssues,
    resolveGithubEnhancement,
    searchAuthoredIssues,
    searchAuthoredIssuesFallback,
  };
}
