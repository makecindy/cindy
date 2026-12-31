// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { customMcpSecretStorageKey } from '@/../shared/providerSecrets';
import { updateCustomMcpServer } from '../customMcpServers';

describe('updateCustomMcpServer', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('removes a cleared token before publishing the updated remote configuration', async () => {
    const order: string[] = [];
    window.electronAPI = {
      safeStorageRemove: vi.fn(async (key: string) => {
        order.push(`remove:${key}`);
        return { success: true };
      }),
      safeStorageStore: vi.fn(async () => true),
      maker: {
        updateCustomMcpServer: vi.fn(async () => {
          order.push('update');
        }),
        refreshCustomMcpCodex: vi.fn(async () => {}),
      },
    } as unknown as typeof window.electronAPI;

    const config = {
      id: 'custom_local', name: 'Local', transport: 'http' as const,
      url: 'https://example.test/mcp', headers: {},
    };
    await updateCustomMcpServer(config, '', true);

    expect(order).toEqual([`remove:${customMcpSecretStorageKey(config.id)}`, 'update']);
    expect(window.electronAPI.maker.refreshCustomMcpCodex).toHaveBeenCalledOnce();
  });

  it('does not publish the configuration when clearing the stale token fails', async () => {
    window.electronAPI = {
      safeStorageRemove: vi.fn(async () => ({ success: false, error: 'remove_failed' })),
      safeStorageStore: vi.fn(async () => true),
      maker: {
        updateCustomMcpServer: vi.fn(async () => {}),
        refreshCustomMcpCodex: vi.fn(async () => {}),
      },
    } as unknown as typeof window.electronAPI;

    await expect(updateCustomMcpServer({
      id: 'custom_local', name: 'Local', transport: 'http',
      url: 'https://example.test/mcp', headers: {},
    }, '', true)).rejects.toThrow('remove_failed');
    expect(window.electronAPI.maker.updateCustomMcpServer).not.toHaveBeenCalled();
  });
});
