import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import { describe, expect, it } from 'vitest';
import tailwindConfig from '../../../tailwind.config';

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function contentStrings(): string[] {
  const raw = Array.isArray(tailwindConfig.content)
    ? tailwindConfig.content
    : tailwindConfig.content.files;
  return raw.filter((item): item is string => typeof item === 'string');
}

function resolveContentGlobs(baseDir: string, entries: string[]): string[] {
  return entries.map(entry => {
    const negated = entry.startsWith('!');
    const raw = negated ? entry.slice(1) : entry;
    const normalized = path.resolve(baseDir, raw).replace(/\\/g, '/');
    return negated ? `!${normalized}` : normalized;
  });
}

describe('Tailwind renderer content scope', () => {
  it('scans production renderer sources while excluding test directories and test files', () => {
    const content = contentStrings();
    expect(content).toContain('./src/renderer/**/*.{ts,tsx,html}');
    expect(content).toContain('!./src/renderer/**/__tests__/**');
    expect(content).toContain('!./src/renderer/**/*.{test,spec}.{ts,tsx}');
  });

  it('excludes __tests__, .test and .spec files while keeping production .ts, .tsx and .html classes', async () => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-tailwind-scope-')));
    try {
      const files: Array<[string, string]> = [
        ['src/renderer/index.html', '<div class="text-[#123456]"></div>'],
        ['src/renderer/components/ProdView.tsx', 'export const cls = "bg-[#234567] text-[var(--md-h1-fg)]";'],
        ['src/renderer/lib/prodStyle.ts', 'export const tone = "border-[#345678]";'],
        ['src/renderer/__tests__/sample.test.ts', 'export const bad = `text-[var(${token})] text-[#aa0001]`;'],
        ['src/renderer/__tests__/helper.tsx', 'export const helper = "text-[#aa0002]";'],
        ['src/renderer/components/coLocated.test.tsx', 'export const bad = `text-[var(${other})] text-[#aa0003]`;'],
        ['src/renderer/lib/coLocated.spec.ts', 'export const bad = "text-[#aa0004]";'],
      ];
      for (const [relative, body] of files) {
        const target = path.join(root, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, body);
      }
      const result = await postcss([
        tailwindcss({
          ...tailwindConfig,
          content: resolveContentGlobs(root, contentStrings()),
        }),
      ]).process('@tailwind utilities;\n', {
        from: path.join(root, 'src/renderer/styles/globals.css'),
      });
      expect(() => postcss.parse(result.css)).not.toThrow();
      expect(result.css).toContain('#123456');
      expect(result.css).toContain('#234567');
      expect(result.css).toContain('var(--md-h1-fg)');
      expect(result.css).toContain('#345678');
      expect(result.css).not.toMatch(/\$\{[^}]+\}/);
      expect(result.css).not.toContain('#aa0001');
      expect(result.css).not.toContain('#aa0002');
      expect(result.css).not.toContain('#aa0003');
      expect(result.css).not.toContain('#aa0004');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('compiles real production renderer utilities without leaking template interpolations from test files', async () => {
    const result = await postcss([
      tailwindcss({
        ...tailwindConfig,
        content: resolveContentGlobs(desktopDir, contentStrings()),
      }),
    ]).process('@tailwind base;\n@tailwind components;\n@tailwind utilities;\n', {
      from: path.join(desktopDir, 'src/renderer/styles/globals.css'),
    });

    expect(() => postcss.parse(result.css)).not.toThrow();
    expect(result.css).not.toMatch(/\$\{[^}]+\}/);
    expect(result.css).toContain('color: var(--md-h1-fg)');
    expect(result.css).toContain('color: var(--md-strong-fg)');
    expect(result.css).toContain('font-weight: 700');
  }, 30_000);
});
