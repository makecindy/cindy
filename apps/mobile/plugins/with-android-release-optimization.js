const { withAppBuildGradle } = require('@expo/config-plugins');

function enableDefaultProguardOptimizations(source) {
  const defaultFile = /getDefaultProguardFile\(\s*(['"])proguard-android(?:-optimize)?\.txt\1\s*\)/g;
  if (!defaultFile.test(source)) {
    throw new Error('with-android-release-optimization: expected an Android default ProGuard file; review the Expo template before building');
  }
  return source.replace(defaultFile, (_match, quote) =>
    `getDefaultProguardFile(${quote}proguard-android-optimize.txt${quote})`);
}

function withAndroidReleaseOptimization(config) {
  return withAppBuildGradle(config, (androidConfig) => {
    if (androidConfig.modResults.language !== 'groovy') {
      throw new Error('with-android-release-optimization: expected a Groovy app build.gradle');
    }
    androidConfig.modResults.contents = enableDefaultProguardOptimizations(androidConfig.modResults.contents);
    return androidConfig;
  });
}

module.exports = withAndroidReleaseOptimization;
module.exports.enableDefaultProguardOptimizations = enableDefaultProguardOptimizations;
