import { beforeEach, describe, expect, it, vi } from 'vitest';

const server = vi.hoisted(() => ({ initialized: false, fetch: vi.fn() }));

vi.mock('../../serverApiClient.desktop.js', () => ({
  get serverApiFetch() {
    if (!server.initialized) throw new ReferenceError("Cannot access 'serverApiFetch' before initialization");
    return server.fetch;
  },
}));
vi.mock('../../authManager.js', () => ({ getDeviceId: () => 'this-device' }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://api.example.test' }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'cloud:account-a:1',
  getActiveAppSession: () => ({ mode: 'cloud' }),
  isAppSessionBoundaryPending: () => false,
  onAppSessionInvalidated: () => () => {},
}));

describe('modules that can load before the server API client is initialized', () => {
  beforeEach(() => {
    server.initialized = false;
    server.fetch.mockReset();
  });

  it('loads the plugin automation host and reaches the client once it is ready', async () => {
    const { pluginAutomationAccount } = await import('../pluginAutomationHost.desktop.js');
    server.initialized = true;
    const choice = { revision: 1, selected: true, isPrimary: true, deviceName: 'Home' };
    server.fetch.mockResolvedValue(choice);
    await expect(pluginAutomationAccount('public/cindy-contacts').read()).resolves.toEqual(choice);
    expect(server.fetch).toHaveBeenCalledOnce();
  });

  it('loads the cloud computer client and reaches the client once it is ready', async () => {
    const { desktopCloudComputerClient } = await import('../cloudComputerClient.js');
    server.initialized = true;
    server.fetch.mockResolvedValue({ machines: [] });
    await desktopCloudComputerClient.restoredModel('retired');
    expect(server.fetch).toHaveBeenCalledWith(
      '/api/model-access/personal/cloud-computer/requests',
      expect.objectContaining({ cache: 'no-store' }),
    );
  });
});
