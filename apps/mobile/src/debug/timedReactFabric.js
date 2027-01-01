const { loadWithRenderTiming } = require('./renderTiming');

module.exports = loadWithRenderTiming(
  require('scheduler'),
  () => require('react-native/Libraries/Renderer/implementations/ReactFabric-prod'),
);
