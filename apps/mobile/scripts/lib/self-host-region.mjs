import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SELF_HOST_REGIONS_PATH = path.join(SCRIPTS_DIR, 'self-host-regions.json');
export const SELF_HOST_REGIONS_EXAMPLE_PATH = path.join(SCRIPTS_DIR, 'self-host-regions.json.example');

export const SELF_HOST_REGIONS = Object.freeze(['cn', 'global', 'dev']);

const REQUIRED_IDENTITY_FIELDS = Object.freeze([
  'iosBundleId',
  'iosAppStoreId',
  'androidPackage',
  'npkgExpectBundle',
]);
const REQUIRED_OSS_KEYS = Object.freeze(['cdnBaseUrl', 'bucket', 'prefix', 'ossRegion']);
const REQUIRED_TAPDB_KEYS = Object.freeze(['clientId', 'clientToken']);
const REQUIRED_GOOGLE_KEYS = Object.freeze(['webClientId', 'iosClientId', 'iosUrlScheme']);
const SELF_HOST_REGION_ENV_KEYS = Object.freeze([
  'EXPO_PUBLIC_TAPTAP_CLIENT_ID',
  'EXPO_PUBLIC_TAPTAP_CLIENT_TOKEN',
  'EXPO_PUBLIC_TAPDB_CHANNEL',
  'EXPO_PUBLIC_TAPDB_REGION',
  'EXPO_PUBLIC_CINDY_GOOGLE_WEB_CLIENT_ID',
  'EXPO_PUBLIC_CINDY_GOOGLE_IOS_CLIENT_ID',
  'EXPO_PUBLIC_CINDY_GOOGLE_IOS_URL_SCHEME',
]);

export function resolveSelfHostRegionsPath(filePath = process.env.CINDY_SELF_HOST_REGIONS_FILE) {
  if (!filePath?.trim()) return SELF_HOST_REGIONS_PATH;
  return path.resolve(SCRIPTS_DIR, filePath.trim());
}

/**
 * 读取并校验打包机本地的 self-host-regions.json。返回冻结的 { cn, global }。
 * @param {{ filePath?: string, mode?: 'release' | 'local' }} [options]
 */
export function loadSelfHostRegions(options = {}) {
  const configPath = resolveSelfHostRegionsPath(options.filePath);
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      throw new Error(
        `缺少自建线地区配置: ${configPath}。请复制 ${SELF_HOST_REGIONS_EXAMPLE_PATH} 为 self-host-regions.json 并在打包机上填值(该文件已 gitignore)。`,
      );
    }
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`自建线地区配置不是合法 JSON: ${configPath}`);
  }
  return validateSelfHostRegions(parsed, { source: configPath, mode: options.mode });
}

/**
 * 校验 { cn, global } 结构。mode 决定叶子值的严格程度:
 *  - 'release'(默认,自建发布线):身份字段、TapDB 公开配置与 global Google 公开配置
 *    严格非空——漏填 TapDB 会静默发出无统计的正式包,必须在装载时拦下。
 *  - 'local'(本地 Xcode / Simulator 构建):叶子值允许留空。选中 region 缺身份字段由
 *    app.config.js 构建时按需报错;TapDB 留空 = 运行时统计 no-op(mobileTapdb.ts),
 *    global.google 留空 = 跳过 Google 登录,外部开发者无需这些账号即可本地构建。
 * 两种 mode 下 oss/signing 叶子值都允许空(--execute 用时再校验)。
 * @param {unknown} value
 * @param {{ source?: string, mode?: 'release' | 'local' }} [options]
 */
export function validateSelfHostRegions(value, options = {}) {
  const source = options.source ?? 'self-host regions';
  const mode = options.mode ?? 'release';
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${source} 必须是 JSON object`);
  }
  const result = {};
  for (const region of SELF_HOST_REGIONS) {
    const block = value[region];
    if (!block || typeof block !== 'object' || Array.isArray(block)) {
      throw new Error(`${source} 缺少 region 配置块: ${region}`);
    }
    if (block.authRegion !== region) {
      throw new Error(`${source} 的 ${region}.authRegion 必须等于 "${region}"`);
    }
    const requireFilled = region !== 'dev' && mode !== 'local';
    for (const key of REQUIRED_IDENTITY_FIELDS) {
      if (typeof block[key] !== 'string' || (requireFilled && !block[key].trim())) {
        throw new Error(`${source} 的 ${region}.${key} 必须是${requireFilled ? '非空' : ''}字符串`);
      }
    }
    if (block.iosAppStoreId.trim() && !/^\d+$/.test(block.iosAppStoreId.trim())) {
      throw new Error(`${source} 的 ${region}.iosAppStoreId 必须是纯数字 App Store ID`);
    }
    if (typeof block.androidStoreUrl !== 'string') {
      throw new Error(`${source} 的 ${region}.androidStoreUrl 必须是字符串(可留空,空时回退 OSS APK)`);
    }
    if (block.androidStoreUrl.trim()) {
      try {
        new URL(block.androidStoreUrl.trim());
      } catch {
        throw new Error(`${source} 的 ${region}.androidStoreUrl 必须是绝对 URL 或应用商店 deep link`);
      }
    }
    const tapdb = block.tapdb;
    if (!tapdb || typeof tapdb !== 'object' || Array.isArray(tapdb)) {
      throw new Error(`${source} 的 ${region}.tapdb 必须是 object`);
    }
    for (const key of REQUIRED_TAPDB_KEYS) {
      if (typeof tapdb[key] !== 'string' || (requireFilled && !tapdb[key].trim())) {
        throw new Error(`${source} 的 ${region}.tapdb.${key} 必须是${requireFilled ? '非空' : ''}字符串`);
      }
    }
    const google = block.google;
    if (region !== 'global') {
      if (Object.hasOwn(block, 'google')) {
        throw new Error(`${source} 的 ${region} 不得配置 google;Google 登录仅允许 global 线`);
      }
    } else {
      if (!google || typeof google !== 'object' || Array.isArray(google)) {
        throw new Error(`${source} 的 global.google 必须是 object`);
      }
      const googleFilled = REQUIRED_GOOGLE_KEYS.some(
        (key) => typeof google[key] === 'string' && google[key].trim(),
      );
      for (const key of REQUIRED_GOOGLE_KEYS) {
        if (typeof google[key] !== 'string' || ((requireFilled || googleFilled) && !google[key].trim())) {
          throw new Error(`${source} 的 global.google.${key} 必须是非空字符串`);
        }
      }
      if (requireFilled || googleFilled) {
        const webClientId = google.webClientId.trim();
        const iosClientId = google.iosClientId.trim();
        const iosUrlScheme = google.iosUrlScheme.trim();
        const clientIdSuffix = '.apps.googleusercontent.com';
        if (!webClientId.endsWith(clientIdSuffix)) {
          throw new Error(`${source} 的 global.google.webClientId 必须是 Google OAuth client id`);
        }
        if (!iosClientId.endsWith(clientIdSuffix)) {
          throw new Error(`${source} 的 global.google.iosClientId 必须是 Google OAuth client id`);
        }
        const expectedScheme = `com.googleusercontent.apps.${iosClientId.slice(0, -clientIdSuffix.length)}`;
        if (iosUrlScheme !== expectedScheme) {
          throw new Error(
            `${source} 的 global.google.iosUrlScheme 必须由 iosClientId 反写为 ${expectedScheme}`,
          );
        }
      }
    }
    const oss = block.oss;
    if (!oss || typeof oss !== 'object' || Array.isArray(oss)) {
      throw new Error(`${source} 的 ${region}.oss 必须是 object`);
    }
    for (const key of REQUIRED_OSS_KEYS) {
      if (typeof oss[key] !== 'string') {
        throw new Error(`${source} 的 ${region}.oss.${key} 必须是字符串(可留空,--execute 时才需填)`);
      }
    }
    for (const key of ['iosSigning', 'androidSigning']) {
      if (!block[key] || typeof block[key] !== 'object' || Array.isArray(block[key])) {
        throw new Error(`${source} 的 ${region}.${key} 必须是 object`);
      }
    }
    result[region] = Object.freeze({
      ...block,
      tapdb: Object.freeze({ ...tapdb }),
      ...(google ? { google: Object.freeze({ ...google }) } : {}),
      oss: Object.freeze({ ...oss }),
      iosSigning: Object.freeze({ ...block.iosSigning }),
      androidSigning: Object.freeze({ ...block.androidSigning }),
    });
  }
  return Object.freeze(result);
}

/**
 * 自建线的 TapDB / Google 配置来自 self-host-regions.json → Expo extra。主动清掉同名
 * EXPO_PUBLIC_* 环境变量,避免打包机 shell/.env 残留值被 Metro 再次内联进 bundle。
 * @param {Record<string, string | undefined>} env
 */
export function stripSelfHostRegionEnv(env) {
  for (const key of SELF_HOST_REGION_ENV_KEYS) delete env[key];
  return env;
}

/**
 * 从 parseArgs 的结果里解析 region,**必填、不 fallback**。
 * @param {{ region?: unknown }} args
 * @param {{ regions?: Record<string, unknown> }} [options] 测试可注入 regions 免文件 IO。
 */
export function resolveSelfHostRegion(args, options = {}) {
  const raw = args?.region;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(
      '自建线出包必须显式指定 --region cn|global|dev(不提供默认值);例:pnpm mobile:build:ios -- --region global',
    );
  }
  const region = raw.trim();
  if (!SELF_HOST_REGIONS.includes(region)) {
    throw new Error(`--region 只能是 ${SELF_HOST_REGIONS.join(' 或 ')},收到: ${region}`);
  }
  const regions = options.regions ?? loadSelfHostRegions();
  const block = regions[region];
  if (!block) throw new Error(`自建线地区配置缺少 region: ${region}`);
  if (region === 'dev') {
    const missing = ['iosBundleId', 'androidPackage', 'npkgExpectBundle'].filter(
      (key) => !block[key]?.trim(),
    );
    if (missing.length > 0) {
      throw new Error(
        `dev 渠道尚未配置:请在 self-host-regions.json 的 dev 块填 ${missing.join(' / ')}` +
          '(建议身份用 com.xd.cindydev,与 desktop CindyDev 同一套命名)',
      );
    }
  }
  return block;
}

export function missingSelfHostBakeFields(regionConfig) {
  const missing = [];
  const tapdb = regionConfig?.tapdb ?? {};
  for (const key of REQUIRED_TAPDB_KEYS) {
    if (!String(tapdb[key] ?? '').trim()) missing.push(`tapdb.${key}`);
  }
  if (regionConfig?.authRegion === 'global') {
    const google = regionConfig?.google ?? {};
    for (const key of REQUIRED_GOOGLE_KEYS) {
      if (!String(google[key] ?? '').trim()) missing.push(`google.${key}`);
    }
  }
  return missing;
}

export function resolveIosInstallEntryMode(regionConfig) {
  const id = String(regionConfig?.iosAppStoreId ?? '').trim();
  if (/^\d+$/.test(id)) return { mode: 'appstore', appStoreId: id };
  const region = regionConfig?.authRegion ?? '?';
  if (region === 'dev') return { mode: 'enterprise', appStoreId: '' };
  throw new Error(
    `iOS 自建 canary 发布需要 ${region}.iosAppStoreId 为纯数字 App Store ID;` +
      'dev 渠道无商店入口时改用企业重签安装页,但 cn/global 正式线必须配置商店入口(否则客户端没有正常安装入口)',
  );
}

/**
 * 生成自建线发版命令,确保后续操作沿用当前地区,不回落到隐式默认值。
 * @param {'ios' | 'android'} platform
 * @param {'check' | 'local' | 'ota' | 'promote'} action
 * @param {string | { authRegion?: string }} region
 * @param {{ execute?: boolean; yes?: boolean }} [options]
 */
export function formatSelfHostReleaseCommand(platform, action, region, options = {}) {
  if (!['ios', 'android'].includes(platform)) throw new Error(`未知自建线平台: ${platform}`);
  if (!['check', 'local', 'ota', 'promote'].includes(action)) throw new Error(`未知自建线操作: ${action}`);
  const authRegion = typeof region === 'string' ? region : region?.authRegion;
  if (!SELF_HOST_REGIONS.includes(authRegion)) {
    throw new Error(`自建线命令 region 只能是 ${SELF_HOST_REGIONS.join(' 或 ')},收到: ${authRegion}`);
  }
  const execute = options.execute === true ? ' --execute' : '';
  const yes = options.yes === true ? ' --yes' : '';
  return `pnpm mobile:release:${platform}:${action} -- --region ${authRegion}${execute}${yes}`;
}

export function regionEnvSuffix(regionConfig) {
  return String(regionConfig.authRegion).toUpperCase();
}

/**
 * 生成把 OSS 落点切到本 region bucket 所需的 process.env 覆盖(纯函数)。
 * - bucket / cdn / prefix / ossRegion 从 region.oss 取(非机密)。
 * - AK/SK 是机密、不入 JSON:优先读 region 后缀 env(XDT_OSS_ACCESS_KEY_ID_<SUFFIX> / ..._SECRET_<SUFFIX>),
 *   有值才覆盖 oss.mjs getAKSK 读取的 FP_DEV_OSS_ACCESS_KEY_ID/SECRET;缺省则不覆盖(走现有 FP_DEV_*,
 *   适配“同账号两 bucket”一套 AK/SK)。
 * 调用方 Object.assign(process.env, ...) 后再 refreshOssConfig()。
 * @param {object} regionConfig
 * @param {Record<string, string | undefined>} [baseEnv]
 */
export function regionEnvOverrides(regionConfig, baseEnv = process.env) {
  const oss = regionConfig.oss ?? {};
  const overrides = {};
  const setIf = (key, value) => {
    const v = String(value ?? '').trim();
    if (v) overrides[key] = v;
  };
  setIf('XDT_CDN_BASE_URL', oss.cdnBaseUrl);
  setIf('XDT_OSS_BUCKET', oss.bucket);
  setIf('XDT_OSS_PREFIX', oss.prefix);
  setIf('XDT_OSS_REGION', oss.ossRegion);
  const suffix = regionEnvSuffix(regionConfig);
  const ak = String(baseEnv[`XDT_OSS_ACCESS_KEY_ID_${suffix}`] ?? '').trim();
  const sk = String(baseEnv[`XDT_OSS_ACCESS_KEY_SECRET_${suffix}`] ?? '').trim();
  if (ak) overrides.FP_DEV_OSS_ACCESS_KEY_ID = ak;
  if (sk) overrides.FP_DEV_OSS_ACCESS_KEY_SECRET = sk;
  return overrides;
}

export function assertRegionOssComplete(regionConfig) {
  const oss = regionConfig.oss ?? {};
  const region = regionConfig.authRegion ?? '?';
  const missing = REQUIRED_OSS_KEYS.filter((k) => !String(oss[k] ?? '').trim());
  if (missing.length) {
    throw new Error(
      `self-host-regions.json 的 ${region}.oss 缺少非空字段:${missing.join(', ')}(--execute 需要完整 OSS 落点;dry-run 可留空)`,
    );
  }
}
