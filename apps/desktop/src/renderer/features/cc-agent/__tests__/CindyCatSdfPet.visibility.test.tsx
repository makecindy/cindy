// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { CindyCatSdfPet, MAX_WEBGL_INSTANCES } from '../CindyCatSdfPet';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function animationHarness() {
  const observations = new Map<Element, IntersectionObserverCallback>();
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        observations.set(target, this.callback);
      }
      disconnect() {}
    },
  );
  const draws = vi.fn();
  const noop = () => {};
  const gl = {
    createShader: () => ({}),
    createProgram: () => ({}),
    createVertexArray: () => ({}),
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    getParameter: () => 'hardware',
    getExtension: () => null,
    getUniformLocation: () => null,
    attachShader: noop,
    bindVertexArray: noop,
    clear: noop,
    clearColor: noop,
    compileShader: noop,
    deleteProgram: noop,
    deleteShader: noop,
    deleteVertexArray: noop,
    linkProgram: noop,
    shaderSource: noop,
    uniform1f: noop,
    uniform1i: noop,
    uniform2f: noop,
    uniform3f: noop,
    useProgram: noop,
    viewport: noop,
    drawArrays: draws,
  };
  const contexts = vi
    .spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue(gl as unknown as WebGL2RenderingContext);
  let next = 1;
  const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = next++;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  function intersect(host: Element, width: number) {
    const entry = { target: host, isIntersecting: true, intersectionRect: { width, height: 44 } };
    observations.get(host)!([entry as IntersectionObserverEntry], {} as IntersectionObserver);
  }
  return { draws, contexts, frames, intersect };
}

it('suspends at zero painted pixels and resumes the same canvas after visibility or state changes', () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const h = animationHarness();
  const scene = render(<CindyCatSdfPet />);
  const canvas = scene.container.querySelector('canvas')!;
  const host = canvas.parentElement!;
  expect(h.frames.size).toBe(1);
  act(() => h.intersect(host, 0));
  expect(h.frames.size).toBe(0);
  scene.rerender(<CindyCatSdfPet companionState="awaiting" />);
  expect(h.frames.size).toBe(0);
  expect(h.draws).not.toHaveBeenCalled();
  act(() => h.intersect(host, 1));
  expect(h.frames.size).toBe(1);
  act(() => {
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(h.frames.size).toBe(0);
  act(() => {
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(h.frames.size).toBe(1);
  expect(scene.container.querySelector('canvas')).toBe(canvas);
  expect(h.contexts).toHaveBeenCalledTimes(1);
  scene.unmount();
  expect(h.frames.size).toBe(0);
});

it('lets a visible waiting cat take the slot of a cat that scrolls out and then return it', () => {
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const h = animationHarness();
  const { container } = render(
    <>
      {Array.from({ length: MAX_WEBGL_INSTANCES + 1 }, (_, i) => (
        <CindyCatSdfPet key={i} />
      ))}
    </>,
  );
  const first = container.firstElementChild!;
  const last = container.lastElementChild!;
  expect(last.querySelector('svg')).toBeTruthy();
  act(() => h.intersect(first, 0));
  expect(last.querySelector('canvas')).toBeTruthy();
  expect(first.querySelector('svg')).toBeTruthy();
  act(() => {
    h.intersect(last, 0);
    h.intersect(first, 44);
  });
  expect(first.querySelector('canvas')).toBeTruthy();
  expect(container.querySelectorAll('canvas')).toHaveLength(MAX_WEBGL_INSTANCES);
});
