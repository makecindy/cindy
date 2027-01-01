import bundled from '../catalog/model-registry.json';
import type { ModelRegistry } from './modelAccessBean.js';
import { alignModelApiRoute, providerInterfaceModelRoute, providerInterfaceDefaultRoute, providerWireProtocolForApi } from './providerInterfaceRoutes.js';
import { compatibilityProtocol, selectCompatibilityRoute } from '@cindy/model-compat/protocol';
import { PI_PROVIDER_PRESET_IDS as existingConnections, sourceProviderForPreset } from './providerPresetIdentity.js';
import { isExcludedPresetCandidate, PROVIDER_MODEL_CATALOG } from './providerModelCatalog.js';
import { PI_MODEL_APIS } from './types.js';
import type { ProviderPreset, ProviderRuntimeModelConfig, PiModelApi } from './types.js';

const labels: Record<string, string> = {
  'openai-api': 'OpenAI API', 'anthropic-api': 'Anthropic API', 'xai-api': 'xAI API',
  'amazon-bedrock': 'Amazon Bedrock', 'azure-openai-responses': 'Azure OpenAI',
  'google-vertex': 'Google Vertex AI', 'cloudflare-ai-gateway': 'Cloudflare AI Gateway',
  'cloudflare-workers-ai': 'Cloudflare Workers AI', 'github-copilot': 'GitHub Copilot',
  'ant-ling': '蚂蚁百灵', baseten: 'Baseten', cerebras: 'Cerebras', fireworks: 'Fireworks AI',
  groq: 'Groq', huggingface: 'Hugging Face', nvidia: 'NVIDIA NIM', together: 'Together AI',
  mistral: 'Mistral AI', opencode: 'OpenCode Zen', 'qwen-token-plan': 'Qwen Token Plan (Global)',
  'qwen-token-plan-cn': 'Qwen Token Plan（中国大陆）',
  'qwen-token-plan-individual': 'Qwen Token Plan（个人版）',
  'xiaomi-token-plan-ams': 'MiMo Token Plan (Amsterdam)',
  'xiaomi-token-plan-sgp': 'MiMo Token Plan (Singapore)',
};

const wire = providerWireProtocolForApi;

export function withClaudeProviderRuntime(preset: ProviderPreset): ProviderPreset {
  if (preset.runtimes['claude-code'] || preset.id === 'tencent-tokenhub' || preset.id === 'fireworks-nexus') return preset;
  const portable = preset.runtimes.codex ?? preset.runtimes.pi;
  if (!portable) return preset;
  return { ...preset, runtimes: { ...preset.runtimes, 'claude-code': {
    ...portable, wireProtocol: portable.wireProtocol ?? 'openai-responses',
    ...providerInterfaceDefaultRoute(preset.id, 'claude-code', portable.baseUrl),
    models: portable.models.map(({ piApi, ...model }) => ({ ...model, ...(model.api ?? piApi ? { api: model.api ?? piApi } : {}) })),
  } } };
}

export function appendPiProviderPresets(presets: readonly ProviderPreset[]): ProviderPreset[] {
  const origins = new Map<string, string | null>();
  const originOf = (url: string) => {
    if (!origins.has(url)) {
      try { origins.set(url, new URL(url).origin); } catch { origins.set(url, null); }
    }
    return origins.get(url);
  };
  const sameOrigin = (left: string, right: string) => {
    if (left === right) return originOf(left) != null;
    const origin = originOf(left);
    return origin != null && origin === originOf(right);
  };
  const portablePresets = presets.map(withClaudeProviderRuntime);
  const out = portablePresets.map(preset => {
    const sourceId = sourceProviderForPreset(preset.id);
    const rows = PROVIDER_MODEL_CATALOG.providers[sourceId]?.filter(row => !isExcludedPresetCandidate(row));
    if (!rows) return preset;
    const updateRoutes = sourceId === 'opencode' || sourceId === 'opencode-go' || sourceId === 'google';
    const rowsById = new Map<string, typeof rows>();
    if (updateRoutes) for (const row of rows) {
      const group = rowsById.get(row.id);
      if (group) group.push(row);
      else rowsById.set(row.id, [row]);
    }
    return { ...preset, runtimes: Object.fromEntries(Object.entries(preset.runtimes).map(([agent, runtime]) => {
      if (!runtime) return [agent, runtime];
      const known = new Set(runtime.models.map(model => model.id));
      const additions = rows.filter(row => !known.has(row.id) && sameOrigin(row.upstream, runtime.baseUrl)).map(row => ({
        id: row.id, name: row.name, defaultEnabled: false, api: row.execution.pi.api as PiModelApi,
        ...(agent === 'pi' ? { piApi: row.execution.pi.api as PiModelApi } : {}),
        route: { baseUrl: row.upstream, wireProtocol: wire(row.execution.pi.api) ?? 'openai-chat' },
      }));
      return [agent, { ...runtime, models: [...runtime.models.map(model => {
        if (!updateRoutes) return model;
        const candidates = rowsById.get(model.id)?.filter(row => sameOrigin(row.upstream, runtime.baseUrl));
        if (candidates?.length !== 1) return model;
        const row = candidates[0];
        const api = row.execution.pi.api as PiModelApi;
        return { ...model, api, ...(agent === 'pi' ? { piApi: api } : {}),
          route: { baseUrl: row.upstream, wireProtocol: wire(api) ?? 'openai-chat' } };
      }), ...additions] }];
    })) };
  });
  const ids = new Set(out.map(p => p.id));
  const entries = Object.entries(PROVIDER_MODEL_CATALOG.providers).flatMap(([id, rows]) => {
    if (id !== 'amazon-bedrock') return [[id, rows] as const];
    const origins = [...new Set(rows.map(row => row.upstream))];
    return origins.map((origin, index) => [index === 0 ? id : `${id}-${new URL(origin).hostname.split('.')[1]}`,
      rows.filter(row => row.upstream === origin)] as const);
  });
  for (const [sourceId, sourceRows] of entries) {
    if (sourceId === 'openai-codex') continue;
    const id = existingConnections[sourceId] ?? sourceId;
    const rows = sourceRows.filter(row => !isExcludedPresetCandidate(row))
      .map(row => ({ ...row, upstream: row.upstream || 'https://{resource}.openai.azure.com/openai/v1' }));
    if (!rows.length || ids.has(id)) continue;
    if (!rows.every(r => /^https:\/\//.test(r.upstream) && PI_MODEL_APIS.some(api => api === r.execution.pi.api))) continue;
    const runtimes: ProviderPreset['runtimes'] = {};
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const supported = rows;
      if (!supported.length) continue;
      const first = supported[0];
      const protocol = wire(first.execution.pi.api) ?? 'openai-chat';
      runtimes[agent] = {
        baseUrl: first.upstream, wireProtocol: protocol,
        ...(first.upstream.includes('{') ? { baseUrlEditable: true } : {}),
        models: supported.map(r => ({ id: r.id, name: r.name, defaultEnabled: false,
          api: r.execution.pi.api as PiModelApi,
          ...(agent === 'pi' ? { piApi: r.execution.pi.api as PiModelApi } : {}),
          ...(r.upstream !== first.upstream || (wire(r.execution.pi.api) ?? 'openai-chat') !== protocol
            ? { route: { baseUrl: r.upstream, wireProtocol: wire(r.execution.pi.api) ?? 'openai-chat' } } : {}),
        })),
      };
    }
    out.push({ id, name: labels[id] ?? (id.startsWith('amazon-bedrock-') ? `Amazon Bedrock (${id.slice('amazon-bedrock-'.length)})` : id), regionHint: 'global', runtimes });
    ids.add(id);
  }
  if (!ids.has('nous')) out.push({ id: 'nous', name: 'Nous Research (Hermes)', regionHint: 'global',
    docsUrl: 'https://hermes-agent.nousresearch.com/docs/integrations/nous-portal',
    runtimes: Object.fromEntries(['claude-code', 'codex', 'pi'].map(agent => [agent, {
      baseUrl: 'https://inference-api.nousresearch.com/v1', wireProtocol: 'openai-chat',
      modelsUrl: 'https://inference-api.nousresearch.com/v1/models', models: [],
    }])),
  });
  const registry = bundled as unknown as ModelRegistry;
  const byProvider = new Map<string, ModelRegistry>();
  registry.models.forEach(entry => {
    const seen = new Set<string>();
    entry.routes.forEach(({ providerId }) => {
      if (seen.has(providerId)) return;
      seen.add(providerId);
      let subset = byProvider.get(providerId);
      if (!subset) {
        subset = { ...registry, models: [] };
        byProvider.set(providerId, subset);
      }
      subset.models.push(entry);
    });
  });
  const empty = { ...registry, models: [] };
  return out.map(preset => ({ ...preset, runtimes: Object.fromEntries(indexRuntimes(preset).map(({ agent, runtime, headerKey }, _index, indexed) => {
    if (!runtime) return [agent, runtime];
    return [agent, { ...runtime, models: runtime.models.map(originalModel => {
      const model = providerInterfaceModelRoute(originalModel, agent as 'claude-code' | 'codex' | 'pi', preset.id, runtime.baseUrl, true, byProvider.get(preset.id) ?? empty);
      if ('selectedInterface' in model && model.selectedInterface) return model;
      if (runtime.requestPath || (model.route && 'requestPath' in model.route && model.route.requestPath)) return model;
      const routeOf = (rt: typeof runtime, m: typeof model) => {
        m = alignModelApiRoute(m, rt.baseUrl, rt.wireProtocol);
        const route = m.route ?? { baseUrl: rt.baseUrl, wireProtocol: rt.wireProtocol ?? (agent === 'claude-code' ? 'anthropic-messages' : agent === 'codex' ? 'openai-responses' : 'openai-chat'), ...(rt.requestPath ? { requestPath: rt.requestPath } : {}) };
        const api = m.api ?? m.piApi ?? (route.wireProtocol === 'openai-chat' ? 'openai-completions' : route.wireProtocol);
        return { route, api, model: m, protocol: compatibilityProtocol(api) };
      };
      const current = routeOf(runtime, model);
      const candidates = [current];
      for (const { agent: otherAgent, runtime: other, firstById, headerKey: otherKey } of indexed) {
        if (!other || otherAgent === agent || otherKey !== headerKey) continue;
        const sibling = firstById.get(model.id);
        if (!sibling) continue;
        const explicit = sibling.api ?? sibling.piApi ?? sibling.route?.wireProtocol ?? other.wireProtocol
          ?? (otherAgent === 'claude-code' ? 'anthropic-messages' : otherAgent === 'codex' ? 'openai-responses' : 'openai-chat');
        const candidate = routeOf(other, { ...sibling, api: explicit === 'openai-chat' ? 'openai-completions' : explicit });
        if (!sameOrigin(candidate.route.baseUrl, current.route.baseUrl)) continue;
        candidates.push(candidate);
      }
      const selected = selectCompatibilityRoute(agent as 'claude-code' | 'codex' | 'pi', candidates)!;
      if (selected === current) return current.model;
      return { ...selected.model, id: model.id, name: model.name, defaultEnabled: model.defaultEnabled, api: selected.api, ...(agent === 'pi' ? { piApi: selected.api } : {}), route: selected.route };
    }) }];
  })) }));
}

function indexRuntimes(preset: ProviderPreset) {
  return Object.entries(preset.runtimes).map(([agent, runtime]) => {
    const firstById = new Map<string, ProviderRuntimeModelConfig>();
    for (const model of runtime?.models ?? []) {
      if (!firstById.has(model.id)) firstById.set(model.id, model);
    }
    return { agent, runtime, firstById, headerKey: JSON.stringify(runtime?.headers ?? {}) };
  });
}
