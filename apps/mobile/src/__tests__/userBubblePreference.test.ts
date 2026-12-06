import { describe, expect, it, vi } from "vitest";
const store = vi.hoisted(() => new Map<string, string>());
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async (key: string) => store.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      store.delete(key);
    }),
  },
}));
vi.mock("@/theme/ThemeProvider", () => ({
  useTheme: () => ({ mode: "light" }),
}));
import AsyncStorage from "@react-native-async-storage/async-storage";
import { setQuestionFilterPreference } from "@/session/questionFilterPreference";
import { saveUserBubblePreference } from "@/theme/userBubblePreference";
describe("mobile bubble appearance persistence", () => {
  it("serializes rapid choices and removes the override on reset", async () => {
    await Promise.all([
      saveUserBubblePreference("blue"),
      saveUserBubblePreference("red"),
    ]);
    expect([...store.values()]).toEqual(["red"]);
    await saveUserBubblePreference("default");
    expect(store.size).toBe(0);
  });
  it("reports save failures and lets the next choice recover", async () => {
    vi.mocked(AsyncStorage.setItem).mockRejectedValueOnce(
      new Error("disk full"),
    );
    await expect(saveUserBubblePreference("peach")).rejects.toThrow(
      "disk full",
    );
    await saveUserBubblePreference("sage");
    expect([...store.values()]).toEqual(["sage"]);
  });
});

// Unit / DESIGN.md 提问导航: only the non-default selection is stored,
// and a failed write must not prevent the next user selection from persisting.
it("stores the device question filter override and removes it for all", async () => {
  const key = "cindy.mobile.question-filter.v1";
  vi.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error("disk full"));
  await setQuestionFilterPreference(true);
  expect(store.has(key)).toBe(false);
  await setQuestionFilterPreference(true);
  expect(store.get(key)).toBe("mine");
  await Promise.all([setQuestionFilterPreference(true), setQuestionFilterPreference(false)]);
  expect(store.has(key)).toBe(false);
});
