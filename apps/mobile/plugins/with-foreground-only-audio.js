const { withInfoPlist } = require('@expo/config-plugins');

function stripBackgroundAudioMode(infoPlist) {
  const modes = infoPlist?.UIBackgroundModes;
  if (!Array.isArray(modes)) return infoPlist;

  const foregroundOnlyModes = modes.filter((mode) => mode !== 'audio');
  if (foregroundOnlyModes.length > 0) {
    infoPlist.UIBackgroundModes = foregroundOnlyModes;
  } else {
    delete infoPlist.UIBackgroundModes;
  }
  return infoPlist;
}

function withForegroundOnlyAudio(config) {
  return withInfoPlist(config, (iosConfig) => {
    iosConfig.modResults = stripBackgroundAudioMode(iosConfig.modResults);
    return iosConfig;
  });
}

module.exports = withForegroundOnlyAudio;
module.exports.stripBackgroundAudioMode = stripBackgroundAudioMode;
