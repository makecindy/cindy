import type { BrowserWindow, WebContents } from 'electron';

export interface SecondaryWindowBootInfo {
  bootSession: string;
  bootDeviceId: string | null;
}

interface SecondaryWindowMeta extends SecondaryWindowBootInfo {
  createdOrder: number;
  lastFocusedOrder: number;
  lastObservedHashPath: string | null;
  reportedSessionIds: ReadonlySet<string>;
  reportedMultiSession: boolean;
  reportedAtHashPath: string | null;
  pendingBootGroupDelivery: {
    groupId: string;
    conversationKind: 'group' | 'direct';
    deliver: (win: BrowserWindow) => void;
  } | null;
}

export type SecondaryWindowUrlTarget =
  | {
      kind: 'session';
      sessionId: string;
      workerSessionId: string | null;
      deviceId: string | null;
      isFilesView?: boolean;
    }
  | {
      kind: 'companion';
      botId: string;
      deviceId: string | null;
      sessionId: string | null;
      isSettingsView?: boolean;
    }
  | {
      kind: 'group';
      groupId: string;
      conversationKind: 'group' | 'direct';
    };

export interface SecondaryWindowSessionMatchTarget {
  sessionId: string;
  deviceId?: string | null;
  companion?: { botId: string; deviceId?: string | null } | null;
}

export interface SecondaryWindowGroupMatchTarget {
  groupId: string;
  conversationKind?: 'group' | 'direct';
}

export interface SecondaryWindowSessionMatch {
  window: BrowserWindow;
  matchKind: 'direct' | 'booting' | 'navigate';
}

export interface SecondaryWindowGroupMatch {
  window: BrowserWindow;
  isBooting: boolean;
}

const NON_SESSION_CC_AGENT_SEGMENTS = new Set([
  'boot',
  'files',
  'new',
  'new-dialogue',
  'scheduled',
  'orca',
]);

const NON_BOT_SEGMENTS = new Set(['list', 'roster', 'market', 'groups', 'remote']);

const secondaryWindows = new Set<BrowserWindow>();
const secondaryWindowMeta = new WeakMap<BrowserWindow, SecondaryWindowMeta>();
const prewarmedSecondaryWindows = new WeakSet<BrowserWindow>();
const secondaryWindowsByContents = new WeakMap<WebContents, BrowserWindow>();
let windowOrderSequence = 0;

export function markPrewarmedSecondaryWindow(win: BrowserWindow): void {
  prewarmedSecondaryWindows.add(win);
  if (win.webContents) secondaryWindowsByContents.set(win.webContents, win);
}

export function unmarkPrewarmedSecondaryWindow(win: BrowserWindow): void {
  prewarmedSecondaryWindows.delete(win);
}

export function isPrewarmedSecondaryWindow(win: BrowserWindow | null | undefined): boolean {
  return Boolean(win && !win.isDestroyed() && prewarmedSecondaryWindows.has(win));
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function normalizeDeviceId(deviceId: string | null | undefined): string | null {
  const trimmed = typeof deviceId === 'string' ? deviceId.trim() : '';
  return trimmed || null;
}

function normalizeCompanionDeviceId(deviceId: string | null | undefined): string | null {
  const normalized = normalizeDeviceId(deviceId);
  return normalized === 'local' ? null : normalized;
}

function resolveBootDeviceFallback(
  bootFallback: SecondaryWindowBootInfo | undefined,
  sessionId: string,
  workerSessionId: string | null,
): string | null {
  if (!bootFallback) return null;
  const bootSession = bootFallback.bootSession.trim();
  if (!bootSession) return null;
  const matchesBootSession =
    bootSession === sessionId || (workerSessionId !== null && bootSession === workerSessionId);
  if (!matchesBootSession) return null;
  return normalizeDeviceId(bootFallback.bootDeviceId) ?? 'local';
}

function extractNormalizedHashPath(rawUrl: string): string | null {
  const trimmedUrl = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmedUrl || trimmedUrl === 'about:blank') return null;
  try {
    const parsed = new URL(trimmedUrl);
    const rawHash = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash;
    const queryIdx = rawHash.indexOf('?');
    const rawHashPath = queryIdx >= 0 ? rawHash.slice(0, queryIdx) : rawHash;
    return rawHashPath.replace(/\/+$/, '') || '/';
  } catch {
    return null;
  }
}

function clearReportedSessions(meta: SecondaryWindowMeta): void {
  meta.reportedSessionIds = new Set();
  meta.reportedMultiSession = false;
  meta.reportedAtHashPath = null;
}

function isDeviceCompatible(
  windowDeviceId: string | null,
  targetDeviceId?: string | null,
): boolean {
  const normalizedWindow = normalizeDeviceId(windowDeviceId);
  const normalizedTarget = normalizeDeviceId(targetDeviceId);
  if (!normalizedWindow) return true;
  if (!normalizedTarget) return normalizedWindow === 'local';
  return normalizedWindow === normalizedTarget;
}

function parseRouteTarget(
  rawPath: string,
  rawSearch = '',
  bootFallback?: SecondaryWindowBootInfo,
): SecondaryWindowUrlTarget | null {
  const trimmedPath = rawPath.trim();
  if (!trimmedPath) return null;
  const normalizedPath = (trimmedPath.startsWith('/') ? trimmedPath : `/${trimmedPath}`).replace(
    /\/+$/,
    '',
  );
  if (!normalizedPath) return null;

  const params = new URLSearchParams(rawSearch);

  if (normalizedPath.startsWith('/cc-agent/')) {
    const restSegments = normalizedPath.slice('/cc-agent/'.length).split('/');
    if (restSegments.length === 1) {
      const sessionId = safeDecodeSegment(restSegments[0] ?? '').trim();
      if (!sessionId || NON_SESSION_CC_AGENT_SEGMENTS.has(sessionId)) return null;
      const workerSessionId = params.get('worker')?.trim() || null;
      const explicitDevice = normalizeDeviceId(params.get('device'));
      const deviceId =
        explicitDevice ?? resolveBootDeviceFallback(bootFallback, sessionId, workerSessionId);
      return { kind: 'session', sessionId, workerSessionId, deviceId };
    }
    if (restSegments.length === 2 && (restSegments[0] === 'files' || restSegments[0] === 'orca')) {
      const sessionId = safeDecodeSegment(restSegments[1] ?? '').trim();
      if (!sessionId) return null;
      const explicitDevice = normalizeDeviceId(params.get('device'));
      const deviceId = explicitDevice ?? resolveBootDeviceFallback(bootFallback, sessionId, null);
      return {
        kind: 'session',
        sessionId,
        workerSessionId: null,
        deviceId,
        ...(restSegments[0] === 'files' ? { isFilesView: true } : {}),
      };
    }
    return null;
  }

  if (normalizedPath.startsWith('/bots/')) {
    const restSegments = normalizedPath.slice('/bots/'.length).split('/');
    if (restSegments[0] === 'groups' && restSegments.length === 2) {
      const groupId = safeDecodeSegment(restSegments[1] ?? '').trim();
      if (!groupId) return null;
      const conversationKind = params.get('conversationKind') === 'direct' ? 'direct' : 'group';
      return { kind: 'group', groupId, conversationKind };
    }
    if (
      restSegments[0] === 'remote' &&
      (restSegments.length === 3 ||
        (restSegments.length === 5 && (restSegments[3] === 'session' || restSegments[3] === 'history')))
    ) {
      const deviceId = safeDecodeSegment(restSegments[1] ?? '').trim();
      const botId = safeDecodeSegment(restSegments[2] ?? '').trim();
      const sessionId = restSegments.length === 5 ? safeDecodeSegment(restSegments[4] ?? '').trim() : '';
      if (!deviceId || !botId) return null;
      const isSettingsView = params.get('settings') === '1';
      return {
        kind: 'companion',
        deviceId,
        botId,
        sessionId: sessionId || null,
        ...(isSettingsView ? { isSettingsView: true } : {}),
      };
    }
    if (
      restSegments.length === 1 ||
      (restSegments.length === 3 && (restSegments[1] === 'session' || restSegments[1] === 'history'))
    ) {
      const botId = safeDecodeSegment(restSegments[0] ?? '').trim();
      if (!botId || NON_BOT_SEGMENTS.has(botId)) return null;
      const sessionId = restSegments.length === 3 ? safeDecodeSegment(restSegments[2] ?? '').trim() : '';
      const isSettingsView = params.get('settings') === '1';
      return {
        kind: 'companion',
        deviceId: null,
        botId,
        sessionId: sessionId || null,
        ...(isSettingsView ? { isSettingsView: true } : {}),
      };
    }
  }

  return null;
}

function parseBootTarget(boot: SecondaryWindowBootInfo): SecondaryWindowUrlTarget | null {
  const trimmed = boot.bootSession.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/bots/') || trimmed.startsWith('/cc-agent/')) {
    const queryIdx = trimmed.indexOf('?');
    const routePath = queryIdx >= 0 ? trimmed.slice(0, queryIdx) : trimmed;
    const routeSearch = queryIdx >= 0 ? trimmed.slice(queryIdx + 1) : '';
    return parseRouteTarget(routePath, routeSearch, boot);
  }
  return {
    kind: 'session',
    sessionId: trimmed,
    workerSessionId: null,
    deviceId: normalizeDeviceId(boot.bootDeviceId) ?? 'local',
  };
}

export function parseSecondaryWindowUrlTarget(
  rawUrl: string,
  bootFallback?: SecondaryWindowBootInfo,
): { target: SecondaryWindowUrlTarget | null; isBooting: boolean } {
  const trimmedUrl = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmedUrl || trimmedUrl === 'about:blank') {
    return {
      target: bootFallback ? parseBootTarget(bootFallback) : null,
      isBooting: Boolean(bootFallback),
    };
  }
  try {
    const parsed = new URL(trimmedUrl);
    const rawHash = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash;
    const queryIdx = rawHash.indexOf('?');
    const rawHashPath = queryIdx >= 0 ? rawHash.slice(0, queryIdx) : rawHash;
    const rawHashSearch = queryIdx >= 0 ? rawHash.slice(queryIdx + 1) : '';
    const normalizedHashPath = rawHashPath.replace(/\/+$/, '') || '/';

    const urlBootSession = parsed.searchParams.get('bootSession')?.trim() ?? '';
    const urlBootDevice = normalizeDeviceId(parsed.searchParams.get('bootDevice'));
    const effectiveBoot: SecondaryWindowBootInfo | undefined = urlBootSession
      ? { bootSession: urlBootSession, bootDeviceId: urlBootDevice }
      : bootFallback;

    if (normalizedHashPath === '/cc-agent/boot' || (normalizedHashPath === '/' && effectiveBoot)) {
      return {
        target: effectiveBoot ? parseBootTarget(effectiveBoot) : null,
        isBooting: true,
      };
    }

    return {
      target: parseRouteTarget(normalizedHashPath, rawHashSearch, effectiveBoot),
      isBooting: false,
    };
  } catch {
    return { target: null, isBooting: false };
  }
}

export function getSecondaryWindowSessionDeviceId(win: BrowserWindow): string | null {
  const meta = secondaryWindowMeta.get(win);
  const { target } = parseSecondaryWindowUrlTarget(readWindowUrl(win), meta);
  if (!target) return null;
  if (target.kind === 'session') return normalizeDeviceId(target.deviceId);
  return target.kind === 'companion' ? normalizeDeviceId(target.deviceId) ?? 'local' : null;
}

export function registerSecondaryAppWindow(
  win: BrowserWindow,
  bootInfo: SecondaryWindowBootInfo,
): void {
  const order = ++windowOrderSequence;
  secondaryWindows.add(win);
  if (win.webContents) secondaryWindowsByContents.set(win.webContents, win);
  secondaryWindowMeta.set(win, {
    createdOrder: order,
    lastFocusedOrder: order,
    bootSession: bootInfo.bootSession,
    bootDeviceId: normalizeDeviceId(bootInfo.bootDeviceId),
    lastObservedHashPath: extractNormalizedHashPath(readWindowUrl(win)),
    reportedSessionIds: new Set(),
    reportedMultiSession: false,
    reportedAtHashPath: null,
    pendingBootGroupDelivery: null,
  });
  win.on?.('focus', () => {
    const meta = secondaryWindowMeta.get(win);
    if (meta) meta.lastFocusedOrder = ++windowOrderSequence;
  });
  win.webContents?.on?.('did-navigate', () => {
    const meta = secondaryWindowMeta.get(win);
    if (!meta) return;
    clearReportedSessions(meta);
    meta.lastObservedHashPath = extractNormalizedHashPath(readWindowUrl(win));
  });
  win.webContents?.on?.('did-navigate-in-page', (_event?: unknown, _url?: unknown, isMainFrame?: unknown) => {
    if (isMainFrame === false) return;
    const meta = secondaryWindowMeta.get(win);
    if (meta) {
      const nextHashPath = extractNormalizedHashPath(readWindowUrl(win));
      if (nextHashPath !== meta.lastObservedHashPath) {
        clearReportedSessions(meta);
        meta.lastObservedHashPath = nextHashPath;
      }
    }
    flushPendingBootGroupDelivery(win);
  });
  win.once?.('closed', () => {
    unregisterSecondaryAppWindow(win);
  });
}

function flushPendingBootGroupDelivery(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  const meta = secondaryWindowMeta.get(win);
  const pending = meta?.pendingBootGroupDelivery;
  if (!meta || !pending) return;
  const { target, isBooting } = parseSecondaryWindowUrlTarget(readWindowUrl(win), meta);
  if (isBooting) return;
  meta.pendingBootGroupDelivery = null;
  if (
    target?.kind === 'group' &&
    target.groupId === pending.groupId &&
    target.conversationKind === pending.conversationKind
  ) {
    pending.deliver(win);
  }
}

export function queueSecondaryWindowBootGroupNavigation(
  win: BrowserWindow,
  target: SecondaryWindowGroupMatchTarget,
  deliver: (win: BrowserWindow) => void,
): void {
  if (!isSecondaryAppWindow(win)) return;
  const meta = secondaryWindowMeta.get(win);
  if (!meta) return;
  const groupId = target.groupId.trim();
  if (!groupId) return;
  const conversationKind = target.conversationKind ?? 'group';
  meta.pendingBootGroupDelivery = { groupId, conversationKind, deliver };
  flushPendingBootGroupDelivery(win);
}

export function unregisterSecondaryAppWindow(win: BrowserWindow): void {
  secondaryWindows.delete(win);
  secondaryWindowMeta.delete(win);
}

export function isSecondaryAppWindow(win: BrowserWindow | null | undefined): boolean {
  return Boolean(win && !win.isDestroyed() && secondaryWindows.has(win));
}

export function findLiveSecondaryWindowByContents(contents: WebContents): BrowserWindow | null {
  const win = secondaryWindowsByContents.get(contents);
  return win && (isSecondaryAppWindow(win) || isPrewarmedSecondaryWindow(win)) ? win : null;
}

export function getSecondaryAppWindows(): ReadonlySet<BrowserWindow> {
  return secondaryWindows;
}

export function updateSecondaryWindowVisibleSessions(
  win: BrowserWindow,
  sessionIds: string | readonly string[] | null,
): void {
  if (!isSecondaryAppWindow(win)) return;
  const meta = secondaryWindowMeta.get(win);
  if (!meta) return;
  const currentUrl = readWindowUrl(win);
  const currentHashPath = extractNormalizedHashPath(currentUrl);
  const { target: urlTarget, isBooting } = parseSecondaryWindowUrlTarget(currentUrl, meta);
  meta.lastObservedHashPath = currentHashPath;

  const isArrayPayload = Array.isArray(sessionIds);
  const normalized = new Set<string>();
  if (typeof sessionIds === 'string') {
    const trimmed = sessionIds.trim();
    if (trimmed) normalized.add(trimmed);
  } else if (isArrayPayload) {
    for (const value of sessionIds) {
      if (typeof value !== 'string') continue;
      const trimmed = value.trim();
      if (trimmed) normalized.add(trimmed);
    }
  }

  if (normalized.size === 0 || isBooting || !urlTarget) {
    clearReportedSessions(meta);
    return;
  }

  if (isArrayPayload) {
    const arrayValidForRoute =
      (urlTarget.kind === 'session' &&
        !urlTarget.isFilesView &&
        normalized.has(urlTarget.sessionId)) ||
      urlTarget.kind === 'group' ||
      (urlTarget.kind === 'companion' && !urlTarget.isSettingsView);
    if (!arrayValidForRoute) {
      if (meta.reportedAtHashPath !== currentHashPath) clearReportedSessions(meta);
      return;
    }
  } else {
    const singleSession = [...normalized][0]!;
    const singleValidForRoute =
      (urlTarget.kind === 'session' &&
        (singleSession === urlTarget.sessionId || singleSession === urlTarget.workerSessionId)) ||
      (urlTarget.kind === 'companion' &&
        !urlTarget.isSettingsView &&
        (urlTarget.sessionId === null || urlTarget.sessionId === singleSession));
    if (!singleValidForRoute) {
      if (meta.reportedAtHashPath !== currentHashPath) clearReportedSessions(meta);
      return;
    }
  }

  meta.reportedSessionIds = normalized;
  meta.reportedMultiSession = isArrayPayload;
  meta.reportedAtHashPath = currentHashPath;
}

interface RankedWindowCandidate<T> {
  result: T;
  focused: boolean;
  minimized: boolean;
  directMatch: boolean;
  lastFocusedOrder: number;
}

function pickBestCandidate<T>(candidates: RankedWindowCandidate<T>[]): T | null {
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.focused !== b.focused) return a.focused ? -1 : 1;
    if (a.minimized !== b.minimized) return a.minimized ? 1 : -1;
    if (a.directMatch !== b.directMatch) return a.directMatch ? -1 : 1;
    return b.lastFocusedOrder - a.lastFocusedOrder;
  });
  return candidates[0]!.result;
}

function readWindowUrl(win: BrowserWindow): string {
  try {
    return typeof win.webContents?.getURL === 'function' ? win.webContents.getURL() : '';
  } catch {
    return '';
  }
}

function safeIsFocused(win: BrowserWindow): boolean {
  try {
    return typeof win.isFocused === 'function' && win.isFocused();
  } catch {
    return false;
  }
}

function safeIsMinimized(win: BrowserWindow): boolean {
  try {
    return typeof win.isMinimized === 'function' && win.isMinimized();
  } catch {
    return false;
  }
}

export function findSecondaryWindowForSession(
  target: SecondaryWindowSessionMatchTarget,
): SecondaryWindowSessionMatch | null {
  const sessionId = target.sessionId.trim();
  if (!sessionId) return null;
  const targetDeviceId = normalizeDeviceId(target.deviceId);
  const targetCompanionBotId = target.companion?.botId?.trim() || null;
  const targetCompanionDeviceId = normalizeCompanionDeviceId(target.companion?.deviceId);

  const candidates: RankedWindowCandidate<SecondaryWindowSessionMatch>[] = [];

  for (const win of secondaryWindows) {
    if (win.isDestroyed()) continue;
    const meta = secondaryWindowMeta.get(win);
    const currentUrl = readWindowUrl(win);
    const currentHashPath = extractNormalizedHashPath(currentUrl);
    const { target: urlTarget, isBooting } = parseSecondaryWindowUrlTarget(currentUrl, meta);
    const hasFreshReportedSessions = Boolean(
      meta &&
        meta.reportedSessionIds.size > 0 &&
        meta.reportedAtHashPath !== null &&
        meta.reportedAtHashPath === currentHashPath,
    );

    let matchKind: SecondaryWindowSessionMatch['matchKind'] | null = null;
    if (urlTarget?.kind === 'session') {
      const sameSession =
        urlTarget.sessionId === sessionId || urlTarget.workerSessionId === sessionId;
      if (sameSession && isDeviceCompatible(urlTarget.deviceId, targetDeviceId)) {
        if (isBooting) {
          matchKind = 'booting';
        } else if (
          urlTarget.isFilesView &&
          !(hasFreshReportedSessions && meta?.reportedSessionIds.has(sessionId))
        ) {
          matchKind = 'navigate';
        } else {
          matchKind = 'direct';
        }
      }
    } else if (urlTarget?.kind === 'companion') {
      const companionDevice = normalizeDeviceId(urlTarget.deviceId) ?? 'local';
      const matchesBySession =
        urlTarget.sessionId === sessionId && isDeviceCompatible(companionDevice, targetDeviceId);
      const matchesByCompanion =
        urlTarget.sessionId === null &&
        targetCompanionBotId !== null &&
        urlTarget.botId === targetCompanionBotId &&
        normalizeCompanionDeviceId(urlTarget.deviceId) === targetCompanionDeviceId;
      if (matchesBySession || matchesByCompanion) {
        if (isBooting) {
          matchKind = 'booting';
        } else if (urlTarget.isSettingsView) {
          matchKind = 'navigate';
        } else {
          matchKind = 'direct';
        }
      }
    }

    const canHostAuxiliarySessions =
      !isBooting &&
      urlTarget !== null &&
      !(urlTarget.kind === 'session' && urlTarget.isFilesView) &&
      !(urlTarget.kind === 'companion' && urlTarget.isSettingsView);

    if (
      !matchKind &&
      canHostAuxiliarySessions &&
      hasFreshReportedSessions &&
      meta?.reportedSessionIds.has(sessionId)
    ) {
      const reportedCompatibleWithUrl =
        urlTarget.kind === 'session'
          ? meta.reportedMultiSession && meta.reportedSessionIds.has(urlTarget.sessionId)
          : urlTarget.kind === 'group'
            ? meta.reportedMultiSession
            : meta.reportedMultiSession || urlTarget.sessionId === null;
      const auxiliaryDevice =
        urlTarget.kind === 'session'
          ? urlTarget.deviceId
          : urlTarget.kind === 'companion' && !meta.reportedMultiSession
            ? (normalizeDeviceId(urlTarget.deviceId) ?? 'local')
            : null;
      if (reportedCompatibleWithUrl && isDeviceCompatible(auxiliaryDevice, targetDeviceId)) {
        matchKind =
          urlTarget.kind === 'companion' && !meta.reportedMultiSession ? 'direct' : 'navigate';
      }
    }

    if (!matchKind) continue;
    candidates.push({
      result: { window: win, matchKind },
      focused: safeIsFocused(win),
      minimized: safeIsMinimized(win),
      directMatch: matchKind !== 'navigate',
      lastFocusedOrder: meta?.lastFocusedOrder ?? 0,
    });
  }

  return pickBestCandidate(candidates);
}

export function findSecondaryWindowForGroupChat(
  target: SecondaryWindowGroupMatchTarget,
): SecondaryWindowGroupMatch | null {
  const groupId = target.groupId.trim();
  if (!groupId) return null;
  const expectedKind = target.conversationKind ?? 'group';

  const candidates: RankedWindowCandidate<SecondaryWindowGroupMatch>[] = [];

  for (const win of secondaryWindows) {
    if (win.isDestroyed()) continue;
    const meta = secondaryWindowMeta.get(win);
    const { target: urlTarget, isBooting } = parseSecondaryWindowUrlTarget(readWindowUrl(win), meta);
    if (
      urlTarget?.kind !== 'group' ||
      urlTarget.groupId !== groupId ||
      urlTarget.conversationKind !== expectedKind
    ) {
      continue;
    }
    candidates.push({
      result: { window: win, isBooting },
      focused: safeIsFocused(win),
      minimized: safeIsMinimized(win),
      directMatch: true,
      lastFocusedOrder: meta?.lastFocusedOrder ?? 0,
    });
  }

  return pickBestCandidate(candidates);
}
