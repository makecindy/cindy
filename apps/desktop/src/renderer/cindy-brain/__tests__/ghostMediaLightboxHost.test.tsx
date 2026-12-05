// @vitest-environment jsdom
/**
 * 独立文件说明：这里验证 GhostMediaLightboxHost 的宿主级 viewer-kind 切换与
 * ImageLightbox 的 leaveGuardRef 生命周期，需同时替身图片/视频查看器并接管
 * ghosts 预览桥；现有 ghostMediaHandover* 测试只覆盖拖放/交接解析，环境不同，
 * 不能并入。
 *
 * 测试价值
 * - 生产入口与可观察结果：真实 GhostMediaLightboxHost 收到 image→video 请求时，
 *   先调用已挂载图片查看器的离开守卫；守卫结算后才挂载视频查看器。video→image
 *   没有图片编辑器可卸载，直接切换。
 * - Bug／规则依据：#11952 round 36 review PRRT_kwDOTgdRUs6-Eg6g；
 *   docs/design-rules/attachment-preview.md「宿主把浮窗改指到新图时先走确认」。
 * - 现有覆盖缺口：filePreviewLightboxHost 测试覆盖文件预览宿主，但不覆盖插件面板
 *   媒体桥；旧实现直接 setMedia，卸载图片编辑器时没有未保存标注确认。
 * - 最小失败输入：挂载 image 并注册守卫 -> 发起 video 请求；修复前视频立即出现，
 *   守卫调用次数为 0。
 * - tier：unit；三个用例合并在同一 jsdom 文件，单独运行低于 5s。
 */
import React, { useEffect } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const guardState = vi.hoisted(() => ({
  calls: 0,
  resolve: null as null | (() => void),
  settle: null as null | (() => void),
  outcome: 'applied' as 'applied' | 'busy',
}));

vi.mock('@/components/chat/ImageLightbox', () => ({
  ImageLightbox: ({
    src,
    leaveGuardRef,
    onLeaveSettled,
  }: {
    src: string;
    leaveGuardRef?: { current: ((leave: () => void) => Promise<string>) | null };
    onLeaveSettled?: () => void;
  }) => {
    useEffect(() => {
      guardState.settle = onLeaveSettled ?? null;
    }, [onLeaveSettled]);
    useEffect(() => {
      if (!leaveGuardRef) return;
      leaveGuardRef.current = (leave: () => void) =>
        new Promise<string>((resolve) => {
          guardState.calls += 1;
          if (guardState.outcome === 'busy') {
            resolve('busy');
            return;
          }
          guardState.resolve = () => {
            leave();
            resolve('applied');
          };
        });
      return () => {
        leaveGuardRef.current = null;
      };
    }, [leaveGuardRef]);
    return React.createElement('div', { 'data-testid': 'image-lightbox', 'data-src': src });
  },
  imageSourceSnapshotFields: (displayed: Record<string, unknown>) => ({
    src: displayed.src,
    sessionId: displayed.sessionId,
    filename: displayed.filename,
    galleryId: displayed.galleryId ?? null,
    galleryTarget: displayed.galleryTarget ?? null,
    galleryOccurrence: displayed.galleryOccurrence ?? null,
    enableGallery: displayed.enableGallery ?? false,
    annotationFallbackSrc: displayed.annotationFallbackSrc ?? null,
    autoAnnotate: displayed.autoAnnotate ?? false,
    annotationDisabled: displayed.annotationDisabled ?? false,
  }),
}));

vi.mock('@/components/chat/VideoLightbox', () => ({
  VideoLightbox: ({ src }: { src: string }) =>
    React.createElement('div', { 'data-testid': 'video-lightbox', 'data-src': src }),
}));

import { GhostMediaLightboxHost } from '../GhostMediaLightboxHost';

type PreviewMediaPayload = { src: string; kind?: 'image' | 'video' };

function mountHost() {
  let emit: ((payload: PreviewMediaPayload) => void) | undefined;
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      ghosts: {
        onPreviewMedia: (callback: (payload: PreviewMediaPayload) => void) => {
          emit = callback;
          return () => {};
        },
      },
    },
  });
  const view = render(<GhostMediaLightboxHost sessionId="task" />);
  return {
    ...view,
    emit: (payload: PreviewMediaPayload) => {
      if (!emit) throw new Error('preview media bridge not registered');
      emit(payload);
    },
  };
}

describe('GhostMediaLightboxHost', () => {
  afterEach(() => {
    cleanup();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    guardState.calls = 0;
    guardState.resolve = null;
    guardState.settle = null;
    guardState.outcome = 'applied';
    vi.clearAllMocks();
  });

  it('settles the image leave guard before switching to a panel video', async () => {
    const host = mountHost();
    await act(async () => host.emit({ src: 'a.png', kind: 'image' }));
    expect(screen.getByTestId('image-lightbox').getAttribute('data-src')).toBe('a.png');

    await act(async () => host.emit({ src: 'b.mp4', kind: 'video' }));
    expect(guardState.calls).toBe(1);
    expect(screen.queryByTestId('video-lightbox')).toBeNull();
    expect(screen.getByTestId('image-lightbox').getAttribute('data-src')).toBe('a.png');

    await act(async () => {
      guardState.resolve?.();
    });
    expect(screen.queryByTestId('image-lightbox')).toBeNull();
    expect(screen.getByTestId('video-lightbox').getAttribute('data-src')).toBe('b.mp4');
  });

  // 测试价值
  // - 生产入口与可观察结果：图片→视频守卫在途时，后来的图片 B 也排队；守卫结算后
  //   只应用 B，旧视频请求不会覆盖最新图片。
  // - Bug／规则依据：#11952 round 38 review PRRT_kwDOTgdRUs6-aNfH。
  // - 现有覆盖缺口：上一轮只在 image→video 分支内检查 guardInFlightRef，后来的
  //   image 请求直接 applyMedia 并清空 pendingMediaRef。
  // - 最小失败输入：image A -> video V（守卫挂起）-> image B -> 守卫完成；
  //   修复前 B 立即挂载，守卫完成时又被 V 覆盖。
  // - tier：unit；合并在同一 jsdom 文件，单独运行低于 5s。
  it('applies only the newest request after an in-flight media guard', async () => {
    const host = mountHost();
    await act(async () => host.emit({ src: 'a.png', kind: 'image' }));
    await act(async () => host.emit({ src: 'b.mp4', kind: 'video' }));
    expect(guardState.calls).toBe(1);
    expect(screen.getByTestId('image-lightbox').getAttribute('data-src')).toBe('a.png');

    await act(async () => host.emit({ src: 'c.png', kind: 'image' }));
    expect(screen.getByTestId('image-lightbox').getAttribute('data-src')).toBe('a.png');
    expect(screen.queryByTestId('video-lightbox')).toBeNull();

    await act(async () => {
      guardState.resolve?.();
    });
    expect(screen.queryByTestId('video-lightbox')).toBeNull();
    expect(screen.getByTestId('image-lightbox').getAttribute('data-src')).toBe('c.png');
  });

  it('does not need an image leave guard when switching from video to image', async () => {
    const host = mountHost();
    await act(async () => host.emit({ src: 'b.mp4', kind: 'video' }));
    expect(screen.getByTestId('video-lightbox').getAttribute('data-src')).toBe('b.mp4');

    await act(async () => host.emit({ src: 'a.png', kind: 'image' }));
    expect(guardState.calls).toBe(0);
    expect(screen.queryByTestId('video-lightbox')).toBeNull();
    expect(screen.getByTestId('image-lightbox').getAttribute('data-src')).toBe('a.png');
  });

  // 测试价值
  // - 生产入口与可观察结果：图片离开守卫因独立发送操作返回 busy 时保留视频请求；
  //   操作完成后 onLeaveSettled 重新结算，视频查看器最终挂载。
  // - Bug／规则依据：#11952 round 60 review PRRT_kwDOTgdRUs7AG_TU。
  // - 现有覆盖缺口：上一轮 busy 分支把视频请求当作取消清空，且没有操作完成回调。
  // - 最小失败输入：image A -> video V（守卫 busy）-> 操作完成；修复前 V 永久丢失。
  // - tier：unit；复用同一 jsdom 文件与 mock，无真实等待。
  it('replays a video request after a busy image operation settles', async () => {
    const host = mountHost();
    await act(async () => host.emit({ src: 'a.png', kind: 'image' }));
    guardState.outcome = 'busy';
    await act(async () => host.emit({ src: 'b.mp4', kind: 'video' }));
    expect(guardState.calls).toBe(1);
    expect(screen.getByTestId('image-lightbox').getAttribute('data-src')).toBe('a.png');
    expect(screen.queryByTestId('video-lightbox')).toBeNull();

    guardState.outcome = 'applied';
    await act(async () => {
      guardState.settle?.();
    });
    expect(guardState.calls).toBe(2);
    expect(screen.getByTestId('image-lightbox').getAttribute('data-src')).toBe('a.png');
    expect(screen.queryByTestId('video-lightbox')).toBeNull();

    await act(async () => {
      guardState.resolve?.();
    });
    expect(screen.queryByTestId('image-lightbox')).toBeNull();
    expect(screen.getByTestId('video-lightbox').getAttribute('data-src')).toBe('b.mp4');
  });
});
