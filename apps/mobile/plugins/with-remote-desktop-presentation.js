const { withInfoPlist } = require('@expo/config-plugins');
module.exports = config => withInfoPlist(config, result => {
  result.modResults.UIBackgroundModes = [...new Set([...(result.modResults.UIBackgroundModes || []), 'audio'])];
  return result;
});
