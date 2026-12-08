import { describe, expect, it } from 'vitest';
import { richVector, type RichPalette } from '../richAnswerVisual';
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

function converted(source: string) {
  const result = svgToRichVector(source);
  if (!result.ok) throw new Error(`conversion failed: ${result.reason}`);
  return result;
}

/** The shared renderer must keep every shape and every prop the converter produced. */
function expectSurvivesRichVector(result: Extract<SvgToRichVectorResult, { ok: true }>) {
  const vector = richVector({ id: 'svg', kind: 'svg', props: { viewBox: result.viewBox, shapes: result.shapes }, children: [] }, palette);
  expect(vector.viewBox).toBe(result.viewBox);
  expect(vector.shapes).toHaveLength(result.shapes.length);
  result.shapes.forEach((shape, index) => {
    const kept = vector.shapes[index];
    expect(kept.type).toBe(shape.type);
    const { type: _type, text, ...props } = shape;
    expect(Object.keys(kept.props).sort()).toEqual(Object.keys(props).sort());
    if (shape.type === 'text') expect(kept.text).toBe(text);
  });
}

describe('svgToRichVector — samples models draw', () => {
  it('converts a flowchart with arrowheads on lines and paths', () => {
    const result = converted(samples.flowchartWithArrows);
    expectSurvivesRichVector(result);
    expect(result.viewBox).toBe('0 0 520 160');
    expect(result.alt).toBe('Order flow');
    const rects = result.shapes.filter((s) => s.type === 'rect');
    expect(rects.map((r) => r.stroke)).toEqual(['primary', 'success', 'warning']);
    // Pastel, labeled boxes become a light tint of their role, not a solid block.
    for (const rect of rects) expect(rect.fillOpacity).toBeLessThan(0.2);
    const texts = result.shapes.filter((s) => s.type === 'text');
    expect(texts.map((t) => t.text)).toEqual(['Start', 'Process', 'Done']);
    expect(texts.every((t) => t.fill === 'primary' && t.textAnchor === 'middle')).toBe(true);
    // The multi-line path d is normalized to whitelisted characters.
    const path = result.shapes.find((s) => s.type === 'path')!;
    expect(path.d).toBe('M320 80 L386 80');
    const arrows = result.shapes.filter((s) => s.type === 'polygon');
    expect(arrows).toHaveLength(2);
    // Tip at the line end (refX = tip), base 20 user units back (10 × stroke width 2).
    expect(arrows[0].points).toBe('176,73 196,80 176,87');
    expect(arrows[1].points).toBe('366,73 386,80 366,87');
    expect(arrows.every((a) => a.fill === 'primary')).toBe(true);
    expect(result.dropped).toEqual([]);
    // Blue, green and orange stay distinct roles; only #333 and blue share primary.
    expect(result.lossy).toBe(true);
  });

  it('inlines classes, expands use/symbol and keeps transforms in parent → child order', () => {
    const result = converted(samples.architectureWithUseAndStyle);
    expectSurvivesRichVector(result);
    expect(result.viewBox).toBe('0 0 400 220');
    const rects = result.shapes.filter((s) => s.type === 'rect');
    expect(rects).toHaveLength(2);
    // White node fill is page background; class stroke and width apply.
    expect(rects[0]).toMatchObject({ fill: 'none', stroke: 'primary', strokeWidth: 1.5 });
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
    expect(link).toMatchObject({ stroke: 'tertiary', strokeDasharray: '4 2', fill: 'none' });
    expect(result.dropped).toContain('css:selector');
    expect(result.lossy).toBe(true);
  });

  it('keeps ring segments, dashes and hue roles of a donut chart', () => {
    const result = converted(samples.donutChart);
    expectSurvivesRichVector(result);
    const rings = result.shapes.filter((s) => s.type === 'circle');
    expect(rings.map((r) => r.stroke)).toEqual(['success', 'warning', 'danger']);
    expect(rings.every((r) => r.transform === 'rotate(-90 100 100)' && r.strokeWidth === 30)).toBe(true);
    // Each segment's dash offset is folded into its dash list: green 0–220, orange
    // 220–340, red 340–440 along the ring, as the original draws them.
    expect(rings.map((r) => r.strokeDasharray)).toEqual(['220 440', '0 220 120 220', '0 340 100 100']);
    expect(result.dropped).not.toContain('property:stroke-dashoffset');
    expect(result.lossy).toBe(false);
    const label = result.shapes.find((s) => s.type === 'text')!;
    // Centered baseline is approximated by shifting the y position.
    expect(label).toMatchObject({ text: '68%', fill: 'primary', fontWeight: '600', y: 107 });
  });

  it('draws a bar chart solid and sizes it from width/height', () => {
    const result = converted(samples.barChart);
    expectSurvivesRichVector(result);
    expect(result.viewBox).toBe('0 0 300 200');
    const bars = result.shapes.filter((s) => s.type === 'rect');
    expect(bars.every((b) => b.fill === 'primary' && b.fillOpacity === undefined)).toBe(true);
    expect(result.shapes.find((s) => s.type === 'line')).toMatchObject({ stroke: 'tertiary' });
    expect(result.shapes.filter((s) => s.type === 'text').every((t) => t.fill === 'secondary')).toBe(true);
    expect(result.lossy).toBe(false);
  });

  it('maps a currentColor icon to primary with inherited stroke settings', () => {
    const result = converted(samples.monochromeIcon);
    expectSurvivesRichVector(result);
    expect(result.shapes).toHaveLength(2);
    for (const shape of result.shapes)
      expect(shape).toMatchObject({ fill: 'none', stroke: 'primary', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' });
    expect(result.shapes[0].d).toBe('M3 9 l9 -7 l9 7 v11 a2 2 0 0 1 -2 2 H5 a2 2 0 0 1 -2 -2 z');
    expect(result.lossy).toBe(false);
    expect(result.dropped).toEqual([]);
  });

  it('takes the first gradient stop and reports dropped gradients and filters', () => {
    const result = converted(samples.gradientIllustration);
    expectSurvivesRichVector(result);
    const [sky, sun, hill] = result.shapes;
    // A fill covering the canvas is a backdrop: a light tint, not a solid block.
    expect(sky).toMatchObject({ type: 'rect', fill: 'primary', fillOpacity: 0.14 });
    expect(sun).toMatchObject({ type: 'circle', fill: 'warning' });
    expect(sun.fillOpacity).toBeUndefined();
    expect(hill).toMatchObject({ type: 'path', fill: 'success' });
    expect(hill.fillOpacity).toBeUndefined();
    expect(result.dropped).toEqual(expect.arrayContaining(['paint:gradient', 'property:filter']));
    expect(result.lossy).toBe(true);
  });

  it('reads gradient stop colors written as attributes, not only as style', () => {
    const source = (stop: string) =>
      `<svg viewBox="0 0 10 10"><defs><radialGradient id="g"><stop offset="0" ${stop}/></radialGradient></defs>` +
      '<circle cx="5" cy="5" r="4" fill="url(#g)"/></svg>';
    expect(converted(source('stop-color="#FFD54F"')).shapes[0]).toMatchObject({ fill: 'warning' });
    expect(converted(source('stop-color="#e53935"')).shapes[0]).toMatchObject({ fill: 'danger' });
    // A fully transparent stop paints nothing, so nothing is left to draw.
    expect(svgToRichVector(source('stop-color="#FFD54F" stop-opacity="0"'))).toEqual({ ok: false, reason: 'no-shapes' });
  });

  it('folds dash offsets of any sign into an even dash list', () => {
    const dashes = (attrs: string) =>
      converted(`<svg viewBox="0 0 10 10"><line x1="0" y1="5" x2="10" y2="5" stroke="#000" ${attrs}/></svg>`).shapes[0].strokeDasharray;
    // Odd lists repeat once first, as SVG does; the offset lands inside a dash.
    expect(dashes('stroke-dasharray="4 2 1" stroke-dashoffset="1"')).toBe('3 2 1 4 2 1 1 0');
    expect(dashes('stroke-dasharray="4 2" stroke-dashoffset="-2"')).toBe('0 2 4 0');
    expect(dashes('stroke-dasharray="4 2" stroke-dashoffset="12"')).toBe('4 2');
    // A rotation that would paint a dot with round caps is reported, not faked.
    const round = converted('<svg viewBox="0 0 10 10"><line x2="10" stroke="#000" stroke-linecap="round" stroke-dasharray="4 2" stroke-dashoffset="5"/></svg>');
    expect(round.shapes[0].strokeDasharray).toBe('4 2');
    expect(round.dropped).toContain('property:stroke-dashoffset');
  });

  it('splits positioned tspans into lines and keeps inline tspans on one line', () => {
    const result = converted(samples.multiColorChart);
    expectSurvivesRichVector(result);
    const texts = result.shapes.filter((s) => s.type === 'text');
    expect(texts.map((t) => [t.text, t.x, t.y])).toEqual([
      ['North South', 10, 15],
      ['Line one', 200, 110],
      ['Line two', 200, 122],
    ]);
    // Indigo, purple and teal: two of them merge into primary.
    const strokes = result.shapes.filter((s) => s.type === 'polyline').map((s) => s.stroke);
    expect(strokes).toEqual(['primary', 'primary', 'success']);
    expect(result.lossy).toBe(true);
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
      // `dropped` names what was removed; only the drawing reaches the page.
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
    expect(converted(samples.malicious.script).shapes).toEqual([{ type: 'rect', x: 0, y: 0, width: 5, height: 5, fill: 'primary' }]);
    // The style rule's stroke survives; its url() fill is dropped and black remains.
    expect(converted(samples.malicious.styleUrl).shapes[0]).toMatchObject({ fill: 'primary', stroke: 'danger' });
    // A self-referencing use draws its first level only.
    expect(converted(samples.malicious.useCycle).shapes).toHaveLength(1);
    // A tag that breaks out of svg is outside the drawing.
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
