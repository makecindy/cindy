import { GithubClient } from '@cindy/github-client';
import { createLogger } from '../logger.js';
import type { RepoAccessPhase } from './repoAccountResolver.js';

const log = createLogger('git-context/ipc');
const FAILURE_LOG_INTERVAL_MS = 60_000;

type ProbeQuery = { owner: string; repo: string };

export function classifyRepoAccessFailure(err: unknown): string | null {
  const { status, code, name, message } = (err ?? {}) as { status?: unknown; code?: unknown; name?: unknown; message?: unknown };
  if (status === 404) return null;
  if (name === 'AbortError') return null;
  if (name === 'TimeoutError') return 'timeout';
  if (code === 'GITHUB_AUTH_CHANGED' || message === 'GITHUB_AUTH_CHANGED') return null;
  if (code === 'GITHUB_SAML_SSO_REQUIRED') return 'sso-required';
  if (code === 'GITHUB_RATE_LIMITED' || status === 429) return 'rate-limited';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (typeof status === 'number' && status >= 500) return 'server-error';
  if (typeof status === 'number') return 'http-error';
  return 'network-error';
}

export function createRepoAccessProbe(deps: {
  fetchImpl: (token: string, signal?: AbortSignal) => typeof fetch;
  now?: () => number;
  warn?: (message: string, data: Record<string, unknown>) => void;
}) {
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? ((message: string, data: Record<string, unknown>) => log.warn(message, data));
  let lastLoggedAt = -Infinity;
  return async (token: string, q: ProbeQuery, phase: RepoAccessPhase, signal?: AbortSignal): Promise<boolean | 'unknown'> => {
    try {
      await new GithubClient({
        token,
        owner: q.owner,
        repo: q.repo,
        fetchImpl: deps.fetchImpl(token, signal),
      }).getRepo();
      return true;
    } catch (err) {
      const reason = classifyRepoAccessFailure(err);
      const at = now();
      if (reason && at - lastLoggedAt >= FAILURE_LOG_INTERVAL_MS) {
        lastLoggedAt = at;
        warn('github repo access probe failed', { phase, reason });
      }
      return (err as { status?: unknown })?.status === 404 ? false : 'unknown';
    }
  };
}
