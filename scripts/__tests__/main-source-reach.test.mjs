import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { listMainSources, traceMainSources } from '../../apps/desktop/scripts/main-source-reach.mjs';

const ts = createRequire(new URL('../../apps/desktop/package.json', import.meta.url))('typescript');
const OPTIONS = { module: 'ESNext', moduleResolution: 'Bundler', jsx: 'preserve', types: [] };

function project(t, files) {
  const desktop = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-main-reach-')));
  t.after(() => fs.rmSync(desktop, { recursive: true, force: true }));
  const config = { compilerOptions: OPTIONS, include: ['src/renderer/**/*', 'src/shared/**/*'] };
  for (const [name, source] of Object.entries({ 'tsconfig.json': JSON.stringify(config), ...files })) {
    const file = path.join(desktop, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  return desktop;
}

function trace(desktop) {
  const { fileNames, options } = ts.getParsedCommandLineOfConfigFile(path.join(desktop, 'tsconfig.json'), {}, ts.sys);
  const relative = (file) => path.relative(desktop, file).split(path.sep).join('/');
  return traceMainSources({ ts, desktop, rootFiles: fileNames, options }).map(({ importer, target, mainFiles }) => [
    relative(importer),
    relative(target),
    mainFiles,
  ]);
}

test('counts main sources from the compiler file list and names the importers', async (t) => {
  const desktop = project(t, {
    'src/renderer/env.d.ts': "type Usage = import('../main/usage').Usage;",
    'src/renderer/view.ts': "import { label } from '../shared/label.js'; export { label };",
    'src/shared/label.ts': "import type { Name } from '../main/name'; export const label: Name = 'x';",
    'src/main/usage.ts': "import './db'; export interface Usage { total: number }",
    'src/main/db.ts': "import './usage'; export const db = 1;",
    'src/main/name.ts': 'export type Name = string;',
    'src/main/unreached.ts': 'export const unreached = 1;',
  });
  assert.deepEqual((await listMainSources({ desktop, tsconfig: 'tsconfig.json' })).sort(), [
    'src/main/db.ts',
    'src/main/name.ts',
    'src/main/usage.ts',
  ]);
  assert.deepEqual(trace(desktop), [
    ['src/renderer/env.d.ts', 'src/main/usage.ts', 2],
    ['src/shared/label.ts', 'src/main/name.ts', 1],
  ]);
});

test('follows every way a source file can pull in another one', async (t) => {
  const sources = [
    "import '../main/heavy0';",
    "import type { Heavy } from '../main/heavy1';",
    "import heavy = require('../main/heavy2');",
    "export * from '../main/heavy3';",
    "export { heavy } from '../main/heavy4';",
    "export type { Heavy } from '../main/heavy5';",
    "export * as heavy from '../main/heavy6';",
    "export type * as Heavy from '../main/heavy7';",
    "export * /* API */ as heavy from '../main/heavy8';",
    "export type Loaded = typeof import('../main/heavy9');",
    "const text = <p>don't</p>; export const loaded = import('../main/heavy10');",
    'export const loaded = import(`../main/heavy11`);',
    '/// <reference path="../main/heavy12.ts" />',
    '/// <reference path="../main/heavy13" />',
  ];
  const files = {};
  for (const [index, source] of sources.entries()) files[`src/shared/entry${index}.tsx`] = source;
  for (let index = 0; index < sources.length; index += 1) {
    files[`src/main/heavy${index}.ts`] = 'export type Heavy = number; export const heavy: Heavy = 1;';
  }
  const desktop = project(t, files);
  const listed = new Set(await listMainSources({ desktop, tsconfig: 'tsconfig.json' }));
  const traced = new Set(trace(desktop).map(([, target]) => target));
  for (const [index, source] of sources.entries()) {
    assert.ok(listed.has(`src/main/heavy${index}.ts`), `listed: ${source}`);
    assert.ok(traced.has(`src/main/heavy${index}.ts`), `traced: ${source}`);
  }
});

test('ignores text that only looks like an import and main-like names outside src/main', async (t) => {
  const desktop = project(t, {
    'src/renderer/view.tsx':
      "export const view = <div>import('../main/heavy')</div>; export const text = \"import '../main/heavy'\"; // import '../main/heavy'",
    'src/renderer/names.ts': "import '../mainframe/a'; import './main/b'; import 'missing-package'; import './missing';",
    'src/main/heavy.ts': 'export const heavy = 1;',
    'src/mainframe/a.ts': 'export const a = 1;',
    'src/renderer/main/b.ts': 'export const b = 1;',
  });
  assert.deepEqual(await listMainSources({ desktop, tsconfig: 'tsconfig.json' }), []);
  assert.deepEqual(trace(desktop), []);
});

test('refuses to pass when the compiler cannot list files', async (t) => {
  const desktop = project(t, { 'src/renderer/view.ts': 'export {};' });
  await assert.rejects(listMainSources({ desktop, tsconfig: 'missing.json' }), /missing\.json/);
});
