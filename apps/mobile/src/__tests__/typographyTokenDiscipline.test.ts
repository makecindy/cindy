import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fontWeight, lineHeight, textStyles, typeScale } from '@/theme/tokens';

const ROOT = process.cwd();
const SCAN_DIRS = ['src', 'app'];
const EXEMPT = [
  /__tests__/,
  /\.test\./,
  /src\/theme\/tokens\.ts$/,
  /^app\/listperf\.tsx$/,
  /^src\/debug\//,
  /^src\/auth\/loginSkinLayout\.ts$/,
  /richContentAssets\.generated\.ts$/,
  /^src\/session\/documentPreviewAssets\.generated\.ts$/,
];
const APP_TEXT_WRAPPER = /src\/components\/AppText\.tsx$/;

function collectFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(name)) {
        const rel = relative(ROOT, p).split(sep).join('/');
        if (!EXEMPT.some((re) => re.test(rel))) files.push(rel);
      }
    }
  };
  SCAN_DIRS.forEach((d) => walk(join(ROOT, d)));
  return files;
}

const files = collectFiles();

describe('typography token discipline', () => {
  it('forbids literal fontSize / lineHeight / fontWeight in styles', () => {
    const violations: string[] = [];
    for (const rel of files) {
      const src = readFileSync(join(ROOT, rel), 'utf8');
      src.split('\n').forEach((line, i) => {
        if (/fontSize:\s*\d/.test(line))
          violations.push(`${rel}:${i + 1} literal fontSize -> use typeScale`);
        if (/lineHeight:\s*\d/.test(line))
          violations.push(
            `${rel}:${i + 1} literal lineHeight -> use lineHeight token`,
          );
        if (/fontSize=\{\d/.test(line))
          violations.push(
            `${rel}:${i + 1} literal fontSize JSX prop -> use typeScale`,
          );
        if (/lineHeight=\{\d/.test(line))
          violations.push(
            `${rel}:${i + 1} literal lineHeight JSX prop -> use lineHeight token`,
          );
        if (/fontWeight:\s*(['"]|\d)/.test(line))
          violations.push(
            `${rel}:${i + 1} literal fontWeight -> use fontWeight token`,
          );
        if (/letterSpacing:\s*0[,\s}]/.test(line))
          violations.push(
            `${rel}:${i + 1} letterSpacing: 0 is a no-op, remove it`,
          );
      });
    }
    expect(violations).toEqual([]);
  });

  it('forbids importing Text / TextInput values directly from react-native (use @/components/AppText)', () => {
    const violations: string[] = [];
    for (const rel of files) {
      if (APP_TEXT_WRAPPER.test(rel)) continue;
      const src = readFileSync(join(ROOT, rel), 'utf8');
      for (const m of src.matchAll(
        /import\s*\{([^}]*)\}\s*from\s*['"]react-native['"]/gs,
      )) {
        const names = m[1]
          .split(',')
          .map((n) => n.trim())
          .filter((n) => n && !n.startsWith('type '));
        for (const n of names) {
          const base = n.split(/\s+as\s+/)[0].trim();
          if (base === 'Text' || base === 'TextInput') {
            violations.push(
              `${rel}: imports ${base} from react-native, use @/components/AppText`,
            );
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('defaults all AppText TextInput carets and selections to the Cindy input caret token', () => {
    const source = readFileSync(
      join(ROOT, 'src/components/AppText.tsx'),
      'utf8',
    );

    expect(source).toContain(
      "import { useTheme } from '@/theme/ThemeProvider';",
    );
    expect(source).toContain('const { colors } = useTheme();');
    expect(source).toContain('cursorColor={colors.inputCaret}');
    expect(source).toContain('selectionColor={colors.inputCaret}');
  });

  it('forbids red literal cursor / selection colors in mobile inputs', () => {
    const redCaretLiteral =
      /(?:cursorColor|selectionColor)=\{?['"](?:#DF0C27|#A61629|#D91F37|#f43d3f)['"]\}?/i;
    const violations: string[] = [];

    for (const rel of files) {
      const src = readFileSync(join(ROOT, rel), 'utf8');
      src.split('\n').forEach((line, i) => {
        if (redCaretLiteral.test(line)) {
          violations.push(
            `${rel}:${i + 1} red cursor / selection literal -> use colors.inputCaret (#417CDD)`,
          );
        }
      });
    }

    expect(violations).toEqual([]);
  });

  it('pairs every text style that sets a fontSize token with a lineHeight (2026-09-27)', () => {
    const LOGIN_CANVAS = [/^app\/\(auth\)\/login\.tsx$/, /^src\/components\/LoginSkinControls\.tsx$/];
    const violations: string[] = [];
    for (const rel of files) {
      if (!rel.endsWith('.tsx') || LOGIN_CANVAS.some((re) => re.test(rel))) continue;
      const source = readFileSync(join(ROOT, rel), 'utf8');
      const inputKeys = new Set<string>();
      for (const tag of source.matchAll(/<TextInput\b[\s\S]*?\/>/g)) {
        for (const key of tag[0].matchAll(/styles\.(\w+)/g)) inputKeys.add(key[1]);
      }
      for (const block of source.matchAll(/(?:const\s+)?(\w+)(?::|\s*=)\s*\{([^{}]*)\}/g)) {
        const [, key, body] = block;
        if (!/fontSize:\s*typeScale\.\w+/.test(body) || /textStyles\./.test(body)) continue;
        if (/\blineHeight\s*:/.test(body)) continue;
        if (inputKeys.has(key) || /input|Input|editor|Editor/.test(key)) continue;
        violations.push(`${rel}: ${key} sets fontSize without lineHeight`);
      }
      for (const inline of source.matchAll(/<(\w+)\b[^<>]*?style=\{\{([^{}]*)\}\}/g)) {
        const [, tag, body] = inline;
        if (tag === 'TextInput' || !/fontSize:\s*typeScale\.\w+/.test(body)) continue;
        if (!/\blineHeight\s*:/.test(body)) violations.push(`${rel}: inline <${tag}> style sets fontSize without lineHeight`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('keeps lighter text colors on lighter weights (2026-09-26 role rules)', () => {
    const GROUP_LABEL = /eyebrow|Eyebrow|section(Title|Label)|Section(Title|Label)|group(Title|Label)|Group(Title|Label)|^heading$|^kind$|Kind$|OutlineLabel|^headerTitle$|peopleTitle/;
    const BADGE = /badge|Badge|monogram|Monogram/;
    const LOGIN_CANVAS = [/^app\/\(auth\)\/login\.tsx$/, /^src\/components\/LoginSkinControls\.tsx$/];
    const violations: string[] = [];
    for (const rel of files) {
      if (!rel.endsWith('.tsx') || LOGIN_CANVAS.some((re) => re.test(rel))) continue;
      const source = readFileSync(join(ROOT, rel), 'utf8');
      for (const block of source.matchAll(/(?:const\s+)?(\w+)(?::|\s*=)\s*\{([^{}]*)\}/g)) {
        const [, key, body] = block;
        const color = body.match(/\bcolor:\s*(?:colors|c)\.(\w+)/)?.[1];
        const weight = body.match(/fontWeight\.(\w+)/)?.[1];
        if (!color || !weight) continue;
        if (color === 'textTertiary' && weight !== 'regular' && !(weight === 'semibold' && GROUP_LABEL.test(key))) {
          violations.push(`${rel}: ${key} pairs textTertiary with ${weight}`);
        }
        if (color === 'textSecondary' && (weight === 'semibold' || weight === 'bold') && !(weight === 'semibold' && BADGE.test(key))) {
          violations.push(`${rel}: ${key} pairs textSecondary with ${weight}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('keeps textStyles presets composed from the typeScale / lineHeight ladders', () => {
    const sizes = new Set<number>(Object.values(typeScale));
    const heights = new Set<number>(Object.values(lineHeight));
    for (const [name, preset] of Object.entries(textStyles)) {
      expect(
        sizes.has(preset.fontSize),
        `textStyles.${name}.fontSize 必须来自 typeScale`,
      ).toBe(true);
      expect(
        heights.has(preset.lineHeight),
        `textStyles.${name}.lineHeight 必须来自 lineHeight 表`,
      ).toBe(true);
      expect(
        preset.lineHeight,
        `textStyles.${name} 行高必须大于字号`,
      ).toBeGreaterThan(preset.fontSize);
    }
  });

  it('keeps the fontWeight ladder restrained (4 tiers, bold reserved)', () => {
    expect(Object.keys(fontWeight)).toEqual([
      'regular',
      'medium',
      'semibold',
      'bold',
    ]);
  });
});
