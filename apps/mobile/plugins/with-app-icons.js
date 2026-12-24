const fs = require("node:fs");
const path = require("node:path");
const {
  AndroidConfig,
  withAndroidManifest,
  withDangerousMod,
  withXcodeProject,
  IOSConfig,
} = require("@expo/config-plugins");

const SOURCE_DIR = path.join(
  __dirname,
  "..",
  "..",
  "..",
  "packages",
  "maker-shared",
  "app-icons",
);

const ANDROID_ARTWORK_DIR = path.join(__dirname, "..", "assets", "app-icons");
const ANDROID_RESOURCE_PREFIX = "ic_launcher_alternate_";
const ANDROID_DEFAULT_NAME = "AppIcon";
const ANDROID_NAME_META_DATA = "app.cindy.appicon.NAME";
const ANDROID_SHORTCUTS_META_DATA = "android.app.shortcuts";
const MAIN_ACTION = "android.intent.action.MAIN";
const LAUNCHER_CATEGORY = "android.intent.category.LAUNCHER";

function readAlternateIcons(sourceDir = SOURCE_DIR) {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(sourceDir, "manifest.json"), "utf8"),
  );
  return manifest.icons
    .filter((icon) => icon.artwork)
    .map((icon) => ({
      name: `AppIcon-${icon.id}`,
      light: path.join(sourceDir, icon.artwork.light),
      dark: icon.artwork.dark ? path.join(sourceDir, icon.artwork.dark) : null,
      android: {
        resource: `${ANDROID_RESOURCE_PREFIX}${icon.id.replaceAll("-", "_")}`,
        legacy: path.join(ANDROID_ARTWORK_DIR, icon.artwork.light),
        layer: path.join(ANDROID_ARTWORK_DIR, "android", icon.artwork.light),
      },
    }));
}

function iconSetContents(icon) {
  const image = (filename, appearances) => ({
    ...(appearances ? { appearances } : {}),
    filename,
    idiom: "universal",
    platform: "ios",
    size: "1024x1024",
  });
  return {
    images: [
      image("light.png"),
      ...(icon.dark
        ? [image("dark.png", [{ appearance: "luminosity", value: "dark" }])]
        : []),
    ],
    info: { author: "expo", version: 1 },
  };
}

function writeIconSets(catalogDir, icons) {
  for (const icon of icons) {
    const setDir = path.join(catalogDir, `${icon.name}.appiconset`);
    fs.rmSync(setDir, { recursive: true, force: true });
    fs.mkdirSync(setDir, { recursive: true });
    fs.copyFileSync(icon.light, path.join(setDir, "light.png"));
    if (icon.dark) fs.copyFileSync(icon.dark, path.join(setDir, "dark.png"));
    fs.writeFileSync(
      path.join(setDir, "Contents.json"),
      `${JSON.stringify(iconSetContents(icon), null, 2)}\n`,
    );
  }
}

function writeAndroidIcons(resDir, icons) {
  const bitmapDir = path.join(resDir, "mipmap-xxxhdpi");
  const adaptiveDir = path.join(resDir, "mipmap-anydpi-v26");
  for (const dir of [bitmapDir, adaptiveDir]) {
    fs.mkdirSync(dir, { recursive: true });
    for (const file of fs.readdirSync(dir)) {
      if (file.startsWith(ANDROID_RESOURCE_PREFIX)) fs.rmSync(path.join(dir, file));
    }
  }
  for (const { android } of icons) {
    fs.copyFileSync(android.legacy, path.join(bitmapDir, `${android.resource}.png`));
    fs.copyFileSync(android.layer, path.join(bitmapDir, `${android.resource}_layer.png`));
    fs.writeFileSync(
      path.join(adaptiveDir, `${android.resource}.xml`),
      `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@mipmap/${android.resource}_layer"/>
    <foreground android:drawable="@android:color/transparent"/>
</adaptive-icon>
`,
    );
  }
}

const hasName = (name) => (entry) => entry?.$?.["android:name"] === name;

function withoutLauncherEntry(filter) {
  const isLauncher =
    filter.action?.some(hasName(MAIN_ACTION)) &&
    filter.category?.some(hasName(LAUNCHER_CATEGORY));
  if (!isLauncher) return [filter];
  const action = filter.action.filter((entry) => !hasName(MAIN_ACTION)(entry));
  if (action.length === 0) return [];
  const category = filter.category.filter((entry) => !hasName(LAUNCHER_CATEGORY)(entry));
  return [{ ...filter, action, category }];
}

function launcherAlias({ name, targetActivity, enabled, icon, roundIcon, metaData }) {
  return {
    $: {
      "android:name": `.${name.replaceAll("-", "_")}`,
      "android:targetActivity": targetActivity,
      "android:enabled": String(enabled),
      "android:exported": "true",
      "android:icon": icon,
      ...(roundIcon ? { "android:roundIcon": roundIcon } : {}),
    },
    "intent-filter": [
      {
        action: [{ $: { "android:name": MAIN_ACTION } }],
        category: [{ $: { "android:name": LAUNCHER_CATEGORY } }],
      },
    ],
    "meta-data": [
      { $: { "android:name": ANDROID_NAME_META_DATA, "android:value": name } },
      ...metaData.map((entry) => ({ $: { ...entry.$ } })),
    ],
  };
}

function configureLauncherAliases(androidManifest, icons) {
  const application = AndroidConfig.Manifest.getMainApplicationOrThrow(androidManifest);
  const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(androidManifest);
  const targetActivity = mainActivity.$["android:name"] ?? ".MainActivity";
  const metaData = (mainActivity["meta-data"] ?? []).filter(hasName(ANDROID_SHORTCUTS_META_DATA));
  if (mainActivity["intent-filter"]) {
    mainActivity["intent-filter"] = mainActivity["intent-filter"].flatMap(withoutLauncherEntry);
  }
  application["activity-alias"] = [
    ...(application["activity-alias"] ?? []).filter(
      (alias) => !alias["meta-data"]?.some(hasName(ANDROID_NAME_META_DATA)),
    ),
    launcherAlias({
      name: ANDROID_DEFAULT_NAME,
      targetActivity,
      enabled: true,
      icon: application.$["android:icon"] ?? "@mipmap/ic_launcher",
      roundIcon: application.$["android:roundIcon"],
      metaData,
    }),
    ...icons.map((icon) =>
      launcherAlias({
        name: icon.name,
        targetActivity,
        enabled: false,
        icon: `@mipmap/${icon.android.resource}`,
        roundIcon: `@mipmap/${icon.android.resource}`,
        metaData,
      }),
    ),
  ];
  return androidManifest;
}

function withAppIcons(config) {
  const icons = readAlternateIcons();
  config = withAndroidManifest(config, (mod) => {
    mod.modResults = configureLauncherAliases(mod.modResults, icons);
    return mod;
  });
  config = withDangerousMod(config, [
    "android",
    async (mod) => {
      writeAndroidIcons(
        path.join(mod.modRequest.platformProjectRoot, "app", "src", "main", "res"),
        icons,
      );
      return mod;
    },
  ]);
  config = withDangerousMod(config, [
    "ios",
    async (mod) => {
      const projectName = IOSConfig.XcodeUtils.getProjectName(
        mod.modRequest.projectRoot,
      );
      writeIconSets(
        path.join(
          mod.modRequest.platformProjectRoot,
          projectName,
          "Images.xcassets",
        ),
        icons,
      );
      return mod;
    },
  ]);
  return withXcodeProject(config, (mod) => {
    const names = icons.map((icon) => icon.name).join(" ");
    const configurations = mod.modResults.pbxXCBuildConfigurationSection();
    for (const entry of Object.values(configurations)) {
      if (entry?.buildSettings?.ASSETCATALOG_COMPILER_APPICON_NAME === undefined)
        continue;
      entry.buildSettings.ASSETCATALOG_COMPILER_ALTERNATE_APPICON_NAMES = `"${names}"`;
    }
    return mod;
  });
}

module.exports = withAppIcons;
module.exports.readAlternateIcons = readAlternateIcons;
module.exports.writeIconSets = writeIconSets;
module.exports.writeAndroidIcons = writeAndroidIcons;
module.exports.configureLauncherAliases = configureLauncherAliases;
