import { describe, expect, it } from "vitest";
import packagedRuntime from "../../../../../tools/codex-package/latest.json";
import defaultPolicy from "./native-auto-review-policy-0.145.0.md?raw";
import currentPolicy from "./native-auto-review-policy-0.153.4.md?raw";
import { AUTO_REVIEW_CONTINUATION_POLICY } from "../shared/continuation-policy.js";
import { nativeAutoReviewContinuationConfig } from "./native-auto-review-policy.js";

describe("native auto-review continuation configuration", () => {
  it("covers the packaged runtime with a verified policy", () => {
    expect(nativeAutoReviewContinuationConfig(`cindy/${packagedRuntime.version} (macOS)`, {})["auto_review.policy"])
      .toBeTruthy();
  });
  it.each(["0.153.4", "0.156.0", "0.159.2", "0.166.0", "0.167.2", "0.174.0", "0.175.0", "0.177.1", "0.177.3", "0.177.4", "0.178.0", "0.179.0", "0.180.0"])("uses %s's verified complete policy", (version) => {
    expect(nativeAutoReviewContinuationConfig(`cindy/${version} (macOS)`, {})["auto_review.policy"])
      .toBe(`${currentPolicy.trim()}\n\n## Scoped continuation of authorized work\n${AUTO_REVIEW_CONTINUATION_POLICY}`);
  });
  it("preserves the complete default policy and appends only scoped continuation semantics", () => {
    const config = nativeAutoReviewContinuationConfig(
      "codex_cli_rs/0.145.0 (macOS)",
      {},
    );
    expect(Object.keys(config)).toEqual(["auto_review.policy"]);
    expect(config["auto_review.policy"]).toBe(
      `${defaultPolicy.trim()}\n\n## Scoped continuation of authorized work\n${AUTO_REVIEW_CONTINUATION_POLICY}`,
    );
  });
  it.each([
    undefined,
    "unknown",
    "codex/0.144.0",
    "codex/0.145.1",
    "codex/0.145.0-alpha",
    "codex/0.153.5",
    "codex/0.153.4-alpha",
    "codex/0.156.0-alpha",
    "codex/0.156.1",
    "codex/0.159.3",
    "codex/0.166.0-alpha",
    "codex/0.166.1",
    "codex/0.167.0",
    "codex/0.167.1",
    "codex/0.167.3",
    "codex/0.174.0-alpha",
    "codex/0.174.1",
    "codex/0.175.0-alpha",
    "codex/0.175.1",
    "codex/0.177.0",
    "codex/0.177.1-alpha",
    "codex/0.177.2",
    "codex/0.177.3-alpha",
    "codex/0.177.4-alpha",
    "codex/0.177.5",
    "codex/0.178.0-alpha",
    "codex/0.178.1",
    "codex/0.179.0-alpha",
    "codex/0.179.1",
    "codex/0.180.0-alpha",
    "codex/0.180.1",
  ])(
    "never substitutes a policy copied from a different runtime: %s",
    (version) => {
      expect(nativeAutoReviewContinuationConfig(version, {})).toEqual({});
    },
  );
  it.each([
    { auto_review: { policy: "custom policy" } },
    { auto_review: { policy: "" } },
    { auto_review: null },
    { auto_review: [] },
    { auto_review: "custom policy" },
    { "auto_review.policy": "custom policy" },
    { guardian_policy_config: "managed policy" },
  ])(
    "retains custom/managed policy and ambiguous configuration: %j",
    (config) => {
      for (const version of ["0.145.0", "0.153.4", "0.156.0", "0.159.2", "0.166.0", "0.167.2", "0.174.0", "0.175.0", "0.177.1", "0.177.3", "0.177.4", "0.178.0", "0.179.0", "0.180.0"]) {
        expect(nativeAutoReviewContinuationConfig(`codex/${version}`, config)).toEqual({});
      }
    },
  );
});
