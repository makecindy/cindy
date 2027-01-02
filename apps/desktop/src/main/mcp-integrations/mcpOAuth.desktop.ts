import { hasAuthorizationHeader, MCP_TOOL_SCHEMA_INVALID, McpToolSchemaError } from '../../shared/customMcp.js';
import { createHash } from 'node:crypto';
import { safeStorage, shell } from 'electron';
import type { CustomMcpConfig, CustomMcpOAuthState } from '../../shared/customMcp.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { getCustomMcpServer } from '../maker-host/custom-mcp-store.desktop.js';
import { AppConnection } from '../mcp-apps/connection.js';
import { authorizedFetch, login, type McpOAuth } from '../mcp-apps/oauth.js';
import { oauthSecureStorageAvailable } from '../plugin-oauth/identityStore.js';
import { customMcpOAuthStorage, readCustomMcpToken, readCustomMcpTokenCommitted } from '../secrets/providerSecretStore.js';
import { createLogger } from '../logger.js';

type StoredOAuth = { binding?: string; value?: string; needsRelogin?: boolean };
type DesktopMcpOAuth = McpOAuth & { binding: string; state(): CustomMcpOAuthState; markRelogin(): void };

const log = createLogger('mcp-oauth');
const sessions = new WeakMap<CurrentDbClientSnapshot, Map<string, DesktopMcpOAuth>>();
const pending = new WeakSet<McpOAuth>();
const storage = (id: string) => customMcpOAuthStorage(createHash('sha256').update(id).digest('hex'));
let notifyRelogin: (() => void) | undefined;

export function setMcpOAuthReloginListener(listener: (() => void) | undefined) {
  notifyRelogin = listener;
}

function storedBinding(raw: string): string | undefined {
  return raw ? (JSON.parse(raw) as StoredOAuth).binding : undefined;
}

export function forgetMcpOAuth(id: string, next?: CustomMcpConfig) {
  const owner = getCurrentDbClientSnapshot();
  if (!owner) return;
  if (next) {
    let previous = sessions.get(owner)?.get(id)?.binding;
    if (!previous) {
      try {
        previous = storedBinding(storage(id).read());
      } catch {
        sessions.get(owner)?.delete(id);
        return;
      }
    }
    if (!previous || previous === JSON.stringify([next.url, next.transport])) {
      if (next.headersUnreadable || hasAuthorizationHeader(next.headers) || readCustomMcpTokenCommitted(id)) sessions.get(owner)?.delete(id);
      return;
    }
  }
  sessions.get(owner)?.delete(id);
  storage(id).write('');
}

export function desktopMcpOAuth(config: CustomMcpConfig, readToken: (id: string) => string | null = readCustomMcpToken): DesktopMcpOAuth | undefined {
  const owner = getCurrentDbClientSnapshot();
  if (!owner || config.transport === 'stdio' || config.headersUnreadable || hasAuthorizationHeader(config.headers) || readToken(config.id) ||
      !oauthSecureStorageAvailable({ platform: process.platform, available: safeStorage.isEncryptionAvailable(),
        backend: safeStorage.getSelectedStorageBackend?.() })) return;
  const { id, url, transport } = config;
  const binding = JSON.stringify([url, transport]);
  const entries = sessions.get(owner) ?? new Map<string, DesktopMcpOAuth>();
  sessions.set(owner, entries);
  const current = entries.get(id);
  if (current?.binding === binding) return current;
  const store = storage(id);
  const assertCurrent = () => {
    if (owner !== getCurrentDbClientSnapshot() || entries.get(id) !== ports || readToken(id))
      throw new Error('MCP_OAUTH_CHANGED');
  };
  const readRecord = (): StoredOAuth | 'unreadable' | undefined => {
    assertCurrent();
    let raw: string;
    try {
      raw = store.read();
    } catch (error) {
      if (error instanceof Error && error.message === 'MCP_OAUTH_OWNER_CHANGED') throw error;
      return 'unreadable';
    }
    if (!raw) return undefined;
    try {
      const record = JSON.parse(raw) as StoredOAuth;
      return record.binding === binding ? record : undefined;
    } catch {
      return 'unreadable';
    }
  };
  const ports: DesktopMcpOAuth = {
    binding,
    login, fetch: authorizedFetch, now: Date.now,
    read() {
      const record = readRecord();
      return record && record !== 'unreadable' && typeof record.value === 'string' ? record.value : '';
    },
    write(value) {
      assertCurrent();
      store.write(value ? JSON.stringify({ binding, value }) : '');
    },
    state() {
      const record = readRecord();
      if (record === 'unreadable') return 'needs_relogin';
      if (record?.value) return 'connected';
      return record?.needsRelogin ? 'needs_relogin' : 'available';
    },
    markRelogin() {
      assertCurrent();
      store.write(JSON.stringify({ binding, needsRelogin: true }));
      notifyRelogin?.();
    },
    async open(target) {
      assertCurrent();
      await shell.openExternal(target.href);
    },
  };
  entries.set(id, ports);
  return ports;
}

export async function authorizeMcp(request: Pick<CustomMcpConfig, 'id' | 'url' | 'transport'>) {
  const owner = getCurrentDbClientSnapshot();
  const config = await getCustomMcpServer(request.id);
  if (!config || owner !== getCurrentDbClientSnapshot() || config.url !== request.url || config.transport !== request.transport)
    throw new Error('MCP_OAUTH_CHANGED');
  const oauth = desktopMcpOAuth(config);
  if (!oauth || pending.has(oauth)) throw new Error('MCP_OAUTH_UNAVAILABLE');
  pending.add(oauth);
  const connection = new AppConnection({ ...config, oauth });
  try {
    await connection.authorize();
    if (!oauth.read()) throw new Error('MCP_OAUTH_REQUIRED');
    await connection.tools();
  } catch (error) {
    if (error instanceof McpToolSchemaError) {
      log.warn(`tools/list ${MCP_TOOL_SCHEMA_INVALID}`);
      throw error;
    }
    log.warn('MCP_OAUTH_FAILED');
    throw new Error('MCP_OAUTH_FAILED');
  } finally {
    pending.delete(oauth);
    await connection.close();
  }
}
