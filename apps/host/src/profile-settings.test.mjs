import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';

import { setHostThemeAppearanceProjection } from '../../desktop/src/main/attachedAppearanceCore.ts';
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
  const realOpen = fs.openSync;
  let armed = true;
  t.mock.method(fs, 'openSync', function (target, ...rest) {
    const result = realOpen.call(fs, target, ...rest);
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

test('writeAppearanceSettingsPatch fails closed on transient EIO or corrupt JSON while genuine ENOENT creates the file', async (t) => {
  const { input, file } = profile(t);
  const created = await writeAppearanceSettingsPatch(input, { uiSize: 18, wallpaperId: 'cindy-whisper' });
  assert.deepEqual([created.uiSize, created.wallpaperId], [18, 'cindy-whisper']);
  const validBytes = fs.readFileSync(file, 'utf-8');

  const realOpen = fs.openSync;
  let injectedEio = false;
  t.mock.method(fs, 'openSync', function (target, ...rest) {
    if (!injectedEio && target === file) {
      injectedEio = true;
      throw Object.assign(new Error('transient read error'), { code: 'EIO' });
    }
    return realOpen.call(fs, target, ...rest);
  });
  await assert.rejects(
    writeAppearanceSettingsPatch(input, { motion: 0 }),
    /Unable to read appearance settings/,
  );
  assert.equal(injectedEio, true);
  assert.equal(fs.readFileSync(file, 'utf-8'), validBytes);
  t.mock.restoreAll();

  const recovered = await writeAppearanceSettingsPatch(input, { motion: 0 });
  assert.deepEqual([recovered.uiSize, recovered.wallpaperId, recovered.motion], [18, 'cindy-whisper', 0]);

  const corruptBytes = '{"uiSize":18,';
  fs.writeFileSync(file, corruptBytes);
  await assert.rejects(
    writeAppearanceSettingsPatch(input, { motion: 0 }),
    /Unable to read appearance settings/,
  );
  assert.equal(fs.readFileSync(file, 'utf-8'), corruptBytes);
});

test('writeAppearanceSettingsPatch never deletes corrupt or EACCES appearance files on default reset while healthy reset removes empty overrides', async (t) => {
  const { input, file } = profile(t);
  const corruptBytes = '{corrupt-default-reset';
  fs.writeFileSync(file, corruptBytes);
  await assert.rejects(
    writeAppearanceSettingsPatch(input, { ...DEFAULT_APPEARANCE_SETTINGS }),
    /Unable to read appearance settings/,
  );
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.readFileSync(file, 'utf-8'), corruptBytes);

  const validBytes = JSON.stringify({ uiSize: 18 });
  fs.writeFileSync(file, validBytes);
  const realLstat = fs.lstatSync;
  let injectedEacces = false;
  t.mock.method(fs, 'lstatSync', function (target, ...rest) {
    if (!injectedEacces && target === file) {
      injectedEacces = true;
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    return realLstat.call(fs, target, ...rest);
  });
  await assert.rejects(
    writeAppearanceSettingsPatch(input, { ...DEFAULT_APPEARANCE_SETTINGS }),
    /Unable to read appearance settings/,
  );
  assert.equal(injectedEacces, true);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.readFileSync(file, 'utf-8'), validBytes);
  t.mock.restoreAll();

  await writeAppearanceSettingsPatch(input, { ...DEFAULT_APPEARANCE_SETTINGS });
  assert.equal(fs.existsSync(file), false);
});

test('writeAppearanceSettingsPatch fails closed on symlink and oversized files, preserves theme projection and partial patches, and uses unique temp names', async (t) => {
  const { input, file } = profile(t);
  const external = path.join(input.dataDir, 'external-target.json');
  const externalBytes = JSON.stringify({ uiSize: 19 });
  fs.writeFileSync(external, externalBytes);
  let createdSymlink = false;
  try {
    fs.symlinkSync(external, file);
    createdSymlink = true;
  } catch (error) {
    if (!(process.platform === 'win32' && error && typeof error === 'object' && 'code' in error && error.code === 'EPERM')) {
      throw error;
    }
  }
  if (createdSymlink) {
    await assert.rejects(
      writeAppearanceSettingsPatch(input, { motion: 0 }),
      /Unable to read appearance settings/,
    );
    await assert.rejects(
      writeAppearanceSettingsPatch(input, { ...DEFAULT_APPEARANCE_SETTINGS }),
      /Unable to read appearance settings/,
    );
    assert.equal(fs.lstatSync(file).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(external, 'utf-8'), externalBytes);
    fs.unlinkSync(file);
  }

  const oversizedBytes = JSON.stringify({ uiSize: 18, pad: 'x'.repeat(20 * 1024) });
  fs.writeFileSync(file, oversizedBytes);
  await assert.rejects(
    writeAppearanceSettingsPatch(input, { motion: 0 }),
    /Unable to read appearance settings/,
  );
  await assert.rejects(
    writeAppearanceSettingsPatch(input, { ...DEFAULT_APPEARANCE_SETTINGS }),
    /Unable to read appearance settings/,
  );
  assert.equal(fs.readFileSync(file, 'utf-8'), oversizedBytes);

  fs.writeFileSync(file, '{corrupt-read-view');
  const degraded = readProfileSettings(input);
  assert.equal(degraded.sources.appearance.status, 'invalid');
  assert.equal(degraded.appearance.uiSize, DEFAULT_APPEARANCE_SETTINGS.uiSize);
  fs.rmSync(file, { force: true });

  setHostThemeAppearanceProjection(input.dataDir, { uiSize: 19, wallpaperId: 'cindy-neon' });
  t.after(() => setHostThemeAppearanceProjection(input.dataDir, undefined));

  const tempNames = [];
  const realWriteFile = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', function (target, ...rest) {
    if (typeof target === 'string' && target.startsWith(`${file}.host-`) && target.endsWith('.tmp')) {
      tempNames.push(path.basename(target));
    }
    return realWriteFile.call(fs, target, ...rest);
  });

  const first = await writeAppearanceSettingsPatch(input, { motion: 0 });
  assert.deepEqual([first.uiSize, first.wallpaperId, first.motion], [19, 'cindy-neon', 0]);
  const second = await writeAppearanceSettingsPatch(input, { codeSize: 16 });
  assert.deepEqual([second.uiSize, second.wallpaperId, second.motion, second.codeSize], [19, 'cindy-neon', 0, 16]);
  const third = await writeAppearanceSettingsPatch(input, { uiSize: DEFAULT_APPEARANCE_SETTINGS.uiSize });
  assert.deepEqual([third.uiSize, third.wallpaperId, third.motion, third.codeSize], [DEFAULT_APPEARANCE_SETTINGS.uiSize, 'cindy-neon', 0, 16]);
  t.mock.restoreAll();

  assert.equal(tempNames.length, 3);
  assert.equal(new Set(tempNames).size, 3);
  for (const name of tempNames) {
    assert.match(name, /^appearance-settings\.json\.host-\d+-[0-9a-f-]{36}\.tmp$/);
  }
});
