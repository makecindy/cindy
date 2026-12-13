import { randomUUID } from 'node:crypto';
import type { CustomProviderConfig, DiscoveredModel } from '@cindy/model-providers';
import { mergeDiscoveredRuntimeModels } from '@cindy/model-providers';
import { MODEL_GROUP_LIMITS, type ModelGroupRoute } from '../../shared/modelGroups.js';
import { ownerGeneration, isOwnerBoundaryPending } from '../ownerContext.js';
import { getCustomProvider } from '../maker-host/custom-provider-store.js';
import { createCustomProviderFromMain, extendMagpieProviderFromMain } from '../maker-ipc/providerHandlers.js';
import { readStoredModelGroupsConfig, writeModelGroupsConfig } from './store.js';
import { discoverMagpieGroups, MAGPIE_CLIENT } from './magpieDiscovery.js';

type Discovery = Awaited<ReturnType<typeof discoverMagpieGroups>>;
type Scan = Discovery & { token: string; owner: number; expires: number; draftSnapshot: string };
let scan: Scan | undefined;
let importing = false;

export async function scanMagpieRoutes(draftId: unknown) {
  const owner = ownerGeneration();
  const draft = readStoredModelGroupsConfig().routes.find(route => route.id === draftId);
  if (!draft || draft.candidates.length || draft.note || draft.exceptions?.length) throw new Error('Route changed');
  const draftSnapshot = JSON.stringify(draft);
  const discovery = await discoverMagpieGroups();
  if (isOwnerBoundaryPending() || owner !== ownerGeneration()) throw new Error('Account changed');
  scan = { ...discovery, owner, draftSnapshot, token: randomUUID(), expires: Date.now() + 300_000 };
  return { token: scan.token, groups: scan.groups.map(({ id, name }) => ({ id, name })) };
}

function connection(port: number, discovered: DiscoveredModel[]): CustomProviderConfig {
  const origin = `http://127.0.0.1:${port}`;
  const models = mergeDiscoveredRuntimeModels([], discovered.map(model => ({ ...model, opaqueModelId: true })));
  return { id: `magpie-local-${port}`, name: 'Magpie', runtimes: {
    pi: { baseUrl: origin + '/v1', wireProtocol: 'openai-chat', catalogPresetId: 'magpie', models },
    codex: { baseUrl: origin + '/v1', wireProtocol: 'openai-responses', catalogPresetId: 'magpie', models },
    'claude-code': { baseUrl: origin, wireProtocol: 'anthropic-messages', catalogPresetId: 'magpie', models },
  } };
}

export function appendMagpieModels(saved: CustomProviderConfig, target: CustomProviderConfig): CustomProviderConfig {
  const runtimes = { ...saved.runtimes };
  for (const agent of ['pi', 'codex', 'claude-code'] as const) {
    const existing = saved.runtimes[agent];
    const expected = target.runtimes[agent]!;
    if (existing?.catalogPresetId !== 'magpie' || existing.baseUrl !== expected.baseUrl || existing.wireProtocol !== expected.wireProtocol) {
      throw new Error('Magpie connection has changed');
    }
    const known = new Set(existing.models.map(model => model.id));
    runtimes[agent] = { ...existing, models: [...existing.models, ...expected.models.filter(model => !known.has(model.id))] };
  }
  return { ...saved, runtimes };
}

export async function importMagpieRoutes(token: unknown, ids: unknown, draftId: unknown) {
  const listing = scan;
  if (importing || !listing || token !== listing.token || listing.expires < Date.now() || !Array.isArray(ids)
      || !ids.length || ids.length > MODEL_GROUP_LIMITS.routes || typeof draftId !== 'string') throw new Error('Invalid Magpie selection');
  const selected = listing.groups.filter(model => ids.includes(model.id));
  if (selected.length !== new Set(ids).size) throw new Error('Unknown Magpie group');
  const assertCurrent = () => {
    if (isOwnerBoundaryPending() || listing.owner !== ownerGeneration()) throw new Error('Account changed');
  };
  assertCurrent();
  const target = connection(listing.port, selected);
  const build = (preserveEditedDraft = false) => {
    const config = readStoredModelGroupsConfig();
    const draft = config.routes.find(route => route.id === draftId);
    const sameDraft = draft && JSON.stringify(draft) === listing.draftSnapshot;
    if (!sameDraft && !preserveEditedDraft) throw new Error('Route changed');
    const routes = sameDraft ? config.routes.filter(route => route !== draft) : [...config.routes];
    const known = new Set(routes.filter(route => route.magpie && route.candidates[0]?.providerId === target.id).map(route => route.candidates[0].model));
    for (const model of selected.filter(model => !known.has(model.id))) {
      const route: ModelGroupRoute = {
        id: randomUUID(), name: (model.name || model.id).slice(0, MODEL_GROUP_LIMITS.name), magpie: true,
        strategy: 'order', autoSwitch: false,
        candidates: (['pi', 'codex', 'cc'] as const).map(agentKind => ({ agentKind, providerId: target.id, model: model.id })),
      };
      routes.push(route);
    }
    if (routes.length > MODEL_GROUP_LIMITS.routes) throw new Error('Route limit reached');
    return { ...config, routes };
  };
  importing = true;
  try {
    build();
    const saved = await getCustomProvider(target.id);
    assertCurrent();
    const assertBeforeWrite = () => { assertCurrent(); build(); };
    assertBeforeWrite();
    const result = saved
      ? await extendMagpieProviderFromMain(saved, latest => appendMagpieModels(latest, target), assertBeforeWrite)
      : await createCustomProviderFromMain(target, { pi: MAGPIE_CLIENT, codex: MAGPIE_CLIENT, 'claude-code': MAGPIE_CLIENT }, assertBeforeWrite);
    if (!result.ok) return 'busy' as const;
    assertCurrent();
    writeModelGroupsConfig(build(true));
    return 'imported' as const;
  } finally {
    importing = false;
  }
}
