// @vitest-environment jsdom
import { DeviceLinkError } from '@cindy/device-link';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildMessageContentLayout } from '@/session/messageContentLayout';
import { MessageListItemInViewportContext } from '@/session/messageListVisibility';
import { MessageHistoryPositioning, useMessageHistoryPositioning } from '@/session/messageHistoryActivity';
import { attachmentImageDisplaySize, attachmentTileLayout, mediaThumbnailPhase, shouldAutoResolveMediaThumbnail } from '@/session/mediaThumbnail';
import { isDesktopLocalMediaUrl, mediaLoadFailureKey } from '@/session/remoteMedia';
import { AttachmentImageFrame, AttachmentImageRow } from '@/session/AttachmentImageRow';
import { userImageTileHeight } from '@cindy/maker-shared/user-image-strip';
import { partitionMessageAttachments, svgAttachmentForDisplay } from '@/session/messageAttachments';
import { spacing } from '@/theme/tokens';

const platform = vi.hoisted(() => ({ OS: 'android' }));
vi.mock('react-native', () => ({
  Platform: platform,
  ScrollView: ({ horizontal, nestedScrollEnabled, directionalLockEnabled, keyboardShouldPersistTaps, children, style }: any) =>
    <div data-keyboard-taps={keyboardShouldPersistTaps}
      data-horizontal={horizontal} data-nested-scroll={nestedScrollEnabled} data-directional-lock={directionalLockEnabled}
      style={Object.assign({}, ...style)}>{children}</div>,
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('react-native-reanimated', () => ({ default: {
  View: ({ children, style }: any) => <div data-tile="" style={Object.assign({}, ...style)}>{children}</div>,
} }));
vi.mock('@/theme', () => ({ motionDuration: { fast: 120 }, radius: { container: 12 },
  useTheme: () => ({ colors: { surfaceChip: 'silver' } }) }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));

const source = ts.createSourceFile('renderer.tsx', readFileSync(resolve(process.cwd(), 'src/session/MessageRenderer.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const names = new Set(['PendingAttachmentImage', 'MediaPreview', 'rememberAttachmentIntrinsicSize', 'AttachmentStrip']);
const pendingSource = ts.createSourceFile('pending.tsx', readFileSync(resolve(process.cwd(), 'src/session/PendingSendBubble.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const hookCode = pendingSource.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'useThumbCellUri')!.getText(pendingSource);
const componentCode = source.statements.filter((node) => ts.isFunctionDeclaration(node) && names.has(node.name?.text ?? '')).map((node) => node.getText(source).replace(/^export /, '')).join('\n') + '\n' + hookCode;
const compiled = ts.transpileModule(componentCode, { compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } }).outputText;
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function fixture(historyFrames: Map<string, unknown> | null = null) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const cache = new Map();
  const handlers = new Map<string, { onLoad: (event: unknown) => void; onError: () => void }>();
  const durable = new Map<string, string>();
  const flatten = (style: unknown): React.CSSProperties => Object.assign({}, ...[style].flat(Infinity).filter(Boolean));
  const View = ({ children, style, testID, onPress }: any) => <div style={flatten(style)} data-testid={testID} onClick={onPress}>{children}</div>;
  const ExpoImage = ({ source: imageSource, style, contentFit, contentPosition, onLoad, onError }: any) => {
    handlers.set(imageSource.uri, { onLoad, onError });
    return <div data-image={imageSource.uri} data-decoder="expo" data-fit={contentFit} data-position={contentPosition} style={flatten(style)} />;
  };
  const Image = Object.assign(ExpoImage, { getSize: vi.fn() });
  const bindings = { React, View, AttachmentImageFrame, AttachmentImageRow, userImageTileHeight,
    partitionMessageAttachments, svgAttachmentForDisplay,
    ChatFilePathContext: React.createContext(null), Text: View, ExpoImage, Image,
    MessageLoadingImage: ExpoImage,
    MessageImagePlaceholder: ({ style }: any) => <View style={style} testID="message.mediaThumbLoading" />,
    useTranslation: () => ({ t: (key: string) => key }),
    useThemedStyles: () => ({}), makeStyles: () => ({}),
    useRecyclingState: React.useState, useState: React.useState, useLayoutEffect: React.useLayoutEffect,
    useEffect: React.useEffect, useRef: React.useRef, useCallback: React.useCallback,
    useContext: React.useContext, MessageHeavyContentVisibilityContext: React.createContext(true),
    MessageListItemInViewportContext, useMessageHistoryPositioning,
    HistoryImageFramesContext: React.createContext(historyFrames),
    attachmentIntrinsicSizeCache: cache, ATTACHMENT_INTRINSIC_CACHE_MAX: 500,
    attachmentImageDisplaySize, attachmentTileLayout, mediaThumbnailPhase, shouldAutoResolveMediaThumbnail, isDesktopLocalMediaUrl, mediaLoadFailureKey,
    useSentAttachmentThumbUri: (ref: string) => durable.get(ref) ?? null,
    MessageContentOpenButton: View,
    applySentAttachmentThumbOverlay: (item: unknown) => item,
    buildAttachmentPayload: (item: unknown) => item,
    buildMediaPayload: (media: unknown) => media,
    summarizeMessagePayloadPreview: () => ({ actionLabel: 'Open', title: 'Image', meta: ['Image'], detail: 'Preview' }),
    payloadMediaKindLabel: () => 'Image',
  };
  const components = new Function(...Object.keys(bindings), `${compiled}; return { AttachmentStrip, PendingAttachmentImage, MediaPreview, useThumbCellUri };`)(...Object.values(bindings));
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  const layout = buildMessageContentLayout({ screenWidth: 390 });
  const render = (node: React.ReactNode) => act(() => root.render(node));
  const frame = () => {
    const image = host.querySelector('[data-image]') as HTMLElement;
    return [image.style.width, image.style.height];
  };
  return { ...components, host, render, layout, handlers, frame, durable, Image, cache,
    HeavyVisibility: bindings.MessageHeavyContentVisibilityContext.Provider };
}

describe('image frame continuity', () => {
  it.each([['android', 'handled'], ['ios', undefined]] as const)(
    'uses the %s keyboard policy on the scrollable strip and opens the tapped image',
    (os, taps) => {
      platform.OS = os;
      cleanups.push(() => { platform.OS = 'android'; });
      const f = fixture();
      const open = vi.fn();
      const attachments = ['one', 'two'].map(name => ({
        kind: 'image', name, uri: `https://example.com/${name}.png`, previewable: true,
      }));
      f.render(<f.AttachmentStrip align="right" imageRow attachments={attachments} messageKey="sent"
        layout={f.layout} onOpen={open} />);
      const row = f.host.querySelector('[data-horizontal="true"]') as HTMLElement;
      expect(row.dataset.keyboardTaps).toBe(taps);
      const buttons = row.querySelectorAll<HTMLElement>('[data-testid="message.mediaPreviewButton"]');
      expect(buttons).toHaveLength(2);
      act(() => buttons[1]!.click());
      expect(open.mock.calls).toEqual([[attachments[1]]]);
    },
  );

  it.each([[1, 176], [2, 132], [3, 104], [5, 104]])('holds the row of %i uploads at %i through decode and failure', (count, height) => {
    const f = fixture();
    const uris = Array.from({ length: count }, (_, i) => `https://example.com/${i}.png`);
    const attachments = uris.map((uri, index) => ({ kind: 'image', name: `photo-${index}`, uri, previewable: true }));
    f.render(<f.AttachmentStrip align="right" imageRow attachments={attachments} messageKey="m1" layout={f.layout} />);
    const row = f.host.querySelector('[data-horizontal="true"]') as HTMLElement;
    expect(row.dataset.nestedScroll).toBe('true');
    expect(row.dataset.directionalLock).toBe('true');
    const tiles = Array.from(row.querySelectorAll<HTMLElement>('[data-tile]'));
    expect(tiles).toHaveLength(count);
    expect(row.style.alignSelf).toBe('flex-end');
    expect(tiles.every(tile => tile.style.height === `${height}px`)).toBe(true);
    act(() => f.handlers.get(uris[0]!)!.onLoad({ source: { width: 400, height: 2000 } }));
    expect(tiles[0]!.style.width).toBe(`${Math.round(height * 0.7)}px`);
    expect(tiles[0]!.querySelector('[data-image]')?.getAttribute('data-position')).toBe('top');
    if (count > 1) {
      act(() => f.handlers.get(uris[1]!)!.onLoad({ source: { width: 18, height: 12 } }));
      const icon = tiles[1]!.querySelector('[data-image]') as HTMLElement;
      expect([icon.style.width, icon.style.height]).toEqual(['18px', '12px']);
    }
    act(() => f.handlers.get(uris[0]!)!.onError());
    expect(tiles[0]!.querySelector('[data-testid="message.mediaThumbFallback"]')).toBeTruthy();
    expect(row.style.height).toBe(`${height}px`);
    expect(tiles[0]!.style.height).toBe(row.style.height);
  });

  it('fetches a managed thumbnail automatically, opens the viewer and refreshes a bad cached image only once', async () => {
    const f = fixture();
    const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const open = vi.fn();
    const resolver = vi.fn(async (_media: unknown, _options: unknown) => ({ url: 'file:///thumb.png', previewable: true }));
    await act(async () => f.render(<f.MediaPreview layout={f.layout} label="screenshot"
      media={{ kind: 'image', url, previewable: false }} onResolveRemoteMedia={resolver} onOpen={open} />));
    expect(resolver).toHaveBeenCalledWith({ kind: 'image', url, previewable: false, thumbnail: true }, expect.objectContaining({ forceRefresh: false }));
    expect(f.host.querySelector('[data-image]')?.getAttribute('data-image')).toBe('file:///thumb.png');
    act(() => (f.host.querySelector('[data-testid="message.mediaPreviewButton"]') as HTMLElement).click());
    expect(open).toHaveBeenCalledOnce();
    await act(async () => f.handlers.get('file:///thumb.png')!.onError());
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(resolver.mock.calls[1][1]).toMatchObject({ forceRefresh: true });
    await act(async () => f.handlers.get('file:///thumb.png')!.onError());
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(f.host.querySelector('[data-testid="message.mediaThumbFallback"]')).not.toBeNull();
  });

  it('keeps a resolved thumbnail when reentry replaces its resolver, and retries a real failure with the new owner', async () => {
    const f = fixture();
    const media = { kind: 'image', url: 'cindy-media://blobs/reentry.png', previewable: false };
    const first = vi.fn(async () => ({ url: 'file:///first.png', previewable: true }));
    const second = vi.fn(async () => ({ url: 'file:///refreshed.png', previewable: true }));
    const show = (resolver: typeof first) => f.render(<f.MediaPreview layout={f.layout} label="image"
      variant="attachment" media={media} onResolveRemoteMedia={resolver} />);
    await act(async () => show(first));
    act(() => f.handlers.get('file:///first.png')!.onLoad({ source: { width: 480, height: 270 } }));
    const image = f.host.querySelector('[data-image]');
    const frame = f.frame();
    await act(async () => show(second));
    expect(second).not.toHaveBeenCalled();
    expect(f.host.querySelector('[data-image]')).toBe(image);
    expect(f.frame()).toEqual(frame);
    expect(f.host.querySelector('[data-testid="message.mediaThumbLoading"]')).toBeNull();
    await act(async () => f.handlers.get('file:///first.png')!.onError());
    expect(second).toHaveBeenCalledExactlyOnceWith({ ...media, thumbnail: true }, expect.objectContaining({ forceRefresh: true }));
    expect(f.host.querySelector('[data-image]')?.getAttribute('data-image')).toBe('file:///refreshed.png');
    expect(f.frame()).toEqual(frame);
  });

  it.each(['original', 'replacement'])('defers a retained image decode failure to the returning owner with the %s source', async (source) => {
    const f = fixture();
    const first = vi.fn(async () => ({ url: 'file:///bad.png', previewable: true }));
    const next = vi.fn(async () => ({ url: 'file:///fresh.png', previewable: true }));
    const show = (active: boolean, name: string, resolver: typeof first) => act(async () => f.render(
      <MessageHistoryPositioning.Provider value={active}>
        <MessageListItemInViewportContext.Provider value={active}>
          <f.MediaPreview layout={f.layout} label="image" variant="attachment" onResolveRemoteMedia={resolver}
            media={{ kind: 'image', url: `cindy-media://blobs/${name}.png`, previewable: false }} />
        </MessageListItemInViewportContext.Provider>
      </MessageHistoryPositioning.Provider>,
    ));
    await show(true, 'original', first);
    const decode = f.handlers.get('file:///bad.png')!;
    await show(false, 'original', first);
    await act(async () => decode.onError());
    expect(first).toHaveBeenCalledOnce();
    await show(true, source, next);
    await act(async () => decode.onError());
    expect(first).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ url: `cindy-media://blobs/${source}.png`, thumbnail: true }),
      expect.objectContaining({ forceRefresh: source === 'original' }),
    );
    expect(f.host.querySelector('[data-image]')?.getAttribute('data-image')).toBe('file:///fresh.png');
    if (source === 'original') {
      await act(async () => f.handlers.get('file:///fresh.png')!.onError());
      expect(next).toHaveBeenCalledOnce();
      expect(f.host.querySelector('[data-testid="message.mediaThumbFallback"]')).not.toBeNull();
    }
  });

  describe.each([
    ['ios', false], ['ios', true], ['android', false], ['android', true],
  ] as const)('retained image recovery on %s with companion=%s', (os, companion) => {
    const track = os === 'android' && !companion;
    const managed = (name: string) => `cindy-media://blobs/${name}.png`;
    function retained() {
      const f = fixture();
      let version = 0;
      const resolver = vi.fn(async (_media: { url: string }, _options: { forceRefresh: boolean }) => (
        { url: `file:///v${++version}.png`, previewable: true }));
      const show = (positioned: boolean, name = 'a') => act(async () => f.render(
        <MessageHistoryPositioning.Provider value={positioned}>
          <MessageListItemInViewportContext.Provider value={track ? positioned : null}>
            <f.MediaPreview layout={f.layout} label="image" variant="attachment" onResolveRemoteMedia={resolver}
              media={{ kind: 'image', url: managed(name), previewable: false }} />
          </MessageListItemInViewportContext.Provider>
        </MessageHistoryPositioning.Provider>,
      ));
      const fail = (n: number) => act(async () => f.handlers.get(`file:///v${n}.png`)!.onError());
      const calls = () => resolver.mock.calls.map(([media, options]) => [media.url, options.forceRefresh]);
      const image = () => f.host.querySelector('[data-image]')?.getAttribute('data-image');
      const failed = () => f.host.querySelector('[data-testid="message.mediaThumbFallback"]') !== null;
      return { show, fail, calls, image, failed };
    }

    it('waits while inactive, then refreshes once across repeated returns', async () => {
      const f = retained();
      await f.show(true);
      await f.show(false);
      await f.fail(1);
      await f.fail(1);
      await f.show(false);
      expect(f.calls()).toEqual([[managed('a'), false]]);
      expect(f.failed()).toBe(false);
      for (const positioned of [true, false, true, false, true]) await f.show(positioned);
      expect(f.calls()).toEqual([[managed('a'), false], [managed('a'), true]]);
      expect(f.image()).toBe('file:///v2.png');
      await f.fail(2);
      await f.show(false);
      await f.show(true);
      expect(f.calls()).toHaveLength(2);
      expect(f.failed()).toBe(true);
    });

    it('refreshes an active failure immediately and only once', async () => {
      const f = retained();
      await f.show(true);
      await f.fail(1);
      expect(f.calls()).toEqual([[managed('a'), false], [managed('a'), true]]);
      expect(f.image()).toBe('file:///v2.png');
    });

    it('keeps the first load timing and drops a waiting refresh when the image changes', async () => {
      const f = retained();
      await f.show(false);
      expect(f.calls()).toHaveLength(track ? 0 : 1);
      await f.show(true);
      expect(f.calls()).toEqual([[managed('a'), false]]);
      await f.show(false);
      await f.fail(1);
      await f.show(false, 'b');
      expect(f.calls()).toHaveLength(track ? 1 : 2);
      await f.show(true, 'b');
      expect(f.calls()).toEqual([[managed('a'), false], [managed('b'), false]]);
      expect(f.image()).toBe('file:///v2.png');
    });
  });

  it('keeps the displayed image and its single forced retry across viewport changes, then defers a hidden replacement', async () => {
    const f = fixture();
    let finishRetry!: () => void;
    const resolve = vi.fn((media: { url: string }, options: { forceRefresh: boolean }) => {
      const image = { url: media.url.replace('cindy-media://blobs/', 'file:///'), previewable: true };
      if (!options.forceRefresh) return Promise.resolve(image);
      return new Promise(done => { finishRetry = () => done({ ...image, url: 'file:///retry.png' }); });
    });
    const show = (visible: boolean, name = 'a') => act(async () => f.render(
      <f.HeavyVisibility value={visible}>
        <MessageListItemInViewportContext.Provider value={visible}>
          <f.MediaPreview layout={f.layout} label="image" variant="attachment" onResolveRemoteMedia={resolve}
            media={{ kind: 'image', url: `cindy-media://blobs/${name}.png`, previewable: false }} />
        </MessageListItemInViewportContext.Provider>
      </f.HeavyVisibility>,
    ));
    await show(true);
    const image = f.host.querySelector('[data-image]');
    await show(false);
    await show(true);
    expect(f.host.querySelector('[data-image]')).toBe(image);
    act(() => f.handlers.get('file:///a.png')!.onError());
    await show(false);
    await show(true);
    await act(async () => finishRetry());
    expect(f.host.querySelector('[data-image]')?.getAttribute('data-image')).toBe('file:///retry.png');
    await show(false, 'b');
    expect(f.host.querySelector('[data-image]')).toBeNull();
    expect(resolve).toHaveBeenCalledTimes(2);
    await show(true, 'b');
    expect(f.host.querySelector('[data-image]')?.getAttribute('data-image')).toBe('file:///b.png');
    expect(resolve).toHaveBeenCalledTimes(3);
  });

  it('resolves a replacement source and ignores a cancelled old request', async () => {
    const f = fixture();
    let finishOld!: (value: { url: string; previewable: boolean }) => void;
    const resolver = vi.fn((media: { url: string }) => media.url.endsWith('/old.png')
      ? new Promise<{ url: string; previewable: boolean }>(resolve => { finishOld = resolve; })
      : Promise.resolve({ url: 'file:///new.png', previewable: true }));
    const show = (url: string) => f.render(<f.MediaPreview layout={f.layout} label="image"
      variant="attachment" media={{ kind: 'image', url, previewable: false }} onResolveRemoteMedia={resolver} />);
    await act(async () => show('cindy-media://blobs/old.png'));
    await act(async () => show('cindy-media://blobs/new.png'));
    await act(async () => finishOld({ url: 'file:///old.png', previewable: true }));
    expect(f.host.querySelector('[data-image]')?.getAttribute('data-image')).toBe('file:///new.png');
    await act(async () => show('cindy-media://blobs/replaced.png'));
    expect(resolver).toHaveBeenCalledTimes(3);
    expect(resolver).toHaveBeenLastCalledWith(expect.objectContaining({ url: 'cindy-media://blobs/replaced.png' }), expect.anything());
  });

  it('preserves recently decoded dimensions when the bounded cache fills and the message mounts again', () => {
    const f = fixture();
    const uri = 'https://example.com/recent.png';
    const show = (url: string) => f.render(<f.MediaPreview key={url} layout={f.layout} label="image"
      variant="attachment" media={{ kind: 'image', url, previewable: true }} />);
    for (let i = 0; i < 499; i++) f.cache.set(`older-${i}`, { width: 100, height: 100 });
    show(uri);
    act(() => f.handlers.get(uri)!.onLoad({ source: { width: 480, height: 270 } }));
    const frame = f.frame();
    act(() => f.handlers.get(uri)!.onLoad({ source: { width: 480, height: 270 } }));
    expect(f.cache.size).toBe(500);
    show('https://example.com/new.png');
    act(() => f.handlers.get('https://example.com/new.png')!.onLoad({ source: { width: 80, height: 160 } }));
    expect(f.cache.size).toBe(500);
    expect(f.cache.has('older-0')).toBe(false);
    show(uri);
    expect(f.frame()).toEqual(frame);
  });

  it('uses the current bounds for a cached tool image and ignores a retired decoder', () => {
    const f = fixture(new Map());
    const url = `cindy-media://blobs/${'d'.repeat(64)}.png`;
    const source = { width: 1000, height: 500 };
    f.cache.set(url, source);
    const show = (width: number, key: string) => f.render(<f.MediaPreview key={key} label="image"
      layout={{ ...f.layout, attachmentImageMaxWidth: width }} variant="attachment"
      media={{ kind: 'image', url, previewable: true }} />);
    show(220, 'first');
    expect(f.frame()).toEqual(['220px', '110px']);
    const stale = f.handlers.get(url)!;
    show(280, 'second');
    expect(f.frame()).toEqual(['280px', '140px']);
    act(() => stale.onLoad({ source: { width: 100, height: 900 } }));
    expect(f.cache.get(url)).toEqual(source);
    act(() => f.handlers.get(url)!.onLoad({ source: { width: Infinity, height: 100 } }));
    expect(f.cache.get(url)).toEqual(source);
    act(() => f.handlers.get(url)!.onLoad({ source: { width: 500, height: 249 } }));
    expect(f.frame()).toEqual(['280px', '140px']);
    show(220, 'second');
    expect(f.frame()).toEqual(['220px', '110px']);
    expect(f.Image.getSize).not.toHaveBeenCalled();
  });

  it('does not size a new tool result from a previous file at the same path', () => {
    const f = fixture(new Map());
    const url = 'https://example.invalid/current.png';
    f.cache.set(url, { width: 1000, height: 50 });
    f.render(<f.MediaPreview layout={f.layout} label="current" variant="attachment"
      media={{ kind: 'image', url, previewable: true }} />);
    expect(f.frame()).toEqual(['280px', '180px']);
    act(() => f.handlers.get(url)!.onLoad({ source: { width: 50, height: 4000 } }));
    expect(f.frame()).toEqual(['280px', '180px']);
    expect(f.host.querySelector('[data-image]')?.getAttribute('data-fit')).toBe('scale-down');
  });

  it('preserves the missing-source explanation from Host', async () => {
    const f = fixture();
    const resolver = vi.fn(async () => { throw new Error('[MEDIA_SOURCE_MISSING] missing'); });
    await act(async () => f.render(<f.MediaPreview layout={f.layout} label="screenshot"
      media={{ kind: 'image', url: 'cindy-media://blobs/missing.png', previewable: false }} onResolveRemoteMedia={resolver} />));
    expect(f.host.textContent).toContain('message.lightbox.sourceMissing');
    expect(resolver).toHaveBeenCalledOnce();
  });
  it('shows the Agent-Net guidance for the transported media failure in the thumbnail', async () => {
    const f = fixture();
    const resolver = vi.fn(async () => {
      throw new DeviceLinkError('MEDIA_FETCH_FAILED', 'AGENT_NET_MEDIA_PEER_UNAVAILABLE');
    });
    await act(async () => f.render(<f.MediaPreview layout={f.layout} label="screenshot"
      media={{ kind: 'image', url: 'cindy-media://blobs/agent-net.png', previewable: false }}
      onResolveRemoteMedia={resolver} />));
    expect(f.host.textContent).toContain('message.lightbox.checkAgentNet');
    expect(f.host.textContent).not.toContain('AGENT_NET_MEDIA_PEER_UNAVAILABLE');
    expect(resolver).toHaveBeenCalledOnce();
  });
  it('uses the SVG-capable decoder for thumbnails, measures from load and opens the existing viewer', () => {
    const f = fixture();
    const uri = 'https://example.com/diagram.svg';
    const onOpen = vi.fn();
    f.render(<f.MediaPreview layout={f.layout} label="diagram.svg" variant="attachment"
      media={{ kind: 'image', url: uri, previewable: true }} onOpen={onOpen} />);
    expect(f.host.querySelector('[data-image]')?.getAttribute('data-decoder')).toBe('expo');
    act(() => f.handlers.get(uri)!.onLoad({ source: { width: 800, height: 400 } }));
    const size = attachmentImageDisplaySize({ width: 800, height: 400 }, f.layout.attachmentImageMaxWidth, f.layout.attachmentImageMaxHeight);
    expect(f.frame()).toEqual([`${size.width}px`, `${size.height}px`]);
    expect(f.Image.getSize).not.toHaveBeenCalled();
    act(() => (f.host.querySelector('[data-testid="message.mediaPreviewButton"]') as HTMLElement).click());
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it('keeps the thumbnail frame stable when Android decodes the same image again at the new size', () => {
    const f = fixture();
    const uri = 'https://example.com/generated.webp';
    const show = (url: string) => f.render(<f.MediaPreview layout={f.layout} label="Generated image"
      variant="attachment" media={{ kind: 'image', url, previewable: true }} />);
    show(uri);
    act(() => f.handlers.get(uri)!.onLoad({ source: { width: 735, height: 413 } }));
    expect(f.frame()).toEqual(['280px', '157px']);
    act(() => f.handlers.get(uri)!.onLoad({ source: { width: 732, height: 412 } }));
    expect(f.frame()).toEqual(['280px', '157px']);

    const replacement = 'https://example.com/replacement.webp';
    show(replacement);
    act(() => f.handlers.get(replacement)!.onLoad({ source: { width: 400, height: 400 } }));
    expect(f.frame()).toEqual(['180px', '180px']);
  });

  it('shows a same-size failure state after a direct image fails and keeps its viewer action', () => {
    const f = fixture();
    const open = vi.fn();
    const url = 'https://example.invalid/missing.png';
    f.render(<f.MediaPreview layout={f.layout} label="Missing image" variant="attachment"
      media={{ kind: 'image', url, previewable: true }} onOpen={open} />);
    act(() => f.handlers.get(url)!.onError());
    const fallback = f.host.querySelector('[data-testid="message.mediaThumbFallback"]') as HTMLElement;
    expect(fallback).not.toBeNull();
    expect(fallback.textContent).toContain('message.lightbox.loadFailed');
    expect(fallback.style.width).toBe(`${f.layout.attachmentImageMaxWidth}px`);
    act(() => fallback.click());
    expect(open).toHaveBeenCalledOnce();
  });

  it('keeps the displayed pending source when upload completes, but releases it on attachment replacement', () => {
    const f = fixture();
    const Probe = ({ thumb }: any) => <span>{f.useThumbCellUri(thumb)}</span>;
    const thumb = { key: 'message-slot-0', uri: 'file:///original.jpg', ossRef: null };
    f.render(<Probe thumb={thumb} />);
    f.durable.set('cindy-oss-attach://m/a', 'file:///durable.jpg');
    f.render(<Probe thumb={{ ...thumb, ossRef: 'cindy-oss-attach://m/a' }} />);
    expect(f.host.textContent).toBe(thumb.uri);
    f.render(<Probe thumb={{ ...thumb, uri: 'file:///replacement.jpg' }} />);
    expect(f.host.textContent).toBe('file:///replacement.jpg');
  });
  it.each([[900, 1600], [1600, 900]])('keeps the loaded %s x %s frame on the first formal render before any new decode', (width, height) => {
    const f = fixture();
    const localPreview = { uri: 'ph://photo', sourceRef: 'cindy-oss-attach://m/a' };
    f.render(<f.PendingAttachmentImage uri={localPreview.uri} layout={f.layout} tileHeight={176} />);
    act(() => f.handlers.get(localPreview.uri)!.onLoad({ source: { width, height } }));
    const pendingFrame = f.frame();
    const resolveRemote = vi.fn();
    const formal = <f.MediaPreview layout={f.layout} label="photo" variant="attachment" tileHeight={176} localPreview={localPreview}
      media={{ kind: 'image', url: 'cindy-media://blobs/a.jpg', previewable: false }} onResolveRemoteMedia={resolveRemote} />;
    f.render(formal);
    expect(f.frame()).toEqual(pendingFrame);
    expect(f.host.querySelector('[data-testid="message.mediaThumbLoading"]')).toBeNull();
    expect(resolveRemote).not.toHaveBeenCalled();
    expect(f.Image.getSize).not.toHaveBeenCalled();
    f.durable.set(localPreview.sourceRef, 'file:///durable.jpg');
    f.render(React.cloneElement(formal));
    expect(f.host.querySelector('[data-image]')?.getAttribute('data-image')).toBe(localPreview.uri);
    expect(f.frame()).toEqual(pendingFrame);
    act(() => f.handlers.get(localPreview.uri)!.onError());
    expect(f.host.querySelector('[data-image]')?.getAttribute('data-image')).toBe('file:///durable.jpg');
    expect(f.frame()).toEqual(pendingFrame);
  });

  it('keeps an unavailable OSS image inside the attachment frame rather than a small file card', () => {
    const f = fixture();
    f.render(<f.MediaPreview layout={f.layout} label="photo" variant="attachment"
      media={{ kind: 'image', url: 'cindy-oss-attach://m/missing', previewable: false }} />);
    const fallback = f.host.querySelector('[data-testid="message.mediaThumbFallback"]') as HTMLElement;
    expect(fallback.style.width).toBe(`${f.layout.attachmentImageMaxWidth}px`);
    expect(fallback.style.height).toBe(`${f.layout.attachmentImageMaxHeight}px`);
  });

  it('uses the same top spacing and attachment-to-body gap in both row layouts', () => {
    function styles(file: ts.SourceFile, selected: string[]) {
      const properties: string[] = [];
      function visit(node: ts.Node) {
        if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'makeStyles') {
          const body = (node.initializer as ts.ArrowFunction).body as ts.CallExpression;
          for (const property of (body.arguments[0] as ts.ObjectLiteralExpression).properties) {
            if (property.name && selected.includes(property.name.getText(file))) properties.push(property.getText(file));
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(file);
      if (properties.length !== selected.length) throw new Error('Missing production row geometry');
      return new Function('spacing', 'MOBILE_MESSAGE_LIST_BOTTOM_PADDING', 'Platform', `return ({${properties.join(',')}});`)(spacing, 0, { OS: 'ios' });
    }
    const pending = styles(pendingSource, ['rowWrap', 'bubbleRow', 'content', 'attachmentStrip']);
    const formal = styles(source, ['messages', 'messageItem', 'userMessageItem', 'attachmentStrip']);
    const top = (rows: any[]) => rows.reduce((sum, row) => sum + (row.marginTop ?? 0) + (row.paddingTop ?? 0), formal.messages.gap);
    expect(top([pending.rowWrap, pending.bubbleRow, pending.content])).toBe(top([formal.messageItem, formal.userMessageItem]));
    expect(formal.messages.gap).toBe(spacing.lg);
    expect(pending.content.gap + pending.attachmentStrip.marginBottom).toBe(formal.messageItem.gap + formal.attachmentStrip.marginBottom);
  });
});
