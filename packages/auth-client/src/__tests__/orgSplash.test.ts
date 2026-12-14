import { describe, expect, it } from "vitest";
import { membershipSchema } from "../types.js";

const BASE_MEMBERSHIP = {
  id: "m-1",
  kind: "org" as const,
  role: "member" as const,
  displayName: "Alice",
  email: "alice@acme.test",
  orgId: "org-1",
  orgName: "Acme",
  orgLogoUrl: null,
};

describe("membershipSchema orgSplash backward compatibility", () => {
  it("accepts legacy auth-server responses without orgSplash", () => {
    const parsed = membershipSchema.parse(BASE_MEMBERSHIP);
    expect(parsed.orgSplash).toBeUndefined();
  });

  it("accepts explicit null orgSplash (disabled or unconfigured)", () => {
    const parsed = membershipSchema.parse({ ...BASE_MEMBERSHIP, orgSplash: null });
    expect(parsed.orgSplash).toBeNull();
  });

  it("parses valid 3-platform orgSplash payload", () => {
    const parsed = membershipSchema.parse({
      ...BASE_MEMBERSHIP,
      orgSplash: {
        version: 3,
        fitMode: "contain",
        desktop: {
          lightUrl: "https://cdn.example.test/desktop-light.png",
          darkUrl: "https://cdn.example.test/desktop-dark.png",
          bgLight: "#F2F2ED",
          bgDark: "#181818",
        },
        mobile: {
          lightUrl: "https://cdn.example.test/mobile-light.png",
          darkUrl: null,
          bgLight: "#FFFFFF",
          bgDark: null,
          statusBarLight: "dark",
          statusBarDark: "light",
        },
        tablet: {
          lightUrl: null,
          darkUrl: null,
          bgLight: null,
          bgDark: null,
        },
      },
    });
    expect(parsed.orgSplash?.version).toBe(3);
    expect(parsed.orgSplash?.fitMode).toBe("contain");
    expect(parsed.orgSplash?.mobile.statusBarLight).toBe("dark");
  });

  it("gracefully falls back to null on malformed orgSplash without breaking authentication", () => {
    const parsed = membershipSchema.parse({
      ...BASE_MEMBERSHIP,
      orgSplash: { unexpected: true },
    });
    expect(parsed.orgSplash).toBeNull();
  });
});
