import {
  BARE_HTTP_URL_RE_SOURCE,
  clipBareHttpAutolink,
  markdownWrapMarkerFromPrefix,
} from '@cindy/maker-shared/url-text-boundary';
import {
  MESSAGE_LINK_SOURCE,
  PROJECT_DEEP_LINK_RE_SOURCE,
  parseSessionDeepLinkHref,
  parseGroupThreadLink,
  parseProjectDeepLinkHref,
  findMarkdownLabelStart,
  unescapeMarkdownLabelBrackets,
} from '@/lib/deepLink';
import { classifyMarkdownHref } from '@/lib/localPathResolver';
import { stripDeepLinkPathPrefix } from '../../../shared/deepLinkSchemes';

const URL_RE = new RegExp(`(${BARE_HTTP_URL_RE_SOURCE})`, 'g');
const IMG_PATH_RE =
  /(?:[A-Za-z]:[\\/]|\/)[^\s<>"']*?\.(?:png|jpe?g|gif|webp|svg|bmp|ico)\w*(?:[.-]\w+)*/gi;
const SESSION_URL_RE = new RegExp(MESSAGE_LINK_SOURCE, 'g');
const SESSION_MD_CLOSE_RE = new RegExp(
  `\\]\\((${MESSAGE_LINK_SOURCE})\\)`,
  'g',
);
const PROJECT_URL_RE = new RegExp(PROJECT_DEEP_LINK_RE_SOURCE, 'g');
const PROJECT_MD_CLOSE_RE = new RegExp(
  `\\]\\((${PROJECT_DEEP_LINK_RE_SOURCE})\\)`,
  'g',
);

interface DeepLinkMatchFields {
  index: number;
  length: number;
  text: string;
  href: string;
  label?: string;
}

export type LinkifyMatch =
  | { kind: 'url'; index: number; length: number; text: string }
  | { kind: 'img'; index: number; length: number; text: string }
  | ({ kind: 'session' } & DeepLinkMatchFields)
  | ({ kind: 'project' } & DeepLinkMatchFields);

function pushUrlMatch(
  matches: LinkifyMatch[],
  source: string,
  index: number,
  raw: string,
): number | null {
  const end = clipBareHttpAutolink(raw, { prefix: source.slice(0, index) });
  if (end <= 0) return null;
  const text = raw.slice(0, end);
  matches.push({
    kind: 'url',
    index,
    length: text.length,
    text,
  });
  return text.length;
}

export function findLinkifyMatches(text: string): LinkifyMatch[] {
  const matches: LinkifyMatch[] = [];
  URL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = URL_RE.exec(text)) !== null) {
    const length = pushUrlMatch(matches, text, m.index, m[0]);
    if (length != null && length < m[0].length) {
      URL_RE.lastIndex = m.index + length;
    }
  }
  IMG_PATH_RE.lastIndex = 0;
  while ((m = IMG_PATH_RE.exec(text)) !== null) {
    const raw = m[0];
    const marker = raw.endsWith('_') ? markdownWrapMarkerFromPrefix(text.slice(0, m.index)) : null;
    const path = marker && raw.endsWith(marker) ? raw.slice(0, -marker.length) : raw;
    if (classifyMarkdownHref(path) !== 'image-local') continue;
    matches.push({
      kind: 'img',
      index: m.index,
      length: path.length,
      text: path,
    });
  }
  SESSION_MD_CLOSE_RE.lastIndex = 0;
  while ((m = SESSION_MD_CLOSE_RE.exec(text)) !== null) {
    const href = m[1];
    if (!parseSessionDeepLinkHref(href) && !parseGroupThreadLink(href)) continue;
    const open = findMarkdownLabelStart(text, m.index);
    if (open < 0) continue;
    const label = unescapeMarkdownLabelBrackets(text.slice(open + 1, m.index)).trim();
    const end = m.index + m[0].length;
    matches.push({
      kind: 'session',
      index: open,
      length: end - open,
      text: text.slice(open, end),
      href,
      ...(label && label !== href ? { label } : {}),
    });
  }
  SESSION_URL_RE.lastIndex = 0;
  while ((m = SESSION_URL_RE.exec(text)) !== null) {
    const trimmed = m[0].replace(/[.,;:!?]+$/, '');
    if (!stripDeepLinkPathPrefix(trimmed, 'session/') && !parseGroupThreadLink(trimmed)) continue;
    matches.push({
      kind: 'session',
      index: m.index,
      length: trimmed.length,
      text: trimmed,
      href: trimmed,
    });
  }
  PROJECT_MD_CLOSE_RE.lastIndex = 0;
  while ((m = PROJECT_MD_CLOSE_RE.exec(text)) !== null) {
    const href = m[1];
    if (!parseProjectDeepLinkHref(href)) continue;
    const open = findMarkdownLabelStart(text, m.index);
    if (open < 0) continue;
    const label = unescapeMarkdownLabelBrackets(text.slice(open + 1, m.index)).trim();
    const end = m.index + m[0].length;
    matches.push({
      kind: 'project',
      index: open,
      length: end - open,
      text: text.slice(open, end),
      href,
      ...(label && label !== href ? { label } : {}),
    });
  }
  PROJECT_URL_RE.lastIndex = 0;
  while ((m = PROJECT_URL_RE.exec(text)) !== null) {
    const trimmed = m[0].replace(/[.,;:!?]+$/, '');
    if (!parseProjectDeepLinkHref(trimmed)) continue;
    matches.push({
      kind: 'project',
      index: m.index,
      length: trimmed.length,
      text: trimmed,
      href: trimmed,
    });
  }
  matches.sort((a, b) =>
    a.index - b.index || (a.kind === 'url' ? -1 : 1),
  );
  const accepted: LinkifyMatch[] = [];
  let cursor = 0;
  for (const candidate of matches) {
    if (candidate.index < cursor) continue;
    accepted.push(candidate);
    cursor = candidate.index + candidate.length;
  }
  return accepted;
}
