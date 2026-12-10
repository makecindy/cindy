const { AndroidConfig, withAndroidStyles } = require('@expo/config-plugins');

const TOOLS_NAMESPACE = 'http://schemas.android.com/tools';
const USE_BOUNDS_FOR_WIDTH_ATTR = 'android:useBoundsForWidth';
const API_35 = '35';

function disableAndroidUseBoundsForWidth(stylesXml) {
  const resources = stylesXml?.resources && typeof stylesXml.resources === 'object'
    ? stylesXml.resources
    : {};
  const nextXml = {
    ...stylesXml,
    resources: {
      ...resources,
      $: {
        ...(resources.$ || {}),
        'xmlns:tools': resources.$?.['xmlns:tools'] || TOOLS_NAMESPACE,
      },
    },
  };

  return AndroidConfig.Styles.setStylesItem({
    xml: nextXml,
    parent: AndroidConfig.Styles.getAppThemeGroup(),
    item: {
      _: 'false',
      $: {
        name: USE_BOUNDS_FOR_WIDTH_ATTR,
        'tools:targetApi': API_35,
      },
    },
  });
}

function withAndroidTextBounds(config) {
  return withAndroidStyles(config, (androidConfig) => {
    androidConfig.modResults = disableAndroidUseBoundsForWidth(androidConfig.modResults);
    return androidConfig;
  });
}

module.exports = withAndroidTextBounds;
module.exports.disableAndroidUseBoundsForWidth = disableAndroidUseBoundsForWidth;
