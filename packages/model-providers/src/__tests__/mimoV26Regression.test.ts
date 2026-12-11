import { describe, expect, it } from "vitest";

import { BUNDLED_CATALOG } from "../catalog.js";
import { buildUserProvider } from "../user-provider.js";
import { PROVIDER_MODEL_CATALOG } from "../providerModelCatalog.js";
import type { CustomProviderConfig, ProviderRuntimeModelConfig } from "../types.js";
import { parseModelRegistry } from "../modelAccessValidator.js";
import {
  findBaseModel,
  resolveModelMetadata,
} from "../modelMetadataLayers.js";
import modelRegistryJson from "../../catalog/model-registry.json" with { type: "json" };
import type { ModelRegistry } from "../modelAccessBean.js";

const rawRegistry = modelRegistryJson as unknown as ModelRegistry;
const registry = parseModelRegistry(rawRegistry);
const MIMO_PRESET_IDS = ["xiaomi-mimo-api-cn", "xiaomi-mimo-token-plan-cn"];
const IMAGE_MODELS = new Set(["mimo-v2.6-pro", "mimo-v2.6-flash"]);

describe.each(['xiaomi', 'xiaomi-token-plan-cn', 'xiaomi-token-plan-ams', 'xiaomi-token-plan-sgp'])(
  'MiMo thinking switch through the actual connection projection: %s', source => {
    const rows = PROVIDER_MODEL_CATALOG.providers[source].filter(row => row.id.startsWith('mimo-v2.6-'));
    const project = (model: Omit<ProviderRuntimeModelConfig, 'name'>, legacy = false, baseUrl = rows[0].upstream) => {
      const configuredModel = { name: model.id, ...model };
      const config: CustomProviderConfig = { id: 'mimo-connection', name: 'MiMo', runtimes: { pi: {
        baseUrl, wireProtocol: 'openai-chat',
        ...(legacy ? { piCatalogProviderId: source } : {}), models: [configuredModel],
      } } };
      const before = structuredClone(config);
      const result = buildUserProvider(config, { modelRegistry: BUNDLED_CATALOG.modelRegistry }).models.pi![0];
      expect(config).toEqual(before);
      expect(result.userModelConfig).toEqual(configuredModel);
      return result;
    };
    it.each([false, true])('exposes the switch without fake intensity levels (legacy=%s)', legacy => {
      for (const row of rows) {
        expect(project({ id: row.id }, legacy)).toMatchObject({
          thinkingToggle: true, efforts: [], defaultEffort: null, supportsImageInput: true,
        });
      }
    });
    it('exposes the same switch when creating a connection from its current preset', () => {
      const presetId = source === 'xiaomi' ? 'xiaomi-mimo-api-cn'
        : source === 'xiaomi-token-plan-cn' ? 'xiaomi-mimo-token-plan-cn' : source;
      const preset = BUNDLED_CATALOG.presets!.find(preset => preset.id === presetId)!;
      const runtime = preset.runtimes.pi!;
      const provider = buildUserProvider({ id: 'new-mimo', name: 'MiMo', runtimes: { pi: {
        ...runtime, catalogPresetId: preset.id,
      } } }, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry });
      for (const row of rows) expect(provider.models.pi!.find(model => model.id === row.id))
        .toMatchObject({ thinkingToggle: true, efforts: [], defaultEffort: null });
    });
    it('preserves explicit user overrides and does not lend the switch to another route', () => {
      expect(project({ id: rows[0].id, thinkingToggle: false }).thinkingToggle).not.toBe(true);
      expect(project({ id: rows[0].id, reasoning: false }).thinkingToggle).not.toBe(true);
      expect(project({ id: rows[0].id, reasoning: true, reasoningEfforts: ['medium'], reasoningDefaultEffort: 'medium' }))
        .toMatchObject({ efforts: ['medium'], defaultEffort: 'medium' });
      expect(project({ id: rows[0].id }, true, 'https://proxy.example/v1').thinkingToggle).not.toBe(true);
      expect(project({ id: rows[0].id, piApi: 'openai-responses' }).thinkingToggle).not.toBe(true);
      expect(project({ id: 'mimo-v2.7-pro' }).thinkingToggle).not.toBe(true);
    });
  },
);

function baseModelFor(bareId: string) {
  if (!registry.ok) throw new Error(registry.error);
  const base = findBaseModel(registry.value, bareId);
  expect(base, `Registry 缺少 MiMo 公共条目: ${bareId}`).toBeDefined();
  return base!;
}

describe("MiMo V2.6 Registry 公共条目", () => {
  it("打包的 model-registry.json 整体可解析", () => {
    expect(registry.ok, registry.ok ? "" : registry.error).toBe(true);
  });

  it.each([
    "mimo-v2.6-pro",
    "mimo-v2.6-flash",
    "mimo-v2.6-pro-ultraspeed",
  ])("%s 声明空档位且无默认档(不得重新引入通用档位)", (bareId) => {
    expect(baseModelFor(bareId).defaults.efforts).toEqual([]);
    expect(baseModelFor(bareId).defaults.defaultEffort).toBeNull();
  });

  it.each([...IMAGE_MODELS])("%s 声明支持图片输入(全模态)", (bareId) => {
    expect(baseModelFor(bareId).defaults.supportsImageInput).toBe(true);
  });
});

describe.each(MIMO_PRESET_IDS)("MiMo 预设连接投影: %s", (presetId) => {
  const preset = BUNDLED_CATALOG.presets?.find((p) => p.id === presetId);
  expect(preset, `bundled 目录缺少预设 ${presetId}`).toBeDefined();

  it.each(["claude-code", "codex", "pi"])(
    "runtime %s 的推荐模型投影为空档位且 Pro/Flash 可图片输入",
    (agent) => {
      const models = preset?.runtimes[agent as "claude-code"]?.models ?? [];
      expect(models.length).toBeGreaterThan(0);
      const recommended = models.filter(
        (model) => model.defaultEnabled !== false,
      );
      expect(recommended.length).toBeGreaterThan(0);
      for (const model of recommended)
        expect(model.id.startsWith("mimo-v2.6"), model.id).toBe(true);
      for (const model of models) {
        if (!model.id.startsWith("mimo-v2.6")) continue;
        if (!registry.ok) throw new Error(registry.error);
        const resolved = resolveModelMetadata(
          registry.value,
          presetId,
          model.id,
          undefined,
          undefined,
          agent,
        );
        expect(resolved.efforts, `${agent}/${model.id} 档位投影`).toEqual([]);
        expect(
          resolved.defaultEffort,
          `${agent}/${model.id} 默认档投影`,
        ).toBeNull();
        if (IMAGE_MODELS.has(model.id)) {
          expect(
            resolved.supportsImageInput,
            `${agent}/${model.id} 图片能力投影`,
          ).toBe(true);
          if (agent === "pi")
            expect(
              model.supportsImageInput,
              `${agent}/${model.id} 预设行图片能力`,
            ).toBe(true);
        }
      }
    },
  );
});
