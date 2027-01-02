import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as locks from '../../device-link/crossProcessLock.js';
import { readHostCollaborationSettings } from '../../maker-host/collaborationSettingsCore.js';
import { createCollaborationPortableSettings, createCollaborationSettingsCommands } from '../collaborationSettingsCore.js';

let root: string;
let profile: string;
let file: string;
let commands: ReturnType<typeof createCollaborationSettingsCommands>;
const allow = () => {};
const args = (key: string, value: unknown) => [{ key, value }];
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'collaboration-commands-'));
  profile = path.join(root, 'profile');
  await fs.mkdir(profile);
  file = path.join(profile, 'collaboration-settings.json');
  commands = createCollaborationSettingsCommands(profile, { info() {}, warn() {} });
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

it('rejects untrusted senders for set and reset without changing bytes', async () => {
  await commands('set', args('workerIdleReleaseMinutes', 7), allow, allow);
  const initial = await fs.readFile(file);
  for (const command of ['set','reset'] as const) {
    await expect(commands(command, command === 'set' ? args('workerIdleReleaseMinutes', 9) : [],
      () => { throw new Error('untrusted sender'); }, allow)).rejects.toThrow('untrusted sender');
    expect(await fs.readFile(file)).toEqual(initial);
  }
});

it('validates keys, integer bounds and the locked soft and hard limits', async () => {
  await commands('set', args('workerHardLimit', 15), allow, allow);
  const before = await fs.readFile(file);
  for (const input of [args('random', 1), args('workerHardLimit', 0), args('workerIdleReleaseMinutes', 121),
    args('workerSoftLimit', 16), args('workerSoftLimit', 1.5), args('workerHardLimit', '20'),
    [{ key: 'workerSoftLimit', value: 1, owner: 'B' }]]) {
    await expect(commands('set', input, allow, allow)).rejects.toThrow('INVALID_PARAMS');
    expect(await fs.readFile(file)).toEqual(before);
  }
});

it.each(['set','reset'] as const)('rechecks original admission after the real settings lock for %s', async command => {
  await commands('set', args('workerIdleReleaseMinutes', 7), allow, allow);
  const before = await fs.readFile(file);
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const held = locks.withCrossProcessLock(file + '.lock', { label: 'collaboration-test' }, async status => {
    expect(status.held).toBe(true);
    entered.resolve();
    await resume.promise;
  });
  await entered.promise;
  let owner = 'A';
  const mutation = commands(command, command === 'set' ? args('workerIdleReleaseMinutes', 8) : [], allow,
    () => { if (owner !== 'A') throw new Error('account changed'); });
  const rejected = expect(mutation).rejects.toThrow('account changed');
  owner = 'B'; resume.resolve();
  await Promise.all([held, rejected]);
  expect(await fs.readFile(file)).toEqual(before);
});

it('orders a delayed edit before reset across command instances for the same profile', async () => {
  const other = createCollaborationSettingsCommands(profile, { info() {}, warn() {} });
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const acquire = locks.withCrossProcessLock;
  const lock = vi.spyOn(locks, 'withCrossProcessLock').mockImplementationOnce(async (...params) => {
    entered.resolve();
    await resume.promise;
    return acquire(...params);
  });
  try {
    const edit = commands('set', args('workerHardLimit', 12), allow, allow);
    await entered.promise;
    const reset = other('reset', [], allow, allow);
    const attempts = lock.mock.calls.length;
    resume.resolve();
    const [saved, restored] = await Promise.all([edit, reset]);
    expect(attempts).toBe(1);
    expect(saved.workerHardLimit).toBe(12);
    expect(restored.isCustomized).toBe(false);
    expect(await readHostCollaborationSettings(profile)).toEqual(restored);
  } finally {
    resume.resolve();
    lock.mockRestore();
  }
});

it('serializes independent edits, preserves the read projection and resets once', async () => {
  await Promise.all([commands('set',args('workerIdleReleaseMinutes', 11),allow,allow),
    commands('set',args('workerHardLimit', 17),allow,allow)]);
  expect(await readHostCollaborationSettings(profile)).toMatchObject({ workerIdleReleaseMinutes: 11, workerHardLimit: 17 });
  const result = await commands('reset', [], allow, allow);
  expect(result).toEqual(await readHostCollaborationSettings(profile));
  expect(result.isCustomized).toBe(false);
});

it('imports the remote Worker model alone into a fresh Host profile', async () => {
  const settings = createCollaborationPortableSettings(profile, { info() {}, warn() {} });
  const remoteWorkerModel = { agent: 'codex', model: 'worker-model', effort: 'high' };
  expect(await settings.applyPatch(() => ({ remoteWorkerModel }))).toBe(true);
  expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ remoteWorkerModel });
  expect((await readHostCollaborationSettings(profile)).remoteWorkerModel).toEqual(remoteWorkerModel);
});

it('skips a null remote Worker model when importing into a fresh Host profile', async () => {
  const settings = createCollaborationPortableSettings(profile, { info() {}, warn() {} });
  expect(await settings.applyPatch(() => ({ remoteWorkerModel: null }))).toBe(false);
  expect(existsSync(file)).toBe(false);
});

it('adds and clears the remote Worker model independently of existing overrides', async () => {
  const original = { workerSoftLimit: 3, workerHardLimit: 9, workerIdleReleaseMinutes: 0, futureSetting: 7 };
  await fs.writeFile(file, JSON.stringify(original));
  expect(await readHostCollaborationSettings(profile)).not.toHaveProperty('remoteWorkerModel');
  const choice = { agent: 'codex', model: 'gpt-5.5', effort: 'high' };
  const setModel = (value: unknown) => commands('set', args('remoteWorkerModel', value), allow, allow);
  expect(await setModel(choice)).toMatchObject({ remoteWorkerModel: choice });
  expect(await readHostCollaborationSettings(profile)).toMatchObject({ remoteWorkerModel: choice });
  for (const invalid of [{ ...choice, effort: 'unknown' }, { ...choice, model: '' }, { ...choice, agent: 'acp' },
    { ...choice, agentDeviceId: 'device' }]) {
    await expect(setModel(invalid)).rejects.toThrow('INVALID_PARAMS');
  }
  expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ ...original, remoteWorkerModel: choice });
  await setModel(null);
  expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual(original);
});

it('rejects a linked target without touching its destination', async () => {
  const sentinel = path.join(root,'sentinel');
  await fs.writeFile(sentinel,'untouched');
  try {
    await fs.symlink(sentinel, file);
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    await fs.link(sentinel, file);
  }
  await expect(commands('set',args('workerSoftLimit',1),allow,allow)).rejects.toThrow('PRECONDITION_FAILED');
  await expect(commands('reset',[],allow,allow)).rejects.toThrow('PRECONDITION_FAILED');
  expect(await fs.readFile(sentinel,'utf8')).toBe('untouched');
});

it('delivers both committed settings receipts when the write grant ends at publication', async () => {
  const saved = await commands('set', args('workerIdleReleaseMinutes', 7), allow, () => {
    if (existsSync(file)) throw new Error('hold after set');
  });
  expect(saved.workerIdleReleaseMinutes).toBe(7);
  const reset = await commands('reset', [], allow, () => {
    if (!existsSync(file)) throw new Error('hold after reset');
  });
  expect(reset.isCustomized).toBe(false);
  expect(reset).toEqual(await readHostCollaborationSettings(profile));
});

it('persists valid companion limits and resets only rotation overrides', async () => {
  const rotation = { softMessages: 50, hardMessages: 100, softBytes: 500, hardBytes: 1000,
    idleMinutes: 5, intervalMinutes: 2, contextTokens: 80_000 };
  await commands('set', args('workerIdleReleaseMinutes', 7), allow, allow);
  const save = (value: unknown) => commands('set', args('botRotation', value), allow, allow);
  await save(rotation);
  for (const patch of [{ contextTokens: 0 }, { idleMinutes: -1 }, { intervalMinutes: 36000 },
    { softMessages: 101 }, { hardBytes: 1 }, { softBytes: 1.5 }]) {
    await expect(save({ ...rotation, ...patch })).rejects.toThrow('INVALID_PARAMS');
  }
  expect((await readHostCollaborationSettings(profile)).botRotation).toEqual(rotation);
  await save(null);
  expect((await readHostCollaborationSettings(profile)).botRotation).toBeUndefined();
  expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ workerIdleReleaseMinutes: 7 });
});
