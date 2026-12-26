const fs = require('node:fs');
const path = require('node:path');
const plist = require('@expo/plist');
const { withDangerousMod, withEntitlementsPlist, withInfoPlist, withXcodeProject } = require('@expo/config-plugins');

const TARGET = 'CindyNotificationService';
const APP_GROUPS = 'com.apple.security.application-groups';
const appGroup = config => `group.${config.ios.bundleIdentifier}`;
const ENTITLEMENT = 'com.apple.developer.usernotifications.communication';
const portraits = {
  cindy: '../desktop/src/renderer/assets/bot-presets/cindy.png',
  dash: '../desktop/resources/legacy-teammate-avatars/dash.png',
  lizi: '../desktop/resources/legacy-teammate-avatars/lizi.png',
};
const androidPortraits = {
  cindy: 'assets/bot-presets/cindy.webp',
  dash: 'assets/bot-presets/dash.webp',
  lizi: 'assets/bot-presets/lizi.webp',
};

function extensionInfo() {
  return {
    CFBundleDisplayName: 'Cindy',
    CFBundleIdentifier: '$(PRODUCT_BUNDLE_IDENTIFIER)',
    CFBundleExecutable: '$(EXECUTABLE_NAME)',
    CFBundleName: '$(PRODUCT_NAME)',
    CFBundlePackageType: 'XPC!',
    CFBundleShortVersionString: '$(MARKETING_VERSION)',
    CFBundleVersion: '$(CURRENT_PROJECT_VERSION)',
    NSExtension: {
      NSExtensionPointIdentifier: 'com.apple.usernotifications.service',
      NSExtensionPrincipalClass: '$(PRODUCT_MODULE_NAME).NotificationService',
    },
    NSUserActivityTypes: ['INSendMessageIntent'],
  };
}

function configureProject(project, config, platformRoot, projectRoot) {
  const bundleId = `${config.ios.bundleIdentifier}.${TARGET}`;
  const directory = path.join(platformRoot, TARGET);
  fs.mkdirSync(directory, { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'communication-notifications/NotificationService.swift'), path.join(directory, 'NotificationService.swift'));
  fs.copyFileSync(path.resolve(projectRoot, 'modules/cindy-agent-net/ios/AgentNetNotifications.swift'), path.join(directory, 'AgentNetNotifications.swift'));
  fs.copyFileSync(path.resolve(projectRoot, 'modules/cindy-notification-state/ios/NotificationRetirement.swift'), path.join(directory, 'NotificationRetirement.swift'));
  fs.copyFileSync(path.resolve(projectRoot, 'modules/cindy-notification-state/ios/NotificationAvatarCache.swift'), path.join(directory, 'NotificationAvatarCache.swift'));
  const keychainGroup = `$(AppIdentifierPrefix)${config.ios.bundleIdentifier}.agent-net-notifications`;
  fs.writeFileSync(path.join(directory, 'Info.plist'), plist.default.build({ ...extensionInfo(), CindyAgentNetKeychainGroup: keychainGroup, CindyAppGroupId: appGroup(config) }));
  fs.writeFileSync(path.join(directory, `${TARGET}.entitlements`), plist.default.build({ 'keychain-access-groups': [keychainGroup], [APP_GROUPS]: [appGroup(config)] }));
  for (const [name, file] of Object.entries(portraits)) {
    fs.copyFileSync(path.resolve(projectRoot, file), path.join(directory, `teammate-${name}.png`));
  }
  let target = Object.entries(project.pbxNativeTargetSection())
    .find(([key, value]) => !key.endsWith('_comment') && value.name?.replaceAll('"', '') === TARGET);
  if (!target) {
    const added = project.addTarget(TARGET, 'app_extension', TARGET, bundleId);
    target = [added.uuid, added.pbxNativeTarget];
    project.addBuildPhase([`${TARGET}/NotificationService.swift`, `${TARGET}/AgentNetNotifications.swift`, `${TARGET}/NotificationRetirement.swift`, `${TARGET}/NotificationAvatarCache.swift`], 'PBXSourcesBuildPhase', 'Sources', added.uuid);
    project.addBuildPhase([], 'PBXFrameworksBuildPhase', 'Frameworks', added.uuid);
    project.addBuildPhase(Object.keys(portraits).map(name => `${TARGET}/teammate-${name}.png`), 'PBXResourcesBuildPhase', 'Resources', added.uuid);
  }
  const [, nativeTarget] = target;
  const swiftSource = `${TARGET}/AgentNetNotifications.swift`;
  if (!project.hasFile(swiftSource)) project.addSourceFile(swiftSource, { target: target[0] });
  const retirementSource = `${TARGET}/NotificationRetirement.swift`;
  if (!project.hasFile(retirementSource)) project.addSourceFile(retirementSource, { target: target[0] });
  const avatarSource = `${TARGET}/NotificationAvatarCache.swift`;
  if (!project.hasFile(avatarSource)) project.addSourceFile(avatarSource, { target: target[0] });
  const configurations = project.pbxXCConfigurationList()[nativeTarget.buildConfigurationList].buildConfigurations;
  for (const item of configurations) {
    const settings = project.pbxXCBuildConfigurationSection()[item.value].buildSettings;
    Object.assign(settings, {
      PRODUCT_BUNDLE_IDENTIFIER: `"${bundleId}"`,
      INFOPLIST_FILE: `"${TARGET}/Info.plist"`,
      CODE_SIGN_ENTITLEMENTS: `"${TARGET}/${TARGET}.entitlements"`,
      CODE_SIGN_STYLE: 'Automatic',
      SWIFT_VERSION: '5.0',
      IPHONEOS_DEPLOYMENT_TARGET: '15.0',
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

module.exports = function withCommunicationNotifications(config) {
  config = withDangerousMod(config, ['android', async mod => {
    const res = path.join(mod.modRequest.platformProjectRoot, 'app/src/main/res');
    fs.mkdirSync(path.join(res, 'drawable-nodpi'), { recursive: true });
    fs.mkdirSync(path.join(res, 'raw'), { recursive: true });
    for (const [name, file] of Object.entries(androidPortraits)) {
      fs.rmSync(path.join(res, 'drawable-nodpi', `cindy_teammate_${name}.png`), { force: true });
      fs.copyFileSync(path.resolve(mod.modRequest.projectRoot, file), path.join(res, 'drawable-nodpi', `cindy_teammate_${name}.webp`));
    }
    fs.writeFileSync(path.join(res, 'raw/cindy_chat_keep.xml'),
      '<resources xmlns:tools="http://schemas.android.com/tools" tools:keep="@drawable/cindy_teammate_*" />');
    return mod;
  }]);
  config = withEntitlementsPlist(config, mod => {
    mod.modResults[ENTITLEMENT] = true;
    mod.modResults[APP_GROUPS] = [...new Set([...(mod.modResults[APP_GROUPS] ?? []), appGroup(config)])];
    mod.modResults['keychain-access-groups'] = [...new Set([...(mod.modResults['keychain-access-groups'] ?? []),
      `$(AppIdentifierPrefix)${config.ios.bundleIdentifier}.agent-net-notifications`])];
    return mod;
  });
  config = withInfoPlist(config, mod => {
    mod.modResults.UIBackgroundModes = [...new Set([...(mod.modResults.UIBackgroundModes ?? []), 'remote-notification'])];
    mod.modResults.CindyAppGroupId = appGroup(config);
    mod.modResults.CindyAgentNetKeychainGroup = `$(AppIdentifierPrefix)${config.ios.bundleIdentifier}.agent-net-notifications`;
    mod.modResults.NSUserActivityTypes = [...new Set([...(mod.modResults.NSUserActivityTypes ?? []), 'INSendMessageIntent'])];
    return mod;
  });
  const experimental = config.extra?.eas?.build?.experimental ?? {};
  config.extra = { ...config.extra, eas: { ...config.extra?.eas, build: {
    ...config.extra?.eas?.build,
    experimental: { ...experimental, ios: {
      ...experimental.ios,
      appExtensions: [
        ...(experimental.ios?.appExtensions ?? []).filter(item => item.targetName !== TARGET),
        { targetName: TARGET, bundleIdentifier: `${config.ios.bundleIdentifier}.${TARGET}`, entitlements: {
          [APP_GROUPS]: [appGroup(config)],
          'keychain-access-groups': [`$(AppIdentifierPrefix)${config.ios.bundleIdentifier}.agent-net-notifications`] } },
      ],
    } },
  } } };
  return withXcodeProject(config, mod => {
    configureProject(mod.modResults, mod, mod.modRequest.platformProjectRoot, mod.modRequest.projectRoot);
    return mod;
  });
};
module.exports.configureProject = configureProject;
module.exports.extensionInfo = extensionInfo;
