// @vitest-environment jsdom
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDroppedImageUploadCandidate,
  COMPOSER_DROPPED_IMAGE_FILE_PREFIX,
  isComposerDroppedImageUri,
  planDroppedImageBatch,
} from '@/session/droppedImageAttachment';

const mockState = vi.hoisted(() => ({
  imageDropZoneAvailable: true,
  platformOS: 'ios' as 'ios' | 'android' | 'web',
  deleteAsync: vi.fn(async () => undefined),
  nativeViewProps: null as Record<string, unknown> | null,
}));

vi.mock('react-native', () => ({
  Platform: {
    get OS() {
      return mockState.platformOS;
    },
  },
  StyleSheet: {
    create: <T extends Record<string, unknown>>(styles: T) => styles,
  },
  View: ({ children, style, testID }: { children?: React.ReactNode; style?: unknown; testID?: string }) =>
    React.createElement('div', { 'data-testid': testID, 'data-style': JSON.stringify(style) }, children),
}));

vi.mock('expo', () => ({
  requireOptionalNativeModule: (name: string) =>
    name === 'CindyComposer'
      ? { imageDropZone: mockState.imageDropZoneAvailable }
      : null,
  requireNativeView: (_moduleName: string, viewName?: string) => {
    const NativeComponent = (props: Record<string, unknown>) => {
      mockState.nativeViewProps = props;
      return React.createElement(
        'div',
        { 'data-native-view': viewName ?? 'NativeDropZone', 'data-testid': props.testID },
        props.children as React.ReactNode,
      );
    };
    return NativeComponent;
  },
}));

vi.mock('expo-file-system/legacy', () => ({
  deleteAsync: mockState.deleteAsync,
}));

vi.mock('@/theme', async () => {
  const { lightColors } = await import('@/theme/tokens');
  return {
    useTheme: () => ({ colors: lightColors, mode: 'light' }),
    useThemedStyles: <T,>(factory: (colors: typeof lightColors) => T) => factory(lightColors),
  };
});

describe('isComposerDroppedImageUri', () => {
  it('recognizes drop-owned cache uris with or without query and hash', () => {
    expect(isComposerDroppedImageUri(`file:///cache/${COMPOSER_DROPPED_IMAGE_FILE_PREFIX}abc.png`)).toBe(true);
    expect(isComposerDroppedImageUri(`file:///cache/${COMPOSER_DROPPED_IMAGE_FILE_PREFIX}123.heic?v=1#top`)).toBe(true);
    expect(isComposerDroppedImageUri('file:///cache/cindy-composer-paste-1.png')).toBe(false);
    expect(isComposerDroppedImageUri('file:///Photos/IMG_0001.jpg')).toBe(false);
  });
});

describe('planDroppedImageBatch', () => {
  const dropUri = (name: string) => `file:///cache/${COMPOSER_DROPPED_IMAGE_FILE_PREFIX}${name}`;

  it('preserves order, deduplicates within batch and against existing sha256, and collects cleanup uris', () => {
    const plan = planDroppedImageBatch(
      {
        items: [
          { uri: dropUri('1.png'), fileName: 'a.png', mimeType: 'image/png', sha256: 'AAA' },
          { uri: dropUri('2.png'), fileName: 'dup-in-batch.png', mimeType: 'image/png', sha256: 'aaa' },
          { uri: dropUri('3.jpg'), fileName: 'existing.jpg', mimeType: 'image/jpeg', sha256: 'bbb' },
          { uri: dropUri('4.webp'), fileName: 'b.webp', mimeType: 'image/webp', sha256: 'ccc' },
        ],
        totalCount: 4,
        failedCount: 0,
      },
      {
        remainingSlots: 5,
        existingSha256s: new Set(['bbb']),
      },
    );

    expect(plan.accepted.map((item) => item.fileName)).toEqual(['a.png', 'b.webp']);
    expect(plan.cleanupUris).toEqual([dropUri('2.png'), dropUri('3.jpg')]);
    expect(plan.dedupedCount).toBe(2);
    expect(plan.limitExceeded).toBe(false);
    expect(plan.failedCount).toBe(0);
  });

  it('enforces remainingSlots and marks overflow owned files for cleanup', () => {
    const plan = planDroppedImageBatch(
      {
        items: [
          { uri: dropUri('1.png'), fileName: '1.png', sha256: 'h1' },
          { uri: dropUri('2.png'), fileName: '2.png', sha256: 'h2' },
          { uri: dropUri('3.png'), fileName: '3.png', sha256: 'h3' },
        ],
        totalCount: 3,
        failedCount: 0,
      },
      { remainingSlots: 2 },
    );

    expect(plan.accepted.map((item) => item.uri)).toEqual([dropUri('1.png'), dropUri('2.png')]);
    expect(plan.cleanupUris).toEqual([dropUri('3.png')]);
    expect(plan.limitExceeded).toBe(true);
  });

  it('reports limitExceeded when native truncated items due to zero remaining slots', () => {
    const plan = planDroppedImageBatch(
      {
        items: [],
        totalCount: 3,
        failedCount: 0,
        truncatedCount: 3,
      },
      { remainingSlots: 0 },
    );

    expect(plan.accepted).toEqual([]);
    expect(plan.limitExceeded).toBe(true);
    expect(plan.failedCount).toBe(0);
  });

  it('counts invalid empty uris alongside native failedCount without cleaning external uris', () => {
    const plan = planDroppedImageBatch(
      {
        items: [
          { uri: '   ', fileName: 'empty.png' },
          { uri: 'file:///external/a.png', fileName: 'a.png', sha256: 'ext' },
          { uri: 'file:///external/b.png', fileName: 'b.png', sha256: 'ext' },
        ],
        totalCount: 4,
        failedCount: 1,
      },
      { remainingSlots: 5 },
    );

    expect(plan.accepted.map((item) => item.uri)).toEqual(['file:///external/a.png']);
    expect(plan.cleanupUris).toEqual([]);
    expect(plan.failedCount).toBe(2);
    expect(plan.dedupedCount).toBe(1);
  });
});

describe('buildDroppedImageUploadCandidate', () => {
  it('keeps whitelisted raster formats directly and wires cleanup for owned cache uris', () => {
    const cleanupLocalUris = vi.fn(async () => undefined);
    const onSettled = vi.fn();
    const candidate = buildDroppedImageUploadCandidate(
      {
        uri: `file:///cache/${COMPOSER_DROPPED_IMAGE_FILE_PREFIX}img.png`,
        fileName: 'diagram.png',
        mimeType: 'image/png',
        fileSize: 4096,
        width: 800,
        height: 600,
        sha256: 'abc123',
      },
      0,
      { cleanupLocalUris, onSettled },
    );

    expect(candidate.kind).toBe('image');
    expect(candidate.name).toBe('diagram.png');
    expect(candidate.mimeType).toBe('image/png');
    expect(candidate.size).toBe(4096);
    expect(candidate.resolve).toBeUndefined();
    expect(candidate.cleanupLocalUris).toBe(cleanupLocalUris);
    candidate.onConsumed?.();
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('attaches jpeg conversion resolver for HEIC images and preserves dimensions', async () => {
    const convertToJpeg = vi.fn(async () => 'file:///cache/converted.jpg');
    const candidate = buildDroppedImageUploadCandidate(
      {
        uri: `file:///cache/${COMPOSER_DROPPED_IMAGE_FILE_PREFIX}photo.heic`,
        fileName: 'IMG_0001.heic',
        mimeType: 'image/heic',
        fileSize: 12000,
        width: 4032,
        height: 3024,
      },
      0,
      { deps: { convertToJpeg } },
    );

    expect(candidate.resolve).toBeTypeOf('function');
    const resolved = await candidate.resolve?.();
    expect(convertToJpeg).toHaveBeenCalledTimes(1);
    expect(resolved).toMatchObject({
      uri: 'file:///cache/converted.jpg',
      name: 'IMG_0001.jpg',
      mimeType: 'image/jpeg',
      skipPreprocess: true,
    });
  });

  it('omits cleanupLocalUris for non-owned uris and derives friendly fallback names', () => {
    const cleanupLocalUris = vi.fn(async () => undefined);
    const named = buildDroppedImageUploadCandidate(
      { uri: 'file:///shared/photo.jpg', fileName: '', mimeType: 'image/jpeg' },
      2,
      { cleanupLocalUris },
    );
    expect(named.name).toBe('photo.jpg');
    expect(named.cleanupLocalUris).toBeUndefined();

    const unnamed = buildDroppedImageUploadCandidate(
      { uri: 'file:///shared/blob', fileName: '', mimeType: 'image/png' },
      2,
      { cleanupLocalUris },
    );
    expect(unnamed.name).toBe('dropped-image-3.png');
    expect(unnamed.cleanupLocalUris).toBeUndefined();
  });
});

describe('ComposerImageDropZone.ios component', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mockState.imageDropZoneAvailable = true;
    mockState.platformOS = 'ios';
    mockState.deleteAsync.mockClear();
    mockState.nativeViewProps = null;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
  });

  it('renders native drop zone, toggles dashed overlay on hover, and forwards drop callbacks', async () => {
    const { ComposerImageDropZone, nativeImageDropZoneAvailable } = await import('@/session/ComposerImageDropZone.ios');
    expect(nativeImageDropZoneAvailable).toBe(true);

    const onDropStart = vi.fn();
    const onDropImages = vi.fn();
    const onDropActiveChange = vi.fn();

    act(() => {
      root.render(
        createElement(
          ComposerImageDropZone,
          {
            enabled: true,
            maxCount: 12,
            onDropActiveChange,
            onDropStart,
            onDropImages,
            overlayTestID: 'test.dropOverlay',
            testID: 'test.dropZone',
          },
          createElement('div', { 'data-testid': 'child' }),
        ),
      );
    });

    expect(host.querySelector('[data-testid="test.dropOverlay"]')).toBeNull();
    expect(mockState.nativeViewProps?.maxCount).toBe(12);

    act(() => {
      (mockState.nativeViewProps?.onDropActiveChange as (e: { nativeEvent: { active: boolean } }) => void)({
        nativeEvent: { active: true },
      });
    });

    const overlay = host.querySelector('[data-testid="test.dropOverlay"]');
    expect(overlay).not.toBeNull();
    expect(JSON.parse(overlay?.getAttribute('data-style') ?? '{}')).toMatchObject({
      borderStyle: 'dashed',
      borderWidth: 2,
    });
    expect(onDropActiveChange).toHaveBeenCalledWith(true);

    act(() => {
      (mockState.nativeViewProps?.onDropStart as (e: { nativeEvent: { count: number } }) => void)({
        nativeEvent: { count: 2 },
      });
    });
    expect(onDropStart).toHaveBeenCalledWith(2);

    act(() => {
      (mockState.nativeViewProps?.onDropImages as (e: { nativeEvent: Record<string, unknown> }) => void)({
        nativeEvent: {
          items: [{ uri: `file:///cache/${COMPOSER_DROPPED_IMAGE_FILE_PREFIX}1.png`, sha256: 'abc' }],
          totalCount: 1,
          failedCount: 0,
        },
      });
    });

    expect(host.querySelector('[data-testid="test.dropOverlay"]')).toBeNull();
    expect(onDropImages).toHaveBeenCalledWith({
      items: [{ uri: `file:///cache/${COMPOSER_DROPPED_IMAGE_FILE_PREFIX}1.png`, sha256: 'abc' }],
      totalCount: 1,
      failedCount: 0,
      truncatedCount: 0,
      dedupedCount: 0,
    });
  });

  it('cleans up owned temp files and notifies cancel when disabled mid-drop', async () => {
    const { ComposerImageDropZone } = await import('@/session/ComposerImageDropZone.ios');
    const onDropImages = vi.fn();
    const onDropCancelled = vi.fn();

    act(() => {
      root.render(
        createElement(
          ComposerImageDropZone,
          {
            enabled: false,
            onDropImages,
            onDropCancelled,
          },
          createElement('div', { 'data-testid': 'child' }),
        ),
      );
    });

    const ownedUri = `file:///cache/${COMPOSER_DROPPED_IMAGE_FILE_PREFIX}aborted.png`;
    act(() => {
      (mockState.nativeViewProps?.onDropImages as (e: { nativeEvent: Record<string, unknown> }) => void)({
        nativeEvent: {
          items: [{ uri: ownedUri }, { uri: 'file:///external/keep.png' }],
          totalCount: 2,
          failedCount: 0,
        },
      });
    });

    expect(onDropImages).not.toHaveBeenCalled();
    expect(onDropCancelled).toHaveBeenCalledTimes(1);
    expect(mockState.deleteAsync).toHaveBeenCalledTimes(1);
    expect(mockState.deleteAsync).toHaveBeenCalledWith(ownedUri, { idempotent: true });
  });

  it('gracefully degrades to a plain View on older native builds without imageDropZone', async () => {
    mockState.imageDropZoneAvailable = false;
    // reset-modules: simulate cold launch against an older iOS native binary without imageDropZone capability
    vi.resetModules();
    const { ComposerImageDropZone, nativeImageDropZoneAvailable } = await import('@/session/ComposerImageDropZone.ios');
    expect(nativeImageDropZoneAvailable).toBe(false);

    act(() => {
      root.render(
        createElement(
          ComposerImageDropZone,
          {
            enabled: true,
            onDropImages: vi.fn(),
            testID: 'fallback.dropZone',
          },
          createElement('div', { 'data-testid': 'child' }),
        ),
      );
    });

    expect(mockState.nativeViewProps).toBeNull();
    const node = host.querySelector('[data-testid="fallback.dropZone"]');
    expect(node).not.toBeNull();
    expect(node?.getAttribute('data-native-view')).toBeNull();
  });
});
