const fs = require("node:fs");
const path = require("node:path");
const { readAlternateIcons } = require("./plugins/with-app-icons");

const MOBILE_NATIVE_PATCH_FILE_RE =
  /(?:\.(?:m|mm|h|hh|hpp|c|cc|cpp|cxx|swift|kt|kts|java|gradle|podspec|plist|xcprivacy|metal|modulemap)$|(?:^|\/)(?:CMakeLists\.txt|Podfile|AndroidManifest\.xml|app\.plugin\.(?:js|cjs)|expo-module\.config\.json|react-native\.config\.js)$)/i;

const MOBILE_PACKAGE_PREFIXES = [
  "react-native",
  "@react-native",
  "expo-",
  "@expo/",
];

function parsePatchedDependenciesFromYaml(yamlText) {
  const entries = [];
  const lines = String(yamlText ?? "").split(/\r?\n/);
  let inBlock = false;
  for (const rawLine of lines) {
    if (!inBlock) {
      if (/^patchedDependencies:\s*$/.test(rawLine)) {
        inBlock = true;
      }
      continue;
    }
    if (!rawLine.trim() || /^\s*#/.test(rawLine)) continue;
    if (!/^\s+/.test(rawLine)) break;
    const match = rawLine.match(
      /^\s+(?:'([^']+)'|"([^"]+)"|([^:\s]+))\s*:\s*(?:'([^']+)'|"([^"]+)"|([^\s#]+))/,
    );
    if (!match) continue;
    const spec = match[1] ?? match[2] ?? match[3];
    const patchPath = match[4] ?? match[5] ?? match[6];
    if (spec && patchPath) entries.push({ spec, patchPath });
  }
  return entries;
}

function splitPackageSpec(spec) {
  const atIndex = spec.startsWith("@")
    ? spec.indexOf("@", 1)
    : spec.indexOf("@");
  if (atIndex < 0) return { name: spec, version: null };
  return { name: spec.slice(0, atIndex), version: spec.slice(atIndex + 1) };
}

function patchTouchesNativeFiles(patchText) {
  const regex = /^(?:diff --git a\/(.+?) b\/(.+)|\+\+\+ b\/(.+))$/gm;
  let match;
  while ((match = regex.exec(patchText)) !== null) {
    const filePath = match[2] || match[3] || match[1];
    if (filePath && MOBILE_NATIVE_PATCH_FILE_RE.test(filePath)) {
      return true;
    }
  }
  return false;
}

function readMobileNativePatchSources(mobileDir = __dirname) {
  const repoRoot = path.resolve(mobileDir, "../..");
  const workspacePath = path.join(repoRoot, "pnpm-workspace.yaml");
  if (!fs.existsSync(workspacePath)) return [];

  let mobileDeps = {};
  const mobilePkgPath = path.join(mobileDir, "package.json");
  if (fs.existsSync(mobilePkgPath)) {
    const mobilePkg = JSON.parse(fs.readFileSync(mobilePkgPath, "utf8"));
    mobileDeps = {
      ...(mobilePkg.dependencies || {}),
      ...(mobilePkg.devDependencies || {}),
    };
  }

  const entries = parsePatchedDependenciesFromYaml(
    fs.readFileSync(workspacePath, "utf8"),
  );
  const sources = [];
  for (const { spec, patchPath } of entries) {
    const { name, version } = splitPackageSpec(spec);
    const inMobilePkg = Object.prototype.hasOwnProperty.call(mobileDeps, name);
    const matchesPrefix = MOBILE_PACKAGE_PREFIXES.some(
      (prefix) => name === prefix || name.startsWith(prefix),
    );
    if (!inMobilePkg && !matchesPrefix) continue;

    if (inMobilePkg && version) {
      const pinned = String(mobileDeps[name] ?? "").trim();
      if (/^\d+\.\d+\.\d+(?:[-+].+)?$/.test(pinned) && pinned !== version) {
        continue;
      }
    }

    const absPatchPath = path.resolve(repoRoot, patchPath);
    if (!fs.existsSync(absPatchPath)) continue;
    const patchText = fs.readFileSync(absPatchPath, "utf8");
    if (!patchTouchesNativeFiles(patchText)) continue;

    const relFromMobile = path
      .relative(mobileDir, absPatchPath)
      .split(path.sep)
      .join("/");
    sources.push({
      type: "file",
      filePath: relFromMobile,
      reasons: ["mobile native dependency patch"],
    });
  }
  return sources.sort((a, b) => a.filePath.localeCompare(b.filePath));
}

const sourceSkips = [
  "PackageJsonAndroidAndIosScriptsIfNotContainRun",
  ...(process.env.EXPO_PUBLIC_XDT_OTA_SELFHOST === "1"
    ? ["ExpoConfigVersions"]
    : []),
];

const alternateIcons = readAlternateIcons();
const appIconSources = [
  "manifest.json",
  ...alternateIcons.flatMap((icon) =>
    [icon.light, icon.dark].filter(Boolean).map((file) => path.basename(file)),
  ),
]
  .map((file) => `../../packages/maker-shared/app-icons/${file}`)
  .concat(
    alternateIcons.flatMap(({ android }) =>
      [android.legacy, android.layer].map((file) =>
        path.relative(__dirname, file).split(path.sep).join("/"),
      ),
    ),
  );

module.exports = {
  preset: "strict",
  sourceSkips,
  ignorePaths: [
    "../../packages/agent-net-native/dist/**/*",
    "../../packages/agent-net-native/target/**/*",
    "../../packages/agent-net-native/node/target/**/*",
    "../../node_modules/**/android/build/**/*",
    "../../node_modules/**/android/.gradle/**/*",
    "../../node_modules/**/android/.cxx/**/*",
    "../../node_modules/**/ios/build/**/*",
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
      ...readMobileNativePatchSources(),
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
module.exports.readMobileNativePatchSources = readMobileNativePatchSources;
