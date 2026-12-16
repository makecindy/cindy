const fs = require('node:fs');
const path = require('node:path');
const plist = require('@expo/plist');
const { withXcodeProject } = require('@expo/config-plugins');

const TARGET = 'CindyWatch';
const WIDGETS_TARGET = 'CindyWatchWidgets';
const APP_GROUPS = 'com.apple.security.application-groups';
const WATCH_URL_SCHEME = 'cindywatch';

const WATCH_SOURCES = [
  'CindyWatchApp.swift',
  'WatchVoiceController.swift',
  'WatchVoiceAudioEngine.swift',
  'WatchStandaloneRelayClient.swift',
  'WatchComplicationStore.swift',
];
const SHARED_CORE_SOURCES = [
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
    WKCompanionAppBundleIdentifier: config.ios.bundleIdentifier,
    WKBackgroundModes: ['audio'],
    NSMicrophoneUsageDescription:
      'Cindy needs microphone access on Apple Watch for realtime voice chat.',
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

function ensureTarget(project, name, productType, bundleId, sources) {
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
    project.addBuildPhase([], 'PBXResourcesBuildPhase', 'Resources', added.uuid);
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

function configureWatchProject(project, config, platformRoot, projectRoot) {
  const watchBundleId = watchBundleIdOf(config);
  const widgetsBundleId = watchWidgetsBundleIdOf(config);
  const watchDir = path.join(platformRoot, TARGET);
  const widgetsDir = path.join(platformRoot, WIDGETS_TARGET);
  const watchPluginDir = path.join(__dirname, 'watch-voice');
  const sharedModuleDir = path.join(projectRoot, 'modules/cindy-watch-voice/ios');
  const entitlementsPlist = plist.default.build(watchEntitlements(config));

  fs.mkdirSync(watchDir, { recursive: true });
  for (const file of WATCH_SOURCES) {
    fs.copyFileSync(path.join(watchPluginDir, file), path.join(watchDir, file));
  }
  for (const file of SHARED_CORE_SOURCES) {
    fs.copyFileSync(path.join(sharedModuleDir, file), path.join(watchDir, file));
  }
  fs.writeFileSync(path.join(watchDir, 'Info.plist'), plist.default.build(watchAppInfo(config)));
  fs.writeFileSync(path.join(watchDir, `${TARGET}.entitlements`), entitlementsPlist);

  fs.mkdirSync(widgetsDir, { recursive: true });
  for (const file of WIDGET_SOURCES) {
    fs.copyFileSync(path.join(watchPluginDir, file), path.join(widgetsDir, file));
  }
  fs.writeFileSync(
    path.join(widgetsDir, 'Info.plist'),
    plist.default.build(watchWidgetsInfo(config)),
  );
  fs.writeFileSync(path.join(widgetsDir, `${WIDGETS_TARGET}.entitlements`), entitlementsPlist);

  const { objects } = project.hash.project;
  objects.PBXTargetDependency ??= {};
  objects.PBXContainerItemProxy ??= {};

  const allWatchSources = [...WATCH_SOURCES, ...SHARED_CORE_SOURCES];
  const watchTarget = ensureTarget(project, TARGET, 'watch2_app', watchBundleId, allWatchSources);
  const widgetsTarget = ensureTarget(
    project,
    WIDGETS_TARGET,
    'watch2_extension',
    widgetsBundleId,
    WIDGET_SOURCES,
  );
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
                  entitlements,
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
  const nextConfig = registerEasWatchExtensions(config);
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
module.exports.watchAppInfo = watchAppInfo;
module.exports.watchWidgetsInfo = watchWidgetsInfo;
module.exports.configureWatchProject = configureWatchProject;
module.exports.registerEasWatchExtensions = registerEasWatchExtensions;
