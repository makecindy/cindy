// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const renders = vi.hoisted(() => new Map<string, number>());
vi.mock('@/contexts/AuthContext', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/contexts/AuthContext')>(),
  useAuth: () => ({ user: { id: 'test-owner' } }),
}));

vi.mock('@/components/chat/ChatImageView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/chat/ChatImageView')>();
  return {
    ...actual,
    ChatImageView: (props: React.ComponentProps<typeof actual.ChatImageView>) => {
      renders.set(props.src, (renders.get(props.src) ?? 0) + 1);
      return <actual.ChatImageView {...props} />;
    },
  };
});

import { MessageStream } from '@/components/chat/MessageStream';
import { shareSelectionStore } from '@/components/chat/shareSelectionStore';
import { clearMessageViewportHeightCache } from '@/components/chat/useMessageViewport';
import { clearSessionScroll } from '@/lib/sessionScrollStore';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import type { ChatMessage } from '@/lib/makerChatStore';

const SESSION = 'tool-image-scroll';
const VIEWPORT = 800;
const ROW = 220;
const TURNS = 20;
const imageUrl = (id: number) => `cindy-media://blobs/${id.toString(16).padStart(64, '0')}.png`;
const videoUrl = `cindy-media://blobs/${'f'.repeat(64)}.mp4`;

function turn(index: number, result: Record<string, unknown>): ChatMessage[] {
  const createdAt = new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString();
  return [
    { clientId: `u-${index}`, role: 'user', content: `Question ${index}`, createdAt },
    { clientId: `call-${index}`, role: 'tool_use', content: '', toolUseId: `tool-${index}`, toolName: 'mcp__synthetic__draw', toolInput: {}, createdAt },
    { clientId: `result-${index}`, role: 'tool_result', toolUseId: `tool-${index}`, content: JSON.stringify(result), createdAt },
    { clientId: `a-${index}`, role: 'assistant', content: `Reply ${index}`, turnCompleted: true, createdAt },
  ];
}

const history = (last: Record<string, unknown> = { xdt_image_url: imageUrl(TURNS - 1) }) =>
  Array.from({ length: TURNS }, (_, index) =>
    turn(index, index === TURNS - 1 ? last : { xdt_image_url: imageUrl(index) })).flat();

const stream = (messages: ChatMessage[]) => (
  <MemoryRouter>
    <Tooltip.Provider>
      <ConfirmDialogProvider>
        <MessageStream sessionId={SESSION} workingDir="/synthetic" messages={messages} historyLoaded
          isSessionStreaming={false} isPlanTurnWorking={false} />
      </ConfirmDialogProvider>
    </Tooltip.Provider>
  </MemoryRouter>
);

let frames: Map<number, FrameRequestCallback>;
let sequence: number;
const offsets = new WeakMap<Element, number>();
const list = () => document.querySelector<HTMLElement>('.msg-stream-items');
const rows = () => Array.from(list()?.children ?? []) as HTMLElement[];
const heightOf = (row: HTMLElement) => Number.parseFloat(row.style.height) || ROW;
const contentHeight = () => rows().reduce((sum, row) => sum + heightOf(row), 0);
const scroller = () => {
  let element = list()?.parentElement ?? null;
  while (element && !/overflow-y-(auto|scroll)/.test(element.className)) element = element.parentElement;
  return element!;
};
const mountedRows = () => rows().filter((row) => !row.hasAttribute('data-message-placeholder')).map((row) => row.dataset.renderItemKey);
const image = (id: number) => document.querySelector<HTMLImageElement>(`img[data-gallery-src="${imageUrl(id)}"]`);
const rect = (top: number, height: number) => ({
  top, bottom: top + height, height, width: 800, left: 0, right: 800, x: 0, y: top, toJSON() {},
}) as DOMRect;

async function settle() {
  for (let index = 0; index < 12 && frames.size; index++) {
    const pending = [...frames.values()];
    frames.clear();
    await act(async () => { pending.forEach((callback) => callback(index * 16)); });
  }
}

async function scrollBy(delta: number) {
  await act(async () => {
    const root = scroller();
    root.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: delta }));
    root.scrollTop += delta;
    root.dispatchEvent(new Event('scroll'));
  });
  await settle();
}

async function mount(messages: ChatMessage[]) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(stream(messages)); });
  await settle();
  return view;
}

describe('tool images while a long conversation scrolls', () => {
  beforeEach(() => {
    frames = new Map();
    sequence = 0;
    renders.clear();
    clearSessionScroll(SESSION);
    clearMessageViewportHeightCache(SESSION);
    vi.stubGlobal('CSS', { escape: (value: string) => value, supports: () => false });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++sequence, callback);
      return sequence;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      onSelectionContextMenuAddToChat: () => () => undefined,
      onWindowFocusChange: () => () => undefined,
    };
    const element = HTMLElement.prototype;
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    vi.spyOn(element, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const top = -(offsets.get(scroller()) ?? 0);
      if (this === list()) return rect(top, contentHeight());
      const index = rows().indexOf(this);
      if (index < 0) return rect(0, VIEWPORT);
      return rect(top + rows().slice(0, index).reduce((sum, row) => sum + heightOf(row), 0), heightOf(this));
    });
    vi.spyOn(element, 'clientWidth', 'get').mockReturnValue(800);
    vi.spyOn(element, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this === list() ? contentHeight() : VIEWPORT;
    });
    vi.spyOn(element, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this === scroller() ? Math.max(VIEWPORT, contentHeight()) : VIEWPORT;
    });
    vi.spyOn(element, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return offsets.get(this) ?? 0; });
    vi.spyOn(element, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) {
      offsets.set(this, Math.max(0, Math.min(value, this.scrollHeight - VIEWPORT)));
    });
  });

  afterEach(() => {
    act(() => shareSelectionStore.exit());
    cleanup();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('recycles distant tool images on entry, scroll and return to a 2700-message history', async () => {
    const messages = Array.from({ length: 675 }, (_, index) => {
      const batch = turn(index, { xdt_image_url: imageUrl(index) });
      batch[0]!.images = [{ url: imageUrl(1000 + index), mimeType: 'image/png', originalName: 'input.png' }];
      batch[3]!.content = [
        '![local](./preview.png)', '', '```cindy-ui',
        JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'grid', kind: 'grid', props: { columns: 2 } }),
        JSON.stringify({ seq: 2, op: 'create', id: 'pic', parent: 'grid', kind: 'image', props: { src: imageUrl(2000 + index) } }),
        '```',
      ].join('\n');
      return batch;
    }).flat();
    const view = await mount(messages);
    const last = image(674)!;
    const key = last.closest<HTMLElement>('[data-render-item-key]')!.dataset.renderItemKey;
    expect(image(660)).toBeNull();
    await scrollBy(-12_500);
    expect(last.isConnected).toBe(false);
    expect(rows().find(row => row.dataset.renderItemKey === key)?.style.height).toBe(`${ROW}px`);
    expect(image(660)).not.toBeNull();
    await scrollBy(12_500);
    expect(image(674)).not.toBeNull();
    expect(image(660)).toBeNull();
    view.unmount();
    await mount(messages);
    expect(image(674)).not.toBeNull();
    expect(image(660)).toBeNull();
  }, 30_000);

  it('recycles command images in collapsed work groups while preserving the strip height', async () => {
    const messages = Array.from({ length: 200 }, (_, index) => {
      const batch = turn(index, {
        text: 'ok',
        cindy_process_media: [{ kind: 'image', url: imageUrl(index), source: 'command' }],
      });
      batch[1]!.toolName = 'Bash';
      return batch;
    }).flat();
    await mount(messages);
    const last = image(199)!;
    const strip = last.closest<HTMLElement>('[data-work-fold-images]')!;
    const tileHeight = strip.querySelector<HTMLElement>('[data-user-image-strip]')!.dataset.tileHeight;
    expect(image(185)).toBeNull();
    await scrollBy(-9_000);
    expect(last.isConnected).toBe(false);
    expect(strip.isConnected).toBe(true);
    expect(strip.style.height).toBe(`${tileHeight}px`);
    expect(image(185)).not.toBeNull();
    await scrollBy(9_000);
    expect(image(199)).not.toBeNull();
    expect(image(185)).toBeNull();
  }, 30_000);

  it('keeps mounted tool images in place without rendering them again', async () => {
    await mount(history());
    const last = image(TURNS - 1);
    const mounted = [...renders.keys()];
    const before = mountedRows();
    expect(last).not.toBeNull();
    expect(mounted.length).toBeGreaterThan(5);
    renders.clear();
    for (let index = 0; index < 5; index++) await scrollBy(-600);
    expect(mountedRows()).not.toEqual(before);
    expect(mounted.filter((src) => renders.has(src))).toEqual([]);
    for (let index = 0; index < 5; index++) await scrollBy(600);
    expect(mounted.filter((src) => renders.has(src))).toEqual([]);
    expect(image(TURNS - 1)).toBe(last);
  });

  it('still opens the preview and shows a replaced tool image after scrolling', async () => {
    const view = await mount(history());
    await scrollBy(-1200);
    await scrollBy(1200);
    await act(async () => { fireEvent.click(image(TURNS - 1)!); });
    expect(document.querySelector('[data-lightbox-layer]')).not.toBeNull();
    await act(async () => { view.rerender(stream(history({ xdt_image_url: imageUrl(99) }))); });
    await settle();
    expect(image(99)).not.toBeNull();
    expect(image(TURNS - 1)).toBeNull();
  });

  it('shows and removes share checkboxes on tool images after scrolling', async () => {
    await mount(history());
    await scrollBy(-1200);
    const row = image(TURNS - 1)!.closest('[data-render-item-key]')!;
    expect(row.querySelector('input[type="checkbox"]')).toBeNull();
    await act(async () => { shareSelectionStore.enter(SESSION); });
    expect(row.querySelector('input[type="checkbox"]')).not.toBeNull();
    await act(async () => { shareSelectionStore.exit(); });
    expect(row.querySelector('input[type="checkbox"]')).toBeNull();
  });

  it('does not rerender unchanged tool images when a new message is appended', async () => {
    const view = await mount(history());
    const mounted = [...renders.keys()];
    expect(mounted.length).toBeGreaterThan(5);
    renders.clear();
    const tail: ChatMessage = {
      clientId: 'tail',
      role: 'assistant',
      content: 'Done',
      createdAt: new Date(Date.UTC(2026, 0, 2)).toISOString(),
    };
    await act(async () => { view.rerender(stream([...history(), tail])); });
    await settle();
    expect(mounted.filter((src) => renders.has(src))).toEqual([]);
  });

  it('does not rerender unchanged tool images when older history is prepended', async () => {
    const current = history();
    const view = await mount(current);
    const mounted = [...renders.keys()];
    expect(mounted.length).toBeGreaterThan(5);
    renders.clear();
    await act(async () => { view.rerender(stream([...turn(-1, { xdt_image_url: imageUrl(100) }), ...current])); });
    await settle();
    expect(mounted.filter((src) => renders.has(src))).toEqual([]);
  });

  it('keeps the same video element through scrolling', async () => {
    await mount(history({ xdt_video_url: videoUrl }));
    const video = document.querySelector('video');
    expect(video).not.toBeNull();
    for (let index = 0; index < 4; index++) await scrollBy(-600);
    for (let index = 0; index < 4; index++) await scrollBy(600);
    expect(document.querySelector('video')).toBe(video);
  });
});
