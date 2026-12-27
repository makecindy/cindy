import { expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  ready: false,
  fetch: vi.fn(),
  endpoint: vi.fn(() => 'https://devices.example.test'),
}));

vi.mock('../../serverApiClient.desktop.js', () => ({
  get serverApiFetch() {
    if (!api.ready) throw new ReferenceError("Cannot access 'serverApiFetch' before initialization");
    return api.fetch;
  },
}));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: api.endpoint }));
vi.mock('../../authManager.js', () => ({ getDeviceId: () => 'device' }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'owner',
  getActiveAppSession: () => ({ mode: 'cloud' }),
  isAppSessionBoundaryPending: () => false,
  onAppSessionInvalidated: () => () => {},
}));

it('loads the automation host before the desktop API is ready and uses it on the first request', async () => {
  const { pluginAutomationAccount } = await import('../pluginAutomationHost.desktop.js');
  api.ready = true;
  const choice = { revision: 1, selected: false, isPrimary: false, deviceName: null };
  api.fetch.mockResolvedValueOnce(choice);

  await expect(pluginAutomationAccount('public/example').read()).resolves.toEqual(choice);
  expect(api.fetch).toHaveBeenCalledOnce();
  const [path, options] = api.fetch.mock.calls[0];
  expect(path).toBe('/api/device-link/plugin-automation-host?key=public%2Fexample');
  expect(options.baseUrl()).toBe('https://devices.example.test');
  expect(api.endpoint).toHaveBeenCalledWith('deviceLinkApiBaseUrl');
});
