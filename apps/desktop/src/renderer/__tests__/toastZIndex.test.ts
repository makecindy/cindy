// @vitest-environment jsdom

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

const textLightboxSource = readFileSync(
  resolve(__dirname, '..', 'components', 'chat', 'TextLightbox.tsx'),
  'utf8',
);

const imageLightboxSource = readFileSync(
  resolve(__dirname, '..', 'components', 'chat', 'ImageLightbox.tsx'),
  'utf8',
);

describe('Toast z-index — sits above all overlays (symptom #1)', () => {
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

  it('TextLightbox overlay still uses the fullscreen layer (below toast layer)', () => {
    expect(textLightboxSource).toMatch(/TEXT_LIGHTBOX_OVERLAY_Z_INDEX\s*=\s*Z_INDEX_LAYERS\.fullscreen\b/);
  });

  it('ImageLightbox overlay still uses the fullscreen layer (below toast layer)', () => {
    expect(imageLightboxSource).toMatch(/zIndex:\s*Z_INDEX_LAYERS\.fullscreen\b/);
  });
});
