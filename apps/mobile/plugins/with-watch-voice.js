const fs = require('node:fs');
const path = require('node:path');
const plist = require('@expo/plist');
const { withXcodeProject } = require('@expo/config-plugins');

/**
 * Opt-in Expo config plugin (`CINDY_MOBILE_WATCH=1`) that wires the watchOS
 * Companion App target (`<bundleId>.watchkitapp`) into the generated iOS Xcode
 * project. Kept strictly out of default builds in `app.config.js` until Apple
 * Developer watch App IDs and provisioning profiles are registered.
 */
const TARGET = 'CindyWatch';
const WATCH_SOURCES = [
  'CindyWatchApp.swift',
  'WatchVoiceController.swift',
  'WatchVoiceAudioEngine.swift',
];
const SHARED_CORE_SOURCES = [
  'CindyWatchVoiceCodec.swift',
  'CindyWatchVoiceSessionState.swift',
];

function watchBundleIdOf(config) {
  return `${config.ios.bundleIdentifier}.watchkitapp`;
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
    WKApplication: true,
    WKCompanionAppBundleIdentifier: config.ios.bundleIdentifier,
    // Active realtime voice calls keep AVAudioSession alive across wrist lowering.
    WKBackgroundModes: ['audio'],
    NSMicrophoneUsageDescription:
      'Cindy needs microphone access on Apple Watch for realtime voice chat.',
  };
}

function configureWatchProject(project, config, platformRoot, projectRoot) {
  const bundleId = watchBundleIdOf(config);
  const directory = path.join(platformRoot, TARGET);
  const watchPluginDir = path.join(__dirname, 'watch-voice');
  const sharedModuleDir = path.join(projectRoot, 'modules/cindy-watch-voice/ios');
  fs.mkdirSync(directory, { recursive: true });

  for (const file of WATCH_SOURCES) {
    fs.copyFileSync(path.join(watchPluginDir, file), path.join(directory, file));
  }
  // Copy shared Swift codec & state core directly from the iOS native module
  // so iPhone and Watch compile the exact same protocol/codec implementation.
  for (const file of SHARED_CORE_SOURCES) {
    fs.copyFileSync(path.join(sharedModuleDir, file), path.join(directory, file));
  }
  fs.writeFileSync(
    path.join(directory, 'Info.plist'),
    plist.default.build(watchAppInfo(config)),
  );

  const allSources = [...WATCH_SOURCES, ...SHARED_CORE_SOURCES];
  let target = Object.entries(project.pbxNativeTargetSection()).find(
    ([key, value]) => !key.endsWith('_comment') && value.name?.replaceAll('"', '') === TARGET,
  );
  if (!target) {
    const added = project.addTarget(TARGET, 'watch2_app', TARGET, bundleId);
    target = [added.uuid, added.pbxNativeTarget];
    project.addBuildPhase(
      allSources.map((file) => `${TARGET}/${file}`),
      'PBXSourcesBuildPhase',
      'Sources',
      added.uuid,
    );
    project.addBuildPhase([], 'PBXFrameworksBuildPhase', 'Frameworks', added.uuid);
    project.addBuildPhase([], 'PBXResourcesBuildPhase', 'Resources', added.uuid);
  }

  const [targetUuid, nativeTarget] = target;
  for (const file of allSources) {
    const sourcePath = `${TARGET}/${file}`;
    if (!project.hasFile(sourcePath)) {
      project.addSourceFile(sourcePath, { target: targetUuid });
    }
  }

  const configurations =
    project.pbxXCConfigurationList()[nativeTarget.buildConfigurationList].buildConfigurations;
  for (const item of configurations) {
    const settings = project.pbxXCBuildConfigurationSection()[item.value].buildSettings;
    Object.assign(settings, {
      PRODUCT_BUNDLE_IDENTIFIER: `"${bundleId}"`,
      INFOPLIST_FILE: `"${TARGET}/Info.plist"`,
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
    });
  }
  return project;
}

module.exports = function withWatchVoice(config, { enabled = false } = {}) {
  if (!enabled) return config;
  return withXcodeProject(config, (mod) => {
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
module.exports.watchBundleIdOf = watchBundleIdOf;
module.exports.watchAppInfo = watchAppInfo;
module.exports.configureWatchProject = configureWatchProject;
