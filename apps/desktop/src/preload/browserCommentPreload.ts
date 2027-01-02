import { ipcRenderer } from 'electron';
import { installBrowserPopupIntent } from './browserPopupIntent';
import { installHtmlPreviewFit } from './fitHtmlPreview';
import { installGuestSwipeNavigation } from './guestSwipeNavigation';

import {
  BROWSER_COMMENT_CANCEL_PENDING_CHANNEL,
  BROWSER_COMMENT_COMMAND_RESULT_CHANNEL,
  BROWSER_COMMENT_COMMIT_PENDING_CHANNEL,
  BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL,
  BROWSER_COMMENT_DESIGN_PROPS,
  BROWSER_COMMENT_DESIGN_RESET_CHANNEL,
  BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL,
  BROWSER_COMMENT_ENTER_MODE_CHANNEL,
  BROWSER_COMMENT_EXIT_MODE_CHANNEL,
  BROWSER_COMMENT_MODE_EXITED_CHANNEL,
  BROWSER_COMMENT_PREPARE_SCREENSHOT_CHANNEL,
  type BrowserCommentCommandChannel,
  type BrowserCommentCommandEnvelope,
  type BrowserCommentCommandResult,
  type BrowserCommentCommitPendingPayload,
  type BrowserCommentDesignBaseline,
  type BrowserCommentDesignPreviewPayload,
  type BrowserCommentEnterModePayload,
  type BrowserCommentKind,
  type BrowserCommentPrepareScreenshotPayload,
  type BrowserCommentTargetInfo,
} from '../shared/browserComment';

const ACCENT = '#3b82f6';
const Z_MAX = '2147483647';
const MIN_REGION_SIZE = 8;
const MAX_SELECTED_TEXT = 600;

interface PendingVisual {
  kind: BrowserCommentKind;
  number: number;
  marker: HTMLDivElement;
  extras: HTMLDivElement[];
  el: HTMLElement | null;
}

interface StyleEntry {
  property: string;
  value: string;
  priority: string;
}

interface AppliedStyleSnapshot {
  value: string;
  priority: string;
  longhands: StyleEntry[];
}

interface AppliedStyleRecord {
  el: HTMLElement;
  property: string;
  original: AppliedStyleSnapshot;
  applied?: { value: string; priority: string };
  markerNumber?: number;
}
interface InlineStyleBackup {
  cssText: string;
  initialCssText: string;
  expectedCssText: string;
  hadStyleAttribute: boolean;
  observer?: MutationObserver;
}
interface AppliedTextRecord {
  el: HTMLElement;
  originalText: string;
  markerNumber?: number;
}

const DESIGN_PROP_LONGHANDS: Readonly<Record<string, readonly string[]>> = {
  padding: ['padding-top', 'padding-right', 'padding-bottom', 'padding-left'],
  'border-radius': [
    'border-top-left-radius',
    'border-top-right-radius',
    'border-bottom-right-radius',
    'border-bottom-left-radius',
  ],
};

const DESIGN_PROP_PARENT_SHORTHAND: Readonly<Record<string, string>> = {
  'background-color': 'background',
  'font-size': 'font',
  'font-weight': 'font',
};

let pendingStyleRecords: AppliedStyleRecord[] = [];
let pendingTextRecord: AppliedTextRecord | null = null;
let committedStyleRecords: AppliedStyleRecord[] = [];
let committedTextRecords: AppliedTextRecord[] = [];
const originalParentShorthands = new Map<HTMLElement, Map<string, StyleEntry>>();
const originalInlineStyles = new Map<HTMLElement, InlineStyleBackup>();

function ensureInlineStyleBackup(el: HTMLElement): void {
  if (originalInlineStyles.has(el) || activeStyleRecordsFor(el).length > 0) return;
  const expectedCssText = el.style.cssText;
  const hadStyleAttribute = el.hasAttribute('style');
  const probe = document.createElement('div');
  for (const cssText of [expectedCssText, el.getAttribute('style') ?? '']) {
    probe.style.cssText = cssText;
    if (probe.style.cssText !== expectedCssText) continue;
    originalInlineStyles.set(el, { cssText, initialCssText: expectedCssText, expectedCssText, hadStyleAttribute });
    return;
  }
}

function syncExpectedInlineStyle(el: HTMLElement): void {
  const backup = originalInlineStyles.get(el);
  if (!backup) return;
  backup.expectedCssText = el.style.cssText;
  if (backup.cssText === backup.initialCssText) return;
  backup.observer ??= new MutationObserver(() => {
    backup.observer?.disconnect();
    originalInlineStyles.delete(el);
  });
  backup.observer.takeRecords();
  backup.observer.observe(el, { attributes: true, attributeFilter: ['style'] });
}

function takeUnchangedInlineStyle(el: HTMLElement): InlineStyleBackup | undefined {
  const backup = originalInlineStyles.get(el);
  if (!backup) return;
  const changed = backup.observer?.takeRecords().length;
  backup.observer?.disconnect();
  if (!changed && el.style.cssText === backup.expectedCssText) return backup;
  originalInlineStyles.delete(el);
}

function styleEntries(style: CSSStyleDeclaration): Map<string, string> {
  const entries = new Map<string, string>();
  for (const name of Array.from(style)) {
    entries.set(name, `${style.getPropertyValue(name)}!${style.getPropertyPriority(name)}`);
  }
  return entries;
}

function sameDeclarationOrder(a: CSSStyleDeclaration, b: CSSStyleDeclaration): boolean {
  return a.length === b.length && Array.from(a).every((name, index) => b.item(index) === name);
}

function setStyleAndCheck(el: HTMLElement, property: string, value: string, priority: string): boolean {
  const expected = styleEntries(el.style);
  const probe = document.createElement('div');
  probe.style.setProperty(property, value, priority);
  const changes = styleEntries(probe.style);
  probe.style.cssText = el.style.cssText;
  if (!sameDeclarationOrder(probe.style, el.style)) {
    probe.style.cssText = '';
    for (const name of expected.keys()) {
      const orderOnlyValue = el.style.getPropertyValue(name) || 'initial';
      probe.style.setProperty(name, orderOnlyValue, el.style.getPropertyPriority(name));
    }
  }
  probe.style.setProperty(property, value, priority);
  const backup = originalInlineStyles.get(el);
  const writeObserver = backup && backup.cssText !== backup.initialCssText ? new MutationObserver(() => {}) : undefined;
  try {
    writeObserver?.observe(el, { attributes: true, attributeFilter: ['style'] });
    el.style.setProperty(property, value, priority);
    if ((writeObserver?.takeRecords().length ?? 0) > 1) return false;
  } catch (error) {
    if (writeObserver?.takeRecords().length) originalInlineStyles.delete(el);
    throw error;
  } finally {
    writeObserver?.disconnect();
  }
  if (!sameDeclarationOrder(probe.style, el.style)) return false;
  if (value === '') {
    for (const name of DESIGN_PROP_LONGHANDS[property] ?? [property]) expected.delete(name);
  }
  for (const [name, entry] of changes) expected.set(name, entry);
  const actual = styleEntries(el.style);
  return actual.size === expected.size && [...expected].every(([name, entry]) => actual.get(name) === entry);
}

function activeStyleRecordsFor(el: HTMLElement): AppliedStyleRecord[] {
  return [...committedStyleRecords, ...pendingStyleRecords].filter((r) => r.el === el);
}

function captureStyleSnapshot(el: HTMLElement, property: string): AppliedStyleSnapshot {
  const value = el.style.getPropertyValue(property);
  const priority = el.style.getPropertyPriority(property);
  const longhandNames = DESIGN_PROP_LONGHANDS[property] ?? [];
  const longhands = longhandNames.map((subProp) => ({
    property: subProp,
    value: el.style.getPropertyValue(subProp),
    priority: el.style.getPropertyPriority(subProp),
  }));
  const parentName = DESIGN_PROP_PARENT_SHORTHAND[property];
  if (!value && parentName) {
    let byParent = originalParentShorthands.get(el);
    if (!byParent?.has(parentName)) {
      const parentValue = el.style.getPropertyValue(parentName);
      if (parentValue) {
        if (!byParent) {
          byParent = new Map();
          originalParentShorthands.set(el, byParent);
        }
        byParent.set(parentName, {
          property: parentName,
          value: parentValue,
          priority: el.style.getPropertyPriority(parentName),
        });
      }
    }
  }
  return { value, priority, longhands };
}

function isParentShorthandSiblingProperty(parentProperty: string, property: string): boolean {
  if (property === parentProperty) return false;
  if (parentProperty === 'font') return property === 'line-height' || property.startsWith('font-');
  if (parentProperty === 'background') return property.startsWith('background-');
  return false;
}

function restoreInlineProperty(el: HTMLElement, property: string, value: string, priority: string): void {
  if (!originalInlineStyles.has(el)) {
    if (value) el.style.setProperty(property, value, priority);
    else el.style.removeProperty(property);
    return;
  }
  try {
    if (!setStyleAndCheck(el, property, value, priority)) originalInlineStyles.delete(el);
  } catch (error) {
    originalInlineStyles.delete(el);
    throw error;
  }
}

function dropReplacedShorthands(el: HTMLElement, seen?: ReadonlyMap<string, string>): void {
  const byParent = originalParentShorthands.get(el);
  for (const [parent, entry] of byParent ?? []) {
    const current = el.style.getPropertyValue(parent);
    if (!current || current === entry.value || current === seen?.get(parent)) continue;
    const keep = (r: AppliedStyleRecord) => r.el !== el || DESIGN_PROP_PARENT_SHORTHAND[r.property] !== parent;
    committedStyleRecords = committedStyleRecords.filter(keep);
    pendingStyleRecords = pendingStyleRecords.filter(keep);
    byParent?.delete(parent);
    originalInlineStyles.delete(el);
  }
}

function restoreParentShorthand(el: HTMLElement, property: string, seen: ReadonlyMap<string, string>): void {
  dropReplacedShorthands(el, seen);
  const byParent = originalParentShorthands.get(el);
  const entry = byParent?.get(DESIGN_PROP_PARENT_SHORTHAND[property] ?? '');
  if (!byParent || !entry) return;
  const records = [...committedStyleRecords, ...pendingStyleRecords]
    .filter((r) => r.el === el && DESIGN_PROP_PARENT_SHORTHAND[r.property] === entry.property);
  const active = records
    .map((r) => ({
      property: r.property,
      value: el.style.getPropertyValue(r.property),
      priority: el.style.getPropertyPriority(r.property),
    }))
    .filter((style) => style.value !== '');
  const preserved: StyleEntry[] = [];
  let overwritten = true;
  try {
    for (const sibling of Array.from(el.style)) {
      if (sibling === entry.property) overwritten = false;
      if (!isParentShorthandSiblingProperty(entry.property, sibling)) continue;
      const value = el.style.getPropertyValue(sibling);
      if (!value) {
        overwritten = false;
        continue;
      }
      preserved.push({
        property: sibling,
        value,
        priority: el.style.getPropertyPriority(sibling),
      });
    }
  } catch {
  }
  try {
    const probe = document.createElement('div');
    probe.style.setProperty(entry.property, entry.value);
    const pending = Array.from(probe.style);
    for (const style of [entry, ...active, ...(overwritten ? [] : preserved)]) {
      if (style !== entry) {
        const parent = el.style.getPropertyValue(entry.property);
        if (parent && parent !== entry.value) break;
        const dropped = pending.includes(style.property) && !Array.from(el.style).includes(style.property);
        if (dropped || el.style.getPropertyValue(style.property)) continue;
      }
      restoreInlineProperty(el, style.property, style.value, style.priority);
    }
  } catch {
  }
  dropReplacedShorthands(el);
  if (records.length > 0) return;
  byParent.delete(entry.property);
  if (byParent.size === 0) originalParentShorthands.delete(el);
}

function revertStyleRecord(r: AppliedStyleRecord): void {
  try {
    const { original } = r;
    restoreInlineProperty(r.el, r.property, original.value, original.priority);
    for (const sub of original.longhands) {
      if (sub.value || !original.value) restoreInlineProperty(r.el, sub.property, sub.value, sub.priority);
    }
  } catch {
  }
}

function applyRecordedStyle(r: AppliedStyleRecord): boolean {
  if (!r.applied) return true;
  try {
    const unchanged = setStyleAndCheck(r.el, r.property, r.applied.value, r.applied.priority);
    dropReplacedShorthands(r.el);
    return unchanged;
  } catch {
    return false;
  }
}

function replayUntouched(r: AppliedStyleRecord, expected: CSSStyleDeclaration): boolean {
  const { el, property, applied } = r;
  if (!applied) return true;
  const same = (name: string) => el.style.getPropertyValue(name) === expected.getPropertyValue(name) &&
    el.style.getPropertyPriority(name) === expected.getPropertyPriority(name) &&
    Array.from(el.style).includes(name) === Array.from(expected).includes(name);
  const sides = DESIGN_PROP_LONGHANDS[property] ?? [];
  const parent = DESIGN_PROP_PARENT_SHORTHAND[property];
  const names = [property, ...sides];
  if (parent && !el.style.getPropertyValue(property) && el.style.getPropertyValue(parent)) names.push(parent);
  if (names.every(same)) {
    expected.setProperty(property, applied.value, applied.priority);
    return applyRecordedStyle(r);
  }
  if (!same(property) && el.style.getPropertyValue(property).includes('var(')) return false;
  const preview = document.createElement('div').style;
  preview.setProperty(property, applied.value);
  for (const side of sides) if (same(side)) {
    el.style.setProperty(side, preview.getPropertyValue(side), applied.priority);
    expected.setProperty(side, preview.getPropertyValue(side), applied.priority);
  }
  return false;
}

function revertStyleRecords(records: AppliedStyleRecord[]): void {
  const hasParent = (r: AppliedStyleRecord) =>
    originalParentShorthands.get(r.el)?.has(DESIGN_PROP_PARENT_SHORTHAND[r.property] ?? '');
  const tracked = new Set([...records, ...committedStyleRecords, ...pendingStyleRecords].filter(hasParent));
  const replaced = (r: AppliedStyleRecord) => tracked.has(r) && !hasParent(r);
  const targetedElements = new Set<HTMLElement>();
  const seenShorthands = new Map(records.map(({ el }) => [
    el,
    new Map(['background', 'font'].map((parent) => [parent, el.style.getPropertyValue(parent)])),
  ]));
  for (const el of new Set(records.map((r) => r.el))) {
    const backup = takeUnchangedInlineStyle(el);
    const remaining = activeStyleRecordsFor(el);
    const revertsParentShorthand = records.some(
      (r) =>
        r.el === el &&
        originalParentShorthands.get(el)?.has(DESIGN_PROP_PARENT_SHORTHAND[r.property] ?? ''),
    );
    if (backup && (remaining.length === 0 || !revertsParentShorthand)) {
      try {
        const restoreObserver = backup.cssText !== backup.initialCssText ? new MutationObserver(() => {}) : undefined;
        let pageChangedStyle = false;
        try {
          restoreObserver?.observe(el, { attributes: true, attributeFilter: ['style'] });
          el.style.cssText = backup.cssText;
          pageChangedStyle = (restoreObserver?.takeRecords().length ?? 0) > 1;
        } catch (error) {
          if (restoreObserver?.takeRecords().length) originalInlineStyles.delete(el);
          throw error;
        } finally {
          restoreObserver?.disconnect();
        }
        const restoredCssText = el.style.cssText;
        if (!pageChangedStyle && restoredCssText === backup.initialCssText && restoredCssText !== backup.cssText) {
          el.setAttribute('style', backup.cssText);
        }
        if (!backup.hadStyleAttribute && backup.cssText === '' && el.getAttribute('style') === '') {
          el.removeAttribute('style');
        }
        dropReplacedShorthands(el);
        let onlyPreviewChanged = !pageChangedStyle && el.style.cssText === backup.initialCssText;
        const expected = document.createElement('div').style;
        expected.cssText = backup.cssText;
        for (const r of remaining) {
          if (!replaced(r)) onlyPreviewChanged = replayUntouched(r, expected) && onlyPreviewChanged;
        }
        if (remaining.length === 0) {
          originalInlineStyles.delete(el);
          originalParentShorthands.delete(el);
        } else if (!onlyPreviewChanged) {
          originalInlineStyles.delete(el);
        } else {
          syncExpectedInlineStyle(el);
        }
        continue;
      } catch {
      }
    }
    targetedElements.add(el);
  }
  for (let i = records.length - 1; i >= 0; i--) {
    if (!targetedElements.has(records[i].el) || replaced(records[i])) continue;
    revertStyleRecord(records[i]);
    dropReplacedShorthands(records[i].el, seenShorthands.get(records[i].el));
  }
  const restoredShorthands = new Set<StyleEntry>();
  for (let i = records.length - 1; i >= 0; i--) {
    const { el, property } = records[i];
    if (!targetedElements.has(el)) continue;
    const parent = DESIGN_PROP_PARENT_SHORTHAND[property] ?? '';
    const entry = originalParentShorthands.get(el)?.get(parent);
    if (!entry || restoredShorthands.has(entry)) continue;
    restoredShorthands.add(entry);
    restoreParentShorthand(el, property, seenShorthands.get(el)!);
  }
  for (const el of targetedElements) syncExpectedInlineStyle(el);
}

function revertPendingDesign(): void {
  const toRevert = pendingStyleRecords;
  pendingStyleRecords = [];
  revertStyleRecords(toRevert);
  if (pendingTextRecord) {
    try {
      pendingTextRecord.el.textContent = pendingTextRecord.originalText;
    } catch {
    }
    pendingTextRecord = null;
  }
}

function revertAllDesign(): void {
  const toRevert = [...committedStyleRecords, ...pendingStyleRecords];
  committedStyleRecords = [];
  pendingStyleRecords = [];
  revertStyleRecords(toRevert);
  revertPendingDesign();
  originalParentShorthands.clear();
  originalInlineStyles.clear();
  for (let i = committedTextRecords.length - 1; i >= 0; i--) {
    const t = committedTextRecords[i];
    try {
      t.el.textContent = t.originalText;
    } catch {
    }
  }
  committedTextRecords = [];
}

function pruneCommittedDesignForInvalidMarkers(valid: Set<number>): void {
  const styleGroups = new Map<HTMLElement, Map<string, AppliedStyleRecord[]>>();
  for (const r of committedStyleRecords) {
    let byProp = styleGroups.get(r.el);
    if (!byProp) {
      byProp = new Map();
      styleGroups.set(r.el, byProp);
    }
    const group = byProp.get(r.property) ?? [];
    group.push(r);
    byProp.set(r.property, group);
  }
  const toRevert: AppliedStyleRecord[] = [];
  for (const [el, byProp] of styleGroups) {
    for (const [property, group] of byProp) {
      let carry: AppliedStyleSnapshot | null = null;
      for (const r of group) {
        const invalid = r.markerNumber !== undefined && !valid.has(r.markerNumber);
        if (!invalid) {
          if (carry) {
            r.original = carry;
            carry = null;
          }
          continue;
        }
        if (!carry) carry = r.original;
      }
      if (carry) {
        const pending = pendingStyleRecords.find(
          (s) => s.el === el && s.property === property,
        );
        if (pending) {
          pending.original = carry;
        } else {
          toRevert.push({
            el,
            property,
            original: carry,
          });
        }
      }
    }
  }
  committedStyleRecords = committedStyleRecords.filter(
    (r) => r.markerNumber === undefined || valid.has(r.markerNumber),
  );
  revertStyleRecords(toRevert);

  const textGroups = new Map<HTMLElement, AppliedTextRecord[]>();
  for (const t of committedTextRecords) {
    const group = textGroups.get(t.el) ?? [];
    group.push(t);
    textGroups.set(t.el, group);
  }
  for (const [el, group] of textGroups) {
    let carry: string | null = null;
    for (const t of group) {
      const invalid = t.markerNumber !== undefined && !valid.has(t.markerNumber);
      if (!invalid) {
        if (carry !== null) {
          t.originalText = carry;
          carry = null;
        }
        continue;
      }
      if (carry === null) carry = t.originalText;
    }
    if (carry !== null) {
      if (pendingTextRecord && pendingTextRecord.el === el) {
        pendingTextRecord.originalText = carry;
      } else {
        try {
          el.textContent = carry;
        } catch {
        }
      }
    }
  }
  committedTextRecords = committedTextRecords.filter(
    (t) => t.markerNumber === undefined || valid.has(t.markerNumber),
  );
}

const DESIGN_PROP_ALLOWLIST: ReadonlySet<string> = new Set(BROWSER_COMMENT_DESIGN_PROPS);

function applyDesignPreview(payload: BrowserCommentDesignPreviewPayload): void {
  const el = state?.pending?.el;
  if (!el) return;
  takeUnchangedInlineStyle(el);
  const styles = payload?.styles ?? {};
  const kept: AppliedStyleRecord[] = [];
  const removed: AppliedStyleRecord[] = [];
  for (const r of pendingStyleRecords) {
    if (
      r.el === el &&
      typeof styles[r.property] === 'string' &&
      DESIGN_PROP_ALLOWLIST.has(r.property)
    ) {
      kept.push(r);
    } else {
      removed.push(r);
    }
  }
  pendingStyleRecords = kept;
  revertStyleRecords(removed);
  for (const [property, value] of Object.entries(styles)) {
    if (typeof value !== 'string') continue;
    if (!DESIGN_PROP_ALLOWLIST.has(property)) continue;
    let record = pendingStyleRecords.find((r) => r.el === el && r.property === property);
    if (!record) {
      ensureInlineStyleBackup(el);
      record = {
        el,
        property,
        original: captureStyleSnapshot(el, property),
      };
      pendingStyleRecords.push(record);
    }
    const previousValue = el.style.getPropertyValue(property);
    const previousPriority = el.style.getPropertyPriority(property);
    try {
      if (!setStyleAndCheck(el, property, value, 'important')) originalInlineStyles.delete(el);
      const appliedValue = el.style.getPropertyValue(property);
      const appliedPriority = el.style.getPropertyPriority(property);
      const changed = appliedValue !== previousValue || appliedPriority !== previousPriority;
      if (changed || (!record.applied && appliedValue && appliedPriority === 'important')) {
        record.applied = {
          value: appliedValue || value,
          priority: appliedPriority || 'important',
        };
      }
    } catch {
    }
  }
  syncExpectedInlineStyle(el);
  const text = typeof payload?.text === 'string' ? payload.text : null;
  if (text === null) {
    if (pendingTextRecord) {
      try {
        pendingTextRecord.el.textContent = pendingTextRecord.originalText;
      } catch {
      }
      pendingTextRecord = null;
    }
  } else {
    if (!pendingTextRecord) {
      pendingTextRecord = { el, originalText: el.textContent ?? '' };
    }
    el.textContent = text;
  }
}

interface OverlayState {
  container: HTMLDivElement;
  shadow: ShadowRoot;
  blocker: HTMLDivElement;
  highlight: HTMLDivElement;
  dragRect: HTMLDivElement;
  docLayer: HTMLDivElement;
  markerNumber: number;
  hoverTarget: Element | null;
  pending: PendingVisual | null;
  committedMarkers: Array<{ number: number; marker: HTMLDivElement }>;
  drag: { startX: number; startY: number; moved: boolean } | null;
  cleanupFns: Array<() => void>;
}

let state: OverlayState | null = null;

const OVERLAY_STYLES = {
  blocker: `
    position: fixed; inset: 0;
    pointer-events: auto;
    cursor: crosshair;
    background: transparent;
  `,
  selection: `
    position: fixed;
    display: none;
    pointer-events: none;
    border: 2px solid ${ACCENT};
    border-radius: 2px;
    background: rgba(59, 130, 246, 0.08);
    box-sizing: border-box;
  `,
  docLayer: `
    position: fixed; left: 0; top: 0;
    width: 0; height: 0;
    overflow: visible;
    pointer-events: none;
    will-change: transform;
  `,
  marker: `
    position: absolute;
    pointer-events: none;
    width: 22px; height: 22px;
    margin: -11px 0 0 -11px;
    border-radius: 50%;
    background: ${ACCENT};
    color: #fff;
    /* 原为 font: 600 12px/22px … shorthand。拆分成 longhand 后必须显式补回
       shorthand 的隐式重置:本样式注入第三方页面的 Shadow DOM,下列字体属性
       全部可从宿主 host 继承(italic / small-caps 改字形,variation 的 wght 轴
       可整体改粗细,feature/kerning/size-adjust 改字宽与实际字号),shorthand
       时代它们被隐式归回初始值,拆分后需逐项手动锁死(红队评审二轮补全)。 */
    font-style: normal;
    font-variant: normal;
    font-stretch: normal;
    font-kerning: auto;
    font-feature-settings: normal;
    font-variation-settings: normal;
    font-optical-sizing: auto;
    font-size-adjust: none;
    font-weight: 600;
    font-size: 12px;
    line-height: 22px;
    font-family: -apple-system, "Segoe UI", sans-serif;
    text-align: center;
    box-shadow: 0 0 0 2px #fff, 0 1px 4px rgba(0,0,0,0.35);
  `,
  regionBox: `
    position: absolute;
    pointer-events: none;
    border: 2px solid ${ACCENT};
    border-radius: 2px;
    background: rgba(59, 130, 246, 0.08);
    box-sizing: border-box;
  `,
  textBox: `
    position: absolute;
    pointer-events: none;
    background: rgba(59, 130, 246, 0.28);
    border-radius: 2px;
  `,
};

function buildOverlay(markerNumber: number): OverlayState {
  const container = document.createElement('div');
  container.style.cssText = `position:fixed;inset:0;z-index:${Z_MAX};pointer-events:none;`;
  const shadow = container.attachShadow({ mode: 'closed' });

  const blocker = document.createElement('div');
  blocker.className = 'blocker';
  blocker.style.cssText = OVERLAY_STYLES.blocker;
  const highlight = document.createElement('div');
  highlight.className = 'highlight';
  highlight.style.cssText = OVERLAY_STYLES.selection;
  const dragRect = document.createElement('div');
  dragRect.className = 'drag-rect';
  dragRect.style.cssText = OVERLAY_STYLES.selection;
  const docLayer = document.createElement('div');
  docLayer.className = 'doc-layer';
  docLayer.style.cssText = OVERLAY_STYLES.docLayer;

  shadow.append(blocker, highlight, dragRect, docLayer);
  (document.documentElement ?? document.body).appendChild(container);

  return {
    container,
    shadow,
    blocker,
    highlight,
    dragRect,
    docLayer,
    markerNumber,
    hoverTarget: null,
    pending: null,
    drag: null,
    committedMarkers: [],
    cleanupFns: [],
  };
}

function syncDocLayerScroll(): void {
  if (!state) return;
  state.docLayer.style.transform = `translate(${-window.scrollX}px, ${-window.scrollY}px)`;
}

function placeMarker(docX: number, docY: number, num: number): HTMLDivElement {
  if (!state) throw new Error('no overlay');
  const marker = document.createElement('div');
  marker.className = 'marker';
  marker.style.cssText = OVERLAY_STYLES.marker;
  marker.textContent = String(num);
  marker.style.left = `${docX}px`;
  marker.style.top = `${docY}px`;
  state.docLayer.appendChild(marker);
  return marker;
}

function placeDocBox(
  className: 'region-box' | 'text-box',
  viewportRect: { x: number; y: number; width: number; height: number },
): HTMLDivElement {
  if (!state) throw new Error('no overlay');
  const box = document.createElement('div');
  box.className = className;
  box.style.cssText = className === 'region-box' ? OVERLAY_STYLES.regionBox : OVERLAY_STYLES.textBox;
  box.style.left = `${viewportRect.x + window.scrollX}px`;
  box.style.top = `${viewportRect.y + window.scrollY}px`;
  box.style.width = `${viewportRect.width}px`;
  box.style.height = `${viewportRect.height}px`;
  state.docLayer.appendChild(box);
  return box;
}

function nearestHtmlElement(el: Element | null): HTMLElement | null {
  let cur: Node | null = el;
  while (cur) {
    if (cur instanceof HTMLElement) return cur;
    const parent: Node | null = (cur as Element).parentElement ?? cur.parentNode;
    if (parent) {
      cur = parent;
      continue;
    }
    const root = cur.getRootNode();
    cur = root instanceof ShadowRoot ? root.host : null;
  }
  return null;
}

function pageElementAt(x: number, y: number): Element | null {
  if (!state) return null;
  for (const el of document.elementsFromPoint(x, y)) {
    if (el === state.container || state.container.contains(el)) continue;
    if (el === document.documentElement || el === document.body) return el;
    return nearestHtmlElement(el) ?? el;
  }
  return null;
}

function moveHighlightTo(el: Element | null): void {
  if (!state) return;
  state.hoverTarget = el;
  if (!el) {
    state.highlight.style.display = 'none';
    return;
  }
  const r = el.getBoundingClientRect();
  const s = state.highlight.style;
  s.display = 'block';
  s.left = `${r.left}px`;
  s.top = `${r.top}px`;
  s.width = `${r.width}px`;
  s.height = `${r.height}px`;
}

function normText(raw: string | null | undefined, max: number): string | null {
  const t = raw?.replace(/\s+/g, ' ').trim();
  if (!t) return null;
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function accessibleLabel(el: Element): string | null {
  const aria = el.getAttribute('aria-label');
  if (aria) return normText(aria, 80);
  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) {
    const parts = labelledBy
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ');
    const t = normText(parts, 80);
    if (t) return t;
  }
  const alt = el.getAttribute('alt');
  if (alt) return normText(alt, 80);
  const title = el.getAttribute('title');
  if (title) return normText(title, 80);
  const placeholder = el.getAttribute('placeholder');
  if (placeholder) return normText(placeholder, 80);
  if (el instanceof HTMLInputElement && (el.type === 'button' || el.type === 'submit')) {
    return normText(el.value, 80);
  }
  return normText(el.textContent, 80);
}

function elementRole(el: Element): string | null {
  const explicit = el.getAttribute('role');
  if (explicit) return explicit;
  const tag = el.tagName.toLowerCase();
  switch (tag) {
    case 'a':
      return el.hasAttribute('href') ? 'link' : null;
    case 'button':
      return 'button';
    case 'select':
      return 'combobox';
    case 'textarea':
      return 'textbox';
    case 'img':
      return 'img';
    case 'nav':
      return 'navigation';
    case 'main':
      return 'main';
    case 'header':
      return 'banner';
    case 'footer':
      return 'contentinfo';
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6':
      return 'heading';
    case 'input': {
      const type = (el.getAttribute('type') ?? 'text').toLowerCase();
      if (type === 'button' || type === 'submit' || type === 'reset') return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'range') return 'slider';
      return 'textbox';
    }
    default:
      return null;
  }
}

function selectorSegment(el: Element): string {
  const tag = el.tagName.toLowerCase();
  let seg = tag;
  const classes = Array.from(el.classList)
    .filter((c) => /^[a-zA-Z][\w-]{0,40}$/.test(c) && !/\d{4,}/.test(c))
    .slice(0, 2);
  for (const c of classes) seg += `.${CSS.escape(c)}`;
  const parent = el.parentElement;
  if (parent) {
    const sameTag = Array.from(parent.children).filter((s) => s.tagName === el.tagName);
    if (sameTag.length > 1) {
      seg += `:nth-of-type(${sameTag.indexOf(el) + 1})`;
    }
  }
  return seg;
}

function buildSelector(el: Element): string | null {
  try {
    const segs: string[] = [];
    let cur: Element | null = el;
    for (let depth = 0; cur && depth < 6; depth += 1) {
      if (cur.id && /^[A-Za-z][\w-]*$/.test(cur.id)) {
        segs.unshift(`#${CSS.escape(cur.id)}`);
        break;
      }
      segs.unshift(selectorSegment(cur));
      const candidate = segs.join(' > ');
      if (document.querySelectorAll(candidate).length === 1) return candidate;
      cur = cur.parentElement;
      if (cur === document.documentElement) break;
    }
    return segs.length > 0 ? segs.join(' > ') : null;
  } catch {
    return null;
  }
}

function buildPath(el: Element): string | null {
  const parts: string[] = [];
  let cur: Element | null = el;
  for (let depth = 0; cur && depth < 10; depth += 1) {
    parts.unshift(selectorSegment(cur));
    cur = cur.parentElement;
  }
  if (cur) parts.unshift('…');
  return parts.length > 0 ? parts.join(' > ') : null;
}

function nearbyText(el: Element): string | null {
  let cur: Element | null = el;
  for (let depth = 0; cur && depth < 5; depth += 1) {
    if (cur instanceof HTMLElement) {
      const t = normText(cur.innerText, 200);
      if (t) return t;
    }
    cur = cur.parentElement;
  }
  return null;
}

function themeVariant(): 'light' | 'dark' | null {
  try {
    const bg = getComputedStyle(document.body ?? document.documentElement).backgroundColor;
    const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
    if (m) {
      const alpha = m[4] === undefined ? 1 : Number(m[4]);
      if (alpha > 0.1) {
        const lum = 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]);
        return lum < 128 ? 'dark' : 'light';
      }
    }
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch {
    return null;
  }
}

const MAX_PROVENANCE_RULES = 30000;

function collectProvenance(el: Element): Record<string, string> {
  const out: Record<string, string> = {};
  let scanned = 0;
  const visit = (rules: CSSRuleList, sheetHref: string | null): boolean => {
    for (const rule of Array.from(rules)) {
      if (scanned >= MAX_PROVENANCE_RULES) return false;
      scanned += 1;
      if (rule instanceof CSSStyleRule) {
        let matched = false;
        try {
          matched = el.matches(rule.selectorText);
        } catch {
          continue;
        }
        if (!matched) continue;
        for (const prop of BROWSER_COMMENT_DESIGN_PROPS) {
          if (rule.style.getPropertyValue(prop)) {
            out[prop] = `selector ${rule.selectorText}${sheetHref ? `, ${sheetHref}` : ''}`;
          }
        }
      } else if (rule instanceof CSSGroupingRule) {
        if (!visit(rule.cssRules, sheetHref)) return false;
      }
    }
    return true;
  };
  try {
    for (const sheet of Array.from(document.styleSheets)) {
      let rules: CSSRuleList;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      if (!visit(rules, sheet.href)) break;
    }
  } catch {
  }
  return out;
}

function collectDesignBaseline(el: Element): BrowserCommentDesignBaseline | null {
  try {
    if (!(el instanceof HTMLElement)) return null;
    const cs = getComputedStyle(el);
    const styles: Record<string, string> = {};
    for (const prop of BROWSER_COMMENT_DESIGN_PROPS) {
      styles[prop] = cs.getPropertyValue(prop).trim();
    }
    const editableText =
      el.children.length === 0 ? (el.textContent ?? '').replace(/\s+/g, ' ').trim() || null : null;
    return { styles, editableText, provenance: collectProvenance(el) };
  } catch {
    return null;
  }
}

function collectTargetInfo(opts: {
  kind: BrowserCommentKind;
  x: number;
  y: number;
  el?: Element | null;
  region?: { x: number; y: number; width: number; height: number } | null;
  selectedText?: string | null;
  immediate: boolean;
}): BrowserCommentTargetInfo {
  const { kind, x, y, el, region, selectedText, immediate } = opts;
  return {
    kind,
    point: { x: Math.round(x), y: Math.round(y) },
    viewport: { width: window.innerWidth, height: window.innerHeight },
    region: region
      ? {
          x: Math.round(region.x),
          y: Math.round(region.y),
          width: Math.round(region.width),
          height: Math.round(region.height),
        }
      : null,
    selectedText: selectedText ?? null,
    targetTag: el ? el.tagName.toLowerCase() : null,
    targetLabel: el ? accessibleLabel(el) : null,
    targetRole: el ? elementRole(el) : null,
    targetSelector: el ? buildSelector(el) : null,
    targetPath: el ? buildPath(el) : null,
    nearbyText: el ? nearbyText(el) : null,
    themeVariant: themeVariant(),
    designBaseline: kind === 'element' && el ? collectDesignBaseline(el) : null,
    markerNumber: state?.markerNumber ?? 1,
    immediate,
  };
}

function establishPending(
  visual: Omit<PendingVisual, 'number'>,
  info: BrowserCommentTargetInfo,
): void {
  if (!state) return;
  state.pending = { ...visual, number: state.markerNumber };
  state.highlight.style.display = 'none';
  state.blocker.style.cursor = 'default';
  ipcRenderer.sendToHost(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, info);
}

function selectElement(el: Element, x: number, y: number, immediate: boolean): void {
  if (!state) return;
  const marker = placeMarker(x + window.scrollX, y + window.scrollY, state.markerNumber);
  establishPending(
    { kind: 'element', marker, extras: [], el: el instanceof HTMLElement ? el : null },
    collectTargetInfo({ kind: 'element', x, y, el, immediate }),
  );
}

function selectRegion(
  rect: { x: number; y: number; width: number; height: number },
  releaseX: number,
  releaseY: number,
  immediate: boolean,
): void {
  if (!state) return;
  const box = placeDocBox('region-box', rect);
  const marker = placeMarker(
    releaseX + window.scrollX,
    releaseY + window.scrollY,
    state.markerNumber,
  );
  establishPending(
    { kind: 'region', marker, extras: [box], el: null },
    collectTargetInfo({ kind: 'region', x: releaseX, y: releaseY, region: rect, immediate }),
  );
}

function trySelectExistingTextSelection(): boolean {
  if (!state) return false;
  try {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
    const text = normText(sel.toString(), MAX_SELECTED_TEXT);
    if (!text) return false;
    const range = sel.getRangeAt(0);
    const rects = Array.from(range.getClientRects()).filter(
      (r) => r.width > 1 && r.height > 1,
    );
    if (rects.length === 0) return false;
    const extras = rects
      .slice(0, 50)
      .map((r) => placeDocBox('text-box', { x: r.left, y: r.top, width: r.width, height: r.height }));
    const last = rects[rects.length - 1];
    const x = Math.min(last.right + 4, window.innerWidth - 4);
    const y = last.top + last.height / 2;
    const marker = placeMarker(x + window.scrollX, y + window.scrollY, state.markerNumber);
    const rawAnchorEl =
      sel.anchorNode instanceof Element
        ? sel.anchorNode
        : sel.anchorNode?.parentElement ?? null;
    const anchorEl = nearestHtmlElement(rawAnchorEl) ?? rawAnchorEl;
    establishPending(
      { kind: 'text', marker, extras, el: null },
      collectTargetInfo({ kind: 'text', x, y, el: anchorEl, selectedText: text, immediate: false }),
    );
    return true;
  } catch {
    return false;
  }
}

function enterMode(payload: BrowserCommentEnterModePayload): void {
  exitMode();
  if (!Number.isInteger(payload?.markerNumber) || payload.markerNumber <= 0) {
    throw new Error('invalid marker number');
  }
  const markerNumber = payload.markerNumber;
  state = buildOverlay(markerNumber);
  const s = state;
  syncDocLayerScroll();

  const onMouseDown = (e: MouseEvent) => {
    if (s.pending) return;
    if (!e.shiftKey) return;
    e.preventDefault();
    e.stopPropagation();
    s.drag = { startX: e.clientX, startY: e.clientY, moved: false };
    moveHighlightTo(null);
  };
  const onMouseMove = (e: MouseEvent) => {
    if (s.pending) return;
    if (s.drag) {
      const r = dragRectOf(s.drag, e.clientX, e.clientY);
      if (r.width >= MIN_REGION_SIZE || r.height >= MIN_REGION_SIZE) s.drag.moved = true;
      const st = s.dragRect.style;
      st.display = 'block';
      st.left = `${r.x}px`;
      st.top = `${r.y}px`;
      st.width = `${r.width}px`;
      st.height = `${r.height}px`;
      return;
    }
    moveHighlightTo(pageElementAt(e.clientX, e.clientY));
  };
  const onMouseUp = (e: MouseEvent) => {
    if (!s.drag) return;
    const drag = s.drag;
    s.drag = null;
    s.dragRect.style.display = 'none';
    if (!drag.moved) return;
    e.preventDefault();
    e.stopPropagation();
    const r = dragRectOf(drag, e.clientX, e.clientY);
    if (r.width < MIN_REGION_SIZE && r.height < MIN_REGION_SIZE) return;
    selectRegion(r, e.clientX, e.clientY, e.metaKey || e.ctrlKey);
  };
  const onClick = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (s.pending) return;
    const el = s.hoverTarget ?? pageElementAt(e.clientX, e.clientY);
    if (!el) return;
    selectElement(el, e.clientX, e.clientY, e.metaKey || e.ctrlKey);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (
      e.key !== 'Escape' ||
      e.defaultPrevented ||
      e.repeat ||
      e.isComposing ||
      e.keyCode === 229 ||
      e.altKey ||
      e.ctrlKey ||
      e.metaKey ||
      e.shiftKey
    ) {
      return;
    }
    if (s.pending) return;
    e.preventDefault();
    e.stopPropagation();
    exitMode();
    ipcRenderer.sendToHost(BROWSER_COMMENT_MODE_EXITED_CHANNEL);
  };
  const onScroll = () => {
    syncDocLayerScroll();
    if (!s.pending && !s.drag) moveHighlightTo(null);
  };

  s.blocker.addEventListener('mousedown', onMouseDown, true);
  s.blocker.addEventListener('mousemove', onMouseMove, true);
  s.blocker.addEventListener('mouseup', onMouseUp, true);
  s.blocker.addEventListener('click', onClick, true);
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('scroll', onScroll, true);
  s.cleanupFns.push(() => {
    s.blocker.removeEventListener('mousedown', onMouseDown, true);
    s.blocker.removeEventListener('mousemove', onMouseMove, true);
    s.blocker.removeEventListener('mouseup', onMouseUp, true);
    s.blocker.removeEventListener('click', onClick, true);
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('scroll', onScroll, true);
  });

  trySelectExistingTextSelection();
}

function dragRectOf(
  drag: { startX: number; startY: number },
  x: number,
  y: number,
): { x: number; y: number; width: number; height: number } {
  return {
    x: Math.min(drag.startX, x),
    y: Math.min(drag.startY, y),
    width: Math.abs(x - drag.startX),
    height: Math.abs(y - drag.startY),
  };
}

function exitMode(): void {
  if (!state) return;
  revertAllDesign();
  for (const fn of state.cleanupFns) {
    try {
      fn();
    } catch {
    }
  }
  state.container.remove();
  state = null;
}

function showInteraction(): void {
  if (!state) return;
  state.blocker.style.display = 'block';
  state.blocker.style.cursor = 'crosshair';
}

function hideTransientInteractionVisuals(): void {
  if (!state) return;
  state.highlight.style.display = 'none';
  state.dragRect.style.display = 'none';
}

function cancelPending(): void {
  revertPendingDesign();
  if (!state?.pending) {
    showInteraction();
    return;
  }
  const p = state.pending;
  p.marker.remove();
  for (const el of p.extras) el.remove();
  state.pending = null;
  state.highlight.style.display = 'none';
  showInteraction();
}

function commitPending(payload: BrowserCommentCommitPendingPayload): void {
  if (!state?.pending) throw new Error('missing pending comment');
  const commitNumber = state.pending?.number;
  for (const r of pendingStyleRecords) r.markerNumber = commitNumber;
  committedStyleRecords.push(...pendingStyleRecords);
  pendingStyleRecords = [];
  if (pendingTextRecord) {
    pendingTextRecord.markerNumber = commitNumber;
    committedTextRecords.push(pendingTextRecord);
    pendingTextRecord = null;
  }
  const p = state.pending;
  if (p) {
    for (const el of p.extras) el.remove();
    state.committedMarkers.push({ number: p.number, marker: p.marker });
    state.pending = null;
  }
  if (Number.isInteger(payload?.nextMarkerNumber) && payload.nextMarkerNumber > 0) {
    state.markerNumber = payload.nextMarkerNumber;
  } else {
    state.markerNumber += 1;
  }
  state.highlight.style.display = 'none';
  showInteraction();
}

async function prepareScreenshot(payload?: BrowserCommentPrepareScreenshotPayload): Promise<void> {
  if (!state?.pending) throw new Error('missing pending comment');
  if (Array.isArray(payload?.validMarkerNumbers)) {
    const valid = new Set(payload.validMarkerNumbers);
    state.committedMarkers = state.committedMarkers.filter((entry) => {
      if (valid.has(entry.number)) return true;
      entry.marker.remove();
      return false;
    });
    pruneCommittedDesignForInvalidMarkers(valid);
  }
  hideTransientInteractionVisuals();
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve());
    });
  });
}

function registerCommand<T>(
  command: BrowserCommentCommandChannel,
  handler: (payload: T) => void | Promise<void>,
): void {
  ipcRenderer.on(command, (_e, rawEnvelope) => {
    const envelope = rawEnvelope as BrowserCommentCommandEnvelope<T> | undefined;
    if (!envelope || typeof envelope.requestId !== 'string' || !envelope.requestId) return;
    void Promise.resolve()
      .then(() => handler(envelope.payload as T))
      .then(
        () => {
          const result: BrowserCommentCommandResult = {
            requestId: envelope.requestId,
            command,
            ok: true,
          };
          ipcRenderer.sendToHost(BROWSER_COMMENT_COMMAND_RESULT_CHANNEL, result);
        },
        () => {
          const result: BrowserCommentCommandResult = {
            requestId: envelope.requestId,
            command,
            ok: false,
          };
          ipcRenderer.sendToHost(BROWSER_COMMENT_COMMAND_RESULT_CHANNEL, result);
        },
      );
  });
}

registerCommand<BrowserCommentEnterModePayload>(BROWSER_COMMENT_ENTER_MODE_CHANNEL, enterMode);
registerCommand<void>(BROWSER_COMMENT_EXIT_MODE_CHANNEL, exitMode);
registerCommand<void>(BROWSER_COMMENT_CANCEL_PENDING_CHANNEL, cancelPending);
registerCommand<BrowserCommentCommitPendingPayload>(
  BROWSER_COMMENT_COMMIT_PENDING_CHANNEL,
  commitPending,
);
registerCommand<BrowserCommentPrepareScreenshotPayload | undefined>(
  BROWSER_COMMENT_PREPARE_SCREENSHOT_CHANNEL,
  prepareScreenshot,
);
ipcRenderer.on(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, (_e, payload) => {
  try {
    applyDesignPreview(payload as BrowserCommentDesignPreviewPayload);
  } catch {
  }
});
ipcRenderer.on(BROWSER_COMMENT_DESIGN_RESET_CHANNEL, () => {
  try {
    revertPendingDesign();
  } catch {
  }
});

if (process.isMainFrame) installBrowserPopupIntent();
installHtmlPreviewFit();
installGuestSwipeNavigation({ isDisabled: () => state !== null });
