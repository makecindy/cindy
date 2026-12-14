const path = require("node:path");
const { readAlternateIcons } = require("./plugins/with-app-icons");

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
  preset: "strict",
  sourceSkips,
  ignorePaths: [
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
        "assets/bot-presets/cindy.webp",
        "assets/bot-presets/dash.webp",
        "assets/bot-presets/lizi.webp",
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
