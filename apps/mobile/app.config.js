const fs = require('node:fs');
const path = require('node:path');
const appJson = require('./app.json');
const {
  loadMobileClientBuildEnv,
} = require('../../scripts/shared/client-endpoint-build-env.cjs');

function loadRegionBuildConfig(region, { selfHosted = false } = {}) {
  const dir = path.join(__dirname, 'scripts');
  const configured = process.env.CINDY_SELF_HOST_REGIONS_FILE?.trim();
  const real = configured
    ? path.resolve(dir, configured)
    : path.join(dir, 'self-host-regions.json');
  const example = path.join(dir, 'self-host-regions.json.example');
  let file = real;
  if (!fs.existsSync(real)) {
    if (selfHosted) {
      throw new Error(
        `缺少地区构建配置: ${real}。请复制 ${example} 为 self-host-regions.json 并填值`,
      );
    }
    console.warn(
      `[cindy] 缺少 ${real},本地构建回落空白模板 ${path.basename(example)}` +
        '(app 身份用内置默认,统计/Google 登录关闭)。需自定义请复制该模板为 self-host-regions.json 填值。',
    );
    file = example;
  }
  const block = JSON.parse(fs.readFileSync(file, 'utf8'))[region];
  if (!block || typeof block !== 'object') {
    throw new Error(`${path.basename(file)} 缺少 region "${region}" 配置块`);
  }
  if (selfHosted && !(block.iosBundleId?.trim() && block.androidPackage?.trim())) {
    throw new Error(
      `${path.basename(file)} 缺少 region "${region}" 的 iosBundleId/androidPackage`,
    );
  }
  if (selfHosted && !(block.tapdb?.clientId?.trim() && block.tapdb?.clientToken?.trim())) {
    throw new Error(
      `${path.basename(file)} 缺少 region "${region}" 的 tapdb.clientId/clientToken`,
    );
  }
  if (region === 'cn' && Object.hasOwn(block, 'google')) {
    throw new Error(`${path.basename(file)} 的 cn 不得配置 google;Google 登录仅允许 global 线`);
  }
  const google = block.google;
  const googleFields = ['webClientId', 'iosClientId', 'iosUrlScheme'];
  const hasGoogleConfig = googleFields.every((key) => google?.[key]?.trim());
  if (region === 'global' && selfHosted && !hasGoogleConfig) {
    throw new Error(
      `${path.basename(file)} 缺少 global.google.webClientId/iosClientId/iosUrlScheme`,
    );
  }
  if (!hasGoogleConfig && googleFields.some((key) => google?.[key]?.trim())) {
    throw new Error(
      `${path.basename(file)} 的 global.google 三个字段须同时填写或同时留空`,
    );
  }
  let normalizedGoogle;
  if (hasGoogleConfig) {
    const webClientId = google.webClientId.trim();
    const iosClientId = google.iosClientId.trim();
    const iosUrlScheme = google.iosUrlScheme.trim();
    const clientIdSuffix = '.apps.googleusercontent.com';
    if (!webClientId.endsWith(clientIdSuffix) || !iosClientId.endsWith(clientIdSuffix)) {
      throw new Error(`${path.basename(file)} 的 global.google client id 格式无效`);
    }
    const expectedScheme = `com.googleusercontent.apps.${iosClientId.slice(0, -clientIdSuffix.length)}`;
    if (iosUrlScheme !== expectedScheme) {
      throw new Error(
        `${path.basename(file)} 的 global.google.iosUrlScheme 必须由 iosClientId 反写为 ${expectedScheme}`,
      );
    }
    normalizedGoogle = { webClientId, iosClientId, iosUrlScheme };
  }
  const normalizedBlock = { ...block };
  delete normalizedBlock.google;
  if (normalizedGoogle) normalizedBlock.google = normalizedGoogle;
  return normalizedBlock;
}

const SELFHOST_UPDATES_PLACEHOLDER_URL = 'https://selfhost.invalid/manifest';

function resolveMobileBuildEnv() {
  return loadMobileClientBuildEnv();
}

function resolveManifestBaseUrl(region) {
  const previousRegion = process.env.EXPO_PUBLIC_CINDY_AUTH_REGION;
  try {
    process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = region;
    const peerBuildEnv = loadMobileClientBuildEnv();
    return peerBuildEnv.EXPO_PUBLIC_ENDPOINT_MANIFEST_BASE_URL;
  } finally {
    if (previousRegion === undefined) {
      delete process.env.EXPO_PUBLIC_CINDY_AUTH_REGION;
    } else {
      process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = previousRegion;
    }
  }
}

function resolvePeerManifestBaseUrl(region) {
  return resolveManifestBaseUrl(region === 'global' ? 'cn' : 'global');
}

const REGION_CONFIG = {
  cn: {
    scheme: 'cindycn',
    iosBundleIdentifier: 'com.xd.cindycn',
    androidPackage: 'com.xd.cindycn',
    universalLinkHost: 'cindy.cn',
  },
  global: {
    scheme: 'cindy',
    iosBundleIdentifier: 'com.xd.cindy',
    androidPackage: 'com.xd.cindy',
    universalLinkHost: 'cindy.app',
  },
  dev: {
    scheme: 'cindydev',
    iosBundleIdentifier: 'com.xd.cindydev',
    androidPackage: 'com.xd.cindydev',
    universalLinkHost: null,
  },
};

function resolveRegion() {
  const region = process.env.EXPO_PUBLIC_CINDY_AUTH_REGION?.trim() || 'cn';
  if (region !== 'cn' && region !== 'global' && region !== 'dev') {
    throw new Error(
      `EXPO_PUBLIC_CINDY_AUTH_REGION must be cn, global or dev, got: ${region}`,
    );
  }
  return region;
}

function resolveAppStoreId(region) {
  const regionKey = {
    cn: 'CINDY_CN_APP_STORE_ID',
    global: 'CINDY_GLOBAL_APP_STORE_ID',
    dev: 'CINDY_DEV_APP_STORE_ID',
  }[region];
  const value = (process.env[regionKey] || '').trim();
  const requiresId =
    process.env.XDT_REQUIRE_APP_STORE_ID === '1' ||
    [
      'production',
      'testflight',
      'production-global',
      'testflight-global',
    ].includes((process.env.EAS_BUILD_PROFILE || '').replace(/-(watch|carplay|voice-keyboard)$/, ''));
  if (requiresId && !/^\d+$/.test(value)) {
    throw new Error(
      `Missing numeric ${regionKey} for ${region} App Store build`,
    );
  }
  return value;
}

function withNativeAuthPlugins(plugins, env, region) {
  const next = [...plugins];
  if (env.googleIosUrlScheme) {
    next.push([
      '@react-native-google-signin/google-signin',
      { iosUrlScheme: env.googleIosUrlScheme },
    ]);
  }
  const wechatEnabled = region === 'cn' || region === 'dev';
  const appId = wechatEnabled ? env.wechatAppId?.trim() || '' : '';
  const universalLink = wechatEnabled ? env.wechatUniversalLink?.trim() || '' : '';
  if (!!appId !== !!universalLink) {
    throw new Error(
      'EXPO_PUBLIC_CINDY_WECHAT_APP_ID and EXPO_PUBLIC_CINDY_WECHAT_UNIVERSAL_LINK must both be set or both be empty',
    );
  }
  if (appId && universalLink) {
    let parsed;
    try {
      parsed = new URL(universalLink);
    } catch {
      throw new Error('EXPO_PUBLIC_CINDY_WECHAT_UNIVERSAL_LINK must be an https URL');
    }
    if (
      parsed.protocol !== 'https:' ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      throw new Error(
        'EXPO_PUBLIC_CINDY_WECHAT_UNIVERSAL_LINK must be an https URL without credentials, query, or fragment',
      );
    }
    next.push([
      'xdt-wechat-login/plugin',
      { appId, universalLink },
    ]);
  }
  return next;
}

module.exports = (context = {}) => {
  const baseConfig = context.config ?? appJson.expo;
  const region = resolveRegion();
  const mobileBuildEnv = resolveMobileBuildEnv();
  const mobileBundleEnv = {
    ...mobileBuildEnv,
    EXPO_PUBLIC_ENDPOINT_MANIFEST_PEER_BASE_URL:
      resolvePeerManifestBaseUrl(region),
    ...(region === 'dev'
      ? {
          EXPO_PUBLIC_CINDY_DEV_RELEASE_ENDPOINT_MANIFEST_BASE_URL:
            resolveManifestBaseUrl('cn'),
        }
      : {}),
  };
  for (const [key, value] of Object.entries(mobileBundleEnv)) {
    if (!process.env[key]?.trim()) process.env[key] = value;
  }
  const currentManifestBase = process.env.EXPO_PUBLIC_ENDPOINT_MANIFEST_BASE_URL;
  const peerManifestBase = process.env.EXPO_PUBLIC_ENDPOINT_MANIFEST_PEER_BASE_URL;
  if (
    process.env.NODE_ENV === 'production' &&
    region !== 'dev' &&
    peerManifestBase.trim().replace(/\/+$/, '') === currentManifestBase.trim().replace(/\/+$/, '')
  ) {
    process.env.EXPO_PUBLIC_ENDPOINT_MANIFEST_PEER_BASE_URL =
      mobileBundleEnv.EXPO_PUBLIC_ENDPOINT_MANIFEST_PEER_BASE_URL;
  }
  if (region === 'dev') {
    process.env.EXPO_PUBLIC_CINDY_DEV_RELEASE_ENDPOINT_MANIFEST_BASE_URL =
      mobileBundleEnv.EXPO_PUBLIC_CINDY_DEV_RELEASE_ENDPOINT_MANIFEST_BASE_URL;
  } else {
    delete process.env
      .EXPO_PUBLIC_CINDY_DEV_RELEASE_ENDPOINT_MANIFEST_BASE_URL;
  }
  const selfHosted = process.env.EXPO_PUBLIC_XDT_OTA_SELFHOST === '1';
  const usesLocalRegionConfig =
    process.env.CINDY_USE_LOCAL_REGION_CONFIG === '1';
  const usesRegionConfig = selfHosted || usesLocalRegionConfig;
  const regionBuildConfig = usesRegionConfig
    ? loadRegionBuildConfig(region, { selfHosted })
    : null;
  const builtInRegional = REGION_CONFIG[region];
  let regional = builtInRegional;
  if (regionBuildConfig) {
    const iosBundleIdentifier =
      regionBuildConfig.iosBundleId?.trim() || builtInRegional.iosBundleIdentifier;
    const androidPackage =
      regionBuildConfig.androidPackage?.trim() || builtInRegional.androidPackage;
    if (
      iosBundleIdentifier !== regionBuildConfig.iosBundleId?.trim() ||
      androidPackage !== regionBuildConfig.androidPackage?.trim()
    ) {
      console.warn(
        `[cindy] self-host-regions 的 ${region} 身份字段留空,本地构建回落内置身份 ` +
          `${iosBundleIdentifier} / ${androidPackage}(真机安装可能与商店版同 id 冲突,` +
          '可在 self-host-regions.json 填自己的 bundle id)。',
      );
    }
    regional = { ...builtInRegional, iosBundleIdentifier, androidPackage };
  }
  const universalLinkHost = usesLocalRegionConfig ? null : builtInRegional.universalLinkHost;
  const regionGoogle = regionBuildConfig?.google;
  const regionTapdb = regionBuildConfig?.tapdb;
  resolveAppStoreId(region);
  const easOwner = process.env.EAS_OWNER?.trim();
  const easProjectId = process.env.EAS_PROJECT_ID?.trim();
  let next = {
    ...baseConfig,
    ...(easOwner ? { owner: easOwner } : {}),
    scheme: regional.scheme,
    ios: {
      ...baseConfig.ios,
      bundleIdentifier: regional.iosBundleIdentifier,
      usesAppleSignIn: true,
      ...(universalLinkHost && regional.iosBundleIdentifier === builtInRegional.iosBundleIdentifier
        ? {
            associatedDomains: [
              ...new Set([
                ...(baseConfig.ios?.associatedDomains || []),
                `applinks:${universalLinkHost}`,
              ]),
            ],
          }
        : {}),
    },
    android: {
      ...baseConfig.android,
      package: regional.androidPackage,
      ...(universalLinkHost && regional.androidPackage === builtInRegional.androidPackage
        ? {
            intentFilters: [
              ...(baseConfig.android?.intentFilters || []),
              {
                action: 'VIEW',
                autoVerify: true,
                data: [
                  {
                    scheme: 'https',
                    host: universalLinkHost,
                    pathPrefix: '/app/login',
                  },
                ],
                category: ['BROWSABLE', 'DEFAULT'],
              },
            ],
          }
        : {}),
      ...(process.env.CINDY_ANDROID_GOOGLE_SERVICES_FILE?.trim()
        ? { googleServicesFile: process.env.CINDY_ANDROID_GOOGLE_SERVICES_FILE.trim() } : {}),
    },
    ...(easProjectId
      ? { updates: { url: `https://u.expo.dev/${easProjectId}`, enabled: true } }
      : {}),
    plugins: withNativeAuthPlugins(baseConfig.plugins || [], {
      googleIosUrlScheme: usesRegionConfig
        ? regionGoogle?.iosUrlScheme
        : process.env.EXPO_PUBLIC_CINDY_GOOGLE_IOS_URL_SCHEME?.trim(),
      wechatAppId: process.env.EXPO_PUBLIC_CINDY_WECHAT_APP_ID?.trim(),
      wechatUniversalLink:
        process.env.EXPO_PUBLIC_CINDY_WECHAT_UNIVERSAL_LINK?.trim(),
    }, region),
    extra: {
      ...baseConfig.extra,
      ...(easProjectId ? { eas: { projectId: easProjectId } } : {}),
      cindy: {
        authRegion: region,
        ...(usesRegionConfig
          ? {
              regionConfigSource: 'self-host-regions',
              ...(regionTapdb?.clientId?.trim() && regionTapdb?.clientToken?.trim()
                ? {
                    tapdb: {
                      clientId: regionTapdb.clientId.trim(),
                      clientToken: regionTapdb.clientToken.trim(),
                      region,
                    },
                  }
                : {}),
              ...(regionGoogle
                ? {
                    google: {
                      webClientId: regionGoogle.webClientId,
                      iosClientId: regionGoogle.iosClientId,
                      iosUrlScheme: regionGoogle.iosUrlScheme,
                    },
                  }
                : {}),
            }
          : {}),
      },
      xdtProductionEnv: mobileBuildEnv,
    },
  };

  if (process.env.EXPO_PUBLIC_APP_VARIANT === 'beta') {
    const betaDev = process.env.EXPO_PUBLIC_BETA_DEV?.trim();
    const suffix = betaDev ? ` Beta (${betaDev})` : ' Beta';
    next = { ...next, name: `${next.name}${suffix}` };
  }

  if (selfHosted) {
    const nativeOta = process.env.CINDY_MOBILE_OTA_NATIVE?.trim();
    if (nativeOta && nativeOta !== '0' && nativeOta !== '1') {
      throw new Error('CINDY_MOBILE_OTA_NATIVE must be 0 or 1');
    }
    const rawVersionCode = process.env.XDT_ANDROID_VERSION_CODE?.trim();
    const versionCode = rawVersionCode ? Number(rawVersionCode) : undefined;
    next = {
      ...next,
      android: {
        ...next.android,
        permissions: [...new Set([
          ...(next.android.permissions || []),
          'android.permission.REQUEST_INSTALL_PACKAGES',
        ])],
        ...(Number.isInteger(versionCode) && versionCode > 0 ? { versionCode } : {}),
      },
      updates: {
        ...next.updates,
        url: SELFHOST_UPDATES_PLACEHOLDER_URL,
        checkAutomatically: 'NEVER',
        disableAntiBrickingMeasures: true,
      },
    };

    if (nativeOta === '1') {
      const { resolveUpdatesUrl, requestHeaders, nativeSourceHash } = require('./plugins/selfhost-ota/contract');
      next = {
        ...next,
        plugins: [...next.plugins, ['./plugins/with-selfhost-ota', { sourceHash: nativeSourceHash() }]],
        updates: {
          ...next.updates,
          url: resolveUpdatesUrl(process.env.CINDY_MOBILE_UPDATES_URL),
          requestHeaders: requestHeaders('release'),
          checkAutomatically: 'NEVER',
          disableAntiBrickingMeasures: false,
        },
      };
    }
  }

  if (process.env.CINDY_MOBILE_CARPLAY === '1') {
    next = { ...next, plugins: [...next.plugins, ['./plugins/with-carplay', { enabled: true }]] };
  }

  if (process.env.CINDY_MOBILE_WATCH === '1') {
    next = { ...next, plugins: [...next.plugins, ['./plugins/with-watch-voice', { enabled: true }]] };
  }

  if (process.env.CINDY_MOBILE_VOICE_KEYBOARD === '1') {
    next = { ...next, plugins: [...next.plugins, ['./plugins/with-voice-keyboard', { enabled: true }]] };
  }

  return next;
};
