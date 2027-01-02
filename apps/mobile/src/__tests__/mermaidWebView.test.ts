import { createRequire } from 'node:module';
import { runInContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  MOBILE_MERMAID_VERSION,
  buildMermaidFlowchartCss,
  buildMermaidLoaderJs,
  buildMermaidWebViewHtml,
  clearMermaidWebViewHtmlCache,
  mixMermaidHexColor,
} from '@/session/mermaidWebViewHtml';
import { runMemoryPressureReleasers } from '@/session/memoryPressureRegistry';
import { getCachedMermaidRuntime } from '@/session/webviewRuntimeAssets';

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (
    html: string,
    options?: { runScripts?: 'outside-only' | 'dangerously'; url?: string },
  ) => {
    getInternalVMContext: () => object;
    window: Window & {
      eval: (code: string) => unknown;
      mermaid?: unknown;
      ReactNativeWebView?: { postMessage: (msg: string) => void };
      document: Document;
      SVGElement: typeof SVGElement;
      Element: typeof Element;
    };
  };
};

function mermaidScript(document: Document): string {
  const scripts = document.querySelectorAll('script:not([src])');
  expect(scripts).toHaveLength(1);
  const body = scripts[0]?.textContent;
  if (!body?.trim()) throw new Error('Expected a non-empty inline Mermaid script');
  return body;
}

describe('mermaidWebView', () => {
  it('builds a self-contained WebView document that loads Mermaid in strict mode', () => {
    const html = buildMermaidWebViewHtml('graph TD\nA --> B');

    expect(MOBILE_MERMAID_VERSION).toMatch(/^11\./);
    expect(html).toContain('script.textContent =');
    expect(html).not.toContain('cdn.jsdelivr.net');
    expect(html).not.toContain('registry.npmmirror.com');
    expect(html).toContain("securityLevel: 'strict'");
    expect(html).toContain('htmlLabels: false,');
    expect(html).toContain(
      'flowchart: { useMaxWidth: false, htmlLabels: false }',
    );
    expect(html).toContain('graph TD\\nA --\\u003e B');
  });

  it('导出协议:SVG 光栅化函数就位(viewBox 固有尺寸 + canvas 上限收敛 + 实底)', () => {
    const html = buildMermaidWebViewHtml('graph TD\nA --> B');
    expect(html).toContain('window.__cindyMermaidExportPng = function');
    expect(html).toContain("post({ type: 'mermaid-export', id: id, ok: true");
    expect(html).toContain('4096 / Math.max(w, h)');
    expect(html).toContain("canvas.toDataURL('image/png')");
  });

  it('escapes source before injecting it into the script tag', () => {
    const html = buildMermaidWebViewHtml(
      'graph TD\nA["</script><img src=x>"] --> B',
    );

    expect(html).not.toContain('"</script><img src=x>"');
    expect(html).toContain('\\u003c/script\\u003e\\u003cimg src=x\\u003e');
  });

  it('离线加固:零外链 + 源码首屏 + 本地资源失败降级', () => {
    const html = buildMermaidWebViewHtml('graph TD\nA --> B');

    expect(html).not.toMatch(/<script src=/);
    expect(html).not.toContain('Loading Mermaid');
    expect(html).toContain('<div id="root" class="source"><pre>graph TD');
    expect(html).toContain('script.textContent =');
    expect(html).not.toContain('cdn.jsdelivr.net');
    expect(html).not.toContain('registry.npmmirror.com');
    expect(html).toContain('setTimeout(fail, 1000)');
  });

  it('渲染回调异常时仍进入源码降级', () => {
    const js = buildMermaidLoaderJs('renderMermaid();', 'showSource();');

    expect(js).toContain(
      'try { renderMermaid(); } catch (error) { fail(); return; }',
    );
    expect(js).not.toContain('</script>');
  });

  it('parse 失败兜底:注入 mermaidAutofix 修复版;合法源码注入空串跳过重试', () => {
    const broken = buildMermaidWebViewHtml('flowchart TD\nA → B');
    expect(broken).toContain(
      'const repairedSource = "flowchart TD\\nA --\\u003e B"',
    );
    expect(broken).toContain('mobile-mermaid-diagram-fixed');

    const ok = buildMermaidWebViewHtml('graph TD\nA --> B');
    expect(ok).toContain('const repairedSource = ""');
  });

  it('首屏源码经 HTML 转义(escapeHtmlText),不给注入留口', () => {
    const html = buildMermaidWebViewHtml('graph TD\nA["<b>x</b>"] --> B');
    expect(html).toContain('A[&quot;'.replace('&quot;', '"'));
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
  });

  it('deferSource:首屏留空背景不闪源码,本地资源失败 / 空源码显式降级到源码', () => {
    const html = buildMermaidWebViewHtml('graph TD\nA --> B', {
      deferSource: true,
    });
    expect(html).toContain('<div id="root" class="source"></div>');
    expect(html).toContain('{ showSource(); return; }');
    const inlineHtml = buildMermaidWebViewHtml('graph TD\nA --> B');
    expect(inlineHtml).toContain('<div id="root" class="source"><pre>graph TD');
    expect(inlineHtml).not.toContain('{ showSource(); return; }');
  });

  it('zoomable:详情视口放开双指缩放,内联锁定', () => {
    expect(
      buildMermaidWebViewHtml('graph TD\nA --> B', { zoomable: true }),
    ).toContain('maximum-scale=5');
    expect(buildMermaidWebViewHtml('graph TD\nA --> B')).toContain(
      'maximum-scale=1',
    );
  });

  it('gantt 钉固定宽画布:布局与打开时的屏幕朝向解耦(竖屏打开不再挤叠日期轴)', () => {
    expect(buildMermaidWebViewHtml('gantt\ntitle x')).toContain(
      'useWidth: 760',
    );
  });

  it('mixes light and dark flowchart & database card CSS with concrete hex colors and suppresses Mermaid error SVGs', () => {
    expect(mixMermaidHexColor('#000000', '#ffffff', 0.5)).toBe('#808080');
    const light = buildMermaidFlowchartCss({
      surfaceElevated: '#FFFFFC',
      border: '#CCCCC8',
      textPrimary: '#0F0F0F',
      textSecondary: '#4D4D4A',
      infoAccent: '#417CDD',
    });
    const dark = buildMermaidFlowchartCss({
      surfaceElevated: '#1E1E1E',
      border: '#383838',
      textPrimary: '#EDEDED',
      textSecondary: '#BDBDBD',
      infoAccent: '#417CDD',
    });
    expect(light.flowchartCss).not.toContain('var(--');
    expect(light.flowchartCss).not.toContain('tspan');
    expect(light.databaseCss).not.toContain('var(--');
    expect(light.databaseCss).toContain('.node rect.label-container.database');
    expect(light.databaseCss).not.toBe(dark.databaseCss);

    const html = buildMermaidWebViewHtml('flowchart TD\nA --> B[(DB)]', { dark: true });
    expect(html).toContain('suppressErrorRendering: true');
    expect(html).toContain('cindyDatabaseCard');
  });

  it('executes the emitted script to style database icon cards, rounded decision diamonds, smooth links, and layout fallback', async () => {
    const source = 'flowchart TD\nStart --> Check{Valid?}\nCheck --> Users[(Users)]';
    const html = buildMermaidWebViewHtml(source, { mermaidJs: '' });
    const dom = new JSDOM(html, { url: 'https://xdt-maker-mobile.local', runScripts: 'outside-only' });
    const initializedConfigs: Record<string, unknown>[] = [];
    const renderCalls: Array<{ id: string; text: string }> = [];
    const encodedPoints = Buffer.from(
      JSON.stringify([
        { x: 100, y: 100 },
        { x: 120, y: 126 },
        { x: 140, y: 152 },
      ]),
    ).toString('base64');
    const fakeSvg = `<svg class="flowchart" viewBox="0 0 400 300">
      <g class="edgePaths">
        <path class="flowchart-link" data-id="L1" data-points="${encodedPoints}" marker-end="url(#mobile-mermaid-diagram_flowchart-v2-pointEnd)" d="M100,100L140,152"></path>
      </g>
      <g class="edgeLabels"></g>
      <g class="nodes">
        <g class="node default"><rect class="basic label-container" x="-40" y="-20" width="80" height="40"></rect><g class="label" transform="translate(-20, -8)"><text>Start</text></g></g>
        <g class="node default"><polygon class="label-container" points="50,0 100,-50 50,-100 0,-50" transform="translate(-50, 50)"></polygon></g>
        <g id="mobile-mermaid-diagram-flowchart-Users-2" class="node default cindyDatabaseCard"><rect class="basic label-container" x="-52" y="-18.5" width="104" height="37"></rect><g class="label" transform="translate(0, -8.5)"><text>Users</text></g></g>
      </g>
    </svg>`;

    const win = dom.window as unknown as Record<string, unknown>;
    win.mermaid = {
      initialize(cfg: Record<string, unknown>) {
        initializedConfigs.push(cfg);
      },
      async parse() {
        return { diagramType: 'flowchart-v2', config: {} };
      },
      mermaidAPI: {
        getConfig: () => ({ maxTextSize: 50000 }),
        async getDiagramFromText() {
          return {
            db: {
              getVertices: () =>
                new Map([
                  ['Start', { id: 'Start', type: 'square' }],
                  ['Users', { id: 'Users', type: 'cylinder' }],
                ]),
            },
          };
        },
      },
      async render(id: string, text: string) {
        renderCalls.push({ id, text });
        return { svg: fakeSvg };
      },
    };

    dom.window.eval(mermaidScript(dom.window.document));
    const root = dom.window.document.getElementById('root')!;
    await vi.waitFor(() => {
      expect(root.querySelector('.node.cindyDatabaseCard rect.label-container.database')).toBeTruthy();
    });

    expect(renderCalls).toHaveLength(1);
    expect(renderCalls[0].text).toContain('Users@{ shape: rect }');
    expect(renderCalls[0].text).toContain('class Users cindyDatabaseCard');
    expect(initializedConfigs.length).toBeGreaterThan(0);
    expect(initializedConfigs.every((cfg) => cfg.htmlLabels === false)).toBe(true);
    expect(initializedConfigs.some((cfg) => typeof cfg.themeCSS === 'string' && cfg.themeCSS.includes('cindyDatabaseCard'))).toBe(true);

    const dbRect = root.querySelector('.node.cindyDatabaseCard rect.label-container.database');
    expect(dbRect).toBeTruthy();
    expect(dbRect?.getAttribute('rx')).toBe('14');
    expect(dbRect?.getAttribute('x')).toBe('-52');
    expect(dbRect?.getAttribute('width')).toBe('104');
    expect(root.querySelector('.node.cindyDatabaseCard .database-icon')?.getAttribute('transform')).toBe('translate(-32, -10)');
    expect(root.querySelector('.node.cindyDatabaseCard .database-icon path')).toBeTruthy();
    expect(root.querySelector('.node.cindyDatabaseCard .label')?.getAttribute('transform')).toBe('translate(12, -8.5)');

    const decisionRect = root.querySelector('.node rect.label-container.decision');
    expect(decisionRect).toBeTruthy();
    expect(decisionRect?.getAttribute('transform')).toContain('rotate(45)');
    dom.window.close();
  });

  it('renders pure SVG labels and reserves database icon space before layout with the bundled Mermaid runtime', async () => {
    const mermaidJs = getCachedMermaidRuntime();
    expect(mermaidJs).toBeTruthy();

    async function renderWithBundledMermaid(source: string) {
      const html = buildMermaidWebViewHtml(source, { mermaidJs: '' });
      const dom = new JSDOM(html, { url: 'https://xdt-maker-mobile.local/', runScripts: 'outside-only' });
      const context = dom.getInternalVMContext();
      try {
        runInContext(mermaidJs!, context, { timeout: 10_000 });
        runInContext(`
          var __origTextBBox = function () {
            var tag = this.tagName ? String(this.tagName).toLowerCase() : '';
            if (tag === 'rect') {
              return {
                x: Number(this.getAttribute('x')) || 0,
                y: Number(this.getAttribute('y')) || 0,
                width: Number(this.getAttribute('width')) || 0,
                height: Number(this.getAttribute('height')) || 0,
              };
            }
            if (tag === 'text') {
              var text = (this.textContent || '').trim();
              var w = text.length * 8;
              return { x: -w / 2, y: 1, width: w, height: 17 };
            }
            var nodes = this.querySelectorAll ? this.querySelectorAll('.node') : [];
            if (nodes.length > 0 && !this.classList.contains('node')) {
              var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
              for (var i = 0; i < nodes.length; i++) {
                var nr = nodes[i].querySelector('rect.label-container');
                if (!nr) continue;
                var m = (nodes[i].getAttribute('transform') || '').match(/translate\\(\\s*([+-]?[\\d.]+)[\\s,]+([+-]?[\\d.]+)\\s*\\)/);
                var nx = m ? Number(m[1]) : 0;
                var ny = m ? Number(m[2]) : 0;
                var nrx = Number(nr.getAttribute('x')) || 0;
                var nry = Number(nr.getAttribute('y')) || 0;
                var nrw = Number(nr.getAttribute('width')) || 0;
                var nrh = Number(nr.getAttribute('height')) || 0;
                minX = Math.min(minX, nx + nrx);
                minY = Math.min(minY, ny + nry);
                maxX = Math.max(maxX, nx + nrx + nrw);
                maxY = Math.max(maxY, ny + nry + nrh);
              }
              if (Number.isFinite(minX)) {
                return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
              }
            }
            var r = this.querySelector && this.querySelector('rect.label-container');
            if (r) {
              var rx = Number(r.getAttribute('x')) || 0;
              var ry = Number(r.getAttribute('y')) || 0;
              var rw = Number(r.getAttribute('width')) || 0;
              var rh = Number(r.getAttribute('height')) || 0;
              return { x: rx, y: ry, width: rw, height: rh };
            }
            return { x: 0, y: 0, width: 80, height: 37 };
          };
          SVGElement.prototype.getBBox = __origTextBBox;
          SVGElement.prototype.getComputedTextLength = function () {
            return (this.textContent || '').length * 8;
          };
        `, context);
        runInContext(mermaidScript(dom.window.document), context, { timeout: 10_000 });
        const root = dom.window.document.getElementById('root')!;
        await vi.waitFor(() => {
          expect(root.querySelector('svg')).toBeTruthy();
        });
        const bboxRestored = runInContext('SVGElement.prototype.getBBox === __origTextBBox', context);
        return { svgHtml: root.innerHTML, bboxRestored };
      } finally {
        dom.window.close();
      }
    }

    const plain = await renderWithBundledMermaid('flowchart LR\nA[Client] --> B[Gateway] --> C[Service]');
    const plainSvg = new JSDOM(plain.svgHtml).window.document.querySelector('svg')!;
    expect(plainSvg.querySelectorAll('foreignObject')).toHaveLength(0);
    expect(plainSvg.querySelectorAll('text').length).toBeGreaterThanOrEqual(3);
    expect(plainSvg.textContent).toContain('Client');
    expect(plainSvg.textContent).toContain('Gateway');
    expect(plainSvg.textContent).toContain('Service');

    const lrDb = await renderWithBundledMermaid('flowchart LR\nA[App] --> B[(Users)]');
    expect(lrDb.bboxRestored).toBe(true);
    const lrSvg = new JSDOM(lrDb.svgHtml).window.document.querySelector('svg')!;
    expect(lrSvg.querySelectorAll('foreignObject')).toHaveLength(0);
    const dbNode = lrSvg.querySelector('.node.cindyDatabaseCard')!;
    expect(dbNode).toBeTruthy();
    const nodeMatch = (dbNode.getAttribute('transform') || '').match(/translate\(\s*([+-]?[\d.]+)/);
    expect(nodeMatch).toBeTruthy();
    const nodeX = Number(nodeMatch![1]);
    const dbRect = dbNode.querySelector('rect.label-container.database')!;
    const rectX = Number(dbRect.getAttribute('x'));
    const rectW = Number(dbRect.getAttribute('width'));
    expect(dbRect.getAttribute('rx')).toBe('14');
    const expectedUsersCardWidth = 5 * 8 + 24 + 40;
    expect(rectW).toBe(expectedUsersCardWidth);
    expect(rectX).toBe(-expectedUsersCardWidth / 2);

    const iconTransform = dbNode.querySelector('.database-icon')!.getAttribute('transform')!;
    const iconX = Number(iconTransform.match(/translate\(\s*([+-]?[\d.]+)/)![1]);
    const labelTransform = dbNode.querySelector('.label')!.getAttribute('transform')!;
    const labelTx = Number(labelTransform.match(/translate\(\s*([+-]?[\d.]+)/)![1]);
    const centeredUsersHalfWidth = (5 * 8) / 2;
    const shiftedTextLeft = labelTx - centeredUsersHalfWidth;
    expect(iconX).toBe(-32);
    expect(labelTx).toBe(12);
    expect(shiftedTextLeft - (iconX + 15)).toBe(9);

    const edge = lrSvg.querySelector('path.flowchart-link')!;
    const pts = JSON.parse(Buffer.from(edge.getAttribute('data-points')!, 'base64').toString('utf8')) as Array<{ x: number; y: number }>;
    const edgeEndX = pts[pts.length - 1].x;
    expect(Math.abs(edgeEndX - (nodeX + rectX))).toBeLessThanOrEqual(0.5);

    const standalone = await renderWithBundledMermaid('flowchart TD\nB[(DB)]');
    expect(standalone.bboxRestored).toBe(true);
    const soloSvg = new JSDOM(standalone.svgHtml).window.document.querySelector('svg')!;
    expect(soloSvg.querySelectorAll('foreignObject')).toHaveLength(0);
    const soloNode = soloSvg.querySelector('.node.cindyDatabaseCard')!;
    const soloNodeX = Number((soloNode.getAttribute('transform') || '').match(/translate\(\s*([+-]?[\d.]+)/)![1]);
    const soloRect = soloNode.querySelector('rect.label-container.database')!;
    const soloRectX = Number(soloRect.getAttribute('x'));
    const soloRectW = Number(soloRect.getAttribute('width'));
    const [vbX, , vbW] = (soloSvg.getAttribute('viewBox') || '').split(/\s+/).map(Number);
    const minViewportMarginPx = 8;
    expect(soloNodeX + soloRectX - vbX).toBeGreaterThanOrEqual(minViewportMarginPx - 0.1);
    expect(vbX + vbW - (soloNodeX + soloRectX + soloRectW)).toBeGreaterThanOrEqual(minViewportMarginPx - 0.1);

    const stores = await renderWithBundledMermaid('flowchart LR\nA[(Local)] --> db:prod[(Users)] --> db/archive[(Archive)]');
    const storesSvg = new JSDOM(stores.svgHtml).window.document.querySelector('svg')!;
    expect(storesSvg.querySelectorAll('.flowchart-link')).toHaveLength(2);
    expect(storesSvg.querySelectorAll('.node .database-icon')).toHaveLength(3);
    expect(storesSvg.querySelectorAll('rect.label-container.database')).toHaveLength(3);
  });

  it('smooths step links on pure-rect flowcharts, falls back when database layout fails, and respects explicit themes', async () => {
    const source = 'flowchart TD\nA --> B[(DB)]';
    const html = buildMermaidWebViewHtml(source, { mermaidJs: '' });

    const encodedPoints = Buffer.from(
      JSON.stringify([
        { x: 100, y: 100 },
        { x: 120, y: 126 },
        { x: 140, y: 152 },
      ]),
    ).toString('base64');
    const pureRectSvg = `<svg class="flowchart" viewBox="0 0 300 260">
      <g class="edgePaths">
        <path class="flowchart-link" data-id="L1" data-points="${encodedPoints}" marker-end="url(#mobile-mermaid-diagram_flowchart-v2-pointEnd)" d="M100,100L140,152"></path>
      </g>
      <g class="edgeLabels"></g>
      <g class="nodes">
        <g class="node default"><rect class="basic label-container" x="-40" y="-20" width="80" height="40"></rect></g>
      </g>
    </svg>`;

    const fallbackDom = new JSDOM(html, { url: 'https://xdt-maker-mobile.local', runScripts: 'outside-only' });
    const renderInputs: string[] = [];
    (fallbackDom.window as unknown as Record<string, unknown>).mermaid = {
      initialize() {},
      async parse() {
        return { diagramType: 'flowchart-v2', config: {} };
      },
      mermaidAPI: {
        getConfig: () => ({ maxTextSize: 50000 }),
        async getDiagramFromText() {
          return { db: { getVertices: () => new Map([['B', { id: 'B', type: 'cylinder' }]]) } };
        },
      },
      async render(_id: string, text: string) {
        renderInputs.push(text);
        if (text.includes('cindyDatabaseCard')) throw new Error('layout unsupported');
        return { svg: pureRectSvg };
      },
    };
    fallbackDom.window.eval(mermaidScript(fallbackDom.window.document));
    const fallbackRoot = fallbackDom.window.document.getElementById('root')!;
    await vi.waitFor(() => {
      expect(fallbackRoot.querySelector('path.flowchart-link')?.getAttribute('d')).toMatch(/^M100,100C/);
    });
    expect(renderInputs).toHaveLength(2);
    expect(renderInputs[1]).toBe(source);

    const customThemeDom = new JSDOM(html, { url: 'https://xdt-maker-mobile.local', runScripts: 'outside-only' });
    const customConfigs: Record<string, unknown>[] = [];
    (customThemeDom.window as unknown as Record<string, unknown>).mermaid = {
      initialize(cfg: Record<string, unknown>) {
        customConfigs.push(cfg);
      },
      async parse() {
        return { diagramType: 'flowchart-v2', config: { theme: 'forest' } };
      },
      async render() {
        return { svg: pureRectSvg };
      },
    };
    customThemeDom.window.eval(mermaidScript(customThemeDom.window.document));
    const customRoot = customThemeDom.window.document.getElementById('root')!;
    await vi.waitFor(() => {
      expect(customRoot.querySelector('path.flowchart-link')).toBeTruthy();
    });
    expect(customRoot.querySelector('path.flowchart-link')?.getAttribute('d')).toBe('M100,100L140,152');
    expect(customConfigs.every((cfg) => cfg.themeCSS === undefined)).toBe(true);
  });

  it('clears cached Mermaid runtime serialization directly and via memory pressure releasers, then rebuilds identical HTML', () => {
    const runtimeJs = 'window.mermaid={version:"mermaid-cache-probe"};';
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      clearMermaidWebViewHtmlCache();
      const firstHtml = buildMermaidWebViewHtml('graph TD\nA --> B', { mermaidJs: runtimeJs });
      const secondHtml = buildMermaidWebViewHtml('graph TD\nA --> B', { mermaidJs: runtimeJs });
      expect(secondHtml).toBe(firstHtml);
      expect(stringifySpy.mock.calls.filter(([value]) => value === runtimeJs)).toHaveLength(1);

      clearMermaidWebViewHtmlCache();
      const rebuiltAfterDirectClear = buildMermaidWebViewHtml('graph TD\nA --> B', { mermaidJs: runtimeJs });
      expect(rebuiltAfterDirectClear).toBe(firstHtml);
      expect(rebuiltAfterDirectClear).toContain('mermaid-cache-probe');
      expect(stringifySpy.mock.calls.filter(([value]) => value === runtimeJs)).toHaveLength(2);

      runMemoryPressureReleasers();
      const rebuiltAfterPressure = buildMermaidWebViewHtml('graph TD\nA --> B', { mermaidJs: runtimeJs });
      expect(rebuiltAfterPressure).toBe(firstHtml);
      expect(stringifySpy.mock.calls.filter(([value]) => value === runtimeJs)).toHaveLength(3);
    } finally {
      clearMermaidWebViewHtmlCache();
      stringifySpy.mockRestore();
    }
  });
});
