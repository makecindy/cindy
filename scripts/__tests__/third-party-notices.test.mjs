import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import parseSpdxExpression from "spdx-expression-parse";
import * as noticesGenerator from "../generate-third-party-notices.mjs";
import {
  WINDOWS_ANDROID_PLATFORM_TOOLS_TARGETS,
  WINDOWS_CARGO_TARGETS,
  buildLockfileIndex,
  buildWindowsEntries,
  collectCargoClosure,
  collectClosure,
  discoverWorkspaceDirs,
  formatWindowsUpdaterRuntimeNote,
  readAndroidPlatformToolsVersion,
  readWindowsUpdaterRuntimeManifest,
  resolveAndroidPlatformToolsDir,
} from "../generate-third-party-notices.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const noticesDir = path.join(repoRoot, "docs", "legal", "notices");
const artifactNames = [
  "desktop-win",
  "desktop-macos",
  "desktop-linux",
  "mobile-ios",
  "mobile-android",
];

function read(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

test("Solidity preview dependencies are disclosed at their locked versions in desktop distributions", () => {
  const dependencies = [
    ["@replit/codemirror-lang-solidity", "6.0.2"],
    ["highlightjs-solidity", "2.0.6"],
  ];
  for (const artifact of ["desktop-win", "desktop-macos", "desktop-linux"]) {
    const notice = read(`docs/legal/notices/${artifact}.txt`);
    const sbom = JSON.parse(read(`docs/legal/notices/sbom/${artifact}.spdx.json`));
    for (const [name, version] of dependencies) {
      assert.ok(notice.includes(`${name}@${version}`), `${artifact} discloses ${name}`);
      const component = sbom.packages.find(pkg => pkg.name === name);
      assert.ok(component, `${artifact} inventories ${name}`);
      assert.equal(component.versionInfo, version);
      assert.equal(component.licenseDeclared, "MIT");
    }
    assert.ok(notice.includes("JetBrains Mono fonts"));
    assert.ok(notice.includes("Cindy agent-net WebAssembly core"));
  }
  for (const file of ["apps/desktop/resources/THIRD-PARTY-NOTICES.txt", "docs/legal/notices/THIRD-PARTY-NOTICES.txt"]) {
    for (const [name, version] of dependencies) {
      assert.ok(read(file).includes(`${name}@${version}`), `${file} discloses ${name}`);
    }
  }
});

test("speaker models and native inference libraries are disclosed on both clients", () => {
  for (const artifact of artifactNames) {
    const notices = read(`docs/legal/notices/${artifact}.txt`);
    assert.ok(notices.includes("Silero VAD (runtime-downloaded model)"));
    assert.ok(notices.includes("3D-Speaker CAM++ zh-en advanced"));
    assert.ok(notices.includes("ONNX Runtime (native inference library)"));
  }
});

test("Windows input helper dependencies participate in Cargo license collection", () => {
  const source = read("scripts/generate-third-party-notices.mjs");
  assert.ok(source.includes('"windows-gamepad-helper"'));
  assert.ok(source.includes('"windows-micro-helper"'));
});

test("generated artifact notices are platform-scoped and disclose restricted components separately", () => {
  const windows = read("docs/legal/notices/desktop-win.txt");
  const macos = read("docs/legal/notices/desktop-macos.txt");
  const linux = read("docs/legal/notices/desktop-linux.txt");
  const windowsRestricted = read(
    "docs/legal/notices/desktop-win-restricted.txt",
  );
  const macosRestricted = read(
    "docs/legal/notices/desktop-macos-restricted.txt",
  );
  const linuxRestricted = read(
    "docs/legal/notices/desktop-linux-restricted.txt",
  );
  const iosRestricted = read("docs/legal/notices/mobile-ios-restricted.txt");
  const androidRestricted = read(
    "docs/legal/notices/mobile-android-restricted.txt",
  );

  assert.match(windows, /@img\/sharp-win32-x64@/);
  assert.match(windows, /@img\/sharp-win32-arm64@/);
  assert.doesNotMatch(windows, /@img\/sharp-darwin-/);
  assert.match(windows, /SECTION \d+: cargo packages/);
  assert.match(windows, /windows_x86_64_msvc@/);
  assert.match(windows, /windows_aarch64_msvc@/);
  assert.match(windows, /Android SDK Platform-Tools/);
  for (const notice of [windows, macos, linux]) {
    assert.match(notice, /OpenAI Codex CLI \(runtime-downloaded binary\) \d/);
    assert.match(notice, /pi coding agent \(runtime-downloaded binary\) \d/);
    assert.match(notice, /ripgrep \(bundled binary\) \d/);
  }
  assert.match(macos, /@img\/sharp-darwin-/);
  assert.doesNotMatch(macos, /Android SDK Platform-Tools/);
  assert.match(linux, /@img\/sharp-linux-x64@/);
  assert.doesNotMatch(windowsRestricted, /@codesandbox\/nodebox/);
  assert.doesNotMatch(windowsRestricted, /Sustainable Use License/);
  assert.match(windowsRestricted, /Microsoft Visual C\+\+ Runtime/);
  const updaterRuntime = readWindowsUpdaterRuntimeManifest();
  assert.deepEqual(updaterRuntime.architectures, ["x64", "arm64"]);
  assert.equal(updaterRuntime.architecture, "x64/arm64");
  assert.deepEqual(updaterRuntime.manifestPaths, [
    "apps/desktop/resources/cindy-updater-runtime/manifest.json",
    "apps/desktop/native/cindy-updater-runtime/arm64/cindy-updater-runtime/manifest.json",
  ]);
  assert.ok(
    windowsRestricted.includes(formatWindowsUpdaterRuntimeNote(updaterRuntime)),
  );
  assert.match(windowsRestricted, /Windows x64 and arm64 updaters/);
  assert.match(
    windowsRestricted,
    /apps\/desktop\/resources\/cindy-updater-runtime\/manifest\.json \(x64\)/,
  );
  assert.match(
    windowsRestricted,
    /apps\/desktop\/native\/cindy-updater-runtime\/arm64\/cindy-updater-runtime\/manifest\.json \(arm64\)/,
  );
  assert.doesNotMatch(windowsRestricted, /Windows \(x64\/arm64\) updater/);
  assert.match(windowsRestricted, /@anthropic-ai\/claude-agent-sdk-win32-x64@/);
  assert.match(windowsRestricted, /@anthropic-ai\/claude-agent-sdk-win32-arm64@/);
  assert.doesNotMatch(macosRestricted, /Microsoft Visual C\+\+ Runtime/);
  assert.doesNotMatch(linuxRestricted, /Microsoft Visual C\+\+ Runtime/);
  assert.match(iosRestricted, /WeChat OpenSDK for iOS@2\.0\.5/);
  assert.match(iosRestricted, /docs\/legal\/wechat-open-sdk-compliance\.md/);
  assert.match(iosRestricted, /Mobile_App\/agreement\/sdk\.html/);
  assert.doesNotMatch(iosRestricted, /WeChat OpenSDK for Android@6\.8\.38/);
  assert.match(androidRestricted, /WeChat OpenSDK for Android@6\.8\.38/);
  assert.match(androidRestricted, /docs\/legal\/wechat-open-sdk-compliance\.md/);
  assert.match(androidRestricted, /Mobile_App\/agreement\/sdk\.html/);
  assert.doesNotMatch(androidRestricted, /Claude Code CLI@/);
  assert.doesNotMatch(windows, /@codesandbox\/nodebox@0\.1\.8 —/);
});

test("multi-arch desktop notices describe every architecture they ship with", () => {
  const windows = read("docs/legal/notices/desktop-win.txt");
  const windowsSbom = JSON.parse(
    read("docs/legal/notices/sbom/desktop-win.spdx.json"),
  );
  const desktopBundle = read("apps/desktop/resources/THIRD-PARTY-NOTICES.txt");
  const macos = read("docs/legal/notices/desktop-macos.txt");
  const linux = read("docs/legal/notices/desktop-linux.txt");

  assert.match(windows, /Cindy desktop application — Windows x64\/arm64/);
  assert.match(windows, /@img\/sharp-win32-x64 embedded native libraries/);
  assert.match(windows, /@img\/sharp-win32-arm64 embedded native libraries/);
  assert.match(windows, /Prebuilt sharp for use with Windows x64\./);
  assert.match(windows, /Prebuilt sharp for use with Windows 64-bit ARM\./);
  assert.match(desktopBundle, /@img\/sharp-win32-x64 embedded native libraries/);
  assert.match(desktopBundle, /@img\/sharp-win32-arm64 embedded native libraries/);
  assert.match(desktopBundle, /windows_aarch64_msvc@/);
  const windowsSbomNames = new Set(windowsSbom.packages.map((pkg) => pkg.name));
  for (const expectedName of [
    "@img/sharp-win32-x64",
    "@img/sharp-win32-arm64",
    "@img/sharp-win32-x64 embedded native libraries",
    "@img/sharp-win32-arm64 embedded native libraries",
    "windows_x86_64_msvc",
    "windows_aarch64_msvc",
  ]) {
    assert.ok(
      windowsSbomNames.has(expectedName),
      `desktop-win.spdx.json inventories ${expectedName}`,
    );
  }
  assert.match(
    macos,
    /@img\/sharp-libvips-darwin-x64 embedded native libraries/,
  );
  assert.match(
    macos,
    /@img\/sharp-libvips-darwin-arm64 embedded native libraries/,
  );
  assert.match(macos, /for use with sharp on macOS x64\./);
  assert.match(macos, /for use with sharp on macOS 64-bit ARM\./);
  assert.match(
    linux,
    /@img\/sharp-libvips-linux-x64 embedded native libraries/,
  );
  assert.match(
    linux,
    /@img\/sharp-libvips-linux-arm64 embedded native libraries/,
  );
  assert.match(linux, /for use with sharp on Linux \(glibc\) x64\./);
  assert.match(linux, /for use with sharp on Linux \(glibc\) 64-bit ARM\./);
});

test("Windows Cargo and Android Platform-Tools collection handles both x64 and arm64 explicitly", () => {
  assert.deepEqual(WINDOWS_CARGO_TARGETS, [
    "x86_64-pc-windows-msvc",
    "aarch64-pc-windows-msvc",
  ]);
  assert.deepEqual(WINDOWS_ANDROID_PLATFORM_TOOLS_TARGETS, [
    "win32-x64",
    "win32-arm64",
  ]);
  const source = read("scripts/generate-third-party-notices.mjs");
  const signature = source.match(/function collectCargoClosure\(([^)]*)\)/)?.[1];
  assert.ok(signature, "找不到 collectCargoClosure 定义，守卫已失效");
  assert.doesNotMatch(
    signature,
    /=/,
    "collectCargoClosure target 不得有默认值：默认值会让缺 target 的调用只覆盖单一架构",
  );
  assert.throws(
    () => collectCargoClosure("Cargo.toml"),
    /collectCargoClosure\(\) requires an explicit target/,
  );
  assert.equal(
    resolveAndroidPlatformToolsDir("win32-arm64"),
    "apps/android-platform-tools-bin/win32-x64",
  );

  const fixtureRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "cindy-win-notices-"),
  );
  try {
    const x64Dir = path.join(
      fixtureRoot,
      "apps",
      "android-platform-tools-bin",
      "win32-x64",
    );
    fs.mkdirSync(x64Dir, { recursive: true });
    fs.writeFileSync(
      path.join(x64Dir, "source.properties"),
      "Pkg.UserSrc=false\nPkg.Revision=32.0.0\n",
    );
    fs.writeFileSync(path.join(x64Dir, "NOTICE.txt"), "x64 notice\n");

    assert.equal(
      resolveAndroidPlatformToolsDir("win32-arm64", fixtureRoot),
      "apps/android-platform-tools-bin/win32-x64",
    );
    assert.equal(
      readAndroidPlatformToolsVersion(
        resolveAndroidPlatformToolsDir("win32-arm64", fixtureRoot),
        fixtureRoot,
      ),
      "32.0.0",
    );
    const sharedEntries = buildWindowsEntries(fixtureRoot);
    assert.equal(sharedEntries.length, 1);
    assert.equal(
      sharedEntries[0].name,
      "Android SDK Platform-Tools (bundled binaries)",
    );
    assert.equal(sharedEntries[0].version, "32.0.0");
    assert.equal(sharedEntries[0].licenseText, "x64 notice");

    const arm64Dir = path.join(
      fixtureRoot,
      "apps",
      "android-platform-tools-bin",
      "win32-arm64",
    );
    fs.mkdirSync(arm64Dir, { recursive: true });
    fs.writeFileSync(
      path.join(arm64Dir, "source.properties"),
      "Pkg.UserSrc=false\nPkg.Revision=35.0.0\n",
    );
    fs.writeFileSync(path.join(arm64Dir, "NOTICE.txt"), "arm64 notice\n");

    assert.equal(
      resolveAndroidPlatformToolsDir("win32-arm64", fixtureRoot),
      "apps/android-platform-tools-bin/win32-arm64",
    );
    const multiEntries = buildWindowsEntries(fixtureRoot);
    assert.equal(multiEntries.length, 2);
    assert.deepEqual(
      multiEntries.map((entry) => [entry.name, entry.version, entry.licenseText]),
      [
        [
          "Android SDK Platform-Tools (win32-x64 bundled binaries)",
          "32.0.0",
          "x64 notice",
        ],
        [
          "Android SDK Platform-Tools (win32-arm64 bundled binaries)",
          "35.0.0",
          "arm64 notice",
        ],
      ],
    );
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("readWindowsUpdaterRuntimeManifest reads x64-only and multi-arch x64/arm64 manifests", () => {
  const fixtureRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "cindy-win-updater-runtime-"),
  );
  try {
    const x64Dir = path.join(
      fixtureRoot,
      "apps",
      "desktop",
      "resources",
      "cindy-updater-runtime",
    );
    fs.mkdirSync(x64Dir, { recursive: true });
    fs.writeFileSync(
      path.join(x64Dir, "manifest.json"),
      JSON.stringify({ version: "14.44.35211.0", architecture: "x64" }),
    );

    const single = readWindowsUpdaterRuntimeManifest(fixtureRoot);
    assert.equal(single.version, "14.44.35211.0");
    assert.equal(single.architecture, "x64");
    assert.deepEqual(single.architectures, ["x64"]);
    assert.match(
      formatWindowsUpdaterRuntimeNote(single),
      /Windows x64 updater; .*apps\/desktop\/resources\/cindy-updater-runtime\/manifest\.json \(x64\)\./,
    );

    const arm64Dir = path.join(
      fixtureRoot,
      "apps",
      "desktop",
      "native",
      "cindy-updater-runtime",
      "arm64",
      "cindy-updater-runtime",
    );
    fs.mkdirSync(arm64Dir, { recursive: true });
    fs.writeFileSync(
      path.join(arm64Dir, "manifest.json"),
      JSON.stringify({ version: "14.45.35300.0", architecture: "arm64" }),
    );

    const multi = readWindowsUpdaterRuntimeManifest(fixtureRoot);
    assert.equal(multi.version, "14.44.35211.0 / 14.45.35300.0");
    assert.equal(multi.architecture, "x64/arm64");
    assert.deepEqual(multi.architectures, ["x64", "arm64"]);
    assert.match(
      formatWindowsUpdaterRuntimeNote(multi),
      /Windows x64 and arm64 updaters; .*apps\/desktop\/resources\/cindy-updater-runtime\/manifest\.json \(x64\) and apps\/desktop\/native\/cindy-updater-runtime\/arm64\/cindy-updater-runtime\/manifest\.json \(arm64\)\./,
    );
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("mobile notices exclude build-time platform binaries but keep their JS packages", () => {
  for (const artifact of ["mobile-ios", "mobile-android"]) {
    const notices = read(`docs/legal/notices/${artifact}.txt`);
    assert.doesNotMatch(
      notices,
      /^- \S*(?:darwin|linux|win32|musl|freebsd)\S*@/im,
    );
    assert.match(notices, /^- lightningcss@/m);
  }
});

test("collectClosure() refuses to run without an explicit target", () => {
  const source = read("scripts/generate-third-party-notices.mjs");
  const signature = source.match(/function collectClosure\(([^)]*)\)/)?.[1];
  assert.ok(signature, "找不到 collectClosure 定义，守卫已失效");
  assert.doesNotMatch(
    signature,
    /=/,
    "target 不得有默认值：默认值会让缺 target 的调用静默恢复成机器相关行为",
  );
  assert.match(source, /requires an explicit target/);
  assert.match(
    source,
    /os === "linux"\s*\?\s*\["os", "cpu", "libc"\]/,
    "linux 目标未强制 libc：glibc 与 musl 变体会同时进闭包",
  );
  const matchesTarget = source.match(
    /function matchesTarget\([^)]*\)\s*\{[\s\S]*?\n\}/,
  )?.[0];
  assert.ok(matchesTarget, "找不到 matchesTarget 定义，守卫已失效");
  assert.doesNotMatch(matchesTarget, /return true/);
});

test("discoverWorkspaceDirs honors pnpm-workspace.yaml exclusions and skips standalone apps/docs", () => {
  const realWorkspaces = discoverWorkspaceDirs().map((dir) =>
    path.relative(repoRoot, dir).split(path.sep).join("/"),
  );
  assert.ok(realWorkspaces.includes("apps/desktop"));
  assert.ok(realWorkspaces.includes("packages/maker-core"));
  assert.ok(!realWorkspaces.includes("apps/docs"));

  const fixtureRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "cindy-notices-workspaces-"),
  );
  try {
    fs.writeFileSync(
      path.join(fixtureRoot, "pnpm-workspace.yaml"),
      "packages:\n  - apps/*\n  - '!apps/docs'\n  - packages/*\n",
    );
    for (const rel of ["apps/desktop", "apps/docs", "packages/shared"]) {
      const dir = path.join(fixtureRoot, ...rel.split("/"));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({ name: rel }),
      );
    }
    assert.deepEqual(
      discoverWorkspaceDirs(fixtureRoot).map((dir) =>
        path.relative(fixtureRoot, dir).split(path.sep).join("/"),
      ),
      ["apps/desktop", "packages/shared"],
    );
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("collectClosure throws when a locked optional dependency for a supported target is missing and does not climb past repoRoot", () => {
  const outerRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "cindy-notices-lockguard-"),
  );
  try {
    const decoyDir = path.join(
      outerRoot,
      "node_modules",
      "@scope",
      "binding-win32-arm64",
    );
    fs.mkdirSync(decoyDir, { recursive: true });
    fs.writeFileSync(
      path.join(decoyDir, "package.json"),
      JSON.stringify({
        name: "@scope/binding-win32-arm64",
        version: "9.9.9",
        license: "MIT",
        os: ["win32"],
        cpu: ["arm64"],
      }),
    );

    const fixtureRoot = path.join(outerRoot, "repo");
    const appDir = path.join(fixtureRoot, "apps", "desktop");
    const hostPkgDir = path.join(fixtureRoot, "node_modules", "host-pkg");
    const x64BindingDir = path.join(
      fixtureRoot,
      "node_modules",
      "@scope",
      "binding-win32-x64",
    );
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(hostPkgDir, { recursive: true });
    fs.mkdirSync(x64BindingDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, "package.json"),
      JSON.stringify({
        name: "fixture-desktop",
        version: "1.0.0",
        dependencies: { "host-pkg": "1.0.0" },
      }),
    );
    fs.writeFileSync(
      path.join(hostPkgDir, "package.json"),
      JSON.stringify({
        name: "host-pkg",
        version: "1.0.0",
        license: "MIT",
        optionalDependencies: {
          "@scope/binding-win32-x64": "1.0.0",
          "@scope/binding-win32-arm64": "1.0.0",
          "@scope/binding-android-arm64": "1.0.0",
        },
      }),
    );
    fs.writeFileSync(
      path.join(x64BindingDir, "package.json"),
      JSON.stringify({
        name: "@scope/binding-win32-x64",
        version: "1.0.0",
        license: "MIT",
        os: ["win32"],
        cpu: ["x64"],
      }),
    );

    const lockfileIndex = buildLockfileIndex({
      importers: {
        "apps/mobile": {
          optionalDependencies: { "@scope/binding-win32-arm64": "1.0.0" },
        },
        "apps/desktop": {
          dependencies: { "host-pkg": { specifier: "1.0.0", version: "1.0.0" } },
        },
      },
      packages: {
        "host-pkg@1.0.0": {},
        "@scope/binding-win32-x64@1.0.0": { os: ["win32"], cpu: ["x64"] },
        "@scope/binding-win32-arm64@1.0.0": { os: ["win32"], cpu: ["arm64"] },
        "@scope/binding-android-arm64@1.0.0": { os: ["android"], cpu: ["arm64"] },
      },
      snapshots: {
        "host-pkg@1.0.0": {
          optionalDependencies: {
            "@scope/binding-win32-x64": "1.0.0",
            "@scope/binding-win32-arm64": "1.0.0",
            "@scope/binding-android-arm64": "1.0.0",
          },
        },
      },
    });
    const supportedArchitectures = {
      os: ["win32", "darwin", "linux"],
      cpu: ["x64", "arm64"],
      libc: ["glibc"],
    };
    const opts = {
      repoRoot: fixtureRoot,
      lockfileIndex,
      supportedArchitectures,
      projectPackageDirs: new Map(),
    };

    const x64Closure = collectClosure([appDir], { os: "win32", cpu: "x64" }, opts);
    assert.deepEqual(
      x64Closure.packages.map((pkg) => `${pkg.name}@${pkg.version}`),
      ["@scope/binding-win32-x64@1.0.0", "host-pkg@1.0.0"],
    );

    const arm64 = { os: "win32", cpu: "arm64" };
    const missingArm64 =
      /locked optional production dependency for win32\/arm64 is not installed: @scope\/binding-win32-arm64@1\.0\.0/;
    assert.throws(() => collectClosure([appDir], arm64, opts), missingArm64);

    const linkedRoot = path.join(outerRoot, "linked-repo");
    fs.symlinkSync(fixtureRoot, linkedRoot, "junction");
    const linkedApp = path.join(linkedRoot, "apps", "desktop");
    assert.throws(
      () => collectClosure([linkedApp], arm64, { ...opts, repoRoot: linkedRoot }),
      missingArm64,
    );
    assert.throws(
      () => collectClosure([appDir], arm64, { ...opts, stopDir: linkedRoot }),
      missingArm64,
    );

    const mobileSource = path.join(outerRoot, "mobile-source");
    fs.mkdirSync(mobileSource);
    fs.writeFileSync(
      path.join(mobileSource, "package.json"),
      JSON.stringify({
        name: "fixture-mobile",
        version: "1.0.0",
        optionalDependencies: { "@scope/binding-win32-arm64": "1.0.0" },
      }),
    );
    const mobileDir = path.join(fixtureRoot, "apps", "mobile");
    fs.symlinkSync(mobileSource, mobileDir, "junction");
    assert.throws(() => collectClosure([mobileDir], arm64, opts), missingArm64);
    const mobileFromLink = path.join(linkedRoot, "apps", "mobile");
    assert.throws(() => collectClosure([mobileFromLink], arm64, opts), missingArm64);
    const aliasRoot = path.join(outerRoot, "Repo");
    if (!fs.existsSync(aliasRoot)) fs.symlinkSync(fixtureRoot, aliasRoot, "junction");
    const mobileFromAlias = path.join(aliasRoot, "apps", "mobile");
    assert.throws(
      () => collectClosure([mobileFromAlias], arm64, { ...opts, repoRoot: linkedRoot }),
      missingArm64,
    );
    const mobileFromRealRoot = path.join(fs.realpathSync(fixtureRoot), "apps", "mobile");
    assert.throws(
      () => collectClosure([mobileFromRealRoot], arm64, { ...opts, repoRoot: linkedRoot }),
      missingArm64,
    );

    const androidClosure = collectClosure(
      [appDir],
      { os: "android", cpu: "arm64" },
      opts,
    );
    assert.deepEqual(
      androidClosure.packages.map((pkg) => `${pkg.name}@${pkg.version}`),
      ["host-pkg@1.0.0"],
    );
  } finally {
    fs.rmSync(outerRoot, { recursive: true, force: true });
  }
});

test("commercial distributions do not resolve forbidden Sustainable Use dependencies", () => {
  const lockfile = read("pnpm-lock.yaml");
  assert.doesNotMatch(lockfile, /@codesandbox\/nodebox/);
  assert.doesNotMatch(lockfile, /@codesandbox\/sandpack-(?:client|react)/);
});

test("project-owned iOS podspecs declare the repository Apache-2.0 license", () => {
  const podspecs = [
    "xdt-wechat-login/ios/XdtWechatLogin.podspec",
    "xdt-tapdb/ios/XdtTapdb.podspec",
    "xdt-mobile-realtime-audio/ios/XdtMobileRealtimeAudio.podspec",
    "xdt-ios-app-distribution/ios/XdtIosAppDistribution.podspec",
  ];
  for (const relativePath of podspecs) {
    const podspec = read(path.join("apps/mobile/modules", relativePath));
    assert.match(podspec, /:type\s*=>\s*['\"]Apache-2\.0['\"]/);
    assert.match(podspec, /:file\s*=>\s*['\"]\.\.\/\.\.\/\.\.\/\.\.\/\.\.\/LICENSE['\"]/);
    assert.doesNotMatch(podspec, /UNLICENSED/i);
    assert.match(podspec, /https:\/\/github\.com\/makecindy\/cindy\.git/);
  }
});

test("every SPDX document is structurally consistent and has valid license expressions", () => {
  for (const artifact of [...artifactNames, "mobile-harmony"]) {
    const file = path.join(noticesDir, "sbom", `${artifact}.spdx.json`);
    const document = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(document.spdxVersion, "SPDX-2.3");
    assert.equal(document.dataLicense, "CC0-1.0");
    assert.match(
      document.documentNamespace,
      new RegExp(`/spdx/${artifact}/[a-f0-9]{64}$`),
    );
    assert.ok(document.packages.length > 0);

    const packageIds = new Set();
    for (const pkg of document.packages) {
      assert.equal(pkg.filesAnalyzed, false);
      assert.doesNotThrow(
        () => parseSpdxExpression(pkg.licenseDeclared),
        pkg.name,
      );
      assert.equal(pkg.licenseDeclared, pkg.licenseConcluded);
      assert.ok(!packageIds.has(pkg.SPDXID), `duplicate SPDXID: ${pkg.SPDXID}`);
      packageIds.add(pkg.SPDXID);
    }
    assert.equal(document.relationships.length, document.packages.length);
    for (const relationship of document.relationships) {
      assert.equal(relationship.spdxElementId, "SPDXRef-DOCUMENT");
      assert.equal(relationship.relationshipType, "DESCRIBES");
      assert.ok(packageIds.has(relationship.relatedSpdxElement));
    }
  }
});

test("desktop resources include both open-source and restricted disclosures", () => {
  const desktopRestricted = read(
    "apps/desktop/resources/THIRD-PARTY-RESTRICTED.txt",
  );
  const assertProviderBrandingOrder = (noticePath) => {
    const notice = read(noticePath);
    const liteLlmIndex = notice.indexOf("LiteLLM mascot SVG path (adapted)");
    const lobeIndex = notice.indexOf("Lobe Icons SVG paths (vendored)");
    const magpieIndex = notice.indexOf("Magpie SVG mark (adapted)");
    assert.notEqual(liteLlmIndex, -1, `${noticePath} includes the LiteLLM notice`);
    assert.notEqual(lobeIndex, -1, `${noticePath} includes the Lobe Icons notice`);
    assert.notEqual(magpieIndex, -1, `${noticePath} includes the Magpie notice`);
    assert.ok(
      liteLlmIndex < lobeIndex && lobeIndex < magpieIndex,
      `${noticePath} keeps provider branding notices in canonical name order`,
    );
  };
  assert.match(desktopRestricted, /Claude Code CLI@/);
  assert.doesNotMatch(desktopRestricted, /WeChat OpenSDK/);
  assert.match(
    read("apps/desktop/resources/THIRD-PARTY-NOTICES.txt"),
    /sqlite-vec/,
  );
  assert.match(
    read("apps/desktop/resources/THIRD-PARTY-NOTICES.txt"),
    /Lobe Icons SVG paths \(vendored\).*Copyright \(c\) 2023 LobeHub/s,
  );
  assert.match(
    read("apps/desktop/resources/THIRD-PARTY-NOTICES.txt"),
    /LiteLLM mascot SVG path \(adapted\).*Copyright \(c\) 2026 Berri AI/s,
  );
  assert.match(
    read("apps/desktop/resources/THIRD-PARTY-NOTICES.txt"),
    /oh-my-pi Windows Git PATH helpers \(adapted\).*Copyright \(c\) 2025 Mario Zechner.*Copyright \(c\) 2025-2026 Can Bölük/s,
  );
  assert.doesNotMatch(
    read("apps/desktop/resources/THIRD-PARTY-NOTICES.txt"),
    /LiteLLM mascot SVG path \(adapted\) adapted/,
  );
  assertProviderBrandingOrder(
    "apps/desktop/resources/THIRD-PARTY-NOTICES.txt",
  );
  assertProviderBrandingOrder(
    "docs/legal/notices/THIRD-PARTY-NOTICES.txt",
  );
  for (const platform of ["ios", "android"]) {
    const mobileNotice = read(
      `docs/legal/notices/mobile-${platform}.txt`,
    );
    assert.match(
      mobileNotice,
      /LiteLLM mascot SVG path \(adapted\).*Copyright \(c\) 2026 Berri AI/s,
    );
    assert.doesNotMatch(
      mobileNotice,
      /LiteLLM mascot SVG path \(adapted\) adapted/,
    );
    assertProviderBrandingOrder(`docs/legal/notices/mobile-${platform}.txt`);
  }
  assert.ok(
    fs.existsSync(
      path.join(repoRoot, "apps/desktop/cindy-updater/src-tauri/Cargo.lock"),
    ),
  );
});

test("all shipped desktop notices contain the complete pinned OpenCodex license", () => {
  const upstream = JSON.parse(read("packages/model-compat/UPSTREAM.json"));
  const license = read("packages/model-compat/LICENSE.opencodex").replace(/\r\n/g, "\n").trim();
  for (const artifact of ["desktop-win", "desktop-macos", "desktop-linux"]) {
    const notice = read(`docs/legal/notices/${artifact}.txt`).replace(/\r\n/g, "\n");
    assert.ok(notice.includes(license), `${artifact} includes the full MIT text`);
    const sbom = JSON.parse(read(`docs/legal/notices/sbom/${artifact}.spdx.json`));
    const component = sbom.packages.find(pkg => pkg.name === "OpenCodex compatibility sources (vendored)");
    assert.ok(component, `${artifact} inventories OpenCodex`);
    assert.equal(component.versionInfo, upstream.commit);
    assert.equal(component.licenseDeclared, "MIT");
  }
  for (const file of ["apps/desktop/resources/THIRD-PARTY-NOTICES.txt", "docs/legal/notices/THIRD-PARTY-NOTICES.txt"]) {
    const notice = read(file).replace(/\r\n/g, "\n");
    assert.ok(notice.includes(license), `${file} includes the full MIT text`);
    assert.ok(notice.includes(`${upstream.repository}/tree/${upstream.commit}`));
  }
});

test("all shipped desktop notices inventory the bundled skill creator", () => {
  const license = read(
    "apps/desktop/resources/system-skills/cindy-skill-creator/license.txt",
  ).replace(/\r\n/g, "\n").trim();
  for (const artifact of ["desktop-win", "desktop-macos", "desktop-linux"]) {
    const notice = read(`docs/legal/notices/${artifact}.txt`).replace(/\r\n/g, "\n");
    assert.ok(notice.includes(license), `${artifact} includes the Apache text`);
    const sbom = JSON.parse(read(`docs/legal/notices/sbom/${artifact}.spdx.json`));
    const component = sbom.packages.find(pkg => pkg.name === "OpenAI Codex skill-creator (adapted)");
    assert.ok(component, `${artifact} inventories skill-creator`);
    assert.equal(component.versionInfo, "977193486dfe7a88c4dab24abeafe9b754f5b13f");
    assert.equal(component.licenseDeclared, "Apache-2.0");
  }
  for (const file of ["apps/desktop/resources/THIRD-PARTY-NOTICES.txt", "docs/legal/notices/THIRD-PARTY-NOTICES.txt"]) {
    const notice = read(file).replace(/\r\n/g, "\n");
    assert.ok(notice.includes(license), `${file} includes the Apache text`);
    assert.match(notice, /OpenAI Codex skill-creator \(adapted\)/);
  }
});

test("all shipped desktop notices inventory the Skill creator's vendored PyYAML", () => {
  const license = read(
    "apps/desktop/resources/system-skills/cindy-skill-creator/scripts/_vendor/PyYAML-LICENSE.txt",
  ).replace(/\r\n/g, "\n").trim();
  for (const artifact of ["desktop-win", "desktop-macos", "desktop-linux"]) {
    const notice = read(`docs/legal/notices/${artifact}.txt`).replace(/\r\n/g, "\n");
    assert.ok(notice.includes(license), `${artifact} includes the PyYAML MIT text`);
    const sbom = JSON.parse(read(`docs/legal/notices/sbom/${artifact}.spdx.json`));
    const component = sbom.packages.find(
      pkg => pkg.name === "PyYAML (vendored pure-Python runtime)",
    );
    assert.ok(component, `${artifact} inventories PyYAML`);
    assert.equal(component.versionInfo, "6.0.3");
    assert.equal(component.licenseDeclared, "MIT");
  }
  for (const file of ["apps/desktop/resources/THIRD-PARTY-NOTICES.txt", "docs/legal/notices/THIRD-PARTY-NOTICES.txt"]) {
    const notice = read(file).replace(/\r\n/g, "\n");
    assert.ok(notice.includes(license), `${file} includes the PyYAML MIT text`);
    assert.match(notice, /PyYAML \(vendored pure-Python runtime\)/);
  }
});

test("the bundled Skill validator accepts standard multiline YAML without external packages", t => {
  const candidates = [
    ["python3", []],
    ["python", []],
    ["py", ["-3"]],
  ];
  const python = candidates.find(([command, prefix]) => {
    const probe = spawnSync(command, [...prefix, "-S", "-c", "print('cindy-python')"], {
      encoding: "utf8",
    });
    return probe.status === 0 && probe.stdout.trim() === "cindy-python";
  });
  if (!python) {
    t.skip("Python 3 is unavailable");
    return;
  }

  const skillDir = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-skill-validator-"));
  const bundledScriptsDir = path.join(
    repoRoot,
    "apps/desktop/resources/system-skills/cindy-skill-creator/scripts",
  );
  const bytecodeArtifacts = () => {
    const artifacts = [];
    const visit = directory => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const absolute = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "__pycache__") artifacts.push(absolute);
          visit(absolute);
        } else if (entry.name.endsWith(".pyc")) {
          artifacts.push(absolute);
        }
      }
    };
    visit(bundledScriptsDir);
    return artifacts;
  };
  try {
    const printableBoundaries = String.fromCodePoint(
      0xa0,
      0xd7ff,
      0xe000,
      0xfffd,
      0x10000,
      0x10ffff,
    );
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---
name: yaml-regression
description: "Create and update
  skills safely"
metadata:
  owner: "Cindy
    team"
  labels: [creator, validation]
  printable-boundaries: "${printableBoundaries}"
---
# YAML regression
`,
    );
    const [command, prefix] = python;
    const validator = path.join(
      repoRoot,
      "apps/desktop/resources/system-skills/cindy-skill-creator/scripts/quick_validate.py",
    );
    const result = spawnSync(command, [...prefix, "-S", validator, skillDir], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /Skill is valid!/);

    const generator = path.join(bundledScriptsDir, "generate_openai_yaml.py");
    const generated = spawnSync(command, [...prefix, "-S", generator, skillDir], {
      encoding: "utf8",
    });
    assert.equal(generated.status, 0, `${generated.stdout}\n${generated.stderr}`);

    const initializer = path.join(bundledScriptsDir, "init_skill.py");
    const initialized = spawnSync(
      command,
      [...prefix, "-S", initializer, "bytecode-regression", "--path", skillDir],
      { encoding: "utf8" },
    );
    assert.equal(initialized.status, 0, `${initialized.stdout}\n${initialized.stderr}`);

    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: on\ndescription: yes\n---\n# js-yaml scalar compatibility\n",
    );
    const legacyBooleanWords = spawnSync(command, [...prefix, "-S", validator, skillDir], {
      encoding: "utf8",
    });
    assert.equal(
      legacyBooleanWords.status,
      0,
      `${legacyBooleanWords.stdout}\n${legacyBooleanWords.stderr}`,
    );
    assert.match(legacyBooleanWords.stdout, /Skill is valid!/);

    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: yaml-regression\ndescription: true\n---\n",
    );
    const actualBoolean = spawnSync(command, [...prefix, "-S", validator, skillDir], {
      encoding: "utf8",
    });
    assert.notEqual(actualBoolean.status, 0);
    assert.match(actualBoolean.stdout, /Description must be a string, got bool/);

    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: yaml-regression\ndescription: 1e3\n---\n",
    );
    const scientificNumber = spawnSync(command, [...prefix, "-S", validator, skillDir], {
      encoding: "utf8",
    });
    assert.notEqual(scientificNumber.status, 0);
    assert.match(scientificNumber.stdout, /Description must be a string, got float/);

    for (const duplicateKeys of [
      "  true: first\n  TRUE: second",
      "  1: first\n  01: second",
      "  1: first\n  1.0: second",
      '  "true": first\n  true: second',
    ]) {
      fs.writeFileSync(
        path.join(skillDir, "SKILL.md"),
        `---\nname: yaml-regression\ndescription: duplicate keys\nmetadata:\n${duplicateKeys}\n---\n`,
      );
      const duplicate = spawnSync(command, [...prefix, "-S", validator, skillDir], {
        encoding: "utf8",
      });
      assert.notEqual(duplicate.status, 0);
      assert.match(duplicate.stdout, /Duplicate mapping key/);
    }

    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---
name: yaml-regression
description: timestamp keys
metadata:
  2023-01-01: first
  "Sun Jan 01 2023 00:00:00 GMT+0000 (Coordinated Universal Time)": second
---
`,
    );
    const timestampKey = spawnSync(command, [...prefix, "-S", validator, skillDir], {
      encoding: "utf8",
    });
    assert.notEqual(timestampKey.status, 0);
    assert.match(timestampKey.stdout, /Timestamp mapping keys are not supported/);

    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: yaml-regression\ndescription: invalid\0value\n---\n",
    );
    const rejected = spawnSync(command, [...prefix, "-S", validator, skillDir], {
      encoding: "utf8",
    });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stdout, /special characters are not allowed/);
    assert.deepEqual(
      bytecodeArtifacts(),
      [],
      "bundled Python helpers must not mutate the content-addressed Skill with bytecode caches",
    );
  } finally {
    fs.rmSync(skillDir, { recursive: true, force: true });
  }
});

test("shipped Rust native manifests are registered per platform and merged into desktop and mobile artifacts", (t) => {
  const {
    ARTIFACT_CARGO_CONFIGS,
    ANDROID_CARGO_TARGETS,
    IOS_CARGO_TARGETS,
    LINUX_CARGO_TARGETS,
    MACOS_CARGO_TARGETS,
    assertShippedCargoManifestsRegistered,
    collectArtifactCargoClosure,
  } = noticesGenerator;

  assert.ok(ARTIFACT_CARGO_CONFIGS, "ARTIFACT_CARGO_CONFIGS must be exported");
  assert.equal(typeof assertShippedCargoManifestsRegistered, "function");
  assert.equal(typeof collectArtifactCargoClosure, "function");

  assert.deepEqual(MACOS_CARGO_TARGETS, [
    "x86_64-apple-darwin",
    "aarch64-apple-darwin",
  ]);
  assert.deepEqual(LINUX_CARGO_TARGETS, [
    "x86_64-unknown-linux-gnu",
    "aarch64-unknown-linux-gnu",
  ]);
  assert.deepEqual(IOS_CARGO_TARGETS, ["aarch64-apple-ios"]);
  assert.deepEqual(ANDROID_CARGO_TARGETS, [
    "aarch64-linux-android",
    "armv7-linux-androideabi",
    "i686-linux-android",
    "x86_64-linux-android",
  ]);

  const toRel = (manifestPath) =>
    path.relative(repoRoot, manifestPath).split(path.sep).join("/");
  const expectedByArtifact = {
    "desktop-win": [
      "apps/remote-daemon/native-media/Cargo.toml",
      "apps/remote-daemon/native-windows/Cargo.toml",
      "packages/agent-net-native/node/Cargo.toml",
      "apps/desktop/native/region-screenshot/windows-snapshot/Cargo.toml",
    ],
    "desktop-macos": [
      "apps/remote-daemon/native-media/Cargo.toml",
      "packages/agent-net-native/node/Cargo.toml",
    ],
    "desktop-linux": [
      "apps/remote-daemon/native-media/Cargo.toml",
      "packages/agent-net-native/node/Cargo.toml",
    ],
    "mobile-ios": ["packages/agent-net-native/Cargo.toml"],
    "mobile-android": ["packages/agent-net-native/Cargo.toml"],
  };
  for (const [artifact, expectedManifests] of Object.entries(expectedByArtifact)) {
    const config = ARTIFACT_CARGO_CONFIGS[artifact];
    assert.ok(config, `missing Cargo config for ${artifact}`);
    const registered = new Set(config.manifests.map(toRel));
    for (const relManifest of expectedManifests) {
      assert.ok(
        registered.has(relManifest),
        `${artifact} Cargo config missing ${relManifest}`,
      );
    }
  }

  assert.doesNotThrow(() => assertShippedCargoManifestsRegistered());
  assert.throws(
    () =>
      assertShippedCargoManifestsRegistered({
        ...ARTIFACT_CARGO_CONFIGS,
        "desktop-macos": {
          targets: MACOS_CARGO_TARGETS,
          manifests: [],
        },
      }),
    /desktop-macos: apps\/remote-daemon\/native-media\/Cargo\.toml/,
  );

  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-fake-cargo-"));
  const logFile = path.join(fixtureDir, "invocations.jsonl");
  const fakeCargoScript = path.join(fixtureDir, "fake-cargo.mjs");
  t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));
  fs.writeFileSync(
    fakeCargoScript,
    `import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const manifest = args[args.indexOf("--manifest-path") + 1];
const target = args[args.indexOf("--filter-platform") + 1];
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ manifest, target }) + "\\n");
const lockPath = path.join(path.dirname(manifest), "Cargo.lock");
const lock = fs.readFileSync(lockPath, "utf8").replace(/\\r\\n/g, "\\n");
const rawPkgs = [];
for (const block of lock.split(/\\n\\[\\[package\\]\\]\\n/).slice(1)) {
  const name = /^name = "([^"]+)"/m.exec(block)?.[1];
  const version = /^version = "([^"]+)"/m.exec(block)?.[1];
  const source = /^source = "([^"]+)"/m.exec(block)?.[1] ?? null;
  if (name && version) rawPkgs.push({ name, version, source });
}
const rootToml = fs.readFileSync(manifest, "utf8").replace(/\\r\\n/g, "\\n");
const rootName = /^name\\s*=\\s*"([^"]+)"/m.exec(rootToml)?.[1] ?? rawPkgs[0]?.name;
const root = rawPkgs.find((p) => p.name === rootName) ?? rawPkgs[0];
const rootId = \`\${root.name} \${root.version}\`;
const packages = rawPkgs.map((p) => {
  const isLocal = p.source === null;
  const isVendored = p.name === "webrtc-ice";
  const manifestPath = isVendored
    ? path.join(path.dirname(manifest), "vendor", "webrtc-ice", "Cargo.toml")
    : isLocal && p.name === "agent-net-core"
      ? path.resolve(${JSON.stringify(repoRoot)}, "packages", "agent-net-core", "Cargo.toml")
      : isLocal && p.name === "cindy-agent-net-native"
        ? path.resolve(${JSON.stringify(repoRoot)}, "packages", "agent-net-native", "Cargo.toml")
        : manifest;
  return {
    id: \`\${p.name} \${p.version}\`,
    name: p.name,
    version: p.version,
    source: p.source,
    publish: isLocal && !isVendored ? [] : null,
    license: p.name === "webpki-roots" ? "CDLA-Permissive-2.0" : "Apache-2.0 OR MIT",
    manifest_path: manifestPath,
  };
});
const nodes = [
  {
    id: rootId,
    deps: packages
      .filter((p) => p.id !== rootId)
      .map((p) => ({ pkg: p.id, dep_kinds: [{ kind: null }] })),
  },
  ...packages.filter((p) => p.id !== rootId).map((p) => ({ id: p.id, deps: [] })),
];
process.stdout.write(JSON.stringify({ packages, resolve: { root: rootId, nodes } }));
`,
  );

  const cargoCommand = [process.execPath, fakeCargoScript];
  for (const artifact of ["desktop-win", "desktop-macos", "desktop-linux"]) {
    const closure = collectArtifactCargoClosure(artifact, { cargoCommand });
    const names = new Set(closure.packages.map((pkg) => pkg.name));
    for (const crateName of [
      "openh264",
      "rusty-opus",
      "webpki-roots",
      "ring",
      "x25519-dalek",
      "webrtc-ice",
    ]) {
      assert.ok(names.has(crateName), `${artifact} Cargo closure missing ${crateName}`);
    }
    assert.ok(!names.has("agent-net-core"), `${artifact} should skip first-party agent-net-core`);
    assert.ok(
      !names.has("cindy-agent-net-native"),
      `${artifact} should skip first-party cindy-agent-net-native`,
    );
  }
  for (const artifact of ["mobile-ios", "mobile-android"]) {
    const closure = collectArtifactCargoClosure(artifact, { cargoCommand });
    const names = new Set(closure.packages.map((pkg) => pkg.name));
    for (const crateName of ["ring", "x25519-dalek"]) {
      assert.ok(names.has(crateName), `${artifact} Cargo closure missing ${crateName}`);
    }
    assert.ok(!names.has("agent-net-core"), `${artifact} should skip first-party agent-net-core`);
  }

  const invocations = fs
    .readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const invokedTargets = new Set(invocations.map((item) => item.target));
  for (const target of [
    ...WINDOWS_CARGO_TARGETS,
    ...MACOS_CARGO_TARGETS,
    ...LINUX_CARGO_TARGETS,
    ...IOS_CARGO_TARGETS,
    ...ANDROID_CARGO_TARGETS,
  ]) {
    assert.ok(invokedTargets.has(target), `expected cargo metadata for target ${target}`);
  }
});

test("generated desktop and mobile notices and SBOMs disclose shipped Rust native crate closures", () => {
  for (const artifact of ["desktop-win", "desktop-macos", "desktop-linux"]) {
    const notice = read(`docs/legal/notices/${artifact}.txt`);
    const sbom = JSON.parse(read(`docs/legal/notices/sbom/${artifact}.spdx.json`));
    const sbomNames = new Set(sbom.packages.map((pkg) => pkg.name));
    assert.match(notice, /SECTION \d+: cargo packages/, `${artifact} has cargo section`);
    for (const crateName of [
      "openh264",
      "rusty-opus",
      "webpki-roots",
      "ring",
      "x25519-dalek",
      "webrtc-ice",
    ]) {
      assert.match(
        notice,
        new RegExp(`^- ${crateName}@`, "m"),
        `${artifact} notice discloses ${crateName}`,
      );
      assert.ok(sbomNames.has(crateName), `${artifact} SBOM inventories ${crateName}`);
    }
    assert.doesNotMatch(notice, /^- agent-net-core@/m);
    assert.doesNotMatch(notice, /^- cindy-agent-net-native@/m);
  }
  for (const artifact of ["mobile-ios", "mobile-android"]) {
    const notice = read(`docs/legal/notices/${artifact}.txt`);
    const sbom = JSON.parse(read(`docs/legal/notices/sbom/${artifact}.spdx.json`));
    const sbomNames = new Set(sbom.packages.map((pkg) => pkg.name));
    assert.match(notice, /SECTION \d+: cargo packages/, `${artifact} has cargo section`);
    for (const crateName of ["ring", "x25519-dalek"]) {
      assert.match(
        notice,
        new RegExp(`^- ${crateName}@`, "m"),
        `${artifact} notice discloses ${crateName}`,
      );
      assert.ok(sbomNames.has(crateName), `${artifact} SBOM inventories ${crateName}`);
    }
    assert.doesNotMatch(notice, /^- agent-net-core@/m);
  }
  for (const file of [
    "apps/desktop/resources/THIRD-PARTY-NOTICES.txt",
    "docs/legal/notices/THIRD-PARTY-NOTICES.txt",
  ]) {
    const notice = read(file);
    for (const crateName of [
      "openh264",
      "rusty-opus",
      "webpki-roots",
      "ring",
      "x25519-dalek",
    ]) {
      assert.match(
        notice,
        new RegExp(`^- ${crateName}@`, "m"),
        `${file} discloses ${crateName}`,
      );
    }
  }
});
