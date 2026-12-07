const { withGradleProperties } = require("@expo/config-plugins");

const PROPERTY_KEY = "AsyncStorage_db_size_in_MB";
const DATABASE_SIZE_MB = 64;

function setAsyncStorageDbSize(properties) {
  const value = String(DATABASE_SIZE_MB);
  const existing = properties.find(
    (item) => item.type === "property" && item.key === PROPERTY_KEY,
  );
  if (existing) {
    existing.value = value;
    return properties;
  }
  properties.push({ type: "property", key: PROPERTY_KEY, value });
  return properties;
}

function withAsyncStorageDbSize(config) {
  return withGradleProperties(config, (androidConfig) => {
    androidConfig.modResults = setAsyncStorageDbSize(androidConfig.modResults);
    return androidConfig;
  });
}

module.exports = withAsyncStorageDbSize;
module.exports.setAsyncStorageDbSize = setAsyncStorageDbSize;
module.exports.DATABASE_SIZE_MB = DATABASE_SIZE_MB;
