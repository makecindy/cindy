if (typeof globalThis.SharedArrayBuffer === 'undefined') {
  globalThis.SharedArrayBuffer = ArrayBuffer;
}

require('./src/debug/quietDevLogs').installDevLogFilters();
require('./src/debug/jsErrorGuard').installJsErrorGuard();
require('./src/carplay/headlessSafeArea').installCarPlayHeadlessSafeAreaWrapper();
if (__DEV__ && process.env.EXPO_PUBLIC_CINDY_MOBILE_VISUAL_MOCK === '1'
    && process.env.EXPO_PUBLIC_CINDY_AGENT_NET_SMOKE === '1') {
  void require('./src/debug/agentNetNativeSmoke').runAgentNetNativeSmoke();
}
require('expo-router/entry');
