// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import * as Dialog from '@radix-ui/react-dialog';
import * as THREE from 'three';
import { Cindy3DOnboarding, type Cindy3DOnboardingCopy } from '../Cindy3DOnboarding';

const mock = {
  load: vi.fn(),
  compile: vi.fn(async (_scene: THREE.Scene) => {}),
  dispose: vi.fn(),
};

type LoadModel = () => Promise<ReturnType<typeof makeModel>>;
let loadModel: LoadModel;

vi.doMock('../cindy-3d/cat.js', async (importOriginal) => {
  const cat = await importOriginal<Record<string, unknown>>();
  return { ...cat, loadCatModel: () => loadModel() };
});

vi.doMock('three', async (importOriginal) => {
  const three = await importOriginal<typeof THREE>();
  return {
    ...three,
    WebGLRenderer: class {
      compileAsync = mock.compile;
      dispose = mock.dispose;
      forceContextLoss = vi.fn();
      setPixelRatio = vi.fn();
      setSize = vi.fn();
      setScissorTest = vi.fn();
      clear = vi.fn();
      setViewport = vi.fn();
      setScissor = vi.fn();
      render = vi.fn();
    },
    PMREMGenerator: class {
      fromScene = () => new three.WebGLRenderTarget(1, 1);
      dispose = vi.fn();
    },
  };
});

const copy: Cindy3DOnboardingCopy = {
  pages: ['Welcome', 'Tasks', 'Devices', 'Launch'].map((title) => ({
    title,
    description: title,
  })),
  themeToLight: 'Light',
  themeToDark: 'Dark',
  skip: 'Skip',
  pagesLabel: 'Pages',
  navigationLabel: 'Guide',
  pageLabel: (_, title) => title,
  next: 'Next',
  start: 'Start',
  demo: 'Demo',
  stopDemo: 'Stop',
  back: 'Back',
};

function makeModel() {
  const scene = new THREE.Group();
  const geometry = new THREE.BoxGeometry();
  const texture = new THREE.Texture();
  const material = new THREE.MeshBasicMaterial({ map: texture });
  for (const name of ['Head', 'Body', 'Whiskers', 'Tail']) {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name;
    scene.add(mesh);
  }
  return { scene, geometry, material, texture };
}

async function openGuide() {
  const view = render(
    <Dialog.Root open>
      <Cindy3DOnboarding copy={copy} onSkip={vi.fn()} onComplete={vi.fn()} />
    </Dialog.Root>,
  );
  const guide = view.container.querySelector('.cindy-3d-onboarding')!;
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  return {
    ...view,
    canvas: guide.querySelector('canvas')!,
    mode: () => guide.getAttribute('data-render'),
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  mock.load.mockReset();
  vi.stubGlobal('WebGL2RenderingContext', class {});
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    (type: string) =>
      (type === '2d'
        ? {
            createRadialGradient: () => ({ addColorStop: vi.fn() }),
            fillRect: vi.fn(),
          }
        : {}) as never,
  );
  const { createCatModelLoader } = await vi.importActual<{
    createCatModelLoader: (load: LoadModel) => LoadModel;
  }>('../cindy-3d/cat.js');
  loadModel = createCatModelLoader(mock.load);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('retries a failed kitten load when the guide reopens', async () => {
  mock.load.mockRejectedValueOnce(new Error('GLB 503')).mockResolvedValue(makeModel());
  const first = await openGuide();
  expect(first.mode()).toBe('still');
  expect(vi.mocked(HTMLCanvasElement.prototype.getContext).mock.contexts).not.toContain(
    first.canvas,
  );
  first.unmount();

  const second = await openGuide();
  expect(second.mode()).toBe('webgl');
  expect(mock.load).toHaveBeenCalledTimes(2);
});

it('reuses a pending kitten request across unmount and reentry without acquiring an old context', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof makeModel>>();
  mock.load.mockReturnValue(pending.promise);
  const first = await openGuide();
  expect(mock.load).toHaveBeenCalledTimes(1);
  first.unmount();

  const second = await openGuide();
  expect(second.mode()).toBe('loading');
  await act(async () => {
    pending.resolve(makeModel());
    await pending.promise;
  });
  expect(second.mode()).toBe('webgl');
  expect(mock.load).toHaveBeenCalledTimes(1);
  expect(mock.compile).toHaveBeenCalledTimes(1);
  const contexts = vi.mocked(HTMLCanvasElement.prototype.getContext).mock.contexts;
  expect(contexts).not.toContain(first.canvas);
  expect(contexts).toContain(second.canvas);
});

it('keeps the poster after context loss while the kitten is loading', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof makeModel>>();
  mock.load.mockReturnValue(pending.promise);
  const first = await openGuide();
  expect(mock.load).toHaveBeenCalledTimes(1);

  act(() => first.canvas.dispatchEvent(new Event('webglcontextlost')));
  expect(first.mode()).toBe('still');
  await act(async () => {
    pending.resolve(makeModel());
    await pending.promise;
  });
  expect(first.mode()).toBe('still');
  expect(mock.compile).not.toHaveBeenCalled();
  first.unmount();

  const second = await openGuide();
  expect(second.mode()).toBe('webgl');
  expect(mock.load).toHaveBeenCalledTimes(1);
});

it('keeps the poster and disposes the stage when context is lost during compilation', async () => {
  const compilation = Promise.withResolvers<void>();
  mock.load.mockResolvedValue(makeModel());
  mock.compile.mockReturnValueOnce(compilation.promise);
  const first = await openGuide();
  expect(first.mode()).toBe('loading');
  expect(mock.compile).toHaveBeenCalledTimes(1);
  expect(vi.mocked(HTMLCanvasElement.prototype.getContext).mock.contexts).toContain(first.canvas);

  act(() => first.canvas.dispatchEvent(new Event('webglcontextlost')));
  expect(first.mode()).toBe('still');
  await act(async () => {
    compilation.resolve();
    await compilation.promise;
  });
  expect(first.mode()).toBe('still');
  expect(mock.dispose).toHaveBeenCalledTimes(1);
  first.unmount();

  const second = await openGuide();
  expect(second.mode()).toBe('webgl');
  expect(mock.load).toHaveBeenCalledTimes(1);
});

it('disposes stage-owned kitten resources and retains the cached model for reentry', async () => {
  const model = makeModel();
  mock.load.mockResolvedValue(model);
  const first = await openGuide();
  expect(first.mode()).toBe('webgl');
  const head = mock.compile.mock.calls[0][0].getObjectByName('Head') as THREE.Mesh<
    THREE.BufferGeometry,
    THREE.MeshBasicMaterial
  >;
  const ownedGeometry = vi.spyOn(head.geometry, 'dispose');
  const ownedMaterial = vi.spyOn(head.material, 'dispose');
  const ownedTexture = vi.spyOn(head.material.map!, 'dispose');
  const sharedGeometry = vi.spyOn(model.geometry, 'dispose');
  const sharedMaterial = vi.spyOn(model.material, 'dispose');
  const sharedTexture = vi.spyOn(model.texture, 'dispose');

  first.unmount();
  expect(ownedGeometry).toHaveBeenCalledTimes(1);
  expect(ownedMaterial).toHaveBeenCalledTimes(1);
  expect(ownedTexture).toHaveBeenCalledTimes(1);
  expect(sharedGeometry).not.toHaveBeenCalled();
  expect(sharedMaterial).not.toHaveBeenCalled();
  expect(sharedTexture).not.toHaveBeenCalled();

  const second = await openGuide();
  expect(second.mode()).toBe('webgl');
  expect(mock.load).toHaveBeenCalledTimes(1);
  expect(mock.dispose).toHaveBeenCalledTimes(1);
});
