// @vitest-environment jsdom
/**
 * chatMediaLightboxFocus.test.ts — 图片/模型预览的键盘焦点契约。
 *
 * 与 chatVideoView.test.ts 对位,覆盖 review 指出的"image/model 路径同样
 * 没有把焦点移进 lightbox"的一半:不 mock ImageLightbox / ModelLightbox,
 * 用真实组件断言键盘打开后焦点进入弹窗(FocusScope 挂载焦点)、Esc 延迟
 * 关闭后回到预览触发器。图片路径同时保留集合入口的键盘断言。
 */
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

// ModelLightbox 首次打开时才动态加载 @google/model-viewer。替身只注册一个空的同名
// 自定义元素;fail=true 时模拟分包加载失败。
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
  // 查看器代码改为首次打开时加载;加载失败必须出现可重试的提示,不能一直转圈。
  // 须在任何一次成功加载之前运行(成功后元素已注册,不再走加载路径)。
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

  // ModelLightbox's 2026-06 scheme regression: the custom element reports a
  // parse/load error, but its poster must stay usable and the user gets an
  // inline error with retry. Existing focus tests never dispatch that event. Reuse the real
  // lightbox unit harness, with fake time to detect delayed unwanted closure.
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
    // 真实 ImageLightbox:portal 内出现 alt="" 的大图(触发器缩略图 alt 是
    // 文件名,不会撞)。
    const lightboxImg = document.body.querySelector('img[alt=""]');
    expect(lightboxImg).not.toBeNull();
    expect(lightboxImg?.getAttribute('src')).toBe('xdt-image://control/focus.png');

    // 焦点进入 lightbox(FocusScope 挂载焦点落在 overlay 根),不再留在被
    // 遮罩挡住的预览触发器上。
    expect(document.activeElement?.contains(lightboxImg as Element)).toBe(true);
    expect(document.activeElement).not.toBe(trigger);

    // Esc 延迟关闭:onClose 排在 200ms 渐隐后,此刻焦点仍在 lightbox 内。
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
    // 真实 ModelLightbox:查看器代码就绪后 portal 内出现 <model-viewer>。
    const modelViewer = await waitForModelViewer();

    // 焦点进入 lightbox(FocusScope 挂载焦点落在 overlay 根)。
    expect(document.activeElement?.contains(modelViewer as Element)).toBe(true);
    expect(document.activeElement).not.toBe(trigger);

    // Esc 延迟关闭后回到触发器。
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.activeElement).not.toBe(trigger);

    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(document.body.querySelector('model-viewer')).toBeNull();
    expect(screen.getByRole('button', { name: 'model-preview.png' })).toBeTruthy();
  });
});

// 测试价值
// - 生产入口与可观察结果：lightboxOwnsShortcutTarget 决定集合/图片方向键是否
//   preventDefault；background body 目标必须把快捷键交还对话选区。
// - Bug／规则依据：#11952 round 28 review PRRT_kwDOTgdRUs6933nt；
//   docs/design-rules/attachment-preview.md「背景消息保持可选中」。
// - 现有覆盖缺口：既有焦点测试只覆盖 panel 内焦点与 Esc，未覆盖 body 重定位。
// - 最小失败输入：激活 panel 后 Shift+←/→ 的 KeyboardEvent target 为 document.body。
// - tier：unit；复用现有 jsdom 文件，单独运行低于 5s。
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

  // 测试价值
  // - 生产入口与可观察结果：包含嵌套 [data-text-lightbox-card] 的文本预览外框
  //   仍是自己的前景层；第二下 Esc 不会被内层标记误判为「被遮挡」而吞掉。
  // - Bug／规则依据：#11952 round 37 合并后回归；docs/design-rules/attachment-preview.md
  //   「Esc 只由最上层消费」。
  // - 现有覆盖缺口：body 目标测试只有单层 panel，没有覆盖外层选择器命中子层。
  // - 最小失败输入：外层 [data-lightbox-layer] + 内层 [data-text-lightbox-card]；
  //   修复前 isLightboxCovered(outer) 返回 true。
  // - tier：unit；合并进现有 jsdom 文件，单独运行低于 5s。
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
