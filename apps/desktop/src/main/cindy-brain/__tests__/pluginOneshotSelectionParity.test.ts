import { describe, expect, it } from 'vitest';
import type { AgentKind, Catalog, Provider } from '@cindy/model-providers';

import { createHostPluginOneshotModels } from '../../../../../host/src/plugins/pluginOneshotTextCore.js';
import { getActiveCatalog } from '../../maker-host/active-catalog.js';
import { resolveOneshotCatalogModel } from '../../utility-model/textOneshotPinOptions.js';
import type { ModelGroupCandidate } from '../../../shared/modelGroups.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

type Selection = { providerId?: string; agentKind: AgentKind; model: string } | null;

const createDesktopSelection = createGhostProductionCallbacks<{
  getPluginOneshotModelSelection(ghostId: string): Selection;
}>({ functions: ['getPluginTaskDefaults', 'getPluginOneshotModelSelection'] });

function firstResolvableRoute(catalog: Catalog) {
  for (const provider of catalog.providers) {
    for (const agentKind of ['codex', 'claude-code', 'pi'] as const) {
      for (const model of provider.models[agentKind] ?? []) {
        const hit = resolveOneshotCatalogModel(catalog, undefined, model.id, [provider.id], () => true);
        if (hit?.providerId === provider.id) return hit;
      }
    }
  }
  return null;
}

describe('plugin oneshot model selection: Host matches Desktop', () => {
  const catalog = getActiveCatalog();
  const hit = firstResolvableRoute(catalog);

  it('finds a catalog route so the comparison exercises real resolution', () => {
    expect(hit).not.toBeNull();
  });

  const scenarios: Array<{
    name: string;
    config: Record<string, unknown>;
    visible?: boolean | null;
    candidates?: ModelGroupCandidate[];
    credential?: boolean;
    order?: string[];
  }> = hit ? [
    { name: 'nothing stored', config: {} },
    { name: 'stored model without an agent', config: { model: hit.model } },
    { name: 'stored model on its provider', config: { agentKind: 'pi', providerId: hit.providerId, model: hit.model } },
    { name: 'Pi model that resolves on another provider', config: { agentKind: 'pi', providerId: 'my-relay', model: hit.model } },
    { name: 'stored model without a credential', config: { model: hit.model }, credential: false },
    { name: 'Claude Code model', config: { agentKind: 'cc', providerId: 'anthropic', model: 'sonnet' } },
    { name: 'Codex model', config: { agentKind: 'codex', model: 'gpt-x' } },
    { name: 'ACP agent', config: { agentKind: 'acp', model: 'remote' } },
    { name: 'model on another device', config: { model: hit.model, agentDeviceId: 'device-2' } },
    { name: 'plugin opted out', config: { agentKind: 'codex', model: 'gpt-x' }, visible: false },
    { name: 'plugin missing', config: { agentKind: 'codex', model: 'gpt-x' }, visible: null },
    { name: 'model group with a resolvable Pi candidate', config: { modelGroup: 'g' }, candidates: [
      { agentKind: 'pi', providerId: hit.providerId, model: hit.model },
      { agentKind: 'cc', providerId: 'anthropic', model: 'haiku' },
    ] },
    { name: 'model group skipping an unresolvable Pi candidate', config: { modelGroup: 'g', model: 'stored' }, candidates: [
      { agentKind: 'pi', providerId: 'relay', model: 'missing-model' },
      { agentKind: 'codex', providerId: 'openai', model: 'gpt-x' },
    ] },
    { name: 'empty model group falls back to the stored model', config: { modelGroup: 'g', agentKind: 'codex', model: 'stored' }, candidates: [] },
    { name: 'provider order puts another provider first', config: { model: hit.model }, order: ['openai', hit.providerId] },
  ] : [];

  for (const scenario of scenarios) {
    it(scenario.name, () => {
      const ghost = scenario.visible === null ? null : { manifest: { showTaskPreferences: scenario.visible ?? undefined } };
      const order = scenario.order ?? ['xd'];
      const hasCredential = (_provider: Provider, _agent: AgentKind) => scenario.credential ?? true;
      const desktop = createDesktopSelection({
        findGhostForInstanceId: () => ghost,
        readPluginTaskConfig: () => scenario.config,
        localRouteCandidatesInPickOrder: () => scenario.candidates ?? [],
        resolveOneshotCatalogModel,
        getActiveCatalog: () => catalog,
        readModelDisableOverrides: () => undefined,
        readProviderOrder: () => order,
        hasOneshotProviderCredential: hasCredential,
      }).getPluginOneshotModelSelection('writer');
      const host = createHostPluginOneshotModels({
        readTaskConfig: () => scenario.config,
        routeCandidates: () => scenario.candidates ?? [],
        catalog: () => catalog,
        disableOverrides: () => undefined,
        providerOrder: () => order,
        hasCredential,
      }).select(ghost as never, 'writer');
      expect(host).toEqual(desktop);
    });
  }

  it('resolves a declared plugin model the same way as Desktop', () => {
    if (!hit) return;
    const models = createHostPluginOneshotModels({
      readTaskConfig: () => ({}), routeCandidates: () => [], catalog: () => catalog,
      disableOverrides: () => undefined, providerOrder: () => ['xd'], hasCredential: () => true,
    });
    for (const model of [hit.model, 'not-a-model', '']) {
      expect(models.resolveDeclared(model)).toEqual(resolveOneshotCatalogModel(catalog, undefined, model, ['xd'], () => true));
    }
  });
});
