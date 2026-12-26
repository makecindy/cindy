import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WinterSnowMessage } from '../winterSnow.worker';

type Probe =
  | { kind: 'renderer'; value: unknown }
  | { kind: 'masked' }
  | { kind: 'no-context' }
  | { kind: 'context-throws' }
  | { kind: 'parameter-throws' };

const UNMASKED_RENDERER = 0x9246;
const SWIFTSHADER = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)';
const HARDWARE = 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)';

let receive: ((event: { data: WinterSnowMessage }) => void) | undefined;
let surfaceSize = 400;
const frames: FrameRequestCallback[] = [];
const cancel = vi.fn();
const probes = { opened: 0, released: 0 };

function stubRenderer(probe: Probe) {
  vi.stubGlobal('OffscreenCanvas', class {
    getContext(kind: string) {
      if (kind !== 'webgl' && kind !== 'webgl2') return null;
      probes.opened += 1;
      if (probe.kind === 'context-throws') throw new Error('context unavailable');
      if (probe.kind === 'no-context') return null;
      return {
        RENDERER: 0x1f01,
        getExtension(name: string) {
          if (name === 'WEBGL_debug_renderer_info') return probe.kind === 'masked' ? null : { UNMASKED_RENDERER_WEBGL: UNMASKED_RENDERER };
          if (name === 'WEBGL_lose_context') return { loseContext() { probes.released += 1; } };
          return null;
        },
        getParameter(id: number) {
          if (probe.kind === 'parameter-throws') throw new Error('parameter unavailable');
          if (id === UNMASKED_RENDERER && probe.kind === 'renderer') return probe.value;
          return 'WebKit WebGL';
        },
      };
    }
  });
}

async function startSnow(probe: Probe) {
  stubRenderer(probe);
  if (!receive) {
    vi.stubGlobal('self', { addEventListener: (_name: string, listener: typeof receive) => { receive = listener; } });
    await import('../winterSnow.worker');
  }
  const clearRect = vi.fn();
  const context = { clearRect, setTransform: vi.fn(), drawImage: vi.fn() };
  const canvas = { getContext: () => context } as unknown as OffscreenCanvas;
  surfaceSize += 10;
  send({ type: 'init', canvas, width: surfaceSize, height: surfaceSize, running: true });
  return { clearRect };
}

function send(message: WinterSnowMessage) {
  receive?.({ data: message });
}

beforeEach(() => {
  frames.length = 0;
  probes.opened = 0;
  probes.released = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('cancelAnimationFrame', cancel);
});

afterEach(() => {
  send({ type: 'running', running: false });
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('winter snow on CPU rasterizers that report hardware compositing', () => {
  it.each([
    SWIFTSHADER,
    'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (LLVM 16.0.0) (0x0000C0DE)), SwiftShader driver-5.0.0)',
    'ANGLE (Mesa, llvmpipe (LLVM 17.0.6 256 bits), OpenGL 4.5)',
    'ANGLE (Microsoft, Microsoft Basic Render Driver (0x0000008C) Direct3D11 vs_5_0 ps_5_0, D3D11)',
  ])('keeps one static frame for %s', async (renderer) => {
    const { clearRect } = await startSnow({ kind: 'renderer', value: renderer });
    expect(clearRect).toHaveBeenCalledTimes(1);
    expect(frames).toHaveLength(0);
  });

  it('stays static when a late hardware signal, refocus or resize asks it to run', async () => {
    const { clearRect } = await startSnow({ kind: 'renderer', value: SWIFTSHADER });
    send({ type: 'running', running: true });
    send({ type: 'running', running: false });
    send({ type: 'running', running: true });
    send({ type: 'pointer', x: 40, y: 40 });
    expect(frames).toHaveLength(0);
    send({ type: 'size', width: surfaceSize + 5, height: surfaceSize + 5 });
    expect(clearRect).toHaveBeenCalledTimes(2);
    expect(frames).toHaveLength(0);
  });

  it('opens one throwaway context per snow surface and releases it', async () => {
    await startSnow({ kind: 'renderer', value: SWIFTSHADER });
    expect(probes).toEqual({ opened: 1, released: 1 });
    send({ type: 'running', running: true });
    send({ type: 'size', width: surfaceSize + 5, height: surfaceSize + 5 });
    expect(probes).toEqual({ opened: 1, released: 1 });
  });
});

describe('winter snow on hardware or unidentified renderers', () => {
  it.each([
    HARDWARE,
    'ANGLE (Intel, Intel(R) UHD Graphics 630 (0x00003E9B) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    'ANGLE (AMD, AMD Radeon Pro 5500M OpenGL Engine, OpenGL 4.1)',
    'Mesa Intel(R) Xe Graphics (TGL GT2)',
  ])('animates and pauses on request for %s', async (renderer) => {
    await startSnow({ kind: 'renderer', value: renderer });
    expect(frames).toHaveLength(1);
    expect(probes).toEqual({ opened: 1, released: 1 });
    send({ type: 'running', running: false });
    expect(cancel).toHaveBeenCalledTimes(1);
    send({ type: 'running', running: true });
    expect(frames).toHaveLength(2);
  });

  it.each<[string, Probe]>([
    ['no context', { kind: 'no-context' }],
    ['a context that throws', { kind: 'context-throws' }],
    ['a masked renderer', { kind: 'masked' }],
    ['an empty renderer', { kind: 'renderer', value: '' }],
    ['a non-text renderer', { kind: 'renderer', value: null }],
    ['a renderer query that throws', { kind: 'parameter-throws' }],
  ])('keeps animating with %s', async (_label, probe) => {
    await startSnow(probe);
    expect(frames).toHaveLength(1);
    send({ type: 'running', running: false });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('judges each snow surface on its own after a CPU rasterizer was seen', async () => {
    await startSnow({ kind: 'renderer', value: SWIFTSHADER });
    expect(frames).toHaveLength(0);
    await startSnow({ kind: 'renderer', value: HARDWARE });
    expect(frames).toHaveLength(1);
    send({ type: 'running', running: false });
    await startSnow({ kind: 'no-context' });
    expect(frames).toHaveLength(2);
  });
});
