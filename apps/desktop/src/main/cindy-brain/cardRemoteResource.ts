import { decodeText, stripStyleAndScript, readAttr, readTaskArchiveButton } from './cardHtmlRead.js';
import { parsePluginChatMessageLink } from '../../shared/pluginChatMessageLink.js';
export { readTaskArchiveButton } from './cardHtmlRead.js';
import { cardPrSlotKey as prSlotKey, cardPrLinkKey as githubPrKey } from '@cindy/maker-shared';
import { GHOST_CARD_ACTION_ID_RE, isGhostCardIconName, isGhostCardLinkAllowed, isGhostCardModelSelection, isGhostCardStatus, parseGhostCardProgress, type GhostCardIconName, type GhostCardModelSelection, type GhostCardStatus } from '../../shared/ghost.js';
import { readMailCard, readGhostCardSupersededBy, isLegacyMailCard, readGhostCardFormChange, readGhostCardForm, parseGhostCardFormValues, omitGhostCardFormPreview, parseGhostCardSessionLink, PLUGIN_CARD_REMOTE_SESSION_LINKS_PRIMITIVE } from '@cindy/maker-shared/ghost-card-form';
import type { GhostCardRow } from './cardService.js';
import type { TaskArchiveSnapshot } from '@cindy/maker-shared/ghost-card-task-archive';
import { PLUGIN_CARD_PENDING_PRIMITIVE, normalizeGhostCardTaskShortcut, type GhostCardTaskShortcut, readGhostCardPendingLabel, type GhostCardPendingView } from '@cindy/maker-shared/ghost-card-action';
import { createHash } from 'node:crypto';
import { REMOTE_RESOURCE_CHANGED_CHANNEL, type RemoteResourceBlock } from '@cindy/device-link';
import { managedToolMediaKind } from '@cindy/maker-shared/payload-summary';
import type { PrStatusKind, PrStatusResult } from '@cindy/maker-shared';
import { getGhostCard, listGhostSpawnCallIds, listTaskShortcutCards, upsertGhostCard, type GhostCardRecord } from './cardStoreDb.js';
import { trackCardPrRefs } from '../git-context/prRefsStore.js';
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
export const PLUGIN_CARD_HTML_PRIMITIVE = 'plugin-card-html';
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


function projectCardText(html: string, tagText: (tag: string) => string): string {
  let stripped = html;
  let previous: string;
  do {
    previous = stripped;
    stripped = stripped.replace(/<[^>]+>/g, tagText);
  } while (stripped !== previous);
  return decodeText(stripped);
}

function isProjectableCardLink(url: string, remoteSessionLinks: boolean): boolean {
  if (!isGhostCardLinkAllowed(url) || parsePluginChatMessageLink(url)) return false;
  const session = parseGhostCardSessionLink(url);
  return !session?.deviceId || remoteSessionLinks;
}

function cardText(html: string, inlineLinks: boolean, remoteSessionLinks = false): string {
  return projectCardText(html, (tag) => {
    const link = / data-ghost-link="([^"]*)"/.exec(tag)?.[1];
    const alt = /^<img\b/i.test(tag) ? / alt="([^"]*)"/.exec(tag)?.[1] : undefined;
    if (link) {
      const url = decodeText(link);
      if (parsePluginChatMessageLink(url)) return alt ?? '';
      return inlineLinks && isProjectableCardLink(url, remoteSessionLinks) ? '' : ` ${link} `;
    }
    if (alt) return ` ${alt} `;
    return /^(?:<br\b|<hr\b|<\/(?:p|div|h[1-4]|li|tr|section|header|footer|blockquote|pre)\b)/i.test(tag) ? '\n' : /^<\/(?:td|th)\b/i.test(tag) ? '\t' : '';
  }).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}


export function projectGhostCardBlocks(html: string, options: { inlineLinks?: boolean; remoteSessionLinks?: boolean; textHtml?: string; omitFormPreview?: boolean } = {}): RemoteResourceBlock[] {
  const prepare = (markup: string) => stripStyleAndScript(options.omitFormPreview ? omitGhostCardFormPreview(markup) : markup);
  const source = prepare(html);
  const blocks: RemoteResourceBlock[] = [];
  const urls = new Set<string>();
  for (const match of source.matchAll(/(?:src|data-ghost-audio|data-ghost-model)="(cindy-media:\/\/blobs\/[0-9a-f]{64}\.[a-z0-9]+)"/g)) urls.add(match[1]);
  const text = cardText(options.textHtml === undefined ? source : prepare(options.textHtml), options.inlineLinks === true, options.remoteSessionLinks === true);
  if (text) blocks.push({ id: 'text', primitive: 'markdown', fallbackMarkdown: text.replace(/[\\`*_{}\[\]()<>#+.!|~-]/g, '\\$&') });
  for (const url of urls) {
    const kind = managedToolMediaKind(url) ?? (/\.glb$/.test(url) ? 'file' : null);
    if (kind) blocks.push({ id: `asset-${blocks.length}`, primitive: kind, fallbackMarkdown: url, data: { url } });
  }
  return blocks;
}

const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'source', 'wbr', 'col', 'area', 'base', 'embed', 'track']);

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


function cardLines(fragment: string): string[] {
  return cardText(fragment, true).split('\n').map((line) => line.trim()).filter(Boolean);
}

export async function omitEndedPrOpenOnly(html: string, ended: (key: string) => Promise<boolean>): Promise<string> {
  const verdicts = new Map<string, Promise<boolean>>();
  const drop: Array<[number, number]> = [];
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
  textHtml: string;
  toggles: Map<string, { title: string; hint?: string }>;
  displayParts: Map<string, string[]>;
  live?: string;
  prStatus: Array<{ key: string; fallback: string[] }>;
  prSettings?: { title?: string; lines: string[] };
  structured?: StructuredCardParts;
}

export interface StructuredCardRow {
  status?: GhostCardStatus;
  lines: string[];
  end?: string;
  level: 1 | 2;
  action?: string;
  open?: true;
}
export type StructuredCardBlock = { row: StructuredCardRow } | { text: string } | { action: string };
export interface StructuredCardParts {
  status?: GhostCardStatus;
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

function projectStructuredCardParts(source: string, controls: ProjectedControls): { parts: StructuredCardParts; cuts: Array<[number, number]> } | undefined {
  const details = markedElements(source, DETAILS_MARK);
  const progressEl = markedElements(source, /(?:^|\s)data-ghost-progress="[^"]+"/).find(el => !insideAny(el.start, details));
  const callouts = markedElements(source, /(?:^|\s)data-ghost-callout(?:=|\s|$)/).filter(el => !insideAny(el.start, details));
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
  for (const el of markedElements(source, /(?:^|\s)data-ghost-link="[^"]+"/, index => controls.has(index))) {
    if (/^<button\b/i.test(source.slice(el.start)) && readAttr(el.attrs, 'aria-label')) cuts.push([el.innerStart, el.innerEnd]);
  }
  return { parts, cuts };
}

function mergeRanges(ranges: ReadonlyArray<[number, number]>): Array<[number, number]> {
  const merged: Array<[number, number]> = [];
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
    const last = merged[merged.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

function cutRanges(input: string, ranges: ReadonlyArray<[number, number]>, offset = 0): string {
  let out = input;
  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    const start = Math.max(0, ranges[i][0] - offset);
    const end = Math.min(input.length, ranges[i][1] - offset);
    if (start < end) out = out.slice(0, start) + out.slice(end);
  }
  return out;
}

export function projectRichCardParts(html: string, options: { structured?: boolean; externalLinks?: boolean; sessionLinks?: boolean; remoteSessionLinks?: boolean } = {}): RichCardParts {
  const source = stripStyleAndScript(html);
  const cuts: Array<[number, number]> = [];
  const regularOnly = markedElements(source, /(?:^|\s)data-ghost-(?:pr-status|task-archive)="[^"]*"/).length > 0;
  const structured = options.structured && !regularOnly
    ? projectStructuredCardParts(source, new Map(cardActionElements(source, options.externalLinks ?? false, options.sessionLinks ?? false, options.remoteSessionLinks ?? false)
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


export interface RemotePluginCardAction {
  taskShortcut?: GhostCardTaskShortcut;
  id: string; label: string; prompt?: string; url?: string; disabled: boolean; submit?: boolean;
  primary?: true;
  selected?: true;
  toggle?: { on: boolean; title: string; hint?: string };
  displayParts?: string[];
  clearAction?: { id: string; label: string; selected: boolean };
  prState?: PrStatusKind;
  icon?: GhostCardIconName;
  iconOnly?: true;
  disclosure?: 'open' | 'closed';
  zone?: 'details';
  modelSelect?: true;
  pendingLabel?: string;
}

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

function cardActionElements(source: string, externalLinks: boolean, sessionLinks: boolean, remoteSessionLinks = false): Array<{ id: string; tag: RegExpMatchArray; action?: string; url?: string }> {
  const elements: Array<{ tag: RegExpMatchArray; action?: string; url?: string }> = [];
  for (const tag of source.matchAll(/<([a-z][a-z0-9]*)\b([^>]*)>/gi)) {
    const attrs = tag[2];
    const sessionLink = readAttr(attrs, 'data-ghost-session-link');
    const parsedSessionLink = sessionLink ? parseGhostCardSessionLink(sessionLink) : null;
    const nativeSessionLink = sessionLinks && externalLinks && parsedSessionLink
      && (!parsedSessionLink.deviceId || remoteSessionLinks) ? sessionLink : undefined;
    const action = nativeSessionLink ? undefined : readAttr(attrs, 'data-ghost-action');
    const url = nativeSessionLink ?? readAttr(attrs, 'data-ghost-link');
    if (!(action && GHOST_CARD_ACTION_ID_RE.test(action)) && !(externalLinks && url && isProjectableCardLink(url, remoteSessionLinks))) continue;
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
  remoteSessionLinks = false,
): RemotePluginCardAction[] {
  const source = stripStyleAndScript(html);
  const items: RemotePluginCardAction[] = [];
  const allowShortcut = source.includes('data-ghost-task-shortcut="') &&
    !readGhostCardForm(source) && !readMailCard(source) && !isLegacyMailCard(source) &&
    !readGhostCardSupersededBy(source) && !source.includes('data-ghost-pr-open-only=');
  const details = structured && rich ? markedElements(source, DETAILS_MARK) : [];
  for (const { id, tag: match, action, url } of cardActionElements(source, externalLinks, sessionLinks, remoteSessionLinks)) {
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
    const disabled = /(?:^|\s)disabled(?:\s|$|=)/.test(attrs);
    const shortcut = allowShortcut && action && !url && !disabled && match[1] === 'button' &&
      !['data-ghost-prompt', 'data-ghost-submit', 'data-ghost-model-select', 'data-ghost-session-link',
        'data-ghost-toggle', 'data-ghost-disclosure', 'data-ghost-pr-merge-ready'].some(name => read(name) !== undefined)
      ? normalizeGhostCardTaskShortcut(read('data-ghost-task-shortcut'), read('data-ghost-task-shortcut-title'))
      : undefined;
    items.push({ id, label: label || action || url!,
      ...(shortcut ? { taskShortcut: shortcut } : {}),
      ...(read('data-ghost-submit') === 'true' ? { submit: true } : {}),
      ...(action && read('data-ghost-prompt') !== undefined ? { prompt: read('data-ghost-prompt') } : {}),
      ...(!action && url ? { url } : {}), disabled,
      ...(rich && action && read('data-ghost-primary') !== undefined ? { primary: true as const } : {}),
      ...(rich && action && read('data-ghost-selected') !== undefined ? { selected: true as const } : {}),
      ...(toggle ? { toggle: { on: toggleState === 'on', ...toggle } } : {}),
      ...(parts?.length ? { displayParts: parts } : {}),
      ...(clearAction ? { clearAction } : {}),
      ...hints });
  }
  if (allowShortcut) {
    let selected = false;
    for (const item of items) {
      if (!item.taskShortcut) continue;
      if (selected || items.some(other => other !== item && other.id === item.id)) delete item.taskShortcut;
      else selected = true;
    }
  }
  return items;
}
interface CardInteractions {
  taskShortcutPlugins?(): ReadonlySet<string>;
  externalLinks(ghostId: string): boolean;
  dispatch(callId: string, actionId: string, prompt: string | undefined, pageId: string, ghostId: string, controllerId: string, formValues?: Record<string, string>, formChange?: boolean, upload?: MailAttachmentUpload, modelSelection?: GhostCardModelSelection): Promise<boolean>;
  pendingView?(callId: string): GhostCardPendingView | null;
}
function mailUploadAction(html: string): RemotePluginCardAction | undefined {
  const mail = readMailCard(html);
  return mail && !mail.supersededBy && ['draft', 'syncing', 'error'].includes(mail.state) && mail.fields.some(f => f.kind === 'mail-attachments')
    ? { id: `mail:attach:${mail.key}`, label: 'Attach', disabled: false, submit: true } : undefined;
}
export function createGhostCardRemoteProvider(deps: {
  readCard: (callId: string) => Promise<GhostCardRecord | null>;
  listSpawnCallIds?: typeof listGhostSpawnCallIds;
  listTaskShortcuts?: typeof listTaskShortcutCards;
  authorize: (sessionId: string) => Promise<void>;
  captureScope: () => () => boolean;
  interactions?: CardInteractions;
  prStatus?: (
    sessionId: string,
    key: string,
    options?: { onWarmed?: () => void },
  ) => Promise<PrStatusResult | undefined>;
  taskArchive?: (
    sessionId: string,
    options?: { onWarmed?: () => void },
  ) => Promise<{ allMerged: boolean; attached: boolean }>;
  archiveStatus?: (sessionId: string) => Promise<TaskArchiveSnapshot>;
  notifyChanged?: (sessionId: string, callId: string) => void;
}): RemoteResourceProvider {
  const read = async (id: string) => {
    const valid = deps.captureScope();
    let ids: unknown;
    try { ids = JSON.parse(id); } catch { }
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
      if (request.query === 'task-shortcuts') {
        const id = request.ref.id;
        const current = deps.captureScope();
        if (!id || id.length > 128 || !deps.listTaskShortcuts || !deps.interactions?.taskShortcutPlugins ||
            !request.client.primitives.includes('plugin-card-actions'))
          throw new RemoteResourceRegistryError('NOT_FOUND', 'Task shortcuts unavailable');
        await deps.authorize(id);
        if (!current()) throw new RemoteResourceRegistryError('NOT_FOUND', 'Task unavailable');
        const cards = await deps.listTaskShortcuts(id);
        if (!current()) throw new RemoteResourceRegistryError('NOT_FOUND', 'Task unavailable');
        await deps.authorize(id);
        if (!current()) throw new RemoteResourceRegistryError('NOT_FOUND', 'Task unavailable');
        const blocks: RemoteResourceBlock[] = [];
        const enabled = cards.length ? deps.interactions.taskShortcutPlugins() : undefined;
        for (const card of cards) {
          if (card.sessionId !== id || !card.callId || card.callId.length > 128 ||
              !enabled?.has(card.ghostId)) continue;
          const shortcut = projectGhostCardActions(card.html, false).find(item => item.taskShortcut);
          if (!shortcut) continue;
          const revision = createHash('sha256').update(card.html).digest('hex');
          blocks.push({ id: card.callId, primitive: 'plugin-card-actions', fallbackMarkdown: '',
            data: { pluginId: card.ghostId, revision, items: [shortcut] } });
          if (blocks.length >= 16) break;
        }
        return { ref: request.ref, revision: createHash('sha256').update(JSON.stringify(blocks)).digest('hex'),
          display: { title: 'Task shortcuts' }, links: [], blocks };
      }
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
      const linksAsActions = Boolean(deps.interactions) && request.client.primitives.includes('plugin-card-actions');
      const pendingAware = linksAsActions && !!deps.interactions?.pendingView && request.client.primitives.includes(PLUGIN_CARD_PENDING_PRIMITIVE);
      const supersededBy = readGhostCardSupersededBy(card.html);
      let warmedNotified = false;
      const onWarmed = deps.notifyChanged && !supersededBy
        ? () => {
          if (warmedNotified || !valid()) return;
          warmedNotified = true;
          deps.notifyChanged!(card.sessionId!, callId);
        }
        : undefined;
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
      const remoteSessionLinks = sessionLinks && request.client.primitives.includes(PLUGIN_CARD_REMOTE_SESSION_LINKS_PRIMITIVE);
      const rich = Boolean(deps.interactions) && request.client.primitives.includes('plugin-card-actions') && request.client.primitives.includes('plugin-card-rich')
        ? projectRichCardParts(html, { structured: !obsolete && !mail && request.client.primitives.includes(PLUGIN_CARD_STRUCTURED_PRIMITIVE), externalLinks, sessionLinks, remoteSessionLinks }) : undefined;
      const textSource = rich?.textHtml ?? html;
      const blocks = supportsForms && (mail || legacyMail) ? [] : projectGhostCardBlocks(rich?.structured ? html : textSource, {
        inlineLinks: externalLinks && linksAsActions,
        remoteSessionLinks,
        omitFormPreview: supportsForms,
        ...(rich?.structured ? { textHtml: textSource } : {}),
      });
      const prStatus = rich && !supersededBy ? await Promise.all(rich.prStatus.map(async (slot) => {
        const status = await readPrStatus?.(slot.key);
        return { ...slot, ...(status?.ok ? { status } : {}) };
      })) : undefined;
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
        sessionLinks, Boolean(rich?.structured), remoteSessionLinks).map(async (action) => {
        const prKey = rich && action.url ? githubPrKey(action.url) : undefined;
        const status = prKey ? await readPrStatus?.(prKey) : undefined;
        const disabled = action.submit && !supportsForms ? { ...action, disabled: true } : action;
        const pendingLabel = pendingAware && !action.url ? readGhostCardPendingLabel(html, action.id) : undefined;
        const next = pendingLabel ? { ...disabled, pendingLabel } : disabled;
        return status?.ok ? { ...next, prState: status.status } : next;
      }));
      const pending = pendingAware && !obsolete ? deps.interactions!.pendingView!(callId) : null;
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
          ...(taskArchive ? { taskArchive } : {}),
          ...(pendingAware ? { pending } : {}) },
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
    listTaskShortcuts: listTaskShortcutCards,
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

export async function persistGhostCardWithRemoteChange(row: GhostCardRow): Promise<void> {
  const scope = captureDataOwnerBroadcastScope();
  await upsertGhostCard(row);
  if (!isDataOwnerBroadcastScopeCurrent(scope)) return;
  notifyGhostCardRemoteChanged(row.sessionId, row.callId);
  trackCardPrRefs(row);
}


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
      try { ids = JSON.parse(request.ref.id); } catch { }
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
