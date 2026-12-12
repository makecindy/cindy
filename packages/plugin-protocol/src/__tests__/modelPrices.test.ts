import { expect, it } from 'vitest';
import { isGhostModelPricesSnapshot, type GhostModelPricesSnapshot } from '../modelPrices.js';

it('accepts legacy quote snapshots and a host that can read user overrides', () => {
  const legacy = {
    ok: true, at: '2026-12-09T00:00:00.000Z', source: 'model-registry',
    quotes: [{ model: 'example', quotes: [] }],
  } satisfies GhostModelPricesSnapshot;
  const supported = { ...legacy, capabilities: { userOverrides: true } } satisfies GhostModelPricesSnapshot;
  expect(isGhostModelPricesSnapshot(legacy)).toBe(true);
  expect(isGhostModelPricesSnapshot(supported)).toBe(true);
  expect(isGhostModelPricesSnapshot({ ...legacy, capabilities: { userOverrides: 'true' } })).toBe(false);
});
