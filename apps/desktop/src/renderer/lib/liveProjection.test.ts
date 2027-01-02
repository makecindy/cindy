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

  it('preserves pending childList mutations when an input event fires on the same element', async () => {
    const { host, view } = createDocuments('<main><div contenteditable="true"></div></main>');
    const editable = host.querySelector<HTMLElement>('[contenteditable]')!;
    stop = projectLiveView(host, view);
    await flushProjection();

    editable.append('hello');
    await Promise.resolve();
    editable.dispatchEvent(new Event('input', { bubbles: true }));
    await flushProjection();

    expect(view.querySelector('[contenteditable]')?.textContent).toBe('hello');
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

describe('canvas mirroring', () => {
  function canvasFixture(width = 4, height = 3) {
    const { host, view } = createDocuments(`<canvas width="${width}" height="${height}"></canvas>`);
    const hostCanvas = host.querySelector('canvas')!;
    const hostGetContext = vi.spyOn(Object.getPrototypeOf(hostCanvas), 'getContext');
    const calls: string[] = [];
    const probeAlpha = { quick: 255, exact: 255, failReadback: false };
    const contexts = new Map<unknown, Record<string, ReturnType<typeof vi.fn>>>();
    const contextFor = (canvas: { width: number }) => {
      if (!contexts.has(canvas)) {
        const isProbe = !(canvas as unknown as HTMLCanvasElement).isConnected;
        contexts.set(canvas, {
          clearRect: vi.fn(() => { if (!isProbe) calls.push('clearRect'); }),
          drawImage: vi.fn(() => { if (!isProbe) calls.push('drawImage'); }),
          getImageData: vi.fn((_x: number, _y: number, width: number, height: number) => {
            if (probeAlpha.failReadback) throw new DOMException('tainted', 'SecurityError');
            const data = new Uint8ClampedArray(width * height * 4);
            data[3] = width === 32 ? probeAlpha.quick : probeAlpha.exact;
            return { data };
          }),
        });
      }
      return contexts.get(canvas)!;
    };
    const canvasPrototype = Object.getPrototypeOf(view.createElement('canvas'));
    vi.spyOn(canvasPrototype, 'getContext').mockImplementation(function (this: { width: number }) {
      return contextFor(this);
    });
    const mirroredContext = () => {
      const mirrored = view.querySelector('canvas')!;
      return contextFor(mirrored);
    };
    return { host, view, hostCanvas, hostGetContext, calls, probeAlpha, mirroredContext, contexts };
  }

  it('clears the mirrored canvas before every repaint so transparent frames do not stack', async () => {
    const { host, view, calls, mirroredContext } = canvasFixture();
    stop = projectLiveView(host, view);
    await flushProjection();
    await vi.advanceTimersByTimeAsync(240);
    const context = mirroredContext();
    expect(context.drawImage.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(context.clearRect).toHaveBeenCalledWith(0, 0, 4, 3);
    expect(calls.length % 2).toBe(0);
    calls.forEach((call, index) => expect(call).toBe(index % 2 === 0 ? 'clearRect' : 'drawImage'));
  });

  it('keeps the last mirrored frame when the source buffer reads back fully transparent', async () => {
    const { host, view, probeAlpha, mirroredContext } = canvasFixture();
    stop = projectLiveView(host, view);
    await flushProjection();
    await vi.advanceTimersByTimeAsync(120);
    const context = mirroredContext();
    expect(context.clearRect).toHaveBeenCalled();
    context.clearRect.mockClear();
    probeAlpha.quick = 0;
    probeAlpha.exact = 0;
    await vi.advanceTimersByTimeAsync(360);
    expect(context.clearRect).not.toHaveBeenCalled();
    expect(context.drawImage).toHaveBeenCalled();
  });

  it('still clears when only a sparse mark survives at full size but not in the downscaled probe', async () => {
    const { host, view, probeAlpha, mirroredContext } = canvasFixture();
    probeAlpha.quick = 0;
    stop = projectLiveView(host, view);
    await flushProjection();
    await vi.advanceTimersByTimeAsync(240);
    expect(mirroredContext().clearRect).toHaveBeenCalledWith(0, 0, 4, 3);
  });

  it('clears as before when the source cannot be read back', async () => {
    const { host, view, probeAlpha, mirroredContext } = canvasFixture();
    probeAlpha.failReadback = true;
    stop = projectLiveView(host, view);
    await flushProjection();
    await vi.advanceTimersByTimeAsync(240);
    expect(mirroredContext().clearRect).toHaveBeenCalledWith(0, 0, 4, 3);
  });

  it('bounds the confirming readback of a large transparent source instead of reading every pixel', async () => {
    const { host, view, probeAlpha, contexts } = canvasFixture(3840, 2160);
    probeAlpha.quick = 0;
    probeAlpha.exact = 0;
    stop = projectLiveView(host, view);
    await flushProjection();
    await vi.advanceTimersByTimeAsync(360);
    const reads = [...contexts.values()].flatMap((context) => context.getImageData.mock.calls);
    expect(reads.length).toBeGreaterThan(0);
    for (const [, , width, height] of reads) expect(width * height).toBeLessThanOrEqual(512 * 512);
  });

  it('never requests a context on the source canvas', async () => {
    const { host, view, hostCanvas, hostGetContext } = canvasFixture();
    stop = projectLiveView(host, view);
    await flushProjection();
    await vi.advanceTimersByTimeAsync(360);
    expect(hostGetContext.mock.contexts).not.toContain(hostCanvas);
  });
});

function webviewFixture(
  content = '<div data-browser-tab-slot="b"></div><div data-browser-tab-slot="a"></div>' +
    '<div data-pool-tab-id="a" data-pool-presentation="visible">' +
    '<webview src="https://example.invalid/live"></webview></div>',
) {
  const { host, view } = createDocuments(content);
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
    expect(view.querySelector('webview, iframe, [src]')).toBeNull();
    source.setAttribute('src', 'https://example.invalid/next');
    await flushProjection();
    expect(view.querySelector('webview, iframe, [src]')).toBeNull();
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

  const poolContent =
    '<div data-browser-tab-slot="a"></div><div data-browser-tab-slot="b"></div>' +
    '<div id="browser-webview-pool">' +
    '<div data-pool-tab-id="a" data-pool-presentation="visible" ' +
    'style="position:fixed;background-color:var(--surface);opacity:1;z-index:1">' +
    '<webview src="https://example.invalid/a"></webview></div></div>';

  it('excludes the browser pool container and pooled wrappers on initial and later updates', async () => {
    const { host, view, capturePage } = webviewFixture(poolContent);
    stop = projectLiveView(host, view);
    await vi.advanceTimersByTimeAsync(500);
    expect(view.querySelector('#browser-webview-pool')).toBeNull();
    expect(view.querySelector('[data-pool-tab-id]')).toBeNull();
    expect(view.querySelector('[data-browser-tab-slot="a"] canvas')).not.toBeNull();
    expect(host.querySelector('#browser-webview-pool [data-pool-tab-id="a"]')).not.toBeNull();

    host.querySelector('#browser-webview-pool')!.insertAdjacentHTML(
      'beforeend',
      '<div data-pool-tab-id="b" data-pool-presentation="visible" ' +
        'style="position:fixed;background-color:var(--surface);opacity:1;z-index:1">' +
        '<webview src="https://example.invalid/b"></webview></div>',
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(view.querySelector('#browser-webview-pool')).toBeNull();
    expect(view.querySelector('[data-pool-tab-id]')).toBeNull();
    expect(view.querySelector('[data-browser-tab-slot="b"] canvas')).not.toBeNull();
    expect(capturePage).toHaveBeenCalledWith({ tabId: 'b' });
  });

  it('removes and restores the canvas when a pooled tab is parked, shown or closed', async () => {
    const { host, view, drawImage } = webviewFixture(poolContent);
    stop = projectLiveView(host, view);
    await vi.advanceTimersByTimeAsync(500);
    const wrapper = host.querySelector<HTMLElement>('[data-pool-tab-id="a"]')!;
    const slot = view.querySelector('[data-browser-tab-slot="a"]')!;
    const canvas = slot.querySelector('canvas');
    expect(canvas).not.toBeNull();
    expect(canvas!.hasAttribute('data-live-projection-browser-canvas')).toBe(true);
    expect(drawImage).toHaveBeenCalled();

    wrapper.dataset.poolPresentation = 'parked';
    await vi.advanceTimersByTimeAsync(500);
    expect(slot.querySelector('canvas')).toBeNull();

    wrapper.dataset.poolPresentation = 'visible';
    await vi.advanceTimersByTimeAsync(500);
    expect(slot.querySelector('canvas')).not.toBeNull();
    expect(slot.querySelector('canvas')).not.toBe(canvas);

    const drawsBeforeClose = drawImage.mock.calls.length;
    wrapper.remove();
    await vi.advanceTimersByTimeAsync(500);
    expect(slot.querySelector('canvas')).toBeNull();

    host.querySelector('#browser-webview-pool')!.insertAdjacentHTML(
      'beforeend',
      '<div data-pool-tab-id="a" data-pool-presentation="visible" ' +
        'style="position:fixed;background-color:var(--surface);opacity:1;z-index:1">' +
        '<webview src="https://example.invalid/reopened"></webview></div>',
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(slot.querySelector('canvas')).not.toBeNull();
    expect(drawImage.mock.calls.length).toBeGreaterThan(drawsBeforeClose);
  });

  it('keeps the projected canvas when host slot children change and keeps painting', async () => {
    const { host, view, drawImage } = webviewFixture(
      '<div data-browser-tab-slot="a"><span>overlay</span></div>' +
        '<div id="browser-webview-pool">' +
        '<div data-pool-tab-id="a" data-pool-presentation="visible">' +
        '<webview src="https://example.invalid/live"></webview></div></div>',
    );
    stop = projectLiveView(host, view);
    await vi.advanceTimersByTimeAsync(500);
    const slot = host.querySelector<HTMLElement>('[data-browser-tab-slot="a"]')!;
    const projectedSlot = view.querySelector<HTMLElement>('[data-browser-tab-slot="a"]')!;
    const canvas = projectedSlot.querySelector('canvas');
    expect(canvas).not.toBeNull();

    slot.insertAdjacentHTML('beforeend', '<span>notice</span>');
    await flushProjection();
    expect(projectedSlot.querySelector('canvas')).toBe(canvas);
    expect(canvas!.isConnected).toBe(true);
    expect(projectedSlot.textContent).toContain('overlay');
    expect(projectedSlot.textContent).toContain('notice');

    const drawsBefore = drawImage.mock.calls.length;
    await vi.advanceTimersByTimeAsync(500);
    expect(projectedSlot.querySelector('canvas')).toBe(canvas);
    expect(drawImage.mock.calls.length).toBeGreaterThan(drawsBefore);

    slot.querySelector('span')!.remove();
    await flushProjection();
    expect(projectedSlot.querySelector('canvas')).toBe(canvas);
    expect(projectedSlot.textContent).toContain('notice');
    expect(projectedSlot.textContent).not.toContain('overlay');
  });
});
