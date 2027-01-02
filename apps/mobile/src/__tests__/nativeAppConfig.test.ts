import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const managedEnvKeys = [
  'CINDY_CN_APP_STORE_ID',
  'CINDY_GLOBAL_APP_STORE_ID',
  'EAS_BUILD_PROFILE',
  'EAS_OWNER',
  'EAS_PROJECT_ID',
  'EXPO_PUBLIC_APP_VARIANT',
  'EXPO_PUBLIC_BETA_DEV',
  'EXPO_PUBLIC_CINDY_AUTH_REGION',
  'EXPO_PUBLIC_CINDY_DEV_RELEASE_ENDPOINT_MANIFEST_BASE_URL',
  'EXPO_PUBLIC_ENDPOINT_MANIFEST_BASE_URL',
  'EXPO_PUBLIC_ENDPOINT_MANIFEST_PEER_BASE_URL',
  'EXPO_PUBLIC_XDT_OTA_SELFHOST',
  'EXPO_PUBLIC_XDT_OTA_URL',
  'EXPO_PUBLIC_CINDY_GOOGLE_WEB_CLIENT_ID',
  'EXPO_PUBLIC_CINDY_GOOGLE_IOS_CLIENT_ID',
  'EXPO_PUBLIC_CINDY_GOOGLE_IOS_URL_SCHEME',
  'EXPO_PUBLIC_CINDY_WECHAT_APP_ID',
  'EXPO_PUBLIC_CINDY_WECHAT_UNIVERSAL_LINK',
  'CINDY_USE_LOCAL_REGION_CONFIG',
  'CINDY_SELF_HOST_REGIONS_FILE',
  'CINDY_MOBILE_OTA_NATIVE',
  'CINDY_MOBILE_CARPLAY',
  'CINDY_MOBILE_WATCH',
  'CINDY_MOBILE_UPDATES_URL',
];
let previousEnv: Record<string, string | undefined>;
const temporaryDirs: string[] = [];

beforeEach(() => {
  previousEnv = Object.fromEntries(
    managedEnvKeys.map((key) => [key, process.env[key]]),
  );
  for (const key of managedEnvKeys) delete process.env[key];
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const key of managedEnvKeys) {
    const value = previousEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of temporaryDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('mobile native app config', () => {
  it('resolves localized iOS permission resources without leaking them into Android', async () => {
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));
    const { getResolvedLocalesAsync } = require(join(dirname(require.resolve('@expo/config-plugins')), 'utils/locales.js'));
    const config = buildConfig();
    const ios = await getResolvedLocalesAsync(process.cwd(), config.locales, 'ios');
    expect(Object.keys(ios.localesMap).sort()).toEqual(['de', 'en', 'es', 'fr', 'id', 'ja', 'ko', 'pt-BR', 'pt-PT', 'zh-Hans', 'zh-Hant']);
    expect(ios.localesMap.fr.NSCameraUsageDescription).toContain('Cindy');
    expect(ios.localesMap['pt-PT'].NSPhotoLibraryUsageDescription).not.toBe(ios.localesMap.en.NSPhotoLibraryUsageDescription);
    for (const copy of Object.values(ios.localesMap) as Record<string, string>[]) {
      for (const key of ['NSCameraUsageDescription', 'NSMicrophoneUsageDescription', 'NSPhotoLibraryUsageDescription']) {
        expect(copy[key]?.trim()).toBeTruthy();
      }
    }
    const android = await getResolvedLocalesAsync(process.cwd(), config.locales, 'android');
    expect(Object.values(android.localesMap).every(copy => Object.keys(copy as object).length === 0)).toBe(true);
  });

  it('generates all three official WeChat query schemes without dropping existing callbacks', async () => {
    const withWechatLogin = require(resolve(process.cwd(), 'modules/xdt-wechat-login/plugin/index.js'));
    const config = withWechatLogin({ name: 'Test app', slug: 'test-app' }, {
      appId: 'wx-test-mobile',
      universalLink: 'https://login.example.com/app/',
    });
    const result = await config.mods.ios.infoPlist({
      ...config,
      modResults: {
        LSApplicationQueriesSchemes: ['existing-app', 'weixin'],
        CFBundleURLTypes: [{ CFBundleURLSchemes: ['cindycn'] }],
      },
      modRequest: { platform: 'ios', modName: 'infoPlist' },
    });
    expect(result.modResults.LSApplicationQueriesSchemes).toEqual([
      'existing-app', 'weixin', 'weixinULAPI', 'weixinURLParamsAPI',
    ]);
    expect(result.modResults.CFBundleURLTypes).toEqual([
      { CFBundleURLSchemes: ['cindycn'] },
      { CFBundleURLName: 'wx-test-mobile', CFBundleURLSchemes: ['wx-test-mobile'] },
    ]);
  });

  it('enables the existing WeChat SDK plugin only for configured CN builds', () => {
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));
    process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = 'cn';
    expect(buildConfig().plugins).not.toContainEqual(expect.arrayContaining(['xdt-wechat-login/plugin']));
    process.env.EXPO_PUBLIC_CINDY_WECHAT_APP_ID = ' wx-test-mobile ';
    process.env.EXPO_PUBLIC_CINDY_WECHAT_UNIVERSAL_LINK = ' https://login.example.com/wechat/ ';
    expect(buildConfig().plugins).toContainEqual([
      'xdt-wechat-login/plugin',
      { appId: 'wx-test-mobile', universalLink: 'https://login.example.com/wechat/' },
    ]);
    process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = 'global';
    expect(buildConfig().plugins).not.toContainEqual(expect.arrayContaining(['xdt-wechat-login/plugin']));
  });

  it.each([
    ['wx-test-mobile', ''],
    ['', 'https://login.example.com/wechat/'],
    ['wx-test-mobile', 'http://login.example.com/wechat/'],
    ['wx-test-mobile', 'not-a-url'],
    ['wx-test-mobile', 'https://user:pass@login.example.com/wechat/'],
    ['wx-test-mobile', 'https://login.example.com/wechat/?source=build'],
    ['wx-test-mobile', 'https://login.example.com/wechat/#callback'],
  ])('rejects incomplete or invalid WeChat config before native generation (%s, %s)', (appId, link) => {
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));
    process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = 'cn';
    process.env.EXPO_PUBLIC_CINDY_WECHAT_APP_ID = appId;
    process.env.EXPO_PUBLIC_CINDY_WECHAT_UNIVERSAL_LINK = link;
    expect(() => buildConfig()).toThrow(/EXPO_PUBLIC_CINDY_WECHAT/);
  });
  it('defaults to the CN app identity and requires an explicit Global build', () => {
    const appJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'app.json'), 'utf8'),
    );
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));

    const cn = buildConfig({ config: appJson.expo });
    expect(cn.scheme).toBe('cindycn');
    expect(cn.ios.bundleIdentifier).toBe('com.xd.cindycn');
    expect(cn.android.package).toBe('com.xd.cindycn');
    expect(cn.extra.cindy.authRegion).toBe('cn');

    process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = 'global';
    const global = buildConfig({ config: appJson.expo });
    expect(global.scheme).toBe('cindy');
    expect(global.ios.bundleIdentifier).toBe('com.xd.cindy');
    expect(global.android.package).toBe('com.xd.cindy');
    expect(global.extra.cindy.authRegion).toBe('global');

    process.env.EXPO_PUBLIC_APP_VARIANT = 'beta';
    process.env.EXPO_PUBLIC_BETA_DEV = 'carol';
    expect(buildConfig({ config: appJson.expo }).name).toBe(
      'Cindy Beta (carol)',
    );
  });

  it('registers regional Universal Links and Android App Links for /app/login in cn and global', () => {
    const appJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'app.json'), 'utf8'),
    );
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));

    const cn = buildConfig({
      config: {
        ...appJson.expo,
        ios: {
          ...appJson.expo.ios,
          associatedDomains: ['applinks:cindy.cn', 'applinks:existing.example.com'],
        },
        android: {
          ...appJson.expo.android,
          intentFilters: [{ action: 'VIEW', data: [{ scheme: 'cindycn' }], category: ['DEFAULT'] }],
        },
      },
    });
    expect(cn.ios.associatedDomains).toEqual([
      'applinks:cindy.cn',
      'applinks:existing.example.com',
    ]);
    expect(cn.ios.associatedDomains).not.toContain('applinks:cindy.app');
    expect(cn.android.intentFilters).toContainEqual({
      action: 'VIEW',
      data: [{ scheme: 'cindycn' }],
      category: ['DEFAULT'],
    });
    expect(cn.android.intentFilters).toContainEqual(expect.objectContaining({
      action: 'VIEW',
      autoVerify: true,
      data: [{ scheme: 'https', host: 'cindy.cn', pathPrefix: '/app/login' }],
      category: ['BROWSABLE', 'DEFAULT'],
    }));

    process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = 'global';
    const global = buildConfig({ config: appJson.expo });
    expect(global.ios.associatedDomains).toContain('applinks:cindy.app');
    expect(global.ios.associatedDomains).not.toContain('applinks:cindy.cn');
    expect(global.android.intentFilters).toContainEqual(expect.objectContaining({
      action: 'VIEW',
      autoVerify: true,
      data: [{ scheme: 'https', host: 'cindy.app', pathPrefix: '/app/login' }],
      category: ['BROWSABLE', 'DEFAULT'],
    }));
  });

  it.each([
    { iosBundleId: 'com.local.cindycn', androidPackage: 'com.xd.cindycn', iosLink: false, androidLink: true },
    { iosBundleId: 'com.xd.cindycn', androidPackage: 'com.local.cindycn', iosLink: true, androidLink: false },
    { iosBundleId: 'com.local.cindycn', androidPackage: 'com.local.cindycn', iosLink: false, androidLink: false },
  ])('only adds official login links for matching self-host platform identities ($iosBundleId / $androidPackage)', ({ iosBundleId, androidPackage, iosLink, androidLink }) => {
    const appJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'app.json'), 'utf8'),
    );
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));
    const configDir = mkdtempSync(join(tmpdir(), 'cindy-selfhost-login-links-'));
    temporaryDirs.push(configDir);
    const regionsPath = join(configDir, 'regions.json');
    writeFileSync(regionsPath, JSON.stringify({
      cn: { iosBundleId, androidPackage, tapdb: { clientId: 'json-id', clientToken: 'json-token' } },
    }));
    process.env.CINDY_SELF_HOST_REGIONS_FILE = regionsPath;
    process.env.EXPO_PUBLIC_XDT_OTA_SELFHOST = '1';
    const existingIntent = { action: 'VIEW', data: [{ scheme: 'cindycn' }], category: ['DEFAULT'] };

    const config = buildConfig({
      config: {
        ...appJson.expo,
        ios: { ...appJson.expo.ios, associatedDomains: ['applinks:existing.example.com'] },
        android: { ...appJson.expo.android, intentFilters: [existingIntent] },
      },
    });

    expect(config.ios.associatedDomains).toEqual([
      'applinks:existing.example.com',
      ...(iosLink ? ['applinks:cindy.cn'] : []),
    ]);
    expect(config.android.intentFilters).toEqual([
      existingIntent,
      ...(androidLink ? [expect.objectContaining({
        autoVerify: true,
        data: [{ scheme: 'https', host: 'cindy.cn', pathPrefix: '/app/login' }],
      })] : []),
    ]);
  });

  it('injects the peer manifest URL into Metro without adding it to the Expo fingerprint', () => {
    const appJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'app.json'), 'utf8'),
    );
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));

    const cn = buildConfig({ config: appJson.expo });
    expect(
      process.env.EXPO_PUBLIC_ENDPOINT_MANIFEST_PEER_BASE_URL,
    ).toBe('https://hotfix.cindy.app/cindy');
    expect(cn.extra.xdtProductionEnv).toEqual({
      EXPO_PUBLIC_CINDY_AUTH_REGION: 'cn',
      EXPO_PUBLIC_ENDPOINT_MANIFEST_BASE_URL:
        'https://hotfix.cindy.com.cn/cindy',
    });
    expect(cn.extra.xdtProductionEnv).not.toHaveProperty(
      'EXPO_PUBLIC_ENDPOINT_MANIFEST_PEER_BASE_URL',
    );
  });

  it.each([
    ['production', 'global', ' https://local.example.invalid/bootstrap/// ', 'https://hotfix.cindy.com.cn/cindy'],
    ['production', 'cn', 'https://local.example.invalid/bootstrap', 'https://hotfix.cindy.app/cindy'],
    ['production', 'global', 'https://peer.example.invalid/bootstrap/', 'https://peer.example.invalid/bootstrap/'],
    ['development', 'cn', 'https://local.example.invalid/bootstrap/', 'https://local.example.invalid/bootstrap/'],
  ] as const)('resolves the %s %s manifest peer from %s', (mode, region, inherited, expected) => {
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));
    vi.stubEnv('NODE_ENV', mode);
    process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = region;
    process.env.EXPO_PUBLIC_ENDPOINT_MANIFEST_BASE_URL = 'https://local.example.invalid/bootstrap';
    process.env.EXPO_PUBLIC_ENDPOINT_MANIFEST_PEER_BASE_URL = inherited;

    const config = buildConfig();

    expect(process.env.EXPO_PUBLIC_ENDPOINT_MANIFEST_PEER_BASE_URL).toBe(expected);
    expect(process.env.EXPO_PUBLIC_ENDPOINT_MANIFEST_BASE_URL).toBe('https://local.example.invalid/bootstrap');
    expect(config.extra.xdtProductionEnv).not.toHaveProperty('EXPO_PUBLIC_ENDPOINT_MANIFEST_PEER_BASE_URL');
  });

  it('keeps the CN Release manifest injection CindyDev-only and outside Expo config', () => {
    const appJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'app.json'), 'utf8'),
    );
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));

    process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = 'cn';
    process.env.EXPO_PUBLIC_CINDY_DEV_RELEASE_ENDPOINT_MANIFEST_BASE_URL =
      'https://stale-release.example.invalid/app';
    const cn = buildConfig({ config: appJson.expo });
    expect(
      process.env.EXPO_PUBLIC_CINDY_DEV_RELEASE_ENDPOINT_MANIFEST_BASE_URL,
    ).toBeUndefined();
    expect(JSON.stringify(cn)).not.toContain(
      'EXPO_PUBLIC_CINDY_DEV_RELEASE_ENDPOINT_MANIFEST_BASE_URL',
    );

    process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = 'global';
    process.env.EXPO_PUBLIC_CINDY_DEV_RELEASE_ENDPOINT_MANIFEST_BASE_URL =
      'https://stale-release.example.invalid/app';
    const global = buildConfig({ config: appJson.expo });
    expect(
      process.env.EXPO_PUBLIC_CINDY_DEV_RELEASE_ENDPOINT_MANIFEST_BASE_URL,
    ).toBeUndefined();
    expect(JSON.stringify(global)).not.toContain(
      'EXPO_PUBLIC_CINDY_DEV_RELEASE_ENDPOINT_MANIFEST_BASE_URL',
    );
  });

  it('injects EAS owner / projectId / updates from env and omits them when unset', () => {
    const appJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'app.json'), 'utf8'),
    );
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));

    expect(appJson.expo.owner).toBeUndefined();
    expect(appJson.expo.updates).toBeUndefined();
    expect(appJson.expo.extra?.eas).toBeUndefined();

    const bare = buildConfig({ config: appJson.expo });
    expect(bare.owner).toBeUndefined();
    expect(bare.updates).toBeUndefined();
    expect(bare.extra.eas).toBeUndefined();

    process.env.EAS_OWNER = 'acme-org';
    process.env.EAS_PROJECT_ID = '11111111-2222-3333-4444-555555555555';
    const injected = buildConfig({ config: appJson.expo });
    expect(injected.owner).toBe('acme-org');
    expect(injected.extra.eas).toEqual({
      projectId: '11111111-2222-3333-4444-555555555555',
    });
    expect(injected.updates).toEqual({
      url: 'https://u.expo.dev/11111111-2222-3333-4444-555555555555',
      enabled: true,
    });
  });

  it('self-host builds use endpoint-driven OTA without baking the update server URL', () => {
    const appJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'app.json'), 'utf8'),
    );
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));

    const regular = buildConfig({ config: appJson.expo });
    expect(regular.updates).toBeUndefined();
    expect(regular.android.permissions).not.toContain('android.permission.REQUEST_INSTALL_PACKAGES');

    const configDir = mkdtempSync(join(tmpdir(), 'cindy-selfhost-regions-'));
    temporaryDirs.push(configDir);
    const regionsPath = join(configDir, 'regions.json');
    writeFileSync(regionsPath, JSON.stringify({
      cn: {
        iosBundleId: 'com.xd.cindycn',
        androidPackage: 'com.xd.cindycn',
        tapdb: { clientId: 'json-id', clientToken: 'json-token' },
      },
      global: {
        iosBundleId: 'com.xd.cindy',
        androidPackage: 'com.xd.cindy',
        google: {
          webClientId: 'web.apps.googleusercontent.com',
          iosClientId: 'ios.apps.googleusercontent.com',
          iosUrlScheme: 'com.googleusercontent.apps.ios',
        },
        tapdb: { clientId: 'json-id', clientToken: 'json-token' },
      },
    }));
    process.env.CINDY_SELF_HOST_REGIONS_FILE = regionsPath;
    process.env.EXPO_PUBLIC_XDT_OTA_SELFHOST = '1';
    process.env.EXPO_PUBLIC_XDT_OTA_URL = 'https://must-not-be-baked.example.com';
    process.env.EXPO_PUBLIC_CINDY_GOOGLE_WEB_CLIENT_ID = 'ambient-web';
    process.env.EXPO_PUBLIC_CINDY_GOOGLE_IOS_CLIENT_ID = 'ambient-ios';
    process.env.EXPO_PUBLIC_CINDY_GOOGLE_IOS_URL_SCHEME = 'ambient-scheme';
    const selfHosted = buildConfig({ config: appJson.expo });
    expect(selfHosted.updates).toMatchObject({
      url: 'https://selfhost.invalid/manifest',
      checkAutomatically: 'NEVER',
      disableAntiBrickingMeasures: true,
    });
    expect(selfHosted.updates).not.toHaveProperty('requestHeaders');
    expect(JSON.stringify(selfHosted)).not.toContain('must-not-be-baked.example.com');
    expect(selfHosted.ios.bundleIdentifier).toBe('com.xd.cindycn');
    expect(selfHosted.android.package).toBe('com.xd.cindycn');
    expect(selfHosted.android.permissions).toContain('android.permission.REQUEST_INSTALL_PACKAGES');
    expect(selfHosted.extra.cindy.tapdb).toEqual({
      clientId: 'json-id',
      clientToken: 'json-token',
      region: 'cn',
    });
    expect(selfHosted.extra.cindy).not.toHaveProperty('google');
    expect(selfHosted.plugins).not.toContainEqual(
      expect.arrayContaining(['@react-native-google-signin/google-signin']),
    );

    process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = 'global';
    const selfHostedGlobal = buildConfig({ config: appJson.expo });
    expect(selfHostedGlobal.ios.bundleIdentifier).toBe('com.xd.cindy');
    expect(selfHostedGlobal.android.package).toBe('com.xd.cindy');
    expect(selfHostedGlobal.ios.associatedDomains).toContain('applinks:cindy.app');
    expect(selfHostedGlobal.android.intentFilters).toContainEqual(expect.objectContaining({
      autoVerify: true,
      data: [{ scheme: 'https', host: 'cindy.app', pathPrefix: '/app/login' }],
    }));
    expect(selfHostedGlobal.android.permissions).toContain('android.permission.REQUEST_INSTALL_PACKAGES');
    expect(selfHostedGlobal.extra.cindy.tapdb.region).toBe('global');
    expect(selfHostedGlobal.extra.cindy.google).toEqual({
      webClientId: 'web.apps.googleusercontent.com',
      iosClientId: 'ios.apps.googleusercontent.com',
      iosUrlScheme: 'com.googleusercontent.apps.ios',
    });
    expect(selfHostedGlobal.plugins).toContainEqual([
      '@react-native-google-signin/google-signin',
      { iosUrlScheme: 'com.googleusercontent.apps.ios' },
    ]);
  });

  it('enables the native contract only for an explicitly opted-in self-host cold build', () => {
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));
    const config = JSON.parse(readFileSync(resolve(process.cwd(), 'app.json'), 'utf8')).expo;
    const regular = buildConfig({ config });
    const directory = mkdtempSync(join(tmpdir(), 'cindy-native-ota-regions-'));
    temporaryDirs.push(directory);
    process.env.CINDY_SELF_HOST_REGIONS_FILE = join(directory, 'regions.json');
    writeFileSync(process.env.CINDY_SELF_HOST_REGIONS_FILE, JSON.stringify({ cn: {
      iosBundleId: 'com.xd.cindycn', androidPackage: 'com.xd.cindycn',
      tapdb: { clientId: 'test-id', clientToken: 'test-token' },
    } }));
    process.env.CINDY_MOBILE_OTA_NATIVE = '1';
    expect(buildConfig({ config })).toEqual(regular);
    process.env.EXPO_PUBLIC_XDT_OTA_SELFHOST = '1';
    expect(() => buildConfig({ config })).toThrow('CINDY_MOBILE_UPDATES_URL');
    process.env.CINDY_MOBILE_UPDATES_URL = 'https://updates.example.invalid/root';
    const native = buildConfig({ config });
    expect(native.updates).toMatchObject({
      url: 'https://updates.example.invalid/root/manifest', checkAutomatically: 'NEVER',
      disableAntiBrickingMeasures: false,
      requestHeaders: { 'EAS-Client-ID': '00000000-0000-4000-8000-000000000000', 'x-cindy-update-channel': '' },
    });
    expect(native.plugins).toContainEqual(['./plugins/with-selfhost-ota', { sourceHash: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
    process.env.CINDY_MOBILE_OTA_NATIVE = '0';
    const legacy = buildConfig({ config });
    expect(legacy.updates.url).toBe('https://selfhost.invalid/manifest');
    expect(legacy.updates).not.toHaveProperty('requestHeaders');
    expect(legacy.plugins).not.toContainEqual(expect.arrayContaining(['./plugins/with-selfhost-ota']));
  });

  it('keeps the existing EAS Google environment path outside self-host builds', () => {
    const appJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'app.json'), 'utf8'),
    );
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));
    process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = 'global';
    process.env.EXPO_PUBLIC_CINDY_GOOGLE_WEB_CLIENT_ID =
      'eas-web.apps.googleusercontent.com';
    process.env.EXPO_PUBLIC_CINDY_GOOGLE_IOS_CLIENT_ID =
      'eas-ios.apps.googleusercontent.com';
    process.env.EXPO_PUBLIC_CINDY_GOOGLE_IOS_URL_SCHEME =
      'com.googleusercontent.apps.eas-ios';

    const global = buildConfig({ config: appJson.expo });
    expect(global.extra.cindy).toEqual({ authRegion: 'global' });
    expect(global.plugins).toContainEqual([
      '@react-native-google-signin/google-signin',
      { iosUrlScheme: 'com.googleusercontent.apps.eas-ios' },
    ]);
  });

  it('local Xcode / Simulator builds use the selected region JSON without enabling self-host OTA', () => {
    const appJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'app.json'), 'utf8'),
    );
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));
    const configDir = mkdtempSync(join(tmpdir(), 'cindy-local-regions-'));
    temporaryDirs.push(configDir);
    const regionsPath = join(configDir, 'regions.json');
    writeFileSync(regionsPath, JSON.stringify({
      cn: {
        iosBundleId: 'com.local.cindycn',
        androidPackage: 'com.local.cindycn',
        tapdb: { clientId: 'cn-json-id', clientToken: 'cn-json-token' },
      },
      global: {
        iosBundleId: 'com.local.cindy',
        androidPackage: 'com.local.cindy',
        google: {
          webClientId: 'local-web.apps.googleusercontent.com',
          iosClientId: 'local-ios.apps.googleusercontent.com',
          iosUrlScheme: 'com.googleusercontent.apps.local-ios',
        },
        tapdb: { clientId: 'global-json-id', clientToken: 'global-json-token' },
      },
    }));
    process.env.CINDY_SELF_HOST_REGIONS_FILE = regionsPath;
    process.env.CINDY_USE_LOCAL_REGION_CONFIG = '1';
    process.env.EXPO_PUBLIC_CINDY_GOOGLE_IOS_URL_SCHEME =
      'com.googleusercontent.apps.ambient';

    const cn = buildConfig({ config: appJson.expo });
    expect(cn.ios.bundleIdentifier).toBe('com.local.cindycn');
    expect(cn.ios).not.toHaveProperty('associatedDomains');
    expect(cn.android).not.toHaveProperty('intentFilters');
    expect(cn.extra.cindy.regionConfigSource).toBe('self-host-regions');
    expect(cn.extra.cindy.tapdb.clientId).toBe('cn-json-id');
    expect(cn.extra.cindy).not.toHaveProperty('google');
    expect(cn.updates).toBeUndefined();
    expect(cn.plugins).not.toContainEqual(
      expect.arrayContaining(['@react-native-google-signin/google-signin']),
    );

    process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = 'global';
    const global = buildConfig({ config: appJson.expo });
    expect(global.ios.bundleIdentifier).toBe('com.local.cindy');
    expect(global.extra.cindy.google.webClientId).toBe(
      'local-web.apps.googleusercontent.com',
    );
    expect(global.plugins).toContainEqual([
      '@react-native-google-signin/google-signin',
      { iosUrlScheme: 'com.googleusercontent.apps.local-ios' },
    ]);
    expect(global.updates).toBeUndefined();
  });

  it('local builds tolerate empty TapDB/Google config while self-host release stays strict', () => {
    const appJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'app.json'), 'utf8'),
    );
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));
    const configDir = mkdtempSync(join(tmpdir(), 'cindy-local-regions-notapdb-'));
    temporaryDirs.push(configDir);
    const regionsPath = join(configDir, 'regions.json');
    writeFileSync(regionsPath, JSON.stringify({
      cn: {
        iosBundleId: 'com.local.cindycn',
        androidPackage: 'com.local.cindycn',
        tapdb: { clientId: '', clientToken: '' },
      },
      global: {
        iosBundleId: 'com.local.cindy',
        androidPackage: 'com.local.cindy',
        google: { webClientId: '', iosClientId: '', iosUrlScheme: '' },
        tapdb: { clientId: '', clientToken: '' },
      },
    }));
    process.env.CINDY_SELF_HOST_REGIONS_FILE = regionsPath;
    process.env.CINDY_USE_LOCAL_REGION_CONFIG = '1';

    const cn = buildConfig({ config: appJson.expo });
    expect(cn.ios.bundleIdentifier).toBe('com.local.cindycn');
    expect(cn.extra.cindy.regionConfigSource).toBe('self-host-regions');
    expect(cn.extra.cindy).not.toHaveProperty('tapdb');

    process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = 'global';
    const globalLocal = buildConfig({ config: appJson.expo });
    expect(globalLocal.extra.cindy).not.toHaveProperty('google');
    expect(globalLocal.plugins).not.toContainEqual(
      expect.arrayContaining(['@react-native-google-signin/google-signin']),
    );

    writeFileSync(regionsPath, JSON.stringify({
      cn: {
        iosBundleId: 'com.local.cindycn',
        androidPackage: 'com.local.cindycn',
        tapdb: { clientId: '', clientToken: '' },
      },
      global: {
        iosBundleId: 'com.local.cindy',
        androidPackage: 'com.local.cindy',
        google: {
          webClientId: 'w.apps.googleusercontent.com',
          iosClientId: '',
          iosUrlScheme: '',
        },
        tapdb: { clientId: '', clientToken: '' },
      },
    }));
    expect(() => buildConfig({ config: appJson.expo })).toThrow(/global\.google 三个字段/);

    delete process.env.CINDY_USE_LOCAL_REGION_CONFIG;
    delete process.env.EXPO_PUBLIC_CINDY_AUTH_REGION;
    process.env.EXPO_PUBLIC_XDT_OTA_SELFHOST = '1';
    expect(() => buildConfig({ config: appJson.expo })).toThrow(/tapdb\.clientId\/clientToken/);
  });

  it('local builds fall back to the blank template with built-in identity when the regions file is missing', () => {
    const appJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'app.json'), 'utf8'),
    );
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));
    process.env.CINDY_SELF_HOST_REGIONS_FILE = join(
      tmpdir(),
      `cindy-missing-${process.pid}`,
      'regions.json',
    );
    process.env.CINDY_USE_LOCAL_REGION_CONFIG = '1';

    const cn = buildConfig({ config: appJson.expo });
    expect(cn.ios.bundleIdentifier).toBe('com.xd.cindycn');
    expect(cn.android.package).toBe('com.xd.cindycn');
    expect(cn.ios).not.toHaveProperty('associatedDomains');
    expect(cn.android).not.toHaveProperty('intentFilters');
    expect(cn.extra.cindy.regionConfigSource).toBe('self-host-regions');
    expect(cn.extra.cindy).not.toHaveProperty('tapdb');
    expect(cn.extra.cindy).not.toHaveProperty('google');

    delete process.env.CINDY_USE_LOCAL_REGION_CONFIG;
    process.env.EXPO_PUBLIC_XDT_OTA_SELFHOST = '1';
    expect(() => buildConfig({ config: appJson.expo })).toThrow(/缺少地区构建配置/);
  });

  it('fails closed when a store build lacks its regional App Store numeric ID', () => {
    const appJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'app.json'), 'utf8'),
    );
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));

    process.env.EAS_BUILD_PROFILE = 'production';
    expect(() => buildConfig({ config: appJson.expo })).toThrow(
      'CINDY_CN_APP_STORE_ID',
    );
    process.env.CINDY_CN_APP_STORE_ID = '1234567890';
    expect(buildConfig({ config: appJson.expo }).extra.cindy).toEqual({
      authRegion: 'cn',
    });

    process.env.EAS_BUILD_PROFILE = 'production-global';
    process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = 'global';
    delete process.env.CINDY_CN_APP_STORE_ID;
    expect(() => buildConfig({ config: appJson.expo })).toThrow(
      'CINDY_GLOBAL_APP_STORE_ID',
    );
    process.env.CINDY_GLOBAL_APP_STORE_ID = '9876543210';
    expect(buildConfig({ config: appJson.expo }).extra.cindy).toEqual({
      authRegion: 'global',
    });
  });

  it('supports iPad and phone landscape and versions native builds from app.json', () => {
    const appJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'app.json'), 'utf8'),
    );
    const eas = JSON.parse(
      readFileSync(resolve(process.cwd(), 'eas.json'), 'utf8'),
    );
    const phoneOrientations =
      appJson.expo.ios.infoPlist.UISupportedInterfaceOrientations;
    const tabletOrientations =
      appJson.expo.ios.infoPlist['UISupportedInterfaceOrientations~ipad'];

    expect(appJson.expo.orientation).toBe('default');
    expect(appJson.expo.ios.supportsTablet).toBe(true);
    expect(phoneOrientations).toContain('UIInterfaceOrientationLandscapeLeft');
    expect(phoneOrientations).toContain('UIInterfaceOrientationLandscapeRight');
    expect(tabletOrientations).toContain('UIInterfaceOrientationLandscapeLeft');
    expect(tabletOrientations).toContain(
      'UIInterfaceOrientationLandscapeRight',
    );
    expect(appJson.expo.ios.buildNumber).toMatch(/^\d{10}$/);
    expect(appJson.expo.android.versionCode).toBeUndefined();
    expect(eas.cli.appVersionSource).toBe('local');
    expect(eas.build.production.extends).toBe('store-cn-base');
    expect(eas.build['production-global'].extends).toBe('store-global-base');
  });

  it('keeps iOS status bar appearance view-controller based (iOS 27 requirement)', () => {
    const appJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'app.json'), 'utf8'),
    );
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));

    expect(
      appJson.expo.ios.infoPlist.UIViewControllerBasedStatusBarAppearance,
    ).toBe(true);
    const cn = buildConfig({ config: appJson.expo });
    expect(cn.ios.infoPlist.UIViewControllerBasedStatusBarAppearance).toBe(true);
  });

  it('enables the scene lifecycle required to launch iOS 27 SDK builds', () => {
    const appJson = JSON.parse(readFileSync(resolve(process.cwd(), 'app.json'), 'utf8'));
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));
    for (const config of [appJson.expo, buildConfig({ config: appJson.expo })]) {
      const properties = config.plugins.find(
        (plugin: unknown) => Array.isArray(plugin) && plugin[0] === 'expo-build-properties',
      );
      expect(properties?.[1]?.ios?.enableSceneSupport).toBeUndefined();
    }
  });

  it('keeps the CarPlay config plugin out of ordinary resolved configs', () => {
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));
    const ordinary = buildConfig();
    expect(ordinary.plugins).not.toContainEqual(
      expect.arrayContaining(['./plugins/with-carplay']),
    );

    process.env.CINDY_MOBILE_CARPLAY = '1';
    const carPlay = buildConfig();
    expect(carPlay.plugins).toContainEqual([
      './plugins/with-carplay',
      { enabled: true },
    ]);
  });

  it.each(['production', 'testflight', 'production-global', 'testflight-global'])(
    'requires the store ID for opt-in Watch and CarPlay variants of %s',
    (name) => {
      const { build } = JSON.parse(readFileSync(resolve(process.cwd(), 'eas.json'), 'utf8'));
      expect(build[name + '-watch']).toEqual({ extends: name, env: { CINDY_MOBILE_WATCH: '1' } });
      expect(build[build[name].extends].env.CINDY_MOBILE_WATCH).toBeUndefined();
      process.env.EAS_BUILD_PROFILE = name + '-watch';
      process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = name.includes('global') ? 'global' : 'cn';
      const key = name.includes('global') ? 'CINDY_GLOBAL_APP_STORE_ID' : 'CINDY_CN_APP_STORE_ID';
      delete process.env[key];
      const buildConfig = require(resolve(process.cwd(), 'app.config.js'));
      expect(() => buildConfig()).toThrow(key);
      process.env.EAS_BUILD_PROFILE = name + '-carplay';
      expect(() => buildConfig()).toThrow(key);
    },
  );

  it('keeps the Apple Watch config plugin out of ordinary resolved configs', () => {
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));
    const ordinary = buildConfig();
    expect(ordinary.plugins).not.toContainEqual(
      expect.arrayContaining(['./plugins/with-watch-voice']),
    );

    process.env.CINDY_MOBILE_WATCH = '1';
    const watchEnabled = buildConfig();
    expect(watchEnabled.plugins).toContainEqual([
      './plugins/with-watch-voice',
      { enabled: true },
    ]);
  });

  it('keeps audio capture foreground-only in native builds', () => {
    const appJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'app.json'), 'utf8'),
    );
    const audioPlugin = appJson.expo.plugins.find(
      (plugin: unknown) => Array.isArray(plugin) && plugin[0] === 'expo-audio',
    );
    const imagePickerPlugin = appJson.expo.plugins.find(
      (plugin: unknown) =>
        Array.isArray(plugin) && plugin[0] === 'expo-image-picker',
    );

    expect(audioPlugin).toEqual([
      'expo-audio',
      {
        microphonePermission: 'Cindy needs microphone access for voice input in remote sessions.',
        recordAudioAndroid: true,
        enableBackgroundPlayback: false,
        enableBackgroundRecording: false,
      },
    ]);
    expect(imagePickerPlugin).toEqual([
      'expo-image-picker',
      expect.objectContaining({
        microphonePermission:
          'Cindy needs microphone access for voice input in remote sessions.',
      }),
    ]);
    const cameraPlugin = appJson.expo.plugins.find(
      (plugin: unknown) => Array.isArray(plugin) && plugin[0] === 'expo-camera',
    );
    expect(cameraPlugin).toEqual([
      'expo-camera',
      expect.objectContaining({
        barcodeScannerEnabled: true,
        microphonePermission:
          'Cindy needs microphone access for voice input in remote sessions.',
      }),
    ]);
    const foregroundOnlyPluginIndex = appJson.expo.plugins.indexOf(
      './plugins/with-foreground-only-audio',
    );
    const audioPluginIndex = appJson.expo.plugins.indexOf(audioPlugin);
    expect(foregroundOnlyPluginIndex).toBeGreaterThanOrEqual(0);
    expect(foregroundOnlyPluginIndex).toBeLessThan(audioPluginIndex);
    expect(appJson.expo.ios.infoPlist.UIBackgroundModes ?? []).not.toContain('audio');
  });

  it('uses the Android system photo picker without broad media permissions', () => {
    const appJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'app.json'), 'utf8'),
    );
    const mediaLibraryPlugin = appJson.expo.plugins.find(
      (plugin: unknown) =>
        Array.isArray(plugin) && plugin[0] === 'expo-media-library',
    );

    expect(mediaLibraryPlugin).toEqual([
      'expo-media-library',
      expect.objectContaining({ granularPermissions: [] }),
    ]);
    expect(appJson.expo.android.blockedPermissions).toEqual(
      expect.arrayContaining([
        'android.permission.READ_EXTERNAL_STORAGE',
        'android.permission.WRITE_EXTERNAL_STORAGE',
        'android.permission.READ_MEDIA_AUDIO',
        'android.permission.READ_MEDIA_IMAGES',
        'android.permission.READ_MEDIA_VIDEO',
        'android.permission.READ_MEDIA_VISUAL_USER_SELECTED',
      ]),
    );
  });

  it('keeps Metro React resolution on the mobile app dependency', () => {
    const metroConfigPath = require.resolve('../../metro.config.js');
    const metroConfig = require(metroConfigPath);
    expect(metroConfig.resolver.extraNodeModules.react).toBe(join(dirname(metroConfigPath), 'node_modules', 'react'));
    expect(metroConfig.resolver.extraNodeModules['@cindy/device-link-protocol']).toBe(resolve(dirname(metroConfigPath), '../../packages/device-link-protocol'));
  });

  it('Metro nodeModulesPaths 覆盖 workspace TS 源码包各自的 node_modules(pnpm hoisted 布局下 workspace: 链接不提升到根,只在消费方包自己的 node_modules)', () => {
    const metroConfigPath = require.resolve('../../metro.config.js');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const metroConfig = require(metroConfigPath);
    const appDir = dirname(metroConfigPath);
    const paths: string[] = metroConfig.resolver.nodeModulesPaths;
    const posix = (p: string) => p.split(sep).join('/');
    for (const packageName of ['auth-client', 'device-link', 'maker-shared', 'model-providers']) {
      expect(paths.some((p) => posix(p).endsWith(`packages/${packageName}/node_modules`))).toBe(true);
    }
    expect(paths[0]).toBe(join(appDir, 'node_modules'));
    expect(paths[1]).toBe(join(resolve(appDir, '../..'), 'node_modules'));
  });

  it('independently injects the WeChat simulator hook into an existing Podfile', () => {
    const plugin = require(
      resolve(process.cwd(), 'plugins/with-wechat-opensdk-modulemap.js'),
    ) as {
      injectPostInstallHooks(contents: string): string;
    };
    const oldPodfile = `
post_install do |installer|
  # xdt-wechat-login: WechatOpenSDK modulemap
  # xdt-wechat-login: arm64 simulator stub linkage
end
`;

    const upgradedPodfile = plugin.injectPostInstallHooks(oldPodfile);
    expect(upgradedPodfile.match(/WechatOpenSDK modulemap/g)).toHaveLength(1);
    expect(upgradedPodfile).toContain(
      'xdt-wechat-login: arm64 simulator stub linkage v3',
    );
    expect(upgradedPodfile.match(/arm64 simulator stub linkage v3/g)).toHaveLength(1);
    expect(plugin.injectPostInstallHooks(upgradedPodfile)).toBe(upgradedPodfile);
  });

  it('configures iOS Shortcuts plugin, SceneDelegate adoption, and 11-locale strings cleanly', () => {
    const shortcutsPlugin = require(
      resolve(process.cwd(), 'plugins/with-shortcuts.js'),
    ) as {
      mergeStringsContent(existing: string, incoming: string): string;
      buildAndroidShortcutsXml(androidPackage: string): string;
      attachAndroidShortcutsMetaData(manifest: unknown): {
        manifest: {
          application: Array<{
            activity: Array<{
              $: Record<string, string>;
              'meta-data'?: Array<{ $: Record<string, string> }>;
            }>;
          }>;
        };
      };
      LOCALIZATIONS: string[];
      SOURCES: string[];
    };
    const carplayPlugin = require(
      resolve(process.cwd(), 'plugins/with-carplay.js'),
    ) as {
      patchAppDelegate(source: string, enabled?: boolean): string;
      patchSceneDelegate(source: string, enabled?: boolean): string;
    };

    const baseAppDelegate = `internal import Expo
import React

@main
class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {
  public override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    reactNativeFactory = factory
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }
}
`;
    const patchedAppDelegate = carplayPlugin.patchAppDelegate(baseAppDelegate, true);
    expect(patchedAppDelegate).toContain('internal import CindyCarPlay');
    expect(patchedAppDelegate).toContain('CindyCarPlayBootstrap.start =');
    expect(patchedAppDelegate).toContain('configurationForConnecting connectingSceneSession: UISceneSession');
    expect(patchedAppDelegate).toContain('CindyCarPlayBootstrap.sceneConfiguration(for: connectingSceneSession)');
    expect(carplayPlugin.patchAppDelegate(patchedAppDelegate, true)).toBe(patchedAppDelegate);
    expect(carplayPlugin.patchAppDelegate(patchedAppDelegate, false)).toBe(baseAppDelegate);

    const easJson = JSON.parse(readFileSync(resolve(process.cwd(), 'eas.json'), 'utf8')) as {
      build: Record<string, { env?: Record<string, string> }>;
    };
    expect(easJson.build['store-cn-base'].env?.CINDY_MOBILE_CARPLAY).toBeUndefined();
    expect(easJson.build['store-global-base'].env?.CINDY_MOBILE_CARPLAY).toBeUndefined();
    expect(easJson.build.adhoc.env?.CINDY_MOBILE_CARPLAY).toBeUndefined();
    for (const base of ['testflight', 'testflight-global', 'production', 'production-global']) {
      expect(easJson.build[base].env?.CINDY_MOBILE_CARPLAY).toBeUndefined();
      expect(easJson.build[base + '-carplay']).toEqual({
        extends: base, env: { CINDY_MOBILE_CARPLAY: '1' },
      });
    }

    const baseScene = `import Expo
import UIKit

class SceneDelegate: ExpoAppSceneDelegate {
  // Extension point for config plugins.
}
`;
    const legacyShortcutsScene = `internal import CindyShortcuts
import Expo
import UIKit

class SceneDelegate: ExpoAppSceneDelegate {
  // Cindy Shortcuts: adopt a headless React Native root booted by a background App Intent.
  override func scene(_ scene: UIScene, willConnectTo session: UISceneSession,
                      options connectionOptions: UIScene.ConnectionOptions) {
    if let windowScene = scene as? UIWindowScene,
       let adopted = CindyShortcutsBootstrap.adoptIfNeeded(into: windowScene) {
      window = adopted
      super.scene(scene, openURLContexts: connectionOptions.urlContexts)
      for activity in connectionOptions.userActivities { super.scene(scene, continue: activity) }
      if let shortcut = connectionOptions.shortcutItem {
        super.windowScene(windowScene, performActionFor: shortcut) { _ in }
      }
      return
    }
    super.scene(scene, willConnectTo: session, options: connectionOptions)
  }
}
`;
    expect(carplayPlugin.patchSceneDelegate(legacyShortcutsScene, false)).toBe(legacyShortcutsScene);

    const patchedCarPlay = carplayPlugin.patchSceneDelegate(baseScene, true);
    expect(patchedCarPlay).toContain('internal import CindyCarPlay');
    expect(patchedCarPlay).toContain('internal import CindyShortcuts');
    expect(patchedCarPlay.match(/^import UIKit$/gm)).toHaveLength(1);
    expect(patchedCarPlay).toContain('CindyShortcutsBootstrap.adoptIfNeeded');
    expect(patchedCarPlay.match(/override func scene\(/g)).toHaveLength(1);
    expect(carplayPlugin.patchSceneDelegate(legacyShortcutsScene, true)).toBe(patchedCarPlay);
    expect(carplayPlugin.patchSceneDelegate(patchedCarPlay, true)).toBe(patchedCarPlay);
    expect(carplayPlugin.patchSceneDelegate(patchedCarPlay, false)).toBe(baseScene);

    const merged = shortcutsPlugin.mergeStringsContent(
      '"Existing" = "Keep";\n"Computer" = "Custom";\n',
      '"Computer" = "电脑";\n"Voice New Task" = "语音新建任务";\n',
    );
    expect(merged).toContain('"Existing" = "Keep";');
    expect(merged).toContain('"Computer" = "Custom";');
    expect(merged).toContain('"Voice New Task" = "语音新建任务";');

    expect(shortcutsPlugin.LOCALIZATIONS).toEqual([
      'en', 'zh-Hans', 'zh-Hant', 'ja', 'ko', 'de', 'es', 'fr', 'pt-BR', 'pt-PT', 'id',
    ]);
    for (const lang of shortcutsPlugin.LOCALIZATIONS) {
      expect(existsSync(resolve(process.cwd(), `plugins/shortcuts/${lang}.lproj/Localizable.strings`))).toBe(true);
      expect(existsSync(resolve(process.cwd(), `plugins/shortcuts/${lang}.lproj/AppShortcuts.strings`))).toBe(true);
    }
    for (const source of shortcutsPlugin.SOURCES) {
      expect(existsSync(resolve(process.cwd(), `plugins/shortcuts/${source}`))).toBe(true);
    }

    const cnXml = shortcutsPlugin.buildAndroidShortcutsXml('com.xd.cindycn');
    expect(cnXml).toContain('android:targetPackage="com.xd.cindycn"');
    expect(cnXml).toContain('android:targetClass="app.cindy.shortcuts.ShortcutLaunchActivity"');
    expect(cnXml).toContain('app.cindy.action.VOICE_NEW_TASK');
    expect(cnXml).toContain('app.cindy.action.VOICE_CALL');
    expect(cnXml).toContain('app.cindy.action.OPEN_DESTINATION');
    expect(() => shortcutsPlugin.buildAndroidShortcutsXml('invalid package')).toThrow();

    const fakeManifest = {
      manifest: {
        application: [
          {
            activity: [
              {
                $: { 'android:name': '.MainActivity' },
                'intent-filter': [
                  {
                    action: [{ $: { 'android:name': 'android.intent.action.MAIN' } }],
                    category: [{ $: { 'android:name': 'android.intent.category.LAUNCHER' } }],
                  },
                ],
                'meta-data': [{ $: { 'android:name': 'existing.meta', 'android:value': '1' } }],
              },
            ],
          },
        ],
      },
    };
    const once = shortcutsPlugin.attachAndroidShortcutsMetaData(fakeManifest);
    const twice = shortcutsPlugin.attachAndroidShortcutsMetaData(once);
    const meta = twice.manifest.application[0].activity[0]['meta-data'] ?? [];
    expect(meta.filter((m) => m.$['android:name'] === 'android.app.shortcuts')).toEqual([
      { $: { 'android:name': 'android.app.shortcuts', 'android:resource': '@xml/cindy_shortcuts' } },
    ]);
    expect(meta.some((m) => m.$['android:name'] === 'existing.meta')).toBe(true);

    for (const valuesDir of [
      'values', 'values-zh-rCN', 'values-zh-rTW', 'values-ja', 'values-ko',
      'values-de', 'values-es', 'values-fr', 'values-pt-rBR', 'values-pt-rPT', 'values-in',
    ]) {
      expect(
        existsSync(resolve(process.cwd(), `modules/cindy-shortcuts/android/src/main/res/${valuesDir}/cindy_shortcuts_strings.xml`)),
      ).toBe(true);
    }
  });
});
