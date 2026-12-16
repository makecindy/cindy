const fs = require('node:fs');
const path = require('node:path');
const plist = require('@expo/plist');
const { withInfoPlist, withXcodeProject } = require('@expo/config-plugins');

const TARGET = 'CindyWatch';
const WIDGETS_TARGET = 'CindyWatchWidgets';
const APP_GROUPS = 'com.apple.security.application-groups';
const HEALTHKIT = 'com.apple.developer.healthkit';
const WATCH_URL_SCHEME = 'cindywatch';
const TASK_ACTIVITY_TYPE = 'app.cindy.task';
const ASSETS = 'Assets.xcassets';
const APP_STRINGS = ['Localizable.strings', 'AppShortcuts.strings', 'InfoPlist.strings'];
const WIDGET_STRINGS = ['Localizable.strings'];
const LOCALIZATIONS = [
  'en.lproj',
  'zh-Hans.lproj',
  'zh-Hant.lproj',
  'ja.lproj',
  'ko.lproj',
  'de.lproj',
  'es.lproj',
  'fr.lproj',
  'pt-BR.lproj',
  'pt-PT.lproj',
  'id.lproj',
];

const WATCH_SOURCES = [
  'CindyWatchApp.swift',
  'WatchTaskViews.swift',
  'WatchTaskNotifications.swift',
  'WatchBriefing.swift',
  'WatchIntents.swift',
  'WatchResultReader.swift',
  'WatchVoiceController.swift',
  'WatchVoiceAudioEngine.swift',
  'WatchStandaloneRelayClient.swift',
  'WatchComplicationStore.swift',
];
const SHARED_CORE_SOURCES = [
  'CindyWatchHostContract.swift',
  'CindyWatchTaskCore.swift',
  'CindyWatchVoiceCodec.swift',
  'CindyWatchVoiceSessionState.swift',
  'CindyWatchVoiceStandalone.swift',
];
const WIDGET_SOURCES = [
  'CindyWatchComplication.swift',
  'WatchComplicationStore.swift',
];

function appGroupOf(config) {
  return `group.${config.ios.bundleIdentifier}`;
}

function watchBundleIdOf(config) {
  return `${config.ios.bundleIdentifier}.watchkitapp`;
}

function watchWidgetsBundleIdOf(config) {
  return `${watchBundleIdOf(config)}.widgets`;
}

function watchEntitlements(config) {
  return {
    [APP_GROUPS]: [appGroupOf(config)],
  };
}

function watchAppEntitlements(config) {
  return { ...watchEntitlements(config), [HEALTHKIT]: true };
}

function watchAppInfo(config) {
  return {
    CFBundleDisplayName: 'Cindy',
    CFBundleIdentifier: '$(PRODUCT_BUNDLE_IDENTIFIER)',
    CFBundleExecutable: '$(EXECUTABLE_NAME)',
    CFBundleName: '$(PRODUCT_NAME)',
    CFBundlePackageType: 'APPL',
    CFBundleShortVersionString: '$(MARKETING_VERSION)',
    CFBundleVersion: '$(CURRENT_PROJECT_VERSION)',
    CindyAppGroupId: appGroupOf(config),
    CFBundleURLTypes: [
      {
        CFBundleURLName: watchBundleIdOf(config),
        CFBundleURLSchemes: [WATCH_URL_SCHEME],
      },
    ],
    WKApplication: true,
    WKRunsIndependentlyOfCompanionApp: true,
    WKCompanionAppBundleIdentifier: config.ios.bundleIdentifier,
    WKBackgroundModes: ['audio'],
    NSMicrophoneUsageDescription:
      'Cindy needs microphone access on Apple Watch for realtime voice chat.',
    NSHealthShareUsageDescription:
      'Shows your sleep and activity in the morning briefing on this watch only. Cindy does not store or send it.',
    NSUserActivityTypes: [TASK_ACTIVITY_TYPE],
  };
}

function watchWidgetsInfo(config) {
  return {
    CFBundleDisplayName: 'Cindy',
    CFBundleIdentifier: '$(PRODUCT_BUNDLE_IDENTIFIER)',
    CFBundleExecutable: '$(EXECUTABLE_NAME)',
    CFBundleName: '$(PRODUCT_NAME)',
    CFBundlePackageType: 'XPC!',
    CFBundleShortVersionString: '$(MARKETING_VERSION)',
    CFBundleVersion: '$(CURRENT_PROJECT_VERSION)',
    CindyAppGroupId: appGroupOf(config),
    NSExtension: {
      NSExtensionPointIdentifier: 'com.apple.widgetkit-extension',
    },
  };
}

function ensureTarget(project, name, productType, bundleId, sources, resources) {
  let target = Object.entries(project.pbxNativeTargetSection()).find(
    ([key, value]) => !key.endsWith('_comment') && value.name?.replaceAll('"', '') === name,
  );
  if (!target) {
    const added = project.addTarget(name, productType, name, bundleId);
    target = [added.uuid, added.pbxNativeTarget];
    project.addBuildPhase(
      sources.map((file) => `${name}/${file}`),
      'PBXSourcesBuildPhase',
      'Sources',
      added.uuid,
    );
    project.addBuildPhase([], 'PBXFrameworksBuildPhase', 'Frameworks', added.uuid);
    project.addBuildPhase(
      resources.map((file) => `${name}/${file}`),
      'PBXResourcesBuildPhase',
      'Resources',
      added.uuid,
    );
    for (const [key, file] of Object.entries(project.pbxFileReferenceSection())) {
      if (!key.endsWith('_comment') && String(file.path ?? '').replaceAll('"', '').endsWith('.lproj')) {
        file.lastKnownFileType = 'folder';
      }
    }
  }
  const [targetUuid, nativeTarget] = target;
  for (const file of sources) {
    const sourcePath = `${name}/${file}`;
    if (!project.hasFile(sourcePath)) {
      project.addSourceFile(sourcePath, { target: targetUuid });
    }
  }
  return { targetUuid, nativeTarget };
}

function applyWatchBuildSettings(project, nativeTarget, settingsPatch) {
  const configurations =
    project.pbxXCConfigurationList()[nativeTarget.buildConfigurationList].buildConfigurations;
  for (const item of configurations) {
    const settings = project.pbxXCBuildConfigurationSection()[item.value].buildSettings;
    Object.assign(settings, settingsPatch);
  }
}

function copyStrings(from, to, files) {
  for (const folder of LOCALIZATIONS) {
    fs.rmSync(path.join(to, folder), { recursive: true, force: true });
    fs.mkdirSync(path.join(to, folder), { recursive: true });
    for (const file of files) fs.copyFileSync(path.join(from, folder, file), path.join(to, folder, file));
  }
}

function writeAppIcon(config, watchDir, projectRoot) {
  const iconDir = path.join(watchDir, ASSETS, 'AppIcon.appiconset');
  const author = { author: 'expo', version: 1 };
  fs.rmSync(path.join(watchDir, ASSETS), { recursive: true, force: true });
  fs.mkdirSync(iconDir, { recursive: true });
  fs.writeFileSync(path.join(watchDir, ASSETS, 'Contents.json'), JSON.stringify({ info: author }));
  const icon = typeof config.ios.icon === 'string' ? config.ios.icon : config.icon;
  if (icon) fs.copyFileSync(path.resolve(projectRoot, icon), path.join(iconDir, 'AppIcon.png'));
  const image = { idiom: 'universal', platform: 'watchos', size: '1024x1024', ...(icon ? { filename: 'AppIcon.png' } : {}) };
  fs.writeFileSync(path.join(iconDir, 'Contents.json'), JSON.stringify({ images: [image], info: author }));
}

function configureWatchProject(project, config, platformRoot, projectRoot) {
  const watchBundleId = watchBundleIdOf(config);
  const widgetsBundleId = watchWidgetsBundleIdOf(config);
  const watchDir = path.join(platformRoot, TARGET);
  const widgetsDir = path.join(platformRoot, WIDGETS_TARGET);
  const watchPluginDir = path.join(__dirname, 'watch-voice');
  const sharedModuleDir = path.join(projectRoot, 'modules/cindy-watch-voice/ios');

  fs.mkdirSync(watchDir, { recursive: true });
  for (const file of WATCH_SOURCES) {
    fs.copyFileSync(path.join(watchPluginDir, file), path.join(watchDir, file));
  }
  for (const file of SHARED_CORE_SOURCES) {
    fs.copyFileSync(path.join(sharedModuleDir, file), path.join(watchDir, file));
  }
  fs.writeFileSync(path.join(watchDir, 'Info.plist'), plist.default.build(watchAppInfo(config)));
  fs.writeFileSync(
    path.join(watchDir, `${TARGET}.entitlements`),
    plist.default.build(watchAppEntitlements(config)),
  );
  copyStrings(watchPluginDir, watchDir, APP_STRINGS);
  writeAppIcon(config, watchDir, projectRoot);

  fs.mkdirSync(widgetsDir, { recursive: true });
  for (const file of WIDGET_SOURCES) {
    fs.copyFileSync(path.join(watchPluginDir, file), path.join(widgetsDir, file));
  }
  fs.writeFileSync(
    path.join(widgetsDir, 'Info.plist'),
    plist.default.build(watchWidgetsInfo(config)),
  );
  fs.writeFileSync(
    path.join(widgetsDir, `${WIDGETS_TARGET}.entitlements`),
    plist.default.build(watchEntitlements(config)),
  );
  copyStrings(watchPluginDir, widgetsDir, WIDGET_STRINGS);

  const { objects } = project.hash.project;
  objects.PBXTargetDependency ??= {};
  objects.PBXContainerItemProxy ??= {};

  const allWatchSources = [...WATCH_SOURCES, ...SHARED_CORE_SOURCES];
  const watchTarget = ensureTarget(project, TARGET, 'watch2_app', watchBundleId, allWatchSources, [
    ASSETS,
    ...LOCALIZATIONS,
  ]);
  const widgetsTarget = ensureTarget(
    project,
    WIDGETS_TARGET,
    'watch2_extension',
    widgetsBundleId,
    WIDGET_SOURCES,
    LOCALIZATIONS,
  );
  watchTarget.nativeTarget.productType = '"com.apple.product-type.application"';
  widgetsTarget.nativeTarget.productType = '"com.apple.product-type.app-extension"';

  const commonSettings = {
    CODE_SIGN_STYLE: 'Automatic',
    SDKROOT: 'watchos',
    SWIFT_VERSION: '5.9',
    WATCHOS_DEPLOYMENT_TARGET: '10.0',
    TARGETED_DEVICE_FAMILY: '"4"',
    SKIP_INSTALL: 'YES',
    CURRENT_PROJECT_VERSION: `"${config.ios.buildNumber ?? '1'}"`,
    MARKETING_VERSION: `"${config.version ?? '1.0'}"`,
    GENERATE_INFOPLIST_FILE: 'NO',
    ...(config.ios.appleTeamId ? { DEVELOPMENT_TEAM: config.ios.appleTeamId } : {}),
  };

  applyWatchBuildSettings(project, watchTarget.nativeTarget, {
    ...commonSettings,
    PRODUCT_BUNDLE_IDENTIFIER: `"${watchBundleId}"`,
    INFOPLIST_FILE: `"${TARGET}/Info.plist"`,
    CODE_SIGN_ENTITLEMENTS: `"${TARGET}/${TARGET}.entitlements"`,
    ASSETCATALOG_COMPILER_APPICON_NAME: 'AppIcon',
  });

  applyWatchBuildSettings(project, widgetsTarget.nativeTarget, {
    ...commonSettings,
    PRODUCT_BUNDLE_IDENTIFIER: `"${widgetsBundleId}"`,
    INFOPLIST_FILE: `"${WIDGETS_TARGET}/Info.plist"`,
    CODE_SIGN_ENTITLEMENTS: `"${WIDGETS_TARGET}/${WIDGETS_TARGET}.entitlements"`,
    APPLICATION_EXTENSION_API_ONLY: 'YES',
  });

  return project;
}

function registerEasWatchExtensions(config) {
  const experimental = config.extra?.eas?.build?.experimental ?? {};
  const existing = (experimental.ios?.appExtensions ?? []).filter(
    (item) => item.targetName !== TARGET && item.targetName !== WIDGETS_TARGET,
  );
  const entitlements = watchEntitlements(config);
  return {
    ...config,
    extra: {
      ...config.extra,
      eas: {
        ...config.extra?.eas,
        build: {
          ...config.extra?.eas?.build,
          experimental: {
            ...experimental,
            ios: {
              ...experimental.ios,
              appExtensions: [
                ...existing,
                {
                  targetName: TARGET,
                  bundleIdentifier: watchBundleIdOf(config),
                  entitlements: watchAppEntitlements(config),
                },
                {
                  targetName: WIDGETS_TARGET,
                  bundleIdentifier: watchWidgetsBundleIdOf(config),
                  entitlements,
                },
              ],
            },
          },
        },
      },
    },
  };
}

module.exports = function withWatchVoice(config, { enabled = false } = {}) {
  if (!enabled) return config;
  const nextConfig = withInfoPlist(registerEasWatchExtensions(config), (mod) => {
    const scheme = Array.isArray(mod.scheme) ? mod.scheme[0] : mod.scheme;
    mod.modResults.NSUserActivityTypes = [
      ...new Set([...(mod.modResults.NSUserActivityTypes ?? []), TASK_ACTIVITY_TYPE]),
    ];
    if (scheme) mod.modResults.CindyTaskHandoffScheme = scheme;
    return mod;
  });
  return withXcodeProject(nextConfig, (mod) => {
    configureWatchProject(
      mod.modResults,
      mod,
      mod.modRequest.platformProjectRoot,
      mod.modRequest.projectRoot,
    );
    return mod;
  });
};

module.exports.TARGET = TARGET;
module.exports.WIDGETS_TARGET = WIDGETS_TARGET;
module.exports.WATCH_URL_SCHEME = WATCH_URL_SCHEME;
module.exports.appGroupOf = appGroupOf;
module.exports.watchBundleIdOf = watchBundleIdOf;
module.exports.watchWidgetsBundleIdOf = watchWidgetsBundleIdOf;
module.exports.watchEntitlements = watchEntitlements;
module.exports.watchAppEntitlements = watchAppEntitlements;
module.exports.watchAppInfo = watchAppInfo;
module.exports.watchWidgetsInfo = watchWidgetsInfo;
module.exports.configureWatchProject = configureWatchProject;
module.exports.registerEasWatchExtensions = registerEasWatchExtensions;
