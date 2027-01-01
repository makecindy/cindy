import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { traceMainSources } from '../../apps/desktop/scripts/main-source-reach.mjs';

const ts = createRequire(new URL('../../apps/desktop/package.json', import.meta.url))('typescript');

function trace(t, files, roots) {
  const desktop = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-main-reach-')));
  t.after(() => fs.rmSync(desktop, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(desktop, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  const { mainFiles, entries } = traceMainSources({
    ts,
    desktop,
    rootFiles: roots.map((name) => path.join(desktop, name)),
    options: { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler },
  });
  const relative = (file) => path.relative(desktop, file).split(path.sep).join('/');
  return {
    mainFiles,
    entries: entries.map(({ importer, target, mainFiles: count }) => [relative(importer), relative(target), count]),
  };
}

test('counts main sources reached through inline type imports, shared modules and cycles', (t) => {
  const result = trace(
    t,
    {
      'src/renderer/env.d.ts': "type Usage = import('../main/usage').Usage;",
      'src/renderer/view.ts': "import { label } from '../shared/label.js'; export { label };",
      'src/shared/label.ts': "import type { Name } from '../main/name'; export const label: Name = 'x';",
      'src/main/usage.ts': "import './db'; export interface Usage { total: number }",
      'src/main/db.ts': "import './usage'; export const db = 1;",
      'src/main/name.ts': 'export type Name = string;',
      'src/main/unreached.ts': 'export const unreached = 1;',
    },
    ['src/renderer/env.d.ts', 'src/renderer/view.ts'],
  );
  assert.equal(result.mainFiles, 3);
  assert.deepEqual(result.entries, [
    ['src/renderer/env.d.ts', 'src/main/usage.ts', 2],
    ['src/shared/label.ts', 'src/main/name.ts', 1],
  ]);
});

test('follows every way a source file can pull in another one', (t) => {
  for (const source of [
    "import '../main/heavy';",
    "import type { Heavy } from '../main/heavy';",
    "import heavy = require('../main/heavy');",
    "export * from '../main/heavy';",
    "export { heavy } from '../main/heavy';",
    "export type { Heavy } from '../main/heavy';",
    "export * as heavy from '../main/heavy';",
    "export type * as Heavy from '../main/heavy';",
    "export * /* API */ as heavy from '../main/heavy';",
    "export type Loaded = typeof import('../main/heavy');",
    "const text = <p>don't</p>; export const loaded = import('../main/heavy');",
    'export const loaded = import(`../main/heavy`);',
    '/// <reference path="../main/heavy.ts" />',
  ]) {
    const result = trace(
      t,
      {
        'src/shared/entry.tsx': source,
        'src/main/heavy.ts': 'export type Heavy = number; export const heavy: Heavy = 1;',
      },
      ['src/shared/entry.tsx'],
    );
    assert.equal(result.mainFiles, 1, source);
  }
});

test('ignores text that only looks like an import', (t) => {
  const result = trace(
    t,
    {
      'src/renderer/view.tsx':
        "export const view = <div>import('../main/heavy')</div>; export const text = \"import '../main/heavy'\"; // import '../main/heavy'",
      'src/main/heavy.ts': 'export const heavy = 1;',
    },
    ['src/renderer/view.tsx'],
  );
  assert.deepEqual(result, { mainFiles: 0, entries: [] });
});

test('ignores main-like names outside src/main and unresolved imports', (t) => {
  const result = trace(
    t,
    {
      'src/renderer/view.ts': "import '../mainframe/a'; import './main/b'; import 'missing-package'; import './missing';",
      'src/mainframe/a.ts': 'export const a = 1;',
      'src/renderer/main/b.ts': 'export const b = 1;',
    },
    ['src/renderer/view.ts'],
  );
  assert.deepEqual(result, { mainFiles: 0, entries: [] });
});
