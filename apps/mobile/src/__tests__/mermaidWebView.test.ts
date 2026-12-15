import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import {
  MOBILE_MERMAID_VERSION,
  buildMermaidFlowchartCss,
  buildMermaidLoaderJs,
  buildMermaidWebViewHtml,
  mixMermaidHexColor,
} from '@/session/mermaidWebViewHtml';

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (
    html: string,
    options?: { runScripts?: 'outside-only' | 'dangerously'; url?: string },
  ) => {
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

describe('mermaidWebView', () => {
  it('builds a self-contained WebView document that loads Mermaid in strict mode', () => {
    const html = buildMermaidWebViewHtml('graph TD\nA --> B');

    expect(MOBILE_MERMAID_VERSION).toMatch(/^11\./);
    expect(html).toContain('script.textContent =');
    expect(html).not.toContain('cdn.jsdelivr.net');
    expect(html).not.toContain('registry.npmmirror.com');
    expect(html).toContain("securityLevel: 'strict'");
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
    const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
    expect(scriptMatch).toBeTruthy();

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
        <g class="node default cindyDatabaseCard"><rect class="basic label-container" x="-30" y="-20" width="60" height="40"></rect><g class="label" transform="translate(-18, -8)"><text>Users</text></g></g>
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

    dom.window.eval(scriptMatch![1]);
    const root = dom.window.document.getElementById('root')!;
    await vi.waitFor(() => {
      expect(root.querySelector('.node.cindyDatabaseCard rect.label-container.database')).toBeTruthy();
    });

    expect(renderCalls).toHaveLength(1);
    expect(renderCalls[0].text).toContain('Users@{ shape: rect }');
    expect(renderCalls[0].text).toContain('class Users cindyDatabaseCard');
    expect(initializedConfigs.some((cfg) => typeof cfg.themeCSS === 'string' && cfg.themeCSS.includes('cindyDatabaseCard'))).toBe(true);

    const dbRect = root.querySelector('.node.cindyDatabaseCard rect.label-container.database');
    expect(dbRect).toBeTruthy();
    expect(dbRect?.getAttribute('rx')).toBe('14');
    expect(dbRect?.getAttribute('width')).toBe('84');
    expect(root.querySelector('.node.cindyDatabaseCard .database-icon path')).toBeTruthy();
    expect(root.querySelector('.node.cindyDatabaseCard .label')?.getAttribute('transform')).toBe('translate(-6, -8)');

    const decisionRect = root.querySelector('.node rect.label-container.decision');
    expect(decisionRect).toBeTruthy();
    expect(decisionRect?.getAttribute('transform')).toContain('rotate(45)');
  });

  it('smooths step links on pure-rect flowcharts, falls back when database layout fails, and respects explicit themes', async () => {
    const source = 'flowchart TD\nA --> B[(DB)]';
    const html = buildMermaidWebViewHtml(source, { mermaidJs: '' });
    const scriptBody = html.match(/<script>([\s\S]*)<\/script>/)![1];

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
    fallbackDom.window.eval(scriptBody);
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
    customThemeDom.window.eval(scriptBody);
    const customRoot = customThemeDom.window.document.getElementById('root')!;
    await vi.waitFor(() => {
      expect(customRoot.querySelector('path.flowchart-link')).toBeTruthy();
    });
    expect(customRoot.querySelector('path.flowchart-link')?.getAttribute('d')).toBe('M100,100L140,152');
    expect(customConfigs.every((cfg) => cfg.themeCSS === undefined)).toBe(true);
  });
});
