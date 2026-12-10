// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | { defaultValue?: string }) =>
      typeof fallback === 'string' ? fallback : fallback?.defaultValue ?? key,
  }),
}));

vi.mock('@/hooks/useRemoteMediaUrl', () => ({
  useRemoteMediaUrl: (url: string) => url,
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));

const modelViewerPackage = vi.hoisted(() => ({ fail: false }));
vi.mock('@google/model-viewer', () => {
  if (modelViewerPackage.fail) throw new Error('model-viewer chunk failed to load');
  if (!customElements.get('model-viewer')) {
    customElements.define('model-viewer', class extends HTMLElement {});
  }
  return {};
});

import { ChatImageView } from '../components/chat/ChatImageView';
import { ModelLightbox } from '../components/chat/ModelLightbox';
import {
  activateLightboxLayer,
  isLightboxCovered,
  lightboxOwnsShortcutTarget,
} from '@/lib/lightboxLayer';
import { toast } from '@/lib/toast';

afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

function waitForModelViewer(): Promise<Element> {
  return vi.waitFor(() => {
    const viewer = document.body.querySelector('model-viewer');
    if (!viewer) throw new Error('model-viewer not rendered yet');
    return viewer;
  });
}

describe('ChatImageView 键盘交互(真实 ImageLightbox / ModelLightbox)', () => {
  it('shows the inline error when the 3D viewer code fails to load, and retry recovers', async () => {
    modelViewerPackage.fail = true;
    const url = 'cindy-media://blobs/' + 'f'.repeat(64) + '.glb';
    await act(async () => {
      render(React.createElement(ModelLightbox, { source: { kind: 'blob', url }, onClose: vi.fn() }));
      await vi.dynamicImportSettled();
    });

    expect(screen.getByText('chat.media.modelLoadFailed')).toBeTruthy();
    expect(screen.queryByText('正在加载 3D 模型…')).toBeNull();
    expect(document.body.querySelector('model-viewer')).toBeNull();

    modelViewerPackage.fail = false;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'attachmentPreview.retry' }));
      await vi.dynamicImportSettled();
    });
    const viewer = await waitForModelViewer();
    expect(viewer.getAttribute('src')).toBe(url);
    expect(screen.queryByText('chat.media.modelLoadFailed')).toBeNull();
  });

  it('reports a model load error and keeps the preview open', async () => {
    const onClose = vi.fn();
    const url = 'cindy-media://blobs/' + 'f'.repeat(64) + '.glb';
    render(React.createElement(ModelLightbox, { source: { kind: 'blob', url }, onClose }));
    const viewer = await waitForModelViewer();
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.error(viewer);
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(screen.getByText('chat.media.modelLoadFailed')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'attachmentPreview.retry' })).toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(viewer.isConnected).toBe(true);
    expect(viewer.getAttribute('src')).toBe(url);
  });

  it('Enter 打开图片预览:焦点进入 lightbox,Esc 延迟关闭后回到触发器', async () => {
    render(
      React.createElement(ChatImageView, {
        src: 'xdt-image://control/focus.png',
        filename: 'focus.png',
        variant: 'tool-output',
      }),
    );
    fireEvent.load(screen.getByAltText('focus.png'));
    const trigger = screen.getByRole('button', { name: 'focus.png' });
    trigger.focus();

    fireEvent.keyDown(trigger, { key: 'Enter' });
    const lightboxImg = document.body.querySelector('img[alt=""]');
    expect(lightboxImg).not.toBeNull();
    expect(lightboxImg?.getAttribute('src')).toBe('xdt-image://control/focus.png');

    expect(document.activeElement?.contains(lightboxImg as Element)).toBe(true);
    expect(document.activeElement).not.toBe(trigger);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.activeElement).not.toBe(trigger);

    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(document.body.querySelector('img[alt=""]')).toBeNull();
    expect(screen.getByRole('button', { name: 'focus.png' })).toBeTruthy();
  });

  it('Enter 打开模型预览:焦点进入 lightbox,Esc 延迟关闭后回到触发器', async () => {
    render(
      React.createElement(ChatImageView, {
        src: 'cindy-media://blobs/' + 'e'.repeat(64) + '.png',
        filename: 'model-preview.png',
        variant: 'tool-output',
        modelFile: {
          provider: 'cindy',
          url: 'cindy-media://blobs/' + 'f'.repeat(64) + '.glb',
          format: 'GLB',
        },
      }),
    );
    fireEvent.load(screen.getByAltText('model-preview.png'));
    const trigger = screen.getByRole('button', { name: 'model-preview.png' });
    trigger.focus();

    fireEvent.keyDown(trigger, { key: 'Enter' });
    const modelViewer = await waitForModelViewer();

    expect(document.activeElement?.contains(modelViewer as Element)).toBe(true);
    expect(document.activeElement).not.toBe(trigger);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.activeElement).not.toBe(trigger);

    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(document.body.querySelector('model-viewer')).toBeNull();
    expect(screen.getByRole('button', { name: 'model-preview.png' })).toBeTruthy();
  });
});

describe('lightbox shortcut ownership', () => {
  it('leaves body/documentElement keyboard targets to the background conversation', () => {
    const panel = document.createElement('div');
    panel.setAttribute('data-lightbox-layer', '');
    const child = document.createElement('button');
    panel.append(child);
    document.body.append(panel);
    activateLightboxLayer(panel);
    try {
      expect(lightboxOwnsShortcutTarget(document.body, panel)).toBe(false);
      expect(lightboxOwnsShortcutTarget(document.documentElement, panel)).toBe(false);
      expect(lightboxOwnsShortcutTarget(child, panel)).toBe(true);
    } finally {
      panel.remove();
    }
  });

  it('does not treat a nested preview card as a covering layer', () => {
    const outer = document.createElement('div');
    outer.setAttribute('data-text-lightbox-overlay', '');
    outer.setAttribute('data-lightbox-layer', '');
    const card = document.createElement('div');
    card.setAttribute('data-text-lightbox-card', '');
    outer.append(card);
    document.body.append(outer);
    try {
      expect(isLightboxCovered(outer)).toBe(false);
      expect(lightboxOwnsShortcutTarget(card, outer)).toBe(true);
    } finally {
      outer.remove();
    }
  });
});
