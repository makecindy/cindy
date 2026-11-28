const { withAndroidManifest } = require('@expo/config-plugins');

// 让系统「设置 → 应用 → Cindy → 存储」提供「更改」，用户可以自己把应用移到 SD 卡或移回。
// 应用不能搬动自己的安装包，只能在清单里声明 android:installLocation；不声明时系统只把它装在
// 手机内存，也不提供这个入口。
// 取 auto：不表达安装位置偏好，正常情况下照旧装在手机内存，只有用户在系统设置里手动移动才
// 变化。不用 preferExternal：它向系统请求优先装到 SD 卡，而卡被卸载时装在卡上的应用会被立即
// 结束，Cindy 的前台服务和桌面小组件也跟着失效，这不该是没主动选择的用户的默认状态。
// Expo SDK 58 的 app.json 没有对应字段，所以每次 prebuild 写入 <manifest> 根元素；
// clean prebuild 会重新生成清单，不要手改 android/ 工程。
// 实测范围、指纹影响与发布要求见 docs/dev-rules/mobile-development.md「Android 安装位置」。
const INSTALL_LOCATION = 'auto';

function setInstallLocation(androidManifest, installLocation = INSTALL_LOCATION) {
  const manifest = androidManifest?.manifest;
  if (!manifest) {
    throw new Error(
      'with-android-install-location: expected a parsed Android manifest whose root is <manifest>',
    );
  }
  // 在现有属性上追加,保留 xmlns:android 与 xmlns:tools;重复 prebuild 不会叠加或丢属性。
  manifest.$ = { ...(manifest.$ ?? {}), 'android:installLocation': installLocation };
  return androidManifest;
}

function withAndroidInstallLocation(config) {
  return withAndroidManifest(config, (androidConfig) => {
    androidConfig.modResults = setInstallLocation(androidConfig.modResults);
    return androidConfig;
  });
}

module.exports = withAndroidInstallLocation;
module.exports.setInstallLocation = setInstallLocation;
module.exports.INSTALL_LOCATION = INSTALL_LOCATION;
