import { describe, expect, it } from "vitest";
import {
  INVOKE_TIMEOUT_OVERRIDES_MS,
  REMOTE_INVOKE_ALLOWLIST,
} from "../allowlist.js";
import {
  COMPANION_CLOUD_CAPS_CHANNEL,
  COMPANION_CLOUD_HAND_OVER_CHANNEL,
  COMPANION_CLOUD_TARGETS_CHANNEL,
  companionCloudCapsVersion,
  companionCloudReceiveVersion,
  isCompanionCloudCaps,
  parseCompanionCloudRemoteActionResult,
  parseCompanionCloudRemoteTargets,
} from "../companionCloud.js";

describe("cloud companion device-link contract", () => {
  it("lets another computer ask the home, with room for the hand-over to sync first", () => {
    for (const channel of [
      COMPANION_CLOUD_CAPS_CHANNEL,
      COMPANION_CLOUD_TARGETS_CHANNEL,
      COMPANION_CLOUD_HAND_OVER_CHANNEL,
    ])
      expect(REMOTE_INVOKE_ALLOWLIST.has(channel)).toBe(true);
    expect(
      INVOKE_TIMEOUT_OVERRIDES_MS[COMPANION_CLOUD_HAND_OVER_CHANNEL],
    ).toBeGreaterThanOrEqual(120_000);
  });

  it("reads the declared version; version 1 still receives companions", () => {
    expect(companionCloudCapsVersion({ companionCloud: 2 })).toBe(2);
    expect(companionCloudCapsVersion({ companionCloud: "2" })).toBe(0);
    expect(companionCloudCapsVersion(null)).toBe(0);
    expect(companionCloudReceiveVersion({ companionCloud: 4 })).toBe(4);
    expect(companionCloudReceiveVersion({ companionCloud: 0, companionCloudReceive: 5 })).toBe(5);
    expect(companionCloudReceiveVersion({ companionCloud: 3, companionCloudReceive: '5' })).toBe(3);
    expect(isCompanionCloudCaps({ companionCloud: 1 })).toBe(true);
    expect(isCompanionCloudCaps({})).toBe(false);
  });

  it("drops malformed remote answers", () => {
    expect(
      parseCompanionCloudRemoteTargets([
        { deviceId: "a", name: "A", online: true },
        { deviceId: "" },
        "x",
        { deviceId: "b" },
        // Older receivers are selectable with reduced project functionality.
        { deviceId: "c", name: "C", online: true, outdated: true },
        { deviceId: "d", online: true, outdated: "yes", projectAutomationNotice: "true" },
        { deviceId: "e", online: true, projectAutomationNotice: true },
      ]),
    ).toEqual([
      { deviceId: "a", name: "A", online: true },
      { deviceId: "b", name: "", online: false },
      { deviceId: "c", name: "C", online: true, outdated: true },
      { deviceId: "d", name: "", online: true },
      { deviceId: "e", name: "", online: true, projectAutomationNotice: true },
    ]);
    expect(parseCompanionCloudRemoteTargets({})).toEqual([]);
    expect(
      parseCompanionCloudRemoteActionResult({ ok: true, extra: 1 }),
    ).toEqual({ ok: true });
    expect(
      parseCompanionCloudRemoteActionResult({
        ok: false,
        code: "HOME_CONFLICT",
        homeDeviceId: null,
      }),
    ).toEqual({ ok: false, code: "HOME_CONFLICT", homeDeviceId: null });
    expect(
      parseCompanionCloudRemoteActionResult({ ok: false, code: "not a code" }),
    ).toEqual({ ok: false, code: "FAILED" });
    expect(parseCompanionCloudRemoteActionResult(undefined)).toEqual({
      ok: false,
      code: "FAILED",
    });
  });

  // #12112, unit: desktop and phone parse a hand-over refusal before they can identify the skill.
  it("keeps only valid skill details on an incompatible target's reply", () => {
    const refusal = { ok: false, code: "SKILL_TARGET_OUTDATED" };
    const oversizedSkill = { slug: "research-paper-writing", bodyBytes: 71_560 };
    expect(parseCompanionCloudRemoteActionResult({ ...refusal, oversizedSkill: { ...oversizedSkill, content: "private" } }))
      .toEqual({ ...refusal, oversizedSkill });
    expect(parseCompanionCloudRemoteActionResult(refusal)).toEqual(refusal);
    for (const invalid of [{ ...oversizedSkill, bodyBytes: -1 }, { ...oversizedSkill, slug: "../bad" }]) {
      expect(parseCompanionCloudRemoteActionResult({ ...refusal, oversizedSkill: invalid })).toEqual(refusal);
    }
    expect(parseCompanionCloudRemoteActionResult({ ok: false, code: "BUSY", oversizedSkill })).toEqual({ ok: false, code: "BUSY" });
    expect(parseCompanionCloudRemoteActionResult({ ok: false, code: "FAILED", profileRepairError: "changed" }))
      .toEqual({ ok: false, code: "FAILED", profileRepairError: "changed" });
    expect(parseCompanionCloudRemoteActionResult({ ok: false, code: "FAILED", profileRepairError: "other" }))
      .toEqual({ ok: false, code: "FAILED" });
  });
});
