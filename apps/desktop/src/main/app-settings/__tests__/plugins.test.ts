import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { isGhostHostUiSettingValue } from '@cindy/plugin-protocol';
import { createGhostKvStore } from '../../cindy-brain/ghostKvStore';
import { createAppSettingsService } from '../service';
import { createPluginSettingsSections } from '../plugins';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn }) }));

it('limits strict read warnings by failure class across section rebuilds without logging KV details', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  const write = vi.fn();
  const fail = async (error: unknown) => {
    const service = createAppSettingsService(createPluginSettingsSections([{
      instance: 'local__example', title: 'Example', assertCurrent() {},
      settings: [{ id: 'enabled', title: 'Enabled', type: 'boolean', default: false }],
    }], { readStrict: () => { throw error; }, write }));
    await expect(service({ operation: 'reset', section: 'plugins.local__example' }, async () => {}))
      .rejects.toThrow('MCP_APP_SETTINGS_UNAVAILABLE');
  };
  try {
    warn.mockClear();
    await fail(new SyntaxError('private JSON fragment'));
    await fail(Object.assign(new Error('private filename'), { code: 'EACCES' }));
    await fail(Object.assign(new Error('private filename'), { code: 'EPERM' }));
    await fail({ code: 'private code', message: 'private message' });
    await fail('private thrown value');
    clock.mockReturnValue(1_800_000_059_999);
    await fail(new SyntaxError('another fragment'));
    expect(warn.mock.calls).toEqual([
      ['pluginSettings.readStrict', { stage: 'parse', code: 'INVALID_JSON' }],
      ['pluginSettings.readStrict', { stage: 'read', code: 'ACCESS_DENIED' }],
      ['pluginSettings.readStrict', { stage: 'read', code: 'READ_FAILED' }],
    ]);
    clock.mockReturnValue(1_800_000_060_000);
    await fail(new SyntaxError('private JSON fragment'));
    expect(warn).toHaveBeenCalledTimes(4);
    expect(warn.mock.calls[3]).toEqual(warn.mock.calls[0]);
    expect(write).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

it('shares plugin overrides with KV, isolates namesakes and resets only registered fields', async () => {
  const values = new Map<string, Record<string, unknown>>([['local__example', { private: 'keep', size: 14 }]]);
  const settings = [{ id: 'size', title: 'Size', type: 'number' as const, default: 12, min: 10, max: 20 }];
  let current = true;
  const entries = ['local__example', '_root__example'].map(instance => ({ instance, title: 'Example', settings,
    assertCurrent() { if (!current) throw new Error('revoked'); } }));
  const sections = createPluginSettingsSections(entries, {
    readStrict: instance => values.get(instance) ?? {}, write: (instance, next) => { values.set(instance, next); },
  });
  const service = createAppSettingsService(sections);
  const invoke = (operation: 'get' | 'update' | 'reset', patch?: Record<string, unknown>) =>
    service({ operation, section: 'plugins.local__example', patch }, async () => {});
  expect(await invoke('get')).toMatchObject({ state: { value: { size: 14 }, defaults: { size: 12 }, customizedKeys: ['size'] } });
  expect(await invoke('update', { size: 18 })).toMatchObject({ state: { value: { size: 18 } } });
  expect(values.get('local__example')).toEqual({ private: 'keep', size: 18 });
  expect(await service({ operation: 'get', section: 'plugins._root__example' }, async () => {})).toMatchObject({ state: { value: { size: 12 } } });
  expect(await invoke('update', { size: 30 })).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  expect(await invoke('update', { private: 'changed' })).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  await invoke('reset');
  expect(values.get('local__example')).toEqual({ private: 'keep' });
  current = false;
  await expect(invoke('update', { size: 16 })).rejects.toThrow('revoked');
  expect(values.get('local__example')).toEqual({ private: 'keep' });
});

it('drops invalid registered overrides before saving another setting after an upgrade', async () => {
  let saved: Record<string, unknown> = { private: 'keep', size: 30, enabled: false, label: 'custom' };
  const settings = [
    { id: 'size', title: 'Size', type: 'number' as const, default: 12, max: 20 },
    { id: 'enabled', title: 'Enabled', type: 'boolean' as const, default: false },
    { id: 'label', title: 'Label', type: 'string' as const, default: '' },
  ];
  const service = createAppSettingsService(createPluginSettingsSections([
    { instance: 'local__example', title: 'Example', settings, assertCurrent() {} },
  ], {
    readStrict: () => saved,
    write: (_instance, next) => {
      if (settings.some(field => Object.hasOwn(next, field.id) && !isGhostHostUiSettingValue(field, next[field.id]))) {
        throw new Error('Invalid registered setting');
      }
      saved = next;
    },
  }));
  expect(await service({ operation: 'get', section: 'plugins.local__example' }, async () => {}))
    .toMatchObject({ state: { value: { size: 12, enabled: false, label: 'custom' } } });
  expect(await service({ operation: 'update', section: 'plugins.local__example', patch: { enabled: true } }, async () => {}))
    .toMatchObject({ state: { value: { size: 12, enabled: true, label: 'custom' } } });
  expect(saved).toEqual({ private: 'keep', enabled: true, label: 'custom' });
});

it.each(['get', 'update', 'reset'] as const)('preserves unreadable plugin KV on %s', async operation => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-settings-test-'));
  try {
    const instance = '_ns__local__example';
    const file = path.join(root, `${instance}.json`);
    const unreadable = '{"private":"keep"';
    fs.writeFileSync(file, unreadable);
    const store = createGhostKvStore({ getRootDir: () => root });
    const settings = [{ id: 'enabled', title: 'Enabled', type: 'boolean' as const, default: false }];
    const service = createAppSettingsService(createPluginSettingsSections([
      { instance, title: 'Example', settings, assertCurrent() {} },
    ], store));
    const request = { operation, section: `plugins.${instance}`, ...(operation === 'update' ? { patch: { enabled: true } } : {}) };

    expect(store.read(instance)).toEqual({});
    await expect(service(request, async () => {})).rejects.toThrow('MCP_APP_SETTINGS_UNAVAILABLE');
    expect(fs.readFileSync(file, 'utf8')).toBe(unreadable);

    store.write(instance, { enabled: false, private: 'keep' });
    await expect(service(request, async () => {})).resolves.toMatchObject({
      state: { value: { enabled: operation === 'update' } },
    });
    expect(store.readStrict(instance)).toEqual(operation === 'reset'
      ? { private: 'keep' }
      : { enabled: operation === 'update', private: 'keep' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
