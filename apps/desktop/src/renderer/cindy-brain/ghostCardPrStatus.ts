import { Check, CircleMinus, CircleX, Clock, type LucideIcon } from 'lucide-react';
import { cardPrLinkKey, cardPrSlotKey, prStatusItemKeys, type PrStatusItemKey, type PrStatusItemTone } from '@cindy/maker-shared';
import type { PrStatusResult } from '@/lib/gitContext.types';
import { PR_STATUS_COLOR, PR_STATUS_ICON } from '@/features/cc-agent/gitContextPrVisuals';
import type { GhostCardTaskAutoArchiveState } from './ghostCardTaskArchive';
import { appIconMarkup, preloadAppIconMarkup } from './ghostCardIcons';

const SLOT_SELECTOR = 'div[data-ghost-pr-status]';
const SLOT_ATTR_RE = / data-ghost-(?:pr-status|pr-open-only|pr-merge-ready|task-archive)="([^"]+)"/;
const OPEN_ONLY_SELECTOR = '[data-ghost-pr-open-only]';
const MERGE_READY_SELECTOR = 'button[data-ghost-pr-merge-ready]';
const TASK_ARCHIVE_SELECTOR = 'button[data-ghost-task-archive]';
type Tone = PrStatusItemTone;
type Label = (key: string, options?: Record<string, unknown>) => string;

export const prStatusSlotKey = cardPrSlotKey;

export function readPrStatusSlotKey(html: string): string | null {
  const m = SLOT_ATTR_RE.exec(html);
  return m ? prStatusSlotKey(m[1]) : null;
}

const CHECK_ITEMS = {
  checksFailed: { label: 'ccAgent.gitContext.pr.failed', icon: CircleX, color: 'var(--error-fg)' },
  checksPending: { label: 'ccAgent.gitContext.pr.pending', icon: Clock, color: undefined },
  checksPassed: { label: 'ccAgent.gitContext.pr.passed', icon: Check, color: 'var(--status-success)' },
  checksSkipped: { label: 'ccAgent.gitContext.pr.skippedLabel', icon: CircleMinus, color: undefined },
} as const satisfies Partial<Record<PrStatusItemKey, { label: string; icon: LucideIcon; color?: string }>>;

preloadAppIconMarkup([...Object.values(CHECK_ITEMS).map((item) => item.icon), PR_STATUS_ICON.merged, PR_STATUS_ICON.closed]);

type Item =
  | { kind: 'check'; key: keyof typeof CHECK_ITEMS; count: number; label: string }
  | { kind: 'text'; tone: Tone; key: PrStatusItemKey; label: string };

export function prStatusItems(status: Extract<PrStatusResult, { ok: true }>, t: Label): Item[] {
  return prStatusItemKeys(status).map(({ tone, key, count }): Item => {
    if (key in CHECK_ITEMS) {
      const check = key as keyof typeof CHECK_ITEMS;
      return { kind: 'check', key: check, count: count ?? 0, label: t(CHECK_ITEMS[check].label) };
    }
    const label = key === 'threadsOpen'
      ? t('ccAgent.gitContext.pr.unresolved', { count })
      : t(`chat.ghostCall.prStatus.${key}`);
    return { kind: 'text', tone, key, label };
  });
}

const slotFallbacks = new WeakMap<HTMLElement, Node[]>();
const initialDisplays = new WeakMap<HTMLElement, { value: string; priority: string }>();

function captureInitialDisplay(el: HTMLElement): { value: string; priority: string } {
  let saved = initialDisplays.get(el);
  if (!saved) {
    saved = { value: el.style.getPropertyValue('display'), priority: el.style.getPropertyPriority('display') };
    initialDisplays.set(el, saved);
  }
  return saved;
}

function restoreInitialDisplay(el: HTMLElement): void {
  const saved = initialDisplays.get(el);
  if (!saved) return;
  if (saved.value) el.style.setProperty('display', saved.value, saved.priority);
  else el.style.removeProperty('display');
}

function applyOpenOnly(doc: Document, lookup: (key: string) => PrStatusResult | undefined): Set<HTMLElement> {
  const hidden = new Set<HTMLElement>();
  for (const el of Array.from(doc.querySelectorAll<HTMLElement>(OPEN_ONLY_SELECTOR))) {
    captureInitialDisplay(el);
    const key = prStatusSlotKey(el.getAttribute('data-ghost-pr-open-only') ?? '');
    const status = key ? lookup(key) : undefined;
    const ended = status?.ok === true && (status.status === 'merged' || status.status === 'closed');
    if (ended) {
      el.style.setProperty('display', 'none', 'important');
      hidden.add(el);
    } else {
      restoreInitialDisplay(el);
    }
  }
  return hidden;
}

function applyMergeReady(doc: Document, lookup: (key: string) => PrStatusResult | undefined, hiddenByOpenOnly: Set<HTMLElement>): void {
  for (const el of Array.from(doc.querySelectorAll<HTMLElement>(MERGE_READY_SELECTOR))) {
    captureInitialDisplay(el);
    if (hiddenByOpenOnly.has(el)) continue;
    const key = prStatusSlotKey(el.getAttribute('data-ghost-pr-merge-ready') ?? '');
    const status = key ? lookup(key) : undefined;
    if (status?.ok === true && status.status === 'open' && status.mergeState === 'CLEAN') {
      el.style.setProperty('display', 'inline-flex', 'important');
    } else if (status?.ok === true && (status.status !== 'open' || status.mergeState !== undefined)) {
      el.style.setProperty('display', 'none', 'important');
    } else {
      restoreInitialDisplay(el);
    }
  }
}

const tileSnapshots = new WeakMap<HTMLElement, { original: HTMLElement; state: 'merged' | 'closed' }>();

function fillPrHeaderTiles(doc: Document, lookup: (key: string) => PrStatusResult | undefined): void {
  for (const card of doc.querySelectorAll('div[data-ghost-width="full"]')) {
    const header = card.firstElementChild;
    const tile = header?.querySelector<HTMLElement>(':scope > div:first-child');
    if (!tile) continue;
    const snapshot = tileSnapshots.get(tile);
    if (!snapshot && (tile.style.display !== 'grid' || tile.childElementCount !== 1 ||
      !tile.firstElementChild?.matches('span') || tile.textContent?.trim() || tile.querySelector(':not(span), [data-ghost-action]'))) continue;

    const title = tile.nextElementSibling?.querySelector('[data-ghost-copy-link], a[data-ghost-link], a[href]');
    const url = title?.getAttribute('data-ghost-copy-link') ?? title?.getAttribute('data-ghost-link') ?? title?.getAttribute('href');
    const key = url && cardPrLinkKey(url);
    if (!key) continue;
    const marker = card.querySelector('[data-ghost-pr-status], [data-ghost-task-archive], [data-ghost-pr-open-only]');
    if (prStatusSlotKey(marker?.getAttribute('data-ghost-pr-status') ?? marker?.getAttribute('data-ghost-task-archive') ??
      marker?.getAttribute('data-ghost-pr-open-only') ?? '') !== key) continue;

    const status = lookup(key);
    if (!status?.ok || (status.status !== 'merged' && status.status !== 'closed')) {
      if (snapshot) tile.replaceWith(snapshot.original);
      continue;
    }
    if (snapshot?.state === status.status) continue;
    const liveTile = tile.cloneNode(false) as HTMLElement;
    liveTile.dataset.xdtPrTile = status.status;
    const color = PR_STATUS_COLOR[status.status];
    liveTile.style.color = color;
    liveTile.style.background = `color-mix(in srgb, ${color} 16%, transparent)`;
    const glyph = doc.createElement('span');
    glyph.style.cssText = 'display:block;width:16px;height:16px';
    glyph.innerHTML = appIconMarkup(PR_STATUS_ICON[status.status]);
    liveTile.append(glyph);
    tileSnapshots.set(liveTile, { original: snapshot?.original ?? tile, state: status.status });
    tile.replaceWith(liveTile);
  }
}

function applyTaskArchive(doc: Document, lookup: (key: string) => PrStatusResult | undefined, taskEligible: boolean, t: Label): boolean {
  let autoArchive = false;
  for (const el of Array.from(doc.querySelectorAll<HTMLElement>(TASK_ARCHIVE_SELECTOR))) {
    const key = prStatusSlotKey(el.getAttribute('data-ghost-task-archive') ?? '');
    const status = key ? lookup(key) : undefined;
    const live = status?.ok === true ? status.status : undefined;
    const ended = taskEligible && !!key && live === 'merged';
    el.setAttribute('aria-label', t('chat.ghostCall.taskArchiveNow'));
    if (ended) el.style.setProperty('display', 'inline-flex', 'important');
    else el.style.setProperty('display', 'none', 'important');
    if (ended && live === 'merged' && el.hasAttribute('data-ghost-task-archive-auto')) autoArchive = true;
  }
  return autoArchive;
}

const AUTO_ARCHIVE_HINT_ATTR = 'data-x-auto-archive-hint';

export function fillGhostCardTaskAutoArchiveHint(
  doc: Document,
  state: GhostCardTaskAutoArchiveState,
  labels: { pending: string; cancel: string; cancelled: string },
  onCancel: () => void,
): void {
  for (const el of Array.from(doc.querySelectorAll(`[${AUTO_ARCHIVE_HINT_ATTR}]`))) el.remove();
  if (state === 'inactive') return;
  const button = Array.from(doc.querySelectorAll<HTMLElement>(TASK_ARCHIVE_SELECTOR))
    .find((el) => el.hasAttribute('data-ghost-task-archive-auto') && el.style.display !== 'none');
  if (!button?.parentElement) return;
  const hint = doc.createElement('span');
  hint.setAttribute(AUTO_ARCHIVE_HINT_ATTR, '');
  hint.style.cssText = 'display:inline-flex;align-items:center;gap:10px;margin-right:12px;font-size:12px;color:var(--text-secondary);min-width:0';
  const label = doc.createElement('span');
  label.textContent = state === 'cancelled' ? labels.cancelled : labels.pending;
  hint.append(label);
  if (state === 'pending') {
    const cancel = doc.createElement('button');
    cancel.type = 'button';
    cancel.textContent = labels.cancel;
    cancel.style.cssText = 'display:inline-flex;align-items:center;flex:none;height:32px;padding:0 12px;' +
      'border:1px solid var(--border-default);border-radius:9999px;font:inherit;font-size:13px;font-weight:500;' +
      'color:var(--text-primary);cursor:pointer;--bg:var(--surface-elevated);background:var(--bg);' +
      '--hover:color-mix(in srgb,var(--surface-elevated),var(--text-primary) 8%)';
    cancel.addEventListener('click', (e) => {
      e.stopPropagation();
      onCancel();
    });
    hint.append(cancel);
  }
  button.parentElement.insertBefore(hint, button);
}

export function fillGhostCardPrStatus(
  doc: Document,
  lookup: (key: string) => PrStatusResult | undefined,
  t: Label,
  taskEligible = false,
  openChecks?: (url: string) => void,
): boolean {
  fillPrHeaderTiles(doc, lookup);
  const hiddenByOpenOnly = applyOpenOnly(doc, lookup);
  applyMergeReady(doc, lookup, hiddenByOpenOnly);
  const autoArchive = applyTaskArchive(doc, lookup, taskEligible, t);
  for (const slot of Array.from(doc.querySelectorAll<HTMLElement>(SLOT_SELECTOR))) {
    const key = prStatusSlotKey(slot.getAttribute('data-ghost-pr-status') ?? '');
    const status = key ? lookup(key) : undefined;
    const items = status?.ok ? prStatusItems(status, t) : [];
    if (!items.length) {
      const original = slotFallbacks.get(slot);
      if (original) {
        slot.replaceChildren(...original);
        slotFallbacks.delete(slot);
      }
      continue;
    }
    if (!slotFallbacks.has(slot)) {
      slot.dataset.xdtPrSlotSource = slot.innerHTML;
      slotFallbacks.set(slot, Array.from(slot.childNodes));
    }
    const row = doc.createElement('div');
    row.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;gap:6px 14px;color:var(--text-secondary)';
    for (const item of items) {
      const checksUrl = item.key === 'checksFailed' && openChecks && key && status?.ok
        && status.provider !== 'gitlab' && cardPrLinkKey(status.htmlUrl) === key
        ? `https://github.com/${key.replace('#', '/pull/')}/checks`
        : null;
      const el = doc.createElement(checksUrl ? 'button' : 'span');
      el.style.cssText = 'display:inline-flex;align-items:center;gap:4px;white-space:nowrap';
      if (checksUrl && openChecks) {
        el.setAttribute('type', 'button');
        el.title = t('ccAgent.gitContext.pr.checks');
        el.style.cssText += ';cursor:pointer;background:none;border:0;padding:0;font:inherit;text-decoration:underline;text-underline-offset:3px';
        el.addEventListener('click', (event) => {
          event.stopPropagation();
          openChecks(checksUrl);
        });
      }
      if (item.kind === 'check') {
        const spec = CHECK_ITEMS[item.key];
        if (item.key === 'checksFailed') el.style.color = spec.color!;
        const icon = doc.createElement('span');
        icon.style.cssText = `display:inline-flex;flex:none;width:12px;height:12px${spec.color && item.key !== 'checksFailed' ? `;color:${spec.color}` : ''}`;
        icon.innerHTML = appIconMarkup(spec.icon);
        const count = doc.createElement('span');
        count.style.cssText = 'font-weight:500;font-variant-numeric:tabular-nums';
        count.textContent = String(item.count);
        el.append(icon, count, doc.createTextNode(item.label));
      } else {
        const color = item.key === 'threadsOpen' ? 'var(--status-bar-accent)'
          : item.tone === 'bad' ? 'var(--error-fg)'
            : item.key === 'merged' ? PR_STATUS_COLOR.merged : item.key === 'mergeReady' ? 'var(--status-success)' : '';
        if (color) el.style.color = color;
        el.textContent = item.label;
      }
      row.append(el);
    }
    slot.replaceChildren(row);
  }
  return autoArchive;
}
