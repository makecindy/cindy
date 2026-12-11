import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';

import { withCrossProcessLock } from '../../desktop/src/main/device-link/crossProcessLock.ts';
import { createOverrideSettingsFile } from '../../desktop/src/main/maker-host/override-settings-file.ts';
import { DEFAULT_APPEARANCE_SETTINGS, normalizeAppearanceSettings } from '../../desktop/src/shared/appearanceSettings.ts';
import { readProfileSettings, writeAppearanceSettingsPatch } from './profile-settings.mjs';

const quiet = { info() {}, warn() {} };
const overrideModule = new URL('../../desktop/src/main/maker-host/override-settings-file.ts', import.meta.url).href;
const settingsModule = new URL('../../desktop/src/shared/appearanceSettings.ts', import.meta.url).href;

function profile(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-appearance-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return { input: { dataDir, ownerId: null }, file: path.join(dataDir, 'appearance-settings.json') };
}

function desktopStore(file) {
  return createOverrideSettingsFile({
    filePath: () => file,
    defaults: DEFAULT_APPEARANCE_SETTINGS,
    normalize: normalizeAppearanceSettings,
    log: quiet,
    label: 'appearance',
    maxBytes: 16 * 1024,
    preserveUnreadableFile: true,
    logLoadedValue: false,
    logReadErrorDetails: false,
  });
}

function desktopResetWorker(file) {
  const state = new Int32Array(new SharedArrayBuffer(4));
  const source = [
    `import { workerData, parentPort } from 'node:worker_threads';`,
    `const { createOverrideSettingsFile } = await import(${JSON.stringify(overrideModule)});`,
    `const { DEFAULT_APPEARANCE_SETTINGS, normalizeAppearanceSettings } = await import(${JSON.stringify(settingsModule)});`,
    `const quiet = { info() {}, warn() {} };`,
    `const store = createOverrideSettingsFile({ filePath: () => workerData.file, defaults: DEFAULT_APPEARANCE_SETTINGS,`,
    `  normalize: normalizeAppearanceSettings, log: quiet, label: 'appearance', maxBytes: 16 * 1024, preserveUnreadableFile: true });`,
    `const signal = value => { Atomics.store(workerData.state, 0, value); Atomics.notify(workerData.state, 0); };`,
    `parentPort.once('message', async () => {`,
    `  let attempts = 0;`,
    `  try { await store.resetAtomic({ assertWritable: () => { if (++attempts === 12) signal(1); } }); signal(2); parentPort.postMessage('reset'); }`,
    `  catch (error) { signal(3); parentPort.postMessage(String(error)); }`,
    `});`,
    `parentPort.postMessage('ready');`,
  ].join('\n');
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(source)}`), { workerData: { file, state } });
  const message = () => new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
  return { worker, state, message };
}

test('a Desktop reset landing between the Host read and write is not undone', async (t) => {
  const { input, file } = profile(t);
  fs.writeFileSync(file, JSON.stringify({ uiSize: 18 }));
  const desktop = desktopResetWorker(file);
  t.after(() => desktop.worker.terminate());
  assert.equal(await desktop.message(), 'ready');
  const finished = desktop.message();
  const realRead = fs.readFileSync;
  let armed = true;
  t.mock.method(fs, 'readFileSync', function (target, ...rest) {
    const result = realRead.call(fs, target, ...rest);
    if (armed && target === file) {
      armed = false;
      desktop.worker.postMessage('reset');
      assert.equal(Atomics.wait(desktop.state, 0, 0, 10_000), 'ok');
    }
    return result;
  });

  const applied = await writeAppearanceSettingsPatch(input, { motion: 0 });
  assert.equal(applied.motion, 0);
  assert.equal(await finished, 'reset');
  t.mock.restoreAll();

  const after = readProfileSettings(input).appearance;
  assert.equal(after.uiSize, DEFAULT_APPEARANCE_SETTINGS.uiSize, 'the reset must not be resurrected by the stale Host read');
});

test('a Host write during a Desktop read-modify-write keeps both fields', async (t) => {
  const { input, file } = profile(t);
  const store = desktopStore(file);
  let host;
  await store.updateAtomic(() => {
    host = writeAppearanceSettingsPatch(input, { motion: 0 });
    return { uiSize: 18 };
  });
  const applied = await host;
  const after = readProfileSettings(input).appearance;
  assert.deepEqual([after.uiSize, after.motion], [18, 0], 'neither writer may drop the field the other saved');
  assert.deepEqual([applied.uiSize, applied.motion], [18, 0]);
  store.invalidateIfChanged();
  assert.deepEqual([store.read().uiSize, store.read().motion], [18, 0]);
});

test('a Host write keeps the fields Desktop saved before it and stays readable by Desktop', async (t) => {
  const { input, file } = profile(t);
  fs.writeFileSync(file, JSON.stringify({ uiSize: 18, wallpaperId: 'cindy-whisper' }, null, 2));
  const applied = await writeAppearanceSettingsPatch(input, { motion: 0 });
  assert.deepEqual([applied.uiSize, applied.wallpaperId, applied.motion], [18, 'cindy-whisper', 0]);
  const desktop = desktopStore(file).read();
  assert.deepEqual([desktop.uiSize, desktop.wallpaperId, desktop.motion], [18, 'cindy-whisper', 0]);
  assert.deepEqual(await writeAppearanceSettingsPatch(input, { ...DEFAULT_APPEARANCE_SETTINGS }),
    normalizeAppearanceSettings(DEFAULT_APPEARANCE_SETTINGS));
  assert.equal(fs.existsSync(`${file}.lock`), false);
});

test('a held profile or a changed owner writes nothing, also when it arrives while waiting for the lock', async (t) => {
  const { input, file } = profile(t);
  const saved = JSON.stringify({ uiSize: 18 });
  fs.writeFileSync(file, saved);
  const refusal = Object.assign(new Error('HOST_PROFILE_IN_USE_BY_DESKTOP'), { code: 'PRECONDITION_FAILED' });
  let held = true;
  const assertWritable = () => { if (held) throw refusal; };
  await assert.rejects(writeAppearanceSettingsPatch(input, { motion: 0 }, assertWritable), refusal);
  assert.equal(fs.readFileSync(file, 'utf-8'), saved);

  for (const late of ['hold', 'owner']) {
    held = false;
    let generation = 1;
    const captured = generation;
    const admission = () => {
      if (held) throw refusal;
      if (generation !== captured) throw new Error('Host profile ownership changed');
    };
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let entered;
    const desktopHolds = new Promise(resolve => { entered = resolve; });
    const desktop = withCrossProcessLock(`${file}.lock`, { label: 'appearance-settings' }, async (lock) => {
      assert.equal(lock.held, true);
      entered();
      await gate;
    });
    await desktopHolds;
    const host = assert.rejects(writeAppearanceSettingsPatch(input, { motion: 0 }, admission),
      late === 'hold' ? refusal : /ownership changed/);
    if (late === 'hold') held = true;
    else generation += 1;
    release();
    await desktop;
    await host;
    assert.equal(fs.readFileSync(file, 'utf-8'), saved);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), ['appearance-settings.json']);
  }
});
