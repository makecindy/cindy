import { describe, expect, it } from "vitest";
import { BUNDLED_CATALOG } from "../catalog.js";
import { buildUserProvider } from "../user-provider.js";
import { providerCatalogForPi } from "../providerModelCatalog.js";
import {
  findModelRegistryRoute,
  resolveBaseModelReferencePrice,
  resolveModelReferencePrice,
} from "../modelRegistry.js";
import { piNativeCatalogModels } from "../piNativeCatalog.js";
import type { CustomProviderConfig } from "../types.js";

const agents = ["claude-code", "codex", "pi"] as const;
const options = {
  presets: BUNDLED_CATALOG.presets,
  modelRegistry: BUNDLED_CATALOG.modelRegistry,
};
function connection(modelId = "kimi-for-coding"): CustomProviderConfig {
  const preset = options.presets!.find((p) => p.id === "moonshot-kimi-code")!;
  return {
    id: "kimi-test",
    name: preset.name,
    runtimes: Object.fromEntries(
      agents.map((agent) => {
        const runtime = preset.runtimes[agent]!;
        const selected = runtime.models.find((m) => m.id === modelId)!;
        return [
          agent,
          { ...runtime, catalogPresetId: preset.id, models: [{ ...selected }] },
        ];
      }),
    ),
  };
}

describe("Kimi K2.8 connection defaults", () => {
  it.each(["current", "id-only"] as const)(
    "Kimi K2.8 %s connections retain official efforts and unknown prices in every engine",
    (version) => {
      const config = connection("kimi-for-coding");
      if (version === "id-only")
        for (const agent of agents) {
          config.runtimes[agent]!.models = [
            { id: "kimi-for-coding", name: "Kimi K2.8 Preview" },
          ];
        }
      for (const id of ["kimi-for-coding", "moonshotai/kimi-k2.8-preview"]) {
        expect(
          resolveBaseModelReferencePrice(options.modelRegistry!, id),
        ).toBeUndefined();
      }
      const provider = buildUserProvider(config, options);
      for (const agent of agents) {
        const model = provider.models[agent]![0];
        expect(model, agent).toMatchObject({
          id: "kimi-for-coding",
          name: "Kimi K2.8 Preview",
          contextWindow: 1_048_576,
          supportsImageInput: true,
          efforts: ["low", "high", "max"],
          defaultEffort: "max",
        });
        expect(model.cost, agent).toBeUndefined();
        expect(model, agent).not.toHaveProperty("referencePrices");
      }
      const native = providerCatalogForPi().providers["kimi-coding"].find(
        (m) => m.id === "kimi-for-coding",
      )!;
      expect(native.cost).toBeUndefined();
      expect(native.thinkingLevelMap).toMatchObject({
        low: "low",
        high: "high",
        max: "max",
      });
      expect(
        piNativeCatalogModels("kimi-coding").find(
          (m) => m.id === "kimi-for-coding",
        ),
      ).toMatchObject({
        efforts: ["low", "high", "max"],
        defaultEffort: "max",
      });
    },
  );
});

describe("Kimi K3.2 Flash connection defaults", () => {
  it("keeps the bundled mainland price and API defaults scoped to direct routes", () => {
    const registry = options.modelRegistry!;
    const at = "2026-12-28";
    for (const providerId of ["moonshot-kimi-cn", "moonshot-kimi-global"]) {
      expect(
        findModelRegistryRoute(registry, providerId, "kimi-k3.2-flash")?.entry,
      ).toMatchObject({
        contextWindow: 1_048_576,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "high",
      });
    }
    expect(resolveModelReferencePrice(registry, "moonshot-kimi-cn", "kimi-k3.2-flash", { at })?.price).toMatchObject({
      currency: "CNY",
      inputPerMtok: 2,
      outputPerMtok: 8,
    });
    expect(resolveModelReferencePrice(registry, "moonshot-kimi-global", "kimi-k3.2-flash", { at })).toBeUndefined();
    expect(resolveModelReferencePrice(registry, "moonshot-kimi-code", "k3.2-flash", { at })).toBeUndefined();
  });

  it.each(["manual", "explicit request path"] as const)(
    "retains Kimi Code thinking levels with %s configuration",
    (kind) => {
      const config = connection("k3.2-flash");
      for (const agent of agents) {
        const runtime = config.runtimes[agent]!;
        if (kind === "manual") delete runtime.catalogPresetId;
        else runtime.requestPath = agent === "codex" ? "/v1/responses" : "/v1/messages";
        runtime.models = [{ id: "k3.2-flash", name: "Kimi K3.2 Flash" }];
      }

      const provider = buildUserProvider(config, options);
      for (const agent of agents) {
        expect(provider.models[agent]![0], agent).toMatchObject({
          efforts: ["low", "high", "max"],
          defaultEffort: "high",
        });
      }
    },
  );

  it.each(["current", "id-only"] as const)(
    "Kimi K3.2 Flash %s connections expose official efforts, context, interfaces, and unknown prices in every engine",
    (version) => {
      const config = connection("k3.2-flash");
      if (version === "id-only")
        for (const agent of agents) {
          config.runtimes[agent]!.models = [
            { id: "k3.2-flash", name: "Kimi K3.2 Flash" },
          ];
        }
      const provider = buildUserProvider(config, options);
      const expectedApis = {
        "claude-code": "anthropic-messages",
        codex: "openai-responses",
        pi: "anthropic-messages",
      } as const;
      for (const agent of agents) {
        const model = provider.models[agent]![0];
        expect(model, agent).toMatchObject({
          id: "k3.2-flash",
          name: "Kimi K3.2 Flash",
          api: expectedApis[agent],
          contextWindow: 1_048_576,
          maxOutput: 1_048_576,
          supportsImageInput: true,
          modalities: {
            input: agent === "codex" ? ["text", "image"] : ["text", "image", "video"],
            output: ["text"],
          },
          efforts: ["low", "high", "max"],
          defaultEffort: "high",
        });
        expect(model, agent).not.toHaveProperty("effortsUnknown");
        expect(model.cost, agent).toBeUndefined();
        expect(model, agent).not.toHaveProperty("referencePrices");
        expect(model.availableInterfaces?.map((item) => item.profileId), agent).toEqual(
          expect.arrayContaining([
            "moonshot-kimi-code-anthropic-messages",
            "moonshot-kimi-code-openai-completions",
            "moonshot-kimi-code-openai-responses",
          ]),
        );
      }

      const control = buildUserProvider(connection("k3.1-pro"), options);
      for (const agent of agents) {
        expect(control.models[agent]![0], agent).toMatchObject({
          id: "k3.1-pro",
          efforts: ["low", "high", "max"],
          defaultEffort: "max",
        });
      }
    },
  );
});
