import { beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeModelGroupsConfig, resolveModelGroupCandidateEffort, type ModelGroupsConfig } from '../../../shared/modelGroups.js';
import { importMagpieRoutes, scanMagpieRoutes } from '../magpieImport.js';

const ports = vi.hoisted(() => ({ generation: 1, read: vi.fn(), write: vi.fn(), create: vi.fn(), find: vi.fn(), extend: vi.fn() }));
vi.mock('../../ownerContext.js', () => ({ ownerGeneration: () => ports.generation, isOwnerBoundaryPending: () => false }));
vi.mock('../store.js', () => ({ readStoredModelGroupsConfig: ports.read, writeModelGroupsConfig: ports.write }));
vi.mock('../../maker-host/custom-provider-store.js', () => ({ getCustomProvider: ports.find }));
vi.mock('../../maker-ipc/providerHandlers.js', () => ({ createCustomProviderFromMain: ports.create, extendMagpieProviderFromMain: ports.extend }));
vi.mock('../magpieDiscovery.js', () => ({
  MAGPIE_CLIENT: 'magpie-cindy',
  discoverMagpieGroups: async () => ({ port: 3425, groups: [
    { name: 'Review', id: 'group/review' }, { name: 'Review', id: 'auto/review' },
  ] }),
}));

const draft = { id: 'draft', name: 'New route', strategy: 'order' as const, candidates: [] };
let config: ModelGroupsConfig;

beforeEach(() => {
  vi.resetAllMocks();
  ports.generation = 1;
  config = { routes: [draft] };
  ports.read.mockImplementation(() => config);
  ports.write.mockImplementation(next => { config = normalizeModelGroupsConfig(next); });
  ports.create.mockResolvedValue({ ok: true });
});

// Entry: scan, select, persist, then resolve effort for an imported and an ordinary route.
// Regression: names may collide while wire IDs differ; a custom route's medium default must stay local.
describe('Magpie route import', () => {
  it('keeps opaque IDs separate, deduplicates subsequent imports and leaves ordinary route defaults intact', async () => {
    const { token, groups } = await scanMagpieRoutes(draft.id);
    expect(ports.create).not.toHaveBeenCalled();
    await importMagpieRoutes(token, groups.map(group => group.id), draft.id);
    expect(config.routes.map(route => route.candidates[0].model)).toEqual(['group/review', 'auto/review']);
    const route = config.routes[0];
    const candidate = route.candidates[0];
    expect(route.autoSwitch).toBe(false);
    expect(resolveModelGroupCandidateEffort(route, candidate, ['medium'])).toBeUndefined();
    expect(resolveModelGroupCandidateEffort(draft, candidate, ['medium'])).toBe('medium');
    expect(resolveModelGroupCandidateEffort(route, candidate, ['high'], { taskEffort: true, effort: 'high' })).toBe('high');
    const ids = config.routes.map(item => item.id);
    config.routes.push(draft);
    ports.find.mockResolvedValue(ports.create.mock.calls[0][0]);
    ports.extend.mockResolvedValue({ ok: true });
    await importMagpieRoutes((await scanMagpieRoutes(draft.id)).token, ['group/review'], draft.id);
    expect(config.routes.map(item => item.id)).toEqual(ids);
  });
  it('preserves a draft edited after scanning and never registers its connection', async () => {
    const { token } = await scanMagpieRoutes(draft.id);
    config.routes = [{ ...draft, name: 'My custom route' }];
    await expect(importMagpieRoutes(token, ['group/review'], draft.id)).rejects.toThrow('Route changed');
    expect(ports.create).not.toHaveBeenCalled();
    expect(config.routes[0].name).toBe('My custom route');
  });
  it('checks the draft again after the provider lookup', async () => {
    const { token } = await scanMagpieRoutes(draft.id);
    const lookup = Promise.withResolvers<null>();
    ports.find.mockReturnValue(lookup.promise);
    const importing = importMagpieRoutes(token, ['group/review'], draft.id);
    config.routes = [];
    lookup.resolve(null);
    await expect(importing).rejects.toThrow('Route changed');
    expect(ports.create).not.toHaveBeenCalled();
  });
  it('rejects a stale account, unknown group and unconfirmed connection without changing the draft', async () => {
    const { token } = await scanMagpieRoutes(draft.id);
    await expect(importMagpieRoutes(token, ['vendor/review'], draft.id)).rejects.toThrow();
    ports.generation++;
    await expect(importMagpieRoutes(token, ['group/review'], draft.id)).rejects.toThrow();
    expect(ports.create).not.toHaveBeenCalled();
    const fresh = await scanMagpieRoutes(draft.id);
    ports.create.mockResolvedValue({ ok: false, confirmationRequired: 'codex-image-generation-reload' });
    await expect(importMagpieRoutes(fresh.token, ['group/review'], draft.id)).resolves.toBe('busy');
    expect(ports.write).not.toHaveBeenCalled();
  });
});
