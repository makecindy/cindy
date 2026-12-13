import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { NAV_ICON_INPUT_BYTES, sanitizeNavIcon } from '../navIcon.js';

const fixture = (name: string) => readFileSync(new URL('./fixtures/nav-icon/' + name, import.meta.url), 'utf8');
interface Expected {
  ok: boolean; unchanged?: boolean; code?: string; reasonContains?: string; repeatInput?: number; contains?: string[]; absent?: string[]; warnings?: string[];
  expectedWarnings?: Record<string, unknown>[]; warningCodes?: string[]; messagesContain?: string[]; changesContain?: string[];
}
const cases: Record<string, Expected> = JSON.parse(fixture('expected.json'));

it.each(Object.entries(cases))('applies the shared navigation icon contract to %s', (name, expected) => {
  const input = fixture(name).repeat(expected.repeatInput ?? 1);
  const result = sanitizeNavIcon(input, name);
  expect(result.ok).toBe(expected.ok);
  if (!result.ok) {
    expect(result.code).toBe(expected.code);
    if (expected.reasonContains) expect(result.reason).toContain(expected.reasonContains);
    return;
  }
  if (expected.unchanged) {
    expect(result.svg).toBe(input);
    expect(result.changes).toEqual([]);
  }
  for (const text of expected.contains ?? []) expect(result.svg).toContain(text);
  for (const text of expected.absent ?? []) expect(result.svg).not.toContain(text);
  if (expected.warnings) expect(result.warnings).toEqual(expected.warnings);
  for (const change of expected.changesContain ?? []) expect(result.changes).toContain(change);
  for (const warning of expected.expectedWarnings ?? []) expect(result.warnings).toContainEqual(expect.objectContaining({ ...warning, file: name }));
  if (expected.warningCodes) expect(result.warnings.map(w => w.code)).toEqual(expected.warningCodes);
  for (const text of expected.messagesContain ?? []) expect(result.warnings.map(w => w.message).join('\n')).toContain(text);
  for (const warning of result.warnings) {
    expect(warning.message).toContain(name);
    if (warning.code === 'NAV_ICON_LOW_CONTRAST') expect(warning.ratio).toBeLessThan(3);
  }
  expect(sanitizeNavIcon(result.svg, name)).toMatchObject({ ok: true, svg: result.svg, changes: [] });
});

it.each([
  ['duplicate attribute', '<rect width="24" width="12" height="24"/>'],
  ['mismatched end tag', '<g></path>'],
])('rejects a near-limit SVG with a %s within the unit test budget', (_case, malformed) => {
  const open = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">';
  const close = '</svg>';
  const shape = '<rect width="24" height="24" fill="#3b82f6"/>';
  const shapeCount = Math.floor((NAV_ICON_INPUT_BYTES - Buffer.byteLength(open + malformed + close)) / shape.length);
  const input = open + shape.repeat(shapeCount) + malformed + close;

  const started = performance.now();
  const result = sanitizeNavIcon(input);
  const elapsed = performance.now() - started;

  expect(result).toMatchObject({ ok: false, code: 'NAV_ICON_MALFORMED' });
  expect(elapsed).toBeLessThan(5_000);
});
