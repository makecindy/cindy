import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { sanitizeNavIcon } from '../navIcon.js';

const fixture = (name: string) => readFileSync(new URL('./fixtures/nav-icon/' + name, import.meta.url), 'utf8');
interface Expected {
  ok: boolean; code?: string; contains?: string[]; absent?: string[]; warnings?: string[]; warningIncludes?: string[];
}
const cases: Record<string, Expected> = JSON.parse(fixture('expected.json'));

it.each(Object.entries(cases))('applies the shared navigation icon contract to %s', (name, expected) => {
  const result = sanitizeNavIcon(fixture(name), name);
  expect(result.ok).toBe(expected.ok);
  if (!result.ok) { expect(result.code).toBe(expected.code); return; }
  for (const text of expected.contains ?? []) expect(result.svg).toContain(text);
  for (const text of expected.absent ?? []) expect(result.svg).not.toContain(text);
  if (expected.warnings) expect(result.warnings).toEqual(expected.warnings);
  for (const text of expected.warningIncludes ?? []) expect(result.warnings.some(w => w.includes(name) && w.includes(text))).toBe(true);
  expect(sanitizeNavIcon(result.svg, name)).toMatchObject({ ok: true, svg: result.svg, changes: [] });
});
