import { providerShareFavoriteSource, type ProviderShareFavoriteSource } from './modelFavorites.js';
import { PROVIDER_RUNNING_TURNS_FIELD } from './providerGroup.js';
import { providerShareIdentifier, sharedTaskDeviceId } from './protocol.js';

export const PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL = 'maker:provider-share:received-catalogs';

export type ProviderSharePickerState = 'available' | 'offline' | 'paused';

export function providerSharePickerState(share: {
  status: string;
  hostOnline?: boolean;
  standbyOnline?: boolean;
}): ProviderSharePickerState {
  if (share.status !== 'active') return 'paused';
  return share.hostOnline === true || share.standbyOnline === true ? 'available' : 'offline';
}

export const PROVIDER_SHARE_NEUTRAL_DEVICE_NAME = 'Cindy';

export const PROVIDER_SHARE_GROUP_SIZE_FIELD = 'groupSize';
const MAX_SHARE_GROUP_SIZE = 512;

export function readProviderShareGroupSize(provider: unknown): number | null {
  if (!provider || typeof provider !== 'object' || Array.isArray(provider)) return null;
  const value = (provider as Record<string, unknown>)[PROVIDER_SHARE_GROUP_SIZE_FIELD];
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_SHARE_GROUP_SIZE
    ? value
    : null;
}

export const PROVIDER_SHARE_GROUP_STATUS_REQUEST = 'includeSharedGroupStatus';
export const PROVIDER_SHARE_GROUP_STATUS_FIELD = 'groupStatus';
export const PROVIDER_SHARE_GROUP_STATES = [
  'available', 'busy', 'cooling', 'offline', 'paused', 'unavailable', 'needs-update', 'unknown',
] as const;
export type ProviderShareGroupState = typeof PROVIDER_SHARE_GROUP_STATES[number];

export function readProviderShareGroupStatus(provider: unknown): ProviderShareGroupState[] | null {
  const size = readProviderShareGroupSize(provider);
  if (size === null) return null;
  const value = (provider as Record<string, unknown>)[PROVIDER_SHARE_GROUP_STATUS_FIELD];
  if (!Array.isArray(value) || value.length !== size) return null;
  return Array.from(value, (state) => PROVIDER_SHARE_GROUP_STATES.includes(state) ? state : 'unknown');
}

export const PROVIDER_SHARE_GUEST_RUNNING_FIELD = 'guestRunning';
const MAX_SHARE_GUEST_RUNNING = 4096;

export function readProviderShareGuestRunning(provider: unknown): number | null {
  if (!provider || typeof provider !== 'object' || Array.isArray(provider)) return null;
  const value = (provider as Record<string, unknown>)[PROVIDER_SHARE_GUEST_RUNNING_FIELD];
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_SHARE_GUEST_RUNNING
    ? value
    : null;
}

export interface ProviderShareReceivedCatalog {
  agentDeviceId: string;
  shareId: string;
  providerId: string;
  providerLabel: string;
  deviceName: string;
  owner: { displayName: string; avatarUrl: string | null };
  status: 'active' | 'paused';
  hostOnline: boolean;
  favoriteSource?: ProviderShareFavoriteSource;
  catalog: unknown;
}

const MAX_SHARES = 64;

const EMAIL_LIKE = /[^\s@＠<>()[\]{},;:"'`·（），；「」【】《》“”‘’]+[@＠][^\s@＠<>()[\]{},;:"'`·（），；「」【】《》“”‘’]+/g;
const EDGE_SEPARATORS = /^[\s·•|:：\-–—/=,，、；;>]+|[\s·•|:：\-–—/=,，、；;>]+$/g;
const GENERATED_ACCOUNT_NAME = /^(?:OpenAI|Anthropic|Claude|xAI|Grok|Cindy AI)\s*·/;
const PATH_LEAD = /[\s()[\]{}"'（）<>;·•|:：\-–—=,，、；“”「」【】《》‘’]/;
const PATH_KEY_PREFIX = /(?:^|[\s()[\]{}"'（）<>;·•|:：\-–—=,，、；“”「」【】《》‘’])([A-Za-z0-9_.-]+=)$/;
const PATH_HARD_STOP = /[\r\n]/;
const PATH_SOFT_STOP = /[;>；]/;
const PATH_SEP_CHAR = /[·•|]/;
const POSIX_FIRST_INVALID = /[\s/()\]}"'）>;·•|:：，、；”」】》’]/;
const UNC_PREFIX = /^\\\\[^\\()\]}"'）>”」】》’,;；·•|\r\n]+\\/;
const WIN_ROOT_SEG_STOP = /["”」】》;；·•|>]/;
const WIN_ROOT_SEG_UNBRACKETED_STOP = /[',，、‘’]/;
const COMMA_LIKE = /[,，、]/;
const COLON_LIKE = /[:：]/;
const SEMI_LIKE = /[;；]/;
const POSIX_UNC_HOST = /^\/\/[^/\\()\]}"'）>”」】》’,;；·•|\s\r\n]+\//;
const POSIX_SPACED_CONJUNCTION = /\s(?:and|or|vs\.?|nor|with|for|&|\+|和|或|或者|与|及|跟|以及|と|または|및|또는)\s/i;
const PATH_TAG_PATTERN = /(?:^|[\s·•|:：\-–—=,，、；<)\]}）])(?:\(([^()\r\n]{1,32})\)|\[([^\][\r\n]{1,32})\]|\{([^{}\r\n]{1,32})\}|（([^（）\r\n]{1,32})）|【([^【】\r\n]{1,32})】|「([^「」\r\n]{1,32})」)$/;
const PATH_TAG_NAME = /^(?:(?:local|remote|host|dir|directory|path|file|filepath|folder|root|home|pwd|cwd|fs|disk|drive|vol|volume|mnt|mount|share|shared|smb|nfs|nas|workspace|repo|cache|tmp|temp|config|cfg|data|storage|store|log|logs|backup|bin|var|etc|opt|usr|sandbox|profile|account|本地|目录|路径|位置|文件|宿主|主目录|工作区)|(?:dir|directory|path|file|filepath|folder|root|home|cwd|workspace|profile|目录|路径|位置|文件|工作区)\s*[:=].+)$/i;
const HTTP_URL_PREFIX = /^https?:\/\//i;
const HTTP_URL_STOP = /[\s\r\n\\"'“”‘’<>?#;；·•|]/;
const HTTP_URL_STRIP_STOP = /[\s\r\n\\"'“”‘’<>·•|]/;
const URL_STRIP_MARKER = '\u0000';
const WORD_CHAR = /[\p{L}\p{N}]/u;
const SAFE_SHARED_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,255}$/;
const COPY_SUFFIX = /\s\((?:[2-9]|[1-9]\d+)\)$/;
const EMPTY_BRACKETS = /\(\s*\)|\[\s*\]|\{\s*\}|（\s*）|「\s*」|【\s*】|《\s*》|“\s*”|‘\s*’|<\s*>/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sortIdentitiesDesc(identities: readonly (string | undefined)[]): string[] {
  return identities
    .filter((identity): identity is string => typeof identity === 'string' && identity.trim().length > 0)
    .sort((left, right) => right.trim().length - left.trim().length);
}

function extractCopySuffix(label: string, sortedIdentities: readonly string[]): string {
  const match = COPY_SUFFIX.exec(label)?.[0] ?? '';
  if (!match) return '';
  const lowerLabel = label.toLowerCase();
  const lowerMatch = match.toLowerCase();
  const claimed = sortedIdentities.some((identity) => {
    const trimmed = identity.trim().toLowerCase();
    return trimmed.endsWith(lowerMatch) && lowerLabel.endsWith(trimmed);
  });
  return claimed ? '' : match;
}

function stripCompositeIdentities(value: string, sortedIdentities: readonly string[]): string {
  let out = value;
  for (const identity of sortedIdentities) {
    const trimmed = identity.trim();
    if (/[\\/]/.test(trimmed)) {
      out = out.replace(new RegExp(`${escapeRegExp(trimmed)}(?![^\\s@＠<>()\\[\\]{},;:"'\`·（），；「」【】《》“”‘’]*[@＠])`, 'gi'), ' ');
    } else if (/\s/.test(trimmed) && /[@＠]/.test(trimmed)) {
      out = out.replace(new RegExp(escapeRegExp(trimmed), 'gi'), ' ');
    }
  }
  return out;
}

function removeIdentities(label: string, sortedIdentities: readonly string[]): string {
  let out = label;
  for (const identity of sortedIdentities) {
    out = out.replace(new RegExp(escapeRegExp(identity.trim()), 'gi'), ' ');
  }
  for (const identity of sortedIdentities) {
    const value = identity.trim();
    const local = value.includes('@') ? value.slice(0, value.indexOf('@')) : '';
    if (local.length >= 3) {
      out = out.replace(new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(local)}(?![A-Za-z0-9])`, 'gi'), '$1 ');
    }
  }
  return out;
}

function stripUrlSecrets(value: string): string {
  if (!/^https?:\/\//i.test(value)) return value;
  try {
    const url = new URL(value);
    if (!url.username && !url.password && !url.search && !url.hash) return value;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return value;
  }
}

function scrubSharedProviderFields(value: unknown, depth: number, upstreamAccess = false): unknown {
  if (typeof value === 'string') return stripUrlSecrets(value);
  if (!value || typeof value !== 'object' || depth > 8) return value;
  if (Array.isArray(value)) return value.map((item) => scrubSharedProviderFields(item, depth + 1, upstreamAccess));
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== 'upstreamGuide' && !(upstreamAccess && key === 'applyUrl'))
    .map(([key, item]) => [key, scrubSharedProviderFields(item, depth + 1, key === 'upstreamAccess')]));
}

export function scrubProviderShareLabel(label: string, identities: readonly (string | undefined)[] = [], fallback = 'Provider'): string {
  const sorted = sortIdentitiesDesc(identities);
  const suffix = extractCopySuffix(label, sorted);
  const accountBound = sorted.length > 0;
  let out = stripCompositeIdentities(label.slice(0, label.length - suffix.length), sorted).replace(EMAIL_LIKE, ' ');
  out = removeIdentities(out, sorted);
  out = stripEmptyBrackets(out.replace(EMAIL_LIKE, ' ')).replace(/\s*[·•|]\s*(?=[·•|])/g, ' ').replace(EDGE_SEPARATORS, '');
  if (accountBound || GENERATED_ACCOUNT_NAME.test(out)) out = out.replace(/\s*·[\s\S]*$/, '');
  out = out.replace(EDGE_SEPARATORS, '').replace(/\s{2,}/g, ' ').trim();
  return out ? `${out}${suffix}` : fallback;
}

function isWordApostrophe(value: string, index: number): boolean {
  const ch = value[index];
  if (ch !== "'" && ch !== '’') return false;
  return index > 0 && index + 1 < value.length
    && WORD_CHAR.test(value[index - 1])
    && WORD_CHAR.test(value[index + 1]);
}

function isEscapedAt(value: string, index: number): boolean {
  let backslashes = 0;
  for (let k = index - 1; k >= 0 && value[k] === '\\'; k -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

function stripEmptyAsciiQuotes(value: string): string {
  let out = '';
  let openQuote: '"' | "'" | '' = '';
  let i = 0;
  while (i < value.length) {
    const ch = value[i];
    if ((ch === '"' || (ch === "'" && !isWordApostrophe(value, i))) && !isEscapedAt(value, i)) {
      if (!openQuote) {
        let j = i + 1;
        while (j < value.length && /\s/.test(value[j])) j += 1;
        if (j < value.length && value[j] === ch && !isEscapedAt(value, j)) {
          out += ' ';
          i = j + 1;
          continue;
        }
        openQuote = ch;
      } else if (openQuote === ch) {
        openQuote = '';
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function stripEmptyBrackets(value: string): string {
  return stripEmptyAsciiQuotes(value).replace(EMPTY_BRACKETS, ' ');
}

type SegmentSeparatorKind = 'none' | 'normal' | 'bracket-spaced';

function isAllowedSegmentSeparator(
  slice: string,
  start: number,
  cursor: number,
  ch: string,
  activeQuote: string,
  allowExplicit: boolean,
  inBracket = false,
  allowBracketSpaced = false,
): SegmentSeparatorKind {
  if (SEMI_LIKE.test(ch)) {
    if (activeQuote) return 'normal';
    const nextIsNonSpace = cursor + 1 < slice.length && !/\s/.test(slice[cursor + 1]);
    if (nextIsNonSpace && (allowExplicit || inBracket)) return 'normal';
    if (inBracket && allowExplicit && allowBracketSpaced) return 'bracket-spaced';
    return 'none';
  }
  if (ch === '>') {
    if (activeQuote) return 'normal';
    if (inBracket && allowExplicit) {
      const spaced = (cursor === start || /\s/.test(slice[cursor - 1]))
        && cursor + 1 < slice.length && /\s/.test(slice[cursor + 1]);
      if (!spaced) return 'normal';
      if (allowBracketSpaced) return 'bracket-spaced';
    }
    return 'none';
  }
  if (PATH_SEP_CHAR.test(ch)) {
    if (activeQuote) return 'normal';
    const spaced = (cursor === start || /\s/.test(slice[cursor - 1]))
      && cursor + 1 < slice.length && /\s/.test(slice[cursor + 1]);
    if (!spaced && (allowExplicit || inBracket)) return 'normal';
    if (spaced && inBracket && allowExplicit && allowBracketSpaced) return 'bracket-spaced';
    return 'none';
  }
  return 'none';
}

interface WinRootSegmentScan {
  end: number;
  balanced: boolean;
  usedBracketSpacedSep: boolean;
  usedSlashInBracket: boolean;
  closedBrackets: ClosingBracket[];
}

function hasOuterBracketsAfter(
  text: string,
  start: number,
  guardedBrackets: readonly ClosingBracket[],
  outerStack: readonly ClosingBracket[],
  outerOpen?: Record<ClosingBracket, number>,
  initialLocal: readonly ClosingBracket[] = [],
): { safe: boolean; firstOuterIndex: number } {
  const localStack = [...initialLocal];
  const outerRemaining = [...outerStack];
  const poppedOuter = new Set<ClosingBracket>();
  let innerClosed = initialLocal.length === 0;
  let firstOuterIndex = text.length;
  for (let k = start; k < text.length; k += 1) {
    const ch = text[k];
    if (PATH_HARD_STOP.test(ch)) {
      if (firstOuterIndex === text.length) firstOuterIndex = k;
      break;
    }
    const close = closingBracketFor(ch);
    if (close) {
      localStack.push(close);
      continue;
    }
    if (isClosingBracket(ch)) {
      const matched = localStack.lastIndexOf(ch);
      if (matched >= 0) {
        localStack.length = matched;
        if (localStack.length === 0) innerClosed = true;
        continue;
      }
      const isOuter = outerOpen ? outerOpen[ch] > 0 : outerRemaining.includes(ch);
      if (isOuter) {
        if (firstOuterIndex === text.length) firstOuterIndex = k;
        if (localStack.length > 0 || guardedBrackets.length === 0) break;
        if (outerRemaining[outerRemaining.length - 1] !== ch) break;
        outerRemaining.pop();
        poppedOuter.add(ch);
      }
    }
  }
  const safe = innerClosed && outerRemaining.every((bracket) =>
    !guardedBrackets.includes(bracket)
    || (poppedOuter.size > 0 && (poppedOuter.size > 1 || !poppedOuter.has(bracket))));
  return { safe, firstOuterIndex };
}

function scanWinRootSegment(
  slice: string,
  start: number,
  activeQuote = '',
  allowExplicit = false,
  allowBracketSpaced = false,
  allowSlashInBrackets = false,
): WinRootSegmentScan {
  if (start >= slice.length || /\s/.test(slice[start])) {
    return { end: start, balanced: true, usedBracketSpacedSep: false, usedSlashInBracket: false, closedBrackets: [] };
  }
  const closeQuote = activeQuote ? closingQuoteFor(activeQuote) : '';
  const brackets: ClosingBracket[] = [];
  const closedBrackets: ClosingBracket[] = [];
  let cursor = start;
  let usedBracketSpacedSep = false;
  let usedSlashInBracket = false;
  while (cursor < slice.length) {
    const ch = slice[cursor];
    if (closeQuote && ch === '\\' && cursor + 1 < slice.length && slice[cursor + 1] === closeQuote) {
      cursor += 2;
      continue;
    }
    if (ch === '\\' && allowSlashInBrackets && brackets.length > 0) {
      usedSlashInBracket = true;
      cursor += closeQuote && cursor + 1 < slice.length && slice[cursor + 1] === '\\' ? 2 : 1;
      continue;
    }
    if (ch === '\\' || ch === '/' || PATH_HARD_STOP.test(ch)) break;
    if (isWordApostrophe(slice, cursor)
      || (activeQuote && (ch === '"' || ch === '”' || ch === "'" || ch === '’') && ch !== closeQuote)) {
      cursor += 1;
      continue;
    }
    const close = ch === '“' || ch === '‘' ? '' : closingBracketFor(ch);
    if (close) {
      brackets.push(close);
      cursor += 1;
      continue;
    }
    if (isClosingBracket(ch)) {
      const matched = brackets.lastIndexOf(ch);
      if (matched < 0) {
        if (!activeQuote || ch === closeQuote) break;
        cursor += 1;
        continue;
      }
      if (!closedBrackets.includes(ch)) closedBrackets.push(ch);
      brackets.length = matched;
      cursor += 1;
      continue;
    }
    if (WIN_ROOT_SEG_STOP.test(ch)) {
      const sepKind = isAllowedSegmentSeparator(
        slice,
        start,
        cursor,
        ch,
        activeQuote,
        allowExplicit,
        brackets.length > 0,
        allowBracketSpaced,
      );
      if (sepKind !== 'none') {
        if (sepKind === 'bracket-spaced') usedBracketSpacedSep = true;
        cursor += 1;
        continue;
      }
      break;
    }
    if (brackets.length === 0 && WIN_ROOT_SEG_UNBRACKETED_STOP.test(ch)) {
      if ((activeQuote || allowExplicit) && COMMA_LIKE.test(ch)) {
        cursor += 1;
        continue;
      }
      break;
    }
    cursor += 1;
  }
  while (cursor > start && /\s/.test(slice[cursor - 1])) cursor -= 1;
  if (cursor <= start) {
    return { end: start, balanced: true, usedBracketSpacedSep: false, usedSlashInBracket: false, closedBrackets: [] };
  }
  return { end: cursor, balanced: brackets.length === 0, usedBracketSpacedSep, usedSlashInBracket, closedBrackets };
}

function isBracketScanValid(
  slice: string,
  scanEnd: number,
  balanced: boolean,
  usedExtendedBracket: boolean,
  closedBrackets: readonly ClosingBracket[],
  activeQuote: string,
  outerStack: readonly ClosingBracket[],
): boolean {
  if (!usedExtendedBracket) return true;
  if (!balanced) return false;
  if (activeQuote || outerStack.length === 0) return true;
  return hasOuterBracketsAfter(slice, scanEnd, closedBrackets, outerStack).safe;
}

function scanWinRootWithBracketFallback(
  slice: string,
  start: number,
  activeQuote: string,
  allowExplicit: boolean,
  outerStack: readonly ClosingBracket[] = [],
  allowSlashInBrackets = false,
): WinRootSegmentScan {
  const seg = scanWinRootSegment(slice, start, activeQuote, allowExplicit, allowExplicit, allowExplicit && allowSlashInBrackets);
  const usedExtended = seg.usedBracketSpacedSep || seg.usedSlashInBracket;
  if (!isBracketScanValid(slice, seg.end, seg.balanced, usedExtended, seg.closedBrackets, activeQuote, outerStack)) {
    return scanWinRootSegment(slice, start, activeQuote, allowExplicit, false, false);
  }
  return seg;
}

function advanceWinRootSlashes(slice: string, start: number, closeQuote: string): number {
  let cursor = start;
  while (cursor < slice.length && slice[cursor] === '\\') {
    if (closeQuote && cursor + 1 < slice.length && slice[cursor + 1] === closeQuote && (cursor - start) % 2 === 0) break;
    cursor += 1;
  }
  return cursor;
}

const SUBSTANTIVE_SEGMENT_CHAR = /[^\s()[\]{}（）「」【】《》“”‘’"'·•|;；>,，、:：]/;

function hasSubstantiveBracketedBackslash(segment: string, closeQuote: string): boolean {
  let sawContentBefore = false;
  const brackets: ClosingBracket[] = [];
  let sawSlashAtDepth = -1;
  let k = 0;
  while (k < segment.length) {
    const ch = segment[k];
    if (closeQuote && ch === '\\' && k + 1 < segment.length
      && (segment[k + 1] === closeQuote || segment[k + 1] === '\\')) {
      if (segment[k + 1] === '\\' && brackets.length > 0 && sawContentBefore) {
        sawSlashAtDepth = sawSlashAtDepth < 0 ? brackets.length : Math.min(sawSlashAtDepth, brackets.length);
      }
      k += 2;
      continue;
    }
    if (ch === '\\') {
      if (brackets.length > 0 && sawContentBefore) {
        sawSlashAtDepth = sawSlashAtDepth < 0 ? brackets.length : Math.min(sawSlashAtDepth, brackets.length);
      }
      k += 1;
      continue;
    }
    const close = ch === '“' || ch === '‘' ? '' : closingBracketFor(ch);
    if (close) {
      brackets.push(close);
      k += 1;
      continue;
    }
    if (isClosingBracket(ch)) {
      const matched = brackets.lastIndexOf(ch);
      if (matched >= 0) {
        brackets.length = matched;
        if (sawSlashAtDepth > brackets.length) sawSlashAtDepth = -1;
        k += 1;
        continue;
      }
    }
    if (SUBSTANTIVE_SEGMENT_CHAR.test(ch)) {
      if (sawSlashAtDepth >= 0 && brackets.length >= sawSlashAtDepth) return true;
      sawContentBefore = true;
    }
    k += 1;
  }
  return false;
}

function matchWinRootPrefix(
  slice: string,
  activeQuote = '',
  allowExplicit = false,
  outerStack: readonly ClosingBracket[] = [],
): number {
  const closeQuote = activeQuote ? closingQuoteFor(activeQuote) : '';
  const seg1Start = advanceWinRootSlashes(slice, 0, closeQuote);
  if (seg1Start === 0) return 0;
  const seg1 = scanWinRootWithBracketFallback(slice, seg1Start, activeQuote, allowExplicit, [], true);
  if (seg1.end <= seg1Start) return 0;
  if (slice[seg1.end] === '\\') {
    const seg2Start = advanceWinRootSlashes(slice, seg1.end, closeQuote);
    if (seg2Start > seg1.end) {
      const seg2 = scanWinRootWithBracketFallback(slice, seg2Start, activeQuote, allowExplicit, outerStack);
      if (seg2.end > seg2Start) return seg2.end;
    }
  }
  if (allowExplicit && seg1.usedSlashInBracket
    && isBracketScanValid(slice, seg1.end, seg1.balanced, true, seg1.closedBrackets, activeQuote, outerStack)
    && hasSubstantiveBracketedBackslash(slice.slice(seg1Start, seg1.end), closeQuote)) {
    return seg1.end;
  }
  return 0;
}

interface PosixSegmentScan {
  end: number;
  rawEnd: number;
  balanced: boolean;
  hasUnbracketedSpace: boolean;
  usedBracketSpacedSep: boolean;
  usedSlashInBracket: boolean;
  closedBrackets: ClosingBracket[];
}

function scanPosixSegment(
  slice: string,
  start: number,
  allowSpaces: boolean,
  activeQuote = '',
  allowExplicit = false,
  allowBracketSpaced = false,
  allowSlashInBrackets = false,
): PosixSegmentScan {
  if (start >= slice.length || /\s/.test(slice[start])) {
    return {
      end: start,
      rawEnd: start,
      balanced: true,
      hasUnbracketedSpace: false,
      usedBracketSpacedSep: false,
      usedSlashInBracket: false,
      closedBrackets: [],
    };
  }
  const closeQuote = activeQuote ? closingQuoteFor(activeQuote) : '';
  const brackets: ClosingBracket[] = [];
  const closedBrackets: ClosingBracket[] = [];
  let cursor = start;
  let hasUnbracketedSpace = false;
  let usedBracketSpacedSep = false;
  let usedSlashInBracket = false;
  while (cursor < slice.length) {
    const ch = slice[cursor];
    if (PATH_HARD_STOP.test(ch)) break;
    if (ch === '/') {
      if (allowSlashInBrackets && brackets.length > 0) {
        usedSlashInBracket = true;
        cursor += 1;
        continue;
      }
      break;
    }
    if (closeQuote && ch === '\\' && cursor + 1 < slice.length
      && (slice[cursor + 1] === closeQuote || slice[cursor + 1] === '\\')) {
      cursor += 2;
      continue;
    }
    if (brackets.length === 0 && /\s/.test(ch)) {
      if (!allowSpaces) break;
      hasUnbracketedSpace = true;
      cursor += 1;
      continue;
    }
    if (isWordApostrophe(slice, cursor)
      || (activeQuote && (ch === '"' || ch === '”' || ch === "'" || ch === '’') && ch !== closeQuote)) {
      cursor += 1;
      continue;
    }
    const close = ch === '“' || ch === '‘' ? '' : closingBracketFor(ch);
    if (close) {
      brackets.push(close);
      cursor += 1;
      continue;
    }
    if (isClosingBracket(ch)) {
      const matched = brackets.lastIndexOf(ch);
      if (matched < 0) {
        if (!activeQuote || ch === closeQuote) break;
        cursor += 1;
        continue;
      }
      if (!closedBrackets.includes(ch)) closedBrackets.push(ch);
      brackets.length = matched;
      cursor += 1;
      continue;
    }
    if (brackets.length > 0) {
      if (/\s/.test(ch) || COMMA_LIKE.test(ch) || COLON_LIKE.test(ch)) {
        cursor += 1;
        continue;
      }
      const sepKind = isAllowedSegmentSeparator(
        slice,
        start,
        cursor,
        ch,
        activeQuote,
        allowExplicit,
        true,
        allowBracketSpaced,
      );
      if (sepKind !== 'none') {
        if (sepKind === 'bracket-spaced') usedBracketSpacedSep = true;
        cursor += 1;
        continue;
      }
      if (POSIX_FIRST_INVALID.test(ch)) break;
      cursor += 1;
      continue;
    }
    if (COMMA_LIKE.test(ch) || COLON_LIKE.test(ch)) {
      if (allowExplicit) {
        cursor += 1;
        continue;
      }
      break;
    }
    if (isAllowedSegmentSeparator(slice, start, cursor, ch, activeQuote, allowExplicit) !== 'none') {
      cursor += 1;
      continue;
    }
    if (allowSpaces && !allowExplicit && ch === '=') break;
    if (POSIX_FIRST_INVALID.test(ch)) break;
    cursor += 1;
  }
  let end = cursor;
  while (end > start && /\s/.test(slice[end - 1])) end -= 1;
  if (end <= start) {
    return {
      end: start,
      rawEnd: start,
      balanced: true,
      hasUnbracketedSpace: false,
      usedBracketSpacedSep: false,
      usedSlashInBracket: false,
      closedBrackets: [],
    };
  }
  return {
    end,
    rawEnd: cursor,
    balanced: brackets.length === 0,
    hasUnbracketedSpace,
    usedBracketSpacedSep,
    usedSlashInBracket,
    closedBrackets,
  };
}

function scanPosixWithBracketFallback(
  slice: string,
  start: number,
  allowSpaces: boolean,
  activeQuote: string,
  allowExplicit: boolean,
  outerStack: readonly ClosingBracket[] = [],
  allowSlashInBrackets = false,
): PosixSegmentScan {
  const seg = scanPosixSegment(
    slice,
    start,
    allowSpaces,
    activeQuote,
    allowExplicit,
    allowExplicit,
    allowExplicit && allowSlashInBrackets,
  );
  const usedExtended = seg.usedBracketSpacedSep || seg.usedSlashInBracket;
  if (!isBracketScanValid(slice, seg.rawEnd, seg.balanced, usedExtended, seg.closedBrackets, activeQuote, outerStack)) {
    return scanPosixSegment(slice, start, allowSpaces, activeQuote, allowExplicit, false, false);
  }
  return seg;
}

function scanQuotedPathEnd(slice: string, start: number, activeQuote: string): number {
  const closeQuote = closingQuoteFor(activeQuote);
  let cursor = start;
  while (cursor < slice.length) {
    const ch = slice[cursor];
    if (PATH_HARD_STOP.test(ch)) break;
    if (closeQuote && ch === '\\' && cursor + 1 < slice.length
      && (slice[cursor + 1] === closeQuote || slice[cursor + 1] === '\\')) {
      cursor += 2;
      continue;
    }
    if (closeQuote && ch === closeQuote && !isWordApostrophe(slice, cursor)) break;
    cursor += 1;
  }
  while (cursor > start && /\s/.test(slice[cursor - 1])) cursor -= 1;
  return cursor;
}

function matchPosixUncPrefix(
  slice: string,
  activeQuote = '',
  allowExplicit = false,
  outerStack: readonly ClosingBracket[] = [],
): number {
  const host = POSIX_UNC_HOST.exec(slice);
  if (!host) return 0;
  const shareStart = host[0].length;
  const share = scanPosixWithBracketFallback(slice, shareStart, false, activeQuote, allowExplicit, outerStack);
  return share.end > shareStart ? share.end : 0;
}

function matchPosixMultiSegment(
  slice: string,
  allowSpacedFirst: boolean,
  activeQuote = '',
  explicitPathContext = false,
  allowExplicit = false,
  outerStack: readonly ClosingBracket[] = [],
): number {
  if (slice[0] !== '/') return 0;
  const seg1 = scanPosixWithBracketFallback(slice, 1, allowSpacedFirst, activeQuote, allowExplicit, [], true);
  if (seg1.end <= 1 || !seg1.balanced) return 0;
  const seg1Slash = activeQuote && slice[seg1.rawEnd] === '/' ? seg1.rawEnd : seg1.end;
  if (slice[seg1Slash] !== '/') return 0;
  const seg2 = scanPosixWithBracketFallback(slice, seg1Slash + 1, false, activeQuote, allowExplicit, outerStack);
  if (seg2.end <= seg1Slash + 1) return 0;
  if (seg1.hasUnbracketedSpace && !explicitPathContext) {
    const seg2Full = scanPosixWithBracketFallback(slice, seg1Slash + 1, true, activeQuote, allowExplicit, outerStack);
    const hasThird = slice[seg2Full.end] === '/'
      && scanPosixWithBracketFallback(slice, seg2Full.end + 1, false, activeQuote, allowExplicit, outerStack).end > seg2Full.end + 1;
    if (!hasThird && POSIX_SPACED_CONJUNCTION.test(slice.slice(1, seg1.end))) return 0;
  }
  return seg2.end;
}

function endsWithPathTag(out: string): boolean {
  const match = PATH_TAG_PATTERN.exec(out);
  if (!match) return false;
  const inner = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6] ?? '').trim();
  return inner.length > 0 && PATH_TAG_NAME.test(inner);
}

function scanHttpUrlEnd(
  value: string,
  start: number,
  outerOpen: Record<ClosingBracket, number>,
  stopPattern: RegExp = HTTP_URL_STOP,
): number {
  let cursor = start;
  const urlStack: ClosingBracket[] = [];
  while (cursor < value.length && !stopPattern.test(value[cursor])) {
    const ch = value[cursor];
    const close = closingBracketFor(ch);
    if (close) {
      urlStack.push(close);
      cursor += 1;
      continue;
    }
    if (isClosingBracket(ch)) {
      const matched = urlStack.lastIndexOf(ch);
      if (matched >= 0) {
        urlStack.length = matched;
        cursor += 1;
        continue;
      }
      if (outerOpen[ch] > 0 || (ch !== ')' && ch !== ']' && ch !== '}')) break;
    }
    cursor += 1;
  }
  return cursor;
}

function stripHttpUrls(value: string, replacement = ' '): string {
  const outerOpen: Record<ClosingBracket, number> = {
    ')': 0, ']': 0, '}': 0, '）': 0, '”': 0, '」': 0, '】': 0, '》': 0, '’': 0,
  };
  let out = '';
  let i = 0;
  while (i < value.length) {
    if ((!i || !/[A-Za-z0-9_]/.test(value[i - 1])) && HTTP_URL_PREFIX.test(value.slice(i))) {
      const urlEnd = scanHttpUrlEnd(value, i, outerOpen, HTTP_URL_STRIP_STOP);
      out += replacement;
      i = urlEnd;
      continue;
    }
    const ch = value[i];
    const close = closingBracketFor(ch);
    if (close) outerOpen[close] += 1;
    else if (isClosingBracket(ch)) outerOpen[ch] = Math.max(0, outerOpen[ch] - 1);
    out += ch;
    i += 1;
  }
  return out;
}

interface PathStartContext {
  afterHttpUrl?: boolean;
  afterClosingDelimiter?: boolean;
  explicitPathContext?: boolean;
  explicitKeyAssignment?: boolean;
  activeQuote?: string;
  outerStack?: readonly ClosingBracket[];
}

function matchPathStart(value: string, index: number, context: PathStartContext = {}): number {
  const prev = index > 0 ? value[index - 1] : '';
  const slice = value.slice(index);
  const activeQuote = context.activeQuote ?? '';
  const outerStack = context.outerStack ?? [];
  const explicit = Boolean(
    context.explicitPathContext
    || context.explicitKeyAssignment
    || context.afterHttpUrl
    || activeQuote
    || prev === '=',
  );
  if (/^file:\/\//i.test(slice) && (!prev || !/[A-Za-z0-9_]/.test(prev))) {
    const rest = index + 7;
    return rest < value.length && !PATH_HARD_STOP.test(value[rest]) && !PATH_SOFT_STOP.test(value[rest])
      && !PATH_SEP_CHAR.test(value[rest]) && !/[\s)}\]"'）”；」】》’]/.test(value[rest]) ? 7 : 0;
  }
  if (context.afterHttpUrl && slice[0] === '\\') {
    if (slice.startsWith('\\\\')) {
      const unc = UNC_PREFIX.exec(slice);
      if (unc) return unc[0].length;
    }
    return matchWinRootPrefix(slice, activeQuote, explicit, outerStack);
  }
  if (prev && !PATH_LEAD.test(prev)) return 0;
  if (slice.startsWith('\\\\')) {
    const unc = UNC_PREFIX.exec(slice);
    if (unc) return unc[0].length;
  }
  if (slice[0] === '\\') {
    return matchWinRootPrefix(slice, activeQuote, explicit, outerStack);
  }
  if (prev !== ':' && slice.startsWith('///')) {
    const slashes = /^\/{3,}/.exec(slice);
    if (!slashes) return 0;
    const seg = scanPosixWithBracketFallback(slice, slashes[0].length, false, activeQuote, explicit, outerStack);
    return seg.end > slashes[0].length ? seg.end : 0;
  }
  if (prev !== ':' && slice.startsWith('//')) {
    return matchPosixUncPrefix(slice, activeQuote, explicit, outerStack);
  }
  if (/^[A-Za-z]:[\\/]/.test(slice)) return 3;
  if (slice.startsWith('~/')) return 2;
  if (slice[0] === '/' && slice.length > 1) {
    if (context.afterClosingDelimiter ?? isClosingBracket(prev)) {
      return matchPosixMultiSegment(slice, true, activeQuote, explicit, explicit, outerStack);
    }
    if (slice[1] === '(') {
      const multi = matchPosixMultiSegment(slice, true, activeQuote, true, explicit, outerStack);
      if (multi > 0) return multi;
      if (context.explicitKeyAssignment || prev === '=') {
        const seg = scanPosixWithBracketFallback(slice, 1, Boolean(activeQuote), activeQuote, explicit, outerStack, true);
        if (seg.end > 1 && seg.balanced) return seg.end;
        if (activeQuote) {
          const quotedEnd = scanQuotedPathEnd(slice, 1, activeQuote);
          if (quotedEnd > 2 || (quotedEnd > 1 && slice[quotedEnd] === '/')) return quotedEnd;
        }
      }
      return 0;
    }
    const seg = scanPosixWithBracketFallback(slice, 1, Boolean(activeQuote), activeQuote, explicit, outerStack);
    if (!POSIX_FIRST_INVALID.test(slice[1])) return seg.end > 1 ? seg.end : 2;
    if (explicit) {
      const nextSlash = activeQuote && seg.end > 1 && slice[seg.rawEnd] === '/' ? seg.rawEnd : seg.end;
      if (seg.end > 2 || (seg.end > 1 && slice[nextSlash] === '/')) return nextSlash;
      const multi = matchPosixMultiSegment(slice, true, activeQuote, true, true, outerStack);
      if (multi > 0) return multi;
      if (activeQuote && context.explicitKeyAssignment && /\s/.test(slice[1])) {
        let trimmedStart = 1;
        while (trimmedStart < slice.length && !PATH_HARD_STOP.test(slice[trimmedStart]) && /\s/.test(slice[trimmedStart])) {
          trimmedStart += 1;
        }
        if (trimmedStart < slice.length && slice[trimmedStart] !== '/' && !PATH_HARD_STOP.test(slice[trimmedStart])) {
          const spacedMulti = matchPosixMultiSegment(`/${slice.slice(trimmedStart)}`, true, activeQuote, true, true, outerStack);
          if (spacedMulti > 0) return spacedMulti + trimmedStart - 1;
        }
      }
    }
  }
  return 0;
}

type ClosingBracket = ')' | ']' | '}' | '）' | '”' | '」' | '】' | '》' | '’';

function closingBracketFor(ch: string): ClosingBracket | '' {
  if (ch === '(') return ')';
  if (ch === '[') return ']';
  if (ch === '{') return '}';
  if (ch === '（') return '）';
  if (ch === '“') return '”';
  if (ch === '「') return '」';
  if (ch === '【') return '】';
  if (ch === '《') return '》';
  if (ch === '‘') return '’';
  return '';
}

function isClosingBracket(ch: string): ch is ClosingBracket {
  return ch === ')' || ch === ']' || ch === '}' || ch === '）'
    || ch === '”' || ch === '」' || ch === '】' || ch === '》' || ch === '’';
}

function closingQuoteFor(ch: string): string {
  if (ch === '"' || ch === "'") return ch;
  if (ch === '“') return '”';
  if (ch === '‘') return '’';
  return '';
}

function continuesPossessiveQuotedPath(
  value: string,
  quoteIndex: number,
  openingQuote: string,
  closingQuote: string,
): boolean {
  if (quoteIndex <= 0 || !/[\p{L}\p{N}]/u.test(value[quoteIndex - 1])) return false;
  let cursor = quoteIndex + 1;
  while (cursor < value.length && !PATH_HARD_STOP.test(value[cursor])) {
    const nextClose = value.indexOf(closingQuote, cursor);
    if (nextClose < 0) return false;
    if (openingQuote === closingQuote && /\s/.test(value[nextClose - 1])) return false;
    const between = value.slice(quoteIndex + 1, nextClose);
    if (PATH_HARD_STOP.test(between) || PATH_SOFT_STOP.test(between) || PATH_SEP_CHAR.test(between) || between.includes('=')) {
      return false;
    }
    if (openingQuote !== closingQuote && between.includes(openingQuote)) return false;
    if (/[\\/]/.test(between) && matchPathStart(` ${between.trimStart()}`, 1) === 0) return true;
    if (nextClose + 1 < value.length && !/[\s·•|;；>,，、）)\]}”」】》’]/.test(value[nextClose + 1])) {
      cursor = nextClose + 1;
      continue;
    }
    return false;
  }
  return false;
}

function shouldBreakPathAtSeparator(
  value: string,
  sepIndex: number,
  outerOpen: Record<ClosingBracket, number>,
  outerStack: readonly ClosingBracket[],
  innerStack: readonly ClosingBracket[],
): boolean {
  const rest = value.slice(sepIndex + 1);
  const scan = hasOuterBracketsAfter(rest, 0, innerStack, outerStack, outerOpen, innerStack);
  if (innerStack.length > 0 && scan.safe) return false;
  const windowText = rest.slice(0, scan.firstOuterIndex);
  for (const rawSegment of windowText.split(/\s[·•|]\s|[;>；]/)) {
    const segment = rawSegment.trim();
    if (!segment) continue;
    if (matchPathStart(` ${segment}`, 1) > 0) return true;
    if (/[\\/]/.test(segment)) return false;
  }
  return true;
}

function stripFilePaths(value: string, httpUrlMode: 'ignore' | 'preserve' | 'placeholder' = 'ignore'): string {
  let out = '';
  const outerOpen: Record<ClosingBracket, number> = {
    ')': 0, ']': 0, '}': 0, '）': 0, '”': 0, '」': 0, '】': 0, '》': 0, '’': 0,
  };
  const outerStack: ClosingBracket[] = [];
  const popOuterBracket = (ch: ClosingBracket) => {
    if (outerOpen[ch] <= 0) return;
    outerOpen[ch] -= 1;
    const matched = outerStack.lastIndexOf(ch);
    if (matched >= 0) outerStack.splice(matched, 1);
  };
  const asciiQuotes: Array<'"' | "'"> = [];
  const stripTrailingKey = () => {
    if (!out.endsWith('=')) return;
    const keyMatch = PATH_KEY_PREFIX.exec(out);
    out = out.slice(0, out.length - (keyMatch ? keyMatch[1].length : 1));
  };
  let i = 0;
  let afterHttpUrl = false;
  let inHttpUrlTail = false;
  let urlTailDepth = 0;
  let lastEndedUrlOrPath = false;
  let justClosedUrlOrPath = false;
  while (i < value.length) {
    if (httpUrlMode === 'placeholder' && value[i] === URL_STRIP_MARKER) {
      out += ' ';
      i += 1;
      afterHttpUrl = true;
      inHttpUrlTail = false;
      urlTailDepth = 0;
      lastEndedUrlOrPath = true;
      justClosedUrlOrPath = false;
      continue;
    }
    if (httpUrlMode === 'preserve' && (!i || !/[A-Za-z0-9_]/.test(value[i - 1])) && HTTP_URL_PREFIX.test(value.slice(i))) {
      const urlEnd = scanHttpUrlEnd(value, i, outerOpen);
      out += value.slice(i, urlEnd);
      i = urlEnd;
      afterHttpUrl = true;
      inHttpUrlTail = i < value.length && (value[i] === '?' || value[i] === '#');
      urlTailDepth = 0;
      lastEndedUrlOrPath = true;
      justClosedUrlOrPath = false;
      continue;
    }
    const prev = i > 0 ? value[i - 1] : '';
    const isAsciiQuote = prev === '"' || prev === "'";
    const rawClosingQuote = closingQuoteFor(prev);
    const asciiQuoteOpen = isAsciiQuote && asciiQuotes.includes(prev);
    const openingQuote = rawClosingQuote && out.endsWith(prev) && (!isAsciiQuote || asciiQuoteOpen) ? prev : '';
    const afterClosingDelimiter = isClosingBracket(prev) || (isAsciiQuote && !openingQuote);
    const explicitPathContext = justClosedUrlOrPath || (afterClosingDelimiter && endsWithPathTag(out));
    const wasAtUrlOrPath = afterHttpUrl || inHttpUrlTail || lastEndedUrlOrPath;
    const explicitKeyAssignment = prev === '=' || (Boolean(openingQuote) && out.length > 1 && PATH_KEY_PREFIX.test(out.slice(0, -1)));
    const prefixLen = matchPathStart(value, i, {
      afterHttpUrl: afterHttpUrl || inHttpUrlTail,
      afterClosingDelimiter,
      explicitPathContext,
      explicitKeyAssignment,
      activeQuote: openingQuote,
      outerStack,
    });
    afterHttpUrl = false;
    justClosedUrlOrPath = false;
    if (!prefixLen) {
      const ch = value[i];
      if (inHttpUrlTail) {
        const close = closingBracketFor(ch);
        if (close) {
          urlTailDepth += 1;
        } else if (isClosingBracket(ch)) {
          if (urlTailDepth > 0) urlTailDepth -= 1;
          else if (outerOpen[ch] > 0) inHttpUrlTail = false;
        } else if (HTTP_URL_STOP.test(ch) && ch !== '?' && ch !== '#' && ch !== '\\') {
          inHttpUrlTail = false;
        }
      }
      const close = closingBracketFor(ch);
      if (close) {
        outerOpen[close] += 1;
        outerStack.push(close);
      } else if (isClosingBracket(ch)) {
        popOuterBracket(ch);
      }
      let closedAsciiQuote = false;
      if ((ch === '"' || (ch === "'" && !isWordApostrophe(value, i)))
        && !(asciiQuotes[asciiQuotes.length - 1] === ch && isEscapedAt(value, i))) {
        const top = asciiQuotes.lastIndexOf(ch);
        if (top >= 0) {
          asciiQuotes.length = top;
          closedAsciiQuote = true;
        } else {
          asciiQuotes.push(ch);
        }
      }
      if (isClosingBracket(ch) || closedAsciiQuote) {
        if (wasAtUrlOrPath) {
          justClosedUrlOrPath = true;
          lastEndedUrlOrPath = true;
        } else {
          lastEndedUrlOrPath = false;
        }
      } else if (inHttpUrlTail) {
        lastEndedUrlOrPath = true;
      } else if (ch !== ' ' && ch !== '\t') {
        lastEndedUrlOrPath = false;
      }
      out += ch;
      i += 1;
      continue;
    }
    inHttpUrlTail = false;
    const closingQuote = openingQuote ? rawClosingQuote : '';
    if (prev === '=') stripTrailingKey();
    const stack: ClosingBracket[] = [];
    let k = i;
    while (k < i + prefixLen) {
      const ch = value[k];
      if (openingQuote && ch === '\\' && k + 1 < value.length && (value[k + 1] === closingQuote || value[k + 1] === '\\')) {
        k += 2;
        continue;
      }
      const close = ch === '“' || ch === '‘' ? '' : closingBracketFor(ch);
      if (close) {
        stack.push(close);
      } else if (isClosingBracket(ch)) {
        const matched = stack.lastIndexOf(ch);
        if (matched >= 0) stack.length = matched;
      }
      k += 1;
    }
    let j = k;
    while (j < value.length) {
      const ch = value[j];
      if (PATH_HARD_STOP.test(ch)) break;
      if (PATH_SOFT_STOP.test(ch) && !openingQuote && shouldBreakPathAtSeparator(value, j, outerOpen, outerStack, stack)) break;
      if (PATH_SEP_CHAR.test(ch)) {
        const spaced = j > i && /\s/.test(value[j - 1]) && j + 1 < value.length && /\s/.test(value[j + 1]);
        if (spaced && !openingQuote && shouldBreakPathAtSeparator(value, j, outerOpen, outerStack, stack)) break;
      }
      if (openingQuote && ch === '\\' && j + 1 < value.length && (value[j + 1] === closingQuote || value[j + 1] === '\\')) {
        j += 2;
        continue;
      }
      if (closingQuote && ch === closingQuote && stack.lastIndexOf(closingQuote as ClosingBracket) < 0) {
        if ((openingQuote !== "'" && openingQuote !== '‘')
          || j + 1 >= value.length
          || (/[\s·•|;；>,，、）)\]}”」】》’]/.test(value[j + 1])
            && !continuesPossessiveQuotedPath(value, j, openingQuote, closingQuote))) {
          break;
        }
        j += 1;
        continue;
      }
      const close = closingBracketFor(ch);
      if (close) {
        stack.push(close);
        j += 1;
        continue;
      }
      if (isClosingBracket(ch)) {
        if (stack.length > 0 && stack[stack.length - 1] === ch) {
          stack.pop();
          j += 1;
          continue;
        }
        const matched = stack.lastIndexOf(ch);
        if (matched >= 0) {
          stack.length = matched;
          j += 1;
          continue;
        }
        if (!openingQuote && outerOpen[ch] > 0) break;
      }
      j += 1;
    }
    if (openingQuote && out.endsWith(openingQuote)) {
      out = out.slice(0, out.length - 1);
      if (openingQuote === '"' || openingQuote === "'") {
        const top = asciiQuotes.lastIndexOf(openingQuote);
        if (top >= 0) asciiQuotes.length = top;
      } else if (isClosingBracket(closingQuote)) {
        popOuterBracket(closingQuote);
      }
      if (j < value.length && value[j] === closingQuote) j += 1;
      stripTrailingKey();
    }
    lastEndedUrlOrPath = true;
    justClosedUrlOrPath = Boolean(openingQuote);
    out += ' ';
    i = j;
  }
  return out;
}

export function scrubSharedQuotaLabel(
  label: unknown,
  identities: readonly (string | undefined)[] = [],
): string | null {
  if (typeof label !== 'string' || !label.trim()) return null;
  const sortedIdentities = sortIdentitiesDesc(identities);
  // eslint-disable-next-line no-control-regex
  let scrubbed = stripHttpUrls(label.replace(/[\u0000-\u001f\u007f]/g, ' '), URL_STRIP_MARKER);
  scrubbed = stripCompositeIdentities(scrubbed, sortedIdentities);
  scrubbed = stripFilePaths(scrubbed, 'placeholder').replace(EMAIL_LIKE, ' ');
  scrubbed = stripEmptyAsciiQuotes(removeIdentities(scrubbed, sortedIdentities).replace(EMAIL_LIKE, ' '));
  const parts: string[] = [];
  for (const rawPart of scrubbed.split(/[·•|]/)) {
    const part = rawPart
      .replace(EMPTY_BRACKETS, ' ')
      .replace(EDGE_SEPARATORS, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (part) parts.push(part);
  }
  const joined = parts.join(' · ').slice(0, 128).replace(EDGE_SEPARATORS, '').trim();
  return joined || null;
}

export function isSafeSharedModelId(
  value: string,
  identities: readonly (string | undefined)[] = [],
): boolean {
  const trimmed = value.trim();
  if (!SAFE_SHARED_MODEL_ID.test(trimmed)) return false;
  if (trimmed.includes('..') || trimmed.includes('//') || trimmed.includes('://') || /^[A-Za-z]:/.test(trimmed)) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  for (const raw of identities) {
    if (typeof raw !== 'string') continue;
    const identity = raw.trim().toLowerCase();
    if (!identity) continue;
    if (lower === identity || (identity.length >= 6 && lower.includes(identity))) return false;
    for (const token of identity.split(/\s+/)) {
      if ((token.length >= 3 && lower === token) || (token.length >= 6 && lower.includes(token))) return false;
    }
    const at = identity.indexOf('@');
    const local = at >= 0 ? identity.slice(0, at) : '';
    if ((local.length >= 3 && lower === local) || (local.length >= 6 && lower.includes(local))) return false;
  }
  return true;
}

export function scrubSharedPluginEngineLabel(
  label: string,
  identities: readonly (string | undefined)[] = [],
  fallback = 'Provider',
  separate = false,
  customName = false,
): string {
  const sorted = sortIdentitiesDesc(identities);
  const copySuffix = extractCopySuffix(label, sorted);
  let head = stripFilePaths(stripCompositeIdentities(label.slice(0, label.length - copySuffix.length), sorted), 'preserve');
  if (separate && /^\s*·/.test(head)) return fallback;
  if (separate && !customName) {
    head = head.replace(/\s*·[\s\S]*$/, '');
  }
  return scrubProviderShareLabel(head.trim() ? `${head}${copySuffix}` : '', identities, fallback);
}

const SEPARATE_PLUGIN_PROVIDER_SUFFIX = /~[a-z0-9]{8}$/;

export function scrubProviderShareLabelForId(providerId: string, label: string, fallback = 'Provider'): string {
  if (providerId.startsWith('acp-plugin:')) {
    return scrubSharedPluginEngineLabel(label, [], fallback, SEPARATE_PLUGIN_PROVIDER_SUFFIX.test(providerId));
  }
  return scrubProviderShareLabel(label, [], fallback);
}

function accountIdentity(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const identity = (value as { identity?: unknown }).identity;
  return typeof identity === 'string' ? identity : undefined;
}

export function scrubSharedProvider<T>(provider: T): T {
  if (!provider || typeof provider !== 'object' || Array.isArray(provider)) return provider;
  const groupSize = readProviderShareGroupSize(provider);
  const groupStatus = readProviderShareGroupStatus(provider);
  const guestRunning = readProviderShareGuestRunning(provider);
  const { subscriptionAccount, openAiAccount, subscriptionPoolAlias: _poolAlias, ...fields } = provider as Record<string, unknown>;
  delete fields.subscriptionPoolTarget;
  delete fields.subscriptionAccountKeys;
  delete fields.group;
  delete fields.customIcon;
  delete fields.customName;
  if (fields.id === 'xd' || fields.source === 'organization' || fields.logoKind === 'personal' || fields.logoKind === 'work' || (typeof fields.logoKind === 'string' && fields.logoKind.startsWith('mark-'))) delete fields.logoKind;
  delete fields[PROVIDER_RUNNING_TURNS_FIELD];
  delete fields[PROVIDER_SHARE_GROUP_SIZE_FIELD];
  delete fields[PROVIDER_SHARE_GROUP_STATUS_FIELD];
  delete fields[PROVIDER_SHARE_GUEST_RUNNING_FIELD];
  if (groupSize !== null) fields[PROVIDER_SHARE_GROUP_SIZE_FIELD] = groupSize;
  if (groupSize !== null && fields.connected === false) fields.connected = true;
  if (groupStatus !== null) fields[PROVIDER_SHARE_GROUP_STATUS_FIELD] = groupStatus;
  if (guestRunning !== null) fields[PROVIDER_SHARE_GUEST_RUNNING_FIELD] = guestRunning;
  const rest = scrubSharedProviderFields(fields, 0) as Record<string, unknown>;
  if (typeof rest.name === 'string') {
    rest.name = scrubProviderShareLabel(rest.name, [accountIdentity(subscriptionAccount), accountIdentity(openAiAccount)],
      typeof rest.id === 'string' ? rest.id : 'Provider');
  }
  return rest as T;
}

export function scrubSharedProviderCatalog<T>(catalog: T): T {
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) return catalog;
  const value = catalog as Record<string, unknown>;
  if (!Array.isArray(value.providers)) return catalog;
  return { ...value, providers: value.providers.map(scrubSharedProvider) } as T;
}

function text(value: unknown, max: number): string {
  // eslint-disable-next-line no-control-regex -- 控制字符是显式拒绝目标
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error('Invalid provider share catalog text');
  }
  return value;
}

function avatar(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

function readFavoriteSource(
  item: Record<string, unknown>,
  shareId: string,
  providerId: string,
): ProviderShareFavoriteSource | undefined {
  const raw = item.favoriteSource;
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const owner = source.owner && typeof source.owner === 'object' && !Array.isArray(source.owner)
    ? source.owner as Record<string, unknown> : {};
  const region = owner.region === 'cn' || owner.region === 'global' ? owner.region : undefined;
  if (!region) return undefined;
  try {
    const favoriteSource: ProviderShareFavoriteSource = {
      shareId: providerShareIdentifier(source.shareId),
      memberId: providerShareIdentifier(source.memberId),
      providerId: text(source.providerId, 256),
      owner: { region },
    };
    if (favoriteSource.shareId !== shareId || favoriteSource.providerId !== providerId) return undefined;
    providerShareFavoriteSource(favoriteSource);
    return favoriteSource;
  } catch {
    return undefined;
  }
}

export function parseProviderShareReceivedCatalogs(value: unknown): ProviderShareReceivedCatalog[] {
  const shares = value && typeof value === 'object' && !Array.isArray(value) ? (value as { shares?: unknown }).shares : undefined;
  if (!Array.isArray(shares)) return [];
  const out: ProviderShareReceivedCatalog[] = [];
  for (const raw of shares.slice(0, MAX_SHARES)) {
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const item = raw as Record<string, unknown>;
      const shareId = providerShareIdentifier(item.shareId);
      if (item.agentDeviceId !== `share:${shareId}`) continue;
      const owner = item.owner && typeof item.owner === 'object' ? item.owner as Record<string, unknown> : {};
      const providerId = text(item.providerId, 256);
      const favoriteSource = readFavoriteSource(item, shareId, providerId);
      out.push({
        agentDeviceId: `share:${shareId}`,
        shareId,
        providerId,
        providerLabel: scrubProviderShareLabelForId(providerId, text(item.providerLabel, 256)),
        deviceName: text(sharedTaskDeviceId(item.deviceName), 256),
        owner: { displayName: text(owner.displayName, 128), avatarUrl: avatar(owner.avatarUrl) },
        status: item.status === 'paused' ? 'paused' : 'active',
        hostOnline: item.hostOnline === true,
        ...(favoriteSource ? { favoriteSource } : {}),
        catalog: scrubSharedProviderCatalog(item.catalog ?? null),
      });
    } catch {
    }
  }
  return out;
}
