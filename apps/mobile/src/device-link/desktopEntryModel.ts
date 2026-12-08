import type { RemoteResourceAvatar } from '@cindy/device-link';

export interface CompanionDesktopEntryTarget {
  kind: 'companion';
  deviceId: string;
  collectionId: string;
  companionId: string;
}

export type DesktopEntryTarget = { kind: 'new-task' } | CompanionDesktopEntryTarget;

export interface CompanionDesktopEntryLink extends CompanionDesktopEntryTarget {
  sessionId: string;
}

export type ParsedDesktopEntryLink = { kind: 'new-task' } | CompanionDesktopEntryLink;

export const NEW_TASK_DESKTOP_ENTRY_ID = 'cindy.desktop-entry.new-task';
const COMPANION_DESKTOP_ENTRY_ID_PREFIX = 'cindy.desktop-entry.companion.';
const IDENTITY_SEPARATOR = '\u001f';
export const DESKTOP_ENTRY_MARKER = 'desktopEntry';
export const DESKTOP_ENTRY_TITLE_MAX = 12;
type GraphemeSegmenter = { segment(input: string): Iterable<{ segment: string }> };
const SegmenterConstructor = (Intl as unknown as {
  Segmenter?: new (locales?: string, options?: { granularity: 'grapheme' }) => GraphemeSegmenter;
}).Segmenter;
const graphemeSegmenter = SegmenterConstructor
  ? new SegmenterConstructor(undefined, { granularity: 'grapheme' })
  : null;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ID_PART_MAX = 256;

export function desktopEntryId(target: DesktopEntryTarget): string {
  if (target.kind === 'new-task') return NEW_TASK_DESKTOP_ENTRY_ID;
  const identity = [target.deviceId, target.collectionId, target.companionId].join(IDENTITY_SEPARATOR);
  return `${COMPANION_DESKTOP_ENTRY_ID_PREFIX}${encodeURIComponent(identity)}`;
}

export function newTaskDesktopEntryUrl(scheme: string): string {
  return `${scheme}://sessions/new?${DESKTOP_ENTRY_MARKER}=1`;
}

export function companionDesktopEntryUrl(link: CompanionDesktopEntryLink, scheme: string): string {
  const query = [
    `${DESKTOP_ENTRY_MARKER}=1`,
    `deviceId=${encodeURIComponent(link.deviceId)}`,
    `resourceCollectionId=${encodeURIComponent(link.collectionId)}`,
    `resourceId=${encodeURIComponent(link.companionId)}`,
    'resourceKind=bot',
  ].join('&');
  return `${scheme}://sessions/${encodeURIComponent(link.sessionId)}?${query}`;
}

export function desktopEntryDestinationUrl(entry: ParsedDesktopEntryLink, scheme: string): string {
  return entry.kind === 'new-task'
    ? newTaskDesktopEntryUrl(scheme)
    : companionDesktopEntryUrl(entry, scheme);
}

export function parseDesktopEntryLink(input: string): ParsedDesktopEntryLink | null {
  const raw = input.trim();
  if (!raw) return null;
  const withoutScheme = raw.replace(/^[a-zA-Z][\w+.-]*:\/\//, '');
  const withoutFragment = withoutScheme.split('#')[0];
  const queryIndex = withoutFragment.indexOf('?');
  const rawPath = queryIndex < 0 ? withoutFragment : withoutFragment.slice(0, queryIndex);
  const query = queryIndex < 0 ? '' : withoutFragment.slice(queryIndex + 1);
  const params = parseQuery(query);
  if (params.get(DESKTOP_ENTRY_MARKER) !== '1') return null;
  const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  if (path === '/sessions/new') return { kind: 'new-task' };
  const match = /^\/sessions\/([^/]+)$/.exec(path);
  if (!match) return null;
  const sessionId = safeDecode(match[1]);
  if (!sessionId || !SESSION_ID.test(sessionId)) return null;
  const deviceId = params.get('deviceId');
  const collectionId = params.get('resourceCollectionId');
  const companionId = params.get('resourceId');
  if (params.get('resourceKind') !== 'bot') return null;
  if (!validIdentityPart(deviceId) || !validIdentityPart(collectionId) || !validIdentityPart(companionId)) return null;
  return { kind: 'companion', sessionId, deviceId, collectionId, companionId };
}

function validIdentityPart(value: string | undefined): value is string {
  return !!value && value.length <= ID_PART_MAX;
}

function parseQuery(query: string): Map<string, string> {
  const params = new Map<string, string>();
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const equals = pair.indexOf('=');
    const key = safeDecode(equals < 0 ? pair : pair.slice(0, equals));
    const value = safeDecode(equals < 0 ? '' : pair.slice(equals + 1));
    if (!key || value === null) continue;
    if (!params.has(key)) params.set(key, value);
  }
  return params;
}

function safeDecode(value: string): string | null {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return null;
  }
}

export function desktopEntryTitle(value: string | null | undefined, fallback: string): string {
  const normalized = (value ?? '').replace(/\s+/g, ' ').trim();
  const source = normalized || fallback.replace(/\s+/g, ' ').trim() || 'Cindy';
  const points = graphemes(source);
  if (points.length <= DESKTOP_ENTRY_TITLE_MAX) return source;
  return `${points.slice(0, DESKTOP_ENTRY_TITLE_MAX - 1).join('').trimEnd()}…`;
}

function graphemes(value: string): string[] {
  return graphemeSegmenter
    ? Array.from(graphemeSegmenter.segment(value), (part) => part.segment)
    : Array.from(value);
}

export type DesktopEntryAvatar = Partial<Pick<RemoteResourceAvatar, 'kind' | 'value' | 'fallbackText' | 'color'>>;

export function desktopEntryGlyph(
  avatar: DesktopEntryAvatar | null | undefined,
  name: string,
): string {
  const emoji = avatar?.kind === 'emoji' ? avatar.value?.trim() : '';
  if (emoji) return graphemes(emoji)[0] ?? '';
  const fallback = avatar?.fallbackText?.trim();
  if (fallback) return graphemes(fallback)[0] ?? '';
  const first = graphemes(name.trim())[0] ?? '';
  return first.toUpperCase();
}

export function desktopEntryAvatarSignature(
  avatar: DesktopEntryAvatar | null | undefined,
  name: string,
): string {
  const glyph = desktopEntryGlyph(avatar, name);
  if (!avatar && !glyph) return '';
  return [avatar?.kind ?? '', avatar?.value ?? '', avatar?.color ?? '', glyph].join(':');
}
