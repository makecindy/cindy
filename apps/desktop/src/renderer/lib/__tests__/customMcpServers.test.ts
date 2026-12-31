// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { updateCustomMcpServer } from '../customMcpServers';

describe('updateCustomMcpServer', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes a replacement token to the owner-bound main update', async () => {
    window.electronAPI = {
      maker: { updateCustomMcpServer: vi.fn(async () => ({ ok: true })) },
    } as unknown as typeof window.electronAPI;
    const config = {
      id: 'custom_local', name: 'Local', transport: 'http' as const,
      url: 'https://example.test/mcp', headers: {},
    };
    await updateCustomMcpServer(config, ' new-token ', false);
    expect(window.electronAPI.maker.updateCustomMcpServer).toHaveBeenCalledExactlyOnceWith(config, { token: 'new-token' });
  });

  it('asks main to clear the token before activating the updated configuration', async () => {
    window.electronAPI = {
      maker: { updateCustomMcpServer: vi.fn(async () => ({ ok: true })) },
    } as unknown as typeof window.electronAPI;
    const config = {
      id: 'custom_local', name: 'Local', transport: 'stdio' as const,
      url: '', headers: {}, stdio: { command: 'npx', args: [], env: {} },
    };
    await updateCustomMcpServer(config, '', true);
    expect(window.electronAPI.maker.updateCustomMcpServer).toHaveBeenCalledExactlyOnceWith(config, { clearToken: true });
  });

  it('omits token options when the stored token is unchanged', async () => {
    window.electronAPI = {
      maker: { updateCustomMcpServer: vi.fn(async () => ({ ok: true })) },
    } as unknown as typeof window.electronAPI;
    const config = {
      id: 'custom_local', name: 'Renamed', transport: 'http' as const,
      url: 'https://example.test/mcp', headers: {},
    };
    await updateCustomMcpServer(config, '', false);
    expect(window.electronAPI.maker.updateCustomMcpServer).toHaveBeenCalledExactlyOnceWith(config);
  });
});
