import { createHash } from 'node:crypto';
import { safeStorage, shell } from 'electron';
import type { CustomMcpConfig } from '../../shared/customMcp.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { getCustomMcpServer } from '../maker-host/custom-mcp-store.desktop.js';
import { AppConnection } from '../mcp-apps/connection.js';
import { authorizedFetch, login, type McpOAuth } from '../mcp-apps/oauth.js';
import { oauthSecureStorageAvailable } from '../plugin-oauth/identityStore.js';
import { customMcpOAuthStorage, readCustomMcpToken } from '../secrets/providerSecretStore.js';
import { createLogger } from '../logger.js';

const log = createLogger('mcp-oauth');
const sessions = new WeakMap<CurrentDbClientSnapshot, Map<string, McpOAuth & { binding: string }>>();
const pending = new WeakSet<McpOAuth>();
const storage = (id: string) => customMcpOAuthStorage(createHash('sha256').update(id).digest('hex'));

export function forgetMcpOAuth(id: string, next?: CustomMcpConfig) {
  const owner = getCurrentDbClientSnapshot();
  if (!owner) return;
  if (next && !Object.keys(next.headers ?? {}).length) {
    const raw = storage(id).read();
    const previous = sessions.get(owner)?.get(id)?.binding ?? (raw && JSON.parse(raw).binding);
    if (!previous || previous === JSON.stringify([next.url, next.transport])) return;
  }
  sessions.get(owner)?.delete(id);
  storage(id).write('');
}

export function desktopMcpOAuth(config: CustomMcpConfig): McpOAuth | undefined {
  const owner = getCurrentDbClientSnapshot();
  if (!owner || Object.keys(config.headers ?? {}).length || readCustomMcpToken(config.id) ||
      !oauthSecureStorageAvailable({ platform: process.platform, available: safeStorage.isEncryptionAvailable(),
        backend: safeStorage.getSelectedStorageBackend?.() })) return;
  const { id, url, transport } = config;
  const binding = JSON.stringify([url, transport]);
  const entries = sessions.get(owner) ?? new Map<string, McpOAuth & { binding: string }>();
  sessions.set(owner, entries);
  const current = entries.get(id);
  if (current?.binding === binding) return current;
  const store = storage(id);
  const assertCurrent = () => {
    if (owner !== getCurrentDbClientSnapshot() || entries.get(id) !== ports || readCustomMcpToken(id))
      throw new Error('MCP_OAUTH_CHANGED');
  };
  const ports: McpOAuth & { binding: string } = {
    binding,
    login, fetch: authorizedFetch, now: Date.now,
    read() {
      assertCurrent();
      const raw = store.read();
      if (!raw) return '';
      const record = JSON.parse(raw);
      return record.binding === binding ? record.value : '';
    },
    write(value) {
      assertCurrent();
      store.write(value ? JSON.stringify({ binding, value }) : '');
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
  } catch {
    log.warn('MCP_OAUTH_FAILED');
    throw new Error('MCP_OAUTH_FAILED');
  } finally {
    pending.delete(oauth);
    await connection.close();
  }
}
