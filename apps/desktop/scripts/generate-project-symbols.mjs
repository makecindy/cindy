#!/usr/bin/env node
/**
 * generate-project-symbols.mjs — write the drawings of the project symbols
 * (PROJECT_SYMBOLS in packages/maker-shared/src/projectIcons.ts) into
 * packages/maker-shared/src/projectSymbolNodes.generated.ts.
 *
 * Desktop and Mobile render these shared drawings with their own Lucide
 * runtime, so adding a symbol is one line in PROJECT_SYMBOLS plus this
 * command; neither app keeps its own list.
 *
 * Cindy's own marks (CUSTOM_SYMBOLS) come from the brand geometry in
 * packages/model-providers/src/cindyMark.ts instead of Lucide. They are filled
 * shapes, and an accent may be kept for the default color only.
 *
 * Usage (from the repository root): pnpm generate:project-symbols [--check]
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(desktopDir, '../..');
const SOURCE = 'packages/maker-shared/src/projectIcons.ts';
const OUTPUT = 'packages/maker-shared/src/projectSymbolNodes.generated.ts';
const BRAND_SOURCE = 'packages/model-providers/src/cindyMark.ts';

const lf = (text) => text.replace(/\r\n/g, '\n');

/** The string constants of the brand geometry module, by name. */
function brandGeometry(root) {
  const source = lf(fs.readFileSync(path.join(root, BRAND_SOURCE), 'utf8'));
  const values = Object.fromEntries(
    [...source.matchAll(/export const ([A-Z_]+) =\s*"([^"]+)";/g)].map((match) => [match[1], match[2]]),
  );
  return (name) => {
    if (!values[name]) throw new Error(`${BRAND_SOURCE}: ${name} not found`);
    return values[name];
  };
}

/**
 * Symbols drawn from Cindy's brand geometry. `node` is a filled shape in the
 * symbol's color; `defaultAccent` is drawn over it only with the default color.
 * CindyMark cuts its earring out of the silhouette, so a colored symbol keeps a
 * visible earring, and the default color fills it with the brand red as the
 * application's CindyMark does.
 */
const CUSTOM_SYMBOLS = {
  CindyMark: (brand) => ({
    node: [
      [
        'path',
        {
          d: `${brand('CINDY_MARK_PATH')} ${brand('CINDY_MARK_EARRING_PATH')}`,
          fillRule: 'evenodd',
          stroke: 'none',
          transform: brand('CINDY_MARK_TRANSFORM'),
          key: 'cindy-mark',
        },
      ],
    ],
    defaultAccent: [
      [
        'path',
        {
          d: brand('CINDY_MARK_EARRING_PATH'),
          fill: brand('CINDY_MARK_EARRING_COLOR'),
          stroke: 'none',
          transform: brand('CINDY_MARK_TRANSFORM'),
          key: 'cindy-mark-earring',
        },
      ],
    ],
  }),
  BrandArrow: (brand) => ({
    node: [['path', { d: brand('BRAND_ARROW_PATH'), stroke: 'none', key: 'brand-arrow' }]],
  }),
};

function symbolNames(root) {
  const source = lf(fs.readFileSync(path.join(root, SOURCE), 'utf8'));
  const start = source.indexOf('export const PROJECT_SYMBOLS = [');
  const end = source.indexOf('] as const;', start);
  if (start < 0 || end < 0) throw new Error(`${SOURCE}: PROJECT_SYMBOLS not found`);
  const names = [...source.slice(start, end).matchAll(/\{\s*name:\s*"([A-Za-z0-9]+)"/g)].map((match) => match[1]);
  if (names.length === 0) throw new Error(`${SOURCE}: PROJECT_SYMBOLS is empty`);
  return names;
}

/** Lucide's file name for a component name: Gamepad2 -> gamepad-2. */
const kebab = (name) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Za-z])([0-9])/g, '$1-$2')
    .toLowerCase();

/** The generated module, from the Lucide version Desktop is built with. */
export function projectSymbolSource(root = repoRoot) {
  const lucideDir = path.dirname(
    createRequire(path.join(desktopDir, 'package.json')).resolve('lucide-react/package.json'),
  );
  const { version } = JSON.parse(fs.readFileSync(path.join(lucideDir, 'package.json'), 'utf8'));
  const brand = brandGeometry(root);
  const names = symbolNames(root);
  const custom = names.filter((name) => Object.hasOwn(CUSTOM_SYMBOLS, name)).map((name) => [name, CUSTOM_SYMBOLS[name](brand)]);
  const rows = names.map((name) => {
    const drawing = custom.find(([customName]) => customName === name)?.[1];
    if (drawing) return `  ${name}: ${JSON.stringify(drawing.node)},`;
    const file = path.join(lucideDir, 'dist/esm/icons', `${kebab(name)}.js`);
    if (!fs.existsSync(file)) throw new Error(`${SOURCE}: Lucide ${version} has no icon named ${name}`);
    const module = fs.readFileSync(file, 'utf8');
    const match = module.match(/createLucideIcon\("[^"]+",\s*(\[[\s\S]*\])\s*\);/);
    if (!match) throw new Error(`Cannot read the drawing of ${name} from ${file}`);
    // The icon module holds a plain array literal of [tag, attributes] pairs.
    const node = new Function(`return ${match[1]};`)();
    return `  ${name}: ${JSON.stringify(node)},`;
  });
  const filled = custom.map(([name]) => JSON.stringify(name)).join(', ');
  const accents = custom
    .filter(([, drawing]) => drawing.defaultAccent)
    .map(([name, drawing]) => `  ${name}: ${JSON.stringify(drawing.defaultAccent)},`);
  return (
    '// Generated by `pnpm generate:project-symbols` from PROJECT_SYMBOLS in projectIcons.ts\n' +
    `// (Lucide ${version}, ISC License; Cindy marks from ${BRAND_SOURCE}).\n` +
    '// Do not edit: change the list and run the command again.\n\n' +
    `export const PROJECT_SYMBOL_NODES = {\n${rows.join('\n')}\n} as const;\n\n` +
    `export const PROJECT_FILLED_SYMBOL_NAMES = [${filled}] as const;\n\n` +
    `export const PROJECT_SYMBOL_DEFAULT_ACCENT_NODES = {\n${accents.join('\n')}\n} as const;\n`
  );
}

export function checkProjectSymbols(root = repoRoot) {
  const file = path.join(root, OUTPUT);
  const current = fs.existsSync(file) ? lf(fs.readFileSync(file, 'utf8')) : null;
  return current === projectSymbolSource(root) ? [] : [`${OUTPUT} is out of date`];
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.includes('--check')) {
    const problems = checkProjectSymbols();
    if (problems.length > 0) {
      console.error(`[generate-project-symbols] run \`pnpm generate:project-symbols\`:\n${problems.map((line) => `  - ${line}`).join('\n')}`);
      process.exit(1);
    }
    console.log('[generate-project-symbols] up to date');
  } else {
    fs.writeFileSync(path.join(repoRoot, OUTPUT), projectSymbolSource());
    console.log(`[generate-project-symbols] wrote ${OUTPUT}`);
  }
}
