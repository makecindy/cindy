import { BRAND_NAME } from '@cindy/maker-shared/branding';

import {
  EXPIRY_SAFETY_MARGIN_MS,
  type GhostOauthBrokerBootstrapResult,
  type GhostOauthBrokerClient,
  type GhostOauthBrokerResult,
  type GhostOauthLogger,
  type GhostOauthTokenBundle,
} from './ghostOauthFlow.js';

export const SUPPORTED_TOKEN_BROKERS: ReadonlySet<string> = new Set(['feishu', 'jira', 'slack']);

const CLIENT_ISSUING_TOKEN_BROKERS: ReadonlySet<string> = new Set(['feishu', 'slack']);

const TRANSACTION_ISSUING_TOKEN_BROKERS: ReadonlySet<string> = new Set(['feishu']);

export function tokenBrokerIssuesClientId(slug: string | undefined): boolean {
  return slug !== undefined && CLIENT_ISSUING_TOKEN_BROKERS.has(slug);
}

export const UPSTREAM_REJECTION_CODES: ReadonlySet<string> = new Set([
  'FEISHU_OAUTH_FAILED',
  'JIRA_OAUTH_FAILED',
  'SLACK_OAUTH_FAILED',
]);

const JIRA_REAUTHORIZATION_SUGGESTED = 'JIRA_REAUTHORIZATION_SUGGESTED';

export const RELAYED_BROKER_ERROR_CODES: readonly string[] = [...UPSTREAM_REJECTION_CODES, JIRA_REAUTHORIZATION_SUGGESTED];

interface BrokerTokenResponse {
  accessToken?: unknown;
  refreshToken?: unknown;
  expiresIn?: unknown;
  scope?: unknown;
}

interface BrokerBootstrapResponse {
  clientId?: unknown;
  transactionId?: unknown;
  redirectUri?: unknown;
}

export interface GhostOauthBrokerApiError {
  code: string;
  statusCode: number;
  message: string;
}

export interface GhostOauthBrokerDeps {
  apiPost(path: string, body: Record<string, unknown>): Promise<unknown>;
  hasLoginToken(): boolean;
  logger?: GhostOauthLogger;
}

function toBundle(raw: unknown): GhostOauthTokenBundle | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const parsed = raw as BrokerTokenResponse;
  if (typeof parsed.accessToken !== 'string' || parsed.accessToken.length === 0) return null;
  const expiresIn = typeof parsed.expiresIn === 'number' && Number.isFinite(parsed.expiresIn)
    ? parsed.expiresIn
    : null;
  return {
    accessToken: parsed.accessToken,
    refreshToken: typeof parsed.refreshToken === 'string' && parsed.refreshToken.length > 0
      ? parsed.refreshToken
      : null,
    expiresAt: expiresIn !== null ? Date.now() + Math.max(0, expiresIn * 1000 - EXPIRY_SAFETY_MARGIN_MS) : null,
    grantedScope: typeof parsed.scope === 'string' && parsed.scope.length > 0 ? parsed.scope : null,
  };
}

function isApiError(err: unknown): err is GhostOauthBrokerApiError {
  return (
    typeof err === 'object' &&
    err !== null &&
    typeof (err as GhostOauthBrokerApiError).code === 'string' &&
    typeof (err as GhostOauthBrokerApiError).statusCode === 'number'
  );
}

export function createGhostOauthBrokerClient(deps: GhostOauthBrokerDeps): GhostOauthBrokerClient {
  const post = async (
    slug: string,
    action: 'bootstrap' | 'exchange' | 'refresh',
    body: Record<string, unknown>,
  ): Promise<{ ok: true; raw: unknown } | Extract<GhostOauthBrokerResult, { ok: false }>> => {
    if (!SUPPORTED_TOKEN_BROKERS.has(slug)) {
      return { ok: false, error: 'EXCHANGE_FAILED', invalidGrant: false, detail: `不支持的 tokenBroker:${slug}` };
    }
    if (!deps.hasLoginToken()) {
      return {
        ok: false,
        error: 'EXCHANGE_FAILED',
        invalidGrant: false,
        detail: `需要先登录 ${BRAND_NAME}(broker 授权经服务端完成)`,
      };
    }
    let raw: unknown;
    try {
      raw = await deps.apiPost(`/api/integrations/${slug}/oauth/${action}`, body);
    } catch (err) {
      if (isApiError(err)) {
        if (err.statusCode === 0 || err.code === 'NETWORK_ERROR') {
          return { ok: false, error: 'NETWORK', invalidGrant: false, detail: err.message };
        }
        if (err.statusCode === 404 || err.statusCode >= 500) {
          deps.logger?.warn('ghost oauth broker 服务不可用', {
            slug,
            action,
            status: err.statusCode,
            code: err.code,
          });
          const reauthorizationSuggested = slug === 'jira' && action === 'refresh' &&
            err.statusCode === 502 && err.code === JIRA_REAUTHORIZATION_SUGGESTED;
          return { ok: false, error: 'SERVICE_UNAVAILABLE', invalidGrant: false,
            ...(reauthorizationSuggested ? { reauthorizationSuggested } : {}) };
        }
        const invalidGrant = err.statusCode === 401 && UPSTREAM_REJECTION_CODES.has(err.code);
        deps.logger?.warn('ghost oauth broker 调用被拒', {
          slug,
          action,
          status: err.statusCode,
          code: err.code,
          invalidGrant,
        });
        return {
          ok: false,
          error: 'EXCHANGE_FAILED',
          invalidGrant,
          detail: `${err.code} ${err.message}`.slice(0, 200),
        };
      }
      return { ok: false, error: 'EXCHANGE_FAILED', invalidGrant: false, detail: String(err) };
    }
    return { ok: true, raw };
  };

  const call = async (
    slug: string,
    action: 'exchange' | 'refresh',
    body: Record<string, unknown>,
  ): Promise<GhostOauthBrokerResult> => {
    const posted = await post(slug, action, body);
    if (!posted.ok) return posted;
    const bundle = toBundle(posted.raw);
    if (!bundle) {
      return { ok: false, error: 'EXCHANGE_FAILED', invalidGrant: false, detail: 'broker 响应缺少 accessToken' };
    }
    return { ok: true, bundle };
  };

  const bootstrap = async (
    slug: string,
    { redirectUri }: { redirectUri: string },
  ): Promise<GhostOauthBrokerBootstrapResult | null> => {
    if (!tokenBrokerIssuesClientId(slug)) return null;
    const posted = await post(slug, 'bootstrap', { redirectUri });
    if (!posted.ok) return { ok: false, error: posted.error, detail: posted.detail };
    const parsed = (typeof posted.raw === 'object' && posted.raw !== null ? posted.raw : {}) as BrokerBootstrapResponse;
    const requiresTransactionId = TRANSACTION_ISSUING_TOKEN_BROKERS.has(slug);
    const transactionId =
      typeof parsed.transactionId === 'string' && parsed.transactionId.length > 0
        ? parsed.transactionId
        : undefined;
    if (
      typeof parsed.clientId !== 'string' || parsed.clientId.length === 0
      || (requiresTransactionId && transactionId === undefined)
    ) {
      return { ok: false, error: 'EXCHANGE_FAILED', detail: 'broker 授权应用响应字段不完整' };
    }
    if (parsed.redirectUri !== redirectUri) {
      return { ok: false, error: 'EXCHANGE_FAILED', detail: 'broker 返回的回调地址与本机不一致' };
    }
    return {
      ok: true,
      clientId: parsed.clientId,
      ...(transactionId !== undefined ? { transactionId } : {}),
    };
  };

  return {
    bootstrap,
    exchange: (slug, { code, redirectUri, codeVerifier, transactionId }) =>
      call(slug, 'exchange', {
        code,
        redirectUri,
        ...(codeVerifier !== undefined ? { codeVerifier } : {}),
        ...(transactionId !== undefined ? { transactionId } : {}),
      }),
    refresh: (slug, { refreshToken }) => call(slug, 'refresh', { refreshToken }),
  };
}
