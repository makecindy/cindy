const path = require("node:path");
const { readAlternateIcons } = require("./plugins/with-app-icons");

// Keep beta-only EAS profiles out of the native runtime fingerprint.
// Production profiles remain transparent: any production EAS/app config change
// still changes the fingerprint and must be handled intentionally.
//
// Self-host package versions are release metadata, not native capability. The
// CN and Global self-host packages share app.json, so a buildNumber bump made
// while publishing one region must not change the runtime fingerprint used to
// check the other region. Keep the existing package-script skip and add the
// Expo version skip only for self-host commands (they set this env explicitly),
// leaving EAS/TestFlight fingerprint semantics unchanged.
const sourceSkips = [
  "PackageJsonAndroidAndIosScriptsIfNotContainRun",
  ...(process.env.EXPO_PUBLIC_XDT_OTA_SELFHOST === "1"
    ? ["ExpoConfigVersions"]
    : []),
];

const appIconSources = [
  "manifest.json",
  ...readAlternateIcons().flatMap((icon) =>
    [icon.light, icon.dark].filter(Boolean).map((file) => path.basename(file)),
  ),
].map((file) => `../../packages/maker-shared/app-icons/${file}`);

module.exports = {
  // Hash patched native sources, not just dependency versions.
  preset: "strict",
  sourceSkips,
  // These entry points are outside the iOS podspec's source glob, and these
  // six core files are wholly guarded by #if os(macOS). Keep this an explicit
  // list: new/shared Swift files and Resources must still change the runtime.
  // fingerprintConfig.test.ts checks the platform guards and real hash effects.
  // Adopting this boundary changes legacy hashes once; ship with a planned
  // native release, never label old installations compatible by overriding it.
  ignorePaths: [
    // Native packages referenced by expoAutolinkingIos have their entire
    // package directory hashed. Exclude gitignored build outputs so prebuild
    // (agent-net-native/build-ios.mjs), multibox cache clones, or local SwiftPM
    // builds do not drift the runtime fingerprint or break cross-worktree
    // sim-app-cache reuse. Clean CI/release checkouts never contain these
    // directories, so production/OTA fingerprints stay unchanged.
    "../../packages/agent-net-native/dist/**/*",
    "../../packages/agent-net-native/target/**/*",
    "../../packages/remote-credentials-native/.build/**/*",
    "../../packages/remote-credentials-native/Sources/CredentialHost/**/*",
    "../../packages/remote-credentials-native/Sources/UnlockInspect/**/*",
    "../../packages/remote-credentials-native/Sources/DesktopNativeCaller/**/*",
    ...[
      "CredentialPipeInput",
      "HostCredentialServer",
      "MacCredentialPasswordForm",
      "MacCredentialSecret",
      "MacScreenUnlock",
      "MacSystemAccount",
    ].map(
      (name) =>
        `../../packages/remote-credentials-native/Sources/CindyRemoteCredentials/${name}.swift`,
    ),
  ],
  // These images are compiled into the native catalog, not delivered by Metro.
  extraSources: [
    "cindy-message-square-plus",
    "cindy-link-2",
    "cindy-undo-2",
    "cindy-trash-2",
    "cindy-pencil",
  ]
    .map((name) => ({
      type: "dir",
      filePath: `assets/message-menu/${name}.imageset`,
      reasons: ["native message menu assets"],
    }))
    .concat([
      // Compiled into the iOS asset catalog by plugins/with-app-icons.js. Only
      // the manifest and the artwork it names: the notes and the generation
      // record beside them never reach the binary.
      ...appIconSources.map((filePath) => ({
        type: "file",
        filePath,
        reasons: ["alternate app icon artwork"],
      })),
      ...["Cargo.toml", "Cargo.lock", "src", "include", "CindyAgentNetNative.podspec", "build-ios.mjs", "build-android.mjs"].map((entry) => ({
        type: entry === "src" || entry === "include" ? "dir" : "file",
        filePath: `../../packages/agent-net-native/${entry}`,
        reasons: ["Agent-Net native transport implementation"],
      })),
      { type: "dir", filePath: "../../packages/agent-net-core/src", reasons: ["Agent-Net native state machine"] },
      { type: "file", filePath: "../../packages/agent-net-core/Cargo.toml", reasons: ["Agent-Net native core dependency contract"] },
      // These files are read by config plugins, then compiled/bundled into
      // the share extension. Metro cannot update them on an installed binary.
      ...[
        "plugins/incoming-share-formats.swift",
        "plugins/incoming-share-feedback.swift",
        "plugins/incoming-share-strings.json",
        "plugins/incoming-share-webpage.js",
      ].map((filePath) => ({ type: "file", filePath, reasons: ["incoming share extension native resources"] })),
      {
        type: "dir",
        filePath: "plugins/communication-notifications",
        reasons: ["notification service extension native source"],
      },
      {
        type: "dir",
        filePath: "plugins/notification-content",
        reasons: ["notification content extension native source"],
      },
      {
        type: "dir",
        filePath: "plugins/usage-widgets",
        reasons: ["home-screen widget and action-button control extension native source"],
      },
      {
        type: "dir",
        filePath: "plugins/shortcuts",
        reasons: ["iOS App Intents and App Shortcuts native source and localizations"],
      },
      ...[
        "../desktop/native/menubar/BarlowCondensed-Medium.ttf",
        "../desktop/native/menubar/BarlowCondensed-SemiBold.ttf",
      ].map((filePath) => ({ type: "file", filePath, reasons: ["home-screen widget number font"] })),
      ...[
        "../desktop/src/renderer/assets/bot-presets/cindy.png",
        "../desktop/resources/legacy-teammate-avatars/dash.png",
        "../desktop/resources/legacy-teammate-avatars/lizi.png",
      ].map((filePath) => ({ type: "file", filePath, reasons: ["notification sender portraits"] })),
      {
        type: "dir",
        filePath: "../../packages/remote-credentials-native/Sources",
        reasons: ["remote credentials native core"],
      },
      {
        type: "file",
        filePath:
          "../../packages/remote-credentials-native/CindyRemoteCredentials.podspec",
        reasons: ["remote credentials native dependencies"],
      },
    ]),
  fileHookTransform(source, chunk, isEndOfFile) {
    if (source.type !== "file" || source.filePath !== "eas.json") {
      return chunk;
    }
    return transformEasJson(chunk, isEndOfFile);
  },
};

const easChunks = [];

function transformEasJson(chunk, isEndOfFile) {
  if (chunk != null) easChunks.push(Buffer.from(chunk).toString("utf8"));
  if (!isEndOfFile) {
    return null;
  }

  const eas = stripBetaProfiles(JSON.parse(easChunks.join("")));
  easChunks.length = 0;
  return `${JSON.stringify(eas, null, 2)}\n`;
}

function stripBetaProfiles(eas) {
  if (!eas.build) return eas;
  for (const profileName of Object.keys(eas.build)) {
    if (profileName === "beta-base" || profileName.startsWith("beta-")) {
      delete eas.build[profileName];
    }
  }
  return eas;
}

module.exports.stripBetaProfiles = stripBetaProfiles;
