const fs = require('node:fs');
const path = require('node:path');
const plist = require('@expo/plist');
const { withInfoPlist, withXcodeProject } = require('@expo/config-plugins');

const TARGET = 'CindyHomeWidgets';
const SOURCES = [
  'CindyUsageWidgets.swift',
  'UsageWidgetModel.swift',
  'WidgetPalette.swift',
  'QuotaWidgetViews.swift',
  'UsageWidgetViews.swift',
  'SingleSourceViews.swift',
  'ComputerIntent.swift',
  'CindyControlWidgets.swift',
  'CindyControlLaunchIntent.swift',
  'CindyAgentActivityWidget.swift',
  'CindyAgentActivityAttributes.swift',
];
const LOCALIZATIONS = ['en.lproj', 'zh-Hans.lproj', 'zh-Hant.lproj', 'ja.lproj', 'ko.lproj', 'de.lproj', 'es.lproj', 'fr.lproj', 'pt-BR.lproj', 'pt-PT.lproj', 'id.lproj', 'it.lproj'];
const FONTS = ['BarlowCondensed-Medium.ttf', 'BarlowCondensed-SemiBold.ttf'];
const FONT_DIR = '../desktop/native/menubar';
const APP_GROUPS = 'com.apple.security.application-groups';

function appGroupOf(config) {
  return `group.${config.ios.bundleIdentifier}`;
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
    UIAppFonts: FONTS,
    NSExtension: { NSExtensionPointIdentifier: 'com.apple.widgetkit-extension' },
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

function registerWidgetLocalizations(project, targetId) {
  const references = project.pbxFileReferenceSection();
  const buildFiles = project.pbxBuildFileSection();
  const resources = project.pbxResourcesBuildPhaseObj(targetId);
  for (const folder of LOCALIZATIONS) {
    const resourcePath = `${TARGET}/${folder}`;
    const existing = Object.entries(references).find(([key, file]) =>
      !key.endsWith('_comment') && (file.path === resourcePath || file.path === `"${resourcePath}"`));
    if (!existing) {
      const added = project.addResourceFile(resourcePath, { target: targetId, sourceTree: 'SOURCE_ROOT' });
      references[added.fileRef].lastKnownFileType = 'folder';
      continue;
    }
    const [fileRef, reference] = existing;
    reference.lastKnownFileType = 'folder';
    reference.sourceTree = 'SOURCE_ROOT';
    if (resources.files.some(({ value }) => buildFiles[value]?.fileRef === fileRef)) continue;
    const file = { uuid: project.generateUuid(), fileRef, basename: folder, group: 'Resources', target: targetId };
    project.addToPbxBuildFileSection(file);
    project.addToPbxResourcesBuildPhase(file);
  }
}

function configureProject(project, config, platformRoot, projectRoot) {
  const bundleId = `${config.ios.bundleIdentifier}.${TARGET}`;
  const directory = path.join(platformRoot, TARGET);
  const assets = path.join(__dirname, 'usage-widgets');
  fs.mkdirSync(directory, { recursive: true });
  for (const file of SOURCES) {
    const sourceDirectory = file === 'CindyAgentActivityAttributes.swift'
      ? path.join(projectRoot, 'modules/cindy-agent-activity/ios')
      : file === 'CindyControlLaunchIntent.swift' ? path.join(__dirname, 'shortcuts') : assets;
    const source = path.join(sourceDirectory, file);
    fs.copyFileSync(source, path.join(directory, file));
  }
  for (const folder of ['Assets.xcassets', ...LOCALIZATIONS]) {
    fs.rmSync(path.join(directory, folder), { recursive: true, force: true });
    copyDirectory(path.join(assets, folder), path.join(directory, folder));
  }
  for (const font of FONTS) fs.copyFileSync(path.resolve(projectRoot, FONT_DIR, font), path.join(directory, font));
  fs.writeFileSync(path.join(directory, 'Info.plist'), plist.default.build(extensionInfo(config)));
  fs.writeFileSync(path.join(directory, `${TARGET}.entitlements`), plist.default.build({ [APP_GROUPS]: [appGroupOf(config)] }));

  let target = Object.entries(project.pbxNativeTargetSection())
    .find(([key, value]) => !key.endsWith('_comment') && value.name?.replaceAll('"', '') === TARGET);
  if (!target) {
    const added = project.addTarget(TARGET, 'app_extension', TARGET, bundleId);
    target = [added.uuid, added.pbxNativeTarget];
    project.addBuildPhase(SOURCES.map(file => `${TARGET}/${file}`), 'PBXSourcesBuildPhase', 'Sources', added.uuid);
    project.addBuildPhase([], 'PBXFrameworksBuildPhase', 'Frameworks', added.uuid);
  }
  const [targetId, nativeTarget] = target;
  if (!project.buildPhase('Resources', targetId)) {
    project.addBuildPhase(
      [`${TARGET}/Assets.xcassets`, ...FONTS.map(font => `${TARGET}/${font}`)],
      'PBXResourcesBuildPhase', 'Resources', targetId,
    );
  }
  registerWidgetLocalizations(project, targetId);
  for (const file of SOURCES) {
    const sourcePath = `${TARGET}/${file}`;
    if (!project.hasFile(sourcePath)) project.addSourceFile(sourcePath, { target: targetId });
  }
  const configurations = project.pbxXCConfigurationList()[nativeTarget.buildConfigurationList].buildConfigurations;
  for (const item of configurations) {
    const settings = project.pbxXCBuildConfigurationSection()[item.value].buildSettings;
    Object.assign(settings, {
      PRODUCT_BUNDLE_IDENTIFIER: `"${bundleId}"`,
      INFOPLIST_FILE: `"${TARGET}/Info.plist"`,
      CODE_SIGN_ENTITLEMENTS: `"${TARGET}/${TARGET}.entitlements"`,
      CODE_SIGN_STYLE: 'Automatic',
      SWIFT_VERSION: '5.0',
      SWIFT_ACTIVE_COMPILATION_CONDITIONS: '"$(inherited) CINDY_WIDGET_EXTENSION"',
      IPHONEOS_DEPLOYMENT_TARGET: '17.0',
      TARGETED_DEVICE_FAMILY: '"1,2"',
      APPLICATION_EXTENSION_API_ONLY: 'YES',
      ASSETCATALOG_COMPILER_GLOBAL_ACCENT_COLOR_NAME: '""',
      CURRENT_PROJECT_VERSION: `"${config.ios.buildNumber ?? '1'}"`,
      MARKETING_VERSION: `"${config.version ?? '1.0'}"`,
      GENERATE_INFOPLIST_FILE: 'NO',
      ...(config.ios.appleTeamId ? { DEVELOPMENT_TEAM: config.ios.appleTeamId } : {}),
    });
  }
  return project;
}

function refreshTaskIdOf(config) {
  return `${config.ios.bundleIdentifier}.usage-widget-refresh`;
}

function withWidgetBackgroundRefresh(config) {
  return withInfoPlist(config, mod => {
    const id = refreshTaskIdOf(config);
    const info = mod.modResults;
    info.UIBackgroundModes = [...new Set([...(info.UIBackgroundModes ?? []), 'fetch'])];
    info.BGTaskSchedulerPermittedIdentifiers = [...new Set([...(info.BGTaskSchedulerPermittedIdentifiers ?? []), id])];
    info.CindyUsageWidgetRefreshTaskId = id;
    return mod;
  });
}

module.exports = function withUsageWidgets(config) {
  config.ios = { ...config.ios, infoPlist: { ...config.ios?.infoPlist, NSSupportsLiveActivities: true } };
  config = withWidgetBackgroundRefresh(config);
  const experimental = config.extra?.eas?.build?.experimental ?? {};
  config.extra = { ...config.extra, eas: { ...config.extra?.eas, build: {
    ...config.extra?.eas?.build,
    experimental: { ...experimental, ios: {
      ...experimental.ios,
      appExtensions: [
        ...(experimental.ios?.appExtensions ?? []).filter(item => item.targetName !== TARGET),
        { targetName: TARGET, bundleIdentifier: `${config.ios.bundleIdentifier}.${TARGET}`, entitlements: { [APP_GROUPS]: [appGroupOf(config)] } },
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
