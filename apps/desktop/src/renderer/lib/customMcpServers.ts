import { customMcpSecretStorageKey } from '@/../shared/providerSecrets';

import type { CustomMcpConfig, CustomMcpListEntry } from '@/../shared/customMcp';

export async function readCustomMcpToken(mcpId: string): Promise<string | null> {
  try {
    const v = await window.electronAPI.safeStorageRead(customMcpSecretStorageKey(mcpId));
    return v && v.length > 0 ? v : null;
  } catch {
    return null;
  }
}

export async function listCustomMcpServers(): Promise<CustomMcpListEntry[]> {
  const res = await window.electronAPI.maker.listCustomMcpServers();
  return res.servers;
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
  await window.electronAPI.maker.updateCustomMcpServer(config);
  const t = token.trim();
  let tokenChanged = false;
  if (t) {
    try {
      const ok = await window.electronAPI.safeStorageStore(customMcpSecretStorageKey(config.id), t);
      if (!ok) console.warn('[customMcpServers] safeStorageStore returned false (safeStorage unavailable) — token not saved');
      else tokenChanged = true;
    } catch (err) {
      console.warn('[customMcpServers] safeStorageStore failed on update (non-fatal)', err);
    }
  } else if (clearToken) {
    try {
      await window.electronAPI.safeStorageRemove(customMcpSecretStorageKey(config.id));
      tokenChanged = true;
    } catch {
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
