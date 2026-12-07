import { cardPrSlotKey as prSlotKey, cardPrLinkKey as githubPrKey } from '@cindy/maker-shared';
import { GHOST_CARD_ACTION_ID_RE, isGhostCardIconName, isGhostCardLinkAllowed, isGhostCardModelSelection, isGhostCardStatus, parseGhostCardProgress, type GhostCardIconName, type GhostCardModelSelection, type GhostCardStatus } from '../../shared/ghost.js';
import { readMailCard, readGhostCardSupersededBy, isLegacyMailCard, readGhostCardFormChange, readGhostCardForm, parseGhostCardFormValues, omitGhostCardFormPreview, ghostCardSessionLinkId } from '@cindy/maker-shared/ghost-card-form';
import type { GhostCardRow } from './cardService.js';
import type { TaskArchiveSnapshot } from '@cindy/maker-shared/ghost-card-task-archive';
import { createHash } from 'node:crypto';
import { REMOTE_RESOURCE_CHANGED_CHANNEL, type RemoteResourceBlock } from '@cindy/device-link';
import { managedToolMediaKind } from '@cindy/maker-shared/payload-summary';
import type { PrStatusKind, PrStatusResult } from '@cindy/maker-shared';
import { getGhostCard, listGhostSpawnCallIds, upsertGhostCard, type GhostCardRecord } from './cardStoreDb.js';
import { CARD_PR_STATUS_ATTR } from '../git-context/prRefExtractor.js';
import { recordPrRefsForCards } from '../git-context/prRefsStore.js';
import { GHOST_CARD_SPAWN_SEP, ghostCardRootCallId } from '../../shared/ghost.js';
import { assertRemoteBotInvocationAllowed } from '../device-link/remoteBotSessionBoundary.js';
import { remoteResourceRegistry, RemoteResourceRegistryError, type RemoteResourceProvider } from '../device-link/remoteResourceRegistry.js';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent, tapWindowBroadcast, getSafeDataOwnerPushStamp } from '../device-link/broadcast-tap.js';
import { GHOST_ICON_MAX_DATA_URL_BYTES, isValidGhostId } from '../../shared/ghost.js';
import { createPluginLogicalIdentity, findInstalledGhostByIdentity, findInstalledGhostByInstanceId, isGhostInstanceId } from '../../shared/pluginIdentity.js';
import { compactIconDataUrlForRemote } from './ghostIconCompaction.js';
import { parseMailAttachmentUpload, type MailAttachmentUpload } from './mailAttachmentUpload.js';

const COLLECTION = 'plugin-results';
const KIND = 'card';
/**
 * Desktop controllers that declare this primitive receive the stored, already sanitized card
 * markup in the actions block (`data.card`), so a remote task shows the same card a local one
 * does. The controller sanitizes it again before display. Mail cards keep their own projection.
 */
export const PLUGIN_CARD_HTML_PRIMITIVE = 'plugin-card-html';
/**
 * Phones that draw generic structured cards natively (status mark, segmented progress, callout,
 * details rows) declare this primitive together with `plugin-card-rich`. Only then does the desktop
 * move those parts out of the text block into `data.structured`; other phones keep the text.
 */
export const PLUGIN_CARD_STRUCTURED_PRIMITIVE = 'plugin-card-structured';

export function findGhostForRemotePluginIdentity<T extends { manifest: { id: string }; namespace?: string | null }>(
  ghosts: readonly T[], id: string,
): T | undefined {
  if (isGhostInstanceId(id) && !isValidGhostId(id)) {
    return findInstalledGhostByInstanceId(ghosts, id);
  }
  if (!id.startsWith('[')) {
    const matches = ghosts.filter((ghost) => ghost.manifest.id === id);
    return matches.length === 1 ? matches[0] : undefined;
  }
  try {
    const parsed: unknown = JSON.parse(id);
    if (!Array.isArray(parsed) || parsed.length !== 2 ||
        (parsed[0] !== null && typeof parsed[0] !== 'string') || !isValidGhostId(parsed[1])) return undefined;
    return findInstalledGhostByIdentity(ghosts, createPluginLogicalIdentity(parsed[0], parsed[1]));
  } catch {
    return undefined;
  }
}

function decodeText(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (full, entity: string) => {
    const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
    if (named[entity.toLowerCase()]) return named[entity.toLowerCase()];
    const code = entity[1]?.toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : full;
  });
}

function projectCardText(html: string, tagText: (tag: string) => string): string {
  // Repeat until nothing changes, so pieces left behind by one pass cannot join into a new tag.
  let stripped = html;
  let previous: string;
  do {
    previous = stripped;
    stripped = stripped.replace(/<[^>]+>/g, tagText);
  } while (stripped !== previous);
  return decodeText(stripped);
}

/** Sanitized card HTML to plain text: block ends become line breaks. */
function cardText(html: string, inlineLinks: boolean): string {
  return projectCardText(html, (tag) => {
    // Keep destinations and image descriptions readable without an executable link. When the
    // plugin may open links, the phone gets the link as its own control, so the text keeps only
    // the link's words instead of a raw address in front of them.
    const link = / data-ghost-link="([^"]*)"/.exec(tag)?.[1];
    const alt = /^<img\b/i.test(tag) ? / alt="([^"]*)"/.exec(tag)?.[1] : undefined;
    if (link) return inlineLinks && isGhostCardLinkAllowed(decodeText(link)) ? '' : ` ${link} `;
    if (alt) return ` ${alt} `;
    return /^(?:<br\b|<hr\b|<\/(?:p|div|h[1-4]|li|tr|section|header|footer|blockquote|pre)\b)/i.test(tag) ? '\n' : /^<\/(?:td|th)\b/i.test(tag) ? '\t' : '';
  }).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function stripStyleAndScript(html: string): string {
  let stripped = html;
  let previous: string;
  do {
    previous = stripped;
    stripped = stripped.replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  } while (stripped !== previous);
  return stripped;
}

/** Project persisted, sanitized cards into inert text and managed media. No HTML,
 * CSS, script, action IDs or host bridge crosses the remote resource boundary. */
export function projectGhostCardBlocks(html: string, options: { inlineLinks?: boolean; textHtml?: string; omitFormPreview?: boolean } = {}): RemoteResourceBlock[] {
  // Stored cards have already passed sanitizeGhostCardHtml. Re-sanitizing would
  // escape text entities a second time. This projection never interprets HTML.
  const prepare = (markup: string) => stripStyleAndScript(options.omitFormPreview ? omitGhostCardFormPreview(markup) : markup);
  const source = prepare(html);
  const blocks: RemoteResourceBlock[] = [];
  const urls = new Set<string>();
  for (const match of source.matchAll(/(?:src|data-ghost-audio|data-ghost-model)="(cindy-media:\/\/blobs\/[0-9a-f]{64}\.[a-z0-9]+)"/g)) urls.add(match[1]);
  const text = cardText(options.textHtml === undefined ? source : prepare(options.textHtml), options.inlineLinks === true);
  if (text) blocks.push({ id: 'text', primitive: 'markdown', fallbackMarkdown: text.replace(/[\\`*_{}\[\]()<>#+.!|~-]/g, '\\$&') });
  for (const url of urls) {
    const kind = managedToolMediaKind(url) ?? (/\.glb$/.test(url) ? 'file' : null);
    if (kind) blocks.push({ id: `asset-${blocks.length}`, primitive: kind, fallbackMarkdown: url, data: { url } });
  }
  return blocks;
}

const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'source', 'wbr', 'col', 'area', 'base', 'embed', 'track']);

/** Top-level elements whose opening tag matches `marker`. Sanitized HTML is balanced. */
function markedElements(html: string, marker: RegExp, accept?: (index: number, attrs: string) => boolean): Array<{ attrs: string; start: number; innerStart: number; innerEnd: number; end: number }> {
  const found: Array<{ attrs: string; start: number; innerStart: number; innerEnd: number; end: number }> = [];
  const tags = /<(\/?)([a-z][a-z0-9]*)\b([^>]*)>/gi;
  for (let open = tags.exec(html); open; open = tags.exec(html)) {
    const name = open[2].toLowerCase();
    if (open[1] || VOID_TAGS.has(name) || !marker.test(open[3]) || (accept && !accept(open.index, open[3]))) continue;
    const innerStart = tags.lastIndex;
    let depth = 1;
    for (let next = tags.exec(html); next; next = tags.exec(html)) {
      if (next[2].toLowerCase() !== name) continue;
      depth += next[1] ? -1 : 1;
      if (depth === 0) {
        found.push({ attrs: open[3], start: open.index, innerStart, innerEnd: next.index, end: tags.lastIndex });
        break;
      }
    }
  }
  return found;
}

function readAttr(attrs: string, name: string): string | undefined {
  const value = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs)?.[1];
  return value === undefined ? undefined : decodeText(value);
}

function cardLines(fragment: string): string[] {
  return cardText(fragment, true).split('\n').map((line) => line.trim()).filter(Boolean);
}

/**
 * Parts marked `data-ghost-pr-open-only="owner/repo#N"` only hold while that PR is open (following,
 * its buttons, "open"). Once the task's title-bar status says it was merged or closed, they leave the
 * phone's projection entirely (text, live label and controls), so older phones stop showing them too.
 */
export async function omitEndedPrOpenOnly(html: string, ended: (key: string) => Promise<boolean>): Promise<string> {
  const verdicts = new Map<string, Promise<boolean>>();
  const drop: Array<[number, number]> = [];
  // markedElements returns outermost matches only; look inside the ones that stay for nested marks.
  const scan = async (from: number, to: number): Promise<void> => {
    for (const el of markedElements(html.slice(from, to), /(?:^|\s)data-ghost-pr-open-only="[^"]+"/)) {
      const key = prSlotKey(readAttr(el.attrs, 'data-ghost-pr-open-only') ?? '');
      if (key) {
        if (!verdicts.has(key)) verdicts.set(key, ended(key).catch(() => false));
        if (await verdicts.get(key)) {
          drop.push([from + el.start, from + el.end]);
          continue;
        }
      }
      await scan(from + el.innerStart, from + el.innerEnd);
    }
  };
  await scan(0, html.length);
  drop.sort((x, y) => x[0] - y[0]);
  let out = html;
  for (let i = drop.length - 1; i >= 0; i -= 1) out = out.slice(0, drop[i][0]) + out.slice(drop[i][1]);
  return out;
}

/**
 * Merge buttons marked `data-ghost-pr-merge-ready="owner/repo#N"` track live PR merge readiness:
 * show them only while the PR is open and CLEAN, hide them when live status says otherwise, and fall
 * back to the plugin's initial `display:none` visibility when live status is unavailable or legacy.
 */
export async function omitUnreadyPrMergeButtons(
  html: string,
  verdict: (key: string) => Promise<'show' | 'hide' | 'fallback'>,
): Promise<string> {
  const verdicts = new Map<string, Promise<'show' | 'hide' | 'fallback'>>();
  const drop: Array<[number, number]> = [];
  for (const el of markedElements(html, /(?:^|\s)data-ghost-pr-merge-ready="[^"]+"/)) {
    const key = prSlotKey(readAttr(el.attrs, 'data-ghost-pr-merge-ready') ?? '');
    if (!key) continue;
    if (!verdicts.has(key)) verdicts.set(key, verdict(key).catch(() => 'fallback'));
    const decision = await verdicts.get(key);
    const hiddenByPlugin = /(?:^|;)\s*display\s*:\s*none\b/i.test(readAttr(el.attrs, 'style') ?? '');
    if (decision === 'hide' || (decision === 'fallback' && hiddenByPlugin)) {
      drop.push([el.start, el.end]);
    }
  }
  drop.sort((x, y) => x[0] - y[0]);
  let out = html;
  for (let i = drop.length - 1; i >= 0; i -= 1) out = out.slice(0, drop[i][0]) + out.slice(drop[i][1]);
  return out;
}

/**
 * Top-level visible text pieces inside a labelled button (e.g. a segmented option's short text
 * without "(current)", or a model picker's model name + effort/speed extras).
 */
function buttonDisplayParts(fragment: string): string[] {
  const parts: string[] = [];
  const tags = /<(\/?)([a-z][a-z0-9]*)\b([^>]*)>/gi;
  let cursor = 0;
  for (let open = tags.exec(fragment); open; open = tags.exec(fragment)) {
    const before = decodeText(fragment.slice(cursor, open.index)).trim();
    if (before) parts.push(before.slice(0, 200));
    const name = open[2].toLowerCase();
    if (open[1] || VOID_TAGS.has(name)) {
      cursor = tags.lastIndex;
      continue;
    }
    const innerStart = tags.lastIndex;
    let depth = 1;
    let end = tags.lastIndex;
    for (let next = tags.exec(fragment); next; next = tags.exec(fragment)) {
      if (next[2].toLowerCase() !== name) continue;
      depth += next[1] ? -1 : 1;
      if (depth === 0) {
        const text = cardText(fragment.slice(innerStart, next.index), true).replace(/\s+/g, ' ').trim();
        if (text) parts.push(text.slice(0, 200));
        end = tags.lastIndex;
        break;
      }
    }
    if (depth !== 0) {
      cursor = fragment.length;
      break;
    }
    cursor = end;
  }
  const tail = decodeText(fragment.slice(cursor)).trim();
  if (tail) parts.push(tail.slice(0, 200));
  return parts.slice(0, 4);
}

export interface RichCardParts {
  /** Card HTML with the structured parts' contents removed, for the text block. */
  textHtml: string;
  toggles: Map<string, { title: string; hint?: string }>;
  displayParts: Map<string, string[]>;
  live?: string;
  prStatus: Array<{ key: string; fallback: string[] }>;
  prSettings?: { title?: string; lines: string[] };
  /** Only when asked for (`plugin-card-structured` readers) and the card uses the structure hints. */
  structured?: StructuredCardParts;
}

export interface StructuredCardRow {
  status?: GhostCardStatus;
  /** Visible lines, title first. */
  lines: string[];
  /** Text marked `data-ghost-row-end` (e.g. a duration), drawn at the row's end. */
  end?: string;
  level: 1 | 2;
  /** The row is itself a control: the action id it sends. */
  action?: string;
  open?: true;
}
export type StructuredCardBlock = { row: StructuredCardRow } | { text: string } | { action: string };
/**
 * Generic structure hints (see cardSanitizer): the card's own status, a segmented progress bar
 * with its caption, a callout and the expanded details region in document order. No HTML, CSS or
 * script crosses; actions are referenced by id and still come from `items`.
 */
export interface StructuredCardParts {
  status?: GhostCardStatus;
  /** `end`: the caption's trailing text (`data-ghost-row-end`, e.g. elapsed time). */
  progress?: { segments: GhostCardStatus[]; lines: string[]; end?: string };
  callout?: string[];
  details?: StructuredCardBlock[];
}

const STRUCTURED_MAX_BLOCKS = 80;
const STRUCTURED_MAX_TEXT = 500;
const STRUCTURED_MAX_PROGRESS_LINES = 4;
const STATUS_MARK = /(?:^|\s)data-ghost-status="[^"]+"/;
const ROW_END_MARK = /(?:^|\s)data-ghost-row-end(?:=|\s|$)/;
const DETAILS_MARK = /(?:^|\s)data-ghost-details(?:=|\s|$)/;
const ROW_MARK = /(?:^|\s)data-ghost-row(?:=|\s|$)/;
const CONTROL_MARK = /(?:^|\s)data-ghost-(?:action|link|session-link)="[^"]+"/;
const DETAIL_ITEM_MARK = /(?:^|\s)data-ghost-(?:row(?:=|\s|$)|(?:action|link|session-link)="[^"]+")/;
type ProjectedControls = ReadonlyMap<number, string>;

function structuredLines(fragment: string, max: number): string[] {
  return cardLines(fragment).slice(0, max).map(line => line.slice(0, STRUCTURED_MAX_TEXT));
}

/**
 * The first `data-ghost-row-end` text of a fragment and the fragment without it. A leading
 * separator ("· 1 分") is how the plugin keeps "Lint · 1 分" on one line for older readers;
 * the phone draws the end on its own, so the separator is dropped.
 */
function splitRowEnd(inner: string): { rest: string; end: string } {
  const end = markedElements(inner, ROW_END_MARK)[0];
  return {
    rest: end ? cutRanges(inner, [[end.start, end.end]]) : inner,
    end: end ? cardLines(inner.slice(end.innerStart, end.innerEnd)).join(' ').replace(/^[·•|\s]+/, '').slice(0, 120) : '',
  };
}

function structuredControlCuts(inner: string, offset: number, controls: ProjectedControls): Array<[number, number]> {
  return markedElements(inner, CONTROL_MARK, index => controls.has(offset + index)).map(el => [el.start, el.end]);
}

function structuredRow(attrs: string, inner: string, offset: number, controls: ProjectedControls, action?: string): StructuredCardRow {
  const status = markedElements(inner, STATUS_MARK)[0];
  const cuts = structuredControlCuts(inner, offset, controls);
  if (status) cuts.push([status.start, status.end]);
  const { rest, end } = splitRowEnd(cutRanges(inner, mergeRanges(cuts)));
  const state = status ? readAttr(status.attrs, 'data-ghost-status') ?? '' : '';
  return {
    ...(isGhostCardStatus(state) ? { status: state } : {}),
    lines: structuredLines(rest, 4),
    ...(end ? { end } : {}),
    level: readAttr(attrs, 'data-ghost-row') === '2' ? 2 : 1,
    ...(action && GHOST_CARD_ACTION_ID_RE.test(action) ? { action } : {}),
    ...(readAttr(attrs, 'data-ghost-disclosure') === 'open' ? { open: true as const } : {}),
  };
}

/** The details region as rows, text lines and action references, in document order. */
function structuredDetails(inner: string, offset: number, controls: ProjectedControls): StructuredCardBlock[] {
  const blocks: StructuredCardBlock[] = [];
  const pushText = (fragment: string) => {
    for (const text of structuredLines(fragment, STRUCTURED_MAX_BLOCKS)) blocks.push({ text });
  };
  let cursor = 0;
  for (const el of markedElements(inner, DETAIL_ITEM_MARK, (index, attrs) => ROW_MARK.test(attrs) || controls.has(offset + index))) {
    pushText(inner.slice(cursor, el.start));
    cursor = el.end;
    const action = controls.get(offset + el.start);
    if (ROW_MARK.test(el.attrs)) {
      const row = structuredRow(el.attrs, inner.slice(el.innerStart, el.innerEnd), offset + el.innerStart, controls, action);
      if (row.lines.length) blocks.push({ row });
    } else if (action) {
      blocks.push({ action });
    }
  }
  pushText(inner.slice(cursor));
  return blocks.slice(0, STRUCTURED_MAX_BLOCKS);
}

function insideAny(index: number, ranges: ReadonlyArray<{ start: number; end: number }>): boolean {
  return ranges.some(range => index >= range.start && index < range.end);
}

/** Structure hints of the whole card plus the ranges whose text leaves the text block. */
function projectStructuredCardParts(source: string, controls: ProjectedControls): { parts: StructuredCardParts; cuts: Array<[number, number]> } | undefined {
  const details = markedElements(source, DETAILS_MARK);
  const progressEl = markedElements(source, /(?:^|\s)data-ghost-progress="[^"]+"/).find(el => !insideAny(el.start, details));
  const callouts = markedElements(source, /(?:^|\s)data-ghost-callout(?:=|\s|$)/).filter(el => !insideAny(el.start, details));
  // The card's own status: the first mark outside rows, progress, details and controls.
  const skip = [
    ...details, ...(progressEl ? [progressEl] : []), ...callouts,
    ...markedElements(source, /(?:^|\s)(?:data-ghost-row(?:=|\s|$)|data-ghost-action=")/),
  ];
  const statusEl = markedElements(source, STATUS_MARK).find(el => !insideAny(el.start, skip));
  const state = statusEl ? readAttr(statusEl.attrs, 'data-ghost-status') ?? '' : '';
  const segments = progressEl ? parseGhostCardProgress(readAttr(progressEl.attrs, 'data-ghost-progress') ?? '') : null;
  const parts: StructuredCardParts = {};
  const cuts: Array<[number, number]> = [];
  const innerWithoutControls = (element: { innerStart: number; innerEnd: number }): string => {
    const inner = source.slice(element.innerStart, element.innerEnd);
    return cutRanges(inner, structuredControlCuts(inner, element.innerStart, controls));
  };
  if (statusEl && isGhostCardStatus(state)) {
    parts.status = state;
    cuts.push([statusEl.innerStart, statusEl.innerEnd]);
  }
  if (progressEl && segments) {
    const { rest, end } = splitRowEnd(innerWithoutControls(progressEl));
    parts.progress = { segments, lines: structuredLines(rest, STRUCTURED_MAX_PROGRESS_LINES), ...(end ? { end } : {}) };
    cuts.push([progressEl.start, progressEl.end]);
  }
  const callout = callouts.flatMap(el => {
    const inner = innerWithoutControls(el);
    const lines = structuredLines(inner, 6);
    if (lines.length || inner.length < el.innerEnd - el.innerStart) cuts.push([el.start, el.end]);
    return lines;
  }).slice(0, 6);
  if (callout.length) parts.callout = callout;
  const detailBlocks = details.flatMap(el => structuredDetails(source.slice(el.innerStart, el.innerEnd), el.innerStart, controls)).slice(0, STRUCTURED_MAX_BLOCKS);
  if (detailBlocks.length) {
    parts.details = detailBlocks;
    for (const el of details) cuts.push([el.start, el.end]);
  }
  if (!Object.keys(parts).length) return undefined;
  // A labelled link button is drawn as a control from its label, like a labelled action button,
  // but only where links reach the phone at all; otherwise its text is the only trace of it.
  for (const el of markedElements(source, /(?:^|\s)data-ghost-link="[^"]+"/, index => controls.has(index))) {
    if (/^<button\b/i.test(source.slice(el.start)) && readAttr(el.attrs, 'aria-label')) cuts.push([el.innerStart, el.innerEnd]);
  }
  return { parts, cuts };
}

/** Sorted, non-overlapping ranges: marked elements can nest or share an element. */
function mergeRanges(ranges: ReadonlyArray<[number, number]>): Array<[number, number]> {
  const merged: Array<[number, number]> = [];
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
    const last = merged[merged.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

/** Ranges must be sorted and non-overlapping (see mergeRanges); cuts run from the back so earlier offsets stay valid. */
function cutRanges(input: string, ranges: ReadonlyArray<[number, number]>, offset = 0): string {
  let out = input;
  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    const start = Math.max(0, ranges[i][0] - offset);
    const end = Math.min(input.length, ranges[i][1] - offset);
    if (start < end) out = out.slice(0, start) + out.slice(end);
  }
  return out;
}

/**
 * Parts newer phones draw natively (they ask for the `plugin-card-rich` primitive): setting
 * switches, a live indicator, and PR status slots. Their text leaves the text block so it is
 * not shown twice; older phones keep the plain projection.
 */
export function projectRichCardParts(html: string, options: { structured?: boolean; externalLinks?: boolean; sessionLinks?: boolean } = {}): RichCardParts {
  const source = stripStyleAndScript(html);
  const cuts: Array<[number, number]> = [];
  // PR status slots and the task archive button belong to the phone's regular layout, so such cards stay on it
  // (the phone draws the structured layout only without them).
  const regularOnly = markedElements(source, /(?:^|\s)data-ghost-(?:pr-status|task-archive)="[^"]*"/).length > 0;
  const structured = options.structured && !regularOnly
    ? projectStructuredCardParts(source, new Map(cardActionElements(source, options.externalLinks ?? false, options.sessionLinks ?? false)
      .map(({ tag, id }) => [tag.index!, id])))
    : undefined;
  if (structured) cuts.push(...structured.cuts);
  const toggles = new Map<string, { title: string; hint?: string }>();
  for (const el of markedElements(source, /(?:^|\s)data-ghost-toggle="(?:on|off)"/)) {
    const action = readAttr(el.attrs, 'data-ghost-action');
    const [title, ...rest] = cardLines(source.slice(el.innerStart, el.innerEnd));
    if (action && title) toggles.set(action, { title: title.slice(0, 120), ...(rest.length ? { hint: rest.join(' ').slice(0, 240) } : {}) });
    cuts.push([el.innerStart, el.innerEnd]);
  }
  let live: string | undefined;
  for (const el of markedElements(source, /(?:^|\s)data-ghost-live-label="[^"]+"/)) {
    live ??= readAttr(el.attrs, 'data-ghost-live-label')?.slice(0, 64);
    cuts.push([el.innerStart, el.innerEnd]);
  }
  // A labelled button is drawn as its own control from that label; what is inside it (a model
  // chip, segment text) is only the desktop's picture of the same control. Keep its visible
  // pieces when they differ from aria-label so newer phones can show concise labels without
  // "(current)" or "Change model (now ...)" wrappers.
  const displayParts = new Map<string, string[]>();
  for (const el of markedElements(source, /(?:^|\s)data-ghost-action="[^"]+"/)) {
    const label = readAttr(el.attrs, 'aria-label');
    if (/^<button\b/i.test(source.slice(el.start)) && label && readAttr(el.attrs, 'data-ghost-toggle') === undefined) {
      const action = readAttr(el.attrs, 'data-ghost-action');
      if (action) {
        const inner = source.slice(el.innerStart, el.innerEnd);
        const parts = buttonDisplayParts(structured ? readControlPresentation(inner).body : inner);
        if (parts.length > 1 || (parts.length === 1 && parts[0] !== label)) displayParts.set(action, parts);
      }
      cuts.push([el.innerStart, el.innerEnd]);
    }
  }
  const prStatus: Array<{ key: string; fallback: string[] }> = [];
  for (const el of markedElements(source, /(?:^|\s)data-ghost-pr-status="[^"]+"/)) {
    const key = prSlotKey(readAttr(el.attrs, 'data-ghost-pr-status') ?? '');
    if (key) prStatus.push({ key, fallback: cardLines(source.slice(el.innerStart, el.innerEnd)).slice(0, 8) });
    cuts.push([el.innerStart, el.innerEnd]);
  }
  const merged = mergeRanges(cuts);
  // PR settings container: keep its non-button lines structured for newer phones, while leaving
  // only the short panel title in textHtml so older rich phones keep their header clean.
  let prSettings: { title?: string; lines: string[] } | undefined;
  const settingsEl = markedElements(source, /(?:^|\s)data-ghost-pr-settings="[^"]*"/)[0];
  let textHtml: string;
  if (settingsEl) {
    const title = readAttr(settingsEl.attrs, 'data-ghost-pr-settings')?.trim().slice(0, 64) || undefined;
    const innerCuts = merged.filter(([from, to]) => to > settingsEl.innerStart && from < settingsEl.innerEnd);
    const innerHtml = cutRanges(source.slice(settingsEl.innerStart, settingsEl.innerEnd), innerCuts, settingsEl.innerStart);
    prSettings = {
      ...(title ? { title } : {}),
      lines: cardLines(innerHtml).slice(0, 24),
    };
    // Cuts around the panel (e.g. structured details holding it) still apply; the panel itself leaves.
    const enclosed = merged.some(([from, to]) => from <= settingsEl.start && to >= settingsEl.end);
    const outerCuts = mergeRanges([
      ...merged.filter(([from, to]) => to <= settingsEl.start || from >= settingsEl.end || (from <= settingsEl.start && to >= settingsEl.end)),
      [settingsEl.start, settingsEl.end] as [number, number],
    ]);
    textHtml = cutRanges(source, outerCuts);
    if (title && !enclosed) {
      const safeTitle = title.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      textHtml += `<div>${safeTitle}</div>`;
    }
  } else {
    textHtml = cutRanges(source, merged);
  }
  return {
    textHtml,
    toggles,
    displayParts,
    ...(live ? { live } : {}),
    prStatus: prStatus.slice(0, 4),
    ...(prSettings ? { prSettings } : {}),
    ...(structured ? { structured: structured.parts } : {}),
  };
}

/**
 * The card's task archive button (`button[data-ghost-task-archive="owner/repo#N"]`, see cardSanitizer). It has no
 * action and no text of its own, so the plain projection never carried it; newer phones draw it from `taskArchive`.
 */
export function readTaskArchiveButton(html: string): { key: string; auto: boolean } | undefined {
  for (const match of stripStyleAndScript(html).matchAll(/<button\b([^>]*)>/gi)) {
    const key = prSlotKey(readAttr(match[1], 'data-ghost-task-archive') ?? '');
    if (key) return { key, auto: /(?:^|\s)data-ghost-task-archive-auto(?:=|\s|$)/.test(match[1]) };
  }
  return undefined;
}

export interface RemotePluginCardAction {
  id: string; label: string; prompt?: string; url?: string; disabled: boolean; submit?: boolean;
  /** Phone hints (only for `plugin-card-rich` clients). */
  primary?: true;
  selected?: true;
  toggle?: { on: boolean; title: string; hint?: string };
  /** Visible inner text parts of a labelled button (e.g. model name + effort) when distinct from `label`. */
  displayParts?: string[];
  /** Optional clear/reset action paired with a model-select button (e.g. "Follow task model"). */
  clearAction?: { id: string; label: string; selected: boolean };
  /** A link to one of this task's GitHub PRs: its current state, from the title bar's status. */
  prState?: PrStatusKind;
  /** Structured-card hints (only for `plugin-card-structured` readers). */
  icon?: GhostCardIconName;
  /** The control shows only its icon; `label` stays its accessible name. */
  iconOnly?: true;
  disclosure?: 'open' | 'closed';
  /** The control sits inside the card's expanded details region. */
  zone?: 'details';
  /** The control opens the host model picker (`data-ghost-model-select`). */
  modelSelect?: true;
}

/** The first app icon slot inside a control, and whether anything besides icon slots is visible. */
function readControlPresentation(inner: string): { body: string; icon?: GhostCardIconName } {
  const slots = markedElements(inner, /(?:^|\s)data-ghost-icon="[^"]+"/);
  const icon = slots.map(el => readAttr(el.attrs, 'data-ghost-icon') ?? '').find(isGhostCardIconName);
  return icon ? { body: cutRanges(inner, slots.map(el => [el.start, el.end])), icon } : { body: inner };
}

function findDeclaredModelClearAction(html: string, actionId: string): RemotePluginCardAction | undefined {
  if (!GHOST_CARD_ACTION_ID_RE.test(actionId)) return undefined;
  for (const match of stripStyleAndScript(html).matchAll(/<button\b([^>]*)>/gi)) {
    const attrs = match[1];
    if (/(?:^|\s)disabled(?:\s|$|=)/.test(attrs)) continue;
    const action = readAttr(attrs, 'data-ghost-action');
    if (!action || !GHOST_CARD_ACTION_ID_RE.test(action)) continue;
    if (readAttr(attrs, 'data-ghost-model-select') === undefined) continue;
    const clearAction = readAttr(attrs, 'data-ghost-model-clear-action');
    const clearLabel = readAttr(attrs, 'data-ghost-model-clear-label');
    if (clearAction === actionId && clearLabel) {
      return { id: clearAction, label: clearLabel, disabled: false };
    }
  }
  return undefined;
}

/** Input is already sanitizer-owned HTML. Only declared inert controls are projected. */
function cardActionElements(source: string, externalLinks: boolean, sessionLinks: boolean): Array<{ id: string; tag: RegExpMatchArray; action?: string; url?: string }> {
  const elements: Array<{ tag: RegExpMatchArray; action?: string; url?: string }> = [];
  for (const tag of source.matchAll(/<([a-z][a-z0-9]*)\b([^>]*)>/gi)) {
    const attrs = tag[2];
    const sessionLink = readAttr(attrs, 'data-ghost-session-link');
    const nativeSessionLink = sessionLinks && externalLinks && ghostCardSessionLinkId(sessionLink ?? '') ? sessionLink : undefined;
    const action = nativeSessionLink ? undefined : readAttr(attrs, 'data-ghost-action');
    const url = nativeSessionLink ?? readAttr(attrs, 'data-ghost-link');
    if (!(action && GHOST_CARD_ACTION_ID_RE.test(action)) && !(externalLinks && url && isGhostCardLinkAllowed(url))) continue;
    elements.push({ tag, action, url });
    if (elements.length >= 64) break;
  }
  const actionIds = new Set(elements.flatMap(({ action }) => action ? [action] : []));
  return elements.map((element, index) => {
    if (element.action) return { ...element, id: element.action };
    const prefix = `link:${index}`;
    let id = prefix;
    for (let suffix = 1; actionIds.has(id); suffix += 1) id = `${prefix}:${suffix}`;
    return { ...element, id };
  });
}

export function projectGhostCardActions(
  html: string,
  externalLinks: boolean,
  rich?: { toggles: Map<string, { title: string; hint?: string }>; displayParts?: Map<string, string[]> },
  sessionLinks = false,
  structured = false,
): RemotePluginCardAction[] {
  const source = stripStyleAndScript(html);
  const items: RemotePluginCardAction[] = [];
  const details = structured && rich ? markedElements(source, DETAILS_MARK) : [];
  for (const { id, tag: match, action, url } of cardActionElements(source, externalLinks, sessionLinks)) {
    const attrs = match[2];
    const read = (name: string) => readAttr(attrs, name);
    const after = source.slice(match.index! + match[0].length);
    const inner = after.slice(0, after.indexOf(`</${match[1]}>`) < 0 ? 256 : after.indexOf(`</${match[1]}>`));
    const presentation = structured && rich ? readControlPresentation(inner) : undefined;
    const visibleText = presentation && (presentation.icon || !action) ? cardText(presentation.body, true) : undefined;
    const label = read('aria-label') ?? (presentation?.icon ? visibleText ?? '' : projectCardText(inner, () => '').trim()).slice(0, 512);
    const disclosureState = read('data-ghost-disclosure');
    const disclosure = disclosureState === 'open' || disclosureState === 'closed' ? disclosureState : undefined;
    const hints: Partial<RemotePluginCardAction> = structured && rich ? {
      ...(presentation?.icon ? { icon: presentation.icon, ...(!visibleText ? { iconOnly: true as const } : {}) } : {}),
      ...(action && disclosure ? { disclosure } : {}),
      ...(insideAny(match.index!, details) ? { zone: 'details' as const } : {}),
      ...(action && read('data-ghost-model-select') !== undefined ? { modelSelect: true as const } : {}),
      // A link styled as the card's main step (e.g. "View failed log") is the primary control too.
      ...(!action && url && read('data-ghost-primary') !== undefined ? { primary: true as const } : {}),
    } : {};
    const toggleState = read('data-ghost-toggle');
    const toggle = rich && action && (toggleState === 'on' || toggleState === 'off') ? rich.toggles.get(action) : undefined;
    const linkText = !action && url ? visibleText?.replace(/\s+/g, ' ').slice(0, 200) : undefined;
    const parts = rich && action && !toggle ? rich.displayParts?.get(action) : linkText && linkText !== label ? [linkText] : undefined;
    const clearId = rich && action && read('data-ghost-model-select') !== undefined ? read('data-ghost-model-clear-action') : undefined;
    const clearLabel = clearId ? read('data-ghost-model-clear-label') : undefined;
    const clearAction = clearId && GHOST_CARD_ACTION_ID_RE.test(clearId) && clearLabel
      ? { id: clearId, label: clearLabel, selected: (read('data-ghost-model-select') ?? '') === '' }
      : undefined;
    items.push({ id, label: label || action || url!,
      ...(read('data-ghost-submit') === 'true' ? { submit: true } : {}),
      ...(action && read('data-ghost-prompt') !== undefined ? { prompt: read('data-ghost-prompt') } : {}),
      ...(!action && url ? { url } : {}), disabled: /(?:^|\s)disabled(?:\s|$|=)/.test(attrs),
      ...(rich && action && read('data-ghost-primary') !== undefined ? { primary: true as const } : {}),
      ...(rich && action && read('data-ghost-selected') !== undefined ? { selected: true as const } : {}),
      ...(toggle ? { toggle: { on: toggleState === 'on', ...toggle } } : {}),
      ...(parts?.length ? { displayParts: parts } : {}),
      ...(clearAction ? { clearAction } : {}),
      ...hints });
  }
  return items;
}
interface CardInteractions {
  externalLinks(ghostId: string): boolean;
  dispatch(callId: string, actionId: string, prompt: string | undefined, pageId: string, ghostId: string, controllerId: string, formValues?: Record<string, string>, formChange?: boolean, upload?: MailAttachmentUpload, modelSelection?: GhostCardModelSelection): Promise<boolean>;
}
function mailUploadAction(html: string): RemotePluginCardAction | undefined {
  const mail = readMailCard(html);
  return mail && !mail.supersededBy && ['draft', 'syncing', 'error'].includes(mail.state) && mail.fields.some(f => f.kind === 'mail-attachments')
    ? { id: `mail:attach:${mail.key}`, label: 'Attach', disabled: false, submit: true } : undefined;
}
/** Task-scoped native controls. No plugin scripts or arbitrary host bridge. */
export function createGhostCardRemoteProvider(deps: {
  readCard: (callId: string) => Promise<GhostCardRecord | null>;
  listSpawnCallIds?: typeof listGhostSpawnCallIds;
  authorize: (sessionId: string) => Promise<void>;
  captureScope: () => () => boolean;
  interactions?: CardInteractions;
  /** Same session-scoped PR status the task's title bar shows; undefined keeps the plugin's snapshot. */
  prStatus?: (
    sessionId: string,
    key: string,
    options?: { onWarmed?: () => void },
  ) => Promise<PrStatusResult | undefined>;
  /**
   * The desktop task page's archive facts: every PR linked to the task is merged (areAllTaskPrsMerged), and whether
   * an IM channel has taken the task over (only this computer can tell, so it is decided here for the phone).
   */
  taskArchive?: (
    sessionId: string,
    options?: { onWarmed?: () => void },
  ) => Promise<{ allMerged: boolean; attached: boolean }>;
  archiveStatus?: (sessionId: string) => Promise<TaskArchiveSnapshot>;
  /** Emitted once when a cold/stale background PR status warm produces updated state for this card. */
  notifyChanged?: (sessionId: string, callId: string) => void;
}): RemoteResourceProvider {
  const read = async (id: string) => {
    const valid = deps.captureScope();
    let ids: unknown;
    try { ids = JSON.parse(id); } catch { /* rejected below */ }
    if (!Array.isArray(ids) || ids.length !== 2 || !ids.every(value => typeof value === 'string' && value.length > 0 && value.length <= 128))
      throw new RemoteResourceRegistryError('NOT_FOUND', 'Card does not exist');
    const [sessionId, callId] = ids as [string, string];
    await deps.authorize(sessionId);
    const card = await deps.readCard(callId);
    if (!card || card.sessionId !== sessionId || !valid()) throw new RemoteResourceRegistryError('NOT_FOUND', 'Card does not exist');
    await deps.authorize(sessionId);
    if (!valid()) throw new RemoteResourceRegistryError('NOT_FOUND', 'Card does not exist');
    return { card, callId, valid, revision: createHash('sha256').update(card.html).digest('hex') };
  };
  return {
    collection: { id: COLLECTION, resourceKind: KIND, title: 'Plugin results' },
    async list(_context, request) {
      // Unscoped legacy catalogs stay empty. Only a known, authorized root can
      // discover its children; every later get still enforces card ownership.
      if (!request.query || !deps.listSpawnCallIds) return { collectionId: COLLECTION, revision: '1', items: [] };
      const { card, callId, valid, revision } = await read(request.query);
      if (ghostCardRootCallId(callId) !== callId) throw new RemoteResourceRegistryError('INVALID_PARAMS', 'Expected a root card');
      const prefix = callId + GHOST_CARD_SPAWN_SEP;
      const after = request.cursor;
      if (after && (!after.startsWith(prefix) || after.length > 128))
        throw new RemoteResourceRegistryError('INVALID_PARAMS', 'Invalid card cursor');
      const limit = Math.min(200, Math.max(1, Math.floor(request.limit ?? 200)));
      const ids = await deps.listSpawnCallIds(card.sessionId!, callId, card.ghostId, after, limit + 1);
      await deps.authorize(card.sessionId!);
      if (!valid()) throw new RemoteResourceRegistryError('NOT_FOUND', 'Card does not exist');
      const page = ids.slice(0, limit);
      return {
        collectionId: COLLECTION, revision,
        items: page.map(id => ({ ref: { collectionId: COLLECTION, kind: KIND, id: JSON.stringify([card.sessionId, id]) },
          display: { title: 'Plugin result' }, links: [], revision: id })),
        ...(ids.length > limit ? { nextCursor: page[page.length - 1] } : {}),
      };
    },
    async get(_context, request) {
      if (request.query === 'task-auto-archive') {
        const id = request.ref.id;
        const current = deps.captureScope();
        if (!id || id.length > 128 || !deps.archiveStatus)
          throw new RemoteResourceRegistryError('NOT_FOUND', 'Task archive status unavailable');
        await deps.authorize(id);
        if (!current()) throw new RemoteResourceRegistryError('NOT_FOUND', 'Task unavailable');
        const { status, humanRevision, hasUnmergedPr, optedOut } = await deps.archiveStatus(id);
        await deps.authorize(id);
        if (!current()) throw new RemoteResourceRegistryError('NOT_FOUND', 'Task unavailable');
        return { ref: request.ref, revision: `${status}:${humanRevision ?? ''}${hasUnmergedPr ? ':open' : ''}${optedOut ? ':off' : ''}`, display: { title: 'Task archive' }, links: [],
          blocks: [{ id: 'archive', primitive: 'plugin-card-actions', fallbackMarkdown: '', data: { archiveStatus: status, humanRevision, ...(hasUnmergedPr ? { hasUnmergedPr } : {}), ...(optedOut ? { optedOut } : {}) } }] };
      }
      const { card, callId, valid, revision } = await read(request.ref.id);
      const supportsForms = Boolean(deps.interactions) && request.client.primitives.includes('plugin-card-actions') && request.client.primitives.includes('plugin-card-forms');
      // Link addresses leave the text only when an actions block will carry them as controls; a client
      // without that primitive keeps the address in the text.
      const linksAsActions = Boolean(deps.interactions) && request.client.primitives.includes('plugin-card-actions');
      // A replaced card keeps its fallback text for older phones; newer phones hide it through supersededBy.
      const supersededBy = readGhostCardSupersededBy(card.html);
      let warmedNotified = false;
      const onWarmed = deps.notifyChanged && !supersededBy
        ? () => {
          if (warmedNotified || !valid()) return;
          warmedNotified = true;
          deps.notifyChanged!(card.sessionId!, callId);
        }
        : undefined;
      // Modern clients hide superseded cards immediately; skip PR lookups/warming for them.
      const prStatusCache = new Map<string, Promise<PrStatusResult | undefined>>();
      const readPrStatus = deps.prStatus && (!supersededBy || !linksAsActions)
        ? (key: string) => {
          let pending = prStatusCache.get(key);
          if (!pending) {
            pending = (onWarmed
              ? deps.prStatus!(card.sessionId!, key, { onWarmed })
              : deps.prStatus!(card.sessionId!, key)
            ).catch(() => undefined);
            prStatusCache.set(key, pending);
          }
          return pending;
        }
        : undefined;
      const openHtml = readPrStatus
        ? await omitEndedPrOpenOnly(card.html, async (key) => {
          const status = await readPrStatus(key);
          return status?.ok === true && (status.status === 'merged' || status.status === 'closed');
        })
        : card.html;
      const html = await omitUnreadyPrMergeButtons(openHtml, async (key) => {
        if (!readPrStatus) return 'fallback';
        const status = await readPrStatus(key);
        if (status?.ok !== true) return 'fallback';
        if (status.status === 'open' && status.mergeState === 'CLEAN') return 'show';
        if (status.status !== 'open' || status.mergeState !== undefined) return 'hide';
        return 'fallback';
      });
      const mail = readMailCard(card.html), legacyMail = isLegacyMailCard(card.html);
      const obsolete = !!supersededBy || legacyMail;
      const externalLinks = deps.interactions?.externalLinks(card.ghostId) ?? false;
      const sessionLinks = request.client.primitives.includes('plugin-card-session-links');
      const rich = Boolean(deps.interactions) && request.client.primitives.includes('plugin-card-actions') && request.client.primitives.includes('plugin-card-rich')
        ? projectRichCardParts(html, { structured: !obsolete && !mail && request.client.primitives.includes(PLUGIN_CARD_STRUCTURED_PRIMITIVE), externalLinks, sessionLinks }) : undefined;
      const textSource = rich?.textHtml ?? html;
      const blocks = supportsForms && (mail || legacyMail) ? [] : projectGhostCardBlocks(rich?.structured ? html : textSource, {
        inlineLinks: externalLinks && linksAsActions,
        omitFormPreview: supportsForms,
        ...(rich?.structured ? { textHtml: textSource } : {}),
      });
      const prStatus = rich && !supersededBy ? await Promise.all(rich.prStatus.map(async (slot) => {
        const status = await readPrStatus?.(slot.key);
        return { ...slot, ...(status?.ok ? { status } : {}) };
      })) : undefined;
      // The archive button shows only when this card's PR and every other PR of the task are merged (desktop's rule).
      // `auto` adds the leave-time auto-archive, which a task taken over by an IM channel never gets.
      const archiveButton = rich && !obsolete && deps.taskArchive ? readTaskArchiveButton(card.html) : undefined;
      const taskArchive = archiveButton ? await (async () => {
        const status = await readPrStatus?.(archiveButton.key);
        if (status?.ok !== true || status.status !== 'merged') return undefined;
        const facts = await (onWarmed
          ? deps.taskArchive!(card.sessionId!, { onWarmed })
          : deps.taskArchive!(card.sessionId!)
        ).catch(() => undefined);
        return facts?.allMerged ? { auto: archiveButton.auto && !facts.attached } : undefined;
      })() : undefined;
      const items = obsolete ? [] : await Promise.all(projectGhostCardActions(html, externalLinks, rich,
        sessionLinks, Boolean(rich?.structured)).map(async (action) => {
        const prKey = rich && action.url ? githubPrKey(action.url) : undefined;
        const status = prKey ? await readPrStatus?.(prKey) : undefined;
        const next = action.submit && !supportsForms ? { ...action, disabled: true } : action;
        return status?.ok ? { ...next, prState: status.status } : next;
      }));
      // The same markup the task's own window renders; title-bar PR states are applied by the controller.
      const markup = request.client.primitives.includes(PLUGIN_CARD_HTML_PRIMITIVE) && !mail && !legacyMail
        ? { html: card.html, height: card.height, externalLinks } : undefined;
      if (deps.interactions && request.client.primitives.includes('plugin-card-actions')) blocks.push({
        id: 'actions', primitive: 'plugin-card-actions', fallbackMarkdown: '',
        data: { pluginId: card.ghostId, revision, mail, legacyMail, ...(supersededBy && !mail ? { supersededBy } : {}), mailUpload: supportsForms && !!mailUploadAction(card.html), changeAction: supportsForms && !obsolete ? readGhostCardFormChange(card.html) : undefined, form: supportsForms ? readGhostCardForm(card.html) : null,
          ...(markup ? { card: markup } : {}),
          items,
          ...(rich?.live ? { live: rich.live } : {}),
          ...(rich?.prSettings ? { prSettings: rich.prSettings } : {}),
          ...(prStatus?.length ? { prStatus } : {}),
          ...(rich?.structured ? { structured: rich.structured } : {}),
          ...(taskArchive ? { taskArchive } : {}) },
      });
      return { ref: request.ref, display: { title: card.ghostId }, links: [], revision, blocks };
    },
    async invoke(context, request) {
      if (!deps.interactions || !request.resourceRef) throw new RemoteResourceRegistryError('UNSUPPORTED_CAPABILITY', 'Card actions unavailable');
      const { card, callId, valid, revision } = await read(request.resourceRef.id);
      if (isLegacyMailCard(card.html) || readGhostCardSupersededBy(card.html)) throw new RemoteResourceRegistryError('INVALID_PARAMS', 'Card has been replaced');
      const change = request.input?.formChange === true;
      const uploadAction = !change ? mailUploadAction(card.html) : undefined;
      const attaching = uploadAction?.id === request.actionId;
      const upload = parseMailAttachmentUpload(request.input?.mailAttachment);
      if (attaching ? !upload : request.input?.mailAttachment !== undefined)
        throw new RemoteResourceRegistryError('INVALID_PARAMS', 'Invalid mail attachment');
      // A choice from the card's model menu, relative to this computer. The dispatcher accepts it only
      // for a button that declares the menu and only when this computer can run that model.
      const modelSelection = request.input?.modelSelection;
      if (modelSelection !== undefined && (change || attaching || !isGhostCardModelSelection(modelSelection)))
        throw new RemoteResourceRegistryError('INVALID_PARAMS', 'Invalid model selection');
      const action = change && readGhostCardFormChange(card.html) === request.actionId
        ? { id: request.actionId, submit: true, disabled: false, prompt: undefined }
        : change ? undefined : attaching ? uploadAction
          : projectGhostCardActions(card.html, false).find(item => item.id === request.actionId && !item.url)
            ?? (modelSelection === undefined ? findDeclaredModelClearAction(card.html, request.actionId) : undefined);
      const input = request.input ?? {};
      const form = readGhostCardForm(card.html);
      const values = input.formValues === undefined ? null : parseGhostCardFormValues(input.formValues);
      if (action?.submit ? (!form || !values || Object.keys(values).length !== form.length || form.some(field => !(field.name in values))) : input.formValues !== undefined)
        throw new RemoteResourceRegistryError('INVALID_PARAMS', 'Card form is unavailable or incomplete');
      if (!action || action.disabled || (!change && input.revision !== revision && !(action?.submit && input.formKey && input.formKey === readGhostCardFormChange(card.html))) || typeof input.pageId !== 'string'
        || (action.prompt !== undefined && (typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 2000))
        || (action.prompt === undefined && input.prompt !== undefined) || !valid())
        throw new RemoteResourceRegistryError('INVALID_PARAMS', 'Card action is no longer available');
      // A model choice never comes with an autosave or an upload (rejected above).
      const extra: [boolean?, MailAttachmentUpload?, GhostCardModelSelection?] = upload ? [false, upload] : change ? [true]
        : modelSelection !== undefined ? [undefined, undefined, modelSelection as GhostCardModelSelection] : [];
      const delivered = await deps.interactions.dispatch(callId, action.id, input.prompt as string | undefined, input.pageId, card.ghostId, context.controllerDeviceId, values ?? undefined, ...extra);
      if (!valid() || !delivered) throw new RemoteResourceRegistryError('INTERNAL', 'Card action could not be delivered');
      return { effects: [] };
    },
  };
}

let registered = false;
export function registerGhostCardRemoteProvider(
  readIdentity: (id: string) => { name: string; iconDataUrl?: string } | undefined,
  interactions?: CardInteractions,
  prStatus?: (
    sessionId: string,
    key: string,
    options?: { onWarmed?: () => void },
  ) => Promise<PrStatusResult | undefined>,
  taskArchive?: (
    sessionId: string,
    options?: { onWarmed?: () => void },
  ) => Promise<{ allMerged: boolean; attached: boolean }>,
  archiveStatus?: (sessionId: string) => Promise<TaskArchiveSnapshot>,
): void {
  if (registered) return;
  remoteResourceRegistry.register(createGhostCardRemoteProvider({
    readCard: getGhostCard,
    listSpawnCallIds: listGhostSpawnCallIds,
    interactions,
    prStatus,
    taskArchive,
    archiveStatus,
    notifyChanged: notifyGhostCardRemoteChanged,
    authorize: (sessionId) => assertRemoteBotInvocationAllowed([sessionId]),
    captureScope: () => { const scope = captureDataOwnerBroadcastScope(); return () => isDataOwnerBroadcastScopeCurrent(scope); },
  }));
  remoteResourceRegistry.register(createPluginIdentityRemoteProvider({
    readIdentity,
    authorize: (sessionId) => assertRemoteBotInvocationAllowed([sessionId]),
    captureScope: () => { const scope = captureDataOwnerBroadcastScope(); return () => isDataOwnerBroadcastScopeCurrent(scope); },
  }));
  registered = true;
}

export function notifyGhostCardRemoteChanged(sessionId: string | null, callId: string): void {
  if (!sessionId) return;
  tapWindowBroadcast(REMOTE_RESOURCE_CHANGED_CHANNEL, {
    sessionId,
    collectionId: COLLECTION,
    resourceRefs: [{ collectionId: COLLECTION, kind: KIND, id: JSON.stringify([sessionId, callId]) }],
  }, getSafeDataOwnerPushStamp());
}

/** Invalidate only after the new version is readable, and retain the write's owner. */
export async function persistGhostCardWithRemoteChange(row: GhostCardRow): Promise<void> {
  const scope = captureDataOwnerBroadcastScope();
  await upsertGhostCard(row);
  if (!isDataOwnerBroadcastScopeCurrent(scope)) return;
  notifyGhostCardRemoteChanged(row.sessionId, row.callId);
  // 卡片声明了 PR 就登记到所属任务(顶栏 PR 标签、卡片实时状态都靠这份关联);不阻塞出卡。
  if (row.sessionId && row.html.includes(CARD_PR_STATUS_ATTR)) void recordPrRefsForCards(row.sessionId);
}


/** Public identity only; never exposes the installed manifest, credentials or local paths. */
export function createPluginIdentityRemoteProvider(deps: {
  readIdentity: (id: string) => { name: string; iconDataUrl?: string } | undefined;
  authorize: (sessionId: string) => Promise<void>;
  captureScope: () => () => boolean;
}): RemoteResourceProvider {
  const collectionId = 'plugin-identities';
  return {
    collection: { id: collectionId, resourceKind: 'plugin', title: 'Plugins' },
    async list() { return { collectionId, revision: '1', items: [] }; },
    async get(_context, request) {
      const valid = deps.captureScope();
      let ids: unknown;
      try { ids = JSON.parse(request.ref.id); } catch { /* validated below */ }
      if (!Array.isArray(ids) || ids.length !== 2 ||
          typeof ids[0] !== 'string' || ids[0].length === 0 || ids[0].length > 128 ||
          typeof ids[1] !== 'string' || ids[1].length === 0 || ids[1].length > 320) {
        throw new RemoteResourceRegistryError('NOT_FOUND', 'Plugin not found');
      }
      await deps.authorize(ids[0]);
      if (!valid()) throw new RemoteResourceRegistryError('NOT_FOUND', 'Plugin not found');
      const identity = deps.readIdentity(ids[1]);
      if (!identity) throw new RemoteResourceRegistryError('NOT_FOUND', 'Plugin not found');
      const icon = await compactIconDataUrlForRemote(identity.iconDataUrl);
      if (!valid()) throw new RemoteResourceRegistryError('NOT_FOUND', 'Plugin not found');
      const blocks: RemoteResourceBlock[] = icon && icon.length <= GHOST_ICON_MAX_DATA_URL_BYTES && /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(icon)
        ? [{ id: 'icon', primitive: 'image', fallbackMarkdown: '', data: { url: icon } }] : [];
      return { ref: request.ref, display: { title: identity.name }, links: [], blocks,
        revision: createHash('sha256').update(JSON.stringify([identity.name, blocks])).digest('hex') };
    },
  };
}
