import { credentialErrorCode } from '../../secrets/ghostSecretStoreCore.js';
import { GhostKvError } from '../ghostKvStore.js';
import { assertGhostProtocolTargetCurrent, GhostProtocolTargetChangedError } from './ghostProtocolTargetGuard.js';
import { GHOST_SECRET_VALUE_MAX_CHARS } from './ghostSecretsEndpoint.js';
import { normalizeGhostConnectionHost } from '../ghostConnections.js';
import type { GhostConnectionUpsertResult, GhostConnectionView } from '../ghostConnections.js';

export interface GhostConnectionsRequestOutcome {
  status: number;
  body?: string;
}

export interface GhostConnectionsEndpointManager {
  list(ghostId: string, declKey: string): GhostConnectionView[];
  upsert(
    ghostId: string,
    declKey: string,
    params: { host: string; token: string; label?: string; max: number },
  ): GhostConnectionUpsertResult;
  remove(ghostId: string, declKey: string, connectionId: string): void;
  setDefault(ghostId: string, declKey: string, connectionId: string): boolean;
}

export async function handleGhostConnectionsRequest(args: {
  method: string;
  pathname: string;
  readBodyText: () => Promise<string>;
  decls: ReadonlyMap<string, { label: string; maxConnections: number; source?: 'glab-cli' }>;
  manager: GhostConnectionsEndpointManager;
  readGlabHosts?: () => Promise<readonly string[]>;
  ghostId: string;
  isCurrent?: () => boolean;
  confirmAddHost: (declLabel: string, host: string) => Promise<boolean>;
  onChanged?: (declKey: string) => void;
  onAdded?: (declKey: string) => void;
  log?: { warn(message: string, meta?: Record<string, unknown>): void };
}): Promise<GhostConnectionsRequestOutcome> {
  const { method, pathname, readBodyText, decls, manager, ghostId, log } = args;
  if (args.isCurrent?.() === false) return { status: 403 };
  const notifyChanged = (declKey: string): void => {
    try {
      args.onChanged?.(declKey);
    } catch (err) {
      log?.warn('ghost connections onChanged 通知失败(不影响入库结果)', {
        ghostId,
        declKey,
        err: String(err),
      });
    }
  };

  const json = (status: number, payload: unknown): GhostConnectionsRequestOutcome => ({
    status,
    body: JSON.stringify(payload),
  });

  if (pathname === '/connections') {
    if (method !== 'GET') return { status: 405 };
    try {
      let glabHosts: string[] | null = null;
      const getGlabHosts = async (): Promise<string[]> => {
        if (glabHosts !== null) return glabHosts;
        if (!args.readGlabHosts) return (glabHosts = []);
        try {
          const raw = await args.readGlabHosts();
          glabHosts = [];
          for (const item of raw) {
            const host = normalizeGhostConnectionHost(item);
            if (host && !glabHosts.includes(host)) glabHosts.push(host);
          }
        } catch {
          glabHosts = [];
        }
        return glabHosts;
      };
      const list = [];
      for (const [key, decl] of decls.entries()) {
        const saved = manager.list(ghostId, key);
        let connections = saved;
        if (decl.source === 'glab-cli') {
          const savedHosts = new Set(saved.map((c) => c.host));
          const extra = (await getGlabHosts()).filter((host) => !savedHosts.has(host));
          if (extra.length > 0) {
            connections = [
              ...saved,
              ...extra.map((host, idx) => ({
                id: `glab:${host}`,
                host,
                label: null,
                isDefault: saved.length === 0 && extra.length === 1 && idx === 0,
                tail: null,
                source: 'glab-cli' as const,
              })),
            ];
          }
        }
        list.push({
          key,
          label: decl.label,
          maxConnections: decl.maxConnections,
          connections,
        });
      }
      assertGhostProtocolTargetCurrent(args.isCurrent);
      return json(200, list);
    } catch (err) {
      if (err instanceof GhostProtocolTargetChangedError) return { status: 403 };
      log?.warn('ghost connections 状态回查失败', { ghostId, err: String(err) });
      return { status: 500 };
    }
  }

  const segments = pathname.slice('/connections/'.length).split('/');
  const declKey = segments[0] ?? '';
  const decl = declKey ? decls.get(declKey) : undefined;
  if (!decl) return { status: 404 };

  if (segments.length === 1) {
    if (method !== 'POST') return { status: 405 };
    let text: string;
    try {
      text = await readBodyText();
    } catch (err) {
      if (args.isCurrent?.() === false || err instanceof GhostProtocolTargetChangedError) return { status: 403 };
      if (err instanceof GhostKvError && err.code === 'TOO_LARGE') return { status: 413 };
      return { status: 400 };
    }
    if (args.isCurrent?.() === false) return { status: 403 };
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { status: 400 };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { status: 400 };
    const body = parsed as { host?: unknown; token?: unknown; label?: unknown };
    const host = normalizeGhostConnectionHost(body.host);
    if (!host) return json(400, { ok: false, error: 'INVALID_HOST' });
    if (typeof body.token !== 'string' || body.token.trim().length === 0) {
      return json(400, { ok: false, error: 'INVALID_TOKEN' });
    }
    const token = body.token.trim();
    if (token.length > GHOST_SECRET_VALUE_MAX_CHARS) {
      return json(413, { ok: false, error: 'TOKEN_TOO_LONG' });
    }
    let label: string | undefined;
    if (body.label !== undefined) {
      if (typeof body.label !== 'string' || body.label.trim().length === 0 || body.label.length > 64) {
        return json(400, { ok: false, error: 'INVALID_LABEL' });
      }
      label = body.label.trim();
    }
    try {
      const isNew = !manager.list(ghostId, declKey).some((c) => c.host === host);
      if (isNew) {
        let allowed = false;
        try {
          allowed = await args.confirmAddHost(decl.label, host);
        } catch (err) {
          log?.warn('ghost connections 受信确认弹窗异常(按拒绝收)', { ghostId, declKey, err: String(err) });
          allowed = false;
        }
        assertGhostProtocolTargetCurrent(args.isCurrent);
        if (!allowed) return json(200, { ok: false, error: 'CONFIRM_DENIED' });
      }
      assertGhostProtocolTargetCurrent(args.isCurrent);
      const result = manager.upsert(ghostId, declKey, {
        host,
        token,
        ...(label !== undefined ? { label } : {}),
        max: decl.maxConnections,
      });
      if (!result.ok) return json(200, { ok: false, error: result.error });
      try {
        notifyChanged(declKey);
        if (!result.updated) args.onAdded?.(declKey);
      } catch (err) {
        log?.warn('ghost connections change 通知失败(不影响入库结果)', { ghostId, declKey, err: String(err) });
      }
      return json(200, { ok: true, connection: result.connection });
    } catch (err) {
      if (err instanceof GhostProtocolTargetChangedError) return { status: 403 };
      log?.warn('ghost connections 入库意外失败', { ghostId, declKey, err: String(err) });
      return { status: 500 };
    }
  }

  if (segments.length === 2) {
    if (segments[1] === 'default') {
      if (method !== 'POST') return { status: 405 };
      let text: string;
      try {
        text = await readBodyText();
      } catch (err) {
        if (args.isCurrent?.() === false || err instanceof GhostProtocolTargetChangedError) return { status: 403 };
        if (err instanceof GhostKvError && err.code === 'TOO_LARGE') return { status: 413 };
        return { status: 400 };
      }
      if (args.isCurrent?.() === false) return { status: 403 };
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return { status: 400 };
      }
      const connectionId =
        typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
          ? (parsed as { connectionId?: unknown }).connectionId
          : undefined;
      if (typeof connectionId !== 'string' || connectionId.length === 0) return { status: 400 };
      try {
        assertGhostProtocolTargetCurrent(args.isCurrent);
        if (!manager.setDefault(ghostId, declKey, connectionId)) return { status: 404 };
        notifyChanged(declKey);
        return { status: 204 };
      } catch (err) {
        if (err instanceof GhostProtocolTargetChangedError) return { status: 403 };
        log?.warn('ghost connections 设默认连接意外失败', { ghostId, declKey, err: String(err) });
        return { status: 500 };
      }
    }
    if (method !== 'DELETE') return { status: 405 };
    const connectionId = segments[1];
    if (!connectionId) return { status: 404 };
    try {
      assertGhostProtocolTargetCurrent(args.isCurrent);
      manager.remove(ghostId, declKey, connectionId);
      notifyChanged(declKey);
      return { status: 204 };
    } catch (err) {
      if (err instanceof GhostProtocolTargetChangedError) return { status: 403 };
      log?.warn('ghost connections 删除连接意外失败', { ghostId, declKey, stage: 'remove', code: credentialErrorCode(err) });
      return { status: 500 };
    }
  }

  return { status: 404 };
}
