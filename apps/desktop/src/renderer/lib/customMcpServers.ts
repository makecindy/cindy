import { customMcpSecretStorageKey } from '@/../shared/providerSecrets';

import type { CustomMcpInput, CustomMcpListResult } from '@/../shared/customMcp';

export async function readCustomMcpToken(mcpId: string): Promise<string | null> {
  try {
    const v = await window.electronAPI.safeStorageRead(customMcpSecretStorageKey(mcpId));
    return v && v.length > 0 ? v : null;
  } catch {
    return null;
  }
}

export async function listCustomMcpServers(): Promise<CustomMcpListResult> {
  return window.electronAPI.maker.listCustomMcpServers();
}

export async function createCustomMcpServer(
  config: CustomMcpInput,
  token: string,
): Promise<void> {
  const value = token.trim();
  await window.electronAPI.maker.createCustomMcpServer(config,
    config.transport !== 'stdio' && value ? { action: 'set', value } : { action: 'keep' });
}

export async function updateCustomMcpServer(
  config: CustomMcpInput,
  token: string,
  clearToken: boolean,
): Promise<void> {
  const value = token.trim();
  await window.electronAPI.maker.updateCustomMcpServer(config,
    config.transport === 'stdio' ? { action: 'keep' }
      : value ? { action: 'set', value } : { action: clearToken ? 'clear' : 'keep' });
}

export async function deleteCustomMcpServer(mcpId: string): Promise<void> {
  await window.electronAPI.maker.deleteCustomMcpServer(mcpId);
}
