// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const routeBalances = vi.hoisted(() => ({ current: new Map<string, unknown>() }));

vi.mock('@/features/model-groups/relationGraph', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/model-groups/relationGraph')>();
  return { ...actual, useRouteBalances: () => routeBalances.current };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { MixedBalanceProvider, useMixedBalanceLookup } from '../MixedBalance';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { standaloneBalanceKey } from '@/features/model-groups/relationGraph';
import type { ModelGroupsConfig } from '../../../../shared/modelGroups';

afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
});

const config = { routes: [], sourceRoutes: [] } as unknown as ModelGroupsConfig;

it('stops offering the previous owner\'s mixed balance on the first frame after an owner switch', () => {
  const seen: Array<number | null> = [];
  function Probe() {
    const lookup = useMixedBalanceLookup();
    seen.push(lookup('provider-1')?.left ?? null);
    return null;
  }
  const tree = () => (
    <MixedBalanceProvider config={config} enabled>
      <Probe />
    </MixedBalanceProvider>
  );

  setDataOwnerGeneration('mixed-balance-a');
  routeBalances.current = new Map([[standaloneBalanceKey('provider-1'), { left: 40 }]]);
  const view = render(tree());
  expect(seen.at(-1)).toBe(40);

  setDataOwnerGeneration('mixed-balance-b');
  routeBalances.current = new Map();
  seen.length = 0;
  act(() => { view.rerender(tree()); });
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.every(left => left === null)).toBe(true);
});

it('stops offering the previous config\'s mixed balance on the first frame after a config change', () => {
  const seen: Array<number | null> = [];
  function Probe() {
    const lookup = useMixedBalanceLookup();
    seen.push(lookup('provider-1')?.left ?? null);
    return null;
  }
  const withConfig = (next: ModelGroupsConfig) => (
    <MixedBalanceProvider config={next} enabled>
      <Probe />
    </MixedBalanceProvider>
  );
  const configA = { routes: [{ id: 'route-a', name: 'A' }], sourceRoutes: [] } as unknown as ModelGroupsConfig;
  const configB = { routes: [{ id: 'route-b', name: 'B' }], sourceRoutes: [] } as unknown as ModelGroupsConfig;

  setDataOwnerGeneration('mixed-balance-config');
  routeBalances.current = new Map([[standaloneBalanceKey('provider-1'), { left: 40 }]]);
  const view = render(withConfig(configA));
  expect(seen.at(-1)).toBe(40);

  routeBalances.current = new Map();
  seen.length = 0;
  act(() => { view.rerender(withConfig(configB)); });
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.every(left => left === null)).toBe(true);
});
