import { describe, expect, it } from "vitest";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";

const CONFIG_PATH = resolve(__dirname, "../../fingerprint.config.cjs");

function loadConfigSourceSkips(env: Record<string, string> = {}): string[] {
  const script = `
    for (const k of Object.keys(process.env)) {
      if (k.startsWith('EXPO_PUBLIC_')) delete process.env[k];
    }
    Object.assign(process.env, JSON.parse(process.argv[1]));
    delete require.cache[require.resolve(${JSON.stringify(CONFIG_PATH)})];
    const cfg = require(${JSON.stringify(CONFIG_PATH)});
    process.stdout.write(JSON.stringify(cfg.sourceSkips));
  `;
  const out = execFileSync(
    process.execPath,
    ["-e", script, JSON.stringify(env)],
    {
      encoding: "utf8",
      env: { ...process.env, ...env },
    },
  );
  return JSON.parse(out);
}

describe("fingerprint.config.cjs sourceSkips", () => {
  it("includes ExpoConfigVersions when EXPO_PUBLIC_XDT_OTA_SELFHOST=1", () => {
    const skips = loadConfigSourceSkips({ EXPO_PUBLIC_XDT_OTA_SELFHOST: "1" });
    expect(skips).toContain("ExpoConfigVersions");
    expect(skips).toContain("PackageJsonAndroidAndIosScriptsIfNotContainRun");
  });

  it("does not include ExpoConfigVersions without the self-host env", () => {
    const skips = loadConfigSourceSkips({});
    expect(skips).not.toContain("ExpoConfigVersions");
    expect(skips).toContain("PackageJsonAndroidAndIosScriptsIfNotContainRun");
  });

  it("ExpoConfigVersions is a valid @expo/fingerprint source skip", () => {
    let SourceSkips: Record<string, unknown>;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      SourceSkips = require("@expo/fingerprint").SourceSkips;
    } catch {
      return;
    }
    expect(SourceSkips).toHaveProperty("ExpoConfigVersions");
  });
});

describe("remote credentials fingerprint boundary", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const config = require(CONFIG_PATH);
  const projectRoot = dirname(CONFIG_PATH);
  const core =
    "../../packages/remote-credentials-native/Sources/CindyRemoteCredentials/";

  it.each(["\n", "\r\n"])(
    "only excludes core files wholly guarded for macOS (%j)",
    (eol) => {
      const files: string[] = config.ignorePaths.filter((path: string) =>
        path.endsWith(".swift"),
      );
      expect(files).toHaveLength(6);
      for (const file of files) {
        const lines = readFileSync(resolve(projectRoot, file), "utf8")
          .trim()
          .replace(/\r?\n/g, eol)
          .split(/\r?\n/);
        expect(lines[0], file).toBe("#if os(macOS)");
        let depth = 0;
        for (const [index, line] of lines.entries()) {
          if (/^\s*#if\b/.test(line)) depth++;
          if (/^\s*#(?:else|elseif)\b/.test(line))
            expect(depth, file).toBeGreaterThan(1);
          if (/^\s*#endif\b/.test(line)) depth--;
          if (index < lines.length - 1) expect(depth, file).toBeGreaterThan(0);
        }
        expect(depth, file).toBe(0);
      }
      const podspec = readFileSync(
        resolve(
          projectRoot,
          "../../packages/remote-credentials-native/CindyRemoteCredentials.podspec",
        ),
        "utf8",
      );
      expect(podspec).toContain(
        "s.source_files = 'Sources/CindyRemoteCredentials/**/*.swift'",
      );
    },
  );

  it.each(["ios", "android"])(
    "%s ignores desktop changes but detects mobile inputs",
    (platform) => {
      const fixture = mkdtempSync(
        join(tmpdir(), "cindy-fingerprint-boundary-"),
      );
      try {
        const mobile = join(fixture, "apps/mobile");
        mkdirSync(mobile, { recursive: true });
        const nativePath = "../../packages/remote-credentials-native";
        const native = resolve(mobile, nativePath);
        mkdirSync(native, { recursive: true });
        cpSync(
          resolve(projectRoot, nativePath, "Sources"),
          join(native, "Sources"),
          { recursive: true },
        );
        cpSync(
          resolve(projectRoot, nativePath, "CindyRemoteCredentials.podspec"),
          join(native, "CindyRemoteCredentials.podspec"),
        );
        const sources = config.extraSources.filter(
          (source: { filePath: string }) =>
            source.filePath.startsWith(nativePath),
        );
        writeFileSync(
          join(mobile, "fingerprint.config.cjs"),
          `module.exports = ${JSON.stringify({ ignorePaths: config.ignorePaths })}`,
        );
        const script = `
        const fs = require('node:fs');
        const path = require('node:path');
        const { normalizeOptionsAsync } = require('@expo/fingerprint/build/Options');
        const { createFingerprintFromSourcesAsync } = require('@expo/fingerprint/build/hash/Hash');
        (async () => {
          const root = process.argv[1];
          const options = await normalizeOptionsAsync(root, { platforms: [process.argv[2]], silent: true });
          const sources = ${JSON.stringify(sources)};
          const hash = async () => (await createFingerprintFromSourcesAsync(sources, root, options)).hash;
          const baseline = await hash();
          const results = {};
          for (const relative of ${JSON.stringify([
            ...config.ignorePaths.filter((path: string) =>
              path.endsWith(".swift"),
            ),
            `${nativePath}/Sources/CredentialHost/main.swift`,
            `${nativePath}/Sources/UnlockInspect/main.swift`,
            `${nativePath}/Sources/DesktopNativeCaller/DesktopNativeCaller.swift`,
            `${core}MobileCredentialClient.swift`,
            `${core}CredentialError.swift`,
            `${core}Resources/credentials.json`,
            `${core}NewSharedInput.swift`,
            `${nativePath}/CindyRemoteCredentials.podspec`,
          ])}) {
            const file = path.resolve(root, relative);
            const original = fs.existsSync(file) ? fs.readFileSync(file) : null;
            fs.appendFileSync(file, '\\n// fingerprint mutation probe\\n');
            results[relative] = (await hash()) === baseline;
            if (original) fs.writeFileSync(file, original); else fs.unlinkSync(file);
          }
          process.stdout.write(JSON.stringify(results));
        })().catch(error => { console.error(error); process.exitCode = 1; });
      `;
        const result = JSON.parse(
          execFileSync(process.execPath, ["-e", script, mobile, platform], {
            cwd: projectRoot,
            encoding: "utf8",
          }),
        ) as Record<string, boolean>;
        for (const [path, unchanged] of Object.entries(result)) {
          const desktopOnly =
            config.ignorePaths.includes(path) ||
            /Sources\/(CredentialHost|UnlockInspect|DesktopNativeCaller)\//.test(
              path,
            );
          expect(unchanged, path).toBe(desktopOnly);
        }
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    },
  );
});

it("changes the native fingerprint when incoming-share resources change", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const config = require(CONFIG_PATH);
  const resources = [
    "plugins/incoming-share-formats.swift",
    "plugins/incoming-share-feedback.swift",
    "plugins/incoming-share-strings.json",
    "plugins/incoming-share-webpage.js",
  ];
  const fixture = mkdtempSync(join(tmpdir(), "cindy-share-fingerprint-"));
  try {
    mkdirSync(join(fixture, "plugins"));
    for (const resource of resources) {
      cpSync(resolve(dirname(CONFIG_PATH), resource), join(fixture, resource));
    }
    const sources = config.extraSources.filter((source: { filePath: string }) => resources.includes(source.filePath));
    const script = `
      const fs = require('node:fs');
      const path = require('node:path');
      const { normalizeOptionsAsync } = require('@expo/fingerprint/build/Options');
      const { createFingerprintFromSourcesAsync } = require('@expo/fingerprint/build/hash/Hash');
      (async () => {
        const root = process.argv[1];
        const options = await normalizeOptionsAsync(root, { platforms: ['ios'], silent: true });
        const hash = async () => (await createFingerprintFromSourcesAsync(${JSON.stringify(sources)}, root, options)).hash;
        const baseline = await hash();
        const changes = [];
        for (const relative of ${JSON.stringify(resources)}) {
          const file = path.join(root, relative);
          const original = fs.readFileSync(file);
          fs.appendFileSync(file, '\\n');
          changes.push((await hash()) !== baseline);
          fs.writeFileSync(file, original);
        }
        process.stdout.write(JSON.stringify(changes));
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `;
    const changed = JSON.parse(execFileSync(process.execPath, ["-e", script, fixture], {
      cwd: dirname(CONFIG_PATH), encoding: "utf8", timeout: 15_000,
    }));
    expect(changed).toEqual(resources.map(() => true));
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

describe("native package build-artifact fingerprint boundary", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const config = require(CONFIG_PATH);

  it.each(["ios", "android"])(
    "%s ignores gitignored native build outputs while detecting real sources",
    (platform) => {
      const fixture = mkdtempSync(join(tmpdir(), "cindy-native-artifacts-fp-"));
      try {
        const mobile = join(fixture, "apps/mobile");
        const agentNet = join(fixture, "packages/agent-net-native");
        const remoteCreds = join(fixture, "packages/remote-credentials-native");
        const maskedView = join(
          fixture,
          "node_modules/@react-native-masked-view/masked-view",
        );
        mkdirSync(mobile, { recursive: true });
        mkdirSync(join(agentNet, "src"), { recursive: true });
        mkdirSync(join(remoteCreds, "Sources/CindyRemoteCredentials"), {
          recursive: true,
        });
        mkdirSync(join(maskedView, "android/src/main"), { recursive: true });
        mkdirSync(join(maskedView, "ios"), { recursive: true });
        writeFileSync(join(agentNet, "Cargo.toml"), '[package]\nname = "agent-net"\n');
        writeFileSync(join(agentNet, "CindyAgentNetNative.podspec"), "Pod::Spec.new {}\n");
        writeFileSync(join(agentNet, "src/lib.rs"), "pub fn init() {}\n");
        writeFileSync(
          join(remoteCreds, "CindyRemoteCredentials.podspec"),
          "Pod::Spec.new {}\n",
        );
        writeFileSync(
          join(remoteCreds, "Sources/CindyRemoteCredentials/Client.swift"),
          "public struct Client {}\n",
        );
        writeFileSync(
          join(maskedView, "android/src/main/AndroidManifest.xml"),
          '<manifest package="org.reactnative.maskedview" />\n',
        );
        writeFileSync(
          join(maskedView, "ios/RNCMaskedView.m"),
          "@implementation RNCMaskedView @end\n",
        );
        writeFileSync(
          join(mobile, "fingerprint.config.cjs"),
          `module.exports = ${JSON.stringify({ ignorePaths: config.ignorePaths })}`,
        );
        const sources = [
          {
            type: "dir",
            filePath: "../../packages/agent-net-native",
            reasons: ["expoAutolinkingIos"],
          },
          {
            type: "dir",
            filePath: "../../packages/remote-credentials-native",
            reasons: ["expoAutolinkingIos"],
          },
          {
            type: "dir",
            filePath: "../../node_modules/@react-native-masked-view/masked-view",
            reasons: ["rncoreAutolinkingIos"],
          },
        ];
        const script = `
          const fs = require('node:fs');
          const path = require('node:path');
          const { normalizeOptionsAsync } = require('@expo/fingerprint/build/Options');
          const { createFingerprintFromSourcesAsync } = require('@expo/fingerprint/build/hash/Hash');
          (async () => {
            const root = process.argv[1];
            const options = await normalizeOptionsAsync(root, { platforms: [process.argv[2]], silent: true });
            const sources = ${JSON.stringify(sources)};
            const hash = async () => (await createFingerprintFromSourcesAsync(sources, root, options)).hash;
            const baseline = await hash();
            const artifacts = [
              '../../packages/agent-net-native/dist/CindyAgentNetNative.xcframework/Info.plist',
              '../../packages/agent-net-native/dist/ios-source-sha256',
              '../../packages/agent-net-native/target/aarch64-apple-ios-sim/release/lib.a',
              '../../packages/agent-net-native/node/target/.rustc_info.json',
              '../../packages/agent-net-native/node/target/aarch64-apple-darwin/release/agent_net_native.node',
              '../../packages/remote-credentials-native/.build/arm64-apple-macosx/release/out',
              '../../node_modules/@react-native-masked-view/masked-view/android/build/outputs/aar/masked-view-release.aar',
              '../../node_modules/@react-native-masked-view/masked-view/android/.gradle/8.10/fileHashes.bin',
              '../../node_modules/@react-native-masked-view/masked-view/android/.cxx/RelWithDebInfo/hash.json',
              '../../node_modules/@react-native-masked-view/masked-view/ios/build/DerivedData/info.plist',
            ];
            for (const rel of artifacts) {
              const target = path.resolve(root, rel);
              fs.mkdirSync(path.dirname(target), { recursive: true });
              fs.writeFileSync(target, 'generated-worktree-specific-bytes\\n');
            }
            const afterArtifacts = await hash();
            const sourceFile = path.resolve(root, '../../packages/agent-net-native/src/lib.rs');
            fs.appendFileSync(sourceFile, '// source edit\\n');
            const afterSourceEdit = await hash();
            const maskedSourceFile = path.resolve(root, '../../node_modules/@react-native-masked-view/masked-view/ios/RNCMaskedView.m');
            fs.appendFileSync(maskedSourceFile, '// ios native edit\\n');
            const afterMaskedEdit = await hash();
            process.stdout.write(JSON.stringify({
              artifactsIgnored: afterArtifacts === baseline,
              sourceDetected: afterSourceEdit !== baseline,
              maskedSourceDetected: afterMaskedEdit !== afterSourceEdit,
            }));
          })().catch(error => { console.error(error); process.exitCode = 1; });
        `;
        const result = JSON.parse(
          execFileSync(process.execPath, ["-e", script, mobile, platform], {
            cwd: dirname(CONFIG_PATH),
            encoding: "utf8",
            timeout: 15_000,
          }),
        ) as {
          artifactsIgnored: boolean;
          sourceDetected: boolean;
          maskedSourceDetected: boolean;
        };
        expect(result.artifactsIgnored).toBe(true);
        expect(result.sourceDetected).toBe(true);
        expect(result.maskedSourceDetected).toBe(true);
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    },
  );
});

describe("mobile native dependency-patches fingerprint boundary", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const config = require(CONFIG_PATH);

  it("includes active mobile native patches and excludes desktop, pure-JS, CLI, and mismatched-version patches", () => {
    const patchPaths: string[] = config
      .readMobileNativePatchSources()
      .map((source: { filePath: string }) => source.filePath);

    expect(patchPaths).toContain("../../dependency-patches/react-native@0.88.1.patch");
    expect(patchPaths).toContain("../../dependency-patches/expo-modules-core@58.0.30.patch");
    expect(patchPaths).toContain("../../dependency-patches/react-native-screens@4.30.1.patch");
    expect(patchPaths).toContain("../../dependency-patches/react-native-reanimated@4.7.1.patch");
    expect(patchPaths).toContain("../../dependency-patches/react-native-gesture-handler@3.3.0.patch");
    expect(patchPaths).toContain("../../dependency-patches/expo-image@58.0.18.patch");

    expect(patchPaths).not.toContain("../../dependency-patches/react-native@0.85.3.patch");
    expect(patchPaths).not.toContain("../../dependency-patches/@electron-forge__plugin-vite@7.11.2.patch");
    expect(patchPaths).not.toContain("../../dependency-patches/@discordjs__ws@1.2.3.patch");
    expect(patchPaths).not.toContain("../../dependency-patches/@earendil-works__pi-ai@0.85.1.patch");
    expect(patchPaths).not.toContain("../../dependency-patches/@expo__cli@58.1.19.patch");
    expect(patchPaths).not.toContain("../../dependency-patches/expo-router@58.0.30.patch");
    expect(patchPaths).not.toContain("../../dependency-patches/sortablejs@1.15.7.patch");
    expect(patchPaths).not.toContain("../../dependency-patches/@legendapp__list@3.3.3.patch");

    const extraPaths = config.extraSources.map(
      (source: { filePath: string }) => source.filePath,
    );
    for (const patchPath of patchPaths) {
      expect(extraPaths).toContain(patchPath);
    }
  });

  it.each(["ios", "android"])(
    "%s detects edits to react-native native dependency patch",
    (platform) => {
      const fixture = mkdtempSync(join(tmpdir(), "cindy-rn-patch-fp-"));
      try {
        const mobile = join(fixture, "apps/mobile");
        const patchDir = join(fixture, "dependency-patches");
        mkdirSync(mobile, { recursive: true });
        mkdirSync(patchDir, { recursive: true });
        writeFileSync(
          join(fixture, "pnpm-workspace.yaml"),
          [
            "patchedDependencies:",
            "  react-native@0.88.1: dependency-patches/react-native@0.88.1.patch",
            "  '@electron-forge/plugin-vite@7.11.2': dependency-patches/@electron-forge__plugin-vite@7.11.2.patch",
            "",
          ].join("\n"),
        );
        writeFileSync(
          join(mobile, "package.json"),
          JSON.stringify({ dependencies: { "react-native": "0.88.1" } }),
        );
        writeFileSync(
          join(patchDir, "react-native@0.88.1.patch"),
          "diff --git a/React/Modal/RCTModalHostViewComponentView.mm b/React/Modal/RCTModalHostViewComponentView.mm\n+__weak __typeof(self) weakSelf = self;\n",
        );
        writeFileSync(
          join(patchDir, "@electron-forge__plugin-vite@7.11.2.patch"),
          "diff --git a/dist/VitePlugin.js b/dist/VitePlugin.js\n+// desktop only\n",
        );
        const sources = config.readMobileNativePatchSources(mobile);
        expect(sources).toEqual([
          {
            type: "file",
            filePath: "../../dependency-patches/react-native@0.88.1.patch",
            reasons: ["mobile native dependency patch"],
          },
        ]);
        const script = `
          const fs = require('node:fs');
          const path = require('node:path');
          const { normalizeOptionsAsync } = require('@expo/fingerprint/build/Options');
          const { createFingerprintFromSourcesAsync } = require('@expo/fingerprint/build/hash/Hash');
          (async () => {
            const root = process.argv[1];
            const options = await normalizeOptionsAsync(root, { platforms: [process.argv[2]], silent: true });
            const sources = ${JSON.stringify(sources)};
            const hash = async () => (await createFingerprintFromSourcesAsync(sources, root, options)).hash;
            const before = await hash();
            fs.appendFileSync(path.resolve(root, '../../dependency-patches/react-native@0.88.1.patch'), '+// native modal tweak\\n');
            const after = await hash();
            process.stdout.write(JSON.stringify({ changed: after !== before }));
          })().catch(error => { console.error(error); process.exitCode = 1; });
        `;
        const result = JSON.parse(
          execFileSync(process.execPath, ["-e", script, mobile, platform], {
            cwd: dirname(CONFIG_PATH),
            encoding: "utf8",
            timeout: 15_000,
          }),
        ) as { changed: boolean };
        expect(result.changed).toBe(true);
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    },
  );
});
