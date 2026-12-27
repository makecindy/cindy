import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RecapScene, YearRecap } from '../yearRecap';
import { buildYearRecaps, recapScenes } from '../yearRecap';
import { prepareYearRecap, storyFrames, storyWords } from '../recapStory';

vi.mock('three', () => {
  class Mesh {
    geometry = { dispose() {} };
    material = { dispose() {} };
    dispose() {}
  }
  class InstancedMesh extends Mesh {}
  class WebGLRenderer {
    domElement = { width: 0, height: 0 };
    setClearColor() {}
    setSize(width: number, height: number) {
      this.domElement.width = width;
      this.domElement.height = height;
    }
    render() {}
    getContext() {
      return { isContextLost: () => false };
    }
    dispose() {}
    forceContextLoss() {}
  }
  return {
    WebGLRenderer,
    Scene: class {
      traverse() {}
    },
    PerspectiveCamera: class {},
    Mesh,
    InstancedMesh,
  };
});
vi.mock('@/assets/recap3d/pulse', () => ({ pulse: () => ({ update() {} }) }));
vi.mock('@/assets/recap3d/prism', () => ({ prism: () => ({ update() {} }) }));
vi.mock('@/assets/recap3d/lanterns', () => ({ lanterns: () => ({ update() {} }) }));
vi.mock('@/assets/recapStage', () => ({ createStage: () => () => {} }));

import { createRecapMovie } from '../recapMovie';

afterEach(() => {
  vi.unstubAllGlobals();
});

const labels = {
  title: 'year',
  first: 'first',
  active: 'active',
  cache: 'cache',
  streak: 'streak',
  peak: 'peak',
};

class FakeContext {
  fillStyle: string | object = '';
  strokeStyle: string | object = '';
  lineWidth = 1;
  font = '';
  textAlign = 'left';
  globalAlpha = 1;
  shadowColor = '';
  shadowBlur = 0;
  texts: string[] = [];
  rects: Array<{ x: number; y: number; w: number; h: number; alpha: number; color: string | object }> = [];
  save() {}
  restore() {}
  setTransform() {}
  translate() {}
  scale() {}
  transform() {}
  beginPath() {}
  arc() {}
  stroke() {}
  fill() {}
  drawImage() {}
  createLinearGradient() {
    return { addColorStop() {} };
  }
  createRadialGradient() {
    return { addColorStop() {} };
  }
  fillRect(x: number, y: number, w: number, h: number) {
    this.rects.push({ x, y, w, h, alpha: this.globalAlpha, color: this.fillStyle });
  }
  fillText(text: string) {
    this.texts.push(String(text));
  }
  measureText(text: string) {
    return { width: String(text).length * 6 };
  }
}

function fixture(withDesk: boolean) {
  const money = {
    amount: 0,
    currency: 'USD' as const,
    kind: 'actual-cost' as const,
    approximate: false,
  };
  const days = Array.from({ length: 12 }, (_, i) => ({
    day: '2026-01-' + String(i + 1).padStart(2, '0'),
    money,
    tokens: 100,
  }));
  const history = {
    todayKey: '2026-01-12',
    days,
    modelDaily: [],
    ...(withDesk
      ? {
          providersByYear: { 2026: { count: 2, partial: false } },
          activeComputersByYear: { 2026: 2 },
        }
      : {}),
  };
  const [year] = buildYearRecaps(history);
  const data: YearRecap = prepareYearRecap(
    year,
    history,
    withDesk ? { providers: 1, accounts: 1 } : undefined,
  );
  const frames = storyFrames(data, recapScenes(data, 'en', labels), storyWords(String), 'en');
  return { data, frames };
}

async function render(
  data: YearRecap,
  theme: 'mountains' | 'pulse' | 'prism' | 'lanterns',
  frame: RecapScene,
  page: number,
  pages: number,
  ms = 0,
) {
  vi.stubGlobal(
    'Image',
    class {
      naturalWidth = 0;
      src = '';
      async decode() {}
    },
  );
  const c = new FakeContext();
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => c,
  } as unknown as HTMLCanvasElement;
  const movie = await createRecapMovie(canvas, data, false, theme);
  const draw = movie.draw as unknown as (
    scene: RecapScene,
    page: number,
    ms: number,
    source: string,
    pages?: number,
  ) => void;
  draw(frame, page, ms, 'source', pages);
  movie.dispose?.();
  return c;
}

describe('year recap page indicators', () => {
  it('numbers a six-page recap with cross-device setup from the real page count', async () => {
    const { data, frames } = fixture(true);
    expect(frames).toHaveLength(6);
    expect(frames[5].chapter).toBeUndefined();

    const prism = await render(data, 'prism', frames[5], 5, frames.length);
    expect(prism.texts).toContain('Nº 06   /   06');
    expect(prism.texts).not.toContain('Nº 06   /   05');

    const lanterns = await render(data, 'lanterns', frames[5], 5, frames.length);
    expect(lanterns.texts).toContain('六');
    expect(lanterns.texts).not.toContain('undefined');
  });

  it.each([true, false])('advances the pulse header through the final page (desk=%s)', async (desk) => {
    const { data, frames } = fixture(desk);
    const last = frames.length - 1;
    const counts = [];
    for (const ms of [0, 2000, 3900]) {
      const c = await render(data, 'pulse', frames[last], last, frames.length, ms);
      const bars = c.rects.filter((r) => r.w === 4 && r.h === 11);
      expect(bars).toHaveLength(13);
      counts.push(bars.filter((r) => r.color === '#7dfffc').length);
    }
    expect(counts).toEqual([11, 12, 13]);
  });

  it('marks the final page in the progress row of a six-page recap', async () => {
    const { data, frames } = fixture(true);
    const c = await render(data, 'mountains', frames[5], 5, frames.length);
    const pips = c.rects.filter((r) => r.y === 473 && r.w === 7 && r.h === 2);
    expect(pips).toHaveLength(6);
    expect(pips[5].alpha).toBe(1);
    expect(pips.slice(0, 5).every((pip) => pip.alpha === 0.37)).toBe(true);
  });

  it('keeps the five-page labels for a recap without cross-device setup', async () => {
    const { data, frames } = fixture(false);
    expect(frames).toHaveLength(5);

    const prism = await render(data, 'prism', frames[4], 4, frames.length);
    expect(prism.texts).toContain('Nº 05   /   05');

    const lanterns = await render(data, 'lanterns', frames[4], 4, frames.length);
    expect(lanterns.texts).toContain('五');

    const mountains = await render(data, 'mountains', frames[4], 4, frames.length);
    const pips = mountains.rects.filter((r) => r.y === 473 && r.w === 7 && r.h === 2);
    expect(pips).toHaveLength(5);
    expect(pips[4].alpha).toBe(1);
  });
});
