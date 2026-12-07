import {
  isPublicHttpResourceUrl,
  parseBrowserProxyServer,
  type BrowserControlRequest,
  type BrowserControlResult,
  type BrowserControlRuntime,
} from '@cindy/browser-control-runtime';
import { z } from 'zod';
import { LOGIN_WALL_FN, buildPageTextFnSource, type PageText, type PageTextSpec } from '@cindy/browser-control-runtime/dom-read';

import {
  INLINE_IMAGE_TARGET_BYTES,
  type BrowserMcpDeps,
  type ResolvedBrowserScreenshot,
} from '../types.js';
import type { BrowserToolContentBlock, BrowserToolRegistry, BrowserToolResult } from './tool-registry.js';
import { cdpCommandIssue, runCdpCommands } from './cdp.js';
import {
  buildExtractFnSource,
  collectSelectors,
  EXTRACT_FIELD_HINT,
  ExtractSpecSchema,
  type ExtractSpec,
} from './extract.js';
import {
  loadRecipes,
  loadSiteGuides,
  mergeRecipes,
  mergeSiteGuides,
  RecipeSchema,
  SiteGuideSchema,
  deferredRecipeIssue,
  type MergedRecipe,
  type MergedSiteGuide,
  type Recipe,
} from './recipe-loader.js';
import { runRecipe, findUnsafeEvaluateInterpolations } from './recipe-runner.js';
import { isHttpUrl } from './url-guard.js';
import { BrowserExperienceRecorder, suggestRecipes, type ExperienceAction } from './experience.js';
import { BrowserResultCache, lintBrowserOutput } from './result-cache.js';
import recipeAuthorRules from './prompts/rules/recipe-author.md?raw';

// Layered registries: bundled L1 (Vite glob, parsed once) merged with the host's
// optional L2 user layer. Cached and keyed by the L2 `version` fingerprint, so a
// user/agent that writes a new recipe (which bumps version) sees it on the next
// call even across the per-session MCP server instances that share this module.
let recipeCache: { map: Map<string, MergedRecipe>; version: string } | null = null;
let siteGuideCache: { map: Map<string, MergedSiteGuide>; version: string } | null = null;

type UserLayer = Awaited<ReturnType<NonNullable<BrowserMcpDeps['getUserRecipes']>>> | undefined;

/** Read the host's L2 user layer once (a disk scan); callers needing both
 *  registries pass the result into the `*From` builders to avoid scanning twice. */
async function resolveUserLayer(deps: BrowserMcpDeps): Promise<UserLayer> {
  return (await deps.getUserRecipes?.()) ?? undefined;
}

/** Build (or reuse the version-cached) merged recipe registry from a resolved L2 layer. */
function recipeRegistryFrom(user: UserLayer): Map<string, MergedRecipe> {
  const version = user?.version ?? '';
  if (recipeCache && recipeCache.version === version) return recipeCache.map;
  const merged = mergeRecipes(loadRecipes(), user?.recipes ?? new Map());
  recipeCache = { map: merged, version };
  return merged;
}

/** Build (or reuse the version-cached) merged siteguide registry from a resolved L2 layer. */
function siteGuideRegistryFrom(user: UserLayer): Map<string, MergedSiteGuide> {
  const version = user?.version ?? '';
  if (siteGuideCache && siteGuideCache.version === version) return siteGuideCache.map;
  const merged = mergeSiteGuides(loadSiteGuides(), user?.siteGuides ?? new Map());
  siteGuideCache = { map: merged, version };
  return merged;
}

async function recipeRegistry(deps: BrowserMcpDeps): Promise<Map<string, MergedRecipe>> {
  return recipeRegistryFrom(await resolveUserLayer(deps));
}

const ACTIONS = [
  'doctor',
  'status',
  'setBackend',
  'start',
  'stop',
  'profiles',
  'tabs',
  'open',
  'focus',
  'close',
  'snapshot',
  'screenshot',
  'navigate',
  'console',
  'pdf',
  'upload',
  'dialog',
  'act',
  'requests',
  'responseBody',
  'extract',
  'recipe',
  'siteguide',
  'saveRecipe',
  'recipeHelp',
  'readResult',
  'batch',
  'cdp',
  'read',
] as const;

/**
 * Actions a `batch` step may be. Left out on purpose: `recipe`, `upload` and `setBackend` (each goes
 * through the task's approval as its own call, so a batch must not carry them), nesting, lifecycle
 * and the discovery/maintenance actions that never belong mid-sequence.
 */
const BATCH_ACTIONS = new Set([
  'open', 'navigate', 'snapshot', 'screenshot', 'act', 'extract', 'requests', 'responseBody',
  'tabs', 'focus', 'close', 'dialog', 'console', 'cdp', 'read',
]);
/** Batch steps that act on a tab and so follow the batch's current tab when they name none. */
const BATCH_TAB_ACTIONS = new Set([...BATCH_ACTIONS].filter((action) => action !== 'open' && action !== 'tabs'));
/** A `read` that names addresses opens its own tabs; only a `read` without them is about the current tab. */
const stepUsesCurrentTab = (step: { action: string; url?: unknown; pages?: unknown }): boolean =>
  BATCH_TAB_ACTIONS.has(step.action) && !(step.action === 'read' && (step.url !== undefined || step.pages !== undefined));
const READ_MAX_PAGES = 8;
const READ_DEFAULT_CHARS = 8000;
const READ_MAX_CHARS = 20_000;
const BATCH_MAX_STEPS = 12;
const BATCH_MAX_IMAGES = 3;

const ACT_KINDS = [
  'click',
  'clickCoords',
  'type',
  'press',
  'hover',
  'drag',
  'select',
  'fill',
  'resize',
  'wait',
  'evaluate',
  'saveResource',
  'close',
] as const;

/** Tools that read page script state, network traffic or console output. */
function readsPageState(request: BrowserControlRequest): boolean {
  if (request.action === 'recipeCommand') return request.recipeCommand?.method !== 'Cindy.end';
  if (request.action === 'console' || request.action === 'requests' || request.action === 'responseBody') return true;
  const act = request.request as { kind?: unknown; fn?: unknown } | undefined;
  return request.action === 'act' && (act?.kind === 'evaluate' || (act?.kind === 'wait' && act.fn !== undefined));
}

function getRuntime(deps: BrowserMcpDeps, onDispatch?: () => void, scopeIsCurrent?: () => boolean): BrowserControlRuntime {
  const runtime = deps.getRuntime();
  const restricted = deps.pageReadsRestricted;
  if (!restricted && !onDispatch && !scopeIsCurrent) return runtime;
  // Every path (tool actions, extract, recipes, hints) goes through this check.
  return {
    call: async (request, options) => {
      if (restricted && readsPageState(request)
        && await restricted({
          ...(request.profile ? { profile: request.profile } : {}),
          ...(request.targetId ? { targetId: request.targetId } : {}),
        }).catch(() => true)) {
        return {
          ok: false,
          action: request.action,
          errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST',
          // Covered as soon as a sign-in here is handed to the user, typed or not: do not report a password as entered.
          message: 'This page is a sign-in handed to the user through Cindy, so they may have typed a secret here. Script evaluation, network and console reads are paused here until the tab leaves this page. Use snapshot or screenshot, or navigate on.',
          data: { reason: 'secret_entered' },
        };
      }
      // This is the sole boundary after host preflight and before execution;
      // callers must count attempts here, including throws/timeouts afterwards.
      if (scopeIsCurrent && !scopeIsCurrent()) return {
        ok: false, action: request.action, errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST',
        message: '浏览器后端已切换；请重新观察当前页面后再操作，不要重放写操作。',
      };
      onDispatch?.();
      return runtime.call(request, options);
    },
  };
}

function actKindSchema(deps: BrowserMcpDeps) {
  return z.enum(ACT_KINDS).superRefine((kind, ctx) => {
    if (kind === 'saveResource' && deps.supportsResourceDownloads?.() === false) {
      ctx.addIssue({
        code: 'custom',
        message: '当前浏览器后端不支持 saveResource',
      });
    }
  });
}

function elementQuerySchema(deps: BrowserMcpDeps) {
  const nonBlankString = z.string().trim().min(1);
  return z.object({
    css: nonBlankString.optional(),
    role: nonBlankString.optional(),
    name: nonBlankString.optional(),
    text: nonBlankString.optional(),
    label: nonBlankString.optional(),
    placeholder: nonBlankString.optional(),
    testId: nonBlankString.optional(),
    exact: z.boolean().optional(),
    index: z.number().int().nonnegative().optional(),
  }).superRefine((query, ctx) => {
    const hasLookupField = [
      query.css,
      query.role,
      query.name,
      query.text,
      query.label,
      query.placeholder,
      query.testId,
    ].some((value) => typeof value === 'string' && value !== '');
    if (!hasLookupField) {
      ctx.addIssue({
        code: 'custom',
        message: 'element query requires at least one lookup field',
      });
    }
    if (deps.supportsSemanticQueries?.() === false) {
      ctx.addIssue({
        code: 'custom',
        message: '当前浏览器后端不支持语义元素查询',
      });
    }
  });
}

// Server-enforced ceiling on a single tool result (~50k tokens). A huge page /
// `extract` (multiple, no limit) / network dump would otherwise blow the
// tool-result token budget with zero truncation — `responseBody.maxChars` and
// `extract.limit` are optional + agent-controlled, so this is the backstop.
const MAX_RESULT_BYTES = 200_000;

/**
 * 代输入 hint on a page that asks for a password or a one-time code. The check
 * only reports the fields; whether the value is the owner's secret is the
 * agent's call (a device code a CLI it ran just printed is not). A cheap DOM
 * check after a snapshot; any failure means no hint.
 */
async function detectLoginWall(runtime: BrowserControlRuntime, profile: unknown, targetId: unknown) {
  try {
    const checked = await runtime.call({
      action: 'act',
      ...(typeof profile === 'string' ? { profile } : {}),
      ...(typeof targetId === 'string' ? { targetId } : {}),
      request: { kind: 'evaluate', fn: LOGIN_WALL_FN, domRead: { kind: 'login-wall' }, timeoutMs: 2000 },
    } as BrowserControlRequest);
    const found = (checked.data as { result?: { password?: unknown; code?: unknown } } | undefined)?.result;
    if (!checked.ok || (found?.password !== true && found?.code !== true)) return null;
    return {
      fields: [found.password === true ? 'password' : null, found.code === true ? 'one-time-code' : null].filter(Boolean),
      hint: 'This page has a password or one-time-code field. If the value is something only the owner has (their password, a code sent to their phone or email, an authenticator code), do not type it yourself: call request_input_handoff with this browser window as target (the browser\'s name as app and this page\'s title as window_title; a minimized window is brought back) so the owner completes the sign-in. On the same computer, guide the owner to sign in directly in that window, including their password manager or code autofill. Only remote devices need the remote handoff. Do not ask the owner to copy credentials into chat. Continue when the handoff ends. '
        + 'For a device code, type it yourself only when it came from the authorization flow initiated in this task, such as a command you ran. '
        + 'Never enter a device code you got from a web page, an email or anyone other than the owner: it would authorize someone else\'s device on the owner\'s account.',
    };
  } catch {
    return null;
  }
}

/** Other open tabs on the same site as a freshly opened page (any backend's tabs shape). */
async function listSameSiteTabs(
  runtime: BrowserControlRuntime,
  profile: string | undefined,
  opened: BrowserControlResult,
): Promise<Array<{ targetId: string; url: string; title?: string; owner?: string }>> {
  const data = opened.data as { url?: unknown; targetId?: unknown } | undefined;
  if (typeof data?.url !== 'string') return [];
  const host = new URL(data.url).hostname;
  const listed = await Promise.race([
    runtime.call({ action: 'tabs', ...(profile ? { profile } : {}) } as BrowserControlRequest),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
  ]);
  const tabs = (listed?.ok ? (listed.data as { tabs?: unknown } | undefined)?.tabs : undefined) ?? [];
  const out: Array<{ targetId: string; url: string; title?: string; owner?: string }> = [];
  for (const tab of Array.isArray(tabs) ? (tabs as Array<Record<string, unknown>>) : []) {
    const url = typeof tab.url === 'string' ? tab.url : '';
    const id = typeof tab.suggestedTargetId === 'string' ? tab.suggestedTargetId : typeof tab.targetId === 'string' ? tab.targetId : '';
    if (!url || !id || tab.targetId === data.targetId) continue;
    try {
      if (new URL(url).hostname !== host) continue;
    } catch {
      continue;
    }
    out.push({
      targetId: id,
      url,
      ...(typeof tab.title === 'string' ? { title: tab.title.slice(0, 120) } : {}),
      ...(tab.owner === 'user' || tab.owner === 'cindy' ? { owner: tab.owner } : {}),
    });
    if (out.length >= 5) break;
  }
  return out;
}

function readTargetId(result: { data?: unknown }): string | undefined {
  const id = (result.data as { targetId?: unknown } | undefined)?.targetId;
  return typeof id === 'string' && id ? id : undefined;
}

const PAGE_CONTENT_TIMEOUT_MS = 5000;
const PAGE_CONTENT_POLL_MS = 250;
/**
 * A finished document with at least this much text is taken as is; less has to stop changing first. Measured:
 * a page that renders from scripts shows its header and footer (a few hundred characters) well before its
 * content, and a short finished page costs one more probe.
 */
const PAGE_CONTENT_ENOUGH_CHARS = 1500;
/**
 * In a document that is still loading, text shorter than this is usually a frame around content that has not
 * arrived (seen: 114 characters of menu on a search page 0.5 s before its results), so it has to hold still
 * for this many probes, not two. A finished document that short is simply a short page.
 */
const PAGE_CONTENT_SPARSE_CHARS = 200;
const PAGE_CONTENT_SPARSE_PROBES = 4;
/** How long a finished document may stay without text before it is treated as a page that has none. */
const PAGE_CONTENT_BLANK_MS = 2000;
/**
 * A few words that say the content is still on its way ("Loading assignments…", "Just a moment..."). Such a
 * page is finished and holds still, so nothing else tells it from a short page; it is given this long to
 * turn into something else.
 */
const PAGE_CONTENT_LOADING_TEXT = /loading|please wait|just a moment|redirecting|加载|載入|请稍|請稍|正在|読み込み|(?:…|\.\.\.)\s*$/i;
const PAGE_CONTENT_LOADING_MS = 3000;
/** What a new tab shows before the requested document arrives: finished, empty and not what was asked for. */
const PAGE_CONTENT_PLACEHOLDER = /^(about|chrome|chrome-search|edge|brave|devtools):/;
/** A probe fails while a navigation replaces the document; this many in a row is a page that cannot be probed. */
const PAGE_CONTENT_MAX_PROBE_FAILURES = 6;

type PageTextRead = { state: 'ok'; page: PageText } | { state: 'failed'; message: string } | { state: 'unsupported' };

/**
 * One read of what a tab shows as text. It goes through the runtime's fixed DOM reader where the backend
 * has one (no interaction, so none of the waiting that follows a page script there) and is a plain page
 * script elsewhere. `unsupported` is a backend that can do neither (My browser with an older extension).
 */
async function readPageText(
  runtime: BrowserControlRuntime,
  profile: string | undefined,
  targetId: string | undefined,
  spec: PageTextSpec,
  timeoutMs?: number,
): Promise<PageTextRead> {
  let result: BrowserControlResult;
  try {
    result = await runtime.call({
      action: 'act',
      profile,
      targetId,
      request: { kind: 'evaluate', fn: buildPageTextFnSource(spec), domRead: { kind: 'text', text: spec }, ...(timeoutMs ? { timeoutMs } : {}) },
    } as BrowserControlRequest);
  } catch (err) {
    return { state: 'failed', message: err instanceof Error ? err.message : String(err) };
  }
  if (!result.ok) {
    return result.errorCode === 'BROWSER_RUNTIME_INVALID_REQUEST'
      ? { state: 'unsupported' }
      : { state: 'failed', message: result.message ?? 'the page could not be read' };
  }
  const data = result.data as { result?: Partial<PageText>; url?: unknown } | undefined;
  const page = data?.result;
  if (!page || typeof page.length !== 'number' || typeof page.text !== 'string') {
    return { state: 'failed', message: 'the page could not be read' };
  }
  return { state: 'ok', page: {
    ok: page.ok !== false,
    ...(typeof page.error === 'string' ? { error: page.error } : {}),
    url: typeof page.url === 'string' ? page.url : typeof data?.url === 'string' ? data.url : '',
    title: typeof page.title === 'string' ? page.title : '',
    readyState: typeof page.readyState === 'string' ? page.readyState : 'complete',
    found: page.found !== false,
    length: page.length,
    ...(page.capped === true ? { capped: true } : {}),
    text: page.text,
  } };
}

/**
 * `open` returns as soon as the tab exists and `navigate` as soon as the document loaded, which for a page
 * that renders from scripts is before it shows anything. A read in the same call then comes back empty and
 * costs the model another round. Wait, bounded, until the page shows text that has stopped growing.
 *
 * After `navigate` the requested document is already there, so any text settles it. A tab that was just
 * opened still shows its placeholder (the new tab page), whose snapshot is not empty and whose load state
 * is "complete" while the tab already reports the requested address; only the page itself can tell which
 * document it is, so the probe asks the page for its own address. Best effort: when the page cannot be
 * probed, or nothing appears in time, the caller reads what is there.
 */
async function waitForPageContent(
  runtime: BrowserControlRuntime,
  profile: string | undefined,
  targetId: string | undefined,
  opened: boolean,
): Promise<void> {
  const deadline = Date.now() + PAGE_CONTENT_TIMEOUT_MS;
  let previousLength = -1;
  let sameLength = 0;
  let blankSince: number | undefined;
  let loadingSince: number | undefined;
  let failures = 0;
  for (;;) {
    const probedAt = Date.now();
    // A probe waits for the document it lands in; it must not outlast the whole wait (seen: 6 s on a slow page).
    const probe = await readPageText(runtime, profile, targetId, { maxChars: PAGE_CONTENT_SPARSE_CHARS }, Math.max(deadline - probedAt, PAGE_CONTENT_POLL_MS));
    if (probe.state === 'unsupported') return;
    if (probe.state === 'ok') {
      failures = 0;
      const { url, readyState, length } = probe.page;
      const loading = length > 0 && length < PAGE_CONTENT_SPARSE_CHARS && PAGE_CONTENT_LOADING_TEXT.test(probe.page.text);
      if (loading && Date.now() - (loadingSince ??= Date.now()) < PAGE_CONTENT_LOADING_MS) {
        // Still announcing its content: keep looking.
      } else if (!PAGE_CONTENT_PLACEHOLDER.test(url) && readyState !== 'loading') {
        if (!opened && length > 0) return;
        if (length >= PAGE_CONTENT_ENOUGH_CHARS) return;
        sameLength = length === previousLength ? sameLength + 1 : 1;
        if (length > 0 && sameLength >= (readyState !== 'complete' && length < PAGE_CONTENT_SPARSE_CHARS ? PAGE_CONTENT_SPARSE_PROBES : 2)) return;
        if (length === 0 && readyState === 'complete') {
          blankSince ??= Date.now();
          if (Date.now() - blankSince >= PAGE_CONTENT_BLANK_MS) return;
        } else {
          blankSince = undefined;
        }
        previousLength = length;
      } else {
        // Not the requested document yet, or it is still arriving: nothing seen so far counts.
        previousLength = -1;
        sameLength = 0;
        blankSince = undefined;
      }
    } else if (++failures >= PAGE_CONTENT_MAX_PROBE_FAILURES) {
      return;
    }
    const rest = PAGE_CONTENT_POLL_MS - (Date.now() - probedAt);
    if (Date.now() + Math.max(rest, 0) >= deadline) return;
    if (rest > 0) await new Promise<void>((resolve) => setTimeout(resolve, rest));
  }
}

/** Some runtime role snapshots ignore maxChars; bound the advertised observation here. */
function limitAfterSnapshot(result: BrowserControlResult, maxChars: number): BrowserControlResult {
  const data = result.data as { snapshot?: unknown; refs?: Record<string, unknown>; [key: string]: unknown } | undefined;
  if (!result.ok || typeof data?.snapshot !== 'string' || data.snapshot.length <= maxChars) return result;
  const prefix = data.snapshot.slice(0, maxChars);
  const newline = prefix.lastIndexOf('\n');
  const snapshot = newline >= 0 ? prefix.slice(0, newline) : prefix;
  const visibleRefs = new Set([...snapshot.matchAll(/\[ref=([^\]]+)\]/g)].map((match) => match[1]));
  return {
    ...result,
    data: {
      ...data,
      snapshot,
      ...(data.refs ? { refs: Object.fromEntries(Object.entries(data.refs).filter(([id]) => visibleRefs.has(id))) } : {}),
      // The original statistics describe the full page, not this bounded view.
      stats: undefined,
      truncated: true,
      originalChars: data.snapshot.length,
      hint: '快照正文已截断；若缺少所需内容，请缩小 selector 范围或单独 snapshot 补读，不要重复已成功的动作。',
    },
  };
}

function resultText(value: unknown): string {
  const json = JSON.stringify(value);
  // JSON.stringify returns undefined only for undefined/function inputs; callers
  // here always pass objects, but guard so the return type stays string.
  if (json === undefined) return 'null';
  if (json.length <= MAX_RESULT_BYTES) return json;
  // The preview is re-escaped by the OUTER JSON.stringify (every " / \ doubles),
  // so slicing `json` to MAX_RESULT_BYTES and embedding it can yield a final
  // string ~2x the cap for quote-heavy content — defeating this backstop. Size
  // the preview against the FINAL serialized length instead: start optimistic,
  // then shrink by the measured overflow until the whole result fits.
  const record = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const base = {
    ...(typeof record.ok === 'boolean' ? { ok: record.ok } : {}),
    ...(typeof record.action === 'string' ? { action: record.action } : {}),
    ...(typeof record.errorCode === 'string' ? { errorCode: record.errorCode } : {}),
    truncated: true as const,
    bytes: json.length,
    limit: MAX_RESULT_BYTES,
    hint: '结果过大已截断;请用 limit / maxChars 缩小范围,或用 extract 精确取字段。preview 为截断后的前缀。',
  };
  const overhead = JSON.stringify({ ...base, preview: '' }).length;
  let take = MAX_RESULT_BYTES - overhead;
  let out = JSON.stringify({ ...base, preview: json.slice(0, Math.max(0, take)) });
  // Converges in 1–2 passes: cutting N escaped chars removes ≥ N from the output.
  while (out.length > MAX_RESULT_BYTES && take > 0) {
    take -= out.length - MAX_RESULT_BYTES;
    out = JSON.stringify({ ...base, preview: json.slice(0, Math.max(0, take)) });
  }
  return out;
}

/** Build an MCP error response for an MCP-only action (recipe/siteguide/extract). */
function errorResult(action: string, message: string): {
  content: Array<{ type: 'text'; text: string }>;
  isError: true;
} {
  return {
    content: [
      {
        type: 'text',
        text: resultText({ ok: false, action, errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST', message }),
      },
    ],
    isError: true,
  };
}

function browserScreenshotError(
  errorCode:
    | 'BROWSER_SCREENSHOT_INVALID'
    | 'BROWSER_SCREENSHOT_TOO_LARGE'
    | 'BROWSER_SCREENSHOT_COMPRESSION_UNAVAILABLE',
  message: string,
): {
  content: Array<{ type: 'text'; text: string }>;
  isError: true;
} {
  return {
    content: [
      {
        type: 'text',
        text: resultText({ ok: false, action: 'screenshot', errorCode, message }),
      },
    ],
    isError: true,
  };
}

function screenshotMetadata(
  result: BrowserControlResult,
  mimeType: string,
  bytes: number,
  originalBytes: number,
): Record<string, unknown> {
  const rawData = result.data && typeof result.data === 'object' && !Array.isArray(result.data)
    ? result.data as Record<string, unknown>
    : {};
  const boundedString = (key: string, maxChars: number): string | undefined => {
    const value = rawData[key];
    return typeof value === 'string' ? value.slice(0, maxChars) : undefined;
  };
  const boundedCount = (key: string): number | undefined => {
    const value = rawData[key];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Math.floor(value)
      : undefined;
  };
  const annotationCount = Array.isArray(rawData.annotations)
    ? rawData.annotations.length
    : undefined;
  return {
    ok: true,
    action: 'screenshot',
    data: {
      ...(boundedString('targetId', 512) ? { targetId: boundedString('targetId', 512) } : {}),
      ...(boundedString('tabId', 512) ? { tabId: boundedString('tabId', 512) } : {}),
      ...(boundedString('url', 4_096) ? { url: boundedString('url', 4_096) } : {}),
      ...(typeof rawData.labels === 'boolean' ? { labels: rawData.labels } : {}),
      ...(boundedCount('labelsCount') !== undefined
        ? { labelsCount: boundedCount('labelsCount') }
        : {}),
      ...(boundedCount('labelsSkipped') !== undefined
        ? { labelsSkipped: boundedCount('labelsSkipped') }
        : {}),
      ...(annotationCount !== undefined ? { annotationCount } : {}),
      mimeType,
      bytes,
      ...(bytes !== originalBytes ? { originalBytes } : {}),
    },
  };
}

async function screenshotToolResult(
  result: BrowserControlResult,
  deps: BrowserMcpDeps,
) {
  if (!result.ok) {
    return {
      content: [{ type: 'text' as const, text: resultText(result) }],
      isError: true,
    };
  }
  if (!deps.resolveScreenshot) {
    return browserScreenshotError(
      'BROWSER_SCREENSHOT_INVALID',
      '当前 host 无法把浏览器截图解析为模型图片输入。',
    );
  }

  let resolved: ResolvedBrowserScreenshot;
  try {
    resolved = await deps.resolveScreenshot(result);
  } catch (err) {
    // resolver 抛错(路径越界 / Base64 损坏 / MIME 不匹配等)是截图内容校验
    // 失败,不是 runtime 动作失败:映射到稳定的 BROWSER_SCREENSHOT_INVALID,
    // 不能穿透到外层被泛化成 BROWSER_RUNTIME_ACTION_FAILED。原始 error 可能
    // 含文件路径,只进 host 日志,不进模型可见的错误信封。
    deps.logger?.warn('browser screenshot resolve failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return browserScreenshotError(
      'BROWSER_SCREENSHOT_INVALID',
      '浏览器截图内容校验失败，无法作为模型图片输入。',
    );
  }
  const originalBytes = resolved.buffer.byteLength;
  let buffer = resolved.buffer;
  let mimeType: string = resolved.mimeType;

  if (buffer.byteLength > INLINE_IMAGE_TARGET_BYTES) {
    let compressed: Awaited<ReturnType<NonNullable<BrowserMcpDeps['compressInlineImage']>>> = null;
    try {
      compressed = (await deps.compressInlineImage?.(buffer, mimeType, {
        targetBytes: INLINE_IMAGE_TARGET_BYTES,
      })) ?? null;
    } catch (err) {
      // CompressInlineImageFn 契约是永不 throw;真 throw 了按"压缩器不可用"
      // 降级处理,不让异常穿透成 BROWSER_RUNTIME_ACTION_FAILED。
      deps.logger?.warn('browser screenshot compression threw, treating as unavailable', {
        error: err instanceof Error ? err.message : String(err),
      });
      compressed = null;
    }
    // null 是压缩器的契约降级值(sharp 缺失 / 解码失败 / 超时,见
    // CompressInlineImageFn):不是图片本身超标,不能报 TOO_LARGE。截图仍
    // 超过内联预算所以必须 fail-closed,但错误码和文案要说真话。
    if (!compressed) {
      return browserScreenshotError(
        'BROWSER_SCREENSHOT_COMPRESSION_UNAVAILABLE',
        '浏览器截图超过模型内联传输上限，且当前主机图片压缩不可用（压缩器缺失、无法解码或超时），无法安全内联。',
      );
    }
    if (compressed.buffer.byteLength > INLINE_IMAGE_TARGET_BYTES) {
      return browserScreenshotError(
        'BROWSER_SCREENSHOT_TOO_LARGE',
        '浏览器截图压缩后仍超过模型内联传输上限。请缩小窗口后重试。',
      );
    }
    buffer = compressed.buffer;
    mimeType = compressed.mime;
  }

  if (!['image/png', 'image/jpeg', 'image/webp'].includes(mimeType) || buffer.byteLength === 0) {
    return browserScreenshotError(
      'BROWSER_SCREENSHOT_INVALID',
      '浏览器截图没有返回受支持的有效图片。',
    );
  }

  return {
    content: [
      {
        type: 'text' as const,
        text: resultText(screenshotMetadata(result, mimeType, buffer.byteLength, originalBytes)),
      },
      {
        type: 'image' as const,
        data: buffer.toString('base64'),
        mimeType,
      },
    ],
    isError: false,
  };
}

/**
 * Refuse what the active backend cannot do before dispatch. The user's own
 * browser is driven by a fixed-function extension (no scripts, screenshots,
 * network reads, uploads, dialogs or trusted input); the hint tells the model
 * to involve the user rather than switch targets on its own.
 */
const BACKEND_SWITCH_HINT = '当前浏览器后端不支持此操作。请明确告知用户，由用户决定是否在设置中改用 Cindy 专用浏览器；不要自行切换，也不要在 shell 中自行启动 Playwright 或 Chrome 绕过当前浏览器。';
function unsupportedByBackend(args: Record<string, unknown>, deps: BrowserMcpDeps): string | undefined {
  const caps = deps.backendCapabilities?.();
  if (!caps) return undefined;
  const action = args.action as string;
  const kind = (args.request as { kind?: string } | undefined)?.kind;
  const deny = (what: string) => `${what}:${BACKEND_SWITCH_HINT}`;
  if (action === 'screenshot' && caps.screenshot === false) return deny('截图');
  if (action === 'pdf' && caps.pdf === false) return deny('导出 PDF');
  if (action === 'console' && caps.console === false) return deny('读取控制台');
  if (action === 'upload' && caps.upload === false) return deny('上传文件');
  if (action === 'dialog' && caps.dialog === false) return deny('处理原生弹窗');
  if ((action === 'requests' || action === 'responseBody') && caps.network === false) return deny('读取网络请求');
  if (action === 'focus' && caps.focus === false) return deny('切换活动标签页');
  if (action === 'close' && caps.close === false) return deny('关闭标签页');
  if (action === 'act' && kind === 'evaluate' && caps.evaluate === false) return deny('任意页面脚本(evaluate)');
  if (action === 'cdp' && caps.rawProtocol === false) return deny('浏览器调试协议(cdp)');
  if (action === 'act' && (caps.pointer ?? caps.trustedInput) === false && (kind === 'clickCoords' || kind === 'drag' || kind === 'resize')) return deny(`act:${kind}`);
  return undefined;
}

/** Recipes that need scripting (guard / evaluate / wait.fn / adapters) or network capture the backend lacks. */
function recipeUnsupportedByBackend(recipe: Recipe, deps: BrowserMcpDeps): string | undefined {
  const caps = deps.backendCapabilities?.();
  if (!caps) return undefined;
  const steps = recipe.steps as Array<{ action: string; guard?: unknown; fn?: unknown }>;
  const needsScript = (recipe as { adapter?: unknown }).adapter !== undefined
    || steps.some((step) => step.action === 'evaluate' || step.guard !== undefined || (step.action === 'wait' && typeof step.fn === 'string'));
  if (needsScript && caps.evaluate === false) return `配方需要页面脚本能力(guard / evaluate / 适配器):${BACKEND_SWITCH_HINT}`;
  if ((recipe as { adapter?: unknown }).adapter !== undefined && caps.rawProtocol === false) return `配方适配器需要浏览器调试协议:${BACKEND_SWITCH_HINT}`;
  if (steps.some((step) => step.action === 'requests' || step.action === 'responseBody') && caps.network === false) return `配方需要读取网络请求:${BACKEND_SWITCH_HINT}`;
  return undefined;
}

/** Discovery marks, once per listing, why a recipe flagged `runnable:false` would be refused. */
const RECIPE_NOT_RUNNABLE_HINT = `标 runnable:false 的配方需要当前浏览器没有的能力(调试协议、页面脚本或读取网络请求),调用会被拒绝;改用普通浏览器操作完成。${BACKEND_SWITCH_HINT}`;

// Forwards validated MCP args straight to the runtime. `extract` (MCP-only
// sugar) is rewritten in the handler before this is reached, so every `action`
// arriving here is a real BrowserControlAction.
function toRuntimeRequest(args: Record<string, unknown>): BrowserControlRequest {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value !== undefined && !['afterSnapshot', 'intent', 'deferValidation', 'resultId', 'offset', 'steps', 'commands'].includes(key)) out[key] = value;
  }
  return out as unknown as BrowserControlRequest;
}

export function registerBrowserTools(registry: BrowserToolRegistry, deps: BrowserMcpDeps): void {
  const experiences = new BrowserExperienceRecorder();
  const results = new BrowserResultCache();
  const discovered = new Map<string, string>();
  const learningHints = new Set<string>();
  // Suggestions and discovery follow the same gate `recipe` applies before running one.
  const runnable = (recipe: Recipe) => !recipeUnsupportedByBackend(recipe, deps);
  const textResult = (value: Record<string, unknown>, source?: { profile?: string; targetId?: string }, previewSmallSnapshots = true) =>
    resultText(results.digest(value, source, previewSmallSnapshots));
  // Session-local evidence and repair budget: never share successful trials
  // between agents, and never retain caller inputs or page contents here.
  const verifiedDrafts = new Map<string, { site: string; content: string; profile: string }>();
  const failedRecipes = new Set<string>();
  const repairUsed = new Set<string>();
  const runningRecipes = new Set<string>();
  let backendScope = deps.getBackendScope?.();
  function syncBackendScope() {
    const next = deps.getBackendScope?.();
    if (next?.lifecycle !== backendScope?.lifecycle || next?.backend !== backendScope?.backend) {
      experiences.clear();
      discovered.clear();
      learningHints.clear();
      results.clear();
      verifiedDrafts.clear();
      backendScope = next;
    }
    return backendScope;
  }
  const recovery = '先重新观察当前页面；当前任务每个配方最多验证一轮修订。失败后回普通操作。写操作先核实是否已成功，不得自动重放。';
  function draftIssue(recipe: Recipe, site: string | undefined): string | undefined {
    if (recipe.validation) return 'validation 由宿主管理，recipeDraft 不得提供';
    if (!site || !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(site)) return '试跑配方需要 site（完整站点 host）';
    const unsafe = findUnsafeEvaluateInterpolations(recipe);
    if (unsafe.length) return `recipeDraft 插值不安全:${unsafe.join('; ')}`;
    for (const step of recipe.steps) {
      if (['click', 'type', 'select', 'extract', 'evaluate'].includes(step.action) && !step.guard) {
        return '交互和读取步骤必须有 guard:{url,selector?,text?}，先确认页面身份';
      }
      for (const url of [step.guard?.url, step.action === 'navigate' ? step.url : undefined]) {
        if (url !== undefined) {
          try {
            if (!isHttpUrl(url) || new URL(url).hostname !== site.toLowerCase()) return 'guard/navigation URL 必须属于 site';
          } catch { return 'guard/navigation URL 不合法'; }
        }
      }
    }
    const last = recipe.steps.at(-1);
    if (!last?.expect || !last.as || recipe.output !== `{{${last.as}}}`) {
      return '最后一步必须用 expect 验证结果，并用 as/output 返回该结果';
    }
    return undefined;
  }
  const actKind = actKindSchema(deps);
  const elementQuery = elementQuerySchema(deps);
  registry.register({
    name: 'browser',
    // Agents of every backend often write extract's fields/from/multiple next to it instead of inside it.
    normalizeArgs: (raw) => {
      // A wait that names a condition and gives `timeMs` means "until then, at most this long" (seen: 20 s
      // spent standing still before the condition was looked at). `timeMs` alone stays a fixed pause.
      const request = raw.request as Record<string, unknown> | undefined;
      if (raw.action === 'act' && request && typeof request === 'object' && request.kind === 'wait'
        && request.timeMs !== undefined && request.timeoutMs === undefined
        && ['text', 'textGone', 'selector', 'url', 'loadState', 'fn'].some((key) => request[key] !== undefined)) {
        const { timeMs, ...condition } = request;
        return { ...raw, request: { ...condition, timeoutMs: timeMs } };
      }
      if (raw.action !== 'extract' || raw.extract !== undefined || raw.fields === undefined) return raw;
      const { fields, from, multiple, ...rest } = raw;
      return { ...rest, extract: { fields, ...(from !== undefined ? { from } : {}), ...(multiple !== undefined ? { multiple } : {}) } };
    },
    category: 'browser',
    description:
      '浏览器自动化统一入口。通过 action 选择 status/start/tabs/navigate/snapshot/screenshot/act 等操作; ' +
      'status 返回实际浏览器模式; setBackend 仅在用户明确要求时切换并保存全局浏览器模式(内置 rsb-webview / 外置 external / 用户自己的浏览器 user-browser,即「我的浏览器」),会进入任务审批,不要因报错或断连自行切换,也不要在 shell 中自行启动 Playwright/Chrome。' +
      '只要页面上的文字时用 read:{action:"read",url} 或 pages:[…] 打开、等内容出现、返回可见文字后关闭;{action:"read",targetId} 读已打开的页面。' +
      '优先使用 snapshot 返回的 ref 执行 click/type/press,不要猜测 CSS selector。' +
      'act/open/navigate/upload 可带 afterSnapshot:{}，一次返回动作结果和精简快照；可用 selector 限定区域。' +
      '已经确定的连续几步用 action=batch + steps:[…] 一次做完(每步是本工具的一份普通参数,顺序执行,失败即停)。' +
      '注意:直接调用本工具时,wait/evaluate/saveResource 不是顶层 action(会报 INVALID_ARGS),它们只能作为 act 的 request.kind 子操作(配方 steps 里仅 wait/evaluate 是合法 DSL action,saveResource 在配方中同样不可用)。',
    rules: ['browser-workflow'],
    inputShape: {
      action: z.enum(ACTIONS).describe('浏览器操作类型'),
      intent: z.string().max(120).optional().describe('open/navigate/siteguide: 可选操作意图，用于本地匹配配方；不会自动执行'),
      deferValidation: z.boolean().optional().describe('saveRecipe: 仅明确读取步骤的新流程可存候选，下次真实任务校验；交互和任意脚本须当次验证，不为测试重放写操作'),
      steps: z.array(z.record(z.string(), z.unknown())).min(1).max(BATCH_MAX_STEPS).optional().describe(
        'action=batch: 按顺序执行的步骤,每步是本工具的一份普通参数(open/navigate/snapshot/screenshot/act/extract/read/requests/responseBody/tabs/focus/close/dialog/console/cdp)。' +
          '任一步失败即停,返回已完成各步的结果,后面的不执行;执行中浏览器模式被切换也会停。screenshot 步骤最多 3 个。没写 targetId 的步骤沿用 batch 的 targetId,或本次 batch 里 open/navigate 刚得到的标签页。' +
          '例:[{action:"act",request:{kind:"type",ref:"e12",text:"Ada"}},{action:"act",request:{kind:"click",ref:"e20"},afterSnapshot:{}}]',
      ),
      commands: z.array(z.strictObject({
        method: z.string().trim().min(1),
        params: z.record(z.string(), z.unknown()).optional(),
      })).min(1).max(BATCH_MAX_STEPS).optional().describe(
        'action=cdp(需要 targetId): 在该标签页的同一个调试协议会话里顺序执行。辅助命令:{method:"nodes",params:{filter?}} 列出无障碍树 [id] role "name"(含封闭 Shadow DOM);' +
          '{method:"click",params:{node:id}} 真实鼠标点击;{method:"type",params:{node:id,text}};{method:"call",params:{node:id,fn:"function(){ return this.textContent }"}}。' +
          '也可发白名单内的原始命令(DOM.* / Input.* / Page.getFrameTree / Runtime.callFunctionOn 等)。',
      ),
      resultId: z.string().optional().describe('readResult: 大结果返回的 fullResult.id'),
      offset: z.number().int().nonnegative().optional().describe('readResult: 原始 JSON 字符偏移;read: 从正文第几个字符开始(接着上次的 nextOffset 读)'),
      backend: z
        .enum(['external', 'rsb-webview', 'user-browser'])
        .optional()
        .describe('仅 action=setBackend 且用户明确要求切换时使用: 会进入审批并修改全局持久化设置,影响其他任务; 不要自行切换'),
      proxyServer: z.string().optional().describe(
        'action=start 时使用的代理 URL（如 http://host:port）。**不支持带用户名/密码的认证代理**，带 userinfo 会被直接拒绝',
      ),
      proxyAllowedHostnames: z.array(z.string()).min(1).max(32).optional().describe(
        'action=start 且启用代理时允许导航的公网 DNS 名称或 *.example.com 模式；代理模式默认禁止导航',
      ),
      profile: z.string().optional().describe('浏览器 profile 名;省略则使用默认隔离 profile'),
      // Agents often read "my browser" as this field; backend names are accepted and ignored here.
      target: z.enum(['sandbox', 'host', 'node', 'user-browser', 'external', 'rsb-webview']).optional().describe(
        '运行位置(高级,通常省略)。不是浏览器选择:当前浏览器模式看 status.data.backend,切换浏览器用 setBackend',
      ),
      node: z.string().optional(),
      targetUrl: z.string().optional(),
      url: z.string().optional().describe('navigate/open/wait 等操作使用的 URL'),
      pages: z.array(z.string()).min(1).max(READ_MAX_PAGES).optional().describe(
        'action=read: 要读的几个地址(最多 8 个),同时打开,各自读完即关闭',
      ),
      keep: z.boolean().optional().describe('action=read 带 url/pages 时: true 则读完不关标签页,结果里带 targetId,可继续在上面操作'),
      targetId: z.string().optional().describe('tab 引用;优先使用 tabs/open 返回的 suggestedTargetId/tabId/label'),
      label: z.string().optional().describe('tab label'),
      limit: z.number().int().positive().optional(),
      maxChars: z.number().int().nonnegative().optional(),
      mode: z.enum(['efficient']).optional(),
      snapshotFormat: z.enum(['aria', 'ai']).optional(),
      refs: z.enum(['role', 'aria']).optional(),
      interactive: z.boolean().optional(),
      compact: z.boolean().optional(),
      depth: z.number().int().nonnegative().optional(),
      selector: z.string().optional(),
      frame: z.string().optional(),
      afterSnapshot: z.strictObject({
        selector: z.string().trim().min(1).optional(),
        frame: z.string().trim().min(1).optional(),
        interactive: z.boolean().optional(),
        depth: z.number().int().nonnegative().optional(),
        maxChars: z.number().int().min(1).max(20_000).optional(),
        urls: z.boolean().optional(),
      }).optional().describe('动作成功后读取精简快照，正文默认最多 4000 字符；只读失败不改变动作的成功状态，不要重复动作'),
      labels: z.boolean().optional(),
      urls: z.boolean().optional(),
      fullPage: z.boolean().optional(),
      ref: z.string().optional().describe('snapshot 返回的元素 ref'),
      element: z.string().optional(),
      type: z.enum(['png', 'jpeg']).optional(),
      level: z.string().optional(),
      paths: z.array(z.string()).optional(),
      inputRef: z.string().optional(),
      query: elementQuery
        .optional()
        .describe('action=upload 时定位文件输入框；字段语义与 act.request.query 一致'),
      timeoutMs: z.number().int().positive().optional(),
      dialogId: z.string().optional(),
      accept: z.boolean().optional(),
      promptText: z.string().optional(),
      filter: z.string().optional().describe('action=requests 时按 URL 子串过滤已捕获的请求'),
      clear: z.boolean().optional().describe('action=requests 时读取后清空缓冲'),
      extract: ExtractSpecSchema.optional().describe(
        'action=extract: 按字段 schema 从 DOM 提结构化数据(精确字段时比全页 snapshot 省 token)。' +
          'fields 的值:string=**纯 CSS 选择器**(取 textContent),取属性/链接用对象 {selector,attr} 或 {selector,type:"href"}。' +
          '例:{ from:"article.product_pod", multiple:true, fields:{ title:{selector:"h3 a",attr:"title"}, price:".price_color" } }。' +
          '不要把属性拼进选择器(如 "h3 a@title" 非法);不确定结构先用 snapshot 看 DOM。',
      ),
      recipeId: z.string().optional().describe('action=recipe: 要执行的站点配方 id(可先用 siteguide 查可用配方)'),
      inputs: z.record(z.string(), z.unknown()).optional().describe('action=recipe: 配方输入变量'),
      site: z.string().optional().describe('action=siteguide / saveRecipe: 站点 host。siteguide 带 site 返回该站指南;**siteguide 省略 site 则列出全部内置站点+可用配方目录**(用于发现有哪些现成配方)。saveRecipe 写到该站的本地层'),
      recipeDraft: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('action=recipe: 带 site 试跑候选配方；成功后 action=saveRecipe 保存相同 site 和 recipeDraft。需要 guard 页面校验和末步 expect 结果校验。'),
      siteGuideDraft: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('action=saveRecipe: 可选,一并保存的站点指南对象(site/entry/recipes/notes…)'),
      request: z
        .object({
          kind: actKind,
          targetId: z.string().optional(),
          ref: z.string().optional(),
          query: elementQuery
            .optional()
            .describe(
              '语义元素查询，可组合 role/name/text/label/placeholder/testId/css；' +
                '默认要求唯一匹配，多项结果时用 index 明确选择。',
            ),
          doubleClick: z.boolean().optional(),
          button: z.string().optional(),
          modifiers: z.array(z.string()).optional(),
          x: z.number().finite().optional(),
          y: z.number().finite().optional(),
          text: z.string().optional(),
          submit: z.boolean().optional(),
          slowly: z.boolean().optional(),
          key: z.string().optional(),
          delayMs: z.number().int().nonnegative().optional(),
          startRef: z.string().optional(),
          endRef: z.string().optional(),
          values: z.array(z.string()).optional(),
          fields: z.array(z.record(z.string(), z.unknown())).optional(),
          width: z.number().int().positive().optional(),
          height: z.number().int().positive().optional(),
          timeMs: z.number().int().nonnegative().optional(),
          selector: z.string().optional(),
          url: z.string().optional().describe('saveResource 时使用 snapshot(urls:true) 返回的资源 URL'),
          loadState: z.string().optional(),
          textGone: z.string().optional(),
          timeoutMs: z.number().int().positive().optional(),
          fn: z.string().optional(),
        })
        .optional()
        .describe('action=act 时的具体动作请求'),
    },
    // Named so a batch can run each step through this same path (same checks, hints and bounds).
    // `checkOnly` stops right before anything is dispatched: a batch uses it to ask every step the very
    // question the real call would ask, so the two can never disagree about what is a bad step.
    // `readFollows` is set by a batch for a step that has more steps after it.
    handler: async function handle(args, onTarget?: (targetId: string) => void, checkOnly = false, batchStep?: { readFollows: boolean }): Promise<BrowserToolResult> {
      try {
        if (args.target === 'user-browser' || args.target === 'external' || args.target === 'rsb-webview') {
          const { target: _browserName, ...rest } = args;
          args = rest as typeof args;
        }
        if (args.steps !== undefined && args.action !== 'batch') return errorResult(args.action, 'steps 仅用于 action=batch');
        if (args.commands !== undefined && args.action !== 'cdp') return errorResult(args.action, 'commands 仅用于 action=cdp');
        if (args.action === 'batch') {
          if (!args.steps?.length) return errorResult('batch', 'batch requires steps:[{action,...}, ...]');
          if (args.afterSnapshot) return errorResult('batch', 'afterSnapshot 写在需要观察的那一步里,不写在 batch 外层');
          // Validate every step before running any: a typo in step 3 must not leave steps 1-2 done.
          // Each step goes through the real handler up to the point of dispatch (`checkOnly`), so schema,
          // protocol, backend and per-action argument checks are the same predicates the call itself uses.
          const messageOf = (ran: BrowserToolResult): string => {
            const text = ran.content.find((block): block is { type: 'text'; text: string } => block.type === 'text')?.text;
            try { return String((JSON.parse(text ?? '{}') as { message?: unknown }).message ?? text ?? ''); } catch { return text ?? ''; }
          };
          const steps: Array<typeof args> = [];
          // Whether some step before this one can have produced a tab by the time this one runs.
          let hasTarget = args.targetId !== undefined;
          for (const [index, raw] of args.steps.entries()) {
            const action = typeof raw.action === 'string' ? raw.action : '';
            if (!BATCH_ACTIONS.has(action)) {
              return errorResult('batch', `steps[${index}].action="${action}" 不能放进 batch;可用:${[...BATCH_ACTIONS].join(' / ')}。recipe、upload、setBackend 等请单独调用。`);
            }
            const checked = registry.check('browser', {
              ...(args.profile !== undefined && raw.profile === undefined ? { profile: args.profile } : {}),
              // A snapshot inside a batch shares one result with the other steps; keep it bounded.
              ...(action === 'snapshot' && raw.maxChars === undefined ? { maxChars: 6000 } : {}),
              ...raw,
            });
            if (!checked.ok) return errorResult('batch', `steps[${index}] 参数不合法:${checked.issues.join('; ')}。整批未执行。`);
            const stepArgs = checked.data as typeof args;
            const needsTab = stepUsesCurrentTab(stepArgs) && stepArgs.targetId === undefined && stepArgs.request?.targetId === undefined;
            const probe = await handle(needsTab && hasTarget ? { ...stepArgs, targetId: '(batch)' } : stepArgs, undefined, true);
            if (probe.isError) return errorResult('batch', `steps[${index}] ${messageOf(probe)} 整批未执行。`);
            steps.push(stepArgs);
            if (action !== 'tabs') hasTarget = true;
          }
          // Images are returned whole or not at all: refuse up front what could not be returned.
          const screenshots = steps.filter((step) => step.action === 'screenshot').length;
          if (screenshots > BATCH_MAX_IMAGES) {
            return errorResult('batch', `一批最多 ${BATCH_MAX_IMAGES} 个 screenshot 步骤(收到 ${screenshots} 个),多出的图片无法随结果返回。把多出的截图拆到另一次调用。整批未执行。`);
          }
          // One backend for the whole batch: a switch in the middle (the user, or another task) would
          // leave later steps on a different browser with stale tabs and refs, so they do not run.
          const batchScope = syncBackendScope();
          let current = args.targetId;
          const done: unknown[] = [];
          const images: BrowserToolContentBlock[] = [];
          let failed = false;
          for (const [index, step] of steps.entries()) {
            if (syncBackendScope() !== batchScope) {
              done.push({ ok: false, action: 'batch', errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST',
                message: '浏览器后端在批量执行中途被切换,这一步和后面的都没有执行。先 status 确认当前模式并重新观察页面,不要整批重放。' });
              failed = true;
              break;
            }
            const inherits = current !== undefined && step.targetId === undefined && step.request?.targetId === undefined
              && stepUsesCurrentTab(step);
            const ran = await handle(inherits ? { ...step, targetId: current } : step, (targetId) => { current = targetId; }, false, { readFollows: index < steps.length - 1 });
            const text = ran.content.find((block): block is { type: 'text'; text: string } => block.type === 'text')?.text;
            let parsed: unknown = text ?? null;
            try { if (text !== undefined) parsed = JSON.parse(text); } catch { /* Keep the raw text. */ }
            done.push(parsed);
            for (const block of ran.content) if (block.type === 'image') images.push(block);
            if (ran.isError) { failed = true; break; }
          }
          return {
            content: [
              { type: 'text', text: resultText({
                ok: !failed,
                action: 'batch',
                completed: failed ? done.length - 1 : done.length,
                total: steps.length,
                ...(failed ? {
                  failedStep: done.length - 1,
                  hint: '失败的这一步之后都没有执行。前面各步已经生效:先看它们的结果和当前页面,只补做剩下的,不要整批重放。',
                } : {}),
                steps: done,
              }) },
              ...images,
            ],
            isError: failed,
          };
        }
        const scope = syncBackendScope();
        const scopeIsCurrent = () => syncBackendScope() === scope;
        const profile = deps.resolveProfile?.(args.profile);
        if (profile !== undefined) args = { ...args, profile };
        if (args.action === 'readResult') {
          if (!args.resultId) return errorResult(args.action, 'readResult requires resultId');
          const source = results.source(args.resultId);
          if (source && deps.pageReadsRestricted && await deps.pageReadsRestricted(source).catch(() => true)) {
            results.clear();
            return errorResult(args.action, '该页面处于代输入保护期，已清除缓存；请离开敏感页面后重新只读获取');
          }
          scopeIsCurrent(); // A switch during the async restriction check expires originals too.
          const value = results.read(args.resultId, args.offset ?? 0, Math.max(1, Math.min(args.maxChars ?? 12_000, 24_000)));
          return { content: [{ type: 'text', text: resultText(value) }], isError: !value.ok };
        }
        if (args.action === 'recipeHelp') {
          let observations: unknown[] = [];
          if (args.site && deps.experienceStore) {
            try { observations = await deps.experienceStore.list(args.site); } catch { /* Learning is optional. */ }
          }
          return { content: [{ type: 'text', text: resultText({ ok: true, action: 'recipeHelp', rules: recipeAuthorRules, observations }) }] };
        }
        if (args.deferValidation !== undefined && args.action !== 'saveRecipe') return errorResult(args.action, 'deferValidation 仅用于 saveRecipe');
        if (args.afterSnapshot && (!['act', 'open', 'navigate', 'upload', 'cdp'].includes(args.action)
          || (args.action === 'act' && args.request?.kind === 'close'))) {
          return errorResult(args.action, 'afterSnapshot 仅用于 act（不含 close）、open、navigate、upload、cdp');
        }
        // Host configuration is not a vendored browser action. Await the same
        // lifecycle transition as Settings before issuing any new page actions.
        if (args.action === 'setBackend') {
          if (!args.backend) {
            return errorResult(args.action, 'setBackend requires backend: external、rsb-webview 或 user-browser');
          }
          if (!deps.setBackend) return errorResult(args.action, '当前宿主不支持切换浏览器模式');
          const backend = await deps.setBackend(args.backend);
          experiences.clear();
          discovered.clear();
          results.clear();
          const ok = backend === args.backend;
          return {
            content: [{
              type: 'text',
              text: resultText({
                ok,
                action: args.action,
                data: { backend, scope: 'global', ...(ok ? { persisted: true } : {}) },
                ...(ok && registry.rulesBackend && registry.rulesBackend !== 'all' && registry.rulesBackend !== backend
                  ? { rulesHint: `之前读取的规则是按 ${registry.rulesBackend} 给出的:重新 list_tools({category:"browser"}) 读取 ${backend} 模式的规则。` }
                  : {}),
                ...(!ok ? { message: '浏览器模式已发生变化,请重新查询 status' } : {}),
              }),
            }],
            isError: !ok,
          };
        }
        if (args.backend !== undefined) {
          return errorResult(args.action, 'backend 仅用于 setBackend; 请先切换模式,再操作页面');
        }
        const unsupported = unsupportedByBackend(args, deps);
        if (unsupported) return errorResult(args.action, unsupported);
        if (args.proxyServer !== undefined || args.proxyAllowedHostnames !== undefined) {
          if (args.action !== 'start') {
            return errorResult(
              args.action,
              'proxyServer 与 proxyAllowedHostnames 仅可用于 action=start；其他操作请省略这些字段',
            );
          }
          try {
            parseBrowserProxyServer(args.proxyServer, args.proxyAllowedHostnames);
          } catch (err) {
            return errorResult(
              args.action,
              err instanceof Error ? err.message : 'proxyServer 不合法',
            );
          }
        }
        let onRecipeDispatch: (() => void) | undefined;
        const runtime = getRuntime(deps, () => onRecipeDispatch?.(), scopeIsCurrent);
        // Block non-web schemes at the boundary: navigate/open to file:// /
        // chrome:// / data: would let the agent reach local files or browser
        // internals. Only the scheme is constrained — localhost/private HTTP
        // hosts stay reachable by design (see browser.ts SSRF note).
        //
        // `responseBody` is intentionally NOT guarded here: its `url` is a
        // request-URL *match pattern* (substring / wildcard like `api/quotes`
        // or `*​/api/*`), not a navigable URL, so requiring it to parse as
        // http(s) would break ad-hoc body reads. It only reads already-captured
        // responses, so it is not a navigation/file-read vector.
        if (args.action === 'navigate' || args.action === 'open') {
          const u =
            typeof args.url === 'string'
              ? args.url
              : args.action === 'open' && typeof args.targetUrl === 'string'
                ? args.targetUrl
                : undefined;
          if (typeof u === 'string' && !isHttpUrl(u)) {
            return errorResult(
              args.action,
              `url 必须是 http(s);不支持 file:// / chrome:// / data: 等协议(收到 "${u}")`,
            );
          }
        }
        if (
          args.action === 'act'
          && args.request?.kind === 'saveResource'
          && deps.supportsResourceDownloads?.() === false
        ) {
          return errorResult(
            args.action,
            '当前浏览器后端不支持 saveResource，请使用内嵌浏览器后端',
          );
        }
        if (
          args.action === 'act'
          && args.request?.kind === 'saveResource'
          && (
            typeof args.request.url !== 'string'
            || !isPublicHttpResourceUrl(args.request.url)
          )
        ) {
          return errorResult(
            args.action,
            'saveResource.url 必须是 snapshot(urls:true) 返回的 http(s) 资源地址',
          );
        }

        // recipe: run a declarative per-site flow (composition over primitives).
        // Merged L1 (bundled) + L2 (user); user version shadows builtin by id.
        if (args.action === 'recipe') {
          experiences.clear(args.targetId ? JSON.stringify([args.profile ?? '', args.targetId]) : undefined);
          let entry: MergedRecipe | undefined;
          const candidate = args.recipeDraft !== undefined;
          if (candidate) {
            const parsed = RecipeSchema.safeParse(args.recipeDraft);
            if (!parsed.success) return errorResult('recipe', `recipeDraft 不合法:${parsed.error.message}`);
            if (args.recipeId && args.recipeId !== parsed.data.id) return errorResult('recipe', 'recipeId 必须与 recipeDraft.id 一致');
            const issue = draftIssue(parsed.data, args.site);
            if (issue) return errorResult('recipe', issue);
            entry = { recipe: parsed.data, provenance: 'user' };
          } else {
            if (!args.recipeId) return errorResult('recipe', 'recipe requires recipeId 或 recipeDraft + site');
            entry = (await recipeRegistry(deps)).get(args.recipeId);
          }
          if (!entry) return errorResult('recipe', `unknown recipe: ${args.recipeId}`);
          const recipeUnsupported = recipeUnsupportedByBackend(entry.recipe, deps);
          if (recipeUnsupported) return errorResult('recipe', recipeUnsupported);
          if (entry.recipe.validation?.state === 'candidate') {
            const { validation, ...draft } = entry.recipe;
            const issue = draftIssue(draft, validation.site) ?? deferredRecipeIssue(draft);
            if (issue) return errorResult('recipe', issue);
          }
          const id = entry.recipe.id;
          const persisted = candidate ? (await recipeRegistry(deps)).get(id)?.recipe : entry.recipe;
          const verifyingDraft = candidate || entry.recipe.validation?.state === 'candidate';
          if (persisted?.validation?.profile !== undefined && persisted.validation.profile !== (args.profile ?? '')) {
            return errorResult('recipe', '配方属于另一浏览器 profile；请显式使用原 profile，或为当前身份重新整理配方');
          }
          if (runningRecipes.has(id)) return errorResult('recipe', '该配方正在执行，请勿并发重放');
          if (candidate && persisted?.validation && persisted.validation.site !== args.site) {
            return errorResult('recipe', '已有配方的修订必须保存在原站点，请保持相同 site');
          }
          const suspended = failedRecipes.has(id) || persisted?.validation?.state === 'suspended';
          if (!candidate && suspended) return errorResult('recipe', `配方已暂停复用。${recovery}`);
          if (candidate && repairUsed.has(id)) return errorResult('recipe', `本任务的修复验证次数已用完。${recovery}`);
          verifiedDrafts.delete(id);
          // Thread the caller's tab/profile routing into every recipe step:
          // step requests from stepToRequest carry no profile/targetId, so
          // without this each navigate/extract would fall back to the runtime's
          // default profile + last-selected tab — operating a different tab than
          // the agent explicitly selected.
          //
          // A `navigate` that swaps the Chromium target returns a replacement
          // `targetId` (the runtime resolves it post-navigation). We adopt that
          // returned id for later steps so extract/act run on the live tab — both
          // when the caller pinned a tab (the original id would go stale) AND when
          // no tab was pinned (otherwise later steps fall back to "last-selected",
          // which is ambiguous with multiple tabs open). Once a navigate hands back
          // a target, the whole recipe stays pinned to it.
          let activeTargetId = args.targetId;
          let lastCallDispatched = false;
          onRecipeDispatch = () => {
            lastCallDispatched = true;
            if (candidate && suspended) repairUsed.add(id);
          };
          runningRecipes.add(id);
          const runResult = await runRecipe(entry.recipe, args.inputs as Record<string, unknown> | undefined, {
            targetId: args.targetId,
            recipeSecrets: deps.recipeSecrets,
            recipeFiles: deps.recipeFiles,
            call: async (req) => {
              lastCallDispatched = false;
              const res = await runtime.call({
                ...req,
                ...(args.profile ? { profile: args.profile } : {}),
                ...((req.targetId ?? activeTargetId) ? { targetId: req.targetId ?? activeTargetId } : {}),
              });
              const next = (res.data as { targetId?: unknown; tabId?: unknown } | undefined)?.targetId
                ?? (res.data as { tabId?: unknown } | undefined)?.tabId;
              if (typeof next === 'string' && next) activeTargetId = next;
              return res;
            },
            logger: deps.logger,
          }).finally(() => runningRecipes.delete(id));
          let maintenanceMessage: string | undefined;
          const contextCurrent = scopeIsCurrent();
          if (runResult.ok && !contextCurrent) {
            maintenanceMessage = '本次执行成功，但浏览器后端已切换；未保留试跑凭证或更新配方状态，不要重放动作。';
          } else if (runResult.ok && verifyingDraft) {
            // Reuse explicit saveRecipe after validation. Successful execution
            // must not write an old snapshot over another task's newer revision.
            const { validation, ...draft } = entry.recipe;
            verifiedDrafts.set(id, { site: args.site ?? validation!.site, content: JSON.stringify(draft), profile: args.profile ?? '' });
          } else if (contextCurrent && !runResult.ok && lastCallDispatched && runResult.failureKind !== 'input' && runResult.failedStep !== undefined) {
            // A failed draft is not evidence that the saved active version is
            // stale. Keep its state, while limiting new/previously failed drafts.
            if (!candidate || !persisted || suspended) failedRecipes.add(id);
            // Unenabled candidates only pause this task. Preserve the existing
            // disk suspension of active/legacy recipes, never write a candidate
            // snapshot back after either success or failure.
            if (!verifyingDraft && persisted && deps.saveUserRecipe) {
              try {
                // Bundled recipes predate validation metadata; their guide
                // supplies the owning site. Never guess from a host substring.
                // A recipe listed under several guides for discovery keeps its
                // first `match` host as the single persistence owner.
                let sites = persisted.validation ? [persisted.validation.site] :
                  [...siteGuideRegistryFrom(await resolveUserLayer(deps)).values()]
                    .filter((g) => g.guide.recipes?.includes(id)).map((g) => g.guide.site);
                const owner = persisted.match?.[0];
                if (sites.length > 1 && owner && sites.includes(owner)) sites = [owner];
                if (sites.length === 1) {
                  const saved = await deps.saveUserRecipe({ site: sites[0],
                    recipe: { ...persisted, validation: { ...persisted.validation, site: sites[0], state: 'suspended' } } });
                  if (!saved.ok) maintenanceMessage = '本任务已暂停；跨任务停用保存失败，请勿复用旧配方。';
                  recipeCache = null;
                } else maintenanceMessage = '本任务已暂停；无法确定配方所属站点，未保存跨任务停用状态。';
              } catch { maintenanceMessage = '本任务已暂停；跨任务停用保存失败，请勿复用旧配方。'; }
            }
          }
          return {
            content: [
              { type: 'text', text: (scopeIsCurrent() ? textResult : resultText)({ action: 'recipe', provenance: entry.provenance, ...runResult,
                ...(maintenanceMessage ? { maintenanceMessage } : {}),
                ...(runResult.ok && lintBrowserOutput(runResult.output).length ? { advisory: lintBrowserOutput(runResult.output) } : {}),
                ...(!runResult.ok ? { recovery, maintenanceMessage } : verifyingDraft ? { verified: contextCurrent } : {}) }, { profile: args.profile, targetId: activeTargetId }) },
            ],
            isError: !runResult.ok,
          };
        }

        // siteguide: return compact, on-demand site knowledge (entry URLs / key
        // pages / available recipes). Named to avoid colliding with a website's
        // own /sitemap.xml. Kept out of the always-present rules so the
        // prompt-cache prefix stays small. `provenance` tells the agent whether
        // this is the shipped builtin or the user's own optimized version.
        if (args.action === 'siteguide') {
          // Read the L2 user layer ONCE (one disk scan), then build both the
          // siteguide and recipe registries from it — siteguide needs the recipe
          // registry too (to expose each recipe's input schema for discovery, so
          // the agent passes required inputs first-try instead of failing into
          // "missing required input").
          let registry: Map<string, MergedSiteGuide>;
          let recipeReg: Map<string, MergedRecipe>;
          try {
            const user = await resolveUserLayer(deps);
            registry = siteGuideRegistryFrom(user);
            recipeReg = recipeRegistryFrom(user);
          } catch (err) {
            return errorResult('siteguide', `siteguide registry error: ${err instanceof Error ? err.message : String(err)}`);
          }
          if (args.site && args.intent) {
            return { content: [{ type: 'text', text: resultText({ ok: true, action: 'siteguide',
              site: args.site, recipes: suggestRecipes(recipeReg, args.site.toLowerCase(), args.intent, args.profile, undefined, runnable) }) }] };
          }
          let blockedCount = 0;
          const recipeInputsOf = (ids: string[] | undefined, compact = false) =>
            (ids ?? []).map((id) => {
              const r = recipeReg.get(id);
              const spec = r?.recipe.inputs ?? {};
              // Listed for discovery, but marked: the current browser would refuse to run it.
              const blocked = !!r && !runnable(r.recipe);
              if (blocked) blockedCount++;
              if (compact && id.startsWith('opencli:')) return {
                id, access: r?.recipe.access,
                ...(r?.recipe.validation ? { state: r.recipe.validation.state } : {}),
                ...(blocked ? { runnable: false } : {}),
              };
              return {
                id,
                ...(blocked ? { runnable: false } : {}),
                // Surface the author's description at discovery time — it carries
                // input constraints (e.g. "id must be passed as a string") that the
                // bare input-name list cannot express.
                description: r?.recipe.description,
                ...(r?.recipe.validation ? { state: r.recipe.validation.state } : {}),
                ...(r?.recipe.access ? { access: r.recipe.access } : {}),
                ...(r?.recipe.adapter ? { parameters: spec } : {}),
                inputs: Object.keys(spec),
                required: Object.entries(spec)
                  .filter(([, v]) => v?.required)
                  .map(([k]) => k),
              };
            });

          // Discovery: `siteguide` with no `site` lists the whole built-in
          // catalog (site → recipes with their input schema + auth) so the agent
          // knows which sites have recipes AND what to pass, WITHOUT guessing a
          // host or discovering inputs via trial-and-error. Compact by design.
          if (!args.site) {
            const sites = [...registry.values()]
              .map((e) => ({
                site: e.guide.site,
                provenance: e.provenance,
                auth: e.guide.auth,
                recipes: recipeInputsOf(e.guide.recipes, true),
              }))
              .sort((a, b) => a.site.localeCompare(b.site));
            // Also surface recipes that exist in the registry but aren't listed by
            // ANY site guide — e.g. an agent saved one via `saveRecipe` without a
            // guide. Without this they'd be undiscoverable (the agent would have to
            // remember the exact recipeId). `match` hints which host(s) they apply
            // to. Run them the same way: `recipe` with the listed id.
            const guided = new Set([...registry.values()].flatMap((e) => e.guide.recipes ?? []));
            const recipesWithoutGuide = recipeInputsOf([...recipeReg.keys()].filter((id) => !guided.has(id)))
              .map((r) => {
                const e = recipeReg.get(r.id);
                return { ...r, provenance: e?.provenance, match: e?.recipe.match ?? [] };
              })
              .sort((a, b) => a.id.localeCompare(b.id));
            return {
              content: [
                {
                  type: 'text',
                  text: resultText({
                    ok: true,
                    action: 'siteguide',
                    siteCount: sites.length,
                    recipeCount: recipeReg.size,
                    hint: '按 site 查询完整参数、默认值及 read/write 分类。',
                    ...(blockedCount ? { runnableHint: RECIPE_NOT_RUNNABLE_HINT } : {}),
                    sites,
                    ...(recipesWithoutGuide.length ? { recipesWithoutGuide } : {}),
                  }),
                },
              ],
              isError: false,
            };
          }
          const entry = registry.get(args.site) ?? [...registry.values()].find(value =>
            Array.isArray(value.guide.aliases) && value.guide.aliases.includes(args.site));
          if (!entry) {
            return errorResult('siteguide', `no siteguide for "${args.site}" (available: ${[...registry.keys()].join(', ') || 'none'})`);
          }
          const recipes = recipeInputsOf(entry.guide.recipes);
          return {
            content: [
              {
                type: 'text',
                text: resultText({
                  ok: true,
                  action: 'siteguide',
                  provenance: entry.provenance,
                  data: entry.guide,
                  ...(blockedCount ? { runnableHint: RECIPE_NOT_RUNNABLE_HINT } : {}),
                  recipes,
                }),
              },
            ],
            isError: false,
          };
        }

        // saveRecipe: self-grow — persist an authored recipe into the L2 user
        // layer. The draft is schema-validated here (rule 9: code-enforced format,
        // teach-via-error) before the host writes it; on success the merged
        // registry cache is invalidated so the new recipe is immediately live.
        if (args.action === 'saveRecipe') {
          if (!deps.saveUserRecipe) return errorResult('saveRecipe', 'saveRecipe 在当前 host 不可用');
          if (!args.site) return errorResult('saveRecipe', 'saveRecipe requires `site`(站点 host)');
          if (!args.recipeDraft) return errorResult('saveRecipe', 'saveRecipe requires `recipeDraft`');
          const parsed = RecipeSchema.safeParse(args.recipeDraft);
          if (!parsed.success) {
            return errorResult(
              'saveRecipe',
              `recipeDraft 不合法:${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
            );
          }
          // Code-enforce interpolation safety (rule 9): a bare `{{var}}` inside an
          // `evaluate` step's JS source can break out of the string literal — reject
          // with a teach-via-error message instead of relying on recipe-author prompt.
          const unsafeInterp = findUnsafeEvaluateInterpolations(parsed.data);
          if (unsafeInterp.length > 0) {
            return errorResult('saveRecipe', `recipeDraft 插值不安全:${unsafeInterp.join('; ')}`);
          }
          let guide;
          if (args.siteGuideDraft) {
            const g = SiteGuideSchema.safeParse(args.siteGuideDraft);
            if (!g.success) {
              return errorResult(
                'saveRecipe',
                `siteGuideDraft 不合法:${g.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
              );
            }
            guide = g.data;
            // The guide is WRITTEN under `args.site`'s folder but the loader
            // INDEXES it by its embedded `site` field. A mismatch would shadow
            // another site's guide and couldn't be reset by deleting the folder.
            // Code-enforce that they agree (rule 9).
            if (guide.site !== args.site) {
              return errorResult(
                'saveRecipe',
                `siteGuideDraft.site ("${guide.site}") 必须与 site ("${args.site}") 一致`,
              );
            }
          }
          const issue = draftIssue(parsed.data, args.site);
          if (issue) return errorResult('saveRecipe', issue);
          const verified = verifiedDrafts.get(parsed.data.id);
          if (args.deferValidation) {
            const deferredIssue = deferredRecipeIssue(parsed.data);
            if (deferredIssue) return errorResult('saveRecipe', deferredIssue);
            if ((await recipeRegistry(deps)).has(parsed.data.id)) return errorResult('saveRecipe', '已有配方必须先验证修订，不能被未验证候选覆盖');
          } else if (!verified || verified.site !== args.site || verified.content !== JSON.stringify(parsed.data) || verified.profile !== (args.profile ?? '')) {
            return errorResult('saveRecipe', '请先用 action=recipe、site、相同 recipeDraft 试跑并通过校验；不能保存未验证或已改动的配方');
          }
          if (!scopeIsCurrent()) return errorResult('saveRecipe', '浏览器后端已切换，请重新核对配方适用范围后保存');
          const saved = await deps.saveUserRecipe({ site: args.site,
            recipe: { ...parsed.data, validation: { site: args.site, state: args.deferValidation ? 'candidate' : 'active', profile: args.profile ?? '' } }, siteGuide: guide });
          if (saved.ok) {
            verifiedDrafts.delete(parsed.data.id);
            failedRecipes.delete(parsed.data.id);
            // invalidate so this session sees it now (cross-session is covered by
            // the content-derived version check in the registry).
            recipeCache = null;
            siteGuideCache = null;
          }
          return {
            content: [
              { type: 'text', text: resultText({ ok: saved.ok, action: 'saveRecipe', state: args.deferValidation ? 'candidate' : 'active', path: saved.path, message: saved.message }) },
            ],
            isError: !saved.ok,
          };
        }

        // Everything that can be refused without touching the page is refused here, for the real call and for
        // a batch's pre-check alike.
        if (args.action === 'extract') {
          if (!args.extract) {
            return errorResult('extract', 'extract requires an `extract` spec ({ from?, multiple?, fields, limit? })');
          }
          // Teach-via-error (upstream idiom): the observed model mistake is
          // putting an attribute in the selector ("h3 a@title"). Catch it before
          // running and show the correct field shape instead of failing in-page.
          const attrMistake = collectSelectors(args.extract as ExtractSpec).find((s) => s.includes('@'));
          if (attrMistake) {
            return errorResult('extract', `选择器 "${attrMistake}" 含 "@"。${EXTRACT_FIELD_HINT}`);
          }
          // Reject frame-scoped extract instead of silently ignoring it: extract
          // compiles to act:evaluate, and the vendored /act route has no frame
          // handling, so a `frame` would run against the main document and
          // return wrong/empty data with no signal. (snapshot DOES support
          // `frame`; use it to locate, then extract on the main document.)
          if (args.frame) {
            return errorResult(
              'extract',
              'extract 暂不支持 frame(frame-scoped extraction);底层 evaluate 不接受 frame。请在主文档上 extract,或先用 snapshot 的 frame 参数定位再抓。',
            );
          }
        } else if (args.action === 'cdp') {
          if (!args.commands?.length) return errorResult('cdp', 'cdp requires commands:[{method, params?}, ...]');
          if (!args.targetId) return errorResult('cdp', 'cdp requires targetId(tabs / open 返回的标签页)');
          const issue = cdpCommandIssue(args.commands);
          if (issue) return errorResult('cdp', issue);
        }
        if (args.action === 'read') {
          if (args.url !== undefined && args.pages !== undefined) return errorResult('read', 'read 的 url 和 pages 只能给一个');
          const addresses = args.pages ?? (args.url !== undefined ? [args.url] : []);
          if (!addresses.length && !args.targetId) return errorResult('read', 'read requires url、pages(要读的地址)或 targetId(已打开的标签页)');
          const bad = addresses.find((address) => !isHttpUrl(address));
          if (bad !== undefined) return errorResult('read', `url 必须是 http(s);不支持 file:// / chrome:// / data: 等协议(收到 "${bad}")`);
          if (!addresses.length && (args.keep !== undefined || args.label !== undefined)) return errorResult('read', 'keep / label 只在 read 带 url 或 pages 时有意义');
          if (args.label !== undefined && addresses.length > 1) return errorResult('read', 'label 只能配一个 url;多个地址用返回的 targetId');
          // Like extract: a frame would silently read the main document and report success.
          if (args.frame) return errorResult('read', 'read 暂不支持 frame:它读的是主文档的文字。要看嵌入页面里的内容,先用 snapshot 的 frame 参数。');
        } else if (args.pages !== undefined || args.keep !== undefined) {
          return errorResult(args.action, 'pages / keep 仅用于 action=read');
        }
        if (checkOnly) return { content: [{ type: 'text', text: resultText({ ok: true, action: args.action, checked: true }) }] };

        if (args.action === 'read') {
          const spec: PageTextSpec = {
            ...(args.selector ? { selector: args.selector } : {}),
            offset: args.offset ?? 0,
            maxChars: Math.max(1, Math.min(args.maxChars || READ_DEFAULT_CHARS, READ_MAX_CHARS)),
          };
          const addresses = args.pages ?? (args.url !== undefined ? [args.url] : []);
          type ReadPage = Record<string, unknown> & { ok: boolean };
          const readTab = async (targetId: string | undefined, opened: boolean, kept: boolean): Promise<ReadPage> => {
            await waitForPageContent(runtime, args.profile, targetId, opened);
            let read = await readPageText(runtime, args.profile, targetId, spec, args.timeoutMs);
            if (read.state === 'unsupported') {
              // No page scripts on this backend: its declarative extract returns textContent, which also
              // carries what the page hides. Still the page's text, cut the same way.
              const extract: ExtractSpec = { fields: { text: spec.selector ?? 'body' } };
              const fallback = await runtime.call({
                action: 'act', profile: args.profile, targetId,
                request: { kind: 'evaluate', fn: buildExtractFnSource(extract), domRead: { kind: 'extract', extract }, ...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}) },
              } as BrowserControlRequest).catch((err: unknown) => ({ ok: false, message: err instanceof Error ? err.message : String(err) }) as BrowserControlResult);
              const data = fallback.data as { url?: unknown; truncated?: unknown; result?: { ok?: boolean; records?: Array<{ text?: unknown }> } } | undefined;
              const raw = data?.result?.records?.[0]?.text;
              if (!fallback.ok || data?.result?.ok === false) {
                read = { state: 'failed', message: fallback.message ?? 'the page could not be read' };
              } else {
                const text = typeof raw === 'string' ? raw.replace(/[ \t\u00a0]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim() : '';
                read = { state: 'ok', page: { ok: true, url: typeof data?.url === 'string' ? data.url : '', title: '', readyState: 'complete',
                  found: typeof raw === 'string', length: text.length, ...(data?.truncated === true ? { capped: true } : {}),
                  text: text.slice(spec.offset ?? 0, (spec.offset ?? 0) + (spec.maxChars ?? READ_DEFAULT_CHARS)) } };
              }
            }
            // A selector that matches nothing is a guess about the page: answer with the page instead of
            // an empty read that costs another round.
            let unmatched = false;
            if (read.state === 'ok' && read.page.ok && !read.page.found && spec.selector) {
              unmatched = true;
              const whole = await readPageText(runtime, args.profile, targetId, { offset: spec.offset, maxChars: spec.maxChars }, args.timeoutMs);
              if (whole.state === 'ok') read = whole;
            }
            if (read.state !== 'ok') return { ok: false, message: read.state === 'failed' ? read.message : 'the page could not be read' };
            const page = read.page;
            if (!page.ok) return { ok: false, url: page.url, message: page.error ?? 'the page could not be read' };
            const end = (spec.offset ?? 0) + page.text.length;
            const loginWall = kept ? await detectLoginWall(runtime, args.profile, targetId) : null;
            return {
              ok: true,
              url: page.url,
              ...(page.title ? { title: page.title } : {}),
              ...(loginWall ? { loginWall } : {}),
              text: page.text,
              chars: page.length,
              // `capped`: the backend could only fetch a prefix and has nothing past it, so no nextOffset.
              ...(end < page.length ? { truncated: true, nextOffset: end } : page.capped ? { truncated: true } : {}),
              ...(unmatched || page.capped || page.length === 0
                ? { hint: [
                  unmatched ? `selector "${spec.selector}" 没有匹配到元素,这是整页的文字。` : '',
                  page.capped ? `这个浏览器在页面禁止脚本时只能读到开头约 ${page.length} 个字符,后面的读不到,chars 也不是整页长度;要读页面的其它部分,请用 selector 指向具体区域。` : '',
                  !unmatched && !page.capped && page.length === 0 ? '页面没有可见文字(可能是图片、画布或仍在加载):需要看画面用 screenshot,需要结构用 snapshot。' : '',
                ].filter(Boolean).join(' ') } : {}),
            };
          };
          const out: ReadPage[] = [];
          if (!addresses.length) {
            out.push({ targetId: args.targetId, ...await readTab(args.targetId, false, true) });
            if (args.targetId) onTarget?.(args.targetId);
          } else {
            // Open every tab first so the pages load side by side; the whole read then costs about as long
            // as the slowest one, not their sum.
            const opened: Array<{ url: string; targetId?: string; message?: string }> = [];
            for (const address of addresses) {
              const tab = await runtime.call({ action: 'open', profile: args.profile, url: address, ...(args.label ? { label: args.label } : {}) })
                .catch((err: unknown) => ({ ok: false, message: err instanceof Error ? err.message : String(err) }) as BrowserControlResult);
              const targetId = tab.ok ? readTargetId(tab) : undefined;
              opened.push(targetId ? { url: address, targetId } : { url: address, message: tab.message ?? 'the page could not be opened' });
            }
            try {
              // Each tab is waited for and read on its own; none of them holds up another.
              out.push(...await Promise.all(opened.map(async (tab): Promise<ReadPage> => {
                if (!tab.targetId) return { ok: false, requested: tab.url, message: tab.message };
                const page = await readTab(tab.targetId, true, args.keep === true)
                  .catch((err: unknown): ReadPage => ({ ok: false, message: err instanceof Error ? err.message : String(err) }));
                return { requested: tab.url, ...(args.keep ? { targetId: tab.targetId, ...(args.label ? { label: args.label } : {}) } : {}), ...page };
              })));
            } finally {
              if (args.keep) {
                const last = opened.findLast((tab) => tab.targetId)?.targetId;
                if (last) onTarget?.(last);
              } else {
                for (const tab of opened) {
                  if (tab.targetId) await runtime.call({ action: 'close', profile: args.profile, targetId: tab.targetId }).catch(() => undefined);
                }
              }
            }
          }
          for (const page of out) if (page.requested === page.url) delete page.requested;
          const first = out[0];
          if (!addresses.length && args.targetId && !args.selector && args.offset === undefined && args.maxChars === undefined &&
              first?.ok && typeof first.text === 'string' && first.text.length > 4096) {
            const source = { profile: args.profile, targetId: args.targetId };
            const restricted = await deps.pageReadsRestricted?.(source).catch(() => true);
            if (!restricted && scopeIsCurrent() && !batchStep) out[0] = { ...first, ...results.previewRead(first, source) };
          }
          const failed = out.filter((page) => !page.ok).length;
          const ok = failed < out.length;
          return {
            content: [{ type: 'text', text: resultText({ ok, action: 'read', ...(failed && ok ? { failed } : {}), pages: out,
              ...(!ok && out.length === 1 && typeof out[0]!.message === 'string' ? { message: out[0]!.message } : {}) }) }],
            isError: !ok,
          };
        }

        let result;
        if (args.action === 'extract') {
          // Supply the fixed read spec for the runtime's isolated DOM reader,
          // plus the generated fn for backends using the legacy evaluate path.
          const spec = args.extract as ExtractSpec;
          result = await runtime.call({
            action: 'act',
            profile: args.profile,
            targetId: args.targetId,
            request: {
              kind: 'evaluate',
              fn: buildExtractFnSource(spec),
              domRead: { kind: 'extract', extract: spec },
              ...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}),
            },
          } as BrowserControlRequest);
        } else if (args.action === 'cdp') {
          // Same guarded runtime as every other action: paused on a page where the owner just typed a secret.
          const ran = await runCdpCommands(runtime, { profile: args.profile, targetId: args.targetId! }, args.commands!, {
            ...(typeof args.maxChars === 'number' && args.maxChars > 0 ? { maxChars: args.maxChars } : {}),
          });
          result = {
            ok: ran.ok,
            action: 'cdp',
            data: { targetId: ran.targetId, results: ran.results },
            ...(ran.ok ? {} : {
              errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
              message: ran.message ?? '有命令失败,后面的没有执行。已执行的命令可能已经改变页面:先观察再决定,不要整批重放。',
            }),
          } as unknown as BrowserControlResult;
        } else {
          result = await runtime.call(toRuntimeRequest(args));
        }
        if (args.action === 'screenshot') {
          return await screenshotToolResult(result, deps);
        }
        // Every backend: an explicit maxChars bounds the whole snapshot (some runtime snapshots exceed it).
        if (args.action === 'snapshot' && result.ok && typeof args.maxChars === 'number') {
          result = limitAfterSnapshot(result, args.maxChars);
        }
        // Every backend: a new page on a site that already has open tabs is usually a detour — those tabs are
        // often already signed in to the right account and place. Point them out (best effort, never fails open).
        // The user's own tabs (My browser) are not taken over: their address carries the account and place.
        if (args.action === 'open' && result.ok) {
          const sameSiteTabs = await listSameSiteTabs(runtime, args.profile, result).catch(() => []);
          if (sameSiteTabs.length) {
            result = {
              ...result,
              sameSiteTabs,
              sameSiteHint: sameSiteTabs.some((tab) => tab.owner === 'user')
                ? '这个网站已有打开的页面。owner:"user" 是用户自己的页签:不要在上面点击、输入或跳转;需要它的账号或位置时,把它的 url 传给刚打开的这一页 navigate。owner:"cindy" 的页面可以直接继续,新开的页面不需要时可以 close。'
                : '这个网站已有打开的页面(往往已在正确的账号和位置):优先在它们上面继续,不要从入口重新找;新开的页面不需要时可以 close。',
            } as typeof result;
          }
        }
        // Every backend: whatever reads the page next in this same call (the snapshot asked for below, or the
        // next step of a batch) must not find a page that has not shown anything yet.
        if ((args.action === 'open' || args.action === 'navigate') && result.ok && (args.afterSnapshot || batchStep?.readFollows)) {
          await waitForPageContent(runtime, args.profile, readTargetId(result) ?? args.targetId, args.action === 'open');
        }
        if (args.action === 'snapshot' && result.ok) {
          const loginWall = await detectLoginWall(runtime, args.profile, readTargetId(result) ?? args.targetId);
          // First key, so it survives truncation of a large snapshot.
          if (loginWall) result = { loginWall, ...result } as typeof result;
        }
        if (args.afterSnapshot && result.ok) {
          // Keep observation separate: a successful upload/click must never be
          // reported as failed (and replayed) because its follow-up read failed.
          const snapshotOptions = args.afterSnapshot;
          const targetId = readTargetId(result) ?? args.request?.targetId ?? args.targetId;
          let afterSnapshot: BrowserControlResult;
          try {
            afterSnapshot = await runtime.call({
              action: 'snapshot',
              profile: args.profile,
              targetId,
              snapshotFormat: 'ai',
              refs: snapshotOptions.selector || snapshotOptions.frame ? 'role' : 'aria',
              compact: true,
              maxChars: 4000,
              ...snapshotOptions,
            });
            if (afterSnapshot.ok) {
              const loginWall = await detectLoginWall(runtime, args.profile, readTargetId(afterSnapshot) ?? targetId);
              if (loginWall) afterSnapshot = { loginWall, ...afterSnapshot } as typeof afterSnapshot;
              afterSnapshot = limitAfterSnapshot(afterSnapshot, snapshotOptions.maxChars ?? 4000);
            }
          } catch (err) {
            afterSnapshot = {
              ok: false,
              action: 'snapshot',
              errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
              message: err instanceof Error ? err.message : String(err),
            };
          }
          result = { ...result, afterSnapshot } as typeof result;
        }
        // For extract, the runtime call may succeed (evaluate ran) while the
        // in-page extract reports ok:false (invalid selector); surface that as an
        // error so the agent sees + acts on the embedded hint.
        const inner = (result.data as { result?: { ok?: boolean } } | undefined)?.result;
        const extractFailed = args.action === 'extract' && inner?.ok === false;
        // Optional experience work must never turn a completed action into a
        // failure (especially a write that the agent might otherwise replay).
        const targetId = readTargetId(result) ?? args.request?.targetId ?? args.targetId;
        if (targetId && result.ok && args.action !== 'close' && args.request?.kind !== 'close') onTarget?.(targetId);
        const targetKey = targetId && JSON.stringify([args.profile ?? '', targetId]);
        let retainResult = scopeIsCurrent();
        try {
          if (args.action === 'stop') { experiences.clear(); discovered.clear(); results.clear(); }
          const restricted = deps.pageReadsRestricted && await deps.pageReadsRestricted({ profile: args.profile, targetId }).catch(() => true);
          if (restricted) { retainResult = false; results.clear(); }
          if (!scopeIsCurrent() || !result.ok || extractFailed || restricted || args.action === 'close' || args.request?.kind === 'close' || args.action === 'cdp') {
            if (targetKey) experiences.clear(targetKey);
          } else if (args.action === 'open' || args.action === 'navigate' || args.action === 'snapshot') {
            const actualUrl = (result.data as { url?: unknown } | undefined)?.url;
            const url = typeof actualUrl === 'string' ? actualUrl : args.url ?? args.targetUrl;
            if (url) {
              const site = new URL(url).hostname;
              if (targetKey && args.action !== 'snapshot') experiences.start(targetKey, url);
              const user = await resolveUserLayer(deps);
              const suggestions = suggestRecipes(recipeRegistryFrom(user), site, args.intent, args.profile, url, runnable);
              // A homepage must not consume the later post-specific suggestion.
              // Deduplicate by suggested capabilities, not every individual URL.
              const key = JSON.stringify([site, args.profile ?? '', args.intent ?? '', suggestions.map(s => s.id)]);
              const version = user?.version ?? '';
              if (discovered.get(key) !== version) {
                if (discovered.size >= 64) discovered.delete(discovered.keys().next().value!);
                discovered.set(key, version);
                if (suggestions.length) result = { ...result, recipeSuggestions: suggestions } as typeof result;
              }
            }
          } else if (targetKey && deps.experienceStore) {
            const kind = args.action === 'extract' ? 'extract' : args.action === 'act' ? args.request?.kind : undefined;
            if (kind && ['click', 'type', 'select', 'press', 'wait', 'extract', 'evaluate'].includes(kind)) {
              const observation = experiences.step(targetKey, kind as ExperienceAction);
              if (observation && inner?.ok !== false) {
                const saved = await deps.experienceStore.record(observation);
                const hintKey = JSON.stringify([saved.site, saved.actions]);
                if (saved.observations >= 2 && !learningHints.has(hintKey)) {
                  if (learningHints.size >= 64) learningHints.delete(learningHints.values().next().value!);
                  learningHints.add(hintKey);
                  result = { ...result, learningOpportunity: { site: saved.site, observations: saved.observations,
                    hint: '相同操作形状已重复出现（不代表业务相同）。若预计还会使用且没有合适配方，用 recipeHelp 按当前成功步骤整理；可保存候选，等下一次真实任务验证。偶发操作无需学习。' } } as typeof result;
                }
              }
            }
          }
        } catch { /* Structural hints are best effort; the operation result wins. */ }
        // The rules this session read were tailored to another target (the user or another task switched it).
        const rulesBackend = registry.rulesBackend;
        const activeBackend = deps.getBackendKind?.();
        if (args.action === 'status' && result.ok && activeBackend && rulesBackend && rulesBackend !== 'all' && rulesBackend !== activeBackend) {
          result = { ...result, rulesHint: `浏览器模式现在是 ${activeBackend},之前读取的规则是按 ${rulesBackend} 给出的:重新 list_tools({category:"browser"}) 读取当前模式的规则。` } as typeof result;
        }
        const advisory = lintBrowserOutput((result.data as { result?: unknown } | undefined)?.result);
        if (advisory.length) result = { ...result, advisory } as typeof result;
        return {
          content: [{ type: 'text', text: retainResult && scopeIsCurrent() ? textResult(result as unknown as Record<string, unknown>, { profile: args.profile, targetId }, !batchStep) : resultText(result) }],
          isError: !result.ok || extractFailed,
        };
      } catch (err) {
        experiences.clear();
        deps.logger?.warn?.('browser runtime call failed', {
          message: err instanceof Error ? err.message : String(err),
        });
        return {
          content: [
            {
              type: 'text',
              text: resultText({
                ok: false,
                action: args.action,
                errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
                message: err instanceof Error ? err.message : String(err),
              }),
            },
          ],
          isError: true,
        };
      }
    },
  });
}
