import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('checkout Host entry points share the startup build', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const read = file => readFileSync(path.join(root, file), 'utf8');
  const scripts = JSON.parse(read('package.json')).scripts;
  assert.match(scripts['start-host'], /apps\/host\/src\/main\.ts/);
  assert.match(read('apps/host/cindy-host.service'), /pnpm start-host/);
  assert.match(read('apps/host/package.json'), /src\/main\.ts/);
  assert.match(read('scripts/dev-with-host.mjs'), /apps\/host\/src\/main\.ts/);
  assert.match(read('scripts/preview-host.mjs'), /apps\/host\/src\/main\.ts/);
  assert.match(read('apps/host/src/main.ts'), /ensureDevPosixResidentOwner\(hostRuntimeLayout\(\)\)/);
});
