import { describe, expect, it } from "vitest";
import { readInputDeliveryClientIds, remoteInputRefusal } from "../inputDelivery.js";

describe("optional input delivery receipt requests", () => {
  it("leaves legacy callers unchanged and preserves original client IDs", () => {
    expect(readInputDeliveryClientIds(undefined)).toBeUndefined();
    expect(readInputDeliveryClientIds({})).toBeUndefined();
    expect(
      readInputDeliveryClientIds({ deliveryClientIds: ["a", "b", "a"] }),
    ).toEqual(["a", "b"]);
  });
  it("bounds receipt reads and rejects malformed IDs instead of truncating the request", () => {
    for (const deliveryClientIds of [
      null,
      "id",
      [""],
      [42],
      ["a".repeat(257)],
      Array(65).fill("id"),
    ]) {
      expect(() => readInputDeliveryClientIds({ deliveryClientIds })).toThrow();
    }
    expect(readInputDeliveryClientIds({ deliveryClientIds: [] })).toEqual([]);
  });
});

describe("refusals the other computer returns before accepting input", () => {
  it("names the plugin engine Lead-only refusal and nothing else under PERMISSION_DENIED", () => {
    expect(remoteInputRefusal("[PERMISSION_DENIED] Plugin engine input requires the Worker Lead computer"))
      .toBe("pluginEngineLeadOnly");
    for (const message of [
      "[PERMISSION_DENIED] Access revoked",
      "[PERMISSION_DENIED] Plugin engine input requires the Worker Lead computer.",
      "[PERMISSION_DENIED] Plugin engine input requires the Worker Lead computer (retry)",
      "Plugin engine input requires the Worker Lead computer",
    ]) {
      expect(remoteInputRefusal(message)).toBeUndefined();
    }
  });

  it("recognises the moved-buddy refusal only under PRECONDITION_FAILED", () => {
    const text = "This buddy now runs on its main computer; continue it there or take it over on this computer";
    expect(remoteInputRefusal(`[PRECONDITION_FAILED] ${text}`)).toBe("companionMovedHome");
    for (const message of [text, `[INTERNAL] ${text}`, `[PRECONDITION_FAILED] ${text}.`]) {
      expect(remoteInputRefusal(message)).toBeUndefined();
    }
  });
});
