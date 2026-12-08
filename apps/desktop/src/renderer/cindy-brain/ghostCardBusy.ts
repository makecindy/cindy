import type { GhostCardBusyState } from '@cindy/maker-shared/ghost-card-action';

// Draws a card's in-flight click inside its sandboxed document: the clicked control shows a small
// spinner and the processing text it declared, every other control is dimmed and locked. The card
// document is re-synced from the plugin's HTML on each update, so this is re-applied after every
// sync and undone by re-syncing (see clearGhostCardBusyMarks).

const STYLE_ID = 'card-busy';
// The spin speed is the app's spinner token, copied in from the app document (cards do not load
// the app's tokens). Reduced motion keeps the ring still.
const STYLE = '[data-xdt-busy-spinner]{display:inline-block;box-sizing:border-box;width:0.9em;height:0.9em;' +
  'margin-inline-end:0.4em;vertical-align:-0.12em;border:1.5px solid currentColor;border-right-color:transparent;' +
  'border-radius:50%;animation-name:xdt-busy-spin;animation-duration:var(--motion-spinner-cycle);' +
  'animation-timing-function:linear;animation-iteration-count:infinite;order:-1}' +
  '@keyframes xdt-busy-spin{to{transform:rotate(360deg)}}' +
  '@media (prefers-reduced-motion:reduce){[data-xdt-busy-spinner]{animation:none}}';

function ensureStyle(doc: Document): void {
  if (doc.head.querySelector(`style[data-xdt-host-style="${STYLE_ID}"]`)) return;
  const style = doc.createElement('style');
  style.dataset.xdtHostStyle = STYLE_ID;
  const cycle = getComputedStyle(document.documentElement).getPropertyValue('--motion-spinner-cycle').trim();
  style.textContent = (cycle ? `:root{--motion-spinner-cycle:${cycle}}` : '') + STYLE;
  doc.head.appendChild(style);
}

export function applyGhostCardBusyVisual(doc: Document, busy: GhostCardBusyState): void {
  if (!doc.head || !doc.body) return;
  ensureStyle(doc);
  for (const el of doc.querySelectorAll<HTMLElement>('[data-ghost-action]')) {
    el.setAttribute('aria-disabled', 'true');
    el.style.pointerEvents = 'none';
    if (el.dataset.ghostAction !== busy.actionId) {
      el.style.opacity = '0.5';
      continue;
    }
    el.setAttribute('aria-busy', 'true');
    if (!busy.label || el.dataset.xdtBusy === busy.label) continue;
    el.dataset.xdtBusy = busy.label;
    const spinner = doc.createElement('span');
    spinner.setAttribute('data-xdt-busy-spinner', '');
    spinner.setAttribute('aria-hidden', 'true');
    // Some cards draw the button text from aria-label in CSS and leave the button empty: swap that
    // text instead of adding a second one. The next sync restores the card's own label.
    if (!el.textContent?.trim() && el.hasAttribute('aria-label')) {
      el.setAttribute('aria-label', busy.label);
      el.replaceChildren(spinner);
    } else {
      el.replaceChildren(spinner, doc.createTextNode(busy.label));
    }
  }
}

/** Call before re-syncing the document from the card HTML: the sync keeps host-owned `data-xdt-*` marks. */
export function clearGhostCardBusyMarks(doc: Document): void {
  for (const el of doc.querySelectorAll<HTMLElement>('[data-xdt-busy]')) delete el.dataset.xdtBusy;
}
