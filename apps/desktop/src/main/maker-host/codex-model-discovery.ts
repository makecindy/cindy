import { app } from 'electron';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { CatalogModel } from '@cindy/model-providers';
import { isBinaryVersionNotOlder, normalizeBinaryVersion } from '../agent-binaries/binary-version-probe.js';
import { shouldSuppressLocalCodexAuth } from './codex-auth-invalidation.js';
import { isNativeProviderAuthBound } from './nativeProviderAuthBinding.js';
import { mapCodexModelsToCatalog } from './codexModelMapping.js';
export { mapCodexModelsToCatalog, mapCodexAppServerModelsToCatalog } from './codexModelMapping.js';

/** Cindy 自管的 Codex home；系统 ~/.codex 属于独立登录边界，不能混读其账号缓存。 */
function desktopCodexHome(): string {
  return path.join(app.getPath('userData'), 'codex-home');
}

/** 仅在 Cindy 当前确有未被 disconnect marker 抑制的 OAuth token 时读取模型 cache。 */
async function hasActiveDesktopCodexOAuth(codexHome: string): Promise<boolean> {
  if (!isNativeProviderAuthBound('openai')) return false;
  const authPath = path.join(codexHome, 'auth.json');
  if (shouldSuppressLocalCodexAuth(codexHome, authPath)) return false;
  try {
    const raw: unknown = JSON.parse(await fsp.readFile(authPath, 'utf-8'));
    const accessToken = (raw as { tokens?: { access_token?: unknown } } | null)?.tokens
      ?.access_token;
    return typeof accessToken === 'string' && accessToken.length > 0;
  } catch {
    return false;
  }
}

/**
 * 读 codex models_cache.json 并派生规范化快照。失败(文件缺失 / 非 JSON / 非 cache 结构)
 * 返回 null;合法 cache 即使 models 为空也返回 [],让调用方区分「上游空」与「没读到」。
 * cache 本身没有账号 ID，不能回退读取系统 ~/.codex 的 cache；否则 Cindy 登出或切换
 * ChatGPT 账号后会把系统/上一账号的有效旧 cache 重新发布为当前模型。
 * 异步读 —— 调用点在 catalog 加载的 promise 链里,不在 splash 关键路径塞同步 IO。
 */
export async function readCodexDiscoveredModels(): Promise<CatalogModel[] | null> {
  const codexHome = desktopCodexHome();
  if (!(await hasActiveDesktopCodexOAuth(codexHome))) return [];
  try {
    const raw: unknown = JSON.parse(
      await fsp.readFile(path.join(codexHome, 'models_cache.json'), 'utf-8'),
    );
    if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { models?: unknown }).models)) {
      return null;
    }
    return mapCodexModelsToCatalog(raw);
  } catch {
    return null;
  }
}

/** 超过这个时长的 models_cache 不再代表账号当前可用的模型（上游会随时上新）。 */
export const CODEX_MODELS_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * 这份 models_cache 是否需要向上游重新读取。
 *
 * 上游持续上新型号，请求还带着 Codex 版本（client_version）：很久以前或由更旧的 Codex
 * 写下的 cache 可能缺少之后才可用的型号（例如 10 月写下的 cache 没有 gpt-6.2）。账号清单
 * 是 OpenAI 订阅三个 Harness 唯一的成员来源；cache 过期但里面还有模型时，启动补拉原先会
 * 直接跳过，新型号要等用户跑一次 Codex 任务或手动刷新才回来。缺少版本或时间、版本早于
 * 当前 Codex、超过一天都按过期处理。
 */
export function isCodexModelsCacheStale(
  raw: unknown,
  currentCodexVersion: string,
  now: number = Date.now(),
): boolean {
  if (!raw || typeof raw !== 'object') return true;
  const { client_version: clientVersion, fetched_at: fetchedAt } = raw as {
    client_version?: unknown;
    fetched_at?: unknown;
  };
  const cacheVersion =
    typeof clientVersion === 'string' ? normalizeBinaryVersion(clientVersion) : null;
  const current = normalizeBinaryVersion(currentCodexVersion);
  if (!cacheVersion || (current && !isBinaryVersionNotOlder(cacheVersion, current))) return true;
  const fetched = typeof fetchedAt === 'string' ? Date.parse(fetchedAt) : Number.NaN;
  return !Number.isFinite(fetched) || now - fetched > CODEX_MODELS_CACHE_MAX_AGE_MS;
}

/** Cindy 自管 Codex home 的 models_cache 是否过期；读不到也按过期处理，交给补拉判定。 */
export async function isDesktopCodexModelsCacheStale(currentCodexVersion: string): Promise<boolean> {
  try {
    const raw: unknown = JSON.parse(
      await fsp.readFile(path.join(desktopCodexHome(), 'models_cache.json'), 'utf-8'),
    );
    return isCodexModelsCacheStale(raw, currentCodexVersion);
  } catch {
    return true;
  }
}

/**
 * 鉴权边界重读的安全语义：cache 缺失或读取异常都回空快照，不能沿用上一账号的动态模型。
 * 启动期仍直接调用 readCodexDiscoveredModels，以保留“读取失败不抹内存快照”的容错语义。
 */
export async function readCodexDiscoveredModelsForAuthRefresh(
  read: () => Promise<CatalogModel[] | null> = readCodexDiscoveredModels,
): Promise<CatalogModel[]> {
  try {
    return (await read()) ?? [];
  } catch {
    return [];
  }
}
