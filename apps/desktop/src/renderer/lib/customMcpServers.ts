import { customMcpSecretStorageKey } from '@/../shared/providerSecrets';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '../contexts/dataOwnerGeneration';

import type { CustomMcpConfig, CustomMcpListEntry, CustomMcpOAuthState } from '@/../shared/customMcp';

export type CustomMcpServerEntry = CustomMcpListEntry & { oauthState?: CustomMcpOAuthState };

export async function readCustomMcpToken(mcpId: string): Promise<string | null> {
  try {
    const v = await window.electronAPI.safeStorageRead(customMcpSecretStorageKey(mcpId));
    return v && v.length > 0 ? v : null;
  } catch {
    return null;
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

export async function createCustomMcpServer(
  config: CustomMcpConfig,
  token: string,
): Promise<void> {
  await window.electronAPI.maker.createCustomMcpServer(config);
  const t = token.trim();
  if (t) {
    try {
      const ok = await window.electronAPI.safeStorageStore(customMcpSecretStorageKey(config.id), t);
      if (!ok) console.warn('[customMcpServers] safeStorageStore returned false (safeStorage unavailable) — token not saved');
    } catch (err) {
      console.warn('[customMcpServers] safeStorageStore failed for new MCP token (non-fatal)', err);
    }
  } else {
    try {
      await window.electronAPI.safeStorageRemove(customMcpSecretStorageKey(config.id));
    } catch {
    }
  }
  try {
    await window.electronAPI.maker.refreshCustomMcpCodex();
  } catch {
  }
}

export async function updateCustomMcpServer(
  config: CustomMcpConfig,
  token: string,
  clearToken: boolean,
): Promise<void> {
  const t = token.trim();
  const storageKey = customMcpSecretStorageKey(config.id);
  const owner = getDataOwnerGeneration();
  let tokenChanged = false;
  let published = false;
  if (!t && clearToken) {
    const previousToken = await readCustomMcpToken(config.id);
    if (previousToken) {
      const removed = await window.electronAPI.safeStorageRemove(storageKey);
      if (!removed?.success) throw new Error(removed?.error ?? 'MCP_TOKEN_REMOVE_FAILED');
      tokenChanged = true;
      try {
        await window.electronAPI.maker.updateCustomMcpServer(config);
        published = true;
      } catch (err) {
        if (isDataOwnerGenerationCurrent(owner)) {
          try {
            await window.electronAPI.safeStorageStore(storageKey, previousToken);
          } catch {
          }
        }
        throw err;
      }
    } else {
      await window.electronAPI.maker.updateCustomMcpServer(config);
      published = true;
      const removed = await window.electronAPI.safeStorageRemove(storageKey);
      if (!removed?.success) throw new Error(removed?.error ?? 'MCP_TOKEN_REMOVE_FAILED');
      tokenChanged = true;
    }
  }
  if (!published) await window.electronAPI.maker.updateCustomMcpServer(config);
  if (t) {
    try {
      const ok = await window.electronAPI.safeStorageStore(storageKey, t);
      if (!ok) console.warn('[customMcpServers] safeStorageStore returned false (safeStorage unavailable) — token not saved');
      else tokenChanged = true;
    } catch (err) {
      console.warn('[customMcpServers] safeStorageStore failed on update (non-fatal)', err);
    }
  }
  if (tokenChanged) {
    try {
      await window.electronAPI.maker.refreshCustomMcpCodex();
    } catch {
    }
  }
}

export async function deleteCustomMcpServer(mcpId: string): Promise<void> {
  await window.electronAPI.maker.deleteCustomMcpServer(mcpId);
  try {
    await window.electronAPI.safeStorageRemove(customMcpSecretStorageKey(mcpId));
  } catch {
  }
}
