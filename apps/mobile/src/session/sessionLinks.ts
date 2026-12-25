import { isSharedTaskPeer } from '@cindy/device-link';
import { BRAND_IDENTITY, allDeepLinkSchemes, buildTaskDeepLink } from '@cindy/maker-shared/brand-identity';
import type { RemoteSession } from '@/session/types';

const DEEP_LINK_SCHEMES = allDeepLinkSchemes();
export const DEEP_LINK_SCHEME_GROUP = DEEP_LINK_SCHEMES.join('|');

const SESSION_LINK_PREFIX = `${BRAND_IDENTITY.primaryScheme}://session/`;
const SESSION_LINK_PREFIXES = DEEP_LINK_SCHEMES.map((s) => `${s}://session/`);

function matchPrefix(url: string, prefixes: readonly string[]): string | null {
  for (const prefix of prefixes) {
    if (url.startsWith(prefix)) return prefix;
  }
  return null;
}

export function isCindyDeepLinkUrl(url: string): boolean {
  return typeof url === 'string' && DEEP_LINK_SCHEMES.some((s) => url.startsWith(`${s}://`));
}

export interface MobileSessionDeepLinkOptions {
  session?: Pick<RemoteSession, 'canonicalDeviceId' | 'deviceLinkDeviceId'> | null;
  deviceId?: string | null;
}

function taskLinkDevice(opts?: MobileSessionDeepLinkOptions): string | null | undefined {
  if (isSharedTaskPeer(opts?.deviceId)) return opts?.deviceId;
  const route = opts?.session?.deviceLinkDeviceId ?? opts?.deviceId;
  return isSharedTaskPeer(route) ? route : opts?.session?.canonicalDeviceId ?? route;
}

export function buildMobileSessionDeepLink(
  sessionId: string,
  opts?: MobileSessionDeepLinkOptions,
): string {
  return buildTaskDeepLink(sessionId, taskLinkDevice(opts));
}

export function buildMobileSessionMessageDeepLink(
  sessionId: string,
  messageClientId: string,
  opts?: MobileSessionDeepLinkOptions,
): string {
  if (!messageClientId) return buildMobileSessionDeepLink(sessionId, opts);
  const deviceId = taskLinkDevice(opts);
  const device = deviceId && !isSharedTaskPeer(deviceId) ? `&device=${encodeURIComponent(deviceId)}` : '';
  return `${SESSION_LINK_PREFIX}${encodeURIComponent(sessionId)}?message=${encodeURIComponent(messageClientId)}${device}`;
}

export interface SessionDeepLinkTarget {
  sessionId: string;
  messageClientId: string | null;
  deviceId: string | null;
}

export function parseSessionDeepLinkUrl(url: string): SessionDeepLinkTarget | null {
  if (typeof url !== 'string') return null;
  const prefix = matchPrefix(url, SESSION_LINK_PREFIXES);
  if (!prefix) return null;
  const rest = url.slice(prefix.length);
  const hashIdx = rest.indexOf('#');
  const noHash = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
  const queryIdx = noHash.indexOf('?');
  const rawId = (queryIdx >= 0 ? noHash.slice(0, queryIdx) : noHash).replace(/\/+$/, '');
  if (!rawId) return null;
  let sessionId: string;
  try {
    sessionId = decodeURIComponent(rawId);
  } catch {
    return null;
  }
  if (!sessionId) return null;
  let messageClientId: string | null = null;
  let deviceId: string | null = null;
  if (queryIdx >= 0) {
    const query = noHash.slice(queryIdx + 1);
    for (const pair of query.split('&')) {
      const eqIdx = pair.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = pair.slice(0, eqIdx);
      if (key !== 'message' && key !== 'device') continue;
      if (key === 'message' ? messageClientId !== null : deviceId !== null) continue;
      const rawValue = pair.slice(eqIdx + 1);
      if (!rawValue) continue;
      try {
        const decoded = decodeURIComponent(rawValue);
        if (!decoded) continue;
        if (key === 'message') messageClientId = decoded;
        else deviceId = decoded;
      } catch {
      }
    }
  }
  return { sessionId, messageClientId, deviceId };
}

export function resolveSessionLinkDeviceId({
  listedDeviceId,
  listedPhysicalDeviceId,
  linkedDeviceId,
  currentDeviceId,
  deviceIdSource,
  resourceKind,
  companionHomeDeviceId,
  isCompanionThread,
  preserveLinkedDevice,
  canonicalizeDeviceId,
}: {
  listedDeviceId?: string | null;
  listedPhysicalDeviceId?: string | null;
  linkedDeviceId?: string | null;
  currentDeviceId?: string | null;
  deviceIdSource?: string | null;
  resourceKind?: string | null;
  companionHomeDeviceId?: string | null;
  isCompanionThread?: boolean;
  preserveLinkedDevice?: boolean;
  canonicalizeDeviceId?: (id: string) => string | null;
}): string | null {
  if (linkedDeviceId && (deviceIdSource === 'mcp-app' || isSharedTaskPeer(linkedDeviceId))) return linkedDeviceId;
  if (isCompanionThread || preserveLinkedDevice) {
    if (!linkedDeviceId) return listedDeviceId || currentDeviceId || null;
    const canonical = canonicalizeDeviceId?.(linkedDeviceId);
    if (canonical && canonical !== linkedDeviceId) return canonical;
    return linkedDeviceId === listedPhysicalDeviceId ? listedDeviceId || linkedDeviceId : linkedDeviceId;
  }
  if (companionHomeDeviceId) return companionHomeDeviceId;
  if (
    resourceKind === 'bot'
    && linkedDeviceId
    && (!listedPhysicalDeviceId || listedPhysicalDeviceId !== linkedDeviceId)
  ) {
    return linkedDeviceId;
  }
  return listedDeviceId || linkedDeviceId || currentDeviceId || null;
}

export function createSessionLinkPattern(): RegExp {
  return new RegExp(SESSION_DEEP_LINK_RE_SOURCE, 'g');
}

export const SESSION_DEEP_LINK_RE_SOURCE =
  `(?:${DEEP_LINK_SCHEME_GROUP}):\\/\\/session\\/[A-Za-z0-9%~_-]+(?:\\?[A-Za-z0-9%&=~._-]*)?`;

export function trimSessionLinkMatch(match: string): string {
  return match.replace(/[.,;:!?]+$/, '');
}

const PROJECT_LINK_PREFIX = `${BRAND_IDENTITY.primaryScheme}://project/`;
const PROJECT_LINK_PREFIXES = DEEP_LINK_SCHEMES.map((s) => `${s}://project/`);

export function parseProjectDeepLinkUrl(url: string): { workingDir: string } | null {
  if (typeof url !== 'string') return null;
  const prefix = matchPrefix(url, PROJECT_LINK_PREFIXES);
  if (!prefix) return null;
  const rest = url.slice(prefix.length);
  const hashIdx = rest.indexOf('#');
  const noHash = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
  const queryIdx = noHash.indexOf('?');
  const raw = (queryIdx >= 0 ? noHash.slice(0, queryIdx) : noHash).replace(/\/+$/, '');
  if (!raw) return null;
  let workingDir: string;
  try {
    workingDir = decodeURIComponent(raw);
  } catch {
    return null;
  }
  return workingDir ? { workingDir } : null;
}

export const PROJECT_DEEP_LINK_RE_SOURCE =
  `(?:${DEEP_LINK_SCHEME_GROUP}):\\/\\/project\\/[A-Za-z0-9%~._!*-]+(?![A-Za-z0-9%~._!*('-])`;

export function createProjectLinkPattern(): RegExp {
  return new RegExp(PROJECT_DEEP_LINK_RE_SOURCE, 'g');
}

function isMarkdownEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && text.charCodeAt(cursor) === 92; cursor -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

export function findMarkdownLabelStart(text: string, closeBracketIndex: number): number {
  if (isMarkdownEscaped(text, closeBracketIndex)) return -1;
  let depth = 1;
  for (let cursor = closeBracketIndex - 1; cursor >= 0; cursor -= 1) {
    const code = text.charCodeAt(cursor);
    if (code === 10) return -1;
    if (code !== 91 && code !== 93) continue;
    if (isMarkdownEscaped(text, cursor)) continue;
    if (code === 93) depth += 1;
    else if (--depth === 0) return cursor;
  }
  return -1;
}

export function unescapeMarkdownLabelBrackets(label: string): string {
  return label.replace(/\\([[\]])/g, '$1');
}

export function projectDisplayName(workingDir: string): string {
  const trimmed = workingDir.replace(/[\\/]+$/, '');
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  const base = idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
  return base || workingDir;
}

export function shortSessionId(sessionId: string): string {
  if (sessionId.length <= 13) return sessionId;
  return `${sessionId.slice(0, 8)}…${sessionId.slice(-4)}`;
}

export function extractSessionLinkIds(text: string): string[] {
  if (!text || !SESSION_LINK_PREFIXES.some((p) => text.includes(p))) return [];
  const ids = new Set<string>();
  const pattern = createSessionLinkPattern();
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const target = parseSessionDeepLinkUrl(trimSessionLinkMatch(match[0]));
    if (target) ids.add(target.sessionId);
  }
  return [...ids];
}
