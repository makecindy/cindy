// @vitest-environment jsdom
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
