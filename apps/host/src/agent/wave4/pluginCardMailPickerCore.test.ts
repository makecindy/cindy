import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createPluginCardMailPickerCore } from './pluginCardMailPickerCore.js';

test('runtime disposal keeps pending snapshots and reclaims unreferenced ones', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'cindy-mail-picker-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const runtimeA = { current: () => true } as never;
  const runtimeB = { current: () => true } as never;
  const pendingByRuntime = new Map<unknown, Set<string>>([[runtimeA, new Set()], [runtimeB, new Set()]]);
  let currentRuntime: unknown = runtimeA;
  const picker = createPluginCardMailPickerCore({
    admission: {} as never,
    lease: () => null,
    plugins: () => currentRuntime as never,
    pluginBaseUrl: () => 'http://localhost',
    tempDir: () => base,
    hasPendingAttachmentPath: (runtime, file) => pendingByRuntime.get(runtime)?.has(file) === true,
  });
  const kept = await picker.stage('session-1', Buffer.from('kept'), '.txt', runtimeA);
  const orphan = await picker.stage('session-1', Buffer.from('orphan'), '.txt', runtimeA);
  pendingByRuntime.get(runtimeA)!.add(kept);
  picker.disposeForRuntime(runtimeA);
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
  currentRuntime = runtimeB;
  picker.disposeForRuntime(runtimeB);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(await readFile(kept, 'utf8'), 'kept');
  pendingByRuntime.get(runtimeA)!.delete(kept);
  picker.disposeForRuntime(runtimeB);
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
  picker.dispose();
});

test('global disposal keeps pending snapshots and removes unreferenced ones', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'cindy-mail-picker-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const runtime = { current: () => true } as never;
  const pending = new Set<string>();
  const picker = createPluginCardMailPickerCore({
    admission: {} as never,
    lease: () => null,
    plugins: () => runtime as never,
    pluginBaseUrl: () => 'http://localhost',
    tempDir: () => base,
    hasPendingAttachmentPath: (_runtime, file) => pending.has(file),
  });
  const kept = await picker.stage('session-1', Buffer.from('kept'), '.txt', runtime);
  const orphan = await picker.stage('session-1', Buffer.from('orphan'), '.txt', runtime);
  pending.add(kept);
  picker.dispose();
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
});
