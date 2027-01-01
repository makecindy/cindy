const path = require('path');
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);
if (!config.resolver.assetExts.includes('cgz')) {
  config.resolver.assetExts.push('cgz');
}
config.transformer.babelTransformerPath = require.resolve('./babel-transformer');
const defaultGetTransformOptions = config.transformer.getTransformOptions;
config.transformer.getTransformOptions = async (...args) => {
  const base = defaultGetTransformOptions ? await defaultGetTransformOptions(...args) : {};
  return {
    ...base,
    transform: {
      ...base?.transform,
      inlineRequires: true,
    },
  };
};
const workspaceRoot = path.resolve(__dirname, '../..');
config.watchFolders = [...config.watchFolders, path.join(workspaceRoot, 'config')];
const { mobileLogUploadBuildEnv, mobileLogUploadConfigRequired } = require('../../scripts/shared/log-upload-build-env.mjs');
Object.assign(process.env, mobileLogUploadBuildEnv({
  repoRoot: workspaceRoot,
  authRegion: process.env.EXPO_PUBLIC_CINDY_AUTH_REGION || 'global',
  allowMissing: !mobileLogUploadConfigRequired(),
}));
const workspaceNodeModules = path.join(workspaceRoot, 'node_modules');
const appNodeModules = path.join(__dirname, 'node_modules');
const sharedArrayBufferPolyfill = path.join(__dirname, 'src/polyfills/sharedArrayBuffer.js');

const workspaceTsSourcePackages = [
  'agent-net',
  'agent-net-protocol',
  'auth-client',
  'device-link',
  'device-link-protocol',
  'maker-shared',
  'model-providers',
  'plugin-protocol',
  'voice-input-core',
];

config.resolver.disableHierarchicalLookup = true;
config.resolver.nodeModulesPaths = [
  appNodeModules,
  workspaceNodeModules,
  ...workspaceTsSourcePackages.map((packageName) => (
    path.join(workspaceRoot, 'packages', packageName, 'node_modules')
  )),
];
config.resolver.extraNodeModules = {
  ...config.resolver.extraNodeModules,
  '@cindy/device-link-protocol': path.join(
    workspaceRoot,
    'packages/device-link-protocol',
  ),
  react: path.join(appNodeModules, 'react'),
  'react-native': path.join(workspaceNodeModules, 'react-native'),
  'react-dom': path.join(appNodeModules, 'react-dom'),
};

const defaultGetPolyfills = config.serializer.getPolyfills;
config.serializer.getPolyfills = (ctx) => [
  sharedArrayBufferPolyfill,
  ...defaultGetPolyfills(ctx),
];

const defaultResolveRequest = config.resolver.resolveRequest;
const productionRenderer = '../implementations/ReactFabric-prod';
const timedProductionRenderer = path.join(__dirname, 'src/debug/timedReactFabric.js');
const rnDevToolsSettingsManager = '../../src/private/devsupport/rndevtools/ReactDevToolsSettingsManager';

function isWorkspaceTsSourcePackage(originModulePath) {
  return workspaceTsSourcePackages.some((packageName) => (
    originModulePath.includes(`${path.sep}packages${path.sep}${packageName}${path.sep}`)
  ));
}

const loginFixturesModule = '@cindy/auth-client/fixtures';
const loginFixturesStub = path.join(
  workspaceRoot,
  'packages/auth-client/fixtures/loginScenarios.production-stub.ts',
);
const visualMockModuleSpecifier = '@/debug/visualMock';
const visualMockSourcePath = path.join(__dirname, 'src/debug/visualMock.ts');
const visualMockStub = path.join(__dirname, 'src/debug/visualMock.production-stub.ts');

function isVisualMockBuildEnabled() {
  return /^(?:1|true|yes)$/i.test(
    (process.env.EXPO_PUBLIC_CINDY_MOBILE_VISUAL_MOCK || '').trim(),
  );
}

function shouldStubVisualMock(context) {
  return (
    (process.env.NODE_ENV === 'production' || context.dev === false) &&
    !isVisualMockBuildEnabled()
  );
}

const devEndpointManifest = path.join(workspaceRoot, 'config/endpoint.dev.json');

config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (
    process.env.EXPO_PUBLIC_CINDY_AUTH_REGION?.trim() !== 'dev' &&
    path.resolve(path.dirname(context.originModulePath), moduleName) === devEndpointManifest
  ) {
    return { type: 'empty' };
  }

  if (moduleName === loginFixturesModule && process.env.NODE_ENV === 'production') {
    return { type: 'sourceFile', filePath: loginFixturesStub };
  }

  if (
    shouldStubVisualMock(context) &&
    (moduleName === visualMockModuleSpecifier || moduleName === `${visualMockModuleSpecifier}.ts`)
  ) {
    return { type: 'sourceFile', filePath: visualMockStub };
  }

  if (moduleName === productionRenderer) {
    return { type: 'sourceFile', filePath: timedProductionRenderer };
  }

  if (moduleName === rnDevToolsSettingsManager) {
    const nativePlatform = platform === 'android' ? 'android' : 'ios';
    return context.resolveRequest(context, `${moduleName}.${nativePlatform}.js`, platform);
  }

  if (moduleName.endsWith('.js') && isWorkspaceTsSourcePackage(context.originModulePath)) {
    try {
      return context.resolveRequest(context, `${moduleName.slice(0, -3)}.ts`, platform);
    } catch {
    }
  }

  const resolved = defaultResolveRequest
    ? defaultResolveRequest(context, moduleName, platform)
    : context.resolveRequest(context, moduleName, platform);
  if (
    shouldStubVisualMock(context) &&
    resolved?.type === 'sourceFile' &&
    path.resolve(resolved.filePath) === visualMockSourcePath
  ) {
    return { type: 'sourceFile', filePath: visualMockStub };
  }
  return resolved;
};

module.exports = config;
