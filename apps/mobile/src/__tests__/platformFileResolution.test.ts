import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const root = resolve(__dirname, '../..');
const PLATFORMS = ['ios', 'android'] as const;

function files(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.') || entry.name === '__tests__') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files(path, out); else out.push(relative(root, path));
  }
  return out;
}

it('never lets a generic file shadow a platform file under Metro resolution order', () => {
  const sourceExts: string[] = require(join(root, 'metro.config.js')).resolver.sourceExts;
  expect(sourceExts.length).toBeGreaterThan(0);
  const all = [...files(join(root, 'src')), ...files(join(root, 'app'))].filter((file) => !/\.test\.[^.]+$/.test(file));
  const present = new Set(all);
  const pattern = new RegExp(`^(.*?)(?:\\.(ios|android|native))?\\.(${sourceExts.map((ext) => ext.replace(/\./g, '\\.')).join('|')})$`);
  const platformFiles = new Map<string, string[]>();
  for (const file of all) {
    const match = pattern.exec(file);
    if (match?.[2]) platformFiles.set(match[1]!, [...(platformFiles.get(match[1]!) ?? []), file]);
  }
  expect(platformFiles.size).toBeGreaterThan(0);
  const shadowed: string[] = [];
  for (const [base, own] of platformFiles) {
    for (const platform of PLATFORMS) {
      const mine = own.filter((file) => file.startsWith(`${base}.${platform}.`) || file.startsWith(`${base}.native.`));
      if (!mine.length) continue;
      let hit: string | undefined;
      for (const ext of sourceExts) {
        hit = [`${base}.${platform}.${ext}`, `${base}.native.${ext}`, `${base}.${ext}`].find((candidate) => present.has(candidate));
        if (hit) break;
      }
      if (!hit || !mine.includes(hit)) shadowed.push(`${platform}: ${hit ?? '(nothing)'} hides ${mine.join(', ')}`);
    }
  }
  expect(shadowed).toEqual([]);
});
