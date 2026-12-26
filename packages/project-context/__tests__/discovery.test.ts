import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { discoverModules } from '../src/discovery.js';

test('pnpm discovery applies exact and wildcard exclusions without overriding explicit roots', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pctx-discovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['apps/docs', 'apps/main', 'apps/demo-one', 'packages/docs']) {
    mkdirSync(path.join(root, dir), { recursive: true });
    writeFileSync(path.join(root, dir, 'index.ts'), 'export {};');
  }
  writeFileSync(path.join(root, 'pnpm-workspace.yaml'), [
    'packages:',
    '  - apps/*',
    "  - '!apps/docs'",
    "  - '!apps/demo-*'",
    '  - packages/*',
  ].join('\n'));
  const config = loadConfig(path.join(root, 'config.yaml'));
  assert.deepEqual(discoverModules(root, config).map((m) => m.path), ['apps/main', 'packages/docs']);
  assert.deepEqual(discoverModules(root, { ...config, module_ignore: ['apps/main'] }).map((m) => m.path), ['packages/docs']);
  assert.deepEqual(discoverModules(root, { ...config, module_roots: ['apps/docs'] }).map((m) => m.path), ['apps/docs']);
});
