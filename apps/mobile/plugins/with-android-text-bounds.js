const { AndroidConfig, withAndroidStyles } = require('@expo/config-plugins');

const TOOLS_NAMESPACE = 'http://schemas.android.com/tools';
const USE_BOUNDS_FOR_WIDTH_ATTR = 'android:useBoundsForWidth';
const API_35 = '35';

// Android 15 (API 35+) defaults TextView to ink-bounds width calculation
// (`android:useBoundsForWidth=true`), while React Native 0.88.1's
// TextLayoutManager measures typographic advance widths via BoringLayout /
// Layout.getDesiredWidth (its setUseBoundsForWidth reflection handle is never
// called in buildLayout). On API 35+/HyperOS devices with wider glyph bounds
// (e.g. MiSans medium/bold Latin glyphs), the 1-5px mismatch causes
// content-sized single-line ReactTextView nodes (`numberOfLines={1}`) to
// prematurely ellipsize the last 2-3 characters. Disable `useBoundsForWidth`
// on AppTheme so TextView layout matches TextLayoutManager advance metrics.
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
