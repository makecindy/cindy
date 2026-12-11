import { expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }));
vi.mock('../../shared/cloudSettingsClient', () => { throw new Error('the preload loaded the cloud settings client'); });
vi.mock('../../shared/settingsReadCatalog', () => { throw new Error('the preload loaded the settings catalog'); });

it('loads the cloud bridges without the cloud settings client or the settings catalog', async () => {
  await expect(import('../cloudBridges')).resolves.toHaveProperty('cloudWindowBridges');
});
