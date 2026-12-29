const { withMainActivity } = require('@expo/config-plugins');

const PLUGIN_NAME = 'with-android-discarded-saved-state';
const CLASS_DECLARATION = /^class MainActivity\b[^{\n]*\{[ \t]*\r?\n/m;
const DISCARDS_SAVED_STATE_ON_CREATE = /super\.onCreate\(\s*null\s*\)/;
const DISCARD_SAVED_STATE = `  override fun onSaveInstanceState(outState: android.os.Bundle) {
    super.onSaveInstanceState(outState)
    outState.clear()
  }

`;

function discardMainActivitySavedState(source) {
  if (source.includes(DISCARD_SAVED_STATE)) return source;
  if (/\bfun onSaveInstanceState\b/.test(source)) {
    throw new Error(`${PLUGIN_NAME}: MainActivity already overrides onSaveInstanceState; review both overrides before building`);
  }
  if (!DISCARDS_SAVED_STATE_ON_CREATE.test(source)) {
    throw new Error(`${PLUGIN_NAME}: expected super.onCreate(null); saved state may only be discarded while MainActivity starts without it`);
  }
  if (!CLASS_DECLARATION.test(source)) {
    throw new Error(`${PLUGIN_NAME}: expected a Kotlin MainActivity class; review the Expo template before building`);
  }
  return source.replace(CLASS_DECLARATION, (declaration) => `${declaration}${DISCARD_SAVED_STATE}`);
}

function withAndroidDiscardedSavedState(config) {
  return withMainActivity(config, (androidConfig) => {
    androidConfig.modResults.contents = discardMainActivitySavedState(androidConfig.modResults.contents);
    return androidConfig;
  });
}

module.exports = withAndroidDiscardedSavedState;
module.exports.discardMainActivitySavedState = discardMainActivitySavedState;
