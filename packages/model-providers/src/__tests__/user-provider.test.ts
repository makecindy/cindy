import { expandedRegistryEntries, mergeDiscoveredRuntimeModels } from "../modelMetadataLayers.js";

import { describe, it, expect } from "vitest";

import {
  buildUserProvider,
  DEFAULT_CUSTOM_CONTEXT_WINDOW,
  LEGACY_XAI_CUSTOM_PROVIDER_RUNTIME_ID,
  projectXaiApiImageModels,
  storedCustomProviderId,
  xaiApiOfficialRuntimeAgents,
  XAI_API_CUSTOM_PROVIDER_ID,
} from "../user-provider.js";
import type { CustomProviderConfig, ProviderRuntimeModelConfig } from "../types.js";
import type { ModelRegistry } from "../modelAccessBean.js";
import { BUNDLED_CATALOG } from "../catalog.js";
import { parseModelsListResponse } from "../modelDiscovery.js";
import { isModelVisible, visibleModelUnion } from "../sections.js";
import { orderEffortsForDisplay, reconcileInvocationEffort } from "../effortResolution.js";
import { providerCatalogId } from "../provider-identity.js";

it('projects registered and declared capabilities on a Responses relay without changing its upstream IDs', () => {
  const models = [
    { id: 'gpt-6.2-sol', name: 'Registered alias' },
    { id: 'openai/gpt-6.2-sol', name: 'Registered base' },
    { id: 'cpa-private', name: 'Opaque alias' },
    { id: 'cpa-declared', name: 'Declared', discoveredMetadata: {
      efforts: ['low', 'high'] as ('low' | 'high')[], supportsFastMode: true,
    } },
    { id: 'cpa-disabled', name: 'Disabled', discoveredMetadata: { efforts: [], supportsFastMode: false } },
  ];
  const runtime = { baseUrl: 'https://relay.invalid/v1', wireProtocol: 'openai-responses' as const, models };
  const view = buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'none' },
    runtimes: { codex: runtime, pi: runtime, 'claude-code': runtime },
  }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
  for (const agent of ['codex', 'claude-code', 'pi'] as const) {
    const rows = view.models[agent]!;
    expect(rows.map(model => model.id)).toEqual(models.map(model => model.id));
    for (const model of rows.slice(0, 2)) {
      expect(model.efforts).toContain('xhigh');
      expect(model.supportsFastMode).not.toBe(true);
    }
    expect(rows[2].efforts).toEqual([]);
    expect(rows[2].supportsFastMode).toBeUndefined();
    expect(rows[3]).toMatchObject({ efforts: ['low', 'high'], supportsFastMode: true });
    expect(rows[4]).toMatchObject({ efforts: [], supportsFastMode: false });
  }
});

describe('native subscription instances', () => {
  it('retired independent Claude accounts stay listed but serve no agent', () => {
    const account = buildUserProvider({
      id: 'anthropic-a',
      name: 'anthropic',
      auth: { method: 'oauth', native: 'claude' },
      runtimes: { 'claude-code': { baseUrl: 'https://api.anthropic.com', wireProtocol: 'anthropic-messages', models: [] } },
    });
    expect(providerCatalogId(account)).toBe('anthropic');
    expect(account.auth.native).toBe('claude');
    expect(account.agents).toEqual([]);
    expect(Object.keys(account.routing)).toEqual(['claude-code']);
  });

  it('xai shares definitions but keeps unique routing identity', () => {
    const native = 'xai' as const;
    const brand = 'xai';
    const make = (id: string) => buildUserProvider({ id, name: brand, auth: { method: 'oauth', native },
      runtimes: { codex: { baseUrl: 'https://api.x.ai/v1', wireProtocol: 'openai-responses', models: [] } } });
    const a = make(`${brand}-a`);
    const b = make(`${brand}-b`);
    expect(a.id).not.toBe(b.id);
    expect(providerCatalogId(a)).toBe(brand);
    expect(a.agents).toEqual(expect.arrayContaining(['claude-code', 'codex', 'pi']));
    expect(a.models).toEqual(b.models);
    for (const agent of a.agents) expect(a.routing[agent]?.authStrategy).toBe('provider-oauth-header');
    const builtin = BUNDLED_CATALOG.providers.find(provider => provider.id === brand)!;
    for (const agent of a.agents) {
      expect(a.routing[agent]).toEqual({ ...builtin.routing[agent], authStrategy: 'provider-oauth-header' });
    }
    expect(a.auth.native).toBe(native);
    expect(a.imageModels).toBeUndefined();
    expect(a.imageDefaults).toBeUndefined();
    expect(a.videoModels).toBeUndefined();
    expect(a.videoDefaults).toBeUndefined();
  });
});

const LEGACY_REGISTRY: ModelRegistry = {
  ...BUNDLED_CATALOG.modelRegistry!,
  schemaVersion: 3,
  baseModels: undefined,
  models: expandedRegistryEntries(BUNDLED_CATALOG.modelRegistry!),
};

it('projects deferred tools only for explicitly compatible Messages connections', () => {
  const runtime = { baseUrl: 'https://example.test', models: [{ id: 'local', name: 'Local' }] };
  const route = (overrides: Partial<NonNullable<CustomProviderConfig['runtimes']['claude-code']>>) =>
    buildUserProvider({ id: 'test', name: 'Test', runtimes: { 'claude-code': { ...runtime, ...overrides } } }).routing['claude-code'];
  expect(route({})?.supportsDeferredTools).toBeUndefined();
  expect(route({ supportsDeferredTools: true })?.supportsDeferredTools).toBe(true);
  expect(route({ supportsDeferredTools: true, wireProtocol: 'openai-chat' })?.supportsDeferredTools).toBeUndefined();
  expect(route({ supportsDeferredTools: true, models: [...runtime.models, {
    id: 'chat', name: 'Chat', route: { baseUrl: runtime.baseUrl, wireProtocol: 'openai-chat' },
  }] })?.supportsDeferredTools).toBeUndefined();
});

const codexOnly: CustomProviderConfig = {
  id: "openrouter",
  name: "OpenRouter",
  runtimes: {
    codex: {
      baseUrl: "https://openrouter.ai/api/v1",
      models: [
        { id: "meta/llama-4-405b", name: "Llama 4 405B" },
        { id: "qwen/qwen3-max", name: "Qwen3 Max" },
      ],
    },
  },
};

describe("provider effort display order", () => {
  it("orders a Sub2API manifest for display while preserving its original request fallback", () => {
    const models = parseModelsListResponse({ models: [{
      slug: "test/sub2api",
      supported_reasoning_levels: [{ effort: "max" }, { effort: "low" }],
    }] })!;
    const provider = buildUserProvider({
      id: "sub2api-test",
      name: "Sub2API",
      runtimes: { codex: { baseUrl: "https://relay.example/v1", models } },
    });
    const [model] = provider.models.codex!;
    expect(orderEffortsForDisplay(model.efforts)).toEqual(["low", "max"]);
    expect(reconcileInvocationEffort({ requested: undefined, model, noEffortFallback: null })).toBe("max");
  });

  it.each(["claude-code", "codex", "pi"] as const)(
    "projects discovered and saved %s tiers from fast to smart",
    (agent) => {
      const baseUrl = "https://openrouter.ai/api/v1";
      const [discovered] = parseModelsListResponse({ data: [{
        id: "test/discovered",
        reasoning: { supported_efforts: ["xhigh", "medium", "low"], default_effort: "medium" },
      }] }, `${baseUrl}/models`)!;
      const saved = {
        id: "test/saved",
        name: "Saved",
        reasoning: true,
        reasoningEfforts: ["high", "minimal", "medium"],
        reasoningDefaultEffort: "high",
      } satisfies NonNullable<CustomProviderConfig["runtimes"]["pi"]>["models"][number];
      const provider = buildUserProvider({
        id: "openrouter-test",
        name: "OpenRouter",
        runtimes: { [agent]: { baseUrl, models: [discovered, saved] } },
      });
      const [discoveredModel, savedModel] = provider.models[agent]!;
      expect(orderEffortsForDisplay(discoveredModel.efforts)).toEqual(["low", "medium", "xhigh"]);
      expect(discoveredModel.defaultEffort).toBe("medium");
      expect(orderEffortsForDisplay(savedModel.efforts)).toEqual(["minimal", "medium", "high"]);
      expect(savedModel.defaultEffort).toBe("high");
      expect(savedModel.userModelConfig?.reasoningEfforts).toEqual(["high", "minimal", "medium"]);
      expect(discoveredModel.efforts).toEqual(["xhigh", "medium", "low"]);
      expect(savedModel.efforts).toEqual(["high", "minimal", "medium"]);
      expect(discovered.discoveredMetadata?.efforts).toEqual(["xhigh", "medium", "low"]);
      expect(reconcileInvocationEffort({
        requested: "xhigh", model: discoveredModel, noEffortFallback: null,
      })).toBe("xhigh");
    },
  );
});

describe("buildUserProvider (per-runtime)", () => {
  it("keeps native Codex accounts distinct while preserving bearer passthrough", () => {
    const account: CustomProviderConfig = { id: 'openai-a', name: 'Personal', auth: { method: 'oauth', native: 'codex' },
      runtimes: { codex: { baseUrl: 'https://chatgpt.com/backend-api/codex', models: [{ id: 'gpt-6-astra', name: 'Astra' }] } } };
    const a = buildUserProvider(account);
    const b = buildUserProvider({ ...account, id: 'openai-b', name: 'Work' });
    expect(a.auth).toEqual({ method: 'oauth', native: 'codex' });
    expect(a.agents).toEqual(['codex', 'claude-code', 'pi']);
    expect(a.titleModel).toBeTruthy();
    expect(a.models.pi?.length).toBeGreaterThan(0);
    expect(a.imageModels).toBeUndefined();
    expect(a.imageDefaults).toBeUndefined();
    expect(a.routing.codex?.authStrategy).toBe('oauth-passthrough');
    expect(a.routing.codex?.supportsResponsesCustomTools).not.toBe(false);
    expect(a.id).not.toBe(b.id);
    expect(a.models.codex?.[0].id).toBe(b.models.codex?.[0].id);
  });
  it("projects a legacy custom xai row under a collision-free runtime id", () => {
    const provider = buildUserProvider({
      ...codexOnly,
      id: "xai",
      name: "My xAI-compatible endpoint",
    });
    expect(provider.id).toBe(LEGACY_XAI_CUSTOM_PROVIDER_RUNTIME_ID);
    expect(provider.routing.codex?.upstream).toBe(
      "https://openrouter.ai/api/v1",
    );
    expect(storedCustomProviderId(provider.id)).toBe("xai");
  });

  it("maps a single-runtime config to a standard user Provider", () => {
    const p = buildUserProvider(codexOnly);
    expect(p.id).toBe("openrouter");
    expect(p.name).toBe("OpenRouter");
    expect(p.source).toBe("user");
    expect(p.auth).toEqual({ method: "apiKey" });
    expect(p.access).toEqual({ kind: "api" });
    expect(p.agents).toEqual(["codex"]);
    expect(p.routing["claude-code"]).toBeUndefined();
    expect(p.models["claude-code"]).toBeUndefined();
  });

  it("projects official Imagine models onto the xAI API-key source", () => {
    const source = BUNDLED_CATALOG.providers.find(
      (provider) => provider.id === "xai",
    )!;
    const xaiApi = buildUserProvider({
      id: XAI_API_CUSTOM_PROVIDER_ID,
      name: "xAI API",
      runtimes: {
        codex: {
          baseUrl: "https://api.x.ai/v1",
          wireProtocol: "openai-chat",
          models: [{ id: "grok-4.6", name: "Grok 4.6" }],
        },
      },
    });

    const projected = projectXaiApiImageModels([source, xaiApi]);
    expect(
      projected.find((provider) => provider.id === XAI_API_CUSTOM_PROVIDER_ID)
        ?.imageModels,
    ).toEqual(source.imageModels);
  });

  it("does not project Imagine models onto a non-official API-key endpoint", () => {
    const source = BUNDLED_CATALOG.providers.find(
      (provider) => provider.id === "xai",
    )!;
    const proxy = buildUserProvider({
      id: XAI_API_CUSTOM_PROVIDER_ID,
      name: "xAI-compatible proxy",
      runtimes: {
        codex: {
          baseUrl: "https://proxy.example/v1",
          models: [{ id: "grok-4.6", name: "Grok 4.6" }],
        },
      },
    });

    expect(projectXaiApiImageModels([source, proxy])).toEqual([source, proxy]);
  });

  it("binds image credentials to runtimes routed at the official endpoint", () => {
    const mixed = buildUserProvider({
      id: XAI_API_CUSTOM_PROVIDER_ID,
      name: "xAI API",
      runtimes: {
        codex: {
          baseUrl: "https://api.x.ai/v1",
          wireProtocol: "openai-chat",
          models: [{ id: "grok-4.6", name: "Grok 4.6" }],
        },
        pi: {
          baseUrl: "https://proxy.example/v1",
          models: [{ id: "grok-4.6", name: "Grok 4.6" }],
        },
      },
    });
    expect(xaiApiOfficialRuntimeAgents(mixed)).toEqual(["codex"]);

    const piOfficial = buildUserProvider({
      id: XAI_API_CUSTOM_PROVIDER_ID,
      name: "xAI API",
      runtimes: {
        codex: {
          baseUrl: "https://proxy.example/v1",
          models: [{ id: "grok-4.6", name: "Grok 4.6" }],
        },
        pi: {
          baseUrl: "https://api.x.ai/v1",
          models: [{ id: "grok-4.6", name: "Grok 4.6" }],
        },
      },
    });
    expect(xaiApiOfficialRuntimeAgents(piOfficial)).toEqual(["pi"]);

    const proxyOnly = buildUserProvider({
      id: XAI_API_CUSTOM_PROVIDER_ID,
      name: "xAI-compatible proxy",
      runtimes: {
        codex: {
          baseUrl: "https://proxy.example/v1",
          models: [{ id: "grok-4.6", name: "Grok 4.6" }],
        },
      },
    });
    expect(xaiApiOfficialRuntimeAgents(proxyOnly)).toEqual([]);
    expect(xaiApiOfficialRuntimeAgents(undefined)).toEqual([]);
  });

  it("generates api-key-header routing with that runtime baseUrl, no key", () => {
    const p = buildUserProvider(codexOnly);
    expect(p.routing.codex).toEqual({
      upstream: "https://openrouter.ai/api/v1",
      authStrategy: "api-key-header",
      supportsResponsesCustomTools: false,
    });
    expect(p.routing.codex?.headerOverride).toBeUndefined();
  });

  it("marks only a custom Codex Responses runtime as lacking native custom tools", () => {
    const responses = buildUserProvider(codexOnly);
    const chat = buildUserProvider({
      ...codexOnly,
      runtimes: {
        codex: { ...codexOnly.runtimes.codex!, wireProtocol: "openai-chat" },
      },
    });

    expect(responses.routing.codex?.supportsResponsesCustomTools).toBe(false);
    expect(chat.routing.codex?.supportsResponsesCustomTools).toBeUndefined();
  });

  it("preserves an explicit Chat Completions protocol for Codex routing", () => {
    const p = buildUserProvider({
      ...codexOnly,
      runtimes: {
        codex: { ...codexOnly.runtimes.codex!, wireProtocol: "openai-chat" },
      },
    });
    expect(p.routing.codex).toMatchObject({
      upstream: "https://openrouter.ai/api/v1",
      authStrategy: "api-key-header",
      wireProtocol: "openai-chat",
    });
  });

  it("preserves an explicit Anthropic Messages protocol for Codex routing", () => {
    const p = buildUserProvider({
      ...codexOnly,
      runtimes: {
        codex: {
          ...codexOnly.runtimes.codex!,
          wireProtocol: "anthropic-messages",
        },
      },
    });
    expect(p.routing.codex).toMatchObject({
      upstream: "https://openrouter.ai/api/v1",
      authStrategy: "api-key-header",
      wireProtocol: "anthropic-messages",
    });
  });

  it("preserves a non-standard inference request path in routing", () => {
    const p = buildUserProvider({
      ...codexOnly,
      runtimes: {
        codex: {
          ...codexOnly.runtimes.codex!,
          requestPath: "/tenant/acme/v2/infer?stream=1",
        },
      },
    });
    expect(p.routing.codex?.requestPath).toBe("/tenant/acme/v2/infer?stream=1");
  });

  it("maps models per runtime with conservative default metadata", () => {
    const p = buildUserProvider(codexOnly);
    const models = p.models.codex ?? [];
    expect(models.map((m) => m.id)).toEqual([
      "meta/llama-4-405b",
      "qwen/qwen3-max",
    ]);
    expect(models[0]).toMatchObject({
      id: "meta/llama-4-405b",
      name: "Llama 4 405B",
      contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW,
      efforts: [],
      defaultEffort: null,
      group: "custom:openrouter",
      defaultEnabled: true,
    });
  });

  it.each(["claude-code", "codex", "pi"] as const)(
    "%s inherits GPT-6 Sol/Luna reasoning for an unknown custom supplier",
    (agent) => {
      for (const id of ["gpt-6-sol", "gpt-6-luna", "openai/gpt-6-sol", "openai/gpt-6-luna"]) {
        const config: CustomProviderConfig = {
          id: "custom-xdtai",
          name: "XDTAI",
          runtimes: {
            [agent]: {
              baseUrl: "https://custom.example/v1",
              models: [{ id, name: id, discoveredMetadata: { supportsImageInput: true } }],
            },
          },
        };
        const before = structuredClone(config);
        const oldRegistry = structuredClone(BUNDLED_CATALOG.modelRegistry!);
        oldRegistry.baseModels = oldRegistry.baseModels?.filter(
          (model) => !["openai/gpt-6-sol", "openai/gpt-6-luna"].includes(model.id),
        );
        oldRegistry.models = oldRegistry.models.filter(
          (model) => !["openai/gpt-6-sol", "openai/gpt-6-luna"].includes(model.modelRef ?? model.id),
        );
        expect(buildUserProvider(config, { modelRegistry: oldRegistry }).models[agent]?.[0])
          .toMatchObject(agent === 'codex'
            ? { efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' }
            : { efforts: [], defaultEffort: null });
        const provider = buildUserProvider(config, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
        expect(provider.models[agent]?.[0]).toMatchObject({
          id,
          efforts: ["low", "medium", "high", "xhigh", "max"],
          defaultEffort: "high",
        });
        expect(provider.routing[agent]?.upstream).toBe("https://custom.example/v1");
        expect(config).toEqual(before);
        const stored = config.runtimes[agent]!.models[0];
        stored.discoveredMetadata = { efforts: ["low", "high"] };
        expect(buildUserProvider(config, { modelRegistry: BUNDLED_CATALOG.modelRegistry }).models[agent]?.[0])
          .toMatchObject({ efforts: ["low", "high"], defaultEffort: "high" });
        stored.reasoning = false;
        expect(buildUserProvider(config, { modelRegistry: BUNDLED_CATALOG.modelRegistry }).models[agent]?.[0])
          .toMatchObject({ efforts: [], defaultEffort: null });
      }
    },
  );

  it.each(["claude-code", "codex", "pi"] as const)(
    "%s uses exact catalog efforts for a discovery list with only the none effort",
    (agent) => {
      const id = "gpt-6.3-astra";
      const build = (
        levels: string[],
        modelId = id,
        override: Partial<ProviderRuntimeModelConfig> = {},
      ) => {
        const [model] = parseModelsListResponse({ data: [{
          id: modelId,
          supported_reasoning_levels: levels.map(effort => ({ effort })),
          default_reasoning_level: "none",
        }] })!;
        const models = mergeDiscoveredRuntimeModels([
          { id: modelId, name: modelId, discoveredMetadata: { efforts: [], defaultEffort: null }, ...override },
        ], [model]);
        return buildUserProvider({
          id: "custom-relay",
          name: "Relay",
          runtimes: {
            [agent]: { baseUrl: "https://custom.example/v1", models },
          },
        }, { modelRegistry: BUNDLED_CATALOG.modelRegistry }).models[agent]?.[0];
      };
      const empty = { efforts: [], defaultEffort: null };
      for (const modelId of [id, "openai/gpt-6.3-astra"]) {
        for (const levels of [["none"], ["none", "unrecognized"]]) {
          expect(build(levels, modelId)).toMatchObject({
            efforts: ["low", "medium", "high", "xhigh", "max"],
            defaultEffort: "high",
            discoveredMetadata: empty,
          });
        }
      }
      expect(build(["none"], id, { reasoning: false })).toMatchObject(empty);
      expect(build(["none"], id, { reasoningEfforts: [] })).toMatchObject(empty);
      expect(build(["none"], "unknown-custom-model")).toMatchObject(empty);
      expect(build([])).toMatchObject(empty);
      expect(build(["none", "low", "high"])).toMatchObject({
        efforts: ["low", "high"],
        defaultEffort: "high",
      });
    },
  );

  it.each(["claude-code", "codex", "pi"] as const)(
    "%s leaves unknown reasoning unspecified and preserves declared capabilities",
    (agent) => {
      for (const modelRegistry of [
        undefined,
        LEGACY_REGISTRY,
        BUNDLED_CATALOG.modelRegistry,
      ]) {
        const models = [
          { id: "unknown-model", name: "Unknown" },
          {
            id: "discovered-model",
            name: "Discovered",
            discoveredMetadata: {
              efforts: ["low", "high"] as const,
              defaultEffort: "high" as const,
            },
          },
          {
            id: "configured-model",
            name: "Configured",
            reasoning: true,
            reasoningEfforts: ["high", "max"] as const,
            reasoningDefaultEffort: "max" as const,
            discoveredMetadata: {
              efforts: ["low"] as const,
              defaultEffort: "low" as const,
            },
          },
          {
            id: "disabled-model",
            name: "Disabled",
            reasoning: false,
            discoveredMetadata: {
              efforts: ["high"] as const,
              defaultEffort: "high" as const,
            },
          },
        ];
        const config: CustomProviderConfig = {
          id: "unknown-provider",
          name: "Unknown provider",
          runtimes: {
            [agent]: { baseUrl: "https://unknown.example/v1", models },
          },
        };
        const before = structuredClone(config);
        const provider = buildUserProvider(config, { modelRegistry });
        expect(provider.models[agent]).toEqual([
          expect.objectContaining({
            id: "unknown-model",
            efforts: [],
            defaultEffort: null,
          }),
          expect.objectContaining({
            id: "discovered-model",
            efforts: ["low", "high"],
            defaultEffort: "high",
          }),
          expect.objectContaining({
            id: "configured-model",
            efforts: ["high", "max"],
            defaultEffort: "max",
          }),
          expect.objectContaining({
            id: "disabled-model",
            efforts: [],
            defaultEffort: null,
          }),
        ]);
        expect(config).toEqual(before);
        expect(provider.models[agent]?.[0].userModelConfig).not.toHaveProperty(
          "reasoning",
        );
        if (agent === "pi") {
          expect(provider.models[agent]?.[0]).not.toHaveProperty("effortsUnknown");
        } else {
          expect(provider.models[agent]?.[0]).toMatchObject({ effortsUnknown: true });
        }
        for (const index of [1, 2, 3]) {
          expect(provider.models[agent]?.[index]).not.toHaveProperty(
            "effortsUnknown",
          );
        }
      }
    },
  );

  it("projects a model-specific protocol route into the provider catalog", () => {
    const provider = buildUserProvider({
      ...codexOnly,
      runtimes: {
        codex: {
          ...codexOnly.runtimes.codex!,
          models: [
            {
              id: "glm-5.3",
              name: "GLM-5.3",
              route: {
                baseUrl: "https://openrouter.ai/api/v1",
                wireProtocol: "openai-responses",
              },
            },
          ],
        },
      },
    });

    expect(provider.models.codex?.[0]?.route).toEqual({
      baseUrl: "https://openrouter.ai/api/v1",
      wireProtocol: "openai-responses",
    });
  });

  it("inherits Registry efforts only for a unique route of the target agent", () => {
    const provider = buildUserProvider(
      {
        id: "relay",
        name: "Relay",
        runtimes: {
          codex: {
            baseUrl: "https://relay.example/v1",
            models: [
              { id: "gpt-5.6-sol", name: "GPT-5.6-Sol" },
              { id: "chatgpt/gpt-5.6-sol", name: "GPT-5.6-Sol ChatGPT" },
              { id: "unregistered-model", name: "Unregistered" },
            ],
          },
          "claude-code": {
            baseUrl: "https://relay.example/anthropic",
            models: [{ id: "gpt-5.6-sol", name: "GPT-5.6-Sol" }],
          },
        },
      },
      { modelRegistry: LEGACY_REGISTRY },
    );

    expect(provider.routing).toMatchObject({
      codex: { upstream: "https://relay.example/v1" },
      "claude-code": { upstream: "https://relay.example/anthropic" },
    });
    expect(provider.models.codex).toEqual([
      expect.objectContaining({
        id: "gpt-5.6-sol",
        efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        defaultEffort: "high",
      }),
      expect.objectContaining({
        id: "chatgpt/gpt-5.6-sol",
        efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        defaultEffort: "high",
      }),
      expect.objectContaining({
        id: "unregistered-model",
        efforts: [],
        defaultEffort: null,
      }),
    ]);
    expect(provider.models["claude-code"]?.[0]).toMatchObject({
      id: "gpt-5.6-sol",
      efforts: [],
      defaultEffort: null,
    });
  });

  it("inherits Registry Fast support only for an exact Codex route model id", () => {
    const provider = buildUserProvider(
      {
        id: "fast-relay",
        name: "Fast Relay",
        runtimes: {
          codex: {
            baseUrl: "https://relay.example/v1",
            models: [
              { id: "gpt-5.6-sol", name: "GPT-5.6-Sol" },
              { id: "openai/gpt-5.6-sol", name: "Prefixed GPT-5.6-Sol" },
              { id: "unregistered-model", name: "Unregistered" },
            ],
          },
          "claude-code": {
            baseUrl: "https://relay.example/anthropic",
            models: [{ id: "gpt-5.6-sol", name: "GPT-5.6-Sol" }],
          },
        },
      },
      { modelRegistry: LEGACY_REGISTRY },
    );

    expect(provider.models.codex?.[0]).toMatchObject({
      id: "gpt-5.6-sol",
      supportsFastMode: true,
    });
    expect(provider.models.codex?.[1]?.supportsFastMode).toBeUndefined();
    expect(provider.models.codex?.[2]?.supportsFastMode).toBeUndefined();
    expect(
      provider.models["claude-code"]?.[0]?.supportsFastMode,
    ).toBeUndefined();
  });

  it("strips xd/ prefix to match registry effort metadata (entry.id ≠ custom id)", () => {
    const p = buildUserProvider(
      {
        id: "my-provider",
        name: "My Provider",
        runtimes: {
          codex: {
            baseUrl: "https://my-provider.example/v1",
            models: [{ id: "xd/codex/gpt-5.6-sol", name: "GPT-5.6-Sol" }],
          },
        },
      },
      { modelRegistry: LEGACY_REGISTRY },
    );
    expect(p.models.codex?.[0]).toMatchObject({
      id: "xd/codex/gpt-5.6-sol",
      efforts: expect.arrayContaining(["ultra"]),
      defaultEffort: "high",
    });
  });

  it("strips xd/ prefix to match registry effort metadata", () => {
    const p = buildUserProvider(
      {
        id: "xd-relay",
        name: "XD Relay",
        runtimes: {
          codex: {
            baseUrl: "https://xd-relay.example/v1",
            models: [{ id: "xd/gpt-5.6-sol", name: "GPT-5.6-Sol" }],
          },
        },
      },
      { modelRegistry: LEGACY_REGISTRY },
    );
    expect(p.models.codex?.[0]).toMatchObject({
      id: "xd/gpt-5.6-sol",
      efforts: expect.arrayContaining(["ultra"]),
      defaultEffort: "high",
    });
  });

  it("strips openai/ prefix to match registry effort metadata (entry.id ≠ custom id)", () => {
    const p = buildUserProvider(
      {
        id: "openai-relay",
        name: "OpenAI Relay",
        runtimes: {
          codex: {
            baseUrl: "https://openai-relay.example/v1",
            models: [{ id: "openai/gpt-5.6-sol", name: "GPT-5.6-Sol" }],
          },
        },
      },
      { modelRegistry: LEGACY_REGISTRY },
    );
    expect(p.models.codex?.[0]).toMatchObject({
      id: "openai/gpt-5.6-sol",
      efforts: expect.arrayContaining(["ultra"]),
      defaultEffort: "high",
    });
  });

  it("unregistered prefix does not invent reasoning efforts", () => {
    const p = buildUserProvider(
      {
        id: "unknown-relay",
        name: "Unknown Relay",
        runtimes: {
          codex: {
            baseUrl: "https://unknown.example/v1",
            models: [{ id: "custom/my-model", name: "My Model" }],
          },
        },
      },
      { modelRegistry: LEGACY_REGISTRY },
    );
    expect(p.models.codex?.[0]).toMatchObject({
      id: "custom/my-model",
      efforts: [],
      defaultEffort: null,
      effortsUnknown: true,
    });
  });

  it.each(["gpt-5.6-sol", "gpt-5.6-terra"])(
    "inherits equivalent Registry effort metadata across matching entries for %s",
    (modelId) => {
      const registry = structuredClone(LEGACY_REGISTRY);
      if (!registry) throw new Error("missing bundled model registry");
      const baseEntry = registry.models.find(
        (entry) => entry.id === `openai/${modelId}`,
      );
      if (!baseEntry) throw new Error(`missing ${modelId} registry entry`);
      registry.models.push({
        ...structuredClone(baseEntry),
        id: `alternate/${modelId}`,
      });

      const provider = buildUserProvider(
        {
          id: "relay",
          name: "Relay",
          runtimes: {
            codex: {
              baseUrl: "https://relay.example/v1",
              models: [{ id: modelId, name: modelId }],
            },
          },
        },
        { modelRegistry: registry },
      );

      expect(provider.models.codex?.[0]).toMatchObject({
        efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        defaultEffort: "high",
      });
    },
  );

  it.each(["xd/gpt-5.6-sol", "chatgpt/gpt-5.6-sol"])(
    "inherits equivalent Registry effort metadata after stripping the prefix from %s",
    (modelId) => {
      const registry = structuredClone(LEGACY_REGISTRY);
      if (!registry) throw new Error("missing bundled model registry");
      const baseEntry = registry.models.find(
        (entry) => entry.id === "openai/gpt-5.6-sol",
      );
      if (!baseEntry) throw new Error("missing gpt-5.6-sol registry entry");
      const first = structuredClone(baseEntry);
      first.id = "first/gpt-5.6-sol";
      first.routes = first.routes
        .filter((route) => route.agents.includes("codex"))
        .map((route) => ({ ...route, modelId: "gpt-5.6-sol" }));
      const second = structuredClone(first);
      second.id = "second/gpt-5.6-sol";
      registry.models = [first, second];

      const provider = buildUserProvider(
        {
          id: "prefixed-relay",
          name: "Prefixed Relay",
          runtimes: {
            codex: {
              baseUrl: "https://relay.example/v1",
              models: [{ id: modelId, name: modelId }],
            },
          },
        },
        { modelRegistry: registry },
      );

      expect(provider.models.codex?.[0]).toMatchObject({
        efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        defaultEffort: "high",
      });
    },
  );

  it("rejects conflicting Registry effort metadata after prefix stripping", () => {
    const registry = structuredClone(LEGACY_REGISTRY);
    if (!registry) throw new Error("missing bundled model registry");
    const baseEntry = registry.models.find(
      (entry) => entry.id === "openai/gpt-5.6-sol",
    );
    if (!baseEntry) throw new Error("missing gpt-5.6-sol registry entry");
    const first = structuredClone(baseEntry);
    first.id = "first/gpt-5.6-sol";
    first.routes = first.routes
      .filter((route) => route.agents.includes("codex"))
      .map((route) => ({ ...route, modelId: "gpt-5.6-sol" }));
    const second = structuredClone(first);
    second.id = "second/gpt-5.6-sol";
    second.perAgent = {
      ...second.perAgent,
      codex: { efforts: ["low", "medium", "high"], defaultEffort: "high" },
    };
    registry.models = [first, second];

    const provider = buildUserProvider(
      {
        id: "conflicting-prefixed-relay",
        name: "Conflicting Prefixed Relay",
        runtimes: {
          codex: {
            baseUrl: "https://relay.example/v1",
            models: [{ id: "xd/gpt-5.6-sol", name: "GPT-5.6-Sol" }],
          },
        },
      },
      { modelRegistry: registry },
    );

    expect(provider.models.codex?.[0]).toMatchObject({
      efforts: [],
      defaultEffort: null,
    });
  });

  it("falls back safely for conflicting matches, missing target routes and invalid defaults", () => {
    const registry = structuredClone(LEGACY_REGISTRY);
    if (!registry) throw new Error("missing bundled model registry");
    const baseEntry = registry.models.find(
      (entry) => entry.id === "openai/gpt-5.6-sol",
    );
    if (!baseEntry) throw new Error("missing gpt-5.6-sol registry entry");
    registry.models = [baseEntry];
    baseEntry.perAgent = {
      ...baseEntry.perAgent,
      codex: { efforts: ["minimal", "max"], defaultEffort: "high" },
    };
    registry.models.push({
      ...structuredClone(baseEntry),
      id: "alternate/gpt-5.6-sol",
      perAgent: {
        ...baseEntry.perAgent,
        codex: { efforts: ["low", "medium", "high"], defaultEffort: "high" },
      },
    });

    const ambiguous = buildUserProvider(
      {
        id: "ambiguous",
        name: "Ambiguous",
        runtimes: {
          codex: {
            baseUrl: "https://relay.example/v1",
            models: [{ id: "gpt-5.6-sol", name: "GPT-5.6-Sol" }],
          },
        },
      },
      { modelRegistry: registry },
    );
    expect(ambiguous.models.codex?.[0]).toMatchObject({
      efforts: [],
      defaultEffort: null,
    });

    registry.models.pop();
    const invalidDefault = buildUserProvider(
      {
        id: "unique",
        name: "Unique",
        runtimes: {
          codex: {
            baseUrl: "https://relay.example/v1",
            models: [{ id: "gpt-5.6-sol", name: "GPT-5.6-Sol" }],
          },
        },
      },
      { modelRegistry: registry },
    );
    expect(invalidDefault.models.codex?.[0]).toMatchObject({
      efforts: ["minimal", "max"],
      defaultEffort: "minimal",
    });

    const noTargetRoute = buildUserProvider(
      {
        id: "wrong-agent",
        name: "Wrong agent",
        runtimes: {
          codex: {
            baseUrl: "https://relay.example/v1",
            models: [
              { id: "google/gemini-3.5-flash", name: "Gemini 3.5 Flash" },
            ],
          },
        },
      },
      { modelRegistry: LEGACY_REGISTRY },
    );
    expect(noTargetRoute.models.codex?.[0]).toMatchObject({
      efforts: [],
      defaultEffort: null,
    });
  });

  it("respects an explicit hidden default for discovered models", () => {
    const p = buildUserProvider({
      ...codexOnly,
      runtimes: {
        codex: {
          ...codexOnly.runtimes.codex!,
          models: [
            { id: "discovered", name: "Discovered", defaultEnabled: false },
          ],
        },
      },
    });
    expect(p.models.codex?.[0].defaultEnabled).toBe(false);
  });

  it.each(['claude-code', 'codex', 'pi'] as const)(
    'uses a 500K fallback only for unknown %s models without pinning or verifying it', agent => {
      const models = [
        { id: 'private-unknown', name: 'Unknown' },
        { id: 'private-discovered', name: 'Discovered', discoveredMetadata: { contextWindow: 1_000_000 } },
        { id: 'private-small', name: 'Small', discoveredMetadata: { contextWindow: 32_000 } },
        { id: 'private-explicit', name: 'Explicit', contextWindow: 200_000,
          discoveredMetadata: { contextWindow: 1_000_000 } },
      ];
      const before = JSON.stringify(models);
      const provider = buildUserProvider({ id: 'private-relay', name: 'Relay', runtimes: {
        [agent]: { baseUrl: 'https://private.example/v1', models },
      } });
      expect(DEFAULT_CUSTOM_CONTEXT_WINDOW).toBe(500_000);
      expect(provider.models[agent]?.map(model => model.contextWindow))
        .toEqual([500_000, 1_000_000, 32_000, 200_000]);
      expect(provider.models[agent]?.[0].contextWindowVerified).not.toBe(true);
      expect(provider.models[agent]?.[0].contextWindowExplicit).not.toBe(true);
      expect(provider.models[agent]?.[0].userModelConfig).not.toHaveProperty('contextWindow');
      expect(JSON.stringify(models)).toBe(before);
    });

  it("uses explicit runtime model contextWindow and defaults only when absent", () => {
    const p = buildUserProvider({
      ...codexOnly,
      runtimes: {
        codex: {
          ...codexOnly.runtimes.codex!,
          models: [
            {
              id: "long-context",
              name: "Long Context",
              contextWindow: 1_000_000,
            },
            { id: "default-context", name: "Default Context" },
          ],
        },
      },
    });
    expect(p.models.codex?.map((m) => [m.id, m.contextWindow])).toEqual([
      ["long-context", 1_000_000],
      ["default-context", DEFAULT_CUSTOM_CONTEXT_WINDOW],
    ]);
    expect(p.models.codex?.map((m) => [m.id, m.contextWindowVerified])).toEqual(
      [
        ["long-context", true],
        ["default-context", undefined],
      ],
    );
    expect(
      p.models.codex?.map((m) => [m.id, m.contextWindowExplicit ?? null]),
    ).toEqual([
      ["long-context", true],
      ["default-context", null],
    ]);
  });

  it("marks an explicit contextWindow equal to the current default as explicit", () => {
    const p = buildUserProvider({
      ...codexOnly,
      runtimes: {
        codex: {
          ...codexOnly.runtimes.codex!,
          models: [
            {
              id: "pinned-default",
              name: "Pinned",
              contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW,
            },
          ],
        },
      },
    });
    expect(p.models.codex?.[0]).toMatchObject({
      contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW,
      contextWindowVerified: true,
      contextWindowExplicit: true,
    });
  });

  it("attaches per-runtime custom headers (still no api key)", () => {
    const p = buildUserProvider({
      ...codexOnly,
      runtimes: {
        codex: { ...codexOnly.runtimes.codex!, headers: { "X-Org": "acme" } },
      },
    });
    expect(p.routing.codex?.headerOverride).toEqual({ "X-Org": "acme" });
    expect(p.routing.codex?.headerOverrideState).toBe("configured");
  });

  it("carries modelsUrl into routing (edit-form round-trip), absent when unset", () => {
    const p = buildUserProvider({
      ...codexOnly,
      runtimes: {
        codex: {
          ...codexOnly.runtimes.codex!,
          modelsUrl: "https://openrouter.ai/api/v1/models",
        },
      },
    });
    expect(p.routing.codex?.modelsUrl).toBe(
      "https://openrouter.ai/api/v1/models",
    );
    expect(
      buildUserProvider(codexOnly).routing.codex?.modelsUrl,
    ).toBeUndefined();
  });

  it("does not infer subscription access from a generic OAuth login method", () => {
    const p = buildUserProvider({
      ...codexOnly,
      auth: {
        method: "oauth",
        oauth: {
          authorizeUrl: "https://openrouter.ai/oauth/authorize",
          tokenUrl: "https://openrouter.ai/oauth/token",
          clientId: "xdt-maker",
          scopes: "models",
        },
      },
    });
    expect(p.auth).toMatchObject({ method: "oauth" });
    expect(p.access).toBeUndefined();
    expect(p.routing.codex?.authStrategy).toBe("oauth-token");
  });

  it("maps an explicit no-auth proxy without falling back to API-key routing", () => {
    const p = buildUserProvider({
      ...codexOnly,
      id: "litellm-proxy",
      auth: { method: "none" },
      runtimes: {
        codex: {
          baseUrl: "http://127.0.0.1:4000/v1",
          models: [{ id: "local-model", name: "Local model" }],
        },
      },
    });
    expect(p.auth).toEqual({ method: "none" });
    expect(p.access).toEqual({ kind: "api" });
    expect(p.routing.codex?.authStrategy).toBe("none");
    expect(p.routing.codex?.disabled).toBeUndefined();
  });

  it("keeps a legacy remote no-auth runtime editable but disables its route", () => {
    const p = buildUserProvider({
      ...codexOnly,
      id: "legacy-remote-no-auth",
      auth: { method: "none" },
      runtimes: {
        codex: {
          baseUrl: "https://remote.example/v1",
          models: [{ id: "legacy-model", name: "Legacy model" }],
        },
      },
    });

    expect(p.agents).toEqual(["codex"]);
    expect(p.routing.codex).toMatchObject({
      upstream: "https://remote.example/v1",
      authStrategy: "none",
      disabled: true,
    });
    expect(p.models.codex?.map((model) => model.id)).toEqual(["legacy-model"]);
  });

  it("supports two runtimes with independent baseUrl + models, stable agent order", () => {
    const p = buildUserProvider({
      id: "vendor",
      name: "Vendor",
      runtimes: {
        codex: {
          baseUrl: "https://vendor.ai/openai/v1",
          models: [{ id: "gpt-x", name: "GPT X" }],
        },
        "claude-code": {
          baseUrl: "https://vendor.ai/anthropic",
          models: [{ id: "claude-x", name: "Claude X" }],
        },
      },
    });
    expect(p.agents).toEqual(["claude-code", "codex"]);
    expect(p.routing["claude-code"]?.upstream).toBe(
      "https://vendor.ai/anthropic",
    );
    expect(p.routing.codex?.upstream).toBe("https://vendor.ai/openai/v1");
    expect((p.models["claude-code"] ?? []).map((m) => m.id)).toEqual([
      "claude-x",
    ]);
    expect((p.models.codex ?? []).map((m) => m.id)).toEqual(["gpt-x"]);
  });

  it("produces an inert Provider when runtimes is empty", () => {
    const p = buildUserProvider({ id: "x", name: "X", runtimes: {} });
    expect(p.agents).toEqual([]);
    expect(p.routing).toEqual({});
    expect(p.models).toEqual({});
  });

  it("keeps legacy Pi custom models non-reasoning until the capability is explicitly enabled", () => {
    const p = buildUserProvider({
      id: "localollama",
      name: "Local Ollama",
      auth: { method: "none" },
      runtimes: {
        pi: {
          baseUrl: "http://127.0.0.1:11434/v1",
          wireProtocol: "openai-chat",
          models: [
            { id: "qwen3:8b", name: "Qwen3 8B", supportsImageInput: true },
          ],
        },
      },
    });
    expect(p.agents).toEqual(["pi"]);
    expect(p.auth).toEqual({ method: "none" });
    expect((p.models.pi ?? []).map((m) => m.id)).toEqual(["qwen3:8b"]);
    expect((p.models.pi ?? [])[0]?.efforts).toEqual([]);
    expect((p.models.pi ?? [])[0]?.defaultEffort).toBeNull();
    expect((p.models.pi ?? [])[0]?.group).toBe("custom:localollama");
    expect((p.models.pi ?? [])[0]?.supportsImageInput).toBe(true);
    expect(p.routing.pi?.wireProtocol).toBe("openai-chat");
  });

  it("retains all declared media connections and exposes ambiguous ownership", () => {
    const p = buildUserProvider({ id: 'media-relay', name: 'Relay', runtimes: {
      codex: { baseUrl: 'https://one.example/api', models: [{ id: 'new-image', name: 'Image', mode: 'image_generation', modalities: { input: ['text'], output: ['image'] } }] },
      pi: { baseUrl: 'https://two.example/api', models: [{ id: 'new-image', name: 'Image', mode: 'image_generation', modalities: { input: ['text'], output: ['image'] } }] },
    } });
    expect(p.imageModels).toHaveLength(1);
    expect(p.imageModels?.[0]?.sourceAgents).toEqual(['codex', 'pi']);
    expect(p.imageModels?.[0]?.sourceAgent).toBeUndefined();
  });
  it('preserves existing non-image/video ownership when IDs repeat across runtimes', () => {
    const p = buildUserProvider({ id: 'relay-audio', name: 'Relay', runtimes: {
      codex: { baseUrl: 'https://one.example', models: [{ id: 'speech', name: 'Speech', mode: 'audio_speech' }] },
      pi: { baseUrl: 'https://two.example', models: [{ id: 'speech', name: 'Speech', mode: 'audio_speech' }] },
    } });
    expect(p.audioModels?.[0]?.sourceAgent).toBe('codex');
    expect(p.audioModels?.[0]?.sourceAgents).toBeUndefined();
  });

  it("projects image generation independently from image input", () => {
    const p = buildUserProvider({
      id: "images",
      name: "Images",
      runtimes: {
        codex: {
          baseUrl: "https://images.example/v1",
          wireProtocol: "openai-responses",
          supportsImageGeneration: true,
          imageApi: "openai-images",
          models: [
            { id: "generate", name: "Generate" },
            { id: "input", name: "Input", supportsImageInput: true },
          ],
        },
      },
    });
    expect(p.routing.codex?.supportsImageGeneration).toBe(true);
    expect(p.routing.codex?.imageApi).toBe("openai-images");
    expect(p.models.codex?.[0]?.supportsImageInput).toBeUndefined();
    expect(p.models.codex?.[1]?.supportsImageInput).toBe(true);
  });

  it("keeps an explicit text-only declaration instead of falling back to images", () => {
    const p = buildUserProvider({
      id: "text-only",
      name: "Text only",
      runtimes: {
        pi: {
          baseUrl: "https://text.example/v1",
          wireProtocol: "openai-chat",
          models: [
            { id: "deepseek-v4-pro", name: "Text", supportsImageInput: false },
            { id: "private-model", name: "Undeclared" },
          ],
        },
      },
    });
    expect(p.models.pi?.[0]?.supportsImageInput).toBe(false);
    expect(p.models.pi?.[1]?.supportsImageInput).toBeUndefined();
  });

  it("does not export unverified CC/Codex efforts for managed Ollama", () => {
    const p = buildUserProvider({
      id: "cindy-local-ollama",
      name: "Ollama",
      auth: { method: "none" },
      runtimes: {
        pi: {
          baseUrl: "http://127.0.0.1:11434/v1",
          wireProtocol: "openai-chat",
          models: [
            {
              id: "qwen3.8:27b-mlx",
              name: "Qwen3.8",
              reasoning: true,
              reasoningEfforts: ["xhigh"],
              reasoningDefaultEffort: "xhigh",
            },
          ],
        },
        "claude-code": {
          baseUrl: "http://127.0.0.1:11434",
          wireProtocol: "anthropic-messages",
          models: [
            { id: "qwen3.8:27b-mlx", name: "Qwen3.8", reasoning: false },
          ],
        },
        codex: {
          baseUrl: "http://127.0.0.1:11434/v1",
          wireProtocol: "openai-responses",
          models: [
            { id: "qwen3.8:27b-mlx", name: "Qwen3.8", reasoning: false },
          ],
        },
      },
    });
    expect(p.models.pi?.[0]?.efforts).toEqual(["xhigh"]);
    expect(p.models["claude-code"]?.[0]?.efforts).toEqual([]);
    expect(p.models.codex?.[0]?.efforts).toEqual([]);
  });

  it("exports confirmed Ollama reasoning efforts on Claude Code", () => {
    const p = buildUserProvider({
      id: "cindy-local-ollama",
      name: "Ollama",
      auth: { method: "none" },
      runtimes: {
        "claude-code": {
          baseUrl: "http://127.0.0.1:11434",
          wireProtocol: "anthropic-messages",
          models: [
            {
              id: "qwen3.8:27b-mxfp8",
              name: "Qwen3.8 27B",
              reasoning: true,
              reasoningEfforts: ["xhigh"],
              reasoningDefaultEffort: "xhigh",
              thinkingToggle: true,
            },
          ],
        },
      },
    });
    expect(p.models["claude-code"]?.[0]).toMatchObject({
      name: "Qwen3.8 27B",
      efforts: ["xhigh"],
      thinkingToggle: true,
    });
  });

  it("never infers Pi efforts from a same-named Registry model", () => {
    const p = buildUserProvider(
      {
        id: "pi-relay",
        name: "Pi Relay",
        runtimes: {
          pi: {
            baseUrl: "https://relay.example/v1",
            models: [{ id: "gpt-5.6-sol", name: "GPT-5.6-Sol" }],
          },
        },
      },
      { modelRegistry: LEGACY_REGISTRY },
    );
    expect(p.models.pi?.[0]).toMatchObject({
      efforts: [],
      defaultEffort: null,
    });
  });

  it("strips xd/ prefix to match registry effort metadata for claude-code", () => {
    const p = buildUserProvider(
      {
        id: "my-provider",
        name: "My Provider",
        runtimes: {
          "claude-code": {
            baseUrl: "https://my-provider.example/v1",
            models: [{ id: "xd/codex/gpt-5.6-sol", name: "GPT-5.6-Sol" }],
          },
        },
      },
      { modelRegistry: LEGACY_REGISTRY },
    );
    const model = p.models["claude-code"]?.[0];
    expect(model?.efforts?.length).toBeGreaterThan(0);
    expect(model?.efforts).toContain("xhigh");
  });

  it("strips xd/ prefix to match registry effort metadata for codex", () => {
    const p = buildUserProvider(
      {
        id: "xd-relay",
        name: "XD Relay",
        runtimes: {
          codex: {
            baseUrl: "https://xd-relay.example/v1",
            models: [{ id: "xd/gpt-5.6-sol", name: "GPT-5.6-Sol" }],
          },
        },
      },
      { modelRegistry: LEGACY_REGISTRY },
    );
    const model = p.models.codex?.[0];
    expect(model?.efforts?.length).toBeGreaterThan(0);
    expect(model?.efforts).toContain("xhigh");
  });

  it("synthetic registry: prefix stripping is required for openai/xd/chatgpt/ prefixes", () => {
    const syntheticRegistry: ModelRegistry = {
      updatedAt: "2026-01-01T00:00:00Z",
      schemaVersion: 2,
      models: [
        {
          id: "synthetic-gpt",
          name: "Synthetic GPT",
          efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
          defaultEffort: "high",
          routes: [
            {
              providerId: "test-provider",
              modelId: "synthetic-gpt",
              agents: ["claude-code", "codex"],
            },
          ],
        },
      ],
    };

    const pOpenai = buildUserProvider(
      {
        id: "relay",
        name: "R",
        runtimes: {
          "claude-code": {
            baseUrl: "https://x/v1",
            models: [{ id: "openai/synthetic-gpt", name: "G" }],
          },
        },
      },
      { modelRegistry: syntheticRegistry },
    );
    expect(pOpenai.models["claude-code"]?.[0]?.efforts).toContain("ultra");

    const pXd = buildUserProvider(
      {
        id: "relay",
        name: "R",
        runtimes: {
          codex: {
            baseUrl: "https://x/v1",
            models: [{ id: "xd/synthetic-gpt", name: "G" }],
          },
        },
      },
      { modelRegistry: syntheticRegistry },
    );
    expect(pXd.models.codex?.[0]?.efforts).toContain("ultra");

    const pChatgpt = buildUserProvider(
      {
        id: "relay",
        name: "R",
        runtimes: {
          "claude-code": {
            baseUrl: "https://x/v1",
            models: [{ id: "chatgpt/synthetic-gpt", name: "G" }],
          },
        },
      },
      { modelRegistry: syntheticRegistry },
    );
    expect(pChatgpt.models["claude-code"]?.[0]?.efforts).toContain("ultra");

    const pUnknown = buildUserProvider(
      {
        id: "relay",
        name: "R",
        runtimes: {
          "claude-code": {
            baseUrl: "https://x/v1",
            models: [{ id: "unknown/synthetic-gpt", name: "G" }],
          },
        },
      },
      { modelRegistry: syntheticRegistry },
    );
    expect(pUnknown.models["claude-code"]?.[0]?.efforts).not.toContain("ultra");

    const pDirect = buildUserProvider(
      {
        id: "relay",
        name: "R",
        runtimes: {
          "claude-code": {
            baseUrl: "https://x/v1",
            models: [{ id: "synthetic-gpt", name: "G" }],
          },
        },
      },
      { modelRegistry: syntheticRegistry },
    );
    expect(pDirect.models["claude-code"]?.[0]?.efforts).toContain("ultra");
  });

  it("Case A: exact match takes priority over prefix-stripped match (no ambiguity)", () => {
    const reg: ModelRegistry = {
      updatedAt: "2026-01-01T00:00:00Z",
      schemaVersion: 2,
      models: [
        {
          id: "openai/foo",
          name: "OpenAI Foo",
          efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
          defaultEffort: "high",
          routes: [
            { providerId: "openai", modelId: "openai/foo", agents: ["codex"] },
          ],
        },
        {
          id: "other",
          name: "Other Foo",
          efforts: ["low", "medium", "high"],
          defaultEffort: "low",
          routes: [{ providerId: "other", modelId: "foo", agents: ["codex"] }],
        },
      ],
    };
    const p = buildUserProvider(
      {
        id: "relay",
        name: "R",
        runtimes: {
          codex: {
            baseUrl: "https://x/v1",
            models: [{ id: "openai/foo", name: "F" }],
          },
        },
      },
      { modelRegistry: reg },
    );
    expect(p.models.codex?.[0]?.efforts).toContain("ultra");
    expect(p.models.codex?.[0]?.defaultEffort).toBe("high");
  });

  it("Case B: no exact match → prefix fallback finds unique entry", () => {
    const reg: ModelRegistry = {
      updatedAt: "2026-01-01T00:00:00Z",
      schemaVersion: 2,
      models: [
        {
          id: "registry-bar",
          name: "Registry Bar",
          efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
          defaultEffort: "max",
          routes: [
            { providerId: "test", modelId: "bar", agents: ["claude-code"] },
          ],
        },
      ],
    };
    const p = buildUserProvider(
      {
        id: "relay",
        name: "R",
        runtimes: {
          "claude-code": {
            baseUrl: "https://x/v1",
            models: [{ id: "openai/bar", name: "B" }],
          },
        },
      },
      { modelRegistry: reg },
    );
    expect(p.models["claude-code"]?.[0]?.efforts).toContain("ultra");
    expect(p.models["claude-code"]?.[0]?.defaultEffort).toBe("max");
  });

  it("Case C: no exact match → prefix fallback yields ambiguity → no declared efforts", () => {
    const reg: ModelRegistry = {
      updatedAt: "2026-01-01T00:00:00Z",
      schemaVersion: 2,
      models: [
        {
          id: "entry-1",
          name: "E1",
          efforts: ["low", "ultra"],
          routes: [{ providerId: "p1", modelId: "baz", agents: ["codex"] }],
        },
        {
          id: "entry-2",
          name: "E2",
          efforts: ["low", "high"],
          routes: [{ providerId: "p2", modelId: "baz", agents: ["codex"] }],
        },
      ],
    };
    const p = buildUserProvider(
      {
        id: "relay",
        name: "R",
        runtimes: {
          codex: {
            baseUrl: "https://x/v1",
            models: [{ id: "openai/baz", name: "B" }],
          },
        },
      },
      { modelRegistry: reg },
    );
    expect(p.models.codex?.[0]?.efforts).not.toContain("ultra");
  });

  it("exports only the explicitly supported effort levels for a Pi reasoning model", () => {
    const p = buildUserProvider({
      id: "reasoning-pi",
      name: "Reasoning Pi",
      runtimes: {
        pi: {
          baseUrl: "https://example.test/v1",
          wireProtocol: "openai-responses",
          models: [
            {
              id: "reasoner",
              name: "Reasoner",
              reasoning: true,
              reasoningEfforts: ["low", "high", "xhigh"],
            },
          ],
        },
      },
    });

    expect(p.models.pi?.[0]).toMatchObject({
      efforts: ["low", "high", "xhigh"],
      defaultEffort: "high",
    });
  });

  it.each([
    ["kimi", "max"],
    ["deepseek", "high"],
  ] as const)(
    "uses the explicit %s Pi default reasoning effort",
    (id, expected) => {
      const p = buildUserProvider({
        id,
        name: id,
        runtimes: {
          pi: {
            baseUrl: `https://${id}.example/v1`,
            models: [
              {
                id: `${id}-model`,
                name: `${id} model`,
                reasoning: true,
                reasoningEfforts: ["low", "high", "max"],
                reasoningDefaultEffort: expected,
              },
            ],
          },
        },
      });
      expect(p.models.pi?.[0]).toMatchObject({
        efforts: ["low", "high", "max"],
        defaultEffort: expected,
      });
    },
  );

  it("orders pi after claude-code and codex (AGENT_ORDER)", () => {
    const p = buildUserProvider({
      id: "multi",
      name: "Multi",
      runtimes: {
        pi: {
          baseUrl: "http://127.0.0.1:8000/v1",
          models: [{ id: "pi-m", name: "Pi M" }],
        },
        codex: {
          baseUrl: "https://v.ai/openai/v1",
          models: [{ id: "cx-m", name: "Cx M" }],
        },
        "claude-code": {
          baseUrl: "https://v.ai/anthropic",
          models: [{ id: "cc-m", name: "Cc M" }],
        },
      },
    });
    expect(p.agents).toEqual(["claude-code", "codex", "pi"]);
  });
});

describe("custom model defaults with partial registry metadata", () => {
  it.each([
    [undefined, "high"],
    [null, null],
    ["max", "high"],
  ] as const)(
    "keeps the route usable with declared default %s",
    (declared, expected) => {
      const modelRegistry: ModelRegistry = {
        schemaVersion: 2,
        updatedAt: "2026-09-05T00:00:00Z",
        models: [
          {
            id: "sparse-model",
            name: "Sparse model",
            efforts: ["low", "medium", "high"],
            routes: [
              {
                providerId: "relay",
                modelId: "sparse-model",
                agents: ["codex"],
              },
            ],
          },
        ],
      };
      if (declared === null) {
        modelRegistry.models[0].defaultEffort = declared;
      } else if (declared !== undefined) {
        modelRegistry.models[0].defaultEffort = declared;
      }
      const provider = buildUserProvider(
        {
          id: "relay",
          name: "Custom relay",
          runtimes: {
            codex: {
              baseUrl: "https://relay.example/v1",
              models: [{ id: "sparse-model", name: "My model" }],
            },
          },
        },
        { modelRegistry },
      );
      expect(provider.models.codex).toHaveLength(1);
      expect(provider.models.codex?.[0]).toMatchObject({
        id: "sparse-model",
        name: "My model",
        efforts: ["low", "medium", "high"],
        defaultEffort: expected,
      });
      expect(provider.routing.codex?.upstream).toBe("https://relay.example/v1");
    },
  );
});

describe("live preset defaults and discovery provenance", () => {
  it.each(["claude-code", "codex", "pi"] as const)("keeps the preset window when %s selects an interface automatically", (agent) => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === "volcengine-agent-plan")!;
    const { baseUrl, wireProtocol } = preset.runtimes[agent]!;
    const model = { id: "deepseek-v4.1-flash-economy", name: "Flash Economy" };
    const runtime = { baseUrl, wireProtocol, models: [{ ...model, contextWindow: 1048576, supportsImageInput: true }] };
    const project = (overrides: Partial<ProviderRuntimeModelConfig> = {}, requestPath?: string) =>
      buildUserProvider({
        id: "my-plan", name: "My Plan",
        runtimes: {
          [agent]: { baseUrl, wireProtocol, catalogPresetId: preset.id, requestPath, models: [{ ...model, ...overrides }] },
        },
      }, {
        presets: [{ id: preset.id, name: preset.name, runtimes: { [agent]: runtime } }],
        modelRegistry: BUNDLED_CATALOG.modelRegistry,
      }).models[agent]![0];
    const automatic = project();
    expect(automatic.route).toBeDefined();
    expect(automatic.contextWindow).toBe(1048576);
    expect(automatic.contextWindowExplicit).toBeUndefined();
    expect(automatic.supportsImageInput).toBeUndefined();
    expect(project({ interfaceId: "auto" }).contextWindow).toBe(1048576);
    expect(project({ interfaceId: automatic.selectedInterface!.profileId }).contextWindow).toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);
    expect(project({ interfaceId: "auto", discoveredMetadata: { contextWindow: 320000 } }).contextWindow).toBe(320000);
    expect(project({ contextWindow: 128000 }).contextWindow).toBe(128000);
    expect(project({ route: automatic.route }).contextWindow).toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);
    expect(project({ route: { ...automatic.route!, requestPath: "/private" } }).contextWindow).toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);
    expect(project({}, "/private").contextWindow).toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);
  });

  it("follows changed preset defaults, lets discovery/user values win and detaches on endpoint edits", () => {
    const config: CustomProviderConfig = {
      id: "my-connection",
      name: "My connection",
      runtimes: {
        pi: {
          catalogPresetId: "supplier",
          baseUrl: "https://supplier.example/v1",
          wireProtocol: "openai-chat",
          models: [{ id: "model", name: "Model", discoveredMetadata: {} }],
        },
      },
    };
    const presets = [
      {
        id: "supplier",
        name: "Supplier",
        runtimes: {
          pi: {
            baseUrl: "https://supplier.example/v1",
            wireProtocol: "openai-chat" as const,
            models: [
              {
                id: "model",
                name: "Current default",
                contextWindow: 1000,
                supportsImageInput: true,
              },
            ],
          },
        },
      },
    ];
    const current = () =>
      buildUserProvider(config, {
        presets,
        modelRegistry: {
          schemaVersion: 4,
          updatedAt: "2026-09-08T07:00:00.000Z",
          models: [],
        },
      }).models.pi![0];
    expect(current()).toMatchObject({
      contextWindow: 1000,
      name: "Current default",
      supportsImageInput: true,
      contextWindowVerified: true,
    });
    expect(current().contextWindowExplicit).toBeUndefined();
    config.runtimes.pi!.baseUrl += "/".repeat(100_000);
    presets[0].runtimes.pi.baseUrl += "/";
    expect(current().contextWindow).toBe(1000);
    presets[0].runtimes.pi.models[0].contextWindow = 2000;
    expect(current().contextWindow).toBe(2000);
    config.runtimes.pi!.models[0].discoveredMetadata = {
      contextWindow: 3000,
      supportsImageInput: false,
    };
    expect(current()).toMatchObject({
      contextWindow: 3000,
      supportsImageInput: false,
    });
    config.runtimes.pi!.models[0].contextWindow = 4000;
    expect(current()).toMatchObject({
      contextWindow: 4000,
      contextWindowExplicit: true,
    });
    delete config.runtimes.pi!.models[0].contextWindow;
    config.runtimes.pi!.models[0].discoveredMetadata = {};
    config.runtimes.pi!.baseUrl = "https://different.example/v1";
    expect(current().contextWindow).toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);
    expect(current().supportsImageInput).toBeUndefined();
  });
});

describe("official Pi catalog defaults for preset-marked sources (#4295)", () => {
  const kimiRuntime = () => ({
    piCatalogProviderId: "kimi-coding",
    baseUrl: "https://api.kimi.com/coding",
    wireProtocol: "anthropic-messages" as const,
    models: [
      { id: "k3-256k", name: "Kimi K3-256K", contextWindow: 262144 },
      { id: "kimi-for-coding", name: "Kimi K2.7 Code", contextWindow: 262144 },
    ],
  });
  const build = (config: CustomProviderConfig) =>
    buildUserProvider(config, {
      modelRegistry: { schemaVersion: 4, updatedAt: "2026-09-11T00:00:00.000Z", models: [] },
    }).models.pi!;

  it("projects reasoning efforts from the official Pi catalog when the stored model lacks them", () => {
    const models = build({ id: "kimi-code", name: "Kimi Code", runtimes: { pi: kimiRuntime() } });
    expect(models.find((m) => m.id === "k3-256k")).toMatchObject({
      efforts: ["low", "high", "max"],
      defaultEffort: "high",
      supportsImageInput: true,
      maxOutput: 131072,
    });
    expect(models.find((m) => m.id === "kimi-for-coding")).toMatchObject({
      efforts: ["low", "high", "max"],
      defaultEffort: "max",
    });
  });

  it("merges the catalog under a preset that only declares context/image metadata", () => {
    const presets = [
      {
        id: "moonshot-kimi-code",
        name: "Kimi Code",
        runtimes: {
          pi: {
            baseUrl: "https://api.kimi.com/coding",
            wireProtocol: "anthropic-messages" as const,
            piCatalogProviderId: "kimi-coding",
            models: [
              { id: "k3-256k", name: "Kimi K3-256K", contextWindow: 262144, reasoning: true, reasoningEfforts: ["low", "high"], reasoningDefaultEffort: "low" },
              { id: "kimi-for-coding", name: "Kimi K2.7 Code", contextWindow: 262144, supportsImageInput: true },
            ],
          },
        },
      },
    ];
    const runtime = { ...kimiRuntime(), catalogPresetId: "moonshot-kimi-code" };
    const models = buildUserProvider(
      { id: "kimi-code", name: "Kimi Code", runtimes: { pi: runtime } },
      { presets: presets as never, modelRegistry: { schemaVersion: 4, updatedAt: "2026-09-11T00:00:00.000Z", models: [] } },
    ).models.pi!;
    expect(models.find((m) => m.id === "k3-256k")).toMatchObject({ efforts: ["low", "high"], defaultEffort: "low" });
    expect(models.find((m) => m.id === "kimi-for-coding")).toMatchObject({
      efforts: ["low", "high", "max"],
      defaultEffort: "max",
      supportsImageInput: true,
    });
  });

  it("keeps explicit user reasoning settings ahead of the catalog defaults", () => {
    const runtime = kimiRuntime();
    runtime.models[0] = { ...runtime.models[0], reasoning: false } as never;
    const models = build({ id: "kimi-code", name: "Kimi Code", runtimes: { pi: runtime } });
    expect(models.find((m) => m.id === "k3-256k")).toMatchObject({ efforts: [], defaultEffort: null });
  });

  it("does not lend catalog capabilities to a hand-edited endpoint or protocol", () => {
    const edited = kimiRuntime();
    edited.baseUrl = "https://proxy.example/coding";
    expect(
      build({ id: "kimi-code", name: "Kimi Code", runtimes: { pi: edited } }).find((m) => m.id === "k3-256k"),
    ).toMatchObject({ efforts: [] });
    const otherProtocol = { ...kimiRuntime(), wireProtocol: "openai-chat" as const };
    expect(
      build({ id: "kimi-code", name: "Kimi Code", runtimes: { pi: otherProtocol } }).find((m) => m.id === "k3-256k"),
    ).toMatchObject({ efforts: [] });
    const unmarked = kimiRuntime();
    delete (unmarked as { piCatalogProviderId?: string }).piCatalogProviderId;
    expect(
      build({ id: "kimi-code", name: "Kimi Code", runtimes: { pi: unmarked } }).find((m) => m.id === "k3-256k"),
    ).toMatchObject({ efforts: ["low", "high", "max"] });
  });
});


describe('imported model native engine defaults', () => {
  it.each([
    { setting: 'implicit', enabled: undefined, chatDefaults: [false, false, true] },
    { setting: 'on', enabled: true, chatDefaults: [true, true, true] },
    { setting: 'off', enabled: false, chatDefaults: [false, false, false] },
  ])('keeps $setting engine and image defaults when a saved OpenRouter chat model gains image output',
    ({ enabled, chatDefaults }) => {
      const agents = ['claude-code', 'codex', 'pi'] as const;
      const mixed = { id: 'vendor/mixed', name: 'Mixed', ...(enabled !== undefined && { defaultEnabled: enabled }) };
      const pure = { ...mixed, id: 'vendor/image', name: 'Image' };
      const build = (models: ProviderRuntimeModelConfig[]) => buildUserProvider({
        id: 'custom-router', name: 'Custom Router',
        runtimes: Object.fromEntries(agents.map(agent => [agent, {
          baseUrl: 'https://openrouter.ai/api/v1', wireProtocol: 'openai-chat', models,
        }])),
      });
      const original = build([mixed]);
      expect(agents.map(agent => original.models[agent]?.[0]?.defaultEnabled)).toEqual(chatDefaults);
      const saved = mergeDiscoveredRuntimeModels([mixed, pure], [
        { ...mixed, discoveredMetadata: { mode: 'image_generation', modalities: { input: ['text'], output: ['text', 'image'] } } },
        { ...pure, discoveredMetadata: { mode: 'image_generation', modalities: { input: ['text'], output: ['image'] } } },
      ], true, true);
      const provider = build(saved);
      expect(provider.imageModels?.map(model => [model.id, model.defaultEnabled])).toEqual([
        [mixed.id, enabled ?? true], [pure.id, enabled ?? true],
      ]);
      expect(agents.map(agent => provider.models[agent]?.[0]?.defaultEnabled)).toEqual(chatDefaults);
      const connected = { ...provider, connected: true };
      for (const [index, agent] of agents.entries()) {
        const visible = (override?: boolean) => visibleModelUnion([connected], agent,
          (_providerId, model) => isModelVisible(override, model.defaultEnabled)).map(model => model.id);
        expect(visible()).toEqual(chatDefaults[index] ? [mixed.id] : []);
        expect(visible(true)).toEqual([mixed.id]);
        expect(visible(false)).toEqual([]);
        const [chat, image] = provider.models[agent]!;
        expect(chat.supportsChatOutput).toBe(true);
        expect(image.supportsChatOutput).toBeUndefined();
        expect(image.defaultEnabled).toBe(enabled ?? true);
      }
      expect(saved.map(model => model.defaultEnabled)).toEqual([enabled, enabled]);
    });

  it.each([
    ['anthropic-messages', [true, false, true]],
    ['openai-responses', [false, true, true]],
    ['openai-completions', [false, false, true]],
    ['google-generative-ai', [false, false, true]],
  ] as const)('%s only enables native engines', (api, expected) => {
    const agents = ['claude-code', 'codex', 'pi'] as const;
    const config: CustomProviderConfig = {
      id: 'native-default-test', name: 'Test',
      runtimes: Object.fromEntries(agents.map(agent => [agent, {
        baseUrl: 'https://example.com/v1',
        models: [{ id: 'test-model', name: 'Test', api }],
      }])),
    };
    const provider = buildUserProvider(config, { modelRegistry: {
      schemaVersion: 5, updatedAt: '2026-09-13T00:00:00Z',
      models: [{ id: 'test-model', name: 'Test', nativeApi: api, routes: [{
        providerId: config.id, modelId: 'test-model', agents: ['claude-code', 'codex'],
      }] }],
    } });
    expect(agents.map(agent => provider.models[agent]?.[0]?.defaultEnabled)).toEqual(expected);
  });

  it.each([
    [null, 'openai-responses', null, [true, true, true]],
    ['anthropic-messages', 'openai-responses', 'anthropic-messages', [true, true, true]],
    ['openai-responses', 'anthropic-messages', 'openai-responses', [true, true, true]],
    [undefined, 'anthropic-messages', 'anthropic-messages', [true, true, true]],
    [undefined, undefined, 'openai-responses', [true, true, true]],
  ] as const)('applies current native declaration %s ahead of live %s and bundled fallback',
    (declaration, live, expectedApi, expectedEnabled) => {
      const agents = ['claude-code', 'codex', 'pi'] as const;
      const config: CustomProviderConfig = {
        id: 'native-default-test', name: 'Test',
        runtimes: Object.fromEntries(agents.map(agent => [agent, {
          baseUrl: 'https://example.com/v1',
          wireProtocol: agent === 'claude-code' ? 'anthropic-messages' : 'openai-responses',
          models: [{ id: 'gpt-6', name: 'GPT 6', discoveredMetadata: { nativeApi: live } }],
        }])),
      };
      const provider = buildUserProvider(config, { modelRegistry: {
        schemaVersion: 5, updatedAt: '2026-09-24T00:00:00Z',
        models: [{ id: 'gpt-6', name: 'GPT 6', nativeApi: declaration, routes: [{
          providerId: config.id, modelId: 'gpt-6', agents: ['claude-code', 'codex'],
        }] }],
      } });
      expect(agents.map(agent => provider.models[agent]?.[0]?.nativeApi)).toEqual(agents.map(() => expectedApi));
      expect(agents.map(agent => provider.models[agent]?.[0]?.defaultEnabled)).toEqual(expectedEnabled);
      expect(config.runtimes?.codex?.models[0].discoveredMetadata?.nativeApi).toBe(live);
    });

  it('preserves explicit configuration defaults', () => {
    const provider = buildUserProvider({ id: 'explicit-defaults', name: 'Test', runtimes: {
      pi: { baseUrl: 'https://example.com/v1', models: [{ id: 'test', name: 'Test', api: 'anthropic-messages', defaultEnabled: false }] },
      codex: { baseUrl: 'https://example.com/v1', models: [{ id: 'test', name: 'Test', api: 'anthropic-messages', defaultEnabled: true }] },
    } });
    expect(provider.models.pi?.[0]?.defaultEnabled).toBe(false);
    expect(provider.models.codex?.[0]?.defaultEnabled).toBe(true);
  });
});
