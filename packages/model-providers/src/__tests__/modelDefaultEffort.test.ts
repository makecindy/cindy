import { expandedRegistryEntries } from "../modelMetadataLayers.js";
import type { ModelRegistry } from "../modelAccessBean.js";
import { describe, expect, it } from "vitest";
import rawRegistry from "../../catalog/model-registry.json";
import {
  modelDefaultEffort,
  defaultEffortForCapabilities,
} from "../effortResolution.js";

describe("model-level default effort", () => {
  it("ignores conflicting harness defaults when the model declares its own", () => {
    expect(
      modelDefaultEffort({
        defaultEffort: "medium",
        perAgent: {
          codex: { defaultEffort: "high" },
          pi: { defaultEffort: "xhigh" },
        },
      }),
    ).toBe("medium");
    expect(
      modelDefaultEffort({
        defaultEffort: null,
        perAgent: {
          codex: { defaultEffort: "high" },
        },
      }),
    ).toBeNull();
  });
  it("promotes a consistent legacy value once for every harness", () => {
    expect(
      modelDefaultEffort({ perAgent: { codex: { defaultEffort: "medium" } } }),
    ).toBe("medium");
    expect(
      modelDefaultEffort({
        perAgent: {
          codex: { defaultEffort: "high" },
          "claude-code": { defaultEffort: "high" },
        },
      }),
    ).toBe("high");
  });
  it("resolves legacy conflicts conservatively without depending on the harness order", () => {
    expect(modelDefaultEffort({})).toBeUndefined();
    expect(
      modelDefaultEffort({
        perAgent: {
          codex: { defaultEffort: "high" },
          "claude-code": { defaultEffort: "medium" },
        },
      }),
    ).toBe("medium");
    expect(
      modelDefaultEffort({
        perAgent: {
          "claude-code": { defaultEffort: "medium" },
          codex: { defaultEffort: "high" },
        },
      }),
    ).toBe("medium");
  });
});

describe("high-first defaults", () => {
  it("uses actual capabilities independent of discovery order", () => {
    expect(defaultEffortForCapabilities(["medium", "high", "max"])).toBe("high");
    expect(defaultEffortForCapabilities(["max", "low", "medium"])).toBe(
      "medium",
    );
    expect(defaultEffortForCapabilities(["minimal", "high", "max"])).toBe(
      "high",
    );
    expect(defaultEffortForCapabilities(["low"])).toBe("low");
    expect(defaultEffortForCapabilities([])).toBeNull();
  });
  it("keeps the maintained table consistent across harnesses without fabricating high", () => {
    for (const model of expandedRegistryEntries(
      rawRegistry as unknown as ModelRegistry,
    )) {
      if (!model.efforts?.length) continue;
      expect(model.defaultEffort, model.id).toBe(
        ["moonshotai/kimi-k2.8-preview", "moonshotai/kimi-k3.1-pro",
          "moonshot-kimi-code/k3.1-pro", "moonshotai/kimi-k3.1-pro-highspeed",
          "moonshot-kimi-code/k3.1-pro-highspeed", "minimax/minimax-m4",
          "minimax/minimax-m4-highspeed",
          "aliyun-model-studio-global/kimi-k3.1-pro",
          "ollama-cloud/kimi-k3.1-pro"].includes(model.id)
          ? "max"
          : [
              "anthropic/claude-mythos-5-2",
              "anthropic/claude-mythos-5-1",
              "xai/grok-4.7",
              "xai/grok-4.7-build-fast",
              "google-gemini-api/gemini-4-neon",
              "google-gemini-api/gemini-4-hydrogen",
            ].includes(model.id)
            ? "high"
            : defaultEffortForCapabilities(model.efforts),
      );
      for (const override of Object.values(model.perAgent ?? {})) {
        expect(override.defaultEffort, model.id).toBe(model.defaultEffort);
      }
    }
  });
});
