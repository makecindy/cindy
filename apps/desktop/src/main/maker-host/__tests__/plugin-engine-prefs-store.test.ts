import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-engine-prefs-test-'));
const host = vi.hoisted(() => ({ owner: 'first' }));

vi.mock('electron', () => ({ app: { getPath: () => path.join(tmpDir, 'never-used-here') } }));
vi.mock('../logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {} }) },
}));
vi.mock('../../ownerContext.js', () => ({
  ownerScopedPath: (name: string) => path.join(tmpDir, host.owner, name),
}));

import {
  __testing,
  onPluginEnginePrefsChanged,
  readPluginEnginePrefs,
  updatePluginEnginePrefs,
} from '../plugin-engine-prefs-store.js';

const KEY = 'dsh-plugin:dsh';
const prefsFile = () => path.join(tmpDir, host.owner, 'plugin-engine-prefs.json');

afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

describe('plugin engine settings store', () => {
  it('keeps each account’s settings apart', async () => {
    host.owner = 'account-a';
    await updatePluginEnginePrefs(KEY, { name: 'Work DeepSeek', suspended: true });
    host.owner = 'account-b';
    expect(readPluginEnginePrefs(KEY)).toEqual({});
    await updatePluginEnginePrefs(KEY, { hidden: true });
    expect(readPluginEnginePrefs(KEY)).toEqual({ hidden: true });
    host.owner = 'account-a';
    expect(readPluginEnginePrefs(KEY)).toEqual({ name: 'Work DeepSeek', suspended: true });
  });

  it.each([
    ['not JSON', '{ engines: '],
    ['the wrong shape', JSON.stringify({ engines: ['dsh-plugin:dsh'] })],
    ['values that are not explicit choices', JSON.stringify({
      engines: {
        [KEY]: { name: 7, hidden: 'yes', suspended: 1, disabledModels: 'all' },
        'no-harness-id': { suspended: true },
      },
    })],
  ])('reads a file that is %s as no settings, never as a turned-off engine', (label, content) => {
    host.owner = `damaged-${label.length}`;
    fs.mkdirSync(path.dirname(prefsFile()), { recursive: true });
    fs.writeFileSync(prefsFile(), content);
    expect(readPluginEnginePrefs(KEY)).toEqual({});
    expect(readPluginEnginePrefs('no-harness-id')).toEqual({});
  });

  it('keeps only well-formed entries of a hand-edited file', () => {
    expect(__testing.normalize({
      engines: {
        [KEY]: { name: '  Work  ', hidden: true, suspended: false, disabledModels: ['a', 'a', '', 3, 'b'], extra: 1 },
        'other-plugin:engine': { name: 'x'.repeat(65) },
      },
    })).toEqual({ engines: { [KEY]: { name: 'Work', hidden: true, disabledModels: ['a', 'b'] } } });
  });

  it('checks the merged model limit under the write lock', async () => {
    const ids = Array.from({ length: 199 }, (_, index) => 'model-' + index);
    await updatePluginEnginePrefs(KEY, { models: { ids, disabled: true } });
    const attempts = await Promise.allSettled(['first', 'second'].map(id =>
      updatePluginEnginePrefs(KEY, { models: { ids: [id], disabled: true } })));
    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find(result => result.status === 'rejected')).toMatchObject({ reason: expect.any(Error) });
    expect(readPluginEnginePrefs(KEY).disabledModels).toHaveLength(200);
  });

  it('writes and notifies only when a setting actually changes', async () => {
    host.owner = 'notify';
    const changes: number[] = [];
    const off = onPluginEnginePrefsChanged(() => changes.push(changes.length));
    await updatePluginEnginePrefs(KEY, { hidden: true });
    const written = fs.statSync(prefsFile(), { bigint: true }).mtimeNs;
    await updatePluginEnginePrefs(KEY, { hidden: true });
    await updatePluginEnginePrefs(KEY, { suspended: false });
    await updatePluginEnginePrefs(KEY, { models: { ids: ['m1'], disabled: false } });
    expect(changes).toHaveLength(1);
    expect(fs.statSync(prefsFile(), { bigint: true }).mtimeNs).toBe(written);
    off();
    await updatePluginEnginePrefs(KEY, { hidden: false });
    expect(changes).toHaveLength(1);
    expect(fs.existsSync(prefsFile())).toBe(false);
  });

  it('refuses what it could not keep in full instead of dropping part of it', async () => {
    host.owner = 'bounds';
    const models = Array.from({ length: 200 }, (_, index) => `model-${index}`);
    await updatePluginEnginePrefs(KEY, { models: { ids: models, disabled: true } });
    await expect(updatePluginEnginePrefs(KEY, { models: { ids: ['one-more'], disabled: true } })).rejects.toThrow('Too many');
    await expect(updatePluginEnginePrefs(KEY, { name: 'x'.repeat(65) })).rejects.toThrow('Invalid plugin engine name');
    await expect(updatePluginEnginePrefs('no-harness-id', { hidden: true })).rejects.toThrow('Unknown plugin engine');
    await expect(updatePluginEnginePrefs(`${KEY}~bad`, { hidden: true })).rejects.toThrow('Unknown plugin engine');
    await expect(updatePluginEnginePrefs(`${KEY}@openai`, { hidden: true })).rejects.toThrow('Unknown plugin engine');
    const longBase = `${'a'.repeat(167)}:${'b'.repeat(32)}`;
    expect(longBase).toHaveLength(200);
    const longSeparate = `${longBase}~ab12cd34`;
    expect(longSeparate).toHaveLength(209);
    await updatePluginEnginePrefs(longSeparate, { name: 'Long Separate' });
    expect(readPluginEnginePrefs(longSeparate)).toEqual({ name: 'Long Separate' });
    expect(readPluginEnginePrefs(KEY).disabledModels).toEqual(models);
    await updatePluginEnginePrefs(KEY, { models: { ids: ['model-0'], disabled: false } });
    await updatePluginEnginePrefs(KEY, { models: { ids: ['one-more'], disabled: true } });
    expect(readPluginEnginePrefs(KEY).disabledModels).toHaveLength(200);
  });
});
