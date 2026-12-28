const { withInfoPlist } = require('@expo/config-plugins');

function addDownloadTaskIdentifier(infoPlist, bundleId) {
  infoPlist.BGTaskSchedulerPermittedIdentifiers = [...new Set([
    ...(infoPlist.BGTaskSchedulerPermittedIdentifiers ?? []),
    `${bundleId}.file-download.*`,
  ])];
  return infoPlist;
}

module.exports = function withFileDownloadBackground(config) {
  return withInfoPlist(config, mod => {
    mod.modResults = addDownloadTaskIdentifier(mod.modResults, config.ios.bundleIdentifier);
    return mod;
  });
};
module.exports.addDownloadTaskIdentifier = addDownloadTaskIdentifier;
