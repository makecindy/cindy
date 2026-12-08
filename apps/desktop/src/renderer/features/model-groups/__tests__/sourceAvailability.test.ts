import { describe, expect, it } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';

import type { ModelGroupCandidate, ModelGroupRoute } from '../../../../shared/modelGroups';
import { candidateStatus } from '../sourceAvailability';

const t = ((key: string) => key) as never;

const provider = (modelIds: string[]): ProviderView => ({
  id: 'demo-gateway',
  name: '演示网关',
  source: 'builtin',
  agents: ['pi'],
  auth: { method: 'api-key' },
  connected: true,
  routing: { pi: {} },
  models: { pi: modelIds.map((id) => ({ id, name: id, efforts: [] })) },
}) as unknown as ProviderView;

const route: ModelGroupRoute = {
  id: 'route-1',
  name: '演示路由',
  strategy: 'order',
  candidates: [],
};

const candidate = (model: string): ModelGroupCandidate => ({
  agentKind: 'pi',
  providerId: 'demo-gateway',
  model,
});

const options = (models: string[]) => [{
  key: '\u0000demo-gateway',
  providerId: 'demo-gateway',
  label: '演示网关 · Pi',
  provider: provider(models),
  usable: true,
}];

describe('model group candidate availability after its model leaves the provider', () => {
  it('explains a source whose referenced model is gone from the provider catalog', () => {
    expect(candidateStatus(route, candidate('deepseek/deepseek-flash'), options(['gpt-5.6-terra']), new Map(), t, true))
      .toBe('modelGroups.settings.notConnected');
  });

  it('stays silent while that model is still listed', () => {
    expect(candidateStatus(route, candidate('deepseek/deepseek-flash'), options(['deepseek/deepseek-flash']), new Map(), t, true))
      .toBeUndefined();
  });

  it('does not claim a reason before the provider catalog has loaded', () => {
    expect(candidateStatus(route, candidate('deepseek/deepseek-flash'), options([]), new Map(), t, false))
      .toBeUndefined();
  });

  it('does not claim a reason when the loaded catalog lists no models for that agent', () => {
    expect(candidateStatus(route, candidate('deepseek/deepseek-flash'), options([]), new Map(), t, true))
      .toBeUndefined();
  });
});
