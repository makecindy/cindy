import fsp from 'node:fs/promises';
import { retryAfterDelayMs } from '../host-settings/retryAfter.js';
import { parseCodexAccountIdentity } from './codex-auth-identity.js';
import { commitRenewedCodexLogin } from './codexRenewedLoginCore.js';
import { createTokenRefreshBackoff } from './tokenRefreshBackoff.js';

const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const OPENAI_TOKEN_URL = 'https://auth.openai.com/oauth/token';
const REFRESH_MARGIN_SEC = 120;
const REFRESH_FETCH_TIMEOUT_MS = 15_000;
const REJECTED_LOGIN_CODES = new Set(['invalid_grant', 'refresh_token_expired', 'refresh_token_reused', 'refresh_token_invalidated']);

export interface CodexAuthFile {
  auth_mode?: string;
  last_refresh?: string;
  tokens?: { access_token?: string; refresh_token?: string; id_token?: string; account_id?: string };
  [k: string]: unknown;
}

export interface CodexLoginRenewalPorts {
  beforeSend?(): void;
  outboundFetch(input: string, init?: RequestInit): Promise<Response>;
  log: { info(message: string, fields?: Record<string, unknown>): void; warn(message: string, fields?: Record<string, unknown>): void };
}

export const CODEX_LOGIN_RENEWAL_NOTES = {
  queue: 'Renewals of one login file run one after another for the whole process, whoever asks. '
    + 'Each reads the file again first, so a login that was already renewed or replaced is used instead of spending its refresh token twice.',
  rejected: 'The upstream can refuse a token before it expires. Then only the exact token that was refused is renewed.',
  failed: 'A failed renewal makes later callers wait, and callers already queued share its result. '
    + 'The wait is the same when the service reports the sign-in as ended, in case the report was wrong. Another refresh token in the file is sent at once.',
};

const refreshChains = new Map<string, Promise<void>>();
const refreshBackoffs = new Map<string, ReturnType<typeof createTokenRefreshBackoff>>();
const rejectedRefreshTokens = new Set<string>();

function isRejectedLogin(status: number, body: string): boolean {
  if (status < 400 || status >= 500 || status === 429) return false;
  try {
    const { error } = JSON.parse(body) as { error?: unknown };
    const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : error;
    return typeof code === 'string' && REJECTED_LOGIN_CODES.has(code.toLowerCase());
  } catch {
    return false;
  }
}

function jwtExpSec(token: string | undefined): number | null {
  const part = token?.split('.')[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(Buffer.from(b64, 'base64').toString('utf-8')) as { exp?: unknown };
    return typeof claims.exp === 'number' ? claims.exp : null;
  } catch {
    return null;
  }
}

function isExpired(accessToken: string | undefined): boolean {
  const exp = jwtExpSec(accessToken);
  return exp !== null && Date.now() / 1000 >= exp - REFRESH_MARGIN_SEC;
}

export interface CodexUsageLogin {
  key: string;
  state: 'live' | 'renewing' | 'ended';
}

export async function readCodexUsageLogin(authPath: string, accessToken: string): Promise<CodexUsageLogin | null> {
  const raw = await fsp.readFile(authPath, 'utf-8').catch(() => null);
  const key = raw === null ? undefined : parseCodexAccountIdentity(raw)?.principal;
  if (raw === null || !key) return null;
  const { tokens } = JSON.parse(raw) as CodexAuthFile;
  if (tokens?.access_token !== accessToken) return null;
  const expiresAt = jwtExpSec(accessToken);
  if (expiresAt === null || Date.now() / 1000 < expiresAt) return { key, state: 'live' };
  const refreshToken = tokens.refresh_token;
  const ended = !refreshToken || rejectedRefreshTokens.has(refreshToken);
  return { key, state: ended ? 'ended' : 'renewing' };
}

export function createCodexLoginRenewal({ outboundFetch, beforeSend, log }: CodexLoginRenewalPorts) {
async function readAuthFile(authPath: string): Promise<CodexAuthFile | null> {
  try {
    return JSON.parse(await fsp.readFile(authPath, 'utf-8')) as CodexAuthFile;
  } catch {
    return null;
  }
}

async function renew(authPath: string, current: CodexAuthFile, stale: (accessToken: string | undefined) => boolean): Promise<CodexAuthFile> {
  let result = current;
  const backoff = refreshBackoffs.get(authPath) ?? createTokenRefreshBackoff();
  refreshBackoffs.set(authPath, backoff);
  const seenRevision = backoff.revision();
  const run = (refreshChains.get(authPath) ?? Promise.resolve()).then(async () => {
    const fresh = await readAuthFile(authPath);
    if (fresh === null) return;
    if (!stale(fresh.tokens?.access_token)) {
      result = fresh;
      return;
    }
    const refreshToken = fresh.tokens?.refresh_token;
    if (!refreshToken) {
      log.warn('access_token 过期但无 refresh_token,无法刷新(请在设置里重新登录 OpenAI)');
      result = fresh;
      return;
    }
    if (backoff.blocks(refreshToken, 'request', seenRevision)) {
      result = fresh;
      return;
    }
    beforeSend?.();
    log.info('bridge 兜底刷新 codex access_token', { last_refresh: fresh.last_refresh });
    let serverWaitMs: number | null = null;
    let tok: { access_token?: string; refresh_token?: string; id_token?: string } | undefined;
    try {
      const res = await outboundFetch(OPENAI_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CODEX_CLIENT_ID }).toString(),
        signal: AbortSignal.timeout(REFRESH_FETCH_TIMEOUT_MS),
      });
      serverWaitMs = retryAfterDelayMs(res);
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        if (isRejectedLogin(res.status, body)) rejectedRefreshTokens.add(refreshToken);
        log.warn('codex token 刷新失败', { status: res.status, body: body.slice(0, 300) });
        result = fresh;
        return;
      }
      tok = (await res.json()) as NonNullable<typeof tok>;
      if (!tok.access_token) {
        log.warn('codex token 刷新响应缺 access_token');
        result = fresh;
        return;
      }
    } finally {
      if (tok?.access_token) backoff.clear();
      else backoff.recordFailure(refreshToken, serverWaitMs);
    }
    rejectedRefreshTokens.delete(refreshToken);
    const next: CodexAuthFile = {
      ...fresh,
      last_refresh: new Date().toISOString(),
      tokens: {
        ...fresh.tokens,
        access_token: tok.access_token,
        refresh_token: tok.refresh_token ?? fresh.tokens?.refresh_token,
        id_token: tok.id_token ?? fresh.tokens?.id_token,
      },
    };
    result = commitRenewedCodexLogin(authPath, refreshToken, next) ?? {};
  });
  const settled = run.catch(() => undefined);
  refreshChains.set(authPath, settled);
  void settled.then(() => { if (refreshChains.get(authPath) === settled) refreshChains.delete(authPath); });
  await run.catch((err) => {
    log.warn('token 刷新异常', { err: err instanceof Error ? err.message : String(err) });
  });
  return result;
}

async function refreshIfNeeded(authPath: string, current: CodexAuthFile): Promise<CodexAuthFile> {
  return isExpired(current.tokens?.access_token) ? renew(authPath, current, isExpired) : current;
}

async function renewRejected(authPath: string, accessToken: string): Promise<void> {
  await renew(authPath, {}, current => current === accessToken);
}

return { readAuthFile, refreshIfNeeded, renewRejected, isExpired };
}
