// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { customMcpSecretStorageKey } from '@/../shared/providerSecrets';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { updateCustomMcpServer } from '../customMcpServers';

describe('updateCustomMcpServer', () => {
  afterEach(() => {
    setDataOwnerGeneration(null, 0);
    vi.restoreAllMocks();
  });

  it('removes a cleared token before publishing the updated remote configuration', async () => {
    const order: string[] = [];
    window.electronAPI = {
      safeStorageRemove: vi.fn(async (key: string) => {
        order.push(`remove:${key}`);
        return { success: true };
      }),
      safeStorageRead: vi.fn(async () => 'old-token'),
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
      safeStorageRead: vi.fn(async () => 'old-token'),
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

  it('restores the existing token when publishing the configuration fails', async () => {
    setDataOwnerGeneration('owner-a', 1);
    const store = vi.fn(async () => true);
    window.electronAPI = {
      safeStorageRemove: vi.fn(async () => ({ success: true })),
      safeStorageRead: vi.fn(async () => 'old-token'),
      safeStorageStore: store,
      maker: {
        updateCustomMcpServer: vi.fn(async () => { throw new Error('rejected'); }),
        refreshCustomMcpCodex: vi.fn(async () => {}),
      },
    } as unknown as typeof window.electronAPI;

    const config = {
      id: 'custom_local', name: 'Local', transport: 'stdio' as const,
      url: '', headers: {}, stdio: { command: 'npx', args: [], env: {} },
    };
    await expect(updateCustomMcpServer(config, '', true)).rejects.toThrow('rejected');
    expect(store).toHaveBeenCalledWith(customMcpSecretStorageKey(config.id), 'old-token');
  });

  it('does not write the rollback token into another account namespace', async () => {
    setDataOwnerGeneration('owner-a', 1);
    const store = vi.fn(async () => true);
    window.electronAPI = {
      safeStorageRemove: vi.fn(async () => ({ success: true })),
      safeStorageRead: vi.fn(async () => 'old-token'),
      safeStorageStore: store,
      maker: {
        updateCustomMcpServer: vi.fn(async () => {
          setDataOwnerGeneration('owner-b', 2);
          throw new Error('rejected');
        }),
        refreshCustomMcpCodex: vi.fn(async () => {}),
      },
    } as unknown as typeof window.electronAPI;

    await expect(updateCustomMcpServer({
      id: 'custom_local', name: 'Local', transport: 'stdio',
      url: '', headers: {}, stdio: { command: 'npx', args: [], env: {} },
    }, '', true)).rejects.toThrow('rejected');
    expect(store).not.toHaveBeenCalled();
  });

  it('leaves the stored token untouched when it cannot be read and publishing fails', async () => {
    const remove = vi.fn(async () => ({ success: true }));
    window.electronAPI = {
      safeStorageRemove: remove,
      safeStorageRead: vi.fn(async () => null),
      safeStorageStore: vi.fn(async () => true),
      maker: {
        updateCustomMcpServer: vi.fn(async () => { throw new Error('encrypt_failed'); }),
        refreshCustomMcpCodex: vi.fn(async () => {}),
      },
    } as unknown as typeof window.electronAPI;

    await expect(updateCustomMcpServer({
      id: 'custom_local', name: 'Local', transport: 'stdio',
      url: '', headers: {}, stdio: { command: 'npx', args: [], env: {} },
    }, '', true)).rejects.toThrow('encrypt_failed');
    expect(remove).not.toHaveBeenCalled();
  });
});
