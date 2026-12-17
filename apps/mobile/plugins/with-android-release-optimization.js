const { withAppBuildGradle } = require('@expo/config-plugins');

const SUPPORTED_ANDROID_RESOURCE_CONFIGS = [
  'en',
  'zh',
  'zh-rCN',
  'zh-rTW',
  'zh-rHK',
  'b+zh+Hans',
  'b+zh+Hant',
  'ja',
  'ko',
  'es',
  'fr',
  'de',
  'pt',
  'pt-rBR',
  'pt-rPT',
  'b+pt+BR',
  'b+pt+PT',
  'in',
  'id',
  'it',
];

const PACKAGING_RESOURCE_EXCLUDES = [
  'org/apache/commons/codec/language/bm/**',
  'META-INF/androidx/**/LICENSE.txt',
];

function enableDefaultProguardOptimizations(source) {
  const defaultFile = /getDefaultProguardFile\(\s*(['"])proguard-android(?:-optimize)?\.txt\1\s*\)/g;
  if (!defaultFile.test(source)) {
    throw new Error('with-android-release-optimization: expected an Android default ProGuard file; review the Expo template before building');
  }
  return source.replace(defaultFile, (_match, quote) =>
    `getDefaultProguardFile(${quote}proguard-android-optimize.txt${quote})`);
}

function configureAndroidReleasePackaging(source) {
  let next = source;

  const resourceConfigsLine = `        resourceConfigurations += [${SUPPORTED_ANDROID_RESOURCE_CONFIGS.map((locale) => `"${locale}"`).join(', ')}]`;
  const existingResourceConfigs = /^([ \t]*)resourceConfigurations\s*\+=\s*\[[^\]]*\]/m;
  if (existingResourceConfigs.test(next)) {
    next = next.replace(existingResourceConfigs, resourceConfigsLine);
  } else {
    const defaultConfigPattern = /(defaultConfig\s*\{\r?\n)/;
    if (!defaultConfigPattern.test(next)) {
      throw new Error('with-android-release-optimization: expected defaultConfig block in app build.gradle');
    }
    next = next.replace(defaultConfigPattern, `$1${resourceConfigsLine}\n`);
  }

  const excludesLine = `            excludes += [${PACKAGING_RESOURCE_EXCLUDES.map((item) => `"${item}"`).join(', ')}]`;
  const existingExcludes = /^([ \t]*)excludes\s*\+=\s*\[[^\]]*org\/apache\/commons\/codec\/language\/bm\/\*\*[^\]]*\]/m;
  if (existingExcludes.test(next)) {
    next = next.replace(existingExcludes, excludesLine);
  } else {
    const packagingPattern = /(packagingOptions\s*\{\r?\n)/;
    if (!packagingPattern.test(next)) {
      throw new Error('with-android-release-optimization: expected packagingOptions block in app build.gradle');
    }
    const excludesBlock = [
      '        resources {',
      excludesLine,
      '        }',
    ].join('\n');
    next = next.replace(packagingPattern, `$1${excludesBlock}\n`);
  }

  const noCompressLine = '        noCompress += ["cgz"]';
  const existingNoCompress = /^([ \t]*)noCompress\s*\+=\s*\[[^\]]*"cgz"[^\]]*\]/m;
  if (existingNoCompress.test(next)) {
    next = next.replace(existingNoCompress, noCompressLine);
  } else {
    const androidResourcesPattern = /(androidResources\s*\{\r?\n)/;
    if (!androidResourcesPattern.test(next)) {
      throw new Error('with-android-release-optimization: expected androidResources block in app build.gradle');
    }
    next = next.replace(androidResourcesPattern, `$1${noCompressLine}\n`);
  }

  return next;
}

function withAndroidReleaseOptimization(config) {
  return withAppBuildGradle(config, (androidConfig) => {
    if (androidConfig.modResults.language !== 'groovy') {
      throw new Error('with-android-release-optimization: expected a Groovy app build.gradle');
    }
    const withProguard = enableDefaultProguardOptimizations(androidConfig.modResults.contents);
    androidConfig.modResults.contents = configureAndroidReleasePackaging(withProguard);
    return androidConfig;
  });
}

module.exports = withAndroidReleaseOptimization;
module.exports.enableDefaultProguardOptimizations = enableDefaultProguardOptimizations;
module.exports.configureAndroidReleasePackaging = configureAndroidReleasePackaging;
module.exports.SUPPORTED_ANDROID_RESOURCE_CONFIGS = SUPPORTED_ANDROID_RESOURCE_CONFIGS;
