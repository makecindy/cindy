import {
  expandedRegistryEntries,
  findBaseModel,
  mergeDiscoveredRuntimeModels,
  referencePricesForRoute,
  resolveModelMetadata,
} from "../modelMetadataLayers.js";
import { parseModelRegistry } from "../modelAccessValidator.js";
import { parseModelsListResponse } from "../modelDiscovery.js";
import { buildUserProvider } from "../user-provider.js";
import {
  isAgentSelectableModel,
  isChatEligible,
  isModelSelectableForNewRoute,
} from "../classification.js";
import { describe, expect, it } from "vitest";

import modelRegistryJson from "../../catalog/model-registry.json" with { type: "json" };
import type {
  ModelAgent,
  ModelRegistry,
  ModelRegistryEntry,
  ModelRegistryRoute,
  ModelReferencePrice,
} from "../modelAccessBean.js";

const rawRegistry = modelRegistryJson as unknown as ModelRegistry;
const registry = {
  ...rawRegistry,
  models: expandedRegistryEntries(rawRegistry),
};

function effectiveWindow(
  entry: ModelRegistryEntry,
  agent: ModelAgent,
): number | undefined {
  return entry.perAgent?.[agent]?.contextWindow ?? entry.contextWindow;
}

function bandGroups(
  entry: ModelRegistryEntry,
  route: ModelRegistryRoute,
): ModelReferencePrice[][] {
  const groups = new Map<string, ModelReferencePrice[]>();
  for (const price of referencePricesForRoute(rawRegistry, entry, route) ??
    []) {
    const key = `${price.currency}|${price.variant}|${price.effectiveFrom}`;
    const group = groups.get(key);
    if (group) group.push(price);
    else groups.set(key, [price]);
  }
  return Array.from(groups.values()).map((group) =>
    group
      .slice()
      .sort((a, b) => (a.minInputTokens ?? 0) - (b.minInputTokens ?? 0)),
  );
}

describe("model registry data consistency", () => {
  it("declares google/gemini-nano-banana-3 image_generation defaults for Google Gemini API discovery (#18002)", () => {
    expect(parseModelRegistry(rawRegistry)).toMatchObject({ ok: true });
    for (const identity of ["google/gemini-nano-banana-3", "gemini-nano-banana-3"]) {
      expect(findBaseModel(rawRegistry, identity), identity).toMatchObject({
        id: "google/gemini-nano-banana-3",
        aliases: ["gemini-nano-banana-3"],
        defaults: {
          mode: "image_generation",
          modalities: {
            input: ["text", "image"],
            output: ["image"],
          },
          name: "Gemini Nano Banana 3",
          group: "google",
        },
      });
      expect(
        resolveModelMetadata(rawRegistry, "google-gemini-custom", identity),
        identity,
      ).toMatchObject({
        mode: "image_generation",
        modalities: {
          input: ["text", "image"],
          output: ["image"],
        },
        name: "Gemini Nano Banana 3",
        group: "google",
      });
    }

    const discovered = mergeDiscoveredRuntimeModels(
      [],
      parseModelsListResponse(
        {
          models: [
            {
              name: "models/gemini-nano-banana-3",
              displayName: "Nano Banana 3",
              inputTokenLimit: 131072,
              outputTokenLimit: 32768,
              supportedGenerationMethods: ["generateContent", "countTokens"],
            },
          ],
        },
        "https://generativelanguage.googleapis.com/v1beta/models",
      )!,
    );
    const provider = buildUserProvider(
      {
        id: "google-gemini-custom",
        name: "Google Gemini API",
        auth: { method: "apiKey" },
        runtimes: {
          pi: {
            baseUrl: "https://generativelanguage.googleapis.com/v1beta",
            wireProtocol: "google-generative-ai",
            catalogPresetId: "google-gemini-api",
            models: discovered,
          },
        },
      },
      { modelRegistry: rawRegistry },
    );
    const model = provider.models.pi?.find((item) => item.id === "gemini-nano-banana-3");
    expect(model).toMatchObject({
      id: "gemini-nano-banana-3",
      mode: "image_generation",
      modalities: {
        input: ["text", "image"],
        output: ["image"],
      },
    });
    expect(provider.imageModels).toEqual([
      expect.objectContaining({
        id: "gemini-nano-banana-3",
        mode: "image_generation",
        modalities: {
          input: ["text", "image"],
          output: ["image"],
        },
      }),
    ]);
    expect(isChatEligible(model!)).toBe(false);
    expect(isAgentSelectableModel(model!, { userProvider: true })).toBe(false);
    expect(isModelSelectableForNewRoute(model!, { userProvider: true })).toBe(false);

    const overridden = buildUserProvider(
      {
        id: "google-gemini-override",
        name: "Google Gemini Override",
        auth: { method: "apiKey" },
        runtimes: {
          pi: {
            baseUrl: "https://generativelanguage.googleapis.com/v1beta",
            wireProtocol: "google-generative-ai",
            catalogPresetId: "google-gemini-api",
            models: [
              {
                ...discovered[0]!,
                mode: "chat",
                modalities: { input: ["text"], output: ["text"] },
              },
            ],
          },
        },
      },
      { modelRegistry: rawRegistry },
    );
    const overriddenModel = overridden.models.pi![0]!;
    expect(overriddenModel).toMatchObject({
      id: "gemini-nano-banana-3",
      mode: "chat",
      modalities: { input: ["text"], output: ["text"] },
    });
    expect(overridden.imageModels).toBeUndefined();
    expect(isChatEligible(overriddenModel)).toBe(true);
  });

  it("keeps the Hy4 family on its only supported thinking effort", () => {
    for (const id of ["tencent/hy4", "tencent/hy4-flash", "tencent/hy4-preview"]) {
      expect(resolveModelMetadata(rawRegistry, "xd", id), id).toMatchObject({
        efforts: ["high"], defaultEffort: "high",
      });
    }
    expect(resolveModelMetadata(rawRegistry, "new-supplier", "tencent/hy4")).toMatchObject({
      efforts: ["high"], defaultEffort: "high",
    });
  });

  it("uses high for both the XD GLM route and public native tiers", () => {
    expect(
      resolveModelMetadata(rawRegistry, "new-supplier", "glm-5.3-flash"),
    ).toMatchObject({ efforts: ["low", "high", "max"], defaultEffort: "high" });
    expect(
      resolveModelMetadata(rawRegistry, "xd", "z-ai/glm-5.3-flash", {
        efforts: ["low", "medium", "high", "max"],
      }),
    ).toMatchObject({ defaultEffort: "high" });
    expect(
      resolveModelMetadata(rawRegistry, "xd", "z-ai/glm-5.3-flash", {
        efforts: [],
      }),
    ).toMatchObject({ efforts: [], defaultEffort: null });
  });

  it("window / output declarations are positive and mutually sane", () => {
    for (const entry of registry.models) {
      if (entry.contextWindow !== undefined) {
        expect(
          entry.contextWindow,
          `${entry.id} contextWindow`,
        ).toBeGreaterThan(0);
      }
      if (entry.maxOutputTokens !== undefined) {
        expect(
          entry.maxOutputTokens,
          `${entry.id} maxOutputTokens`,
        ).toBeGreaterThan(0);
      }
      if (
        entry.contextWindow !== undefined &&
        entry.maxOutputTokens !== undefined
      ) {
        expect(
          entry.maxOutputTokens,
          `${entry.id}: maxOutputTokens exceeds contextWindow`,
        ).toBeLessThanOrEqual(entry.contextWindow);
      }
      for (const [agent, override] of Object.entries(entry.perAgent ?? {})) {
        if (override?.contextWindow === undefined) continue;
        expect(
          override.contextWindow,
          `${entry.id} perAgent.${agent}.contextWindow`,
        ).toBeGreaterThan(0);
        if (entry.maxOutputTokens !== undefined) {
          expect(
            entry.maxOutputTokens,
            `${entry.id}: maxOutputTokens exceeds perAgent.${agent}.contextWindow`,
          ).toBeLessThanOrEqual(override.contextWindow);
        }
      }
    }
  });

  it("price bands tile the input axis without gaps or overlaps", () => {
    for (const entry of registry.models) {
      for (const route of entry.routes) {
        for (const group of bandGroups(entry, route)) {
          const label = `${entry.id} @ ${route.providerId}`;
          expect(
            group[0]!.minInputTokens ?? 0,
            `${label}: first band must start at 0`,
          ).toBe(0);
          for (let i = 1; i < group.length; i += 1) {
            const prev = group[i - 1]!;
            const cur = group[i]!;
            expect(
              prev.maxInputTokens,
              `${label}: band boundary gap/overlap at ${cur.minInputTokens}`,
            ).toBe(cur.minInputTokens);
          }
        }
      }
    }
  });

  it("tier boundaries fit declared windows except documented API reference bands", () => {
    const subscriptionApiReferences = new Set([
      "openai/gpt-6.3-astra",
      "openai/gpt-6.2-sol",
      "openai/gpt-6.2-astra",
      "openai/gpt-6.1-sol",
      "openai/gpt-6.1-terra",
      "openai/gpt-6-astra",
      "openai/gpt-6-sol",
      "openai/gpt-6-luna",
      "openai/gpt-5.6-sol",
      "openai/gpt-5.6-terra",
      "openai/gpt-5.6-luna",
      "openai/gpt-5.5",
      "openai/gpt-5.4",
    ]);
    for (const entry of registry.models) {
      for (const route of entry.routes) {
        for (const group of bandGroups(entry, route)) {
          for (const band of group) {
            const lo = band.minInputTokens ?? 0;
            if (lo === 0) continue;
            if (
              subscriptionApiReferences.has(entry.id) &&
              route.providerId === "openai"
            ) {
              expect(lo, entry.id).toBe(272_001);
              for (const agent of route.agents) {
                expect(
                  effectiveWindow(entry, agent),
                  `${entry.id}/${agent}`,
                ).toBe(
                  ["openai/gpt-6.2-sol", "openai/gpt-6.1-sol"].includes(entry.id)
                    ? 500_000
                    : 272_000,
                );
              }
              continue;
            }
            const reachable = route.agents.some((agent) => {
              const window = effectiveWindow(entry, agent);
              return window === undefined || window > lo;
            });
            expect(
              reachable,
              `${entry.id} @ ${route.providerId}: band starting at ${lo} is unreachable for every agent window`,
            ).toBe(true);
          }
        }
      }
    }
  });

  it("declared windows never extend past the priced input range", () => {
    for (const entry of registry.models) {
      for (const route of entry.routes) {
        for (const group of bandGroups(entry, route)) {
          const top = group[group.length - 1]!;
          if (top.maxInputTokens === undefined) continue;
          if (
            entry.id === "openai/gpt-5.6-cyber" &&
            route.providerId === "openai"
          ) {
            expect(group).toHaveLength(1);
            expect(top.maxInputTokens).toBe(272_001);
            continue;
          }
          if (entry.id === "minimax/minimax-m3" && route.providerId === "minimax-global") {
            expect(group).toHaveLength(1);
            expect(top).toMatchObject({ currency: "USD", variant: "standard", maxInputTokens: 512_001, inputPerMtok: 0.3 });
            continue;
          }
          for (const agent of route.agents) {
            const window = effectiveWindow(entry, agent);
            if (window === undefined) continue;
            expect(
              window,
              `${entry.id} @ ${route.providerId} (${agent}): window ${window} exceeds priced range ${top.maxInputTokens}`,
            ).toBeLessThanOrEqual(top.maxInputTokens);
          }
        }
      }
    }
  });
});
