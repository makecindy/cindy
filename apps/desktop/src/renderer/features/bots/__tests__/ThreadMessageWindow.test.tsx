// @vitest-environment jsdom
import { useRef } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThreadMessageWindow } from '../ThreadMessageWindow';
import { useProcessDisclosureScroll } from '../useProcessDisclosureScroll';
import { InputHandoffCard } from '@/features/input-handoff/InputHandoffCard';

vi.mock('react-i18next', async original => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthDeviceId: () => null }));
vi.mock('@/features/device-link/stickySessionOrigin', () => ({ getStickySessionDeviceId: () => undefined }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({ useDeviceLinkDeviceList: () => [] }));
vi.mock('@/lib/makerTransport', () => ({
  submitInputHandoff: vi.fn(), makerApiForSticky: () => ({ resolveInteraction: vi.fn(async () => ({ accepted: true })) }),
  openInputHandoffPicture: vi.fn(),
}));

const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-thread-window-row') ? 160 : this.dataset.viewport ? 600 : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(448);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(32000);
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: function (this: HTMLElement, options?: ScrollToOptions) {
    if (options && typeof options === 'object' && options.top !== undefined) this.scrollTop = options.top;
    this.dispatchEvent(new Event('scroll'));
  } });
});
afterEach(async () => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  await act(async () => { await vi.runOnlyPendingTimersAsync(); });
  vi.useRealTimers();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  if (originalScrollTo) Object.defineProperty(HTMLElement.prototype, 'scrollTo', originalScrollTo);
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
});
const ids = Array.from({ length: 200 }, (_, index) => `reply-${index}`);
function List({ messages = ids, sharing = false, focus, viewportVisible, onLocated = () => true }: {
  messages?: string[]; sharing?: boolean; focus?: { messageId: string; nonce: number; personalMention?: boolean };
  viewportVisible?: boolean; onLocated?: (id: string, target: HTMLElement) => boolean;
}) {
  const scroll = useRef<HTMLDivElement>(null), following = useRef(false);
  return <div ref={scroll} data-viewport="true"><ThreadMessageWindow
    items={messages.map(id => ({ key: id, messageId: id }))} scrollRef={scroll} following={following}
    sharing={sharing} focus={focus} viewportVisible={viewportVisible} onLocated={onLocated}
    renderItem={index => <article data-share-message-id={messages[index]}>{messages[index]}</article>} /></div>;
}
it('keeps long history available while mounting only a viewport window', async () => {
  const view = render(<List />);
  await vi.waitFor(() => expect(view.container.querySelectorAll('article').length).toBeGreaterThan(0));
  expect(view.container.querySelectorAll('article').length).toBeLessThan(30);
  expect(screen.queryByText('reply-199')).toBeNull();
  const scroller = view.container.querySelector<HTMLElement>('[data-viewport]')!;
  act(() => { scroller.scrollTop = 30000; fireEvent.scroll(scroller); });
  await vi.waitFor(() => expect(screen.getByText('reply-190')).toBeTruthy());
  expect(view.container.querySelectorAll('article').length).toBeLessThan(30);
});
function observeRowHeights() {
  const measure = new Map<Element, (height: number) => void>();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(target: Element) {
      measure.set(target, height => this.callback([{
        target, borderBoxSize: [{ blockSize: height, inlineSize: 448 }],
      } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver));
    }
    unobserve(target: Element) { measure.delete(target); }
    disconnect() {}
  });
  return measure;
}

it.each([true, false])('keeps the latest or the visible reply in place when an earlier row shrinks (following: %s)', following => {
  const measure = observeRowHeights();
  function Topic() {
    const scroll = useRef<HTMLDivElement>(null);
    const follow = useRef(following);
    return <div ref={scroll} data-viewport="true"><ThreadMessageWindow
      items={ids.map(key => ({ key }))} scrollRef={scroll} following={follow} sharing={false}
      onLocated={() => true} renderItem={i => <article>{ids[i]}</article>} /></div>;
  }
  const view = render(<Topic />);
  const scroller = view.container.querySelector<HTMLElement>('[data-viewport]')!;
  let height = 32_000;
  Object.defineProperty(scroller, 'scrollHeight', { get: () => height });
  act(() => { scroller.scrollTop = 31_400; fireEvent.scroll(scroller); });
  const row = screen.getByText('reply-194').closest('[data-thread-window-row]')!;
  height += 106;
  if (following) scroller.scrollTop = height - 600;
  act(() => measure.get(row)!(30));
  expect(scroller.scrollTop).toBe(following ? height - 600 : 31_270);
});

it('holds the process row still near the end until the reader resumes following', () => {
  const measure = observeRowHeights();
  function Topic() {
    const scroll = useRef<HTMLDivElement>(null);
    const content = useRef<HTMLDivElement>(null);
    const following = useRef(true);
    const disclosure = useProcessDisclosureScroll(scroll, content, following, 48);
    return <div ref={scroll} data-viewport="true" onClickCapture={disclosure.onClickCapture} onKeyDown={disclosure.onKeyDown}>
      <div ref={content}><ThreadMessageWindow items={ids.map(key => ({ key }))} scrollRef={scroll} following={following}
        sharing={false} onLocated={() => true}
        renderItem={i => <button data-scroll-disclosure-header="">{ids[i]}</button>} /></div>
    </div>;
  }
  const view = render(<Topic />);
  const scroller = view.container.querySelector<HTMLElement>('[data-viewport]')!;
  let height = 32_000;
  let top = 0;
  Object.defineProperties(scroller, {
    scrollHeight: { get: () => height },
    scrollTop: { get: () => top, set: (value: number) => { top = Math.min(value, height - 600); } },
  });
  act(() => { scroller.scrollTop = 31_400; fireEvent.scroll(scroller); });
  const heading = screen.getByText('reply-199');
  const resize = measure.get(heading.closest('[data-thread-window-row]')!)!;
  fireEvent.click(heading);
  height += 204;
  act(() => resize(364));
  expect(scroller.scrollTop).toBe(31_400);
  height -= 204;
  act(() => resize(160));
  expect(scroller.scrollTop).toBe(31_400);
  height += 204;
  act(() => resize(364));
  expect(scroller.scrollTop).toBe(31_400);
  fireEvent.keyDown(heading, { key: 'End' });
  expect(scroller.scrollTop).toBe(31_604);
});

it.each(['wheel', 'PageUp'])('keeps following after a fitting topic regrows before the scroll event from %s settles', action => {
  function Topic() {
    const scroll = useRef<HTMLDivElement>(null);
    const content = useRef<HTMLDivElement>(null);
    const following = useRef(true);
    const disclosure = useProcessDisclosureScroll(scroll, content, following, 48);
    return <div ref={scroll} data-viewport="true" onWheel={disclosure.onWheel} onKeyDown={disclosure.onKeyDown}
      onScroll={event => { following.current = disclosure.onScroll(event); }}>
      <div ref={content} />
    </div>;
  }
  const view = render(<Topic />);
  const scroller = view.container.querySelector<HTMLElement>('[data-viewport]')!;
  let height = 1200;
  let top = 600;
  Object.defineProperties(scroller, {
    scrollHeight: { get: () => height },
    scrollTop: { get: () => top, set: (value: number) => { top = Math.min(value, height - 600); } },
  });
  fireEvent.scroll(scroller);
  height = 600;
  top = 0;
  if (action === 'wheel') fireEvent.wheel(scroller, { deltaY: -80 });
  else fireEvent.keyDown(scroller, { key: action });
  height = 1200;
  fireEvent.scroll(scroller);
  expect(top).toBe(600);
  fireEvent.keyDown(scroller, { key: 'PageUp' });
  top = 0;
  fireEvent.scroll(scroller);
  expect(top).toBe(0);
});

it('reveals a loaded but unmounted focus target without loading history again', async () => {
  const onLocated = vi.fn(() => true);
  render(<List focus={{ messageId: 'reply-175', nonce: 1 }} onLocated={onLocated} />);
  await vi.waitFor(() => expect(onLocated).toHaveBeenCalledWith('reply-175', expect.any(HTMLElement)));
  expect(screen.getByText('reply-175')).toBeTruthy();
});
it('keeps a personal mention lookup pending until the tab is visible and positioning succeeds', () => {
  const focus = { messageId: 'reply-2', nonce: 1, personalMention: true };
  const messages = ids.slice(0, 3);
  const hiddenLocate = vi.fn(() => true);
  const unavailableGeometry = vi.fn(() => false);
  const visibleLocate = vi.fn(() => true);
  const view = render(<List messages={messages} focus={focus} viewportVisible={false} onLocated={hiddenLocate} />);
  expect(hiddenLocate).not.toHaveBeenCalled();
  view.rerender(<List messages={messages} focus={focus} viewportVisible onLocated={unavailableGeometry} />);
  expect(unavailableGeometry).toHaveBeenCalledWith('reply-2', expect.any(HTMLElement));
  view.rerender(<List messages={messages} focus={focus} viewportVisible onLocated={visibleLocate} />);
  expect(visibleLocate).toHaveBeenCalledTimes(1);
  view.rerender(<List messages={messages} focus={focus} viewportVisible={false} onLocated={visibleLocate} />);
  view.rerender(<List messages={messages} focus={focus} viewportVisible onLocated={visibleLocate} />);
  expect(visibleLocate).toHaveBeenCalledTimes(1);
});
it('exposes all messages for sharing and restores the window when sharing ends', async () => {
  const view = render(<List sharing />);
  expect(view.container.querySelectorAll('article')).toHaveLength(200);
  view.rerender(<List />);
  await vi.waitFor(() => expect(view.container.querySelectorAll('article').length).toBeLessThan(30));
});
it('retains selected rows during native text selection without mounting the entire history', async () => {
  const view = render(<List />);
  const target = screen.getByText('reply-2');
  const range = document.createRange(); range.selectNodeContents(target);
  act(() => { document.getSelection()!.addRange(range); document.dispatchEvent(new Event('selectionchange')); });
  expect(view.container.querySelectorAll('article').length).toBeLessThan(30);
  const scroller = view.container.querySelector<HTMLElement>('[data-viewport]')!;
  act(() => { scroller.scrollTop = 30000; fireEvent.scroll(scroller); });
  await vi.waitFor(() => expect(screen.getByText('reply-190')).toBeTruthy());
  expect(screen.getByText('reply-2')).toBe(target);
  expect(view.container.querySelectorAll('article').length).toBeLessThan(30);
  act(() => { document.getSelection()!.removeAllRanges(); document.dispatchEvent(new Event('selectionchange')); });
  await vi.waitFor(() => expect(screen.queryByText('reply-2')).toBeNull());
});
it('keeps the visible message when earlier messages are prepended', async () => {
  const view = render(<List />);
  const scroller = view.container.querySelector<HTMLElement>('[data-viewport]')!;
  act(() => { scroller.scrollTop = 16000; fireEvent.scroll(scroller); });
  await vi.waitFor(() => expect(screen.getByText('reply-100')).toBeTruthy());
  view.rerender(<List messages={['earlier-1', 'earlier-2', ...ids]} />);
  await vi.waitFor(() => expect(scroller.scrollTop).toBe(16320));
  expect(screen.getByText('reply-100')).toBeTruthy();
});

it('keeps the visible message when a growing topic starts windowing', async () => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-thread-window-row') ? 300 : this.dataset.viewport ? 600 : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const scroller = this.closest<HTMLElement>('[data-viewport]');
    return this.hasAttribute('data-thread-window-row')
      ? new DOMRect(0, Number(this.dataset.index) * 300 - scroller!.scrollTop, 448, 300) : new DOMRect(0, 0, 448, 600);
  });
  const view = render(<List messages={ids.slice(0, 12)} />);
  expect(view.container.querySelector('[data-thread-window="full"]')).toBeTruthy();
  const scroller = view.container.querySelector<HTMLElement>('[data-viewport]')!;
  scroller.scrollTop = 1850;
  view.rerender(<List messages={ids.slice(0, 20)} />);
  expect(view.container.querySelector('[data-thread-window="virtual"]')).toBeTruthy();
  expect(scroller.scrollTop).toBe(1850);
  expect(screen.getByText('reply-6')).toBeTruthy();
  expect(screen.queryByText('reply-0')).toBeNull();
});

it('preserves a live work form offscreen without mounting the intervening history', async () => {
  function Topic({ replies }: { replies: string[] }) {
    const scroll = useRef<HTMLDivElement>(null), following = useRef(false);
    return <div ref={scroll} data-viewport="true"><ThreadMessageWindow
      items={[{ key: 'work', keepMounted: true }, ...replies.map(id => ({ key: id, messageId: id }))]}
      scrollRef={scroll} following={following} sharing={false} onLocated={() => true}
      renderItem={index => index === 0 ? <InputHandoffCard sessionId="lane" snapshot={{
        kind: 'input_handoff', requestId: 'request', revision: 1, phase: 'ready',
        purpose: 'Fill a field', source: { app: 'Example' }, stepNumber: 1, remoteInput: true,
        controls: [{ id: 'field', kind: 'text', label: 'Draft', contentType: 'text' }],
      }} /> : <article>{replies[index - 1]}</article>} /></div>;
  }
  const view = render(<Topic replies={ids} />);
  fireEvent.click(screen.getByRole('button', { name: 'inputHandoff.action.fill' }));
  const field = screen.getByLabelText<HTMLInputElement>('Draft');
  fireEvent.change(field, { target: { value: 'unfinished' } });
  view.rerender(<Topic replies={[...ids, ...ids.map(id => `${id}-new`)]} />);
  const scroller = view.container.querySelector<HTMLElement>('[data-viewport]')!;
  act(() => { scroller.scrollTop = 62000; fireEvent.scroll(scroller); });
  expect(screen.getByTestId('input-handoff-dialog')).toBeTruthy();
  expect(screen.getByLabelText('Draft')).toBe(field);
  expect(field.value).toBe('unfinished');
  expect(view.container.querySelectorAll('article').length).toBeLessThan(30);
  expect(view.container.querySelector('[data-thread-window-row="reply-100"]')).toBeNull();
  expect(screen.getByText('reply-190-new')).toBeTruthy();
  view.unmount();
  expect(screen.queryByTestId('input-handoff-dialog')).toBeNull();
});

it('retains a selection made before a growing topic starts windowing', async () => {
  const view = render(<List messages={ids.slice(0, 16)} />);
  const target = screen.getByText('reply-2');
  const range = document.createRange(); range.selectNodeContents(target);
  act(() => { document.getSelection()!.addRange(range); document.dispatchEvent(new Event('selectionchange')); });
  view.rerender(<List messages={ids} />);
  const scroller = view.container.querySelector<HTMLElement>('[data-viewport]')!;
  act(() => { scroller.scrollTop = 30000; fireEvent.scroll(scroller); });
  await vi.waitFor(() => expect(screen.getByText('reply-199')).toBeTruthy());
  expect(screen.getByText('reply-2')).toBe(target);
  expect(view.container.querySelectorAll('article').length).toBeLessThan(30);
});

it('retains a selection when windowed rows shift after earlier items are added', async () => {
  const view = render(<List />);
  const target = screen.getByText('reply-2');
  const range = document.createRange(); range.selectNodeContents(target);
  act(() => { document.getSelection()!.addRange(range); document.dispatchEvent(new Event('selectionchange')); });
  view.rerender(<List messages={['earlier-1', ...ids]} />);
  const scroller = view.container.querySelector<HTMLElement>('[data-viewport]')!;
  act(() => { scroller.scrollTop = 30000; fireEvent.scroll(scroller); });
  await vi.waitFor(() => expect(screen.getByText('reply-190')).toBeTruthy());
  expect(screen.getByText('reply-2')).toBe(target);
  expect(view.container.querySelectorAll('article').length).toBeLessThan(30);
});
