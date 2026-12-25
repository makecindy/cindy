import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

const packageDir = dirname(
  createRequire(import.meta.url).resolve("expo-keep-awake/package.json"),
);

function packageSource(relativePath: string): string {
  return readFileSync(join(packageDir, relativePath), "utf8").replace(
    /\r\n/g,
    "\n",
  );
}

describe("keepScreenAwake native module contract", () => {
  const ourSource = readFileSync(
    join(process.cwd(), "src/platform/keepScreenAwake.ts"),
    "utf8",
  );

  it("calls the same native module and methods the installed expo-keep-awake JS wrapper calls", () => {
    const wrapper = packageSource("build/index.js");

    expect(packageSource("build/ExpoKeepAwake.js")).toContain(
      "requireNativeModule('ExpoKeepAwake')",
    );
    expect(wrapper).toContain("ExpoKeepAwake.activate?.(tag)");
    expect(wrapper).toContain("ExpoKeepAwake.deactivate?.(tag)");
    expect(ourSource).toContain("requireOptionalNativeModule<KeepAwakeNativeModule>('ExpoKeepAwake')");
    expect(ourSource).toContain("native?.activate(tag)");
    expect(ourSource).toContain("native?.deactivate(tag)");
  });

  it("matches the methods the installed iOS native module actually exports", () => {
    const swift = packageSource("ios/KeepAwakeModule.swift");

    expect(swift).toContain('Name("ExpoKeepAwake")');
    expect(swift).toContain('AsyncFunction("activate")');
    expect(swift).toContain('AsyncFunction("deactivate")');
    expect(swift).not.toContain('AsyncFunction("activateKeepAwakeAsync")');
  });

  it("matches the methods the installed Android native module actually exports", () => {
    const kotlin = packageSource(
      "android/src/main/java/expo/modules/keepawake/KeepAwakeModule.kt",
    );

    expect(kotlin).toContain('Name("ExpoKeepAwake")');
    expect(kotlin).toContain('AsyncFunction("activate")');
    expect(kotlin).toContain('AsyncFunction("deactivate")');
    expect(kotlin).not.toContain('AsyncFunction("activateKeepAwakeAsync")');
  });
});
