import { expect, it, vi } from 'vitest';
import { loadRecipes } from './recipe-loader.js';
import { runRecipe } from './recipe-runner.js';

const probe = vi.hoisted(() => ({
  loads: 0,
  loadAdapter: vi.fn(async () => { throw new Error('adapter rejected input'); }),
}));
vi.mock('@jackwener/opencli/cindy', () => {
  probe.loads++;
  return { CDPBasePage: class {}, loadAdapter: probe.loadAdapter };
});

it('lists adapter metadata without loading execution code and shares first load across runs', async () => {
  const adapters = [...loadRecipes().values()].filter(recipe => recipe.adapter);
  expect(adapters.length).toBeGreaterThanOrEqual(990);
  expect(probe.loads).toBe(0);
  const deps = { call: vi.fn() };
  const runs = await Promise.all([runRecipe(adapters[0], {}, deps), runRecipe(adapters[1], {}, deps)]);
  expect(probe.loads).toBe(1);
  expect(probe.loadAdapter).toHaveBeenCalledTimes(2);
  for (const adapter of adapters.slice(0, 2)) expect(probe.loadAdapter).toHaveBeenCalledWith(adapter.adapter);
  for (const run of runs) expect(run).toMatchObject({ ok: false, failureKind: 'input', message: 'adapter rejected input', steps: [] });
  expect(deps.call).not.toHaveBeenCalled();
});
