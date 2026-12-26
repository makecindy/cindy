import { GROUP_THREAD_LINK_SOURCE, parseGroupThreadLink } from '../../shared/groupThreadLink';
import {
  DEEP_LINK_URL_PREFIX,
  DEEP_LINK_SCHEME_RE_GROUP,
  buildTaskDeepLink,
  stripDeepLinkPathPrefix,
} from '../../shared/deepLinkSchemes';

const URL_PREFIX = DEEP_LINK_URL_PREFIX;
const SESSION_PREFIX = `${URL_PREFIX}session/`;

export function chatMessageRoute(target: {
  groupId: string;
  messageId: string;
  threadRootId?: string;
  conversationKind?: 'direct';
}): string {
  const search = new URLSearchParams({ messageId: target.messageId });
  if (target.threadRootId) search.set('threadRootId', target.threadRootId);
  if (target.conversationKind === 'direct') search.set('conversationKind', 'direct');
  return `/bots/groups/${encodeURIComponent(target.groupId)}?${search}`;
}

export interface SessionDeepLinkOptions {
  deviceId?: string | null;
}

function sessionDeepLinkQuery(
  opts: SessionDeepLinkOptions | undefined,
  messageClientId?: string,
): string {
  const pairs: string[] = [];
  if (messageClientId) pairs.push(`message=${encodeURIComponent(messageClientId)}`);
  if (opts?.deviceId) pairs.push(`device=${encodeURIComponent(opts.deviceId)}`);
  return pairs.length > 0 ? `?${pairs.join('&')}` : '';
}

export function buildSessionDeepLink(sessionId: string, opts?: SessionDeepLinkOptions): string {
  return buildTaskDeepLink(sessionId, opts?.deviceId);
}

export function buildSessionMessageDeepLink(
  sessionId: string,
  messageClientId: string,
  opts?: SessionDeepLinkOptions,
): string {
  return `${SESSION_PREFIX}${encodeURIComponent(sessionId)}${sessionDeepLinkQuery(opts, messageClientId)}`;
}

export function strictEncodeURIComponent(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function buildProjectDeepLink(workingDir: string): string {
  return `${URL_PREFIX}project/${strictEncodeURIComponent(workingDir)}`;
}

export { parseGroupThreadLink };

export const SESSION_DEEP_LINK_RE_SOURCE =
  `${DEEP_LINK_SCHEME_RE_GROUP}:\\/\\/session\\/[A-Za-z0-9%~_-]+(?:\\?[A-Za-z0-9%&=~._-]*)?`;

export const PROJECT_DEEP_LINK_RE_SOURCE =
  `${DEEP_LINK_SCHEME_RE_GROUP}:\\/\\/project\\/[A-Za-z0-9%~._!*-]+(?![A-Za-z0-9%~._!*('-])`;

function isMarkdownEscaped(text: string, idx: number): boolean {
  let backslashes = 0;
  for (let i = idx - 1; i >= 0 && text.charCodeAt(i) === 92 ; i--) backslashes++;
  return backslashes % 2 === 1;
}

export function findMarkdownLabelStart(text: string, closeBracketIdx: number): number {
  if (isMarkdownEscaped(text, closeBracketIdx)) return -1;
  let depth = 1;
  for (let i = closeBracketIdx - 1; i >= 0; i--) {
    const ch = text.charCodeAt(i);
    if (ch === 10 ) return -1;
    if (ch !== 93 && ch !== 91 ) continue;
    if (isMarkdownEscaped(text, i)) continue;
    if (ch === 93) depth++;
    else {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function unescapeMarkdownLabelBrackets(label: string): string {
  return label.replace(/\\([[\]])/g, '$1');
}

export interface SessionDeepLinkTarget {
  sessionId: string;
  messageClientId: string | null;
  deviceId: string | null;
}

export const MESSAGE_LINK_SOURCE =
  `(?:${SESSION_DEEP_LINK_RE_SOURCE}|${GROUP_THREAD_LINK_SOURCE}(?![a-zA-Z0-9_~%/?#&=+-]))`;

export function parseSessionDeepLinkHref(href: string): SessionDeepLinkTarget | null {
  const rest = stripDeepLinkPathPrefix(href, 'session/');
  if (rest === null) return null;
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

export function parseProjectDeepLinkHref(href: string): { workingDir: string } | null {
  const rest = stripDeepLinkPathPrefix(href, 'project/');
  if (rest === null) return null;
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

export function projectDisplayName(workingDir: string): string {
  const trimmed = workingDir.replace(/[\\/]+$/, '');
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  const base = idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
  return base || workingDir;
}
