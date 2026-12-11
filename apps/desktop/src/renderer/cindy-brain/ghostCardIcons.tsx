import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { Bell, Copy, ExternalLink, FileText, RefreshCw, RotateCcw, Settings, type LucideIcon } from 'lucide-react';
import { isGhostCardIconName, type GhostCardIconName } from '../../shared/ghost';

const ICONS = {
  settings: Settings,
  copy: Copy,
  'rotate-ccw': RotateCcw,
  'refresh-cw': RefreshCw,
  bell: Bell,
  'file-text': FileText,
  'external-link': ExternalLink,
} satisfies Record<GhostCardIconName, LucideIcon>;
const markup = new Map<LucideIcon, string>();

export function appIconMarkup(Icon: LucideIcon): string {
  const cached = markup.get(Icon);
  if (cached) return cached;
  const host = document.createElement('div');
  const root = createRoot(host);
  flushSync(() => root.render(<Icon size="100%" aria-hidden="true" />));
  const html = host.innerHTML;
  root.unmount();
  if (html) markup.set(Icon, html);
  return html;
}

export function preloadAppIconMarkup(icons: readonly LucideIcon[]): void {
  if (typeof document === 'undefined') return;
  for (const Icon of icons) appIconMarkup(Icon);
}

preloadAppIconMarkup(Object.values(ICONS));

function iconMarkup(name: GhostCardIconName): string {
  return appIconMarkup(ICONS[name]);
}

export function fillGhostCardIcons(doc: Document): void {
  doc.querySelectorAll<HTMLElement>('[data-ghost-icon]').forEach((slot) => {
    const name = slot.dataset.ghostIcon ?? '';
    if (!isGhostCardIconName(name) || slot.dataset.xdtIconFilled === name) return;
    const svg = iconMarkup(name);
    if (!svg) return;
    slot.innerHTML = svg;
    slot.dataset.xdtIconFilled = name;
  });
}
