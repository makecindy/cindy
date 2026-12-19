// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { projectLiveView } from './liveProjection';

let stop: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
});

function createDocuments(content: string) {
  const source = document.createElement('iframe');
  const target = document.createElement('iframe');
  document.body.append(source, target);
  const host = source.contentDocument!;
  const view = target.contentDocument!;
  host.body.innerHTML = '<div id="root">' + content + '</div>';
  return { host, view };
}

async function flushProjection() {
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(100);
}

describe('projectLiveView', () => {
  it('mirrors existing messages, streamed text, inserted nodes and removals', async () => {
    const { host, view } = createDocuments('<main><p>first</p><span>pending</span></main>');
    stop = projectLiveView(host, view);
    await flushProjection();
    expect(view.querySelector('main')?.textContent).toBe('firstpending');

    const main = host.querySelector('main')!;
    main.querySelector('p')!.firstChild!.nodeValue = 'first reply';
    main.querySelector('span')!.remove();
    main.insertAdjacentHTML('beforeend', '<p>second</p>');
    await flushProjection();
    expect(view.querySelector('main')?.textContent).toBe('first replysecond');
    expect(view.querySelectorAll('main p')).toHaveLength(2);
  });

  it('tracks nested scrolling and live form values without attribute changes', async () => {
    const { host, view } = createDocuments('<main><input><textarea></textarea></main>');
    const main = host.querySelector('main')!;
    const input = host.querySelector('input')!;
    const draft = host.querySelector('textarea')!;
    Object.defineProperty(main, 'scrollHeight', { value: 400 });
    Object.defineProperty(main, 'clientHeight', { value: 100 });
    main.scrollTop = 70;
    input.value = 'initial';
    stop = projectLiveView(host, view);
    await flushProjection();
    expect(view.querySelector('input')?.value).toBe('initial');
    const projected = view.querySelector('main')!;
    Object.defineProperty(projected, 'scrollHeight', { value: 700 });
    Object.defineProperty(projected, 'clientHeight', { value: 100 });
    view.defaultView!.dispatchEvent(new Event('resize'));
    await flushProjection();
    expect(projected.scrollTop).toBe(140);

    main.scrollTop = 120;
    main.scrollLeft = 15;
    main.dispatchEvent(new Event('scroll'));
    draft.value = 'new draft';
    draft.dispatchEvent(new Event('input', { bubbles: true }));
    await flushProjection();
    expect(view.querySelector('main')?.scrollTop).toBe(240);
    expect(view.querySelector('main')?.scrollLeft).toBe(15);
    expect(view.querySelector('textarea')?.value).toBe('new draft');
  });

  it('excludes password values, executable scripts and external frames on initial and later updates', async () => {
    const blocked = '<script>void 0</script><iframe src="https://example.invalid/"></iframe>';
    const { host, view } = createDocuments(
      '<main>visible<input type="password" value="private-initial">' + blocked + '</main>',
    );
    const password = host.querySelector('input')!;
    stop = projectLiveView(host, view);
    await flushProjection();
    function expectFiltered() {
      expect(view.querySelector('main')?.textContent).toBe('visible');
      expect(view.body.innerHTML).not.toContain('private-');
      expect(view.querySelector('input')?.value ?? '').toBe('');
      expect(view.querySelector('script, iframe[src]')).toBeNull();
    }
    expectFiltered();
    password.value = 'private-typed';
    password.dispatchEvent(new Event('input', { bubbles: true }));
    host.querySelector('main')!.insertAdjacentHTML('beforeend', blocked);
    await flushProjection();
    expectFiltered();
  });

  it('stops forwarding DOM updates and events after cleanup', async () => {
    const { host, view } = createDocuments('<main>before<input></main>');
    const dispose = projectLiveView(host, view);
    await flushProjection();
    const projected = view.querySelector('main')!;
    expect(projected.textContent).toBe('before');
    dispose();
    const previous = view.body.innerHTML;
    const main = host.querySelector('main')!;
    const input = host.querySelector('input')!;
    input.value = 'after';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    main.scrollLeft = 200;
    main.dispatchEvent(new Event('scroll'));
    main.append('after');
    await flushProjection();
    expect(view.body.innerHTML).toBe(previous);
    expect(projected.querySelector('input')?.value).toBe('');
    expect(projected.scrollLeft).toBe(0);
  });
});

const VISIBLE_POOL_WRAPPER_STYLE =
  'position:fixed;display:flex;background-color:var(--surface);left:600px;top:40px;width:500px;height:700px;opacity:1;z-index:1;clip-path:none;';

function webviewFixture() {
  const { host, view } = createDocuments(
    '<div data-browser-tab-slot="b"></div><div data-browser-tab-slot="a"></div>' +
      '<div id="browser-webview-pool" style="position:fixed;inset:0;pointer-events:none;">' +
      `<div data-pool-tab-id="a" data-pool-presentation="visible" style="${VISIBLE_POOL_WRAPPER_STYLE}">` +
      '<webview src="https://example.invalid/live"></webview></div></div>',
  );
  const source = host.querySelector('webview')!;
  const capturePage = vi.fn(async () => ({ ok: true, data: new Uint8Array([137, 80, 78, 71]) }));
  Object.assign(host.defaultView!, {
    electronAPI: { rsbBrowserBridge: { captureScreenshotData: capturePage } },
  });
  const bitmap = { width: 640, height: 360, close: vi.fn() };
  const decode = vi.fn(async () => bitmap);
  vi.stubGlobal('createImageBitmap', decode);
  Object.assign(view.defaultView!, { createImageBitmap: decode });
  const drawImage = vi.fn();
  const canvasPrototype = Object.getPrototypeOf(view.createElement('canvas'));
  vi.spyOn(canvasPrototype, 'getContext').mockReturnValue({ drawImage, clearRect: vi.fn() });
  return { host, view, source, capturePage, decode, bitmap, drawImage };
}

describe('webview projection', () => {
  it('paints captured PNG frames without loading another page, including after navigation', async () => {
    const { host, view, source, capturePage, decode, bitmap, drawImage } = webviewFixture();
    stop = projectLiveView(host, view);
    await vi.advanceTimersByTimeAsync(500);
    expect(capturePage).toHaveBeenCalled();
    expect(capturePage).toHaveBeenCalledWith({ tabId: 'a' });
    expect(decode).toHaveBeenCalled();
    expect(drawImage.mock.calls[0]?.[0]).toBe(bitmap);
    expect(bitmap.close).toHaveBeenCalled();
    expect(view.querySelectorAll('canvas')).toHaveLength(1);
    expect(view.querySelector('[data-browser-tab-slot="a"] canvas')).not.toBeNull();
    expect(view.querySelector('#browser-webview-pool, [data-pool-tab-id]')).toBeNull();
    expect(view.querySelector('webview, iframe, [src]')).toBeNull();
    source.setAttribute('src', 'https://example.invalid/next');
    await flushProjection();
    expect(view.querySelector('#browser-webview-pool, [data-pool-tab-id]')).toBeNull();
    expect(view.querySelector('webview, iframe, [src]')).toBeNull();
  });

  it('excludes dynamically appended browser webview pool containers and opaque wrappers while projecting frames', async () => {
    const { host, view } = createDocuments('<div data-browser-tab-slot="a"></div>');
    const capturePage = vi.fn(async () => ({ ok: true, data: new Uint8Array([137, 80, 78, 71]) }));
    Object.assign(host.defaultView!, {
      electronAPI: { rsbBrowserBridge: { captureScreenshotData: capturePage } },
    });
    const bitmap = { width: 640, height: 360, close: vi.fn() };
    const decode = vi.fn(async () => bitmap);
    vi.stubGlobal('createImageBitmap', decode);
    Object.assign(view.defaultView!, { createImageBitmap: decode });
    const drawImage = vi.fn();
    const canvasPrototype = Object.getPrototypeOf(view.createElement('canvas'));
    vi.spyOn(canvasPrototype, 'getContext').mockReturnValue({ drawImage, clearRect: vi.fn() });

    stop = projectLiveView(host, view);
    await flushProjection();

    const pool = host.createElement('div');
    pool.id = 'browser-webview-pool';
    pool.style.cssText = 'position:fixed;inset:0;pointer-events:none;';
    const wrapper = host.createElement('div');
    wrapper.dataset.poolTabId = 'a';
    wrapper.dataset.poolPresentation = 'parked';
    wrapper.style.cssText =
      'position:fixed;display:flex;background-color:var(--surface);left:0px;top:0px;width:1280px;height:720px;opacity:0;z-index:-1;';
    const webview = host.createElement('webview');
    webview.setAttribute('src', 'https://example.invalid/live');
    wrapper.appendChild(webview);
    pool.appendChild(wrapper);
    host.getElementById('root')!.appendChild(pool);

    await vi.advanceTimersByTimeAsync(500);
    expect(view.querySelector('#browser-webview-pool, [data-pool-tab-id]')).toBeNull();
    expect(capturePage).not.toHaveBeenCalled();

    wrapper.style.cssText = VISIBLE_POOL_WRAPPER_STYLE;
    wrapper.dataset.poolPresentation = 'visible';
    await vi.advanceTimersByTimeAsync(500);
    expect(view.querySelector('#browser-webview-pool, [data-pool-tab-id]')).toBeNull();
    expect(view.querySelector('[data-browser-tab-slot="a"] canvas')).not.toBeNull();
    expect(drawImage).toHaveBeenCalled();

    wrapper.dataset.poolPresentation = 'parked';
    await vi.advanceTimersByTimeAsync(500);
    expect(view.querySelector('#browser-webview-pool, [data-pool-tab-id]')).toBeNull();
    expect(view.querySelector('[data-browser-tab-slot="a"] canvas')).toBeNull();
  });

  it('preserves the projected browser canvas when host slot overlays mount and unmount', async () => {
    const { host, view } = webviewFixture();
    stop = projectLiveView(host, view);
    await vi.advanceTimersByTimeAsync(500);

    const viewSlot = view.querySelector('[data-browser-tab-slot="a"]')!;
    const canvas = viewSlot.querySelector('canvas')!;
    expect(canvas).not.toBeNull();
    expect(viewSlot.firstChild).toBe(canvas);

    const hostSlot = host.querySelector('[data-browser-tab-slot="a"]')!;
    const overlay = host.createElement('div');
    overlay.className = 'browser-overlay';
    overlay.textContent = 'alert';
    hostSlot.appendChild(overlay);
    await flushProjection();

    expect(canvas.isConnected).toBe(true);
    expect(viewSlot.firstChild).toBe(canvas);
    expect(viewSlot.querySelector('.browser-overlay')?.textContent).toBe('alert');
    expect(viewSlot.lastChild).toBe(viewSlot.querySelector('.browser-overlay'));

    overlay.remove();
    await flushProjection();

    expect(canvas.isConnected).toBe(true);
    expect(viewSlot.firstChild).toBe(canvas);
    expect(viewSlot.querySelector('.browser-overlay')).toBeNull();
  });

  it('hides an already projected element if it later receives a pool container id or attribute', async () => {
    const { host, view } = createDocuments('<div class="late-pool"></div>');
    stop = projectLiveView(host, view);
    await flushProjection();

    const latePool = host.querySelector('.late-pool')!;
    latePool.id = 'browser-webview-pool';
    await flushProjection();

    const projected = view.querySelector<HTMLElement>('.late-pool')!;
    expect(projected).not.toBeNull();
    expect(view.defaultView!.getComputedStyle(projected).display).toBe('none');
  });

  it('skips hidden webviews and starts capturing when visible', async () => {
    const { host, view, source, capturePage, drawImage } = webviewFixture();
    source.parentElement!.dataset.poolPresentation = 'parked';
    stop = projectLiveView(host, view);
    await vi.advanceTimersByTimeAsync(500);
    expect(capturePage).not.toHaveBeenCalled();
    source.parentElement!.dataset.poolPresentation = 'visible';
    await vi.advanceTimersByTimeAsync(500);
    expect(drawImage).toHaveBeenCalled();
  });

  it.each(['removal', 'cleanup'])('drops a frame still decoding during %s', async (action) => {
    const { host, view, source, decode, bitmap, drawImage } = webviewFixture();
    let finish!: (value: typeof bitmap) => void;
    decode.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    stop = projectLiveView(host, view);
    await vi.advanceTimersByTimeAsync(500);
    expect(decode).toHaveBeenCalled();
    if (action === 'removal') source.remove();
    else {
      stop();
      stop = undefined;
    }
    finish(bitmap);
    await vi.advanceTimersByTimeAsync(500);
    expect(drawImage).not.toHaveBeenCalled();
    expect(bitmap.close).toHaveBeenCalled();
  });
});
