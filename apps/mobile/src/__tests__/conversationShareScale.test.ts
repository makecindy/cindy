import { describe, expect, it } from "vitest";
import {
  CONVERSATION_SHARE_DEFAULT_SCALE,
  CONVERSATION_SHARE_MAX_ENCODE_PIXELS,
  resolveConversationShareScale,
} from "@/session/conversationShareScale";

describe("resolveConversationShareScale", () => {
  it("keeps the default scale for typical shares", () => {
    expect(resolveConversationShareScale(390, 800)).toBe(
      CONVERSATION_SHARE_DEFAULT_SCALE,
    );
    expect(resolveConversationShareScale(390, 1_500)).toBe(
      CONVERSATION_SHARE_DEFAULT_SCALE,
    );
    expect(resolveConversationShareScale(280, 200)).toBe(
      CONVERSATION_SHARE_DEFAULT_SCALE,
    );
  });

  it("lowers the scale for tall content so the encoded bitmap stays within the budget", () => {
    const scale = resolveConversationShareScale(390, 8_000);
    expect(scale).toBeLessThan(CONVERSATION_SHARE_DEFAULT_SCALE);
    expect(scale).toBeCloseTo(Math.sqrt(6_000_000 / 3_120_000), 10);
    expect(390 * 8_000 * scale * scale).toBeLessThanOrEqual(
      CONVERSATION_SHARE_MAX_ENCODE_PIXELS,
    );
    const taller = resolveConversationShareScale(390, 16_000);
    expect(taller).toBeLessThan(scale);
    expect(390 * 16_000 * taller * taller).toBeLessThanOrEqual(
      CONVERSATION_SHARE_MAX_ENCODE_PIXELS + 1,
    );
  });

  it("never exceeds the requested maximum scale or drops below the native floor", () => {
    expect(resolveConversationShareScale(390, 800, 6_000_000, 1)).toBe(1);
    expect(resolveConversationShareScale(100, 100, 1)).toBe(0.25);
    expect(resolveConversationShareScale(1, 1, 6_000_000)).toBe(
      CONVERSATION_SHARE_DEFAULT_SCALE,
    );
  });

  it("falls back to the maximum scale on degenerate inputs", () => {
    expect(resolveConversationShareScale(Number.NaN, 800)).toBe(
      CONVERSATION_SHARE_DEFAULT_SCALE,
    );
    expect(resolveConversationShareScale(390, Number.POSITIVE_INFINITY)).toBe(
      CONVERSATION_SHARE_DEFAULT_SCALE,
    );
    expect(resolveConversationShareScale(390, 800, 0)).toBe(
      CONVERSATION_SHARE_DEFAULT_SCALE,
    );
  });
});
