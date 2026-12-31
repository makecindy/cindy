import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { anyMatchAsync, everyMatchAsync } = require("@expo/cli/build/src/utils/glob");
const cwd = fileURLToPath(new URL("../../", import.meta.url));
const pattern = "{package,tsconfig}.json";

describe("Expo CLI file matching", () => {
  it("returns just one of the files matched by the full search", async () => {
    const matches = await everyMatchAsync(pattern, { cwd });
    expect(matches.sort()).toEqual(["package.json", "tsconfig.json"]);
    const first = await anyMatchAsync(pattern, { cwd });
    expect(first).toHaveLength(1);
    expect(matches).toContain(first[0]);
  });

  it("returns an empty array when all matches are ignored", async () => {
    await expect(anyMatchAsync(pattern, { cwd, ignore: "*.json" })).resolves.toEqual([]);
  });

  it("propagates cancellation instead of reporting no matches", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(anyMatchAsync(pattern, { cwd, signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
  });
});
