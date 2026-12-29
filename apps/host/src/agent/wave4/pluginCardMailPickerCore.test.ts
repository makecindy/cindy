import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createPluginCardMailPickerCore } from './pluginCardMailPickerCore.js';

test('staged mail attachments survive plugin runtime disposal', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'cindy-mail-picker-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const runtime = { current: () => true } as never;
  const picker = createPluginCardMailPickerCore({
    admission: {} as never,
    lease: () => null,
    plugins: () => runtime,
    pluginBaseUrl: () => 'http://localhost',
    tempDir: () => base,
  });
  const file = await picker.stage('session-1', Buffer.from('bytes'), '.txt');
  picker.disposeForRuntime(runtime);
  let removed = false;
  for (let i = 0; i < 50; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      await readFile(file);
    } catch {
      removed = true;
      break;
    }
  }
  assert.equal(removed, false);
  assert.equal(await readFile(file, 'utf8'), 'bytes');
  picker.dispose();
});
