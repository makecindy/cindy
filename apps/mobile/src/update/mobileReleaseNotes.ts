// 移动端专属更新公告拉取、解析与多语种回退（纯逻辑 + 薄 IO，无 React / RN 依赖，便于单测）。
//
// 数据来源：
// - `${cdnBaseUrl}/notice/mobile/index.json`：版本列表（按配对桌面产品线版本号命名，如 ["0.1.159", "0.1.160"]）
// - `${cdnBaseUrl}/notice/mobile/${version}.json`：v2 四语结构化公告（contentByLocale: zh-CN/en/ja/ko）
//
// 核心合同：
// 1. 严格区分 `not-found`（HTTP 404 或空索引/无有效内容）与 `error`（网络失败 / 超时 / 5xx），
//    避免设置页手动查看「更新日志」时把断网/故障误报成「暂无更新日志」。
// 2. 原始 JSON 按 `${cdnBaseUrl}:${version}` 内存缓存，切换 App 语言直接重选本地化内容，不重拉 CDN；
//    并发请求按 key 做 inFlight 合并去重。
// 3. 「发现新版本」预览只采纳严格大于当前 `DESKTOP_PACKAGE_VERSION` 的公告（或显式绑定的 `noticeVersion`），
//    避免拿旧版本公告张冠李戴成新版本亮点；并在短超时预算内静默降级，绝不阻塞更新跳转。

export interface MobileReleaseNoteTopic {
  id?: string;
  emoji?: string;
  title: string;
  text: string;
  contributors?: string[];
}

export interface MobileReleaseNoteSectionItem {
  name: string;
  list: string[];
}

export interface MobileReleaseNoteSection {
  title: string;
  items: MobileReleaseNoteSectionItem[];
}

export interface RawMobileLocalizedContent {
  intro?: unknown;
  topics?: unknown;
  sections?: unknown;
}

export interface RawMobileReleaseNotes {
  version: string;
  date?: string;
  intro?: string;
  topics?: unknown[];
  sections?: unknown[];
  contentByLocale?: Record<string, RawMobileLocalizedContent>;
  locales?: Record<string, RawMobileLocalizedContent>;
  contributors?: string[];
}

export interface MobileReleaseNotes {
  version: string;
  date?: string;
  intro?: string;
  topics: MobileReleaseNoteTopic[];
  sections: MobileReleaseNoteSection[];
}

export type MobileNoticeFetchResult<T> =
  | { status: 'ok'; data: T }
  | { status: 'not-found' }
  | { status: 'error'; message?: string };

export interface MobileNoticeFetchOptions {
  timeoutMs?: number;
  forceRefresh?: boolean;
  fetchImpl?: typeof fetch;
}

export const DEFAULT_NOTICE_TIMEOUT_MS = 8000;
export const PREVIEW_NOTICE_TIMEOUT_MS = 2500;
export const MAX_AUTO_NOTICE_VERSIONS = 5;

const VERSION_PATTERN = /^\d+(?:\.\d+)*$/;
const APP_STORE_URL_PATTERN = /^(?:itms-apps:\/\/|https:\/\/apps\.apple\.com\/)/i;

export function isSupportedNoticeVersion(version: string): boolean {
  const trimmed = String(version ?? '').trim();
  return VERSION_PATTERN.test(trimmed)
    && trimmed.split('.').every((part) => Number.isSafeInteger(Number(part)));
}

/** 数值语义版本比较：a > b → 1，a < b → -1，相等 → 0。 */
export function compareNoticeVersions(a: string, b: string): number {
  const pa = String(a ?? '').trim().split('.').map((x) => Number.parseInt(x, 10));
  const pb = String(b ?? '').trim().split('.').map((x) => Number.parseInt(x, 10));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const av = Number.isFinite(pa[i]) ? pa[i] : 0;
    const bv = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (av !== bv) return av > bv ? 1 : -1;
  }
  return 0;
}

/** 判定目标安装链接是否指向苹果 App Store（而非企业签 itms-services:// 或网页下载页）。 */
export function isAppStoreUrl(url: string | null | undefined): boolean {
  const trimmed = String(url ?? '').trim();
  if (!trimmed) return false;
  return APP_STORE_URL_PATTERN.test(trimmed);
}

/** 统一版本与日期元信息格式，例如 `v0.1.160 · 2026-12-04`。 */
export function formatNoticeVersionDate(version: string, date?: string): string {
  const cleanVersion = String(version ?? '').trim();
  const cleanDate = String(date ?? '').trim();
  const versionText = cleanVersion ? `v${cleanVersion}` : '';
  if (versionText && cleanDate) return `${versionText} · ${cleanDate}`;
  return versionText || cleanDate;
}

/** 解析 `notice/mobile/index.json`，返回按版本降序（最新在前）的合法唯一版本列表。 */
export function parseNoticeIndex(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const versions: string[] = [];
  for (const entry of raw) {
    const candidate = typeof entry === 'string'
      ? entry.trim()
      : (entry && typeof entry === 'object' && typeof (entry as { version?: unknown }).version === 'string'
        ? String((entry as { version: string }).version).trim()
        : '');
    if (!candidate || !isSupportedNoticeVersion(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    versions.push(candidate);
  }
  versions.sort((a, b) => compareNoticeVersions(b, a));
  return versions;
}

/**
 * 筛选升级区间 `(lastSeenVersion, currentVersion]` 内的移动端公告版本（降序，最多 maxCount 条）。
 * - 若用户跨多个版本升级，且最新版本无手机改动（被跳过），仍可命中区间内的前序手机更新公告；
 * - 若区间内完全没有手机公告（纯桌面迭代），返回空数组，调用方静默推进游标即可。
 */
export function selectVersionsInRange(
  allVersions: readonly string[],
  lastSeenVersion: string,
  currentVersion: string,
  maxCount = MAX_AUTO_NOTICE_VERSIONS,
): string[] {
  if (!isSupportedNoticeVersion(lastSeenVersion) || !isSupportedNoticeVersion(currentVersion)) {
    return [];
  }
  if (compareNoticeVersions(currentVersion, lastSeenVersion) <= 0) {
    return [];
  }
  const matched = allVersions
    .filter((v) =>
      isSupportedNoticeVersion(v)
      && compareNoticeVersions(v, lastSeenVersion) > 0
      && compareNoticeVersions(v, currentVersion) <= 0,
    )
    .sort((a, b) => compareNoticeVersions(b, a));
  return matched.slice(0, Math.max(1, maxCount));
}

/**
 * 为「发现新版本」待更新弹窗挑选可信的移动端公告版本号：
 * 仅当 CDN 最新移动端公告严格高于当前安装的 `DESKTOP_PACKAGE_VERSION` 时才采纳，
 * 避免把当前已安装的旧版本公告错误展示为新版本亮点。
 */
export function findNewerNoticeVersion(
  allVersions: readonly string[],
  currentDesktopVersion: string,
): string | null {
  const sorted = allVersions
    .filter((v) => isSupportedNoticeVersion(v))
    .sort((a, b) => compareNoticeVersions(b, a));
  if (sorted.length === 0) return null;
  const latest = sorted[0];
  if (!isSupportedNoticeVersion(currentDesktopVersion)) {
    return latest;
  }
  return compareNoticeVersions(latest, currentDesktopVersion) > 0 ? latest : null;
}

function normalizeLocaleTag(locale: string): string {
  return String(locale ?? '').trim().replace(/_/g, '-');
}

function isTraditionalChineseLocale(lower: string): boolean {
  return lower === 'zh-tw'
    || lower === 'zh-hk'
    || lower === 'zh-mo'
    || lower.startsWith('zh-hant');
}

function isSimplifiedChineseLocale(lower: string): boolean {
  return lower === 'zh'
    || lower === 'zh-cn'
    || lower === 'zh-sg'
    || lower.startsWith('zh-hans');
}

function hasRenderableLocalizedBlock(content: unknown): content is RawMobileLocalizedContent {
  if (!content || typeof content !== 'object') return false;
  const block = content as RawMobileLocalizedContent;
  if (typeof block.intro === 'string' && block.intro.trim()) return true;
  if (Array.isArray(block.topics)) {
    for (const item of block.topics) {
      if (
        item
        && typeof item === 'object'
        && (
          (typeof (item as { title?: unknown }).title === 'string' && (item as { title: string }).title.trim())
          || (typeof (item as { text?: unknown }).text === 'string' && (item as { text: string }).text.trim())
        )
      ) {
        return true;
      }
    }
  }
  if (Array.isArray(block.sections)) {
    for (const section of block.sections) {
      if (!section || typeof section !== 'object') continue;
      const items = (section as { items?: unknown }).items;
      if (!Array.isArray(items)) continue;
      for (const group of items) {
        if (!group || typeof group !== 'object') continue;
        const list = (group as { list?: unknown }).list;
        if (Array.isArray(list) && list.some((line) => typeof line === 'string' && line.trim())) {
          return true;
        }
      }
    }
  }
  return false;
}

function lookupLocaleBlock(
  map: Record<string, RawMobileLocalizedContent>,
  candidate: string,
): RawMobileLocalizedContent | null {
  const target = normalizeLocaleTag(candidate).toLowerCase();
  if (!target) return null;
  for (const [key, val] of Object.entries(map)) {
    if (normalizeLocaleTag(key).toLowerCase() === target && hasRenderableLocalizedBlock(val)) {
      return val;
    }
  }
  return null;
}

/**
 * 13 语种规范回退（与桌面端 `selectLocalizedContent` 及 PR #15416 同口径）：
 * - 繁体中文 / 繁体文言文 (`zh-TW` / `zh-Hant-x-lzh`) → 精确 → `zh-TW` → `zh-Hant` → `zh-CN` → `zh-Hans`
 * - 简体中文 / 简体文言文 (`zh-CN` / `zh-Hans-x-lzh`) → 精确 → `zh-CN` → `zh-Hans` → `zh`
 * - 其他语种 (`ja` / `ko` / `en` / `pt-BR` / `fr` / `de` / `es` / `id` / `pt-PT`) → 精确 → 主语言标签 → 地区变体 → `en` → `zh-CN`
 * - 最后回退根字段 `{ intro, topics, sections }`
 */
export function selectLocalizedMobileNotice(
  raw: RawMobileReleaseNotes,
  locale: string,
): RawMobileLocalizedContent | null {
  const byLocale = raw.contentByLocale ?? raw.locales;
  const normalized = normalizeLocaleTag(locale);
  const lower = normalized.toLowerCase();

  if (byLocale && typeof byLocale === 'object') {
    const candidates: string[] = [];
    if (normalized) candidates.push(normalized);

    if (isTraditionalChineseLocale(lower)) {
      candidates.push('zh-TW', 'zh-Hant', 'zh-CN', 'zh-Hans', 'zh');
    } else if (isSimplifiedChineseLocale(lower)) {
      candidates.push('zh-CN', 'zh-Hans', 'zh');
    } else {
      const primary = lower.split('-')[0];
      if (primary && primary !== lower) {
        candidates.push(primary);
      }
      // 匹配同一主语言的地区变体（如 `ja` 匹配 `ja-JP`）
      if (primary) {
        for (const key of Object.keys(byLocale)) {
          const keyNorm = normalizeLocaleTag(key).toLowerCase();
          if (keyNorm === primary || keyNorm.startsWith(`${primary}-`)) {
            candidates.push(key);
          }
        }
      }
      candidates.push('en', 'en-US', 'zh-CN', 'zh-Hans');
    }

    for (const candidate of candidates) {
      const hit = lookupLocaleBlock(byLocale, candidate);
      if (hit) return hit;
    }
  }

  const legacy: RawMobileLocalizedContent = {
    intro: raw.intro,
    topics: raw.topics,
    sections: raw.sections,
  };
  return hasRenderableLocalizedBlock(legacy) ? legacy : null;
}

export function normalizeMobileReleaseNotes(
  raw: unknown,
  locale: string,
): MobileReleaseNotes | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as RawMobileReleaseNotes;
  const version = typeof obj.version === 'string' ? obj.version.trim() : '';
  if (!version) return null;

  const localized = selectLocalizedMobileNotice(obj, locale);
  if (!localized) return null;

  const intro = typeof localized.intro === 'string' && localized.intro.trim()
    ? localized.intro.trim()
    : undefined;

  const topics: MobileReleaseNoteTopic[] = [];
  if (Array.isArray(localized.topics)) {
    for (const item of localized.topics) {
      if (!item || typeof item !== 'object') continue;
      const t = item as Record<string, unknown>;
      const title = typeof t.title === 'string' ? t.title.trim() : '';
      const text = typeof t.text === 'string' ? t.text.trim() : '';
      if (!title && !text) continue;
      const emoji = typeof t.emoji === 'string' && t.emoji.trim() ? t.emoji.trim() : undefined;
      const id = typeof t.id === 'string' && t.id.trim() ? t.id.trim() : undefined;
      const contributors = Array.isArray(t.contributors)
        ? t.contributors.filter((c): c is string => typeof c === 'string' && c.trim() !== '')
        : undefined;
      topics.push({
        ...(id ? { id } : {}),
        ...(emoji ? { emoji } : {}),
        title,
        text,
        ...(contributors && contributors.length > 0 ? { contributors } : {}),
      });
    }
  }

  const sections: MobileReleaseNoteSection[] = [];
  if (Array.isArray(localized.sections)) {
    for (const rawSection of localized.sections) {
      if (!rawSection || typeof rawSection !== 'object') continue;
      const s = rawSection as Record<string, unknown>;
      const title = typeof s.title === 'string' ? s.title.trim() : '';
      const rawItems = Array.isArray(s.items) ? s.items : [];
      const items: MobileReleaseNoteSectionItem[] = [];
      for (const rawGroup of rawItems) {
        if (!rawGroup || typeof rawGroup !== 'object') continue;
        const g = rawGroup as Record<string, unknown>;
        const name = typeof g.name === 'string' ? g.name.trim() : '';
        const list = Array.isArray(g.list)
          ? g.list
            .filter((line): line is string => typeof line === 'string')
            .map((line) => line.trim())
            .filter(Boolean)
          : [];
        if (list.length === 0) continue;
        items.push({ name, list });
      }
      if (items.length === 0) continue;
      sections.push({ title, items });
    }
  }

  if (!intro && topics.length === 0 && sections.length === 0) {
    return null;
  }

  const date = typeof obj.date === 'string' && obj.date.trim() ? obj.date.trim() : undefined;
  return {
    version,
    ...(date ? { date } : {}),
    ...(intro ? { intro } : {}),
    topics,
    sections,
  };
}

function normalizeCdnBase(cdnBaseUrl: string): string {
  return String(cdnBaseUrl ?? '').trim().replace(/\/+$/, '');
}

async function fetchJsonWithTimeout(
  url: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<MobileNoticeFetchResult<unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      signal: controller.signal,
      headers: {
        accept: 'application/json',
        'cache-control': 'no-cache',
      },
    });
    if (res.status === 404) {
      return { status: 'not-found' };
    }
    if (!res.ok) {
      return { status: 'error', message: `HTTP ${res.status}` };
    }
    const data: unknown = await res.json();
    return { status: 'ok', data };
  } catch (err) {
    const message = err instanceof Error ? err.message.trim() : String(err ?? '').trim();
    return { status: 'error', ...(message ? { message } : {}) };
  } finally {
    clearTimeout(timer);
  }
}

export interface MobileReleaseNotesClient {
  fetchIndex: (
    cdnBaseUrl: string,
    options?: MobileNoticeFetchOptions,
  ) => Promise<MobileNoticeFetchResult<string[]>>;
  fetchVersionRaw: (
    cdnBaseUrl: string,
    version: string,
    options?: MobileNoticeFetchOptions,
  ) => Promise<MobileNoticeFetchResult<RawMobileReleaseNotes>>;
  fetchVersionNotice: (
    cdnBaseUrl: string,
    version: string,
    locale: string,
    options?: MobileNoticeFetchOptions,
  ) => Promise<MobileNoticeFetchResult<MobileReleaseNotes>>;
  getCachedNotice: (
    cdnBaseUrl: string,
    version: string,
    locale: string,
  ) => MobileReleaseNotes | null;
  fetchPreviewNoticeForUpdate: (
    cdnBaseUrl: string,
    params: {
      currentDesktopVersion: string;
      preferredNoticeVersion?: string;
      locale: string;
      timeoutMs?: number;
      fetchImpl?: typeof fetch;
    },
  ) => Promise<MobileReleaseNotes | null>;
  clearCache: () => void;
}

export function createMobileReleaseNotesClient(): MobileReleaseNotesClient {
  const indexCache = new Map<string, string[]>();
  const indexInFlight = new Map<string, Promise<MobileNoticeFetchResult<string[]>>>();
  const rawCache = new Map<string, RawMobileReleaseNotes>();
  const rawInFlight = new Map<string, Promise<MobileNoticeFetchResult<RawMobileReleaseNotes>>>();

  async function fetchIndex(
    cdnBaseUrl: string,
    options: MobileNoticeFetchOptions = {},
  ): Promise<MobileNoticeFetchResult<string[]>> {
    const base = normalizeCdnBase(cdnBaseUrl);
    if (!base) return { status: 'not-found' };

    if (!options.forceRefresh) {
      const cached = indexCache.get(base);
      if (cached) return { status: 'ok', data: cached };
    }

    const pending = indexInFlight.get(base);
    if (pending && !options.forceRefresh) {
      return pending;
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_NOTICE_TIMEOUT_MS;
    const fetchImpl = options.fetchImpl ?? fetch;
    const url = `${base}/notice/mobile/index.json?t=${Date.now()}`;

    const request = (async (): Promise<MobileNoticeFetchResult<string[]>> => {
      const result = await fetchJsonWithTimeout(url, timeoutMs, fetchImpl);
      if (result.status !== 'ok') return result;
      const versions = parseNoticeIndex(result.data);
      if (versions.length === 0) return { status: 'not-found' };
      indexCache.set(base, versions);
      return { status: 'ok', data: versions };
    })();

    indexInFlight.set(base, request);
    try {
      return await request;
    } finally {
      if (indexInFlight.get(base) === request) {
        indexInFlight.delete(base);
      }
    }
  }

  async function fetchVersionRaw(
    cdnBaseUrl: string,
    version: string,
    options: MobileNoticeFetchOptions = {},
  ): Promise<MobileNoticeFetchResult<RawMobileReleaseNotes>> {
    const base = normalizeCdnBase(cdnBaseUrl);
    const cleanVer = String(version ?? '').trim();
    if (!base || !isSupportedNoticeVersion(cleanVer)) return { status: 'not-found' };

    const cacheKey = `${base}:${cleanVer}`;
    if (!options.forceRefresh) {
      const cached = rawCache.get(cacheKey);
      if (cached) return { status: 'ok', data: cached };
    }

    const pending = rawInFlight.get(cacheKey);
    if (pending && !options.forceRefresh) {
      return pending;
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_NOTICE_TIMEOUT_MS;
    const fetchImpl = options.fetchImpl ?? fetch;
    const url = `${base}/notice/mobile/${encodeURIComponent(cleanVer)}.json?t=${Date.now()}`;

    const request = (async (): Promise<MobileNoticeFetchResult<RawMobileReleaseNotes>> => {
      const result = await fetchJsonWithTimeout(url, timeoutMs, fetchImpl);
      if (result.status !== 'ok') return result;
      if (!result.data || typeof result.data !== 'object') {
        return { status: 'not-found' };
      }
      const raw = result.data as RawMobileReleaseNotes;
      const normalizedRaw: RawMobileReleaseNotes = {
        ...raw,
        version: typeof raw.version === 'string' && raw.version.trim() ? raw.version.trim() : cleanVer,
      };
      rawCache.set(cacheKey, normalizedRaw);
      return { status: 'ok', data: normalizedRaw };
    })();

    rawInFlight.set(cacheKey, request);
    try {
      return await request;
    } finally {
      if (rawInFlight.get(cacheKey) === request) {
        rawInFlight.delete(cacheKey);
      }
    }
  }

  async function fetchVersionNotice(
    cdnBaseUrl: string,
    version: string,
    locale: string,
    options: MobileNoticeFetchOptions = {},
  ): Promise<MobileNoticeFetchResult<MobileReleaseNotes>> {
    const rawResult = await fetchVersionRaw(cdnBaseUrl, version, options);
    if (rawResult.status !== 'ok') return rawResult;
    const normalized = normalizeMobileReleaseNotes(rawResult.data, locale);
    if (!normalized) return { status: 'not-found' };
    return { status: 'ok', data: normalized };
  }

  function getCachedNotice(
    cdnBaseUrl: string,
    version: string,
    locale: string,
  ): MobileReleaseNotes | null {
    const base = normalizeCdnBase(cdnBaseUrl);
    const cleanVer = String(version ?? '').trim();
    if (!base || !cleanVer) return null;
    const raw = rawCache.get(`${base}:${cleanVer}`);
    if (!raw) return null;
    return normalizeMobileReleaseNotes(raw, locale);
  }

  async function fetchPreviewNoticeForUpdate(
    cdnBaseUrl: string,
    params: {
      currentDesktopVersion: string;
      preferredNoticeVersion?: string;
      locale: string;
      timeoutMs?: number;
      fetchImpl?: typeof fetch;
    },
  ): Promise<MobileReleaseNotes | null> {
    const base = normalizeCdnBase(cdnBaseUrl);
    if (!base) return null;
    const timeoutMs = params.timeoutMs ?? PREVIEW_NOTICE_TIMEOUT_MS;
    const startedAt = Date.now();
    const fetchImpl = params.fetchImpl ?? fetch;

    const preferred = String(params.preferredNoticeVersion ?? '').trim();
    if (preferred && isSupportedNoticeVersion(preferred)) {
      const exact = await fetchVersionNotice(base, preferred, params.locale, {
        timeoutMs,
        fetchImpl,
      });
      return exact.status === 'ok' ? exact.data : null;
    }

    const indexResult = await fetchIndex(base, { timeoutMs, fetchImpl });
    if (indexResult.status !== 'ok') return null;

    const targetVersion = findNewerNoticeVersion(indexResult.data, params.currentDesktopVersion);
    if (!targetVersion) return null;

    const elapsed = Date.now() - startedAt;
    const remaining = Math.max(400, timeoutMs - elapsed);
    const noticeResult = await fetchVersionNotice(base, targetVersion, params.locale, {
      timeoutMs: remaining,
      fetchImpl,
    });
    return noticeResult.status === 'ok' ? noticeResult.data : null;
  }

  function clearCache(): void {
    indexCache.clear();
    indexInFlight.clear();
    rawCache.clear();
    rawInFlight.clear();
  }

  return {
    fetchIndex,
    fetchVersionRaw,
    fetchVersionNotice,
    getCachedNotice,
    fetchPreviewNoticeForUpdate,
    clearCache,
  };
}

export const mobileReleaseNotesClient = createMobileReleaseNotesClient();
