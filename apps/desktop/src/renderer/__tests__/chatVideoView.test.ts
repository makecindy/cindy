// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}));
vi.mock('@/hooks/useRemoteMediaUrl', () => ({ useRemoteMediaUrl: (url: string) => url }));

import { ChatVideoView } from '../components/chat/ChatVideoView';
import { VideoLightbox } from '../components/chat/VideoLightbox';
import { Tooltip } from '@/components/ui/tooltip';
import { __resetMediaBusForTests } from '@/lib/mediaPlaybackBus';
import { parseRemoteMediaManualRetry, stripRemoteMediaRetry } from '../../shared/remoteMediaUrl';

describe('ChatVideoView inline keyboard controls', () => {
  beforeEach(() => {
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup();
    __resetMediaBusForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['Enter', ' '])('keeps %s with the native player and lets Tab leave the message', async (key) => {
    const user = userEvent.setup();
    const view = render(React.createElement(React.Fragment, null,
      React.createElement('button', null, 'Before'),
      React.createElement(ChatVideoView, { src: 'xdt-video://control/clip.mp4', filename: 'clip.mp4', variant: 'tool-output' }),
      React.createElement('button', null, 'After'),
    ));
    screen.getByRole('button', { name: 'Before' }).focus();
    await user.tab();
    const video = view.container.querySelector('video')!;
    expect(document.activeElement).toBe(video);
    expect(video.controls).toBe(true);
    expect(video.getAttribute('src')).toBe('xdt-video://control/clip.mp4');

    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    fireEvent(video, event);
    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(video);
    expect(view.container.querySelectorAll('video')).toHaveLength(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'chat.lightbox.close' })).toBeNull();

    await user.tab();
    const save = screen.getByRole('button', { name: 'chat.media.saveAs' });
    expect(document.activeElement).toBe(save);
    await user.tab();
    const preview = screen.getByRole('button', { name: 'attachmentPreview.open' });
    expect(document.activeElement).toBe(preview);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'After' }));
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(preview);
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(save);
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(video);
  });
});

describe('ChatVideoView 加载失败', () => {
  beforeEach(() => {
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup();
    __resetMediaBusForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it('换成新地址后重新加载，不沿用上一个地址的失败态', () => {
    const video = (src: string) =>
      React.createElement(Tooltip.Provider, null,
        React.createElement(ChatVideoView, { src, filename: 'clip.mp4', variant: 'tool-output' }));
    const view = render(video('xdt-file://local/?path=%2Ftask%2Fmissing.mp4'));
    fireEvent.error(view.container.querySelector('video')!);
    expect(screen.getByText('chat.media.videoUnavailable')).toBeTruthy();

    view.rerender(video('xdt-file://local/?path=%2Ftask%2Ffilm%2Fclip.mp4'));
    expect(screen.queryByText('chat.media.videoUnavailable')).toBeNull();
    expect(view.container.querySelector('video')?.getAttribute('src')).toBe('xdt-file://local/?path=%2Ftask%2Ffilm%2Fclip.mp4');
  });

  it('远程视频播放失败后按退避自动重载，并保留手动重试入口', () => {
    vi.useFakeTimers();
    try {
      const remoteSrc = 'cindy-remote-media://m/ZGV2LTE/Y2luZHktbWVkaWE6Ly9ibG9icy9hLm1wNA';
      const view = render(
        React.createElement(Tooltip.Provider, null,
          React.createElement(ChatVideoView, { src: remoteSrc, filename: 'demo.mp4', variant: 'tool-output' })),
      );
      fireEvent.error(view.container.querySelector('video')!);
      expect(screen.getByText('chat.media.videoUnavailable')).toBeTruthy();

      act(() => vi.advanceTimersByTime(2000));
      expect(view.container.querySelector('video')?.getAttribute('src')).toBe(remoteSrc);
      expect(
        parseRemoteMediaManualRetry(view.container.querySelector('video')?.getAttribute('src') ?? ''),
      ).toBeUndefined();

      fireEvent.error(view.container.querySelector('video')!);
      const retryBtn = screen.getByRole('button', { name: 'chat.errorBanner.retry' });
      fireEvent.click(retryBtn);
      const manualRetrySrc = view.container.querySelector('video')?.getAttribute('src') ?? '';
      expect(parseRemoteMediaManualRetry(manualRetrySrc)).toBeTruthy();
      expect(stripRemoteMediaRetry(manualRetrySrc)).toBe(remoteSrc);

      fireEvent.error(view.container.querySelector('video')!);
      act(() => vi.advanceTimersByTime(2000));
      expect(view.container.querySelector('video')?.getAttribute('src')).toBe(remoteSrc);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('VideoLightbox foreground layer', () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it.each(['video', 'audio'] as const)('registers the %s preview as a foreground layer', (kind) => {
    render(
      React.createElement(VideoLightbox, {
        src: 'xdt-video://control/clip.mp4',
        kind,
        onClose: vi.fn(),
      }),
    );
    expect(document.querySelector('[data-lightbox-layer]')).not.toBeNull();
  });
});

