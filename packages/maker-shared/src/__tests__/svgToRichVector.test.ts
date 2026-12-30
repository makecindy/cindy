import { describe, expect, it } from 'vitest';
import { richVector, type RichPalette } from '../richAnswerVisual';
import type { RichNode } from '../richAnswer';
import {
  SVG_TO_RICH_VECTOR_LIMITS,
  formatSvgBytes,
  isSvgFenceLanguage,
  svgDataUrl,
  svgSourceInfo,
  svgToRichVector,
  type SvgToRichVectorResult,
} from '../svgToRichVector';
import * as samples from './fixtures/svgSamples';

const palette: RichPalette = {
  primary: 'P',
  secondary: 'S',
  tertiary: 'T',
  success: 'G',
  warning: 'W',
  danger: 'D',
  border: 'B',
};

function converted(source: string, colorScheme: 'light' | 'dark' = 'light') {
  const result = svgToRichVector(source, { colorScheme });
  if (!result.ok) throw new Error(`conversion failed: ${result.reason}`);
  return result;
}

function expectSurvivesRichVector(result: Extract<SvgToRichVectorResult, { ok: true }>) {
  const vector = richVector(
    { id: 'svg', kind: 'svg', props: { viewBox: result.viewBox, shapes: result.shapes }, children: [] },
    palette,
    { rawColors: true },
  );
  expect(vector.viewBox).toBe(result.viewBox);
  expect(vector.shapes).toHaveLength(result.shapes.length);
  result.shapes.forEach((shape, index) => {
    const kept = vector.shapes[index];
    expect(kept.type).toBe(shape.type);
    const { type: _type, text, runs, ...props } = shape;
    expect(Object.keys(kept.props).sort()).toEqual(Object.keys(props).sort());
    for (const key of ['fill', 'stroke'] as const)
      if (props[key] !== undefined) expect(kept.props[key]).toBe(props[key] === 'primary' ? 'P' : props[key]);
    if (shape.type === 'text') expect(kept.text).toBe(text);
    expect(kept.runs).toEqual(runs);
  });
}

describe('svgToRichVector — samples models draw', () => {
  it('converts equivalent CSS HSL angle units to the same color', () => {
    const source = (color: string) => `<svg viewBox="0 0 10 10"><rect width="10" height="10" fill="${color}"/></svg>`;
    const colors = [
      'hsl(180deg 100% 50%)',
      'hsl(0.5turn 100% 50%)',
      'hsl(200grad 100% 50%)',
      'hsl(3.141592653589793rad 100% 50%)',
      'hsl(-180deg 100% 50%)',
      'hsl(180 100% 50%)',
      'HSL(180DEG 100% 50%)',
      'hsla(0.5turn 100% 50% / 50%)',
    ];
    const results = colors.map((color) => converted(source(color)).shapes[0]);
    expect(results.slice(0, 7).map((shape) => shape.fill)).toEqual(Array(7).fill('#00ffff'));
    expect(results[7]).toMatchObject({ fill: '#00ffff', fillOpacity: 0.5 });
  });

  it('converts a flowchart with arrowheads on lines and paths', () => {
    const result = converted(samples.flowchartWithArrows);
    expectSurvivesRichVector(result);
    expect(result.viewBox).toBe('0 0 520 160');
    expect(result.alt).toBe('Order flow');
    const rects = result.shapes.filter((s) => s.type === 'rect');
    expect(rects.map((r) => [r.fill, r.stroke])).toEqual([
      ['#e3f2fd', '#1976d2'],
      ['#e8f5e9', '#388e3c'],
      ['#fff3e0', '#f57c00'],
    ]);
    for (const rect of rects) expect(rect.fillOpacity).toBeUndefined();
    const texts = result.shapes.filter((s) => s.type === 'text');
    expect(texts.map((t) => t.text)).toEqual(['Start', 'Process', 'Done']);
    expect(texts.every((t) => t.fill === '#333333' && t.textAnchor === 'middle')).toBe(true);
    const path = result.shapes.find((s) => s.type === 'path')!;
    expect(path.d).toBe('M320 80 L386 80');
    const arrows = result.shapes.filter((s) => s.type === 'polygon');
    expect(arrows).toHaveLength(2);
    expect(arrows[0].points).toBe('176,73 196,80 176,87');
    expect(arrows[1].points).toBe('366,73 386,80 366,87');
    expect(arrows.every((a) => a.fill === '#333333')).toBe(true);
    expect(result.dropped).toEqual([]);
    expect(result.lossy).toBe(false);
    expect(result.themed).toBe(false);
  });

  it('inlines classes, expands use/symbol and keeps transforms in parent → child order', () => {
    const result = converted(samples.architectureWithUseAndStyle);
    expectSurvivesRichVector(result);
    expect(result.viewBox).toBe('0 0 400 220');
    const rects = result.shapes.filter((s) => s.type === 'rect');
    expect(rects).toHaveLength(2);
    expect(rects[0]).toMatchObject({ fill: '#ffffff', stroke: '#555555', strokeWidth: 1.5 });
    expect(rects[0].transform).toBe('translate(20 20) scale(2) translate(0 0)');
    expect(rects[1].transform).toBe('translate(20 20) translate(140 0) scale(2) translate(0 0)');
    const ellipse = result.shapes.find((s) => s.type === 'ellipse')!;
    expect(ellipse.transform).toBe('translate(20 20) translate(300 120)');
    const labels = result.shapes.filter((s) => s.type === 'text');
    expect(labels.map((l) => [l.text, l.fontSize, l.fontWeight, l.textAnchor])).toEqual([
      ['Web', 12, 'bold', 'middle'],
      ['API', 12, 'bold', 'middle'],
    ]);
    const link = result.shapes.find((s) => s.type === 'path')!;
    expect(link).toMatchObject({ stroke: '#999999', strokeDasharray: '4 2', fill: 'none' });
    expect(result.dropped).toContain('css:selector');
    expect(result.lossy).toBe(true);
  });

  it('keeps ring segments, dashes and original colors of a donut chart', () => {
    const result = converted(samples.donutChart);
    expectSurvivesRichVector(result);
    const rings = result.shapes.filter((s) => s.type === 'circle');
    expect(rings.map((r) => r.stroke)).toEqual(['#4caf50', '#ff9800', '#f44336']);
    expect(rings.every((r) => r.transform === 'rotate(-90 100 100)' && r.strokeWidth === 30)).toBe(true);
    expect(rings.map((r) => r.strokeDasharray)).toEqual(['220 440', '0 220 120 220', '0 340 100 100']);
    expect(result.dropped).not.toContain('property:stroke-dashoffset');
    expect(result.lossy).toBe(false);
    const label = result.shapes.find((s) => s.type === 'text')!;
    expect(label).toMatchObject({ text: '68%', fill: '#000000', fontWeight: '600', y: 107 });
  });

  it('keeps blue bars blue and sizes the chart from width/height', () => {
    const result = converted(samples.barChart);
    expectSurvivesRichVector(result);
    expect(result.viewBox).toBe('0 0 300 200');
    const bars = result.shapes.filter((s) => s.type === 'rect');
    expect(bars.every((b) => b.fill === '#2196f3' && b.fillOpacity === undefined)).toBe(true);
    expect(result.shapes.find((s) => s.type === 'line')).toMatchObject({ stroke: '#cccccc' });
    expect(result.shapes.filter((s) => s.type === 'text').every((t) => t.fill === '#666666')).toBe(true);
    expect(result.lossy).toBe(false);
  });

  it('draws a currentColor icon in the theme text color and marks it as following the theme', () => {
    const result = converted(samples.monochromeIcon);
    expectSurvivesRichVector(result);
    expect(result.shapes).toHaveLength(2);
    for (const shape of result.shapes)
      expect(shape).toMatchObject({ fill: 'none', stroke: 'primary', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' });
    expect(result.shapes[0].d).toBe('M3 9 l9 -7 l9 7 v11 a2 2 0 0 1 -2 2 H5 a2 2 0 0 1 -2 -2 z');
    expect(result.lossy).toBe(false);
    expect(result.dropped).toEqual([]);
    expect(result.themed).toBe(true);
  });

  it('treats currentColor pinned by the svg color property as an ordinary color', () => {
    const result = converted(samples.themedByCurrentColorOverride);
    expect(result.shapes[0]).toMatchObject({ fill: '#336699' });
    expect(result.themed).toBe(false);
    const viaStyle = converted('<svg viewBox="0 0 10 10"><style>svg { color: red }</style><rect width="5" height="5" fill="currentColor"/></svg>');
    expect(viaStyle.shapes[0]).toMatchObject({ fill: '#ff0000' });
    expect(viaStyle.themed).toBe(false);
  });

  it('reads prefers-color-scheme rules for the current mode and ignores other media', () => {
    const light = converted(samples.prefersColorScheme, 'light');
    const dark = converted(samples.prefersColorScheme, 'dark');
    expectSurvivesRichVector(light);
    expectSurvivesRichVector(dark);
    expect(light.themed).toBe(true);
    expect(dark.themed).toBe(true);
    expect(light.shapes[0]).toMatchObject({ type: 'rect', fill: '#f5f5f5', stroke: '#333333' });
    expect(dark.shapes[0]).toMatchObject({ type: 'rect', fill: '#222222', stroke: '#dddddd' });
    expect(light.shapes[1]).toMatchObject({ type: 'text', fill: '#111111' });
    expect(dark.shapes[1]).toMatchObject({ type: 'text', fill: '#eeeeee' });
    expect(light.dropped).toContain('css:at-rule');
    const printOnly = converted('<svg viewBox="0 0 10 10"><style>@media print { rect { fill: #f00 } }</style><rect width="5" height="5" fill="#00f"/></svg>');
    expect(printOnly.shapes[0]).toMatchObject({ fill: '#0000ff' });
    expect(printOnly.themed).toBe(false);
  });

  it('keeps every color of an svg without day and night support the same in both modes', () => {
    for (const source of Object.values(samples.paletteEdges)) {
      const light = converted(source, 'light');
      const dark = converted(source, 'dark');
      expectSurvivesRichVector(light);
      expect(light.themed).toBe(false);
      expect(dark).toEqual(light);
    }
    const plain = converted(samples.paletteEdges.whiteCanvasBlackText);
    expect(plain.shapes[0]).toMatchObject({ type: 'rect', width: 320, height: 170, fill: '#ffffff' });
    expect(plain.shapes[0].fillOpacity).toBeUndefined();
    expect(plain.shapes.find((s) => s.text === '月度用户 (#000)')).toMatchObject({ fill: '#000000' });
    expect(plain.shapes.filter((s) => s.type === 'line').map((s) => s.stroke)).toEqual(['#cccccc', '#eeeeee']);
    expect(plain.lossy).toBe(false);
    const buttons = converted(samples.paletteEdges.whiteTextOnColor);
    expect(buttons.shapes.filter((s) => s.type === 'text').map((s) => s.fill)).toEqual(['#ffffff', '#ffffff', '#111827']);
    const dark = converted(samples.paletteEdges.ownDarkBackground);
    expect(dark.shapes[0]).toMatchObject({ fill: '#111111' });
  });

  it('averages gradient stops and reports dropped gradients and filters', () => {
    const result = converted(samples.gradientIllustration);
    expectSurvivesRichVector(result);
    const [sky, sun, hill] = result.shapes;
    expect(sky).toMatchObject({ type: 'rect', fill: '#c3e7f5' });
    expect(sky.fillOpacity).toBeUndefined();
    expect(sun).toMatchObject({ type: 'circle', fill: '#ffb228' });
    expect(sun.fillOpacity).toBeUndefined();
    expect(hill).toMatchObject({ type: 'path', fill: '#66bb6a' });
    expect(hill.fillOpacity).toBeUndefined();
    expect(result.dropped).toEqual(expect.arrayContaining(['paint:gradient', 'property:filter']));
    expect(result.lossy).toBe(true);
  });

  it('reads gradient stop colors written as attributes, not only as style', () => {
    const source = (stop: string) =>
      `<svg viewBox="0 0 10 10"><defs><radialGradient id="g"><stop offset="0" ${stop}/></radialGradient></defs>` +
      '<circle cx="5" cy="5" r="4" fill="url(#g)"/></svg>';
    expect(converted(source('stop-color="#FFD54F"')).shapes[0]).toMatchObject({ fill: '#ffd54f' });
    expect(converted(source('stop-color="#e53935"')).shapes[0]).toMatchObject({ fill: '#e53935' });
    expect(converted(source('stop-color="#e53935" stop-opacity="0.5"')).shapes[0]).toMatchObject({ fill: '#e53935', fillOpacity: 0.5 });
    expect(svgToRichVector(source('stop-color="#FFD54F" stop-opacity="0"'))).toEqual({ ok: false, reason: 'no-shapes' });
  });

  it('weights gradient colors by percentage stop opacity', () => {
    const result = converted(
      '<svg viewBox="0 0 10 10"><linearGradient id="g"><stop stop-color="red" stop-opacity="0%"/>' +
      '<stop offset="1" stop-color="blue"/></linearGradient><rect width="10" height="10" fill="url(#g)"/></svg>',
    );
    expect(result.shapes[0]).toMatchObject({ fill: '#0000ff', fillOpacity: 0.5 });
    expectSurvivesRichVector(result);
  });

  it('combines inline percentage stop opacity with color alpha and fill opacity', () => {
    const result = converted(
      '<svg viewBox="0 0 10 10"><radialGradient id="g"><stop style="stop-color:rgba(255,0,0,0.5);stop-opacity:50%"/>' +
      '</radialGradient><circle cx="5" cy="5" r="4" fill="url(#g)" fill-opacity="50%"/></svg>',
    );
    expect(result.shapes[0]).toMatchObject({ fill: '#ff0000', fillOpacity: 0.125 });
  });

  it('folds dash offsets of any sign into an even dash list', () => {
    const dashes = (attrs: string) =>
      converted(`<svg viewBox="0 0 10 10"><line x1="0" y1="5" x2="10" y2="5" stroke="#000" ${attrs}/></svg>`).shapes[0].strokeDasharray;
    expect(dashes('stroke-dasharray="4 2 1" stroke-dashoffset="1"')).toBe('3 2 1 4 2 1 1 0');
    expect(dashes('stroke-dasharray="4 2" stroke-dashoffset="-2"')).toBe('0 2 4 0');
    expect(dashes('stroke-dasharray="4 2" stroke-dashoffset="12"')).toBe('4 2');
    const round = converted('<svg viewBox="0 0 10 10"><line x2="10" stroke="#000" stroke-linecap="round" stroke-dasharray="4 2" stroke-dashoffset="5"/></svg>');
    expect(round.shapes[0].strokeDasharray).toBe('4 2');
    expect(round.dropped).toContain('property:stroke-dashoffset');
  });

  it('splits positioned tspans into lines and keeps the color of each inline tspan', () => {
    const result = converted(samples.multiColorChart);
    expectSurvivesRichVector(result);
    const texts = result.shapes.filter((s) => s.type === 'text');
    expect(texts.map((t) => [t.text, t.x, t.y])).toEqual([
      ['North South', 10, 15],
      ['Line one', 200, 110],
      ['Line two', 200, 122],
    ]);
    expect(texts[0].runs).toEqual([
      { text: 'North ', fill: '#3f51b5' },
      { text: 'South', fill: '#9c27b0' },
    ]);
    expect(texts[0].fill).toBe('#3f51b5');
    expect(texts[1].runs).toBeUndefined();
    const strokes = result.shapes.filter((s) => s.type === 'polyline').map((s) => s.stroke);
    expect(strokes).toEqual(['#3f51b5', '#9c27b0', '#009688']);
    expect(result.lossy).toBe(false);
  });
});

describe('svgToRichVector — sizes and failures', () => {
  it('estimates the viewBox from shape bounds when the svg has no size', () => {
    const result = converted(samples.noViewBox);
    expectSurvivesRichVector(result);
    const [x, y, w, h] = result.viewBox.split(' ').map(Number);
    expect(x).toBeLessThanOrEqual(20);
    expect(y).toBeLessThanOrEqual(30);
    expect(x + w).toBeGreaterThanOrEqual(220);
    expect(y + h).toBeGreaterThanOrEqual(100);
  });

  it('falls back to 300×150 when only transformed shapes exist', () => {
    expect(converted(samples.noSize).viewBox).toBe('0 0 300 150');
  });

  it('fails instead of drawing when nothing usable is there', () => {
    expect(svgToRichVector('')).toEqual({ ok: false, reason: 'empty' });
    expect(svgToRichVector(samples.notSvg)).toEqual({ ok: false, reason: 'no-svg' });
    expect(svgToRichVector(samples.emptySvg)).toEqual({ ok: false, reason: 'no-shapes' });
  });

  it('fails over the limits rather than truncating', () => {
    expect(svgToRichVector(samples.tooLarge())).toEqual({ ok: false, reason: 'too-large' });
    expect(svgToRichVector(samples.tooManyShapes())).toEqual({ ok: false, reason: 'too-many-shapes' });
    expect(converted(samples.tooManyShapes(SVG_TO_RICH_VECTOR_LIMITS.shapes)).shapes).toHaveLength(2048);
    expect(svgToRichVector(samples.deepNesting(40))).toEqual({ ok: false, reason: 'too-deep' });
    expect(converted(samples.deepNesting(20)).shapes).toHaveLength(1);
    expect(svgToRichVector(samples.useExplosion)).toEqual({ ok: false, reason: 'too-many-uses' });
  });
});

describe('svgToRichVector — hostile input', () => {
  for (const [name, source] of Object.entries(samples.malicious)) {
    it(`keeps ${name} out of the output`, () => {
      const result = svgToRichVector(source);
      const drawn = result.ok ? { viewBox: result.viewBox, shapes: result.shapes, alt: result.alt } : result;
      expect(JSON.stringify(drawn)).not.toMatch(samples.FORBIDDEN_OUTPUT);
      if (result.ok) expectSurvivesRichVector(result);
    });
  }

  it('lists what it dropped', () => {
    const dropped = (source: string) => converted(source).dropped;
    expect(dropped(samples.malicious.script)).toContain('element:script');
    expect(dropped(samples.malicious.onload)).toContain('attribute:event-handler');
    expect(dropped(samples.malicious.javascriptLink)).toContain('attribute:href');
    expect(dropped(samples.malicious.foreignObject)).toContain('element:foreignObject'.toLowerCase());
    expect(dropped(samples.malicious.externalImage)).toEqual(expect.arrayContaining(['element:image', 'use:external']));
    expect(dropped(samples.malicious.styleUrl)).toEqual(expect.arrayContaining(['css:url', 'css:at-rule']));
    expect(dropped(samples.malicious.useCycle)).toContain('use:cycle');
  });

  it('draws the harmless part of a hostile svg', () => {
    expect(converted(samples.malicious.script).shapes).toEqual([{ type: 'rect', x: 0, y: 0, width: 5, height: 5, fill: '#000000' }]);
    expect(converted(samples.malicious.styleUrl).shapes[0]).toMatchObject({ fill: '#000000', stroke: '#ff0000' });
    expect(converted(samples.malicious.useCycle).shapes).toHaveLength(1);
    expect(converted(samples.malicious.breakout).shapes).toHaveLength(1);
    expect(svgToRichVector(samples.malicious.deepNesting)).toEqual({ ok: false, reason: 'too-deep' });
  });

  it('does not mark invisible drops as lossy', () => {
    expect(converted(samples.malicious.script).lossy).toBe(false);
    expect(converted(samples.malicious.onload).lossy).toBe(false);
    expect(converted(samples.malicious.foreignObject).lossy).toBe(true);
  });
});

describe('svg fence helpers', () => {
  it('only recognizes the svg language', () => {
    expect(isSvgFenceLanguage('svg')).toBe(true);
    expect(isSvgFenceLanguage(' SVG ')).toBe(true);
    expect(isSvgFenceLanguage('xml')).toBe(false);
    expect(isSvgFenceLanguage('html')).toBe(false);
    expect(isSvgFenceLanguage(undefined)).toBe(false);
  });

  it('reads the intrinsic size and byte size', () => {
    expect(svgSourceInfo(samples.flowchartWithArrows)).toMatchObject({ width: 520, height: 160, viewBox: '0 0 520 160' });
    expect(svgSourceInfo(samples.donutChart)).toMatchObject({ width: 200, height: 200, viewBox: '0 0 200 200' });
    expect(svgSourceInfo('<svg>é</svg>').bytes).toBe(13);
    expect(formatSvgBytes(812)).toBe('812 B');
    expect(formatSvgBytes(3482)).toBe('3.4 KB');
    expect(formatSvgBytes(40_000)).toBe('39 KB');
  });

  it('builds an image data address with the namespace an image needs', () => {
    const url = svgDataUrl('<svg viewBox="0 0 1 1"><use xlink:href="#a"/></svg>');
    expect(url.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
    const text = decodeURIComponent(url.slice(url.indexOf(',') + 1));
    expect(text).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(text).toContain('xmlns:xlink="http://www.w3.org/1999/xlink"');
    expect(decodeURIComponent(svgDataUrl(samples.flowchartWithArrows).split(',').slice(1).join(','))).toBe(samples.flowchartWithArrows);
  });
});

describe('richVector color input', () => {
  const node = (shape: Record<string, unknown>): RichNode => ({ id: 'v', kind: 'svg', props: { viewBox: '0 0 10 10', shapes: [shape] }, children: [] });
  const text = { type: 'text', x: 0, y: 5, text: 'ab', fill: '#123456', runs: [{ text: 'a', fill: '#abcdef' }, { text: 'b' }] };

  it('keeps cindy-ui answers on theme roles only', () => {
    const [shape] = richVector(node({ type: 'rect', width: 5, height: 5, fill: '#ff0000', stroke: 'danger' }), palette).shapes;
    expect(shape.props).toEqual({ width: 5, height: 5, stroke: 'D' });
    const [label] = richVector(node(text), palette).shapes;
    expect(label.props.fill).toBeUndefined();
    expect(label.runs).toBeUndefined();
  });

  it('accepts exact hex colors and text runs only for svg code blocks', () => {
    const [shape] = richVector(node({ type: 'rect', width: 5, height: 5, fill: '#FF0000', stroke: 'primary' }), palette, { rawColors: true }).shapes;
    expect(shape.props).toEqual({ width: 5, height: 5, fill: '#ff0000', stroke: 'P' });
    for (const bad of ['red', '#fff', 'url(#a)', 'rgb(0,0,0)', '#12345678', 'var(--x)'])
      expect(richVector(node({ type: 'rect', width: 5, height: 5, fill: bad }), palette, { rawColors: true }).shapes[0].props.fill).toBeUndefined();
    const [label] = richVector(node(text), palette, { rawColors: true }).shapes;
    expect(label.props.fill).toBe('#123456');
    expect(label.runs).toEqual([{ text: 'a', fill: '#abcdef' }, { text: 'b' }]);
  });
});

describe('svgToRichVector — malformed and edge input', () => {
  it('keeps drawing when a style sheet has malformed at-rules', () => {
    for (const css of ['@', '@ media{rect{fill:red}}', '@{', '@media screen', '@;']) {
      const result = svgToRichVector(
        `<svg viewBox="0 0 10 10"><style>${css}</style><rect width="10" height="10" fill="#0000ff"/></svg>`,
      );
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.shapes).toHaveLength(1);
    }
  });

  it('resolves currentColor against the color of the shape being painted', () => {
    const result = svgToRichVector(
      '<svg viewBox="0 0 20 10" color="red" fill="currentColor"><rect color="blue" width="10" height="10"/><rect x="10" width="10" height="10"/></svg>',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.shapes.map((shape) => shape.fill)).toEqual(['#0000ff', '#ff0000']);
    expect(result.themed).toBe(false);
  });

  it('paints a single tspan run with its own currentColor', () => {
    const result = svgToRichVector(
      '<svg viewBox="0 0 50 10"><text y="8" color="red" fill="currentColor"><tspan color="blue">Label</tspan></text></svg>',
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.shapes[0].fill).toBe('#0000ff');
  });

  it('centers a nested svg or symbol viewBox in its viewport like xMidYMid meet', () => {
    const nested = svgToRichVector(
      '<svg viewBox="0 0 300 100"><svg x="100" width="100" height="50" viewBox="0 0 10 10"><rect width="10" height="10"/></svg></svg>',
    );
    expect(nested.ok && nested.shapes[0].transform).toBe('translate(100 0) translate(25 0) scale(5) translate(0 0)');
    expect(nested.ok && nested.lossy).toBe(false);
    const symbol = svgToRichVector(
      '<svg viewBox="0 0 100 50"><defs><symbol id="s" viewBox="0 0 10 10"><rect width="10" height="10"/></symbol></defs><use href="#s" width="100" height="50"/></svg>',
    );
    expect(symbol.ok && symbol.shapes[0].transform).toBe('translate(25 0) scale(5) translate(0 0)');
    const stretched = svgToRichVector(
      '<svg viewBox="0 0 100 50"><svg width="100" height="50" viewBox="0 0 10 10" preserveAspectRatio="none"><rect width="10" height="10"/></svg></svg>',
    );
    expect(stretched.ok && stretched.lossy).toBe(true);
  });

  it('marks a non-default preserveAspectRatio on the root svg as lossy', () => {
    const stretched = svgToRichVector(
      '<svg viewBox="0 0 10 10" width="100" height="50" preserveAspectRatio="none"><rect width="10" height="10"/></svg>',
    );
    expect(stretched.ok && stretched.lossy).toBe(true);
    const plain = svgToRichVector('<svg viewBox="0 0 10 10" preserveAspectRatio="xMidYMid meet"><rect width="10" height="10"/></svg>');
    expect(plain.ok && plain.lossy).toBe(false);
  });

  it('marks inline tspan font changes that the preview cannot draw as lossy', () => {
    const styled = svgToRichVector(
      '<svg viewBox="0 0 80 20"><text y="15" font-size="12">Total <tspan font-size="18" font-weight="bold">42</tspan></text></svg>',
    );
    expect(styled.ok && styled.lossy).toBe(true);
    expect(styled.ok && styled.dropped).toContain('text:style');
    const positioned = svgToRichVector(
      '<svg viewBox="0 0 80 40"><text y="15" font-size="12">Title<tspan x="0" dy="20" font-size="18">42</tspan></text></svg>',
    );
    expect(positioned.ok && positioned.dropped).not.toContain('text:style');
  });

  it('ranks tag.class selectors above class-only selectors', () => {
    const result = svgToRichVector(
      '<svg viewBox="0 0 10 10"><style>rect.node{fill:#ff0000} .node{fill:#0000ff}</style><rect class="node" width="10" height="10"/></svg>',
    );
    expect(result.ok && result.shapes[0].fill).toBe('#ff0000');
    expect(result.ok && result.lossy).toBe(false);
  });

  it('marks group or use opacity over several shapes as lossy and keeps a single shape exact', () => {
    const grouped = svgToRichVector(
      '<svg viewBox="0 0 20 10"><g opacity="0.5"><rect width="10" height="10"/><rect x="5" width="10" height="10"/></g></svg>',
    );
    expect(grouped.ok && grouped.lossy).toBe(true);
    expect(grouped.ok && grouped.dropped).toContain('opacity:group');
    const single = svgToRichVector('<svg viewBox="0 0 10 10"><g opacity="0.5"><rect width="10" height="10"/></g></svg>');
    expect(single.ok && single.lossy).toBe(false);
    const used = svgToRichVector(
      '<svg viewBox="0 0 20 10"><defs><g id="pair"><rect width="10" height="10"/><rect x="5" width="10" height="10"/></g></defs><use href="#pair" opacity="0.5"/></svg>',
    );
    expect(used.ok && used.dropped).toContain('opacity:group');
    const opaque = svgToRichVector(
      '<svg viewBox="0 0 20 10"><g><rect width="10" height="10"/><rect x="5" width="10" height="10"/></g></svg>',
    );
    expect(opaque.ok && opaque.lossy).toBe(false);
  });

  it('never throws on names that match inherited object properties', () => {
    for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      const source = `<svg viewBox="0 0 10 10"><rect width="10${name}" height="10" transform="${name}(1)" fill="${name}" stroke="#0000ff"/><text y="5" font-size="${name}">a</text></svg>`;
      expect(() => svgToRichVector(source)).not.toThrow();
      const result = svgToRichVector(source);
      expect(result.ok).toBe(true);
    }
  });

  it('lets !important declarations win the cascade, inline ones last', () => {
    const fill = (svg: string) => {
      const result = svgToRichVector(svg);
      return result.ok ? result.shapes[0].fill : undefined;
    };
    expect(fill('<svg viewBox="0 0 10 10"><style>rect{fill:#ff0000 !important} rect.a{fill:#0000ff}</style><rect class="a" width="10" height="10"/></svg>')).toBe('#ff0000');
    expect(fill('<svg viewBox="0 0 10 10"><style>rect{fill:#ff0000 !important}</style><rect style="fill:#0000ff" width="10" height="10"/></svg>')).toBe('#ff0000');
    expect(fill('<svg viewBox="0 0 10 10"><style>rect{fill:#ff0000 !important}</style><rect style="fill:#0000ff !important" width="10" height="10"/></svg>')).toBe('#0000ff');
  });

  it('marks symbol opacity over several shapes as lossy', () => {
    const result = svgToRichVector(
      '<svg viewBox="0 0 20 10"><defs><symbol id="s" opacity=".5"><rect width="10" height="10"/><rect x="5" width="10" height="10"/></symbol></defs><use href="#s"/></svg>',
    );
    expect(result.ok && result.dropped).toContain('opacity:group');
  });

  it('marks text dropped after a segment reaches the limit exactly', () => {
    const result = svgToRichVector(
      `<svg viewBox="0 0 10 10"><text y="5">${'a'.repeat(1000)}<tspan>important suffix</tspan></text></svg>`,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lossy).toBe(true);
    expect(result.dropped).toContain('text:truncated');
  });

  it('marks text cut at the per-line limit as lossy', () => {
    const result = svgToRichVector(`<svg viewBox="0 0 10 10"><text x="0" y="5">${'a'.repeat(1200)}</text></svg>`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lossy).toBe(true);
    expect(result.dropped).toContain('text:truncated');
  });

  it('keeps lengths, transforms, paint fallbacks and relative font sizes working', () => {
    expect(svgSourceInfo('<svg width=" 10 px " height="20" viewBox="0 0 10 20"></svg>')).toMatchObject({ width: 10, height: 20 });
    const result = svgToRichVector(
      '<svg viewBox="0 0 20 20"><rect width="10" height="10" transform=" translate(1 2) , scale(2)" fill="url(#none) #0000ff"/><text y="10" font-size="1.5em">a</text></svg>',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.shapes[0].transform).toContain('translate(1 2)');
    expect(result.shapes[0].transform).toContain('scale(2)');
    expect(result.shapes[0].fill).toBe('#0000ff');
    expect(result.shapes[1].fontSize).toBe(24);
  });

  it('reads hostile attribute and style text in linear time', () => {
    const started = performance.now();
    svgSourceInfo(`<svg width=".0${'\t'.repeat(60_000)}!">`);
    svgSourceInfo('<svg'.repeat(30_000));
    svgDataUrl('<svg'.repeat(30_000));
    const result = svgToRichVector(
      `<svg viewBox="0 0 10 10"><style>rect{color:a${' '.repeat(25_000)}b}</style><rect width="10" height="10" transform="${' '.repeat(25_000)}!" fill="url(#a)${' \n'.repeat(12_500)}x\ny"/><text font-size="${'1'.repeat(25_000)}x">a</text></svg>`,
    );
    expect(result.ok).toBe(true);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('infers a missing dimension from the viewBox aspect ratio', () => {
    expect(svgSourceInfo('<svg width="240" viewBox="0 0 24 24"></svg>')).toMatchObject({ width: 240, height: 240 });
    expect(svgSourceInfo('<svg height="50" viewBox="0 0 100 50"></svg>')).toMatchObject({ width: 100, height: 50 });
    const info = svgSourceInfo('<svg width="80"></svg>');
    expect(info.width).toBe(80);
    expect(info.height).toBeUndefined();
  });
});
