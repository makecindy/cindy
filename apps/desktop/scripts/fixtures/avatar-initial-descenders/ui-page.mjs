import assert from 'node:assert/strict';
import { writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from './png-load.mjs';

const SIZES = ['xs', 'sm', 'md', 'row', 'strip', 'lg', 'xl'];
const NAMES = ['june', 'gary', 'yara', 'peter', 'quinn', 'alice', 'mia', 'ivan'];
const DESCENDERS = new Set(['june', 'gary', 'yara', 'peter', 'quinn']);
const GLYPH_DESCENDERS = new Set(['j', 'g', 'y', 'p', 'q']);
const SURFACE_GLYPHS = {
  'cluster-glyph': 'j',
  'cluster-compact': 'J',
  'cluster-cjk': '林',
  'cluster-row': 'J',
  'stack-header': 'J',
  'thread-18': 'J',
  'members-32': 'J',
  'mention-24': 'J',
  'header-sm': 'J',
};

function parseRgb(text) {
  const match = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)/.exec(text ?? '');
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function glyphInkBounds(rgba, width, height, fill, inset, minX = 0, maxX = width) {
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;
  const radius = Math.min(width, height) / 2;
  const limit = radius - inset;
  let left = width, top = height, right = -1, bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = minX; x < maxX; x++) {
      const i = (y * width + x) * 4;
      if (rgba[i + 3] < 48) continue;
      const dx = x - cx, dy = y - cy;
      if (dx * dx + dy * dy > limit * limit) continue;
      const dist = Math.abs(rgba[i] - fill[0]) + Math.abs(rgba[i + 1] - fill[1]) + Math.abs(rgba[i + 2] - fill[2]);
      if (dist < 90) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  if (bottom === -1) return null;
  const bottomEdge = Math.floor(cy + limit) - 1;
  const topEdge = Math.ceil(cy - limit) + 1;
  return {
    left, top, right, bottom,
    bottomGap: Math.max(0, bottomEdge - bottom),
    topGap: Math.max(0, top - topEdge),
    leftGap: Math.max(0, left - (Math.ceil(cx - limit) + 1)),
    rightGap: Math.max(0, (Math.floor(cx + limit) - 1) - right),
  };
}

export default {
  name: 'avatar-initial-descenders',
  entry: './avatar-initial-descenders-fixture.tsx',
  viewport: { width: 800, height: 1000 },
  real: 'BotAvatar sizes and first-letter/emoji glyph rendering with real fonts and theme colors, plus the real group surfaces (cluster, header stack, thread preview, member list, mention picker) at default and inflated UI font sizes',
  notCovered: 'Windows-native rendering (Segoe UI metrics), mobile native rendering',
  cases: {
    default: { about: 'Initial letters with descenders must not be clipped by the circular avatar container at the default UI font size' },
    'large-ui': { about: 'Inflated UI font size (uiSize 17, the Windows font-inflation scenario): descenders still must not be clipped', data: { uiSize: 17 } },
    'max-ui': { about: 'Maximum UI font size (uiSize 24): descenders still must not be clipped', data: { uiSize: 24 } },
    'tall-font': { about: 'Tall-metric CJK-first font (simulates Segoe UI fallback on Windows): descenders still must not be clipped', data: { tallFont: true } },
  },
  async check(page, ui) {
    await page.locator('[data-testid^="cell-"]').first().waitFor();
    await ui.capture('grid');
    const cells = [
      ...SIZES.flatMap((size) => NAMES.map((name) => ({ id: 'cell-' + size + '-' + name, size, kind: 'initial', descender: DESCENDERS.has(name) }))),
      ...['j', 'g', 'y', 'p', 'q', 'a', 'm'].map((glyph) => ({ id: 'cell-glyph-' + glyph, size: 'sm', kind: 'glyph', descender: GLYPH_DESCENDERS.has(glyph) })),
      ...Object.entries(SURFACE_GLYPHS).map(([name, glyph]) => ({ id: 'cell-' + name, glyph })),
    ];
    const measurements = [];
    const failures = [];
    for (const cell of cells) {
      const cellLocator = page.getByTestId(cell.id);
      if (cell.glyph) {
        const info = await cellLocator.evaluate((el, expectedGlyph) => {
          const matches = [...el.querySelectorAll('span.overflow-hidden.rounded-full > span')]
            .filter((span) => span.textContent === expectedGlyph);
          if (matches.length !== 1) return null;
          const [glyph] = matches;
          const target = glyph.parentElement;
          const rect = target.getBoundingClientRect();
          const glyphRect = glyph.getBoundingClientRect();
          const glyphStyle = getComputedStyle(glyph);
          return {
            width: rect.width, height: rect.height,
            left: rect.left, top: rect.top,
            fill: getComputedStyle(target).backgroundColor,
            glyph: glyph.textContent,
            glyphBox: {
              left: glyphRect.left - rect.left,
              top: glyphRect.top - rect.top,
              width: glyphRect.width,
              height: glyphRect.height,
            },
            fontSize: glyphStyle.fontSize,
            lineHeight: glyphStyle.lineHeight,
          };
        }, cell.glyph);
        if (!info || info.glyphBox.width <= 0 || info.width <= 0 || info.height <= 0) {
          failures.push(cell.id + ': expected one measurable avatar glyph ' + JSON.stringify(cell.glyph));
          continue;
        }
        const buffer = await page.screenshot({
          clip: { x: info.left, y: info.top, width: info.width, height: info.height },
          scale: 'device',
        });
        const png = PNG.sync.read(buffer);
        const fill = parseRgb(info.fill) ?? [0, 0, 0];
        const inset = Math.max(1.5, Math.round(png.width * 0.015));
        const dpr = png.width / info.width;
        const glyphLeft = Math.max(0, Math.floor(info.glyphBox.left * dpr));
        const glyphRight = Math.min(png.width, Math.ceil((info.glyphBox.left + info.glyphBox.width) * dpr));
        const ink = glyphInkBounds(png.data, png.width, png.height, fill, inset, glyphLeft, glyphRight);
        measurements.push({ id: cell.id, kind: 'surface', descender: true, dpr, info, ink });
        if (!(Number.parseFloat(info.fontSize) >= 10)) {
          failures.push(cell.id + ': avatar glyph is smaller than 10px (font=' + info.fontSize + ')');
        }
        if (!ink) {
          failures.push(cell.id + ': no glyph ink found for ' + JSON.stringify(cell.glyph));
          continue;
        }
        if (ink.topGap < 2) {
          failures.push(cell.id + ': glyph clipped at circle top (topGap=' + ink.topGap + 'px)');
        }
        if (ink.bottomGap < 2) {
          failures.push(cell.id + ': descender clipped at circle bottom (bottomGap=' + ink.bottomGap + 'px, circle=' + info.width + 'px, font=' + info.fontSize + ', lh=' + info.lineHeight + ')');
        }
        continue;
      }
      const info = await cellLocator.locator('span').first().evaluate((el) => {
        const inner = el.querySelector('span');
        const circle = el.getBoundingClientRect();
        const box = inner?.getBoundingClientRect();
        const style = getComputedStyle(el);
        const innerStyle = inner ? getComputedStyle(inner) : null;
        return {
          outerClass: el.className,
          outerLineHeight: style.lineHeight,
          fill: style.backgroundColor,
          circle: { width: circle.width, height: circle.height },
          glyphBox: box ? { top: box.top - circle.top, height: box.height, width: box.width } : null,
          fontSize: innerStyle?.fontSize,
          lineHeight: innerStyle?.lineHeight,
        };
      });
      const buffer = await cellLocator.locator('span').first().screenshot();
      const png = PNG.sync.read(buffer);
      const fill = parseRgb(info.fill) ?? [0, 0, 0];
      const inset = Math.max(1.5, Math.round(png.width * 0.015));
      const ink = glyphInkBounds(png.data, png.width, png.height, fill, inset);
      const dpr = png.width / info.circle.width;
      measurements.push({ id: cell.id, size: cell.size, kind: cell.kind, descender: cell.descender, dpr, info, ink });
      if (!ink) {
        failures.push(cell.id + ': no glyph ink found');
        continue;
      }
      if (cell.descender && ink.bottomGap < 2) {
        failures.push(cell.id + ': descender clipped at circle bottom (bottomGap=' + ink.bottomGap + 'px @' + dpr + 'x, fs=' + info.fontSize + ', lh=' + info.lineHeight + ')');
      }
    }
    const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../');
    const notes = path.join(repo, 'notes/investigations/feedback-join-j');
    if (existsSync(notes)) {
      writeFileSync(path.join(notes, 'measurements-' + ui.role + '-' + ui.case + '.json'), JSON.stringify({ measurements, failures }, null, 2));
    }
    assert.deepEqual(failures, [], failures.join('\n'));
  },
};
