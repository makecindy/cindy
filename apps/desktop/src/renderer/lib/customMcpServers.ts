import { customMcpSecretStorageKey } from '@/../shared/providerSecrets';

import { createLogger } from './logger';

import type { CustomMcpConfig, CustomMcpListEntry, CustomMcpOAuthState } from '@/../shared/customMcp';

export type CustomMcpServerEntry = CustomMcpListEntry & { oauthState?: CustomMcpOAuthState };

export async function readCustomMcpToken(mcpId: string): Promise<string | null> {
  try {
    const v = await window.electronAPI.safeStorageRead(customMcpSecretStorageKey(mcpId));
    return v && v.length > 0 ? v : null;
  } catch {
    throw new McpTokenReadError();
  }
}

export async function listCustomMcpServers(): Promise<CustomMcpServerEntry[]> {
  const res = await window.electronAPI.maker.listCustomMcpServers();
  return res.servers;
}

export async function authorizeCustomMcpServer(
  config: Pick<CustomMcpConfig, 'id' | 'url' | 'transport'>,
): Promise<boolean> {
  const authorize = window.electronAPI.maker.authorizeCustomMcp;
  if (typeof authorize !== 'function') return false;
  try {
    return await authorize(config);
  } catch {
    return false;
  }
}

export async function disconnectCustomMcpServer(mcpId: string): Promise<void> {
  const disconnect = window.electronAPI.maker.disconnectCustomMcp;
  if (typeof disconnect !== 'function') throw new Error('MCP_OAUTH_UNSUPPORTED');
  if (!(await disconnect(mcpId))) throw new Error('MCP_OAUTH_FAILED');
}

const log = createLogger('customMcpServers');

async function saveToken(mcpId: string, token: string, stage: 'save' | 'rollback' = 'save'): Promise<void> {
  let code: 'STORE_RETURNED_FALSE' | 'STORE_THROWN';
  try {
    if (await window.electronAPI.safeStorageStore(customMcpSecretStorageKey(mcpId), token)) return;
    code = 'STORE_RETURNED_FALSE';
  } catch {
    code = 'STORE_THROWN';
  }
  log.warn('storeToken', { stage, code });
  throw new Error('MCP token could not be saved');
}

async function clearSavedToken(mcpId: string): Promise<void> {
  const removed = await window.electronAPI
    .safeStorageRemove(customMcpSecretStorageKey(mcpId))
    .catch(() => null);
  if (!removed?.success) throw new Error('MCP token could not be cleared');
}

async function refreshConnections(): Promise<void> {
  try {
    await window.electronAPI.maker.refreshCustomMcpCodex();
  } catch {
  }
}

export class McpTokenReadError extends Error {}
export class McpListReadError extends Error {}
export class McpTokenRecoveryError extends Error {}

export async function createCustomMcpServer(
  config: CustomMcpConfig,
  token: string,
): Promise<void> {
  await window.electronAPI.maker.createCustomMcpServer(config);
  const t = token.trim();
  try {
    if (t) await saveToken(config.id, t);
    else await clearSavedToken(config.id);
  } catch (error) {
    try {
      await window.electronAPI.maker.deleteCustomMcpServer(config.id);
    } catch {
      throw new McpTokenRecoveryError();
    }
    throw error;
  }
  await refreshConnections();
}

export async function updateCustomMcpServer(
  config: CustomMcpConfig,
  token: string,
  clearToken: boolean,
  previousUrl: string,
  expectedToken?: string | null,
): Promise<void> {
  const t = token.trim();
  const { id } = config;
  const maker = window.electronAPI.maker;
  const lookup = async () => (await listCustomMcpServers()).find(server => server.id === id);
  const original = await lookup().catch(() => { throw new McpListReadError(); });
  if (!original) throw new Error('MCP server not found');
  const moved = config.url !== previousUrl;
  if (original.url !== previousUrl) throw new Error('MCP address changed');
  if (!moved && !t && !clearToken) {
    await maker.updateCustomMcpServer(config);
    return;
  }
  const previous = await readCustomMcpToken(id);
  if (expectedToken != null && previous !== expectedToken) throw new McpTokenReadError();
  if (moved && previous && ((!t && !clearToken) || t === previous)) {
    throw new Error('Confirm MCP token');
  }

  if (moved || !t) await clearSavedToken(id);
  else await saveToken(id, t);
  let updated = false;
  try {
    await maker.updateCustomMcpServer(config);
    updated = true;
    if (moved && t) await saveToken(id, t);
  } catch (error) {
    try {
      const current = await lookup();
      if (!current || (!updated && current.url !== original.url)) throw new McpTokenRecoveryError();
      if (updated || (!moved && (current.name !== original.name || current.transport !== original.transport
        || JSON.stringify(current.headers) !== JSON.stringify(original.headers)))) {
        await clearSavedToken(id);
        const { name, url, headers, transport } = original;
        await maker.updateCustomMcpServer({ id, name, url, headers, transport });
        if ((await lookup())?.url !== original.url) throw new McpTokenRecoveryError();
      }
      if (previous) await saveToken(id, previous, 'rollback');
      else if (!moved) await clearSavedToken(id);
    } catch {
      await clearSavedToken(id).catch(() => false);
      await refreshConnections();
      throw new McpTokenRecoveryError();
    }
    await refreshConnections();
    throw error;
  }
  await refreshConnections();
}

export async function deleteCustomMcpServer(mcpId: string): Promise<void> {
  await window.electronAPI.maker.deleteCustomMcpServer(mcpId);
  try {
    await window.electronAPI.safeStorageRemove(customMcpSecretStorageKey(mcpId));
  } catch {
  }
}
