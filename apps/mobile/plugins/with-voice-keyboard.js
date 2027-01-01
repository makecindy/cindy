const fs = require('node:fs');
const path = require('node:path');
const plist = require('@expo/plist');
const { withEntitlementsPlist, withInfoPlist, withXcodeProject } = require('@expo/config-plugins');

const TARGET = 'CindyVoiceKeyboardExtension';
const SOURCES = [
  'VoiceKeyboardShared.swift',
  'VoiceKeyboardBridge.swift',
  'VoiceKeyboardView.swift',
  'KeyboardViewController.swift',
];
const LOCALIZATIONS = ['en.lproj', 'zh-Hans.lproj', 'zh-Hant.lproj', 'ja.lproj', 'ko.lproj'];
const APP_GROUPS = 'com.apple.security.application-groups';

function appGroupOf(config) {
  return `group.${config.ios.bundleIdentifier}`;
}

function urlSchemeOf(config) {
  if (typeof config.scheme === 'string' && config.scheme.trim()) return config.scheme.trim();
  if (Array.isArray(config.scheme) && typeof config.scheme[0] === 'string' && config.scheme[0].trim()) {
    return config.scheme[0].trim();
  }
  return 'cindy';
}

function extensionInfo(config) {
  return {
    CFBundleDisplayName: 'Cindy',
    CFBundleIdentifier: '$(PRODUCT_BUNDLE_IDENTIFIER)',
    CFBundleExecutable: '$(EXECUTABLE_NAME)',
    CFBundleName: '$(PRODUCT_NAME)',
    CFBundlePackageType: 'XPC!',
    CFBundleShortVersionString: '$(MARKETING_VERSION)',
    CFBundleVersion: '$(CURRENT_PROJECT_VERSION)',
    CindyAppGroupId: appGroupOf(config),
    CindyHostUrlScheme: urlSchemeOf(config),
    NSExtension: {
      NSExtensionAttributes: {
        IsASCIICapable: false,
        PrefersRightToLeft: false,
        PrimaryLanguage: 'mul',
        RequestsOpenAccess: true,
      },
      NSExtensionPointIdentifier: 'com.apple.keyboard-service',
      NSExtensionPrincipalClass: '$(PRODUCT_MODULE_NAME).KeyboardViewController',
    },
  };
}

function copyDirectory(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) copyDirectory(source, target);
    else fs.copyFileSync(source, target);
  }
}

function configureProject(project, config, platformRoot) {
  const bundleId = `${config.ios.bundleIdentifier}.${TARGET}`;
  const directory = path.join(platformRoot, TARGET);
  const assets = path.join(__dirname, 'voice-keyboard');
  fs.mkdirSync(directory, { recursive: true });
  for (const file of SOURCES) {
    fs.copyFileSync(path.join(assets, file), path.join(directory, file));
  }
  for (const folder of LOCALIZATIONS) {
    fs.rmSync(path.join(directory, folder), { recursive: true, force: true });
    copyDirectory(path.join(assets, folder), path.join(directory, folder));
  }
  fs.writeFileSync(path.join(directory, 'Info.plist'), plist.default.build(extensionInfo(config)));
  fs.writeFileSync(
    path.join(directory, `${TARGET}.entitlements`),
    plist.default.build({ [APP_GROUPS]: [appGroupOf(config)] }),
  );

  let target = Object.entries(project.pbxNativeTargetSection())
    .find(([key, value]) => !key.endsWith('_comment') && value.name?.replaceAll('"', '') === TARGET);
  if (!target) {
    const added = project.addTarget(TARGET, 'app_extension', TARGET, bundleId);
    target = [added.uuid, added.pbxNativeTarget];
    project.addBuildPhase(SOURCES.map(file => `${TARGET}/${file}`), 'PBXSourcesBuildPhase', 'Sources', added.uuid);
    project.addBuildPhase([], 'PBXFrameworksBuildPhase', 'Frameworks', added.uuid);
    project.addBuildPhase(
      LOCALIZATIONS.map(folder => `${TARGET}/${folder}`),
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
  const [, nativeTarget] = target;
  for (const file of SOURCES) {
    const sourcePath = `${TARGET}/${file}`;
    if (!project.hasFile(sourcePath)) project.addSourceFile(sourcePath, { target: target[0] });
  }
  const configurations = project.pbxXCConfigurationList()[nativeTarget.buildConfigurationList].buildConfigurations;
  for (const item of configurations) {
    const settings = project.pbxXCBuildConfigurationSection()[item.value].buildSettings;
    Object.assign(settings, {
      PRODUCT_BUNDLE_IDENTIFIER: `"${bundleId}"`,
      INFOPLIST_FILE: `"${TARGET}/Info.plist"`,
      CODE_SIGN_ENTITLEMENTS: `"${TARGET}/${TARGET}.entitlements"`,
      CODE_SIGN_STYLE: 'Automatic',
      SWIFT_VERSION: '5.9',
      SWIFT_ACTIVE_COMPILATION_CONDITIONS: '"$(inherited) CINDY_VOICE_KEYBOARD_EXTENSION"',
      IPHONEOS_DEPLOYMENT_TARGET: '17.0',
      TARGETED_DEVICE_FAMILY: '"1,2"',
      APPLICATION_EXTENSION_API_ONLY: 'YES',
      CURRENT_PROJECT_VERSION: `"${config.ios.buildNumber ?? '1'}"`,
      MARKETING_VERSION: `"${config.version ?? '1.0'}"`,
      GENERATE_INFOPLIST_FILE: 'NO',
      ...(config.ios.appleTeamId ? { DEVELOPMENT_TEAM: config.ios.appleTeamId } : {}),
    });
  }
  return project;
}

function withHostVoiceKeyboardConfig(config) {
  config = withInfoPlist(config, (mod) => {
    const info = mod.modResults;
    info.UIBackgroundModes = [...new Set([...(info.UIBackgroundModes ?? []), 'audio'])];
    info.CindyVoiceKeyboardEnabled = true;
    info.CindyVoiceKeyboardAppGroupId = appGroupOf(config);
    return mod;
  });
  return withEntitlementsPlist(config, (mod) => {
    const existing = Array.isArray(mod.modResults[APP_GROUPS]) ? mod.modResults[APP_GROUPS] : [];
    mod.modResults[APP_GROUPS] = [...new Set([...existing, appGroupOf(config)])];
    return mod;
  });
}

module.exports = function withVoiceKeyboard(config, options = {}) {
  if (options.enabled === false) return config;
  config = withHostVoiceKeyboardConfig(config);
  const experimental = config.extra?.eas?.build?.experimental ?? {};
  config.extra = {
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
              ...(experimental.ios?.appExtensions ?? []).filter((item) => item.targetName !== TARGET),
              {
                targetName: TARGET,
                bundleIdentifier: `${config.ios.bundleIdentifier}.${TARGET}`,
                entitlements: { [APP_GROUPS]: [appGroupOf(config)] },
              },
            ],
          },
        },
      },
    },
  };
  return withXcodeProject(config, (mod) => {
    configureProject(mod.modResults, mod, mod.modRequest.platformProjectRoot);
    return mod;
  });
};

module.exports.TARGET = TARGET;
module.exports.appGroupOf = appGroupOf;
module.exports.extensionInfo = extensionInfo;
module.exports.configureProject = configureProject;
