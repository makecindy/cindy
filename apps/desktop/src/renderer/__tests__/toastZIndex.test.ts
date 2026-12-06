// @vitest-environment jsdom

/**
 * toastZIndex.test.ts
 * ---------------------------------------------------------------------------
 * Regression tests for: file-modal-and-toast-polish (2026-04-19) — symptom #1
 *
 * Toast must always sit ABOVE every Modal/Lightbox/Dialog. Lightboxes and the
 * splash screen sit on the `fullscreen` layer (9999), dialogs on `modal`…
 * `modal-nested` (10000–10002), menus/tips on `dropdown`/`tooltip`; the Toast
 * container uses the `toast` layer (10100) so it wins the z-index race even when
 * Modals + Lightboxes are stacked in document.body via Portals
 * (DESIGN.md §6 z-index layers).
 *
 * Token ordering alone is not enough: #root layout containment creates a
 * separate stacking context, so also verify the actual mounted portal targets.
 */

import { describe, it, expect, onTestFinished, vi } from 'vitest';
import { createElement } from 'react';
import { render } from '@testing-library/react';
import { ToastContainer } from '../components/ui/toast/ToastContainer';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Z_INDEX_LAYERS } from '../styles/generated/token-mappings';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const toastContainerSource = readFileSync(
  resolve(__dirname, '..', 'components', 'ui', 'toast', 'ToastContainer.tsx'),
  'utf8',
);

const previewWindowSource = readFileSync(
  resolve(__dirname, '..', 'components', 'chat', 'PreviewWindow.tsx'),
  'utf8',
);

const imageLightboxSource = readFileSync(
  resolve(__dirname, '..', 'components', 'chat', 'ImageLightbox.tsx'),
  'utf8',
);

describe('Toast z-index — sits above all overlays (symptom #1)', () => {
  // Includes modal-blocking: a toast never blocks interaction, so it stays above the session-expired
  // prompt instead of being hidden behind its scrim (DESIGN.md §6, 2026-11-22).
  it('ToastContainer class uses the toast layer, above lightboxes, dialogs, menus and blocking prompts', () => {
    expect(toastContainerSource).toMatch(/className="[^"]*\bz-toast\b(?!-)[^"]*"/);
    for (const below of ['fullscreen', 'modal', 'modal-raised', 'modal-nested', 'dropdown', 'tooltip', 'modal-popover-nested', 'modal-blocking'] as const) {
      expect(Z_INDEX_LAYERS.toast).toBeGreaterThan(Z_INDEX_LAYERS[below]);
    }
  });

  it('mounts both actual toast containers directly under body, outside #root, and cleans them up', () => {
    const root = document.createElement('div');
    root.id = 'root';
    document.body.appendChild(root);
    onTestFinished(() => root.remove());

    const view = render(createElement(ToastContainer), { container: root });
    onTestFinished(() => view.unmount());
    const containers = Array.from(document.querySelectorAll('[data-toast-container]'));
    expect(containers.map((node) => node.getAttribute('data-toast-container'))).toEqual(['top-center', 'top-right']);
    for (const container of containers) {
      expect(container.parentElement).toBe(document.body);
      expect(root.contains(container)).toBe(false);
      expect(container.classList.contains('z-toast')).toBe(true);
    }
    view.unmount();
    expect(document.querySelectorAll('[data-toast-container]')).toHaveLength(0);
  });

  it('shared preview window layer uses the fullscreen layer (below toast layer)', () => {
    // TextLightbox and the other non-modal viewers portal through this shared
    // layer; its ordering is what guarantees a Toast wins even when the
    // portal mounts later in document.body. It replaces the old assertion on
    // TEXT_LIGHTBOX_OVERLAY_Z_INDEX in TextLightbox: this PR moved every
    // non-image viewer onto PreviewWindow, so the shared shell owns the layer.
    expect(previewWindowSource).toMatch(/zIndex:\s*Z_INDEX_LAYERS\.fullscreen\b/);
  });

  it('ImageLightbox overlay still uses the fullscreen layer (below toast layer)', () => {
    expect(imageLightboxSource).toMatch(/zIndex:\s*Z_INDEX_LAYERS\.fullscreen\b/);
  });
});
