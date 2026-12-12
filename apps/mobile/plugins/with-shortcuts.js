const fs = require('node:fs');
const path = require('node:path');
const {
  AndroidConfig,
  IOSConfig,
  withAndroidManifest,
  withAppDelegate,
  withDangerousMod,
  withInfoPlist,
  withStringsXml,
  withXcodeProject,
} = require('@expo/config-plugins');
const withCarPlay = require('./with-carplay');

const SOURCES = [
  'CindyShortcutEntities.swift',
  'CindyAppIntents.swift',
  'CindyAppShortcuts.swift',
  'CindyControlLaunchIntent.swift',
];

const LOCALIZATIONS = [
  'en',
  'zh-Hans',
  'zh-Hant',
  'ja',
  'ko',
  'de',
  'es',
  'fr',
  'pt-BR',
  'pt-PT',
  'id',
  'it',
];

const STRINGS_FILES = ['Localizable.strings', 'AppShortcuts.strings'];

function hasCarPlayPlugin(config) {
  const plugins = config.plugins || [];
  return plugins.some((entry) => {
    if (Array.isArray(entry)) {
      return entry[0] === './plugins/with-carplay' && entry[1]?.enabled !== false;
    }
    return entry === './plugins/with-carplay';
  });
}

function mergeStringsContent(existingContent, incomingContent) {
  const existingKeys = new Set();
  for (const line of existingContent.split(/\r?\n/)) {
    const match = /^\s*"((?:\\.|[^"\\])*)"\s*=/.exec(line);
    if (match) existingKeys.add(match[1]);
  }
  const additions = [];
  for (const line of incomingContent.split(/\r?\n/)) {
    const match = /^\s*"((?:\\.|[^"\\])*)"\s*=/.exec(line);
    if (!match) continue;
    if (!existingKeys.has(match[1])) {
      additions.push(line);
      existingKeys.add(match[1]);
    }
  }
  if (additions.length === 0) return existingContent;
  const trimmed = existingContent.trimEnd();
  return `${trimmed}${trimmed ? '\n' : ''}${additions.join('\n')}\n`;
}

function configureXcodeProject(project, platformRoot, projectName) {
  const assetsDir = path.join(__dirname, 'shortcuts');
  const shortcutsDestDir = path.join(platformRoot, projectName, 'Shortcuts');
  fs.mkdirSync(shortcutsDestDir, { recursive: true });

  const shortcutsGroupName = `${projectName}/Shortcuts`;
  IOSConfig.XcodeUtils.ensureGroupRecursively(project, shortcutsGroupName);
  const appTarget = project.getFirstTarget();

  for (const file of SOURCES) {
    const src = path.join(assetsDir, file);
    const dst = path.join(shortcutsDestDir, file);
    fs.copyFileSync(src, dst);
    const relativePath = `${projectName}/Shortcuts/${file}`;
    if (!project.hasFile(relativePath)) {
      IOSConfig.XcodeUtils.addBuildSourceFileToGroup({
        filepath: relativePath,
        groupName: shortcutsGroupName,
        project,
        targetUuid: appTarget.uuid,
      });
    }
  }

  const supportingDir = path.join(platformRoot, projectName, 'Supporting');
  for (const lang of LOCALIZATIONS) {
    const srcLproj = path.join(assetsDir, `${lang}.lproj`);
    const dstLproj = path.join(supportingDir, `${lang}.lproj`);
    fs.mkdirSync(dstLproj, { recursive: true });
    const groupName = `${projectName}/Supporting/${lang}.lproj`;
    const group = IOSConfig.XcodeUtils.ensureGroupRecursively(project, groupName);

    for (const fileName of STRINGS_FILES) {
      const srcFile = path.join(srcLproj, fileName);
      if (!fs.existsSync(srcFile)) continue;
      const dstFile = path.join(dstLproj, fileName);
      const incoming = fs.readFileSync(srcFile, 'utf8');
      if (fileName === 'Localizable.strings' && fs.existsSync(dstFile)) {
        const existing = fs.readFileSync(dstFile, 'utf8');
        fs.writeFileSync(dstFile, mergeStringsContent(existing, incoming), 'utf8');
      } else {
        fs.writeFileSync(dstFile, incoming, 'utf8');
      }
      if (!group?.children?.some(({ comment }) => comment === fileName)) {
        IOSConfig.XcodeUtils.addResourceFileToGroup({
          filepath: path.relative(supportingDir, dstFile),
          groupName,
          project,
          isBuildFile: true,
          verbose: false,
        });
      }
    }
  }

  return project;
}

function resolveShortcutScheme(config) {
  const raw = Array.isArray(config.scheme) ? config.scheme[0] : config.scheme;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : 'cindy';
}

function buildAndroidShortcutsXml(androidPackage) {
  const pkg = typeof androidPackage === 'string' ? androidPackage.trim() : '';
  if (!pkg || !/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(pkg)) {
    throw new Error(`Shortcuts: invalid android.package "${androidPackage}" for cindy_shortcuts.xml`);
  }
  return `<?xml version="1.0" encoding="utf-8"?>
<shortcuts xmlns:android="http://schemas.android.com/apk/res/android">
  <shortcut
    android:shortcutId="cindy_static_voice_new_task"
    android:enabled="true"
    android:icon="@drawable/ic_cindy_shortcut_voice_task"
    android:shortcutShortLabel="@string/cindy_shortcut_voice_new_task_short"
    android:shortcutLongLabel="@string/cindy_shortcut_voice_new_task_long">
    <intent
      android:action="app.cindy.action.VOICE_NEW_TASK"
      android:targetPackage="${pkg}"
      android:targetClass="app.cindy.shortcuts.ShortcutLaunchActivity" />
  </shortcut>
  <shortcut
    android:shortcutId="cindy_static_voice_call"
    android:enabled="true"
    android:icon="@drawable/ic_cindy_shortcut_voice_call"
    android:shortcutShortLabel="@string/cindy_shortcut_voice_call_short"
    android:shortcutLongLabel="@string/cindy_shortcut_voice_call_long">
    <intent
      android:action="app.cindy.action.VOICE_CALL"
      android:targetPackage="${pkg}"
      android:targetClass="app.cindy.shortcuts.ShortcutLaunchActivity" />
  </shortcut>
  <shortcut
    android:shortcutId="cindy_static_pending_tasks"
    android:enabled="true"
    android:icon="@drawable/ic_cindy_shortcut_pending"
    android:shortcutShortLabel="@string/cindy_shortcut_pending_tasks_short"
    android:shortcutLongLabel="@string/cindy_shortcut_pending_tasks_long">
    <intent
      android:action="app.cindy.action.OPEN_DESTINATION"
      android:targetPackage="${pkg}"
      android:targetClass="app.cindy.shortcuts.ShortcutLaunchActivity">
      <extra android:name="destination" android:value="pending-tasks" />
    </intent>
  </shortcut>
</shortcuts>
`;
}

function attachAndroidShortcutsMetaData(androidManifest) {
  const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(androidManifest);
  const existing = Array.isArray(mainActivity['meta-data']) ? mainActivity['meta-data'] : [];
  mainActivity['meta-data'] = [
    ...existing.filter((entry) => entry?.$?.['android:name'] !== 'android.app.shortcuts'),
    {
      $: {
        'android:name': 'android.app.shortcuts',
        'android:resource': '@xml/cindy_shortcuts',
      },
    },
  ];
  return androidManifest;
}

module.exports = function withShortcuts(config) {
  config = withInfoPlist(config, (mod) => {
    const scheme = resolveShortcutScheme(mod);
    if (scheme) {
      mod.modResults.CindyURLScheme = scheme;
    }
    return mod;
  });

  config = withStringsXml(config, (mod) => {
    mod.modResults = AndroidConfig.Strings.setStringItem(
      [{ $: { name: 'cindy_shortcuts_scheme', translatable: 'false' }, _: resolveShortcutScheme(config) }],
      mod.modResults,
    );
    return mod;
  });

  config = withAndroidManifest(config, (mod) => {
    mod.modResults = attachAndroidShortcutsMetaData(mod.modResults);
    return mod;
  });

  config = withDangerousMod(config, [
    'android',
    async (mod) => {
      const androidPackage = mod.android?.package || config.android?.package;
      const xmlDir = path.join(mod.modRequest.platformProjectRoot, 'app', 'src', 'main', 'res', 'xml');
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(
        path.join(xmlDir, 'cindy_shortcuts.xml'),
        buildAndroidShortcutsXml(androidPackage),
        'utf8',
      );
      return mod;
    },
  ]);

  config = withXcodeProject(config, (mod) => {
    const projectName = mod.modRequest.projectName;
    configureXcodeProject(mod.modResults, mod.modRequest.platformProjectRoot, projectName);
    return mod;
  });

  if (!hasCarPlayPlugin(config)) {
    config = withAppDelegate(config, (mod) => {
      mod.modResults.contents = withCarPlay.patchAppDelegate(mod.modResults.contents, true);
      return mod;
    });
    config = withDangerousMod(config, [
      'ios',
      async (mod) => {
        const file = path.join(
          mod.modRequest.platformProjectRoot,
          mod.modRequest.projectName,
          'SceneDelegate.swift',
        );
        if (fs.existsSync(file)) {
          const current = fs.readFileSync(file, 'utf8');
          fs.writeFileSync(file, withCarPlay.patchSceneDelegate(current, true), 'utf8');
        }
        return mod;
      },
    ]);
  }

  return config;
};

module.exports.configureXcodeProject = configureXcodeProject;
module.exports.mergeStringsContent = mergeStringsContent;
module.exports.buildAndroidShortcutsXml = buildAndroidShortcutsXml;
module.exports.attachAndroidShortcutsMetaData = attachAndroidShortcutsMetaData;
module.exports.resolveShortcutScheme = resolveShortcutScheme;
module.exports.SOURCES = SOURCES;
module.exports.LOCALIZATIONS = LOCALIZATIONS;
