import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createPluginCardMailPickerCore } from './pluginCardMailPickerCore.js';

test('runtime disposal keeps pending snapshots and reclaims unreferenced ones', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'cindy-mail-picker-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const runtime = { current: () => true } as never;
  const pending = new Set<string>();
  const picker = createPluginCardMailPickerCore({
    admission: {} as never,
    lease: () => null,
    plugins: () => runtime,
    pluginBaseUrl: () => 'http://localhost',
    tempDir: () => base,
    hasPendingAttachmentPath: (_runtime, file) => pending.has(file),
  });
  const kept = await picker.stage('session-1', Buffer.from('kept'), '.txt');
  const orphan = await picker.stage('session-1', Buffer.from('orphan'), '.txt');
  pending.add(kept);
  picker.disposeForRuntime(runtime);
  let orphanExists = true;
  for (let i = 0; i < 50; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      await readFile(orphan);
    } catch {
      orphanExists = false;
      break;
    }
  }
  assert.equal(orphanExists, false);
  assert.equal(await readFile(kept, 'utf8'), 'kept');
  picker.dispose();
  let keptExists = true;
  for (let i = 0; i < 50; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      await readFile(kept);
    } catch {
      keptExists = false;
      break;
    }
  }
  assert.equal(keptExists, false);
});
