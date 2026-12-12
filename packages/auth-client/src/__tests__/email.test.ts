import { describe, expect, it } from "vitest";

import { isValidEmail } from "../index.js";

describe("isValidEmail", () => {
  it("accepts well-formed addresses", () => {
    for (const ok of [
      "a@b.co",
      "sam@example.com",
      "user.name+tag@sub.domain.io",
      "USER@EXAMPLE.COM",
      "x_y@z-w.com",
    ]) {
      expect(isValidEmail(ok)).toBe(true);
    }
  });

  it("rejects the design's malformed samples and other bad shapes", () => {
    for (const bad of [
      "2222@",
      "Sam@",
      "",
      "   ",
      "plainstring",
      "@example.com",
      "user@domain",
      "user@domain.",
      "user@@example.com",
      "user @example.com",
      "user@ex ample.com",
    ]) {
      expect(isValidEmail(bad)).toBe(false);
    }
  });

  it("trims surrounding whitespace before judging", () => {
    expect(isValidEmail("  sam@example.com  ")).toBe(true);
    expect(isValidEmail("\tuser@ex.io\n")).toBe(true);
  });
});
