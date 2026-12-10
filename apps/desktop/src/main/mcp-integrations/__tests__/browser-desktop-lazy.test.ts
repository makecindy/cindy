import { expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  create: vi.fn(), handle: vi.fn(), dispose: vi.fn(), setRoots: vi.fn(), setControl: vi.fn(),
  available: vi.fn(async () => true), loadRecipes: vi.fn(),
}));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp' }, ipcMain: { handle: mocks.handle } }));
vi.mock('../browser-runtime-env.js', () => ({}));
vi.mock('../browser.js', () => ({ createBrowserRuntime: mocks.create }));
vi.mock('../../secrets/providerSecretStore.js', () => ({ genericOAuthSecretIo: {} }));
vi.mock('../../browser-backend-settings-store.desktop.js', () => ({}));
vi.mock('../../browser-recipes/loader.desktop.js', () => ({ userRecipesDir: () => '/recipes', loadUserBrowserRecipes: mocks.loadRecipes }));
vi.mock('../../browser-recipes/writer.desktop.js', () => ({ writeUserRecipe: vi.fn() }));
vi.mock('../../browser-recipes/experience.js', () => ({ browserExperienceStore: () => ({}) }));
vi.mock('../browser-backend/rsb-webview-backend.js', () => ({ RsbWebviewBackend: vi.fn() }));
vi.mock('../../rsb-browser-bridge/index.js', () => ({ getRsbBrowserBridge: vi.fn() }));
import * as desktop from '../browser.desktop.js';

it('registers IPC and serves catalog dependencies without a backend, then shares and disposes the first runtime', async () => {
  mocks.create.mockReturnValue({ setBrowserSessionUploadRootResolver: mocks.setRoots,
    setUserBrowserPageControlProvider: mocks.setControl, disposeBrowserRuntime: mocks.dispose,
    getBrowserAvailability: mocks.available });
  const resolver = async () => [];
  const control = () => null;
  desktop.setBrowserSessionUploadRootResolver(resolver);
  desktop.setUserBrowserPageControlProvider(control);
  desktop.registerBrowserBackendIpc();
  desktop.registerBrowserBackendIpc();
  expect(mocks.handle).toHaveBeenCalledTimes(9);
  await desktop.getBrowserMcpDeps().getUserRecipes();
  expect(mocks.loadRecipes).toHaveBeenCalledOnce();
  await desktop.disposeBrowserRuntime();
  expect(mocks.create).not.toHaveBeenCalled();
  await Promise.all([desktop.getBrowserAvailability(), desktop.getBrowserAvailability()]);
  expect(mocks.create).toHaveBeenCalledOnce();
  expect(mocks.setRoots).toHaveBeenCalledWith(resolver);
  expect(mocks.setControl).toHaveBeenCalledWith(control);
  await desktop.disposeBrowserRuntime();
  expect(mocks.dispose).toHaveBeenCalledOnce();
});
