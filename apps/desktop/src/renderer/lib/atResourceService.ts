import { createLogger } from '@/lib/logger';
import { getDataOwnerGeneration, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';
import type { Session } from '@/lib/ccAgent.types';
import { buildSessionDeepLink, strictEncodeURIComponent } from '@/lib/deepLink';
import { normalizeSearchText } from '@cindy/maker-shared/search-text';
import {
  conversationSearchTitle,
  type ConversationSearchResponse,
} from '../../shared/conversationSearch';

const log = createLogger('AtResourceService');

export type AtResourceType =
  | 'file-picker'
  | 'file'
  | 'dir'
  | 'agent'
  | 'browser-tab'
  | 'desktop-window'
  | 'session'
  | 'bot'
  | 'plugin-command'
  | 'plugin-resource';

export interface AtResourceItem {
  type: AtResourceType;
  name: string;
  relPath: string;
  description?: string;
  sourceLabel?: string;
  sourceRelativePath?: string;
  pluginId?: string;
  iconDataUrl?: string;
  _nameLower?: string;
  _relPathLower?: string;
  _storedLower?: { name: string; relPath: string };
}

export interface ScanResult {
  success: boolean;
  error?: string;
  items: AtResourceItem[];
  truncated: boolean;
}

export const AT_MENTION_SEARCH_RESULT_LIMIT = 8;
export const AT_MENTION_EMPTY_WORKSPACE_SCAN_CAP = 2000;
const AT_BASE_SCAN_CACHE_TTL_MS = 2 * 60_000;
const atBaseScanCache = createOwnerScopedLruCache<string, ScanResult>(32);

function atBaseScanCacheKey(
  workingDir: string,
  agentKind: PaletteAgentKind,
  remoteDeviceId: string | undefined,
  includeLocalContext: boolean,
): string {
  return JSON.stringify([remoteDeviceId ?? null, workingDir, agentKind, includeLocalContext]);
}

export function peekCachedAtBaseScan(
  workingDir: string,
  agentKind: PaletteAgentKind,
  remoteDeviceId: string | undefined,
  includeLocalContext: boolean,
  owner: DataOwnerGeneration = getDataOwnerGeneration(),
): ScanResult | null {
  const entry = atBaseScanCache.getEntry(
    atBaseScanCacheKey(workingDir, agentKind, remoteDeviceId, includeLocalContext),
    owner,
  );
  if (!entry || Date.now() - entry.updatedAt > AT_BASE_SCAN_CACHE_TTL_MS) return null;
  return entry.value;
}

export function rememberAtBaseScan(
  workingDir: string,
  agentKind: PaletteAgentKind,
  remoteDeviceId: string | undefined,
  includeLocalContext: boolean,
  result: ScanResult,
  owner: DataOwnerGeneration = getDataOwnerGeneration(),
): void {
  if (!result.success) return;
  atBaseScanCache.set(
    atBaseScanCacheKey(workingDir, agentKind, remoteDeviceId, includeLocalContext),
    result,
    owner,
  );
}
export const AT_FILE_PICKER_RESOURCE: AtResourceItem = {
  type: 'file-picker',
  name: '',
  relPath: 'cindy://file-picker',
};

const EMPTY_QUERY_SECTION_LIMIT = 3;
const EMPTY_QUERY_RESULT_LIMIT = 12;
const TASK_SEARCH_CANDIDATE_LIMIT = 20;
const EMPTY_QUERY_SECTIONS: ReadonlyArray<ReadonlySet<AtResourceType>> = [
  new Set(['file-picker']),
  new Set(['browser-tab']),
  new Set(['agent']),
  new Set(['plugin-command']),
];

export type PaletteAgentKind = 'claude-code' | 'codex' | 'pi';

export interface AtResourceScanContext {
  requestSource?: string;
  sessionId?: string;
  includeLocalContext?: boolean;
  includeBuddyFiles?: boolean;
  includeTaskHistory?: boolean;
  unnamedLabel?: string;
  onPartial?: (result: ScanResult) => void;
}

function browserTabReference(tabId: string, url: string): string {
  return `cindy://browser-tab/${strictEncodeURIComponent(tabId)}?url=${strictEncodeURIComponent(url)}`;
}

function desktopWindowReference(
  pid: number,
  windowId: number,
  appName: string,
): string {
  return `cindy://desktop-window/${pid}/${windowId}?app=${strictEncodeURIComponent(appName)}`;
}

function oneLineText(value: unknown, maxLength: number): string {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().slice(0, maxLength).replace(/[\uD800-\uDBFF]$/u, '')
    : '';
}

const BROWSER_APP_STEMS = new Set([
  'arc',
  'brave',
  'chrome',
  'firefox',
  'msedge',
  'opera',
]);

function applicationStem(value: string): string {
  const basename = value.replace(/\\/g, '/').split('/').pop() ?? value;
  return basename.replace(/\.(?:exe|app)$/i, '').trim().toLowerCase();
}

function isBrowserApplication(value: string): boolean {
  return BROWSER_APP_STEMS.has(applicationStem(value));
}

function normalizedBrowserPageTitle(value: string): string {
  return oneLineText(value, 240)
    .replace(
      /\s+[-–—]\s+(?:google chrome|chrome|microsoft edge|mozilla firefox|firefox|brave|opera|arc)$/i,
      '',
    )
    .toLowerCase();
}

type RawWorkspaceScan = Awaited<ReturnType<typeof window.electronAPI.maker.scanAtResources>>;
type RawContextScan = Awaited<ReturnType<typeof window.electronAPI.maker.listAtContext>>;

export function resourceSearchKeys(
  name: string,
  relPath: string,
): Pick<AtResourceItem, '_nameLower' | '_relPathLower' | '_storedLower'> {
  const stored = { name: name.toLowerCase(), relPath: relPath.toLowerCase() };
  const _nameLower = normalizeSearchText(name);
  const _relPathLower = normalizeSearchText(relPath);
  return {
    _nameLower,
    _relPathLower,
    ...(stored.name !== _nameLower || stored.relPath !== _relPathLower ? { _storedLower: stored } : {}),
  };
}

function normalizeWorkspaceResources(res: RawWorkspaceScan | null): AtResourceItem[] {
  const agents: AtResourceItem[] = [];
  const files: AtResourceItem[] = [];
  const dirs: AtResourceItem[] = [];
  const agentNames = new Set<string>();

  for (const item of res?.items ?? []) {
    if (item.type !== 'agent') continue;
    agentNames.add(item.name);
    agents.push({
      type: 'agent', name: item.name, relPath: item.relPath,
      description: item.description,
      ...resourceSearchKeys(item.name, item.relPath),
    });
  }
  for (const item of res?.items ?? []) {
    if (item.type === 'file') {
      const bare = item.name.replace(/\.md$/, '');
      if (!item.sourceLabel && agentNames.has(bare)) {
        log.warn(`File "${item.relPath}" conflicts with agent "${bare}"; agent wins.`);
        continue;
      }
      files.push({
        type: 'file', name: item.name, relPath: item.relPath,
        ...(item.sourceLabel ? { sourceLabel: item.sourceLabel } : {}),
        ...(item.sourceRelativePath ? { sourceRelativePath: item.sourceRelativePath } : {}),
        ...resourceSearchKeys(item.name, item.sourceRelativePath ?? item.relPath),
      });
    } else if (item.type === 'dir') {
      dirs.push({
        type: 'dir', name: item.name, relPath: item.relPath,
        ...resourceSearchKeys(item.name, item.relPath),
      });
    }
  }
  return [...agents, ...dirs, ...files];
}

function normalizeContextResources(contextResult: RawContextScan | null): AtResourceItem[] {
  const contextual: AtResourceItem[] = [];
  const browserTabTitleKeys = new Set<string>();
  for (const tab of contextResult?.browserTabs ?? []) {
    const relPath = browserTabReference(tab.tabId, tab.url);
    const titleKey = normalizedBrowserPageTitle(tab.title);
    if (titleKey) browserTabTitleKeys.add(titleKey);
    contextual.push({
      type: 'browser-tab',
      name: tab.title,
      relPath,
      description: tab.url,
      ...resourceSearchKeys(tab.title, `${tab.url} ${tab.tabId}`),
    });
  }
  const seenDesktopWindows = new Set<string>();
  for (const appWindow of contextResult?.desktopWindows ?? []) {
    const windowKey = `${appWindow.pid}:${appWindow.windowId}`;
    if (seenDesktopWindows.has(windowKey)) continue;
    seenDesktopWindows.add(windowKey);
    if (
      isBrowserApplication(appWindow.appName)
      && browserTabTitleKeys.has(normalizedBrowserPageTitle(appWindow.title))
    ) continue;
    const relPath = desktopWindowReference(
      appWindow.pid,
      appWindow.windowId,
      appWindow.appName,
    );
    contextual.push({
      type: 'desktop-window',
      name: appWindow.title,
      relPath,
      description: appWindow.appName,
      ...resourceSearchKeys(
        appWindow.title,
        `${appWindow.appName} ${appWindow.pid} ${appWindow.windowId}`,
      ),
    });
  }
  return contextual;
}

function normalizeHistoricalTaskResources(
  sessions: Session[] | null,
  currentSessionId: string | undefined,
  deviceId: string | undefined,
  unnamedLabel: string | undefined,
): AtResourceItem[] {
  const historicalTasks: AtResourceItem[] = [];
  for (const session of sessions ?? []) {
    const taskId = oneLineText(session.id, 256);
    if (
      !taskId
      || taskId === currentSessionId
      || session.status !== 'active'
      || (!session.userSendAt && (session._count?.messages ?? 0) === 0)
    ) continue;
    const title = oneLineText(conversationSearchTitle(session.title, unnamedLabel), 240);
    if (!title) continue;
    const description = oneLineText(session.summary || session.preview, 300);
    const relPath = buildSessionDeepLink(taskId, { deviceId });
    historicalTasks.push({
      type: 'session',
      name: title,
      relPath,
      ...(description ? { description } : {}),
      ...resourceSearchKeys(
        title,
        `${title} ${description} ${oneLineText(session.workingDir, 2_000)}`,
      ),
    });
  }
  return historicalTasks;
}

function normalizeHistoricalTaskSearchResources(
  response: ConversationSearchResponse | null,
  currentSessionId: string | undefined,
  deviceId: string | undefined,
  unnamedLabel: string | undefined,
): AtResourceItem[] {
  const historicalTasks: AtResourceItem[] = [];
  for (const result of response?.results ?? []) {
    const session = result.session;
    const taskId = oneLineText(session.id, 256);
    if (!taskId || taskId === currentSessionId || session.status !== 'active') continue;
    const title = oneLineText(conversationSearchTitle(session.title, unnamedLabel), 240);
    if (!title) continue;
    const description = oneLineText(result.contentHit?.preview, 300);
    historicalTasks.push({
      type: 'session',
      name: title,
      relPath: buildSessionDeepLink(taskId, { deviceId }),
      ...(description ? { description } : {}),
      ...resourceSearchKeys(
        title,
        `${title} ${description} ${oneLineText(session.workingDir, 2_000)}`,
      ),
    });
  }
  return historicalTasks;
}

async function searchRemoteHistoricalTasks(
  deviceId: string,
  query: string,
  currentSessionId: string | undefined,
  unnamedLabel: string | undefined,
): Promise<AtResourceItem[]> {
  try {
    const response = await window.electronAPI.deviceLink.invoke(
      deviceId,
      'local-db:conversations:search',
      [{
        query,
        limit: TASK_SEARCH_CANDIDATE_LIMIT,
        sortBy: 'relevance',
        semanticMode: 'keyword',
        filters: { status: 'active' },
        ...(unnamedLabel ? { unnamedLabel } : {}),
      }],
    ) as ConversationSearchResponse;
    return normalizeHistoricalTaskSearchResources(
      response,
      currentSessionId,
      deviceId,
      unnamedLabel,
    );
  } catch {
    const sessions = await window.electronAPI.deviceLink.invoke(
      deviceId,
      'local-db:sessions:list',
      [100, 'active'],
    ) as Session[];
    return normalizeHistoricalTaskResources(sessions, currentSessionId, deviceId, unnamedLabel);
  }
}

export async function scanAtResources(
  workingDir: string,
  agentKind: PaletteAgentKind,
  cap = 2000,
  query?: string,
  deviceId?: string,
  context?: AtResourceScanContext,
): Promise<ScanResult> {
  const includeLocalContext = context?.includeLocalContext === true;
  const includeTaskHistory = context?.includeTaskHistory === true;
  if (!workingDir && !includeLocalContext && !includeTaskHistory) {
    return { success: false, error: 'workingDir not bound', items: [], truncated: false };
  }
  const buddySessionId = context?.includeBuddyFiles && includeLocalContext && query?.trim() ? context.sessionId : undefined;
  const workspacePromise: Promise<RawWorkspaceScan | null> = workingDir
    ? deviceId
      ? (window.electronAPI.deviceLink.invoke(deviceId, 'maker:scan-at-resources', [
          agentKind,
          { workingDir, cap, query },
        ]) as Promise<RawWorkspaceScan>)
      : window.electronAPI.maker.scanAtResources(agentKind, {
          workingDir, cap, query, ...(buddySessionId ? { sessionId: buddySessionId } : {}),
        }, context?.requestSource)
    : Promise.resolve(null);
  const contextPromise = includeLocalContext
    ? window.electronAPI.maker.listAtContext({
        sessionId: context?.sessionId,
        workingDir: workingDir || undefined,
        query,
        limit: 40,
      })
    : Promise.resolve(null);
  const normalizedTaskQuery = query?.trim() ?? '';
  const taskHistoryPromise: Promise<AtResourceItem[] | null> = includeTaskHistory
    ? normalizedTaskQuery
      ? deviceId
        ? searchRemoteHistoricalTasks(
            deviceId,
            normalizedTaskQuery,
            context?.sessionId,
            context?.unnamedLabel,
          )
        : window.electronAPI.localDb.conversations.search({
            query: normalizedTaskQuery,
            limit: TASK_SEARCH_CANDIDATE_LIMIT,
            sortBy: 'relevance',
            semanticMode: 'keyword',
            filters: { status: 'active' },
            ...(context?.unnamedLabel ? { unnamedLabel: context.unnamedLabel } : {}),
          }).then((response) => normalizeHistoricalTaskSearchResources(
            response,
            context?.sessionId,
            undefined,
            context?.unnamedLabel,
          ))
      : deviceId
        ? (window.electronAPI.deviceLink.invoke(
            deviceId,
            'local-db:sessions:list',
            [100, 'active'],
          ) as Promise<Session[]>).then((sessions) => normalizeHistoricalTaskResources(
            sessions,
            context?.sessionId,
            deviceId,
            context?.unnamedLabel,
          ))
        : window.electronAPI.localDb.sessions.list(100, 'active').then(
            (sessions) => normalizeHistoricalTaskResources(
              sessions,
              context?.sessionId,
              undefined,
              context?.unnamedLabel,
            ),
          )
    : Promise.resolve(null);
  const partial = {
    contextual: [] as AtResourceItem[],
    historicalTasks: [] as AtResourceItem[],
    workspace: [] as AtResourceItem[],
    truncated: false,
  };
  const emitPartial = () => {
    if (!context?.onPartial) return;
    try {
      context.onPartial({
        success: true,
        items: [
          ...partial.contextual,
          ...partial.historicalTasks,
          ...partial.workspace,
        ],
        truncated: partial.truncated,
      });
    } catch (err) {
      log.warn('@ resource partial callback failed; continuing scan.', err);
    }
  };
  void workspacePromise.then((value) => {
    if (!value?.success || !value.items) return;
    partial.workspace = normalizeWorkspaceResources(value);
    partial.truncated = !!value.truncated;
    emitPartial();
  }, () => undefined);
  void contextPromise.then((value) => {
    if (!value) return;
    partial.contextual = normalizeContextResources(value);
    emitPartial();
  }, () => undefined);
  void taskHistoryPromise.then((value) => {
    if (!value) return;
    partial.historicalTasks = value;
    emitPartial();
  }, () => undefined);
  const [workspaceSettled, contextSettled, taskHistorySettled] = await Promise.allSettled([
    workspacePromise,
    contextPromise,
    taskHistoryPromise,
  ]);
  const res = workspaceSettled.status === 'fulfilled' ? workspaceSettled.value : null;
  const contextResult = contextSettled.status === 'fulfilled' ? contextSettled.value : null;
  const workspaceFailed = !!workingDir && (
    workspaceSettled.status === 'rejected' || !res?.success || !res.items
  );
  const contextFailed = includeLocalContext && contextSettled.status === 'rejected';
  const taskHistoryFailed = includeTaskHistory && taskHistorySettled.status === 'rejected';
  if (workspaceFailed) {
    log.warn(
      'Workspace @ resource scan failed; keeping other providers available.',
      workspaceSettled.status === 'rejected' ? workspaceSettled.reason : res?.error,
    );
  }
  if (contextFailed) {
    log.warn(
      'Local @ context scan failed; keeping other providers available.',
      contextSettled.status === 'rejected' ? contextSettled.reason : undefined,
    );
  }
  if (taskHistoryFailed) {
    log.warn(
      'Historical @ task scan failed; keeping other providers available.',
      taskHistorySettled.status === 'rejected' ? taskHistorySettled.reason : undefined,
    );
  }
  if (
    (!workingDir || workspaceFailed)
    && (!includeLocalContext || contextFailed)
    && (!includeTaskHistory || taskHistoryFailed)
  ) {
    return {
      success: false,
      error: res?.error ?? 'scan failed',
      items: [],
      truncated: !!res?.truncated,
    };
  }

  const workspace = normalizeWorkspaceResources(res);

  const contextual = normalizeContextResources(contextResult);
  const historicalTasks = taskHistorySettled.status === 'fulfilled'
    && Array.isArray(taskHistorySettled.value)
    ? taskHistorySettled.value
    : [];
  return {
    success: true,
    ...(workspaceFailed && res?.error ? { error: res.error } : {}),
    items: [...contextual, ...historicalTasks, ...workspace],
    truncated: !!res?.truncated,
  };
}

export function scoreAtResourceItem(item: AtResourceItem, q: string): number {
  return scoreItem(item, q);
}

function scoreItem(item: AtResourceItem, q: string): number {
  if (!q) return 1;
  const score = scoreText(
    item._nameLower ?? normalizeSearchText(item.name),
    item._relPathLower ?? normalizeSearchText(item.relPath),
    q,
  );
  return item._storedLower
    ? Math.max(score, scoreText(item._storedLower.name, item._storedLower.relPath, q))
    : score;
}

function scoreText(name: string, rel: string, q: string): number {
  if (name.startsWith(q)) return 1000 - name.length;
  if (name.includes(q)) return 500 - name.length;

  if (fuzzyInOrder(name, q)) return 100 - name.length;
  if (fuzzyInOrder(rel, q)) return 50 - rel.length / 10;
  return -1;
}

function fuzzyInOrder(hay: string, needle: string): boolean {
  let i = 0;
  for (const ch of hay) {
    if (ch === needle[i]) i++;
    if (i === needle.length) return true;
  }
  return i === needle.length;
}

function emptyQueryResources(items: AtResourceItem[], limit: number): AtResourceItem[] {
  const selected: AtResourceItem[] = [];
  for (const types of EMPTY_QUERY_SECTIONS) {
    let sectionCount = 0;
    for (const item of items) {
      if (!types.has(item.type)) continue;
      selected.push(item);
      sectionCount += 1;
      if (selected.length >= limit) return selected;
      if (sectionCount >= EMPTY_QUERY_SECTION_LIMIT) break;
    }
  }
  return selected;
}

export function getAtDirectoryCompletionQuery(
  item: AtResourceItem,
  allowWhitespace = false,
): string | null {
  if (item.type !== 'dir') return null;
  const relPath = item.relPath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!relPath || relPath.includes('@') || (!allowWhitespace && /\s/.test(relPath))) return null;
  return `${relPath}/`;
}

export function createAtResourceFromNativePath(
  selectedPath: string,
  kind: 'file' | 'directory',
  workingDir?: string | null,
): AtResourceItem | null {
  const trimmedPath = selectedPath.trim();
  if (!trimmedPath) return null;

  const normalizedPath = trimmedPath.replace(/\\/g, '/');
  const normalizedWorkingDir = workingDir?.trim().replace(/\\/g, '/').replace(/\/+$/, '') ?? '';
  const windowsPath = /^[A-Za-z]:\//.test(normalizedWorkingDir);
  const comparablePath = windowsPath ? normalizedPath.toLowerCase() : normalizedPath;
  const comparableWorkingDir = windowsPath
    ? normalizedWorkingDir.toLowerCase()
    : normalizedWorkingDir;
  const isInsideWorkingDir = !!comparableWorkingDir
    && comparablePath.startsWith(`${comparableWorkingDir}/`);
  const relPath = isInsideWorkingDir
    ? normalizedPath.slice(normalizedWorkingDir.length + 1)
    : trimmedPath;
  const name = normalizedPath.split('/').filter(Boolean).pop() ?? trimmedPath;

  return { type: kind === 'directory' ? 'dir' : 'file', name, relPath };
}

export function mergeAtResourceItems(
  previous: readonly AtResourceItem[],
  incoming: readonly AtResourceItem[],
): AtResourceItem[] {
  const merged: AtResourceItem[] = [];
  const seen = new Set<string>();
  for (const item of [...incoming, ...previous]) {
    const key = `${item.type}:${item.pluginId ?? ''}:${item.relPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged;
}

export function filterAtResources(
  items: AtResourceItem[],
  query: string,
  limit?: number,
): AtResourceItem[] {
  const q = normalizeSearchText(query.trim());
  const resultLimit = limit ?? (
    q ? AT_MENTION_SEARCH_RESULT_LIMIT : EMPTY_QUERY_RESULT_LIMIT
  );
  if (!q) return emptyQueryResources(items, resultLimit);
  const scored: Array<{ item: AtResourceItem; score: number }> = [];
  for (const item of items) {
    if (item.type === 'file-picker') continue;
    const s = scoreItem(item, q);
    if (s >= 0) scored.push({ item, score: s });
  }
  scored.sort((a, b) => (
    b.score - a.score
    || a.item.name.localeCompare(b.item.name)
    || a.item.relPath.localeCompare(b.item.relPath)
  ));
  if (scored.length > resultLimit) scored.length = resultLimit;
  return scored.map((s) => s.item);
}
