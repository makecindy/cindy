import { beforeEach, expect, it, vi } from "vitest";
import { supportsAutoUnlock } from "../autoUnlockSupport";

// Cold-update boundary (docs/dev-rules/mobile-development.md): an Android install whose
// native module predates local descriptors must keep automatic unlock hidden instead of
// offering a setting whose native methods are missing. Node tier: pure capability logic,
// unlike the jsdom hook tests in autoUnlockSettings.test.tsx.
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
  // Older Android shells: legacy module without local descriptors, or no module.
  ["android", { beginUnlock: () => {} }, "darwin", false],
  ["android", { localUnlockIdentity: true }, "darwin", false],
  ["android", null, "darwin", false],
  // Existing iOS installs keep working without the new flag.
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
