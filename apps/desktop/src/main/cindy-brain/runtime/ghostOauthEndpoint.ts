import { getRemoteOauthContext, type RemoteOauthContext } from '../../plugin-oauth/context.js';
import { credentialErrorCode } from '../../secrets/ghostSecretStoreCore.js';
import { GhostKvError } from '../ghostKvStore.js';
import { assertGhostProtocolTargetCurrent, GhostProtocolTargetChangedError } from './ghostProtocolTargetGuard.js';
import { GHOST_SECRET_VALUE_MAX_CHARS } from './ghostSecretsEndpoint.js';
import type {
  GhostOauthAccountView,
  GhostOauthConnectResult,
  GhostOauthDecl,
} from '../ghostOauthAccounts.js';

export interface GhostOauthRequestOutcome {
  status: number;
  body?: string;
}

export interface GhostOauthEndpointManager {
  clientConfigured(instanceKey: string, secretKey: string, decl?: GhostOauthDecl): boolean;
  clientCustomized(instanceKey: string, secretKey: string): boolean;
  setClientConfig(instanceKey: string,
    secretKey: string,
    clientId: string,
    clientSecret?: string,
  ): boolean;
  clearClientConfig(instanceKey: string, secretKey: string): void;
  listAccounts(instanceKey: string, secretKey: string, decl?: GhostOauthDecl): GhostOauthAccountView[];
  captureConnectTarget?(instanceKey: string): unknown;
  connectAccount(instanceKey: string,
    secretKey: string,
    decl: GhostOauthDecl,
    opts?: {
      remote?: RemoteOauthContext;
      scopes?: readonly string[];
      clientId?: string;
      deliveryHosts?: readonly string[];
      expectedConnectTarget?: unknown;
      assertCurrent?: () => void;
    },
  ): Promise<GhostOauthConnectResult>;
  disconnectAccount(instanceKey: string, secretKey: string, accountId: string): boolean | void;
  setDefaultAccount(instanceKey: string, secretKey: string, accountId: string): boolean;
  reportInsufficientScopes(instanceKey: string,
    secretKey: string,
    scopes: readonly string[],
    declScopes: readonly string[],
  ): 'stored' | 'unchanged' | false;
}

export async function handleGhostOauthRequest(args: {
  method: string;
  pathname: string;
  readBodyText: () => Promise<string>;
  oauthSecrets: ReadonlyMap<string, GhostOauthDecl>;
  networkHosts?: readonly string[];
  manager: GhostOauthEndpointManager;
  ghostId: string;
  isCurrent?: () => boolean;
  isTokenBrokerAuthorized?: (instanceKey: string, brokerSlug?: string) => boolean;
  withMutationLock?: <T>(instanceKey: string, task: () => Promise<T> | T) => Promise<T>;
  onChanged?: (secretKey: string) => void;
  log?: { warn(message: string, meta?: Record<string, unknown>): void };
}): Promise<GhostOauthRequestOutcome> {
  const { method, pathname, readBodyText, oauthSecrets, networkHosts, manager, ghostId: instanceKey, log } =
    args;
  const remote = getRemoteOauthContext();
  if (args.isCurrent?.() === false) return { status: 403 };
  const assertCurrent = (): void => assertGhostProtocolTargetCurrent(args.isCurrent);
  const runMutation = async <T>(task: () => Promise<T> | T): Promise<T> => {
    const guardedTask = () => {
      assertCurrent();
      return task();
    };
    const result = await (args.withMutationLock?.(instanceKey, guardedTask) ?? guardedTask());
    assertCurrent();
    return result;
  };
  const notifyChanged = (secretKey: string): void => {
    try {
      args.onChanged?.(secretKey);
    } catch (err) {
      log?.warn('ghost oauth onChanged 通知失败(不影响入库结果)', { instanceKey,
        secretKey,
        err: String(err),
      });
    }
  };

  if (pathname === '/oauth') {
    if (method !== 'GET') return { status: 405 };
    try {
      const list = Array.from(oauthSecrets.entries()).map(([key, keyDecl]) => ({
        key,
        clientConfigured: manager.clientConfigured(instanceKey, key, keyDecl),
        clientCustom: manager.clientCustomized(instanceKey, key),
        accounts: manager.listAccounts(instanceKey, key, keyDecl),
      }));
      return { status: 200, body: JSON.stringify(list) };
    } catch (err) {
      log?.warn('ghost oauth 状态回查失败', { instanceKey, err: String(err) });
      return { status: 500 };
    }
  }

  const segments = pathname.slice('/oauth/'.length).split('/');
  const secretKey = segments[0] ?? '';
  const decl = secretKey ? oauthSecrets.get(secretKey) : undefined;
  if (!decl) return { status: 404 };
  const action = segments[1] ?? '';

  const readJsonBody = async (): Promise<
    { ok: true; body: Record<string, unknown> } | { ok: false; status: number }
  > => {
    let text: string;
    try {
      text = await readBodyText();
    } catch (err) {
      if (args.isCurrent?.() === false || err instanceof GhostProtocolTargetChangedError) return { ok: false, status: 403 };
      if (err instanceof GhostKvError && err.code === 'TOO_LARGE')
        return { ok: false, status: 413 };
      return { ok: false, status: 400 };
    }
    if (args.isCurrent?.() === false) return { ok: false, status: 403 };
    try {
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { ok: false, status: 400 };
      }
      return { ok: true, body: parsed as Record<string, unknown> };
    } catch {
      return { ok: false, status: 400 };
    }
  };

  if (action === 'client' && segments.length === 2) {
    if (decl.tokenBroker !== undefined) return { status: 405 };
    if (method === 'PUT' || method === 'POST') {
      const parsed = await readJsonBody();
      if (args.isCurrent?.() === false) return { status: 403 };
      if (!parsed.ok) return { status: parsed.status };
      const body = parsed.body;
      const clientId = typeof body.clientId === 'string' ? body.clientId.trim() : '';
      if (clientId.length === 0) return { status: 400 };
      if (clientId.length > GHOST_SECRET_VALUE_MAX_CHARS) return { status: 413 };
      let clientSecret: string | undefined;
      if (body.clientSecret !== undefined) {
        if (typeof body.clientSecret !== 'string') return { status: 400 };
        const trimmed = body.clientSecret.trim();
        if (trimmed.length > GHOST_SECRET_VALUE_MAX_CHARS) return { status: 413 };
        clientSecret = trimmed.length > 0 ? trimmed : undefined;
      }
      try {
        if (!(await runMutation(() =>
          manager.setClientConfig(instanceKey, secretKey, clientId, clientSecret)))) {
          return { status: 500 };
        }
        notifyChanged(secretKey);
        return { status: 204 };
      } catch (err) {
        if (err instanceof GhostProtocolTargetChangedError || args.isCurrent?.() === false) return { status: 403 };
        log?.warn('ghost oauth client 凭证入库意外失败', { instanceKey, secretKey, stage: 'client-store', code: credentialErrorCode(err) });
        return { status: 500 };
      }
    }
    if (method === 'DELETE') {
      try {
        await runMutation(() => manager.clearClientConfig(instanceKey, secretKey));
        notifyChanged(secretKey);
        return { status: 204 };
      } catch (err) {
        if (err instanceof GhostProtocolTargetChangedError || args.isCurrent?.() === false) return { status: 403 };
        log?.warn('ghost oauth client 凭证清除意外失败', { instanceKey, secretKey, stage: 'client-clear', code: credentialErrorCode(err) });
        return { status: 500 };
      }
    }
    return { status: 405 };
  }

  if (action === 'connect' && segments.length === 2) {
    if (method !== 'POST') return { status: 405 };
    const brokerAuthorized =
      args.isTokenBrokerAuthorized?.(instanceKey, decl.tokenBroker) === true;
    if (decl.tokenBroker !== undefined && !brokerAuthorized) {
      return {
        status: 200,
        body: JSON.stringify({
          ok: false,
          error: 'BROKER_FORBIDDEN',
          detail: '当前安装来源或组织身份无权使用授权 broker',
        }),
      };
    }
    const connectTarget = manager.captureConnectTarget
      ? { expectedConnectTarget: manager.captureConnectTarget(instanceKey) }
      : {};
    let scopesOverride: string[] | undefined;
    let clientIdOverride: string | undefined;
    try {
      const text = await readBodyText();
      assertCurrent();
      if (text.trim().length > 0) {
        const parsed = JSON.parse(text) as unknown;
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
          return { status: 400 };
        const rawScopes = (parsed as Record<string, unknown>).scopes;
        if (rawScopes !== undefined) {
          if (!Array.isArray(rawScopes) || rawScopes.length === 0) return { status: 400 };
          const declared = new Set(decl.scopes ?? []);
          const collected: string[] = [];
          for (const sc of rawScopes) {
            if (typeof sc !== 'string' || !declared.has(sc)) return { status: 400 };
            if (!collected.includes(sc)) collected.push(sc);
          }
          scopesOverride = collected;
        }
        const rawClientId = (parsed as Record<string, unknown>).clientId;
        if (rawClientId !== undefined) {
          if (
            typeof rawClientId !== 'string' ||
            rawClientId.trim().length === 0 ||
            rawClientId.length > 200 ||
            /\s/.test(rawClientId)
          ) {
            return { status: 400 };
          }
          const normalized = rawClientId.trim();
          const allowedClientIds = [decl.clientId, ...(decl.clientIdAlternatives ?? [])];
          if (!decl.tokenBroker || !allowedClientIds.includes(normalized)) {
            return { status: 400 };
          }
          clientIdOverride = normalized;
        }
      }
    } catch (err) {
      if (err instanceof GhostProtocolTargetChangedError || args.isCurrent?.() === false) return { status: 403 };
      if (err instanceof GhostKvError && err.code === 'TOO_LARGE') return { status: 413 };
      return { status: 400 };
    }
    try {
      const opts = {
        ...connectTarget,
        ...(remote ? { remote } : {}),
        ...(args.isCurrent ? { assertCurrent } : {}),
        ...(scopesOverride !== undefined ? { scopes: scopesOverride } : {}),
        ...(clientIdOverride !== undefined ? { clientId: clientIdOverride } : {}),
        ...(networkHosts?.length ? { deliveryHosts: networkHosts } : {}),
      };
      const result = await manager.connectAccount(
        instanceKey,
        secretKey,
        decl,
        Object.keys(opts).length > 0 ? opts : undefined,
      );
      assertCurrent();
      return { status: 200, body: JSON.stringify(result) };
    } catch (err) {
      if (err instanceof GhostProtocolTargetChangedError || args.isCurrent?.() === false) return { status: 403 };
      log?.warn('ghost oauth 授权流程意外失败', { instanceKey, secretKey, stage: 'connect', code: credentialErrorCode(err) });
      return { status: 500 };
    }
  }

  if (action === 'insufficient-scopes' && segments.length === 2) {
    if (method !== 'POST') return { status: 405 };
    const parsed = await readJsonBody();
    if (args.isCurrent?.() === false) return { status: 403 };
    if (!parsed.ok) return { status: parsed.status };
    const rawScopes = parsed.body.scopes;
    if (!Array.isArray(rawScopes) || rawScopes.length === 0 || rawScopes.length > 320) {
      return { status: 400 };
    }
    const declared = new Set(decl.scopes ?? []);
    const scopes: string[] = [];
    for (const scope of rawScopes) {
      if (typeof scope !== 'string' || !declared.has(scope)) return { status: 400 };
      scopes.push(scope);
    }
    try {
      const stored = await runMutation(() =>
        manager.reportInsufficientScopes(instanceKey, secretKey, scopes, decl.scopes ?? []),
      );
      if (stored === false) return { status: 500 };
      if (stored === 'stored') notifyChanged(secretKey);
      return { status: 204 };
    } catch (err) {
      if (err instanceof GhostProtocolTargetChangedError || args.isCurrent?.() === false) return { status: 403 };
      log?.warn('ghost oauth 缺失 scope 证据入库失败', { instanceKey, secretKey, stage: 'scope-evidence', code: credentialErrorCode(err) });
      return { status: 500 };
    }
  }

  if (action === 'accounts' && segments.length === 3) {
    if (method !== 'DELETE') return { status: 405 };
    const accountId = segments[2];
    if (!accountId) return { status: 404 };
    try {
      const removed = await runMutation(() => manager.disconnectAccount(instanceKey, secretKey, accountId));
      if (removed === false) return { status: 500 };
      notifyChanged(secretKey);
      return { status: 204 };
    } catch (err) {
      if (err instanceof GhostProtocolTargetChangedError || args.isCurrent?.() === false) return { status: 403 };
      log?.warn('ghost oauth 断开账号意外失败', { instanceKey, secretKey, stage: 'disconnect', code: credentialErrorCode(err) });
      return { status: 500 };
    }
  }

  if (action === 'default' && segments.length === 2) {
    if (method !== 'POST') return { status: 405 };
    const parsed = await readJsonBody();
    if (args.isCurrent?.() === false) return { status: 403 };
    if (!parsed.ok) return { status: parsed.status };
    const accountId = parsed.body.accountId;
    if (typeof accountId !== 'string' || accountId.length === 0) return { status: 400 };
    try {
      if (!(await runMutation(() => manager.setDefaultAccount(instanceKey, secretKey, accountId)))) {
        return { status: 404 };
      }
      notifyChanged(secretKey);
      return { status: 204 };
    } catch (err) {
      if (err instanceof GhostProtocolTargetChangedError || args.isCurrent?.() === false) return { status: 403 };
      log?.warn('ghost oauth 设默认账号意外失败', { instanceKey, secretKey, stage: 'set-default', code: credentialErrorCode(err) });
      return { status: 500 };
    }
  }

  return { status: 404 };
}
