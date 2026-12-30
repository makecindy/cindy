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
    pendingAttachmentPaths: (runtime) => pendingByRuntime.get(runtime) ?? new Set(),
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
    pendingAttachmentPaths: () => pending,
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

test('staging namespaces separate identical owners in different profiles', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'cindy-mail-picker-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const picker = createPluginCardMailPickerCore({
    admission: {} as never,
    lease: () => null,
    plugins: () => null,
    pluginBaseUrl: () => 'http://localhost',
    tempDir: () => base,
  });
  const runtimeA = { current: () => true, mailAttachmentOwnerKey: 'owner-a', mailAttachmentProfileKey: 'profile-a' } as never;
  const runtimeB = { current: () => true, mailAttachmentOwnerKey: 'owner-a', mailAttachmentProfileKey: 'profile-b' } as never;
  const fileA = await picker.stage('session-1', Buffer.from('a'), '.txt', runtimeA);
  const fileB = await picker.stage('session-1', Buffer.from('b'), '.txt', runtimeB);
  const relA = path.relative(base, fileA).split(path.sep);
  const relB = path.relative(base, fileB).split(path.sep);
  assert.deepEqual(relA.slice(1, 3), ['owner-a', 'profile-a']);
  assert.deepEqual(relB.slice(1, 3), ['owner-a', 'profile-b']);
  picker.dispose();
});

test('disposal scans pending references once per runtime for all staged files', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'cindy-mail-picker-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const runtime = { current: () => true } as never;
  const pending = new Set<string>();
  let scans = 0;
  const picker = createPluginCardMailPickerCore({
    admission: {} as never,
    lease: () => null,
    plugins: () => runtime as never,
    pluginBaseUrl: () => 'http://localhost',
    tempDir: () => base,
    pendingAttachmentPaths: () => {
      scans += 1;
      return pending;
    },
  });
  const kept = await picker.stage('session-1', Buffer.from('a'), '.txt', runtime);
  await picker.stage('session-1', Buffer.from('b'), '.txt', runtime);
  await picker.stage('session-1', Buffer.from('c'), '.txt', runtime);
  pending.add(kept.toUpperCase());
  picker.dispose();
  assert.equal(scans, 1);
  assert.equal(await readFile(kept, 'utf8'), 'a');
});

test('failed pending-reference scans keep staged snapshots fail-closed', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'cindy-mail-picker-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const runtime = { current: () => true } as never;
  const picker = createPluginCardMailPickerCore({
    admission: {} as never,
    lease: () => null,
    plugins: () => runtime as never,
    pluginBaseUrl: () => 'http://localhost',
    tempDir: () => base,
    pendingAttachmentPaths: () => null,
  });
  const kept = await picker.stage('session-1', Buffer.from('a'), '.txt', runtime);
  picker.dispose();
  assert.equal(await readFile(kept, 'utf8'), 'a');
});
