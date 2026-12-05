import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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
  for (const key of managedEnvKeys) {
    const value = previousEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of temporaryDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 在进程内读出 Expo 模板归档里的 Android 清单:默认单测不启动外部程序(如 tar)。
// 模板是 gzip 压缩的 tar,每个条目是 512 字节的头部加按 512 字节对齐的内容。
function readExpoTemplateManifest() {
  const tar = gunzipSync(
    readFileSync(resolve(dirname(require.resolve('expo/package.json')), 'template.tgz')),
  );
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    const name = header.subarray(0, 100).toString('utf8').replace(/\0[\s\S]*$/, '');
    if (!name) break;
    const size = Number.parseInt(header.subarray(124, 136).toString('utf8').trim(), 8) || 0;
    if (name === 'package/android/app/src/main/AndroidManifest.xml') {
      return tar.subarray(offset + 512, offset + 512 + size).toString('utf8');
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error('AndroidManifest.xml not found in the Expo template archive');
}

describe('mobile native app config', () => {
  // Unit: OS permission sheets bypass i18next. Resolve the real Expo config
  // through Expo's native localization entry point, including platform scoping.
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

    // 仓库不带账号绑定:app.json 无 owner / updates / extra.eas。
    expect(appJson.expo.owner).toBeUndefined();
    expect(appJson.expo.updates).toBeUndefined();
    expect(appJson.expo.extra?.eas).toBeUndefined();

    // env 未设(dev / 外部 fork)→ resolved config 不带账号绑定。
    const bare = buildConfig({ config: appJson.expo });
    expect(bare.owner).toBeUndefined();
    expect(bare.updates).toBeUndefined();
    expect(bare.extra.eas).toBeUndefined();

    // env 注入(官方发布路径)→ owner / projectId / updates.url 就位;
    // 注回原值时 resolved config 逐字节不变,故不触发冷更(见 mobile-development.md)。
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
    // 账号绑定改为 env 注入后,app.json 不再带 updates;env 未设 → 无 OTA 配置。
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
    // 即使调用环境残留旧变量,自建原生 config 也不得再消费真实更新地址。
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
    // 共享 EAS-Client-ID 只能由 JS 事务式覆盖；写入原生 requestHeaders 会改变 fingerprint。
    expect(selfHosted.updates).not.toHaveProperty('requestHeaders');
    expect(JSON.stringify(selfHosted)).not.toContain('must-not-be-baked.example.com');
    // 自建 app 身份按 region 从 self-host-regions.json(.example 回落)取,而非写死。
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
    // A stale self-host build variable cannot install a module into EAS.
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

    // 本地构建:TapDB 留空 → 正常构建,extra.cindy 不烘焙 tapdb 键(运行时统计 no-op)。
    const cn = buildConfig({ config: appJson.expo });
    expect(cn.ios.bundleIdentifier).toBe('com.local.cindycn');
    expect(cn.extra.cindy.regionConfigSource).toBe('self-host-regions');
    expect(cn.extra.cindy).not.toHaveProperty('tapdb');

    // 本地 global:google 全空 → 跳过 Google 登录插件,不报错。
    process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = 'global';
    const globalLocal = buildConfig({ config: appJson.expo });
    expect(globalLocal.extra.cindy).not.toHaveProperty('google');
    expect(globalLocal.plugins).not.toContainEqual(
      expect.arrayContaining(['@react-native-google-signin/google-signin']),
    );

    // google 部分填写 → 明确报错,不静默丢弃。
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

    // 自建发布线:TapDB 留空必须 fail-closed,防止静默发出无统计的正式包。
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
    // 指向一个不存在的文件:本地构建应回落仓内空白模板,不阻断。
    process.env.CINDY_SELF_HOST_REGIONS_FILE = join(
      tmpdir(),
      `cindy-missing-${process.pid}`,
      'regions.json',
    );
    process.env.CINDY_USE_LOCAL_REGION_CONFIG = '1';

    const cn = buildConfig({ config: appJson.expo });
    expect(cn.ios.bundleIdentifier).toBe('com.xd.cindycn');
    expect(cn.android.package).toBe('com.xd.cindycn');
    expect(cn.extra.cindy.regionConfigSource).toBe('self-host-regions');
    expect(cn.extra.cindy).not.toHaveProperty('tapdb');
    expect(cn.extra.cindy).not.toHaveProperty('google');

    // 自建发布线缺文件仍硬报错。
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

    // iOS 27 起 RN StatusBar 的废弃全局链路失效,状态栏样式依赖 VC-based 通道
    // (react-native-screens screen options)。该键被误删/翻回 false 时,浅色模式
    // 状态栏会停在白字且无法 JS 热修(冷更锁定),必须由本断言挡住。
    expect(
      appJson.expo.ios.infoPlist.UIViewControllerBasedStatusBarAppearance,
    ).toBe(true);
    // app.config.js 不得剥离该键:以 resolved config 为准再断言一次。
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
      // SDK 58 generates UIScene support by default; the old opt-in was removed.
      expect(properties?.[1]?.ios?.enableSceneSupport).toBeUndefined();
    }
  });

  // 测试价值
  // - 生产入口与可观察结果：解析真实 app.config.js，确认普通构建的 resolved Expo
  //   config 不含 CarPlay config plugin，而显式 CarPlay 构建才注册它。
  // - Bug／规则依据：PR #14088 review P1；config plugin 会进入 iOS / Android
  //   runtime fingerprint，即使插件收到 enabled: false 也会污染普通构建。
  // - 现有覆盖缺口：此前没有断言 CarPlay 插件是否从 resolved config 完全剥离。
  // - 最小失败输入：未设置 CINDY_MOBILE_CARPLAY 的普通构建仍包含 with-carplay。
  // - tier：unit；不启动原生工程，只验证生产配置入口的 resolved plugin 列表。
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

  // 测试价值
  // - 生产入口与可观察结果：解析真实 app.config.js，确认普通构建的 resolved Expo
  //   config 不含 Apple Watch config plugin，而显式 CINDY_MOBILE_WATCH=1 才注册它。
  // - Bug／规则依据：docs/dev-rules/mobile-development.md 冷更与签名边界，避免在 Watch
  //   App ID / provisioning profile 就绪前污染默认 iOS/Android 构建。
  // - 现有覆盖缺口：此前无 watchOS companion plugin 门控用例。
  // - 最小失败输入：未设置 CINDY_MOBILE_WATCH 的普通构建仍包含 with-watch-voice。
  // - tier：unit；仅校验生产配置入口的 resolved plugin 列表。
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
    // 扫码登录的相机插件:microphonePermission 写 false 会删掉 Info.plist 里语音输入要用的
    // NSMicrophoneUsageDescription,必须与语音输入同一条说明。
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

  // Unit. 入口是 app.config.js 解析出的真实插件表,以及 with-android-install-location 在
  // Expo 模板真实清单上注册的 manifest mod。可观察结果是生成的 AndroidManifest.xml:
  // 根元素带 android:installLocation="auto",系统「设置 → 应用 → 存储」才会出现「更改」,
  // 用户才能把应用移到 SD 卡;其余内容与不装该插件时逐字节相同。回归:缺少这个声明时
  // 系统不提供移动入口,且只能靠新安装包修复(JS 热更补不上)。
  it('declares the Android app movable to SD card on a clean and a repeated prebuild', async () => {
    const { XML } = require('@expo/config-plugins') as {
      XML: {
        parseXMLAsync: (xml: string) => Promise<unknown>;
        format: (xml: unknown) => string;
      };
    };
    const template = readExpoTemplateManifest();
    const buildConfig = require(resolve(process.cwd(), 'app.config.js'));
    // 插件必须真的登记进配置,否则 prebuild 不会执行它。
    expect(buildConfig().plugins).toContain(
      './plugins/with-android-install-location',
    );
    const plugin = require(
      resolve(process.cwd(), 'plugins/with-android-install-location.js'),
    );

    const config = plugin({
      name: 'Cindy',
      slug: 'xdt-maker-mobile',
      version: '0.1.0',
    });
    const modRequest = { platform: 'android', modName: 'manifest', introspect: true };
    const clean = await config.mods.android.manifest({
      ...config,
      modResults: await XML.parseXMLAsync(template),
      modRequest,
    });
    const repeated = await config.mods.android.manifest({
      ...config,
      modResults: clean.modResults,
      modRequest,
    });
    // 除新增的根属性外,清单其余内容与 Expo 原样写出的一致;重复 prebuild 结果不变。
    const withoutPlugin = XML.format(await XML.parseXMLAsync(template));
    expect(XML.format(clean.modResults)).toBe(
      withoutPlugin.replace(
        /^<manifest([^>]*)>/,
        '<manifest$1 android:installLocation="auto">',
      ),
    );
    expect(XML.format(repeated.modResults)).toBe(XML.format(clean.modResults));
  });

  it('keeps Metro React resolution on the mobile app dependency', () => {
    const metroConfigPath = require.resolve('../../metro.config.js');
    const metroConfig = require(metroConfigPath);
    expect(metroConfig.resolver.extraNodeModules.react).toBe(join(dirname(metroConfigPath), 'node_modules', 'react'));
    expect(metroConfig.resolver.extraNodeModules['@cindy/device-link-protocol']).toBe(resolve(dirname(metroConfigPath), '../../packages/device-link-protocol'));
  });

  it('Metro nodeModulesPaths 覆盖 workspace TS 源码包各自的 node_modules(pnpm hoisted 布局下 workspace: 链接不提升到根,只在消费方包自己的 node_modules)', () => {
    // 2026-07-16 iOS 冷更实踩:disableHierarchicalLookup 后漏列这些目录,
    // packages/device-link 引用的仓内 @cindy/device-link-protocol
    // 在 expo export:embed 打 bundle 时 Unable to resolve → ARCHIVE FAILED。
    // 期望路径从 metro.config.js 自身位置推导(它内部用 __dirname 计算),不依赖测试进程 cwd。
    const metroConfigPath = require.resolve('../../metro.config.js');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const metroConfig = require(metroConfigPath);
    const appDir = dirname(metroConfigPath);
    const paths: string[] = metroConfig.resolver.nodeModulesPaths;
    // path.join 产物在 Windows 上是反斜杠,比较前统一归一为 POSIX 分隔符(规则 15)。
    const posix = (p: string) => p.split(sep).join('/');
    for (const packageName of ['auth-client', 'device-link', 'maker-shared', 'model-providers']) {
      expect(paths.some((p) => posix(p).endsWith(`packages/${packageName}/node_modules`))).toBe(true);
    }
    // 追加在 app / workspace 根之后:常规依赖命中顺序不变(精确断言前两位,防止顺序被换)。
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

  // Contract: with-shortcuts ships all 11 iOS localizations, injects CindyURLScheme,
  // patches SceneDelegate idempotently, and composes cleanly with CarPlay (no duplicate scene override).
  it('configures iOS Shortcuts plugin, SceneDelegate adoption, and 11-locale strings cleanly', () => {
    const shortcutsPlugin = require(
      resolve(process.cwd(), 'plugins/with-shortcuts.js'),
    ) as {
      patchSceneDelegate(source: string): string;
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
      patchSceneDelegate(source: string, enabled?: boolean): string;
    };

    const baseScene = `import Expo
import UIKit

class SceneDelegate: ExpoAppSceneDelegate {
  // Extension point for config plugins.
}
`;
    const patchedDefault = shortcutsPlugin.patchSceneDelegate(baseScene);
    expect(patchedDefault).toContain('internal import CindyShortcuts');
    expect(patchedDefault).toContain('CindyShortcutsBootstrap.adoptIfNeeded');
    expect(patchedDefault.match(/override func scene\(/g)).toHaveLength(1);
    expect(shortcutsPlugin.patchSceneDelegate(patchedDefault)).toBe(patchedDefault);
    // Running disabled CarPlay cleanup after Shortcuts must not strip Shortcuts' import.
    expect(carplayPlugin.patchSceneDelegate(patchedDefault, false)).toBe(patchedDefault);

    const patchedCarPlay = carplayPlugin.patchSceneDelegate(baseScene, true);
    expect(patchedCarPlay).toContain('internal import CindyCarPlay');
    expect(patchedCarPlay).toContain('internal import CindyShortcuts');
    expect(patchedCarPlay).toContain('CindyShortcutsBootstrap.adoptIfNeeded');
    expect(patchedCarPlay.match(/override func scene\(/g)).toHaveLength(1);
    // Running shortcuts patch after CarPlay must stay a no-op (no duplicate override).
    expect(shortcutsPlugin.patchSceneDelegate(patchedCarPlay)).toBe(patchedCarPlay);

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

    // Android static shortcuts XML, MainActivity meta-data idempotency, and 11-locale string resources.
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
