import { describe, expect, it } from "vitest";
import {
  resolveModelMetadata,
  expandedRegistryEntries,
  applyModelMetadata,
  catalogModelMetadata,
  mergeModelMetadata,
  pickModelMetadata,
  validModelMetadata,
} from "../modelMetadataLayers.js";
import type { CatalogModel } from '../types.js';
import { parseModelRegistry } from "../modelAccessValidator.js";
import type { ModelRegistry } from "../modelAccessBean.js";

const registry: ModelRegistry = {
  schemaVersion: 4,
  updatedAt: "2026-09-08T06:00:00.000Z",
  baseModels: [
    {
      id: "vendor/model",
      aliases: ["model"],
      defaults: {
        name: "Model",
        contextWindow: 100,
        maxOutputTokens: 10,
        efforts: ["low", "high"],
        defaultEffort: "low",
        supportsFastMode: true,
      },
    },
  ],
  models: [
    {
      id: "saved-model-id",
      name: "Model",
      modelRef: "vendor/model",
      routes: [
        {
          providerId: "supplier",
          modelId: "model",
          agents: ["codex"],
          defaults: { contextWindow: 200 },
          forceOverrides: { maxOutputTokens: 20 },
          overrideReason: "Supplier output limit is incorrectly reported",
        },
      ],
    },
  ],
};

it('keeps inherited capacity unverified through resolution and repeated catalog projection', () => {
  const r: ModelRegistry = { schemaVersion: 4, updatedAt: registry.updatedAt, models: [],
    baseModels: [{ id: 'private-6', aliases: [], defaults: { contextWindow: 64000 } }] };
  const model: CatalogModel = { id: 'private-7', name: 'New', contextWindow: 200000,
    contextWindowVerified: true, efforts: [], defaultEffort: null };
  const metadata = resolveModelMetadata(r, 'supplier', model.id);
  const inherited = applyModelMetadata(model, metadata);
  expect(inherited).toMatchObject({ contextWindow: 64000, contextWindowVerified: false });
  expect(JSON.parse(JSON.stringify(metadata))).toEqual(pickModelMetadata(metadata));
  const live = catalogModelMetadata(inherited);
  expect(applyModelMetadata(inherited, resolveModelMetadata(r, 'supplier', model.id, live)))
    .toMatchObject({ contextWindow: 64000, contextWindowVerified: false });
  for (const [reported, user] of [[{ contextWindow: 64000 }, undefined], [live, { contextWindow: 64000 }]] as const) {
    expect(applyModelMetadata(inherited, resolveModelMetadata(r, 'supplier', model.id, reported, user)))
      .toMatchObject({ contextWindow: 64000, contextWindowVerified: true });
  }
  r.models = [{ id: 'new-model', name: 'New', routes: [{ providerId: 'supplier', modelId: model.id,
    agents: ['codex'], forceOverrides: { contextWindow: 32000 }, overrideReason: 'Verified capacity' }] }];
  expect(applyModelMetadata(inherited, resolveModelMetadata(r, 'supplier', model.id, live)))
    .toMatchObject({ contextWindow: 32000, contextWindowVerified: true });
});

it('drops an inherited maximum below the current model working window through repeated projection', () => {
  const r: ModelRegistry = { schemaVersion: 4, updatedAt: registry.updatedAt, models: [],
    baseModels: [{ id: 'private-6', aliases: [], defaults: { contextWindow: 128000, contextWindowMax: 128000 } }] };
  const base: CatalogModel = { id: 'private-7', name: 'New', contextWindow: 200000, contextWindowMax: 128000,
    efforts: [], defaultEffort: null };
  const resolved = resolveModelMetadata(r, 'supplier', base.id, { contextWindow: 256000 });
  expect(resolved.contextWindow).toBe(256000);
  expect(resolved.contextWindowMax).toBeUndefined();
  const projected = applyModelMetadata(base, resolved);
  expect(projected).toMatchObject({ contextWindow: 256000, contextWindowVerified: true });
  const again = applyModelMetadata(projected, resolveModelMetadata(r, 'supplier', base.id, catalogModelMetadata(projected)));
  expect(again.contextWindowMax).toBeUndefined();
  expect(again.contextWindow).toBe(256000);
});

it("honors entry names below route, live, force and user names", () => {
  const r = structuredClone(registry);
  r.models[0].name = "Entry";
  const route = r.models[0].routes[0];
  expect(expandedRegistryEntries(r)[0].name).toBe("Entry");
  expect(
    resolveModelMetadata(
      r,
      "supplier",
      "model",
      undefined,
      undefined,
      undefined,
      { name: "Provider default" },
    ).name,
  ).toBe("Entry");
  expect(resolveModelMetadata(r, "unknown", "model").name).toBe("Model");
  route.defaults = { name: "Route" };
  expect(expandedRegistryEntries(r)[0].name).toBe("Route");
  expect(
    resolveModelMetadata(r, "supplier", "model", { name: "Live" }).name,
  ).toBe("Live");
  route.forceOverrides = { name: "Force" };
  expect(
    resolveModelMetadata(r, "supplier", "model", { name: "Live" }).name,
  ).toBe("Force");
  expect(
    resolveModelMetadata(
      r,
      "supplier",
      "model",
      { name: "Live" },
      { name: "User" },
    ).name,
  ).toBe("User");
});

it("requires public effort defaults to stand alone even without registry routes", () => {
  const r = structuredClone(registry);
  r.models = [];
  const defaults = r.baseModels![0].defaults;
  defaults.efforts = ["low"];
  defaults.defaultEffort = "high";
  expect(parseModelRegistry(r).ok).toBe(false);
  defaults.defaultEffort = "low";
  expect(parseModelRegistry(r).ok).toBe(true);
  defaults.efforts = [];
  expect(parseModelRegistry(r).ok).toBe(false);
  defaults.defaultEffort = null;
  expect(parseModelRegistry(r).ok).toBe(true);
  delete defaults.defaultEffort;
  expect(parseModelRegistry(r).ok).toBe(true);
});
describe("model metadata precedence", () => {
  it("keeps one model default across Harness recommendations and adapts only to real capabilities", () => {
    const r = structuredClone(registry);
    r.models[0].routes[0].agents = ["claude-code", "codex"];
    for (const agent of ["claude-code", "codex", "pi"]) {
      expect(resolveModelMetadata(r, "supplier", "model", {
        efforts: ["low", "high"], defaultEffort: "high",
      }, undefined, agent)).toMatchObject({ efforts: ["low", "high"], defaultEffort: "low" });
      expect(resolveModelMetadata(r, "supplier", "model", {
        efforts: ["high"], defaultEffort: "high",
      }, undefined, agent).defaultEffort).toBe("high");
    }
    r.models[0].perAgent = { codex: { defaultEffort: "high" } };
    expect(resolveModelMetadata(r, "supplier", "model", undefined, undefined, "codex").defaultEffort)
      .toBe("high");
    expect(resolveModelMetadata(r, "supplier", "model", undefined, undefined, "pi").defaultEffort)
      .toBe("low");
    expect(resolveModelMetadata(r, "supplier", "model", undefined, { defaultEffort: "low" }, "codex").defaultEffort)
      .toBe("low");
    expect(resolveModelMetadata(undefined, "supplier", "unknown", { defaultEffort: "high" }).defaultEffort)
      .toBe("high");
  });

  it("inherits per field and lets supplier data beat defaults, explicit force beat supplier and user beat force", () => {
    expect(parseModelRegistry(registry).ok).toBe(true);
    expect(resolveModelMetadata(registry, "supplier", "model")).toMatchObject({
      name: "Model",
      contextWindow: 200,
      maxOutputTokens: 20,
    });
    expect(
      resolveModelMetadata(registry, "supplier", "model", {
        contextWindow: 300,
        maxOutputTokens: 30,
        supportsFastMode: false,
      }),
    ).toMatchObject({
      contextWindow: 300,
      maxOutputTokens: 20,
      supportsFastMode: false,
    });
    expect(
      resolveModelMetadata(
        registry,
        "supplier",
        "model",
        { contextWindow: 300 },
        { maxOutputTokens: 40 },
      ),
    ).toMatchObject({ contextWindow: 300, maxOutputTokens: 40 });
  });
  it("uses only public defaults for an unknown supplier, never another supplier force", () => {
    expect(
      resolveModelMetadata(registry, "new-supplier", "model"),
    ).toMatchObject({
      contextWindow: 100,
      maxOutputTokens: 10,
    });
    expect(
      resolveModelMetadata(registry, "new-supplier", "similar-model"),
    ).toEqual({});
  });
  it("preserves explicit empty effort lists, null defaults and false flags", () => {
    expect(
      resolveModelMetadata(registry, "supplier", "model", {
        efforts: [],
        supportsFastMode: false,
      }),
    ).toMatchObject({
      efforts: [],
      defaultEffort: null,
      supportsFastMode: false,
    });
    expect(
      resolveModelMetadata(registry, "supplier", "model", undefined, {
        defaultEffort: null,
      }).defaultEffort,
    ).toBeNull();
  });
  it("keeps the saved entry and upstream identifiers when expanding public defaults", () => {
    expect(expandedRegistryEntries(registry)[0]).toMatchObject({
      id: "saved-model-id",
      contextWindow: 200,
      routes: [{ modelId: "model", providerId: "supplier" }],
    });
  });
  it.each([
    (r: ModelRegistry) => {
      r.baseModels!.push({ ...r.baseModels![0], id: "other" });
    },
    (r: ModelRegistry) => {
      r.models[0].modelRef = "missing";
    },
    (r: ModelRegistry) => {
      delete r.models[0].routes[0].overrideReason;
    },
    (r: ModelRegistry) => {
      r.models[0].routes[0].forceOverrides = { contextWindow: -1 };
    },
    (r: ModelRegistry) => {
      r.schemaVersion = 3;
    },
  ])(
    "rejects ambiguous identities, invalid overrides and unsupported versions",
    (mutate) => {
      const bad = structuredClone(registry);
      mutate(bad);
      expect(parseModelRegistry(bad).ok).toBe(false);
    },
  );
});

describe("routing-only V4 layers", () => {
  it("honors route layers without public models and clears legacy per-agent defaults", () => {
    const r: ModelRegistry = {
      schemaVersion: 4,
      updatedAt: registry.updatedAt,
      models: [
        {
          id: "existing",
          name: "Existing",
          contextWindow: 100,
          efforts: ["low", "high"],
          defaultEffort: "low",
          perAgent: { codex: { defaultEffort: "high" } },
          routes: [
            {
              providerId: "one",
              modelId: "existing",
              agents: ["codex"],
              defaults: { contextWindow: 200 },
              forceOverrides: { defaultEffort: null },
              overrideReason: "Clear incorrect default",
            },
          ],
        },
      ],
    };
    expect(parseModelRegistry(r).ok).toBe(true);
    expect(resolveModelMetadata(r, "one", "existing")).toMatchObject({
      contextWindow: 200,
      defaultEffort: null,
    });
    expect(
      expandedRegistryEntries(r)[0].perAgent?.codex?.defaultEffort,
    ).toBeUndefined();
    expect(expandedRegistryEntries(r)[0].contextWindow).toBe(200);
  });
});

it("validates force corrections after per-agent defaults", () => {
  const r = structuredClone(registry);
  r.models[0].efforts = ["high"];
  r.models[0].defaultEffort = "high";
  r.models[0].perAgent = { codex: { defaultEffort: "high" } };
  r.models[0].routes[0].forceOverrides = {
    efforts: ["low"],
    defaultEffort: "low",
  };
  expect(parseModelRegistry(r).ok).toBe(true);
  expect(expandedRegistryEntries(r)[0].perAgent?.codex).toMatchObject({
    efforts: ["low"],
    defaultEffort: "low",
  });
});

it("groups equal effective route metadata regardless of layer key insertion order", () => {
  const r: ModelRegistry = {
    schemaVersion: 4,
    updatedAt: registry.updatedAt,
    models: [
      {
        id: "stable",
        name: "Stable",
        routes: [
          {
            providerId: "one",
            modelId: "model",
            agents: ["codex"],
            defaults: { contextWindow: 200, supportsFastMode: false },
            forceOverrides: { maxOutputTokens: 20 },
            overrideReason: "Verified limit",
          },
          {
            providerId: "two",
            modelId: "model",
            agents: ["codex"],
            defaults: { maxOutputTokens: 20, supportsFastMode: false },
            forceOverrides: { contextWindow: 200 },
            overrideReason: "Verified window",
          },
        ],
      },
    ],
  };
  const before = structuredClone(r);
  expect(parseModelRegistry(r).ok).toBe(true);
  const projected = expandedRegistryEntries(r);
  expect(projected).toHaveLength(1);
  expect(projected[0].id).toBe("stable");
  expect(projected[0].routes.map((route) => route.providerId)).toEqual([
    "one",
    "two",
  ]);
  expect(r).toEqual(before);
  r.models[0].routes[1].forceOverrides!.contextWindow = 300;
  expect(expandedRegistryEntries(r)).toHaveLength(2);
});

it.each(["entry", "runtime"] as const)(
  "accepts V4 null clears at the %s layer and keeps legacy wire valid",
  (layer) => {
    const r = structuredClone(registry);
    r.models[0].routes[0].agents = ["codex", "claude-code"];
    if (layer === "entry") r.models[0].defaultEffort = null;
    else
      r.models[0].perAgent = {
        codex: { efforts: ["high"], defaultEffort: null },
      };
    expect(parseModelRegistry(r).ok).toBe(true);
    expect(
      resolveModelMetadata(
        r,
        "supplier",
        "model",
        undefined,
        undefined,
        "codex",
      ).defaultEffort,
    ).toBeNull();
    const projected = expandedRegistryEntries(r);
    expect(projected[0].defaultEffort).toBeUndefined();
    expect(projected[0].perAgent?.codex?.defaultEffort).toBeUndefined();
    if (layer === "runtime")
      expect(projected[0].perAgent?.["claude-code"]?.defaultEffort).toBe("low");
    for (const schemaVersion of [1, 2, 3] as const) {
      const legacy = structuredClone(r);
      legacy.schemaVersion = schemaVersion;
      delete legacy.baseModels;
      delete legacy.models[0].modelRef;
      delete legacy.models[0].routes[0].defaults;
      delete legacy.models[0].routes[0].forceOverrides;
      delete legacy.models[0].routes[0].overrideReason;
      expect(parseModelRegistry(legacy).ok).toBe(false);
      legacy.models = structuredClone(projected);
      for (const entry of legacy.models) {
        delete entry.modelRef;
        for (const route of entry.routes) {
          delete route.defaults;
          delete route.forceOverrides;
          delete route.overrideReason;
        }
      }
      expect(parseModelRegistry(legacy).ok).toBe(true);
    }
  },
);

it("keeps local packaging names outside supplier public identity fallback", () => {
  const r = structuredClone(registry);
  r.localModels = {
    version: 1,
    featuredIds: [],
    models: [
      {
        id: "local-model",
        name: "Local",
        modelRef: "vendor/model",
        aliases: [],
        variants: [
          {
            libraryName: "model:local",
            sizeBytes: 1024 ** 3,
            minUnifiedMemoryGb: 4,
          },
        ],
      },
    ],
  };
  expect(parseModelRegistry(r).ok).toBe(true);
  expect(resolveModelMetadata(r, "unknown", "model:local")).toEqual({});
  expect(resolveModelMetadata(r, "unknown", "vendor/model").name).toBe("Model");
  expect(resolveModelMetadata(r, "unknown", "model").name).toBe("Model");
  expect(
    resolveModelMetadata(r, "unknown", r.localModels.models[0].modelRef!).name,
  ).toBe("Model");
  r.baseModels![0].aliases.push("model:local");
  expect(resolveModelMetadata(r, "unknown", "model:local").name).toBe("Model");
});

it.each([true, false])(
  "accepts V4 entry image capability %s and strips it from legacy entries",
  (image) => {
    const r = structuredClone(registry);
    r.models[0].supportsImageInput = image;
    expect(parseModelRegistry(r).ok).toBe(true);
    expect(
      resolveModelMetadata(r, "supplier", "model").supportsImageInput,
    ).toBe(image);
    expect(
      resolveModelMetadata(r, "supplier", "model", {
        supportsImageInput: !image,
      }).supportsImageInput,
    ).toBe(!image);
    r.models[0].routes[0].forceOverrides!.supportsImageInput = image;
    expect(
      resolveModelMetadata(r, "supplier", "model", {
        supportsImageInput: !image,
      }).supportsImageInput,
    ).toBe(image);
    const expanded = expandedRegistryEntries(r);
    expect(expanded[0]).not.toHaveProperty("supportsImageInput");
    const invalid = structuredClone(r) as unknown as {
      models: Record<string, unknown>[];
    };
    invalid.models[0].supportsImageInput = "true";
    expect(parseModelRegistry(invalid).ok).toBe(false);
    for (const schemaVersion of [1, 2, 3] as const) {
      const legacy = {
        schemaVersion,
        updatedAt: r.updatedAt,
        models: expanded.map((entry) => {
          const { modelRef, ...rest } = entry;
          return {
            ...rest,
            routes: entry.routes.map((route) => ({
              providerId: route.providerId,
              modelId: route.modelId,
              agents: route.agents,
            })),
          };
        }),
      };
      expect(parseModelRegistry(legacy).ok).toBe(true);
      expect(
        parseModelRegistry({
          ...legacy,
          models: legacy.models.map((entry) => ({
            ...entry,
            supportsImageInput: image,
          })),
        }).ok,
      ).toBe(false);
    }
  },
);

it.each([true, false])(
  "accepts V4 entry audio capability %s, syncs modalities, and strips it from legacy entries",
  (audio) => {
    const r = structuredClone(registry);
    r.models[0].supportsAudioInput = audio;
    expect(parseModelRegistry(r).ok).toBe(true);
    expect(
      resolveModelMetadata(r, "supplier", "model").supportsAudioInput,
    ).toBe(audio);
    expect(
      resolveModelMetadata(r, "supplier", "model", {
        supportsAudioInput: !audio,
      }).supportsAudioInput,
    ).toBe(!audio);
    r.models[0].routes[0].forceOverrides!.supportsAudioInput = audio;
    expect(
      resolveModelMetadata(r, "supplier", "model", {
        supportsAudioInput: !audio,
      }).supportsAudioInput,
    ).toBe(audio);
    const synced = mergeModelMetadata(
      { modalities: { input: ["text", "image"], output: ["text"] } },
      { supportsAudioInput: audio },
    );
    expect(synced.modalities?.input.includes("audio")).toBe(audio);
    const expanded = expandedRegistryEntries(r);
    expect(expanded[0]).not.toHaveProperty("supportsAudioInput");
    const invalid = structuredClone(r) as unknown as {
      models: Record<string, unknown>[];
    };
    invalid.models[0].supportsAudioInput = "true";
    expect(parseModelRegistry(invalid).ok).toBe(false);
  },
);

describe("mergeModelMetadata bidirectional modality sync", () => {
  it("syncs supportsAudioInput and supportsImageInput when a higher layer sets modalities without the boolean flags", () => {
    const dropped = mergeModelMetadata(
      { supportsAudioInput: true, supportsImageInput: true },
      { modalities: { input: ["text"], output: ["text"] } },
    );
    expect(dropped.supportsAudioInput).toBe(false);
    expect(dropped.supportsImageInput).toBe(false);

    const enabled = mergeModelMetadata(
      { supportsAudioInput: false, supportsImageInput: false },
      { modalities: { input: ["text", "audio", "image"], output: ["text"] } },
    );
    expect(enabled.supportsAudioInput).toBe(true);
    expect(enabled.supportsImageInput).toBe(true);
  });

  it("stays associative when an intermediate layer omits modalities and a later layer overrides them", () => {
    const a = { supportsAudioInput: true, supportsImageInput: true };
    const b = { contextWindow: 8192 };
    const c = { modalities: { input: ["text"] as ("text" | "audio" | "image")[], output: ["text"] as "text"[] } };

    expect(mergeModelMetadata(mergeModelMetadata(a, b), c)).toEqual(
      mergeModelMetadata(a, mergeModelMetadata(b, c)),
    );
    expect(mergeModelMetadata(a, b, c)).toEqual({
      supportsAudioInput: false,
      supportsImageInput: false,
      contextWindow: 8192,
      modalities: { input: ["text"], output: ["text"] },
    });
  });

  it("does not synthesize boolean flags when no layer ever specified them", () => {
    const merged = mergeModelMetadata({ modalities: { input: ["text", "audio"], output: ["text"] } });
    expect(merged).not.toHaveProperty("supportsAudioInput");
    expect(merged).not.toHaveProperty("supportsImageInput");
  });
});

it('reads inherited and non-enumerable fields but validates only enumerable own entries', () => {
  const input = Object.create({ name: 'Inherited' });
  Object.defineProperty(input, 'contextWindow', { value: 1234 });
  input.group = undefined;
  input.maxOutputTokens = -1;
  expect(validModelMetadata(input)).toBe(false);
  expect(pickModelMetadata(input)).toEqual({ name: 'Inherited', contextWindow: 1234 });
  expect(mergeModelMetadata(undefined, input, undefined)).toEqual(pickModelMetadata(input));
  expect(validModelMetadata({ unexpected: true })).toBe(false);
});

it('projects a single route without serializing an unused grouping key', () => {
  let calls = 0;
  const entry = { ...registry.models[0], toJSON() { calls += 1; return {}; } };
  expect(expandedRegistryEntries({ ...registry, models: [entry] })[0].routes).toEqual(entry.routes);
  expect(calls).toBe(0);
});
