import { beforeEach, expect, it, vi } from "vitest";
import { supportsAutoUnlock } from "../autoUnlockSupport";

const fixture = vi.hoisted(() => ({
  platform: "android",
  native: null as Record<string, unknown> | null,
}));
vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return fixture.platform;
    },
  },
}));
vi.mock("../../../modules/cindy-remote-credentials/src", () => ({
  get remoteCredentials() {
    return fixture.native;
  },
}));

const current = { localUnlockIdentity: true, beginUnlock: () => {} };
beforeEach(() => {
  fixture.platform = "android";
  fixture.native = current;
});

it.each([
  ["android", current, "darwin", true],
  ["android", current, "linux", true],
  ["android", current, "win32", false],
  ["android", current, undefined, false],
  ["android", { beginUnlock: () => {} }, "darwin", false],
  ["android", { localUnlockIdentity: true }, "darwin", false],
  ["android", null, "darwin", false],
  ["ios", { beginUnlock: () => {} }, "darwin", true],
  ["web", current, "darwin", false],
])(
  "phone %s with native %j and host %s supports automatic unlock: %s",
  (platform, native, host, expected) => {
    fixture.platform = platform as string;
    fixture.native = native as Record<string, unknown> | null;
    expect(supportsAutoUnlock(host as string | undefined)).toBe(expected);
  },
);
