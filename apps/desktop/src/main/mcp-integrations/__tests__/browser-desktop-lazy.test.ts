import { expect, it, vi } from 'vitest';
import { createBrowserHostTools } from '@cindy/mcps';

const mocks = vi.hoisted(() => ({
  create: vi.fn(), handle: vi.fn(), dispose: vi.fn(), setRoots: vi.fn(), setControl: vi.fn(),
  loadRecipes: vi.fn(),
  runtimeCall: vi.fn(async (request: { action: string }) => ({ ok: true, action: request.action })),
}));
vi.mock('electron', () => ({ app: { getPath: () => '/user-data' }, ipcMain: { handle: mocks.handle } }));
vi.mock('../../ai-virtual-display/index.js', () => ({ aiVirtualDisplay: {}, setManagedBrowserIdentityProvider: vi.fn() }));
vi.mock('../../device-link/deviceName.js', () => ({ deviceName: () => 'test-device' }));
vi.mock('../browser-runtime-env.js', () => ({}));
vi.mock('../browser.js', () => ({ createBrowserRuntime: mocks.create }));
vi.mock('../../secrets/providerSecretStore.js', () => ({ genericOAuthSecretIo: {} }));
vi.mock('../../browser-backend-settings-store.desktop.js', () => ({}));
vi.mock('../../browser-recipes/loader.desktop.js', () => ({ userRecipesDir: () => '/recipes', loadUserBrowserRecipes: mocks.loadRecipes }));
vi.mock('../../browser-recipes/writer.desktop.js', () => ({ writeUserRecipe: vi.fn() }));
vi.mock('../../browser-recipes/experience.js', () => ({ browserExperienceStore: () => ({}) }));
vi.mock('../browser-backend/rsb-webview-backend.js', () => ({ RsbWebviewBackend: vi.fn() }));
vi.mock('../../rsb-browser-bridge/index.js', () => ({ getRsbBrowserBridge: vi.fn() }));

async function loadDesktop() {
  // reset-modules: Each scenario starts a new desktop process; quitting is irreversible.
  vi.resetModules();
  vi.clearAllMocks();
  const desktop = await import('../browser.desktop.js');
  mocks.create.mockReturnValue({
    setBrowserSessionUploadRootResolver: mocks.setRoots,
    setUserBrowserPageControlProvider: mocks.setControl,
    disposeBrowserRuntime: mocks.dispose,
    getBrowserMcpDeps: () => ({ getRuntime: () => ({ call: mocks.runtimeCall }) }),
  });
  return desktop;
}

it('registers IPC, keeps recipe loading lazy, shares one runtime across concurrent first use, and disposes it', async () => {
  const desktop = await loadDesktop();
  const resolver = async () => [];
  const control = () => null;
  desktop.setBrowserSessionUploadRootResolver(resolver);
  desktop.setUserBrowserPageControlProvider(control);
  desktop.registerBrowserBackendIpc();
  desktop.registerBrowserBackendIpc();
  expect(mocks.handle).toHaveBeenCalledTimes(11);
  expect(mocks.handle).toHaveBeenCalledWith('browser-backend:pick-custom-browser', expect.any(Function));
  expect(mocks.handle).toHaveBeenCalledWith('browser-backend:reset-custom-browser', expect.any(Function));

  const deps = desktop.getBrowserMcpDeps();
  await deps.getUserRecipes();
  expect(mocks.loadRecipes).toHaveBeenCalledOnce();
  expect(mocks.create).not.toHaveBeenCalled();
  const retained = deps.getRuntime();
  await Promise.all([
    deps.getRuntime().call({ action: 'status' }),
    deps.getRuntime().call({ action: 'status' }),
  ]);
  expect(mocks.create).toHaveBeenCalledOnce();
  expect(mocks.setRoots).toHaveBeenCalledWith(resolver);
  expect(mocks.setControl).toHaveBeenCalledWith(control);

  await desktop.disposeBrowserRuntime();
  expect(mocks.dispose).toHaveBeenCalledOnce();
  await expect(retained.call({ action: 'start' })).resolves.toMatchObject({ ok: false, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE' });
  expect(mocks.runtimeCall).toHaveBeenCalledTimes(2);
});

it('lists registered browser tools cold and checks the live backend scope on dispatch', async () => {
  const desktop = await loadDesktop();
  const scope = { lifecycle: {}, backend: {} };
  const resolveProfile = vi.fn(() => 'rsb');
  mocks.create.mockReturnValue({ getBrowserMcpDeps: () => ({
    getBackendScope: () => ({ ...scope }), resolveProfile,
    getBackendKind: () => 'rsb-webview', backendCapabilities: () => ({}),
    getRuntime: () => ({ call: mocks.runtimeCall }),
  }) });
  const tools = createBrowserHostTools(desktop.getBrowserMcpDeps());
  expect(tools.list?.()).toContainEqual({ name: 'browser', category: 'browser' });
  expect(mocks.create).not.toHaveBeenCalled();
  expect(mocks.runtimeCall).not.toHaveBeenCalled();

  const status = await tools.call('browser', { action: 'status' });
  expect(status.isError).toBe(false);
  expect(mocks.create).toHaveBeenCalledOnce();
  expect(mocks.runtimeCall.mock.calls[0][0]).toMatchObject({ action: 'status', profile: 'rsb' });

  resolveProfile.mockImplementationOnce(() => { scope.backend = {}; return 'rsb'; });
  const stale = await tools.call('browser', { action: 'status' });
  expect(stale.isError).toBe(true);
  expect(mocks.runtimeCall).toHaveBeenCalledOnce();
  await tools.close();
});

it('blocks a delayed first backend request after dispose without constructing or dispatching a runtime', async () => {
  const desktop = await loadDesktop();
  const deps = desktop.getBrowserMcpDeps();

  const disposing = desktop.disposeBrowserRuntime();
  const result = await deps.getRuntime().call({ action: 'status' });

  expect(result).toMatchObject({
    ok: false,
    action: 'status',
    errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
  });
  expect(mocks.create).not.toHaveBeenCalled();
  expect(mocks.runtimeCall).not.toHaveBeenCalled();
  expect(mocks.dispose).not.toHaveBeenCalled();
  await disposing;
});
