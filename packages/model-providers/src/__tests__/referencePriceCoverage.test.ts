import { describe, expect, it } from "vitest";
import { BUNDLED_CATALOG } from "../builtin.js";
import {
  resolveBaseModelReferencePrice,
  resolveModelReferencePrice,
} from "../modelRegistry.js";

const registry = BUNDLED_CATALOG.modelRegistry;
const at = "2026-09-23";

describe("November 12 merged catalog prices", () => {
  const options = { at: "2026-11-12", officialOnly: true };
  it.each([
    ["minimax-global", 512000, "USD", 0.3, 1.2, 0.06],
    ["minimax-cn", 512000, "CNY", 2.1, 8.4, 0.42],
    ["minimax-cn", 512001, "CNY", 4.2, 16.8, 0.84],
  ] as const)("resolves %s at %i tokens in its own market", (provider, inputTokens, currency, input, output, read) => {
    const price = resolveModelReferencePrice(registry, provider, "MiniMax-M3", { ...options, inputTokens })?.price;
    expect(price).toMatchObject({ currency, variant: "standard", inputPerMtok: input, outputPerMtok: output, cacheReadPerMtok: read });
    expect(price?.cacheWritePerMtok).toBeUndefined();
    expect(price?.cacheWrite1hPerMtok).toBeUndefined();
    expect(resolveModelReferencePrice(registry, provider, "MiniMax-M3", { ...options, inputTokens, currency: currency === "USD" ? "CNY" : "USD" })).toBeUndefined();
    expect(resolveModelReferencePrice(registry, provider, "MiniMax-M3", { ...options, inputTokens, at: "2026-11-11" })).toBeUndefined();
  });
  it("keeps unpublished bands and variants unknown", () => {
    expect(resolveModelReferencePrice(registry, "minimax-global", "MiniMax-M3", { ...options, inputTokens: 512001 })).toBeUndefined();
    expect(resolveModelReferencePrice(registry, "minimax-cn", "MiniMax-M3", { ...options, variant: "fast" })).toBeUndefined();
    expect(resolveBaseModelReferencePrice(registry, "MiniMax-M3", options)).toBeUndefined();
    for (const [model, inputTokens] of [["gpt-6.1-terra", 272001], ["muse-ember-1.0", 200001]] as const) {
      expect(resolveBaseModelReferencePrice(registry, model, { ...options, inputTokens })).toBeUndefined();
    }
    expect(resolveBaseModelReferencePrice(registry, "gemini-3.1-pro-preview", { ...options, inputTokens: 200001 })?.price).toMatchObject({
      currency: "USD", variant: "standard", inputPerMtok: 4, outputPerMtok: 18, cacheReadPerMtok: 0.4,
    });
    expect(resolveBaseModelReferencePrice(registry, "gemini-4-carbon", { ...options, at: "2026-12-01" })?.price).toMatchObject({
      currency: "USD", variant: "standard", inputPerMtok: 4, outputPerMtok: 20, cacheReadPerMtok: 0.2,
    });
  });
  it.each([
    ["gpt-6.1-terra", 1, 5, 0.05],
    ["gemini-4-carbon", 2, 10, 0.1],
    ["muse-ember-1.0", 0.1, 0.5, 0.004],
    ["gemini-3.1-pro-preview", 2, 12, 0.2],
    ["gemini-3-flash-preview", 0.5, 3, 0.05],
    ["gemini-4-hydrogen", 1.5, 7.5, 0.075],
  ] as const)("resolves the explicit public alias %s", (model, input, output, read) => {
    expect(resolveBaseModelReferencePrice(registry, model, options)?.price).toMatchObject({ currency: "USD", inputPerMtok: input, outputPerMtok: output, cacheReadPerMtok: read });
    expect(resolveBaseModelReferencePrice(registry, `private/${model}`, options)).toBeUndefined();
  });
  it("keeps Hy4 CNY-only and Terra speed tiers distinct", () => {
    expect(resolveBaseModelReferencePrice(registry, "tencent/hy4", { ...options, currency: "CNY" })?.price).toMatchObject({ inputPerMtok: 6, outputPerMtok: 18, cacheReadPerMtok: 0.3 });
    expect(resolveBaseModelReferencePrice(registry, "tencent/hy4", { ...options, currency: "USD" })).toBeUndefined();
    expect(resolveBaseModelReferencePrice(registry, "hy4", options)).toBeUndefined();
    for (const [variant, inputTokens, input, output] of [["fast", 272000, 2, 10], ["fast", 272001, 4, 15], ["batch", 272000, 0.5, 2.5], ["batch", 272001, 1, 3.75]] as const) {
      expect(resolveModelReferencePrice(registry, "openai", "gpt-6.1-terra", { ...options, variant, inputTokens })?.price).toMatchObject({ inputPerMtok: input, outputPerMtok: output });
    }
  });
});

describe("Gemini Helium reference prices from December 18", () => {
  it.each([
    ["standard", 1.5, 7.5, 0.075],
    ["batch", 0.75, 3.75, 0.0375],
    ["priority", 2.7, 13.5, 0.135],
  ] as const)("resolves the direct route and exact public alias for %s", (variant, input, output, read) => {
    const options = { at: "2026-12-18", officialOnly: true, variant };
    const price = resolveBaseModelReferencePrice(registry, "gemini-helium", options)?.price;
    expect(price).toMatchObject({ currency: "USD", variant, inputPerMtok: input, outputPerMtok: output, cacheReadPerMtok: read });
    expect(resolveModelReferencePrice(registry, "google-gemini-api", "gemini-helium", options)?.price).toEqual(price);
    expect(resolveBaseModelReferencePrice(registry, "gemini-helium", { ...options, at: "2026-12-17" })).toBeUndefined();
    expect(resolveBaseModelReferencePrice(registry, "private/gemini-helium", options)).toBeUndefined();
  });
});

describe("Kimi K3 Batch tariffs adopted on November 7", () => {
  it.each([
    ["moonshot-kimi-cn", "kimi-k3", "kimi-k3", "cn", "CNY", 12, 60, 1.2, 24, 20],
    ["moonshot-kimi-global", "kimi-k3", "kimi-k3", "global", "USD", 1.8, 9, 0.18, 3.6, 3],
    ["xd", "moonshot/kimi-k3", "xd/moonshotai-kimi-k3", "global", "USD", 1.8, 9, 0.18, 3.6, 3],
    ["xd", "moonshotai/kimi-k3", "xd/moonshotai-kimi-k3", "global", "USD", 1.8, 9, 0.18, 3.6, 3],
  ] as const)("resolves %s/%s Batch only when explicitly selected",
    (provider, model, base, priceGroup, currency, input, output, read, write1h, standardInput) => {
      const options = { at: "2026-11-07", officialOnly: true, variant: "batch" as const };
      const price = resolveModelReferencePrice(registry, provider, model, options)?.price;
      expect(price).toEqual({
        currency, variant: "batch", inputPerMtok: input, outputPerMtok: output,
        cacheReadPerMtok: read, cacheWritePerMtok: input, cacheWrite1hPerMtok: write1h,
        effectiveFrom: "2026-11-07",
        source: { kind: "provider-official", url: `https://platform.kimi.${priceGroup === "cn" ? "com" : "ai"}/docs/pricing/batch`, verifiedAt: "2026-11-07" },
      });
      expect(resolveBaseModelReferencePrice(registry, base, { ...options, priceGroup })?.price).toEqual(price);
      expect(resolveModelReferencePrice(registry, provider, model, { ...options, at: "2026-11-06" })).toBeUndefined();
      expect(resolveModelReferencePrice(registry, provider, model, { ...options, currency: currency === "USD" ? "CNY" : "USD" })).toBeUndefined();
      expect(resolveModelReferencePrice(registry, provider, model, { at: options.at })?.price).toMatchObject({ variant: "standard", inputPerMtok: standardInput });
    });
});

describe("MiniMax M3.1 Flash verified China tariff", () => {
  const options = { at: "2026-11-05", officialOnly: true };
  const model = "MiniMax-M3.1-Flash";
  it("selects the China quote without importing M3 tiers or cache-write prices", () => {
    const price = resolveModelReferencePrice(registry, "minimax-cn", model, options)?.price;
    expect(price).toMatchObject({ currency: "CNY", inputPerMtok: 1, outputPerMtok: 4, cacheReadPerMtok: 0.1 });
    expect(price?.cacheWritePerMtok).toBeUndefined();
    expect(price?.cacheWrite1hPerMtok).toBeUndefined();
    expect(resolveModelReferencePrice(registry, "minimax-cn", model, { ...options, inputTokens: 600_000 })?.price).toEqual(price);
    expect(resolveModelReferencePrice(registry, "minimax-global", model, options)?.price).toMatchObject({ currency: "USD", inputPerMtok: 0.15, outputPerMtok: 0.6, cacheReadPerMtok: 0.015 });
  });
  it("keeps historical, mismatched currency and unpublished Fast quotes unknown", () => {
    for (const extra of [{ at: "2026-11-04" }, { currency: "USD" as const }, { variant: "fast" as const }]) {
      expect(resolveModelReferencePrice(registry, "minimax-cn", model, { ...options, ...extra })).toBeUndefined();
    }
    expect(resolveBaseModelReferencePrice(registry, model, options)).toBeUndefined();
    expect(resolveBaseModelReferencePrice(registry, model, { ...options, priceGroup: "cn" })?.price.currency).toBe("CNY");
  });
});

describe("Haiku 5.5 official prompt-length pricing", () => {
  it.each([
    [99_999, 0.1, 0.5, 0.01, 0.125, 0.2],
    [100_000, 0.1, 0.5, 0.01, 0.125, 0.2],
    [100_001, 0.5, 2.5, 0.05, 0.625, 1],
    [1_000_000, 0.5, 2.5, 0.05, 0.625, 1],
  ])("selects all five official rates for %i total prompt tokens",
    (inputTokens, input, output, read, write, write1h) => {
      const options = { at: "2026-11-05", inputTokens, currency: "USD" as const };
      const expected = {
        inputPerMtok: input, outputPerMtok: output,
        cacheReadPerMtok: read, cacheWritePerMtok: write,
        cacheWrite1hPerMtok: write1h,
      };
      expect(resolveBaseModelReferencePrice(registry, "claude-haiku-5-5", options)?.price)
        .toMatchObject(expected);
      expect(resolveModelReferencePrice(registry, "anthropic", "claude-haiku-5-5", {
        ...options, officialOnly: true,
      })?.price).toMatchObject(expected);
    },
  );

  it("does not invent historical, Fast or CNY prices", () => {
    for (const options of [
      { at: "2026-11-04" },
      { at: "2026-11-05", variant: "fast" as const },
      { at: "2026-11-05", currency: "CNY" as const },
    ]) {
      expect(resolveBaseModelReferencePrice(registry, "claude-haiku-5-5", options)).toBeUndefined();
      expect(resolveModelReferencePrice(registry, "anthropic", "claude-haiku-5-5", options)).toBeUndefined();
    }
  });
});

describe("Haiku 5.5 Batch reference prices adopted on November 6 UTC", () => {
  it.each([[100_000, 0.05, 0.25], [100_001, 0.25, 1.25], [1_000_000, 0.25, 1.25]])(
    "resolves Batch at %i prompt tokens without guessing cache rates", (inputTokens, input, output) => {
      const options = { at: "2026-11-06", variant: "batch" as const, currency: "USD" as const, inputTokens };
      const price = resolveBaseModelReferencePrice(registry, "claude-haiku-5-5", options)?.price;
      expect(price).toEqual({
        currency: "USD", variant: "batch",
        ...(inputTokens <= 100_000 ? { maxInputTokens: 100001 } : { minInputTokens: 100001 }),
        inputPerMtok: input, outputPerMtok: output, effectiveFrom: "2026-11-06",
        source: { kind: "provider-official", url: "https://platform.claude.com/docs/en/about-claude/pricing", verifiedAt: "2026-11-06" },
      });
      expect(resolveModelReferencePrice(registry, "anthropic", "claude-haiku-5-5", { ...options, officialOnly: true })?.price).toEqual(price);
    },
  );

  it("keeps pre-adoption and CNY Batch unknown and leaves the default Standard quote intact", () => {
    for (const options of [
      { at: "2026-11-05", variant: "batch" as const },
      { at: "2026-11-06", variant: "batch" as const, currency: "CNY" as const },
    ]) expect(resolveBaseModelReferencePrice(registry, "claude-haiku-5-5", options)).toBeUndefined();
    expect(resolveBaseModelReferencePrice(registry, "claude-haiku-5-5", { at: "2026-11-06" })?.price)
      .toMatchObject({ variant: "standard", inputPerMtok: 0.1, outputPerMtok: 0.5, cacheReadPerMtok: 0.01 });
  });
});

describe("Kimi K3 one-hour cache writes adopted on November 5", () => {
  it.each([
    ["moonshot-kimi-cn", "kimi-k3", "kimi-k3", "cn", "CNY", 20, 100, 2, 40],
    ["moonshot-kimi-global", "kimi-k3", "kimi-k3", "global", "USD", 3, 15, 0.3, 6],
    ["xd", "moonshot/kimi-k3", "xd/moonshotai-kimi-k3", "global", "USD", 3, 15, 0.3, 6],
    ["xd", "moonshotai/kimi-k3", "xd/moonshotai-kimi-k3", "global", "USD", 3, 15, 0.3, 6],
  ] as const)("resolves %s/%s without backfilling the historical gap",
    (provider, model, baseModel, priceGroup, currency, input, output, read, write1h) => {
      const options = { at: "2026-11-05", officialOnly: true };
      const price = resolveModelReferencePrice(registry, provider, model, options)?.price;
      expect(price).toMatchObject({
        currency, variant: "standard", inputPerMtok: input, outputPerMtok: output,
        cacheReadPerMtok: read, cacheWritePerMtok: input, cacheWrite1hPerMtok: write1h,
        effectiveFrom: "2026-11-05",
      });
      expect(resolveBaseModelReferencePrice(registry, baseModel, { ...options, priceGroup })?.price).toEqual(price);
      const historical = resolveModelReferencePrice(registry, provider, model, { ...options, at: "2026-11-04" })?.price;
      expect(historical).toMatchObject({ currency, cacheWritePerMtok: input });
      expect(historical?.cacheWrite1hPerMtok).toBeUndefined();
      expect(resolveModelReferencePrice(registry, provider, model, { ...options, variant: "fast" })).toBeUndefined();
    });
});

describe("Kimi K3.1 official API reference prices", () => {
  it.each([
    ["kimi-k3.1-pro", "cn", "CNY", 13, 68, 1.3, 13, 26],
    ["kimi-k3.1-pro", "global", "USD", 2, 10, 0.2, 2, 4],
    ["kimi-k3.1-pro-highspeed", "cn", "CNY", 26, 136, 1.3, 26, 52],
    ["kimi-k3.1-pro-highspeed", "global", "USD", 4, 20, 0.2, 4, 8],
  ] as const)(
    "resolves %s/%s without guessing another currency or historical price",
    (model, market, currency, input, output, read, write, write1h) => {
      const options = { at: "2026-11-05", officialOnly: true };
      const price = resolveModelReferencePrice(registry, `moonshot-kimi-${market}`, model, options)?.price;
      expect(price).toMatchObject({
        currency, variant: "standard", inputPerMtok: input, outputPerMtok: output,
        cacheReadPerMtok: read, cacheWritePerMtok: write, cacheWrite1hPerMtok: write1h,
      });
      expect(resolveBaseModelReferencePrice(registry, model, { ...options, priceGroup: market })?.price).toEqual(price);
      expect(resolveBaseModelReferencePrice(registry, model, options)).toBeUndefined();
      expect(resolveModelReferencePrice(registry, `moonshot-kimi-${market}`, model, { ...options, currency: currency === "CNY" ? "USD" : "CNY" })).toBeUndefined();
      expect(resolveModelReferencePrice(registry, `moonshot-kimi-${market}`, model, { at: "2026-11-04" })).toBeUndefined();
      expect(resolveModelReferencePrice(registry, `moonshot-kimi-${market}`, model, { ...options, variant: "fast" })).toBeUndefined();
      expect(resolveModelReferencePrice(registry, "moonshot-kimi-code", model.replace("kimi-", ""), options)).toBeUndefined();
    },
  );
});

describe("verified September reference-price coverage", () => {
  it("resolves the existing Muse 1.2 route to its official tariff", () => {
    expect(
      resolveModelReferencePrice(registry, "xd", "meta/muse-spark-1.2", {
        at,
        officialOnly: true,
      })?.price,
    ).toMatchObject({
      currency: "USD",
      inputPerMtok: 1.25,
      outputPerMtok: 4.25,
      cacheReadPerMtok: 0.15,
    });
  });

  it.each([
    ["moonshot-kimi-cn", "kimi-k3", "CNY", 20],
    ["moonshot-kimi-global", "kimi-k3", "USD", 3],
    ["xd", "moonshot/kimi-k3", "USD", 3],
    ["xd", "moonshotai/kimi-k3", "USD", 3],
  ] as const)(
    "resolves %s/%s cache writes without rewriting history",
    (provider, model, currency, write) => {
      const price = resolveModelReferencePrice(registry, provider, model, {
        at,
      })?.price;
      expect(price).toMatchObject({ currency, cacheWritePerMtok: write });
      expect(price?.cacheWrite1hPerMtok).toBeUndefined();
      expect(
        resolveModelReferencePrice(registry, provider, model, {
          at: "2026-09-22",
        })?.price.cacheWritePerMtok,
      ).toBeUndefined();
    },
  );

  it("selects the verified HY4 market without substituting dollars", () => {
    expect(
      resolveBaseModelReferencePrice(registry, "tencent/hy4-preview", { at })
        ?.price,
    ).toMatchObject({
      currency: "CNY",
      inputPerMtok: 6,
      outputPerMtok: 18,
      cacheReadPerMtok: 0.3,
    });
    expect(
      resolveModelReferencePrice(registry, "xd", "tencent/hy4-preview", {
        at,
        currency: "USD",
      }),
    ).toBeUndefined();
  });

  it("keeps price-only models independent of XD provider membership", () => {
    expect(
      resolveBaseModelReferencePrice(registry, "muse-spark-1.3", { at })?.price,
    ).toMatchObject({
      inputPerMtok: 1.25,
      outputPerMtok: 4.25,
      cacheReadPerMtok: 0.15,
    });
    expect(
      registry?.models.some((m) => m.modelRef === "meta/muse-spark-1.3"),
    ).toBe(false);
    expect(
      registry?.models.some(
        (m) =>
          m.modelRef === "google/gemini-3.8-flash" &&
          m.routes.some((route) => route.providerId === "xd"),
      ),
    ).toBe(false);
  });

  it("resolves complete Google Gemini API direct routes, variants, tiers and cutoffs", () => {
    expect(
      resolveModelReferencePrice(registry, "google-gemini-api", "gemini-4-neon", {
        at: "2026-11-20",
      })?.price,
    ).toMatchObject({
      currency: "USD", variant: "standard", inputPerMtok: 3, outputPerMtok: 15, cacheReadPerMtok: 0.15,
    });
    expect(
      resolveModelReferencePrice(registry, "google-gemini-api", "gemini-4-neon", {
        at: "2026-11-20", variant: "priority",
      })?.price,
    ).toMatchObject({
      currency: "USD", variant: "priority", inputPerMtok: 5.4, outputPerMtok: 27, cacheReadPerMtok: 0.27,
    });
    expect(
      resolveModelReferencePrice(registry, "google-gemini-api", "gemini-4-neon", {
        at: "2026-11-20", variant: "batch",
      })?.price,
    ).toMatchObject({
      currency: "USD", variant: "batch", inputPerMtok: 1.5, outputPerMtok: 7.5, cacheReadPerMtok: 0.075,
    });
    expect(
      resolveModelReferencePrice(registry, "google-gemini-api", "gemini-2.5-pro", {
        at: "2026-11-20", inputTokens: 250_000,
      })?.price,
    ).toMatchObject({
      currency: "USD", variant: "standard", inputPerMtok: 2.5, outputPerMtok: 15, cacheReadPerMtok: 0.25,
    });
    expect(
      resolveModelReferencePrice(registry, "google-gemini-api", "gemini-2.5-pro", {
        at: "2026-12-01",
      }),
    ).toBeUndefined();
    expect(
      resolveModelReferencePrice(registry, "google-gemini-api", "gemini-2.5-flash", {
        at: "2026-12-01",
      }),
    ).toBeUndefined();
    expect(
      resolveModelReferencePrice(registry, "google-gemini-api", "gemini-2.5-flash-lite", {
        at: "2026-12-01",
      })?.price,
    ).toMatchObject({
      currency: "USD", variant: "standard", inputPerMtok: 0.1, outputPerMtok: 0.4, cacheReadPerMtok: 0.01,
    });
  });

  it("switches Gemini's promotional price at the published date", () => {
    expect(
      resolveBaseModelReferencePrice(registry, "gemini-3.8-flash", {
        at: "2026-12-31",
      })?.price,
    ).toMatchObject({
      inputPerMtok: 0.75,
      outputPerMtok: 3.75,
      cacheReadPerMtok: 0.075,
    });
    expect(
      resolveBaseModelReferencePrice(registry, "gemini-3.8-flash", {
        at: "2027-01-01",
      })?.price,
    ).toMatchObject({
      inputPerMtok: 1.5,
      outputPerMtok: 7.5,
      cacheReadPerMtok: 0.15,
    });
  });

  it("does not present the K2.8 reseller estimate as a manufacturer tariff", () => {
    expect(
      resolveBaseModelReferencePrice(registry, "moonshotai/kimi-k2.8-preview", {
        at,
      }),
    ).toBeUndefined();
    expect(
      resolveModelReferencePrice(
        registry,
        "moonshot-kimi-code",
        "kimi-for-coding",
        { at, officialOnly: true },
      ),
    ).toBeUndefined();
  });
});

describe("Sonnet 5.5 adopted official reference price", () => {
  it("resolves the direct route without inventing a price before adoption", () => {
    const options = { at: "2026-11-05", officialOnly: true };
    const expected = {
      currency: "USD", variant: "standard", inputPerMtok: 2, outputPerMtok: 10,
      cacheReadPerMtok: 0.1, cacheWritePerMtok: 2.5, cacheWrite1hPerMtok: 4,
    };
    expect(resolveModelReferencePrice(registry, "anthropic", "claude-sonnet-5-5", options)?.price).toMatchObject(expected);
    expect(resolveBaseModelReferencePrice(registry, "claude-sonnet-5-5", options)?.price).toMatchObject(expected);
    expect(resolveModelReferencePrice(registry, "anthropic", "claude-sonnet-5-5", { at: "2026-11-04", officialOnly: true })).toBeUndefined();
    expect(resolveModelReferencePrice(registry, "anthropic", "claude-sonnet-5-5", { ...options, variant: "fast" })).toBeUndefined();
  });
});

describe("Anthropic Batch reference prices vendor-effective 2026-10-22 and adopted 2026-11-06", () => {
  it.each([
  ["claude-opus-5-5", 2, 10, 0.1, 2.5, 4, undefined],
  ["claude-fable-5-1", 5, 25, 0.125, 6.25, 10, undefined],
  ["claude-fable-5", 5, 25, 0.5, 6.25, 10, undefined],
  ["claude-mythos-5", 5, 25, 0.5, 6.25, 10, undefined],
  ["claude-opus-5", 2.5, 12.5, 0.25, 3.125, 5, undefined],
  ["claude-opus-4-8", 2.5, 12.5, 0.25, 3.125, 5, undefined],
  ["claude-opus-4-7", 2.5, 12.5, 0.25, 3.125, 5, undefined],
  ["claude-opus-4-6", 2.5, 12.5, 0.25, 3.125, 5, undefined],
  ["claude-opus-4-5", 2.5, 12.5, 0.25, 3.125, 5, 200001],
  ["claude-sonnet-5", 1, 5, 0.1, 1.25, 2, undefined],
  ["claude-sonnet-4-6", 1.5, 7.5, 0.15, 1.875, 3, undefined],
  ["claude-sonnet-4-5", 1.5, 7.5, undefined, undefined, undefined, 200001],
  ["claude-haiku-4-5", 0.5, 2.5, 0.05, 0.625, 1, 200001],
  ] as const)("resolves %s Batch at its evidence-backed effective date while preserving standard", (id, input, output, read, write, oneHour, maximum) => {
    const options = { at: "2026-11-06", variant: "batch" as const, currency: "USD" as const };
    const direct = resolveModelReferencePrice(registry, "anthropic", id, options)?.price;
    expect(direct).toEqual({
      currency: "USD", variant: "batch", inputPerMtok: input, outputPerMtok: output,
      ...(read !== undefined ? { cacheReadPerMtok: read, cacheWritePerMtok: write, cacheWrite1hPerMtok: oneHour } : {}),
      ...(maximum !== undefined ? { maxInputTokens: maximum } : {}),
      effectiveFrom: id === "claude-sonnet-4-5" ? "2026-11-06" : "2026-10-22",
      source: { kind: "provider-official", url: id === "claude-sonnet-4-5"
        ? "https://platform.claude.com/docs/en/about-claude/pricing"
        : "https://assets.claude.com/5633dc848caa431115468f31c7085d695bbfb9cc.pdf", verifiedAt: "2026-11-06" },
    });
    expect(resolveBaseModelReferencePrice(registry, id, { ...options, priceGroup: "global" })?.price).toEqual(direct);
    expect(resolveModelReferencePrice(registry, "anthropic", id, { ...options, at: "2026-10-21" })).toBeUndefined();
    if (id === "claude-sonnet-4-5") {
      expect(resolveModelReferencePrice(registry, "anthropic", id, { ...options, at: "2026-11-05" })).toBeUndefined();
    } else {
      expect(resolveModelReferencePrice(registry, "anthropic", id, { ...options, at: "2026-10-22" })?.price).toEqual(direct);
      expect(resolveModelReferencePrice(registry, "anthropic", id, { ...options, at: "2026-11-05" })?.price).toEqual(direct);
    }
    expect(resolveModelReferencePrice(registry, "anthropic", id, { ...options, currency: "CNY" })).toBeUndefined();
    expect(resolveBaseModelReferencePrice(registry, id, { ...options, priceGroup: "cn" })).toBeUndefined();
    expect(resolveModelReferencePrice(registry, "anthropic", id, { at: "2026-11-06" })?.price.variant).toBe("standard");
    if (maximum !== undefined) {
      expect(resolveModelReferencePrice(registry, "anthropic", id, { ...options, inputTokens: 200000 })?.price).toEqual(direct);
      expect(resolveModelReferencePrice(registry, "anthropic", id, { ...options, inputTokens: 200001 })).toBeUndefined();
    }
  });
});

describe("GPT-6.2 official reference prices", () => {
  it.each([
    ["gpt-6.2-sol", "standard", 272000, 2, 10, 0.1, 2.5],
    ["gpt-6.2-sol", "standard", 272001, 4, 15, 0.2, 5],
    ["gpt-6.2-sol", "fast", 400000, 8, 30, 0.4, 10],
    ["gpt-6.2-astra", "standard", 272000, 8, 40, 0.4, 10],
    ["gpt-6.2-astra", "standard", 272001, 16, 60, 0.8, 20],
    ["gpt-6.2-astra", "batch", 100000, 4, 20, 0.2, 5],
  ] as const)("resolves %s %s at %i input tokens", (model, variant, inputTokens, input, output, read, write) => {
    const options = { at: "2026-11-18", officialOnly: true, variant, inputTokens };
    expect(resolveModelReferencePrice(registry, "openai", model, options)?.price).toMatchObject({
      currency: "USD", variant, inputPerMtok: input, outputPerMtok: output, cacheReadPerMtok: read, cacheWritePerMtok: write,
    });
    expect(resolveBaseModelReferencePrice(registry, model, { ...options, at: "2026-11-16" })).toBeUndefined();
  });
});

describe("GPT-6.3 Astra official reference prices", () => {
  it.each([
    ["standard", 272000, 8, 40, 0.4, 10],
    ["standard", 272001, 16, 60, 0.8, 20],
    ["fast", 272000, 16, 80, 0.8, 20],
    ["fast", 272001, 32, 120, 1.6, 40],
    ["batch", 100000, 4, 20, 0.2, 5],
    ["batch", 272001, 8, 30, 0.4, 10],
  ] as const)("resolves %s tariff at %i input tokens", (variant, inputTokens, input, output, read, write) => {
    const options = { at: "2026-12-11", officialOnly: true, variant, inputTokens };
    expect(resolveModelReferencePrice(registry, "openai", "gpt-6.3-astra", options)?.price).toMatchObject({
      currency: "USD", variant, inputPerMtok: input, outputPerMtok: output, cacheReadPerMtok: read, cacheWritePerMtok: write,
    });
    expect(resolveBaseModelReferencePrice(registry, "gpt-6.3-astra", { ...options, at: "2026-12-10" })).toBeUndefined();
  });
});

describe("Claude Opus 5.6 and Sonnet 5.6 official reference prices", () => {
  it.each([
    ["claude-opus-5-6", "standard", 4, 20, 0.2, 5, 8],
    ["claude-opus-5-6", "batch", 2, 10, undefined, undefined, undefined],
    ["claude-sonnet-5-6", "standard", 2, 10, 0.1, 2.5, 4],
    ["claude-sonnet-5-6", "batch", 1, 5, undefined, undefined, undefined],
  ] as const)(
    "resolves %s %s across the 1M window from launch day",
    (model, variant, input, output, read, write, write1h) => {
      for (const inputTokens of [1, 200_001, 1_000_000]) {
        const options = { at: "2026-12-21", officialOnly: true, variant, inputTokens };
        const price = resolveModelReferencePrice(registry, "anthropic", model, options)?.price;
        expect(price).toMatchObject({
          currency: "USD",
          variant,
          inputPerMtok: input,
          outputPerMtok: output,
          ...(read !== undefined ? { cacheReadPerMtok: read, cacheWritePerMtok: write, cacheWrite1hPerMtok: write1h } : {}),
        });
        if (read === undefined) {
          expect(price?.cacheReadPerMtok).toBeUndefined();
          expect(price?.cacheWritePerMtok).toBeUndefined();
          expect(price?.cacheWrite1hPerMtok).toBeUndefined();
        }
        expect(resolveBaseModelReferencePrice(registry, model, options)?.price).toEqual(price);
      }
      expect(resolveModelReferencePrice(registry, "anthropic", model, { at: "2026-12-20", officialOnly: true, variant })).toBeUndefined();
      expect(resolveModelReferencePrice(registry, "anthropic", model, { at: "2026-12-21", officialOnly: true, variant, currency: "CNY" })).toBeUndefined();
    },
  );

  it.each(["claude-opus-5-6", "claude-sonnet-5-6"] as const)(
    "keeps first-party %s Fast tariff unknown while native Claude Platform Fast mode is unavailable",
    (model) => {
      expect(resolveModelReferencePrice(registry, "anthropic", model, {
        at: "2026-12-21", officialOnly: true, variant: "fast",
      })).toBeUndefined();
      expect(resolveBaseModelReferencePrice(registry, model, {
        at: "2026-12-21", variant: "fast",
      })).toBeUndefined();
    },
  );
});
