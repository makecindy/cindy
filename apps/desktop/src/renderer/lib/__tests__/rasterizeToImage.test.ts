// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';

const htmlToImageMocks = vi.hoisted(() => ({
  getFontEmbedCSS: vi.fn(async () => '@font-face { font-family: "Test"; }'),
  toBlob: vi.fn(async () => new Blob(['png'], { type: 'image/png' })),
}));

vi.mock('html-to-image', () => ({
  getFontEmbedCSS: htmlToImageMocks.getFontEmbedCSS,
  toBlob: htmlToImageMocks.toBlob,
}));

import { PREVIEW_BACKGROUND_ATTR } from '@/lib/mermaidDiagram';
import {
  EXPORT_MAX_EDGE_PX,
  EXPORT_MAX_OUTPUT_PIXELS,
  EXPORT_PNG_SCALE,
  FONT_EMBED_CSS_IDLE_TTL_MS,
  clearCachedFontEmbedCssForTest,
  computeExportScale,
  copyPngBlobToClipboard,
  domToPngBlob,
  parseSvgIntrinsicSize,
  resolveExportBackground,
  svgToBlob,
  svgToPngBlob,
} from '@/lib/rasterizeToImage';

describe('svgToBlob sequence diagrams', () => {
  const sequence = [
    '<svg xmlns="http://www.w3.org/2000/svg" aria-roledescription="sequence" viewBox="-50 -10 450.5 220">',
    '<text class="messageText" style="fill: rgb(211, 211, 211)">Saved</text>',
    '</svg>',
  ].join('');

  async function save(source: string, background: string) {
    const card = document.createElement('div');
    card.style.backgroundColor = background;
    card.style.color = 'rgb(240, 245, 250)';
    card.innerHTML = source;
    const original = card.innerHTML;
    const blob = svgToBlob(source, card);
    expect(card.innerHTML).toBe(original);
    expect(blob.type).toBe('image/svg+xml');
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(blob);
    });
  }

  it('puts the preview surface behind light labels across the complete viewBox', async () => {
    const result = await save(sequence, 'rgb(30, 35, 40)');
    const root = new DOMParser().parseFromString(result, 'image/svg+xml').documentElement;
    const backdrop = root.firstElementChild;
    expect(backdrop?.localName).toBe('rect');
    expect(backdrop?.getAttribute('fill')).toBe('rgb(30, 35, 40)');
    expect(root.getAttribute('style')).toContain('rgb(240, 245, 250)');
    expect(['x', 'y', 'width', 'height'].map(name => backdrop?.getAttribute(name)))
      .toEqual(['-50', '-10', '450.5', '220']);
    expect(root.querySelector('.messageText')?.textContent).toBe('Saved');
  });

  it('preserves light previews, dark ink, explicit backgrounds and unrelated diagrams', async () => {
    expect(await save(sequence, 'white')).toBe(sequence);
    expect(await save(sequence, 'rgb(110, 110, 110)')).toBe(sequence);
    for (const source of [
      sequence.replace('211, 211, 211', '25, 25, 25'),
      sequence.replace('<svg ', '<svg style="background-color: ivory" '),
      sequence.replace('<svg ', '<svg style="background-image: linear-gradient(red, blue)" '),
      sequence.replace('sequence', 'classDiagram'),
    ]) {
      expect(await save(source, 'black')).toBe(source);
    }
  });

  it('leaves application-themed diagrams on the preview background path', async () => {
    const source = sequence.replace('<svg ', `<svg ${PREVIEW_BACKGROUND_ATTR}="" `);
    const result = await save(source, 'rgb(30, 35, 40)');
    const root = new DOMParser().parseFromString(result, 'image/svg+xml').querySelector('svg')!;
    expect(root.style.backgroundColor).toBe('rgb(30, 35, 40)');
    expect(root.hasAttribute(PREVIEW_BACKGROUND_ATTR)).toBe(false);
    expect(root.querySelector('rect')).toBeNull();
  });
});

it('keeps an explicit SVG background ahead of the preview fallback', async () => {
  const preview = document.createElement('div');
  preview.style.backgroundColor = 'black';
  const source = `<svg ${PREVIEW_BACKGROUND_ATTR}="" style="background: ivory" viewBox="-10 -5 50 20"><text>Q &amp; A</text></svg>`;
  const blob = svgToBlob(source, preview);
  const saved = new DOMParser().parseFromString(await blob.text(), 'image/svg+xml');
  const svg = saved.querySelector('svg')!;
  expect(svg.style.backgroundColor).toBe('ivory');
  expect(svg.hasAttribute(PREVIEW_BACKGROUND_ATTR)).toBe(false);
  expect(svg.querySelector('text')?.textContent).toBe('Q & A');
});

describe('svgToPngBlob XML contract', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('serializes HTML labels into valid XML and carries the inherited font to the image', async () => {
    let decoded: Document | undefined;
    vi.stubGlobal(
      'Image',
      class {
        src = '';
        async decode() {
          decoded = new DOMParser().parseFromString(
            decodeURIComponent(this.src.slice(this.src.indexOf(',') + 1)),
            'image/svg+xml',
          );
          if (decoded.querySelector('parsererror'))
            throw new Error(decoded.querySelector('parsererror')!.textContent ?? 'Invalid SVG XML');
        }
      },
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      fillRect: vi.fn(),
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    const blob = new Blob(['isolated encoder'], { type: 'image/png' });
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) =>
      callback(blob),
    );
    await expect(
      svgToPngBlob(
        '<svg viewBox="0 0 100 50"><foreignObject width="100" height="50"><div>第一行<br>第二行&nbsp;&amp;</div></foreignObject></svg>',
        { fontFamily: 'Arial, sans-serif' },
      ),
    ).resolves.toBe(blob);
    expect(decoded?.querySelector('br')?.namespaceURI).toBe('http://www.w3.org/1999/xhtml');
    expect(decoded?.querySelector('div')?.textContent).toBe('第一行第二行\u00a0&');
    expect(decoded?.documentElement.getAttribute('width')).toBe('100');
    expect(decoded?.documentElement.getAttribute('height')).toBe('50');
    expect(decoded?.documentElement.getAttribute('style')).toContain(
      'font-family: Arial, sans-serif',
    );
  });
});

describe('copyPngBlobToClipboard', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses native copying after async export loses document focus, preserving source text', async () => {
    const copy = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('electronAPI', { copyPngToClipboard: copy });
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const webWrite = vi.fn(() => {
      throw new Error('Document is not focused.');
    });
    vi.stubGlobal('navigator', { clipboard: { write: webWrite } });
    const bytes = new ArrayBuffer(8);
    let finish!: (value: ArrayBuffer) => void;
    const blob = {
      arrayBuffer: () =>
        new Promise<ArrayBuffer>((resolve) => {
          finish = resolve;
        }),
    } as Blob;
    const copying = copyPngBlobToClipboard(blob, 'source');
    expect(copy).not.toHaveBeenCalled();
    finish(bytes);
    await copying;
    expect(copy).toHaveBeenCalledWith({ png: bytes, plainText: 'source' });
    expect(webWrite).not.toHaveBeenCalled();
  });

  it('propagates native copy rejection so callers cannot show false success', async () => {
    vi.stubGlobal('electronAPI', {
      copyPngToClipboard: vi.fn().mockRejectedValue(new Error('[INTERNAL] Copy failed')),
    });
    const blob = { arrayBuffer: async () => new ArrayBuffer(8) } as Blob;
    await expect(copyPngBlobToClipboard(blob)).rejects.toThrow('Copy failed');
  });
});

describe('computeExportScale', () => {
  it('普通尺寸用满目标倍率(默认 3x)', () => {
    expect(computeExportScale(400, 300)).toBe(EXPORT_PNG_SCALE);
  });

  it('大图按 4096 边长收敛倍率', () => {
    expect(computeExportScale(2048, 100)).toBe(2);
    expect(computeExportScale(100, 2048)).toBe(2);
  });

  it('内容本身超过上限时允许任意小的缩小倍率,maxEdge 是硬上限', () => {
    expect(computeExportScale(8192, 100)).toBe(EXPORT_MAX_EDGE_PX / 8192);
    expect(computeExportScale(1_000_000, 100)).toBe(EXPORT_MAX_EDGE_PX / 1_000_000);
    expect(1_000_000 * computeExportScale(1_000_000, 100)).toBeLessThanOrEqual(EXPORT_MAX_EDGE_PX);
  });

  it('非法尺寸回退 1', () => {
    expect(computeExportScale(0, 100)).toBe(1);
    expect(computeExportScale(Number.NaN, 100)).toBe(1);
    expect(computeExportScale(-5, 100)).toBe(1);
  });

  it('自定义目标倍率同样受上限收敛', () => {
    expect(computeExportScale(400, 300, 2)).toBe(2);
    expect(computeExportScale(4000, 300, 2)).toBeCloseTo(4096 / 4000);
  });

  it('自定义长边允许窄长图超过 4096,同时守住同一输出像素预算', () => {
    const width = 800;
    const height = 10_000;
    const scale = computeExportScale(width, height, 2, 16_384, EXPORT_MAX_OUTPUT_PIXELS);

    expect(scale).toBeGreaterThan(1);
    expect(Math.max(width, height) * scale).toBeLessThanOrEqual(16_384);
    expect(width * height * scale * scale).toBeCloseTo(EXPORT_MAX_OUTPUT_PIXELS);
  });
});

describe('parseSvgIntrinsicSize', () => {
  it('viewBox 优先(与显示期 CSS 收缩无关)', () => {
    const svg = '<svg viewBox="0 0 747.75 412.5" width="100" height="50"></svg>';
    expect(parseSvgIntrinsicSize(svg)).toEqual({ width: 747.75, height: 412.5 });
  });

  it('缺 viewBox 回退 width/height 属性(剥单位)', () => {
    const svg = '<svg width="640px" height="480px"></svg>';
    expect(parseSvgIntrinsicSize(svg)).toEqual({ width: 640, height: 480 });
  });

  it('viewBox 支持逗号分隔', () => {
    const svg = '<svg viewBox="0,0,100,200"></svg>';
    expect(parseSvgIntrinsicSize(svg)).toEqual({ width: 100, height: 200 });
  });

  it('无 svg 元素或无可用尺寸返回 null', () => {
    expect(parseSvgIntrinsicSize('<div></div>')).toBeNull();
    expect(parseSvgIntrinsicSize('<svg></svg>')).toBeNull();
    expect(parseSvgIntrinsicSize('<svg viewBox="0 0 0 0"></svg>')).toBeNull();
  });
});

describe('resolveExportBackground', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.style.removeProperty('--surface');
    document.body.innerHTML = '';
  });

  it('壁纸模式下的半透明面先叠在页底上合成,导出不带 alpha', () => {
    document.documentElement.style.setProperty('--surface', '#F2F2ED');
    const el = document.createElement('div');
    el.style.backgroundColor = 'rgba(253, 253, 248, 0.72)';
    document.body.appendChild(el);
    const fills: string[] = [];
    const ctx = {
      set fillStyle(value: string) { fills.push(value); },
      fillRect: vi.fn(),
      getImageData: () => ({ data: [250, 250, 245, 255] }),
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never);

    expect(resolveExportBackground(el)).toBe('rgb(250, 250, 245)');
    expect(fills).toEqual(['#F2F2ED', 'rgba(253, 253, 248, 0.72)']);
  });

  it('不透明底色原样返回,不经过画布', () => {
    const el = document.createElement('div');
    el.style.backgroundColor = 'rgb(253, 253, 248)';
    document.body.appendChild(el);
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext');

    expect(resolveExportBackground(el)).toBe('rgb(253, 253, 248)');
    expect(getContext).not.toHaveBeenCalled();
  });
});

describe('domToPngBlob font embed CSS idle eviction', () => {
  const originalFontsDescriptor = Object.getOwnPropertyDescriptor(document, 'fonts');

  afterEach(() => {
    clearCachedFontEmbedCssForTest();
    htmlToImageMocks.getFontEmbedCSS.mockClear();
    htmlToImageMocks.toBlob.mockClear();
    if (originalFontsDescriptor) {
      Object.defineProperty(document, 'fonts', originalFontsDescriptor);
    } else {
      delete (document as { fonts?: unknown }).fonts;
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reuses font embed CSS across consecutive exports and evicts it after the idle TTL', async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { ready: Promise.resolve() },
    });
    const node = document.createElement('div');
    Object.defineProperty(node, 'scrollWidth', { configurable: true, value: 320 });
    Object.defineProperty(node, 'scrollHeight', { configurable: true, value: 120 });

    await domToPngBlob(node, { background: '#ffffff' });
    await vi.advanceTimersByTimeAsync(FONT_EMBED_CSS_IDLE_TTL_MS - 1_000);
    await domToPngBlob(node, { background: '#ffffff' });
    expect(htmlToImageMocks.getFontEmbedCSS).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(FONT_EMBED_CSS_IDLE_TTL_MS - 1_000);
    await domToPngBlob(node, { background: '#ffffff' });
    expect(htmlToImageMocks.getFontEmbedCSS).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(FONT_EMBED_CSS_IDLE_TTL_MS + 1);
    await domToPngBlob(node, { background: '#ffffff' });
    expect(htmlToImageMocks.getFontEmbedCSS).toHaveBeenCalledTimes(2);
  });
});
