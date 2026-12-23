import { describe, expect, it } from "vitest";

import { BUNDLED_CATALOG } from "../builtin.js";
import { expandedRegistryEntries } from "../modelMetadataLayers.js";
import {
  compareModelRegistryRevisions,
  findModelRegistryRoute,
  resolveModelReferencePrice,
} from "../modelRegistry.js";

const registry = BUNDLED_CATALOG.modelRegistry;

describe("model registry", () => {
  it.each([
    ["openai", "gpt-6-sol", "gpt-5.6-sol"],
    ["openai", "gpt-6-luna", "gpt-5.6-luna"],
    ["anthropic", "claude-opus-5-6", "claude-opus-5-5"],
    ["anthropic", "claude-opus-5-5", "claude-opus-5"],
  ])("orders %s/%s before its previous generation", (provider, model, previous) => {
    const current = findModelRegistryRoute(registry, provider, model)?.entry.sortOrder;
    const prior = findModelRegistryRoute(registry, provider, previous)?.entry.sortOrder;
    expect(Number.isFinite(current)).toBe(true);
    expect(current).toBeLessThan(prior!);
  });

  it.each([
    { model: "gpt-6-sol", input: 2, output: 10 },
    { model: "gpt-6-luna", input: 0.1, output: 0.5 },
  ])(
    "resolves $model launch prices across the exact 272K boundary",
    ({ model, input, output }) => {
      for (const variant of ["standard", "fast"] as const) {
        const multiplier = variant === "fast" ? 2 : 1;
        const options = { at: "2026-09-22", variant, inputTokens: 272_000 };
        expect(
          resolveModelReferencePrice(registry, "openai", model, {
            ...options,
            at: "2026-09-21",
          }),
        ).toBeUndefined();
        expect(
          resolveModelReferencePrice(
            registry,
            "openai",
            `chatgpt/${model}`,
            options,
          )?.price,
        ).toMatchObject({
          inputPerMtok: input * multiplier,
          outputPerMtok: output * multiplier,
        });
        expect(
          resolveModelReferencePrice(registry, "openai", model, {
            ...options,
            inputTokens: 272_001,
          })?.price,
        ).toMatchObject({
          inputPerMtok: input * multiplier * 2,
          outputPerMtok: output * multiplier * 1.5,
        });
        expect(
          resolveModelReferencePrice(registry, "xd", model, options),
        ).toBeUndefined();
      }
      expect(
        findModelRegistryRoute(registry, "openai", model, "codex")?.entry,
      ).toMatchObject({
        contextWindow: 1_050_000,
        supportsImageInput: true,
        perAgent: {
          codex: { contextWindow: 272_000 },
          "claude-code": { contextWindow: 272_000 },
        },
      });
    },
  );

  it("declares Claude 5.6 capabilities with 1M/128K limits and five effort levels", () => {
    for (const [modelId, name] of [
      ["claude-opus-5-6", "Opus 5.6"],
      ["claude-sonnet-5-6", "Sonnet 5.6"],
    ] as const) {
      const resolved = findModelRegistryRoute(registry, "anthropic", modelId, "claude-code");
      expect(resolved?.entry).toMatchObject({
        id: `anthropic/${modelId}`,
        name,
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "high",
        supportsImageInput: true,
        nativeApi: "anthropic-messages",
      });
      expect(resolved?.entry.supportsFastMode).toBeUndefined();
      expect(resolved?.entry.perAgent?.["claude-code"]?.supportsFastMode).toBeUndefined();
      expect(resolved?.route.defaults?.supportsFastMode).toBeUndefined();
    }
  });

  it("keeps Opus 5.5 cache prices valid across its full window", () => {
    for (const inputTokens of [1, 200_001, 900_000]) {
      for (const variant of ["standard", "fast"] as const) {
        const multiplier = variant === "fast" ? 2 : 1;
        expect(
          resolveModelReferencePrice(registry, "anthropic", "claude-opus-5-5", {
            at: "2026-09-22",
            variant,
            inputTokens,
          })?.price,
        ).toMatchObject({
          inputPerMtok: 4 * multiplier,
          outputPerMtok: 20 * multiplier,
          cacheReadPerMtok: 0.2 * multiplier,
          cacheWritePerMtok: 5 * multiplier,
          cacheWrite1hPerMtok: 8 * multiplier,
        });
      }
    }
  });

  it.each([
    { variant: "standard" as const, inputPerMtok: 10, cacheWritePerMtok: 12.5 },
    { variant: "fast" as const, inputPerMtok: 20, cacheWritePerMtok: 25 },
  ])(
    "Astra $variant prices are available on the verified UTC day",
    ({ variant, inputPerMtok, cacheWritePerMtok }) => {
      const options = {
        at: new Date("2026-09-04T00:00:00Z"),
        variant,
        inputTokens: 272_000,
      };
      expect(
        resolveModelReferencePrice(registry, "openai", "gpt-6-astra", {
          ...options,
          at: new Date("2026-09-03T23:59:59Z"),
        }),
      ).toBeUndefined();
      expect(
        resolveModelReferencePrice(registry, "openai", "gpt-6-astra", options)
          ?.price,
      ).toMatchObject({ inputPerMtok, cacheWritePerMtok });
      expect(
        resolveModelReferencePrice(registry, "openai", "gpt-6-astra", {
          ...options,
          inputTokens: 272_001,
        }),
      ).toBeUndefined();
    },
  );

  it("compares revision instants with normalized timestamps before checking content", () => {
    if (!registry) throw new Error("missing bundled registry");
    const current = { ...registry, updatedAt: "2026-08-02T02:00:00.000Z" };
    const equivalent = {
      ...registry,
      updatedAt: "2026-08-02T10:00:00.000+08:00",
    };

    expect(compareModelRegistryRevisions(equivalent, current)).toBe("same");
    expect(
      compareModelRegistryRevisions(
        { ...equivalent, models: equivalent.models.slice(1) },
        current,
      ),
    ).toBe("conflict");
    expect(
      compareModelRegistryRevisions(
        { ...registry, updatedAt: "2026-08-02T01:59:59.999Z" },
        current,
      ),
    ).toBe("older");
    expect(
      compareModelRegistryRevisions(
        { ...registry, updatedAt: "2026-08-02T02:00:00.001Z" },
        current,
      ),
    ).toBe("newer");
    expect(
      compareModelRegistryRevisions(
        { ...registry, updatedAt: "invalid" },
        current,
      ),
    ).toBe("invalid-incoming");
  });

  it("treats a nativeApiRules edit at the same updatedAt as a conflict", () => {
    if (!registry) throw new Error("missing bundled registry");
    const current = {
      ...registry,
      updatedAt: "2026-10-03T12:00:00.000Z",
      nativeApiRules: [],
    };
    const changed = {
      ...current,
      nativeApiRules: [
        {
          providerId: "xd",
          modelIdPrefix: "openai-codex/gpt-",
          nativeApi: "openai-responses" as const,
        },
      ],
    };

    expect(compareModelRegistryRevisions(changed, current)).toBe("conflict");
    expect(
      compareModelRegistryRevisions(
        { ...changed, updatedAt: "2026-10-09T06:00:00.000Z" },
        current,
      ),
    ).toBe("newer");
  });

  it("resolves exact provider/runtime routes without claiming availability", () => {
    expect(
      findModelRegistryRoute(
        registry,
        "anthropic",
        "claude-opus-5",
        "claude-code",
      ),
    ).toMatchObject({
      entry: { id: "anthropic/claude-opus-5", contextWindow: 1_000_000 },
      route: { providerId: "anthropic", modelId: "claude-opus-5" },
    });
    expect(
      findModelRegistryRoute(
        registry,
        "  anthropic  ",
        "  claude-opus-5  ",
        "claude-code",
      ),
    ).toMatchObject({
      route: { providerId: "anthropic", modelId: "claude-opus-5" },
    });
    expect(
      findModelRegistryRoute(
        registry,
        "other-provider",
        "claude-opus-5",
        "claude-code",
      ),
    ).toBeUndefined();
  });

  it("normalizes the ChatGPT bridge id and selects OpenAI long-context bands", () => {
    expect(
      findModelRegistryRoute(registry, "openai", "gpt-5.6-sol", "codex"),
    ).toMatchObject({
      entry: {
        contextWindow: 1_050_000,
        perAgent: {
          codex: { contextWindow: 272_000 },
          "claude-code": { contextWindow: 272_000 },
        },
        maxOutputTokens: 128_000,
      },
    });
    expect(
      findModelRegistryRoute(registry, "xd", "gpt-5.6-sol", "codex"),
    ).toMatchObject({
      entry: {
        id: "xd/gpt-5.6-sol",
        contextWindow: 1_050_000,
        perAgent: { codex: { contextWindow: 272_000 } },
      },
    });
    expect(
      resolveModelReferencePrice(registry, "openai", "chatgpt/gpt-5.6-sol", {
        agent: "claude-code",
        inputTokens: 272_000,
      })?.price,
    ).toMatchObject({ inputPerMtok: 4, outputPerMtok: 20 });
    expect(
      resolveModelReferencePrice(
        registry,
        "openai",
        "chatgpt/gpt-5.6-sol[1m]",
        {
          agent: "claude-code",
          inputTokens: 272_001,
        },
      )?.price,
    ).toMatchObject({ inputPerMtok: 8, outputPerMtok: 30 });
    expect(
      resolveModelReferencePrice(registry, "openai", "gpt-5.6-sol", {
        agent: "codex",
        inputTokens: 272_001,
      })?.price,
    ).toMatchObject({ inputPerMtok: 8, outputPerMtok: 30 });
    expect(
      resolveModelReferencePrice(registry, "openai", "gpt-5.4-nano", {
        agent: "codex",
      })?.price,
    ).toMatchObject({ inputPerMtok: 0.2, outputPerMtok: 1.25 });
  });

  it("selects xAI token bands and time-effective Anthropic prices", () => {
    expect(
      resolveModelReferencePrice(registry, "xai", "xai/grok-4.6", {
        inputTokens: 199_999,
      })?.price,
    ).toMatchObject({
      inputPerMtok: 2,
      outputPerMtok: 6,
      cacheReadPerMtok: 0.5,
    });
    expect(
      resolveModelReferencePrice(registry, "xai", "xai/grok-4.6", {
        inputTokens: 200_000,
      })?.price,
    ).toMatchObject({
      inputPerMtok: 4,
      outputPerMtok: 12,
      cacheReadPerMtok: 1,
    });
    expect(
      resolveModelReferencePrice(registry, "xai", "xai/grok-4.5", {
        inputTokens: 199_999,
      })?.price,
    ).toMatchObject({ inputPerMtok: 2, outputPerMtok: 6 });
    expect(
      resolveModelReferencePrice(registry, "xai", "xai/grok-4.5", {
        inputTokens: 200_000,
      })?.price,
    ).toMatchObject({ inputPerMtok: 4, outputPerMtok: 12 });
    expect(
      resolveModelReferencePrice(registry, "xai", "xai/grok-build-0.1", {
        inputTokens: 200_000,
      })?.price,
    ).toMatchObject({ inputPerMtok: 2, outputPerMtok: 4 });
    expect(
      [
        "xai/grok-4.20-multi-agent-0309",
        "xai/grok-4.20-0309-reasoning",
        "xai/grok-4.20-0309-non-reasoning",
      ].every((modelId) =>
        Boolean(findModelRegistryRoute(registry, "xai", modelId, "codex")),
      ),
    ).toBe(true);
    expect(
      resolveModelReferencePrice(registry, "anthropic", "claude-sonnet-5", {
        at: "2026-08-31",
      })?.price,
    ).toMatchObject({ inputPerMtok: 2, outputPerMtok: 10 });
    expect(
      resolveModelReferencePrice(registry, "anthropic", "claude-sonnet-5", {
        at: "2026-09-01",
      })?.price,
    ).toMatchObject({ inputPerMtok: 2, outputPerMtok: 10 });
  });

  it("resolves DeepSeek BYOK cache-hit pricing for both runtimes", () => {
    for (const [modelId, expected] of [
      [
        "deepseek-v4-pro",
        {
          inputPerMtok: 0.435,
          outputPerMtok: 0.87,
          cacheReadPerMtok: 0.003625,
        },
      ],
      [
        "deepseek-v4-flash",
        { inputPerMtok: 0.14, outputPerMtok: 0.28, cacheReadPerMtok: 0.0028 },
      ],
    ] as const) {
      expect(
        resolveModelReferencePrice(registry, "deepseek", modelId, {
          agent: "claude-code",
          at: "2026-08-05",
        })?.price,
      ).toMatchObject(expected);
      expect(
        resolveModelReferencePrice(registry, "deepseek", modelId, {
          agent: "codex",
          at: "2026-08-05",
        })?.price,
      ).toMatchObject(expected);
    }
  });

  it.each([
    ["deepseek-v4-pro", 0.435, 1.32, 3.96, 0.044],
    ["deepseek-v4-flash", 0.14, 0.44, 1.32, 0.014],
  ] as const)(
    "preserves %s direct historical prices at the peak-reference transition",
    (modelId, oldInput, inputPerMtok, outputPerMtok, cacheReadPerMtok) => {
      for (const agent of ["claude-code", "codex"] as const) {
        expect(
          resolveModelReferencePrice(registry, "deepseek", modelId, {
            agent,
            at: "2026-08-15",
          })?.price.inputPerMtok,
        ).toBe(oldInput);
        expect(
          resolveModelReferencePrice(registry, "deepseek", modelId, {
            agent,
            at: "2026-08-16",
          })?.price,
        ).toMatchObject({ inputPerMtok, outputPerMtok, cacheReadPerMtok });
      }
    },
  );

  it.each(["claude-opus-5", "claude-opus-4-8"])(
    "includes %s Fast cache prices independently of standard prices",
    (modelId) => {
      expect(
        resolveModelReferencePrice(registry, "anthropic", modelId, {
          at: "2026-09-05",
          variant: "fast",
        })?.price,
      ).toMatchObject({
        inputPerMtok: 10,
        outputPerMtok: 50,
        cacheReadPerMtok: 1,
        cacheWritePerMtok: 12.5,
        cacheWrite1hPerMtok: 20,
      });
    },
  );

  it("keeps Sol historical prices when selecting the later reduced reference rate", () => {
    for (const [at, inputPerMtok, outputPerMtok] of [
      ["2026-08-20", 5, 30],
      ["2026-08-21", 4, 20],
    ] as const) {
      expect(
        resolveModelReferencePrice(registry, "openai", "gpt-5.6-sol", {
          at,
          inputTokens: 272_000,
        })?.price,
      ).toMatchObject({ inputPerMtok, outputPerMtok });
    }
  });

  it("normalizes historical Claude aliases before resolving date-effective prices", () => {
    expect(
      resolveModelReferencePrice(registry, "anthropic", "sonnet", {
        agent: "claude-code",
        at: "2026-03-01",
      }),
    ).toMatchObject({
      route: { modelId: "claude-sonnet-4-6" },
      price: { inputPerMtok: 3, outputPerMtok: 15 },
    });
    expect(
      resolveModelReferencePrice(
        registry,
        "anthropic",
        "claude-sonnet-4-6-20260701",
        { agent: "claude-code", at: "2026-08-01" },
      ),
    ).toMatchObject({
      route: { modelId: "claude-sonnet-4-6" },
      price: { inputPerMtok: 3, outputPerMtok: 15 },
    });
  });
});

it.each([
  { variant: "standard" as const, input: 20, output: 75, read: 2, write: 25 },
  { variant: "fast" as const, input: 40, output: 150, read: 4, write: 50 },
])(
  "uses verified Astra $variant long-input rates from September 7",
  ({ variant, input, output, read, write }) => {
    const options = { variant, at: new Date("2026-09-07T00:00:00Z") };
    expect(
      resolveModelReferencePrice(registry, "openai", "gpt-6-astra", {
        ...options,
        inputTokens: 272_000,
      })?.price,
    ).toMatchObject({ inputPerMtok: input / 2, outputPerMtok: output / 1.5 });
    expect(
      resolveModelReferencePrice(registry, "openai", "gpt-6-astra", {
        ...options,
        inputTokens: 272_001,
      })?.price,
    ).toMatchObject({
      inputPerMtok: input,
      outputPerMtok: output,
      cacheReadPerMtok: read,
      cacheWritePerMtok: write,
    });
  },
);

it("records the GA DeepSeek V4 Pro tiers without changing its daily default", () => {
  expect(
    expandedRegistryEntries(registry!).find(
      (m) => m.id === "deepseek/deepseek-v4-pro",
    ),
  ).toMatchObject({ efforts: ["low", "high", "max"], defaultEffort: "high" });
});
