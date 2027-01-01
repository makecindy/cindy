// @vitest-environment jsdom
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GhostHostUiSetting } from '@cindy/plugin-protocol';
import { createAppSettingsService } from '../../../../main/app-settings/service';
import { createPluginSettingsSections } from '../../../../main/app-settings/plugins';
import { createGhostKvStore } from '../../../../main/cindy-brain/ghostKvStore';
import { toast } from '@/lib/toast';
import { PluginSettingsFields } from '../PluginSettingsSection';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('edits declared fields, preserves invalid input locally and restores defaults', async () => {
  const fields: GhostHostUiSetting[] = [
    { id: 'size', title: 'Size', type: 'number', default: 12, min: 10, max: 20 },
    { id: 'enabled', title: 'Enabled', type: 'boolean', default: true },
  ];
  let value = { size: 14, enabled: true };
  const invoke = vi.fn(async (_session, input) => {
    if (input.operation === 'update') value = { ...value, ...input.patch };
    if (input.operation === 'reset') value = { size: 12, enabled: true };
    return { section: 'plugins.local__demo', state: { value, defaults: { size: 12, enabled: true }, customizedKeys: ['size'] } };
  });
  vi.stubGlobal('electronAPI', { maker: { mcpApps: invoke } });
  render(<PluginSettingsFields instanceId="local__demo" title="Example" fields={fields} />);
  const size = await screen.findByRole('spinbutton', { name: 'Size' });
  await waitFor(() => expect((size as HTMLInputElement).value).toBe('14'));
  fireEvent.change(size, { target: { value: '30' } });
  expect(screen.getByRole('button', { name: 'pluginUi.save' }).hasAttribute('disabled')).toBe(true);
  expect(invoke).toHaveBeenCalledTimes(1);
  fireEvent.change(size, { target: { value: '18' } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Enabled' }));
  fireEvent.click(screen.getByRole('button', { name: 'pluginUi.save' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(null, { op: 'plugin-settings', instanceId: 'local__demo', operation: 'update', patch: { size: 18, enabled: false } }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'settings.defaults.restore' }).hasAttribute('disabled')).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'settings.defaults.restore' }));
  await waitFor(() => expect((size as HTMLInputElement).value).toBe('12'));
});

describe('plugin settings draft refresh', () => {
  const instanceId = 'demo';
  const section = `plugins.${instanceId}`;
  const fields: GhostHostUiSetting[] = [
    { id: 'size', title: 'Size', type: 'number', default: 12, min: -5, max: 20 },
    { id: 'enabled', title: 'Enabled', type: 'boolean', default: true },
    { id: 'caption', title: 'Caption', type: 'string', default: '14' },
  ];
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  });

  async function openSettings(initialSize = 14) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-settings-refresh-'));
    directories.push(directory);
    const listeners = new Set<(event: { section: string; ownerStamp: { dataOwnerId: null; ownerGeneration: number } }) => void>();
    const store = createGhostKvStore({
      getRootDir: () => directory,
      onWrite: instance => {
        for (const listener of listeners) {
          listener({ section: `plugins.${instance}`, ownerStamp: { dataOwnerId: null, ownerGeneration: 0 } });
        }
      },
    });
    const settings = createAppSettingsService(createPluginSettingsSections([{
      instance: instanceId, title: 'Demo', settings: fields, assertCurrent() {},
    }], store));
    const current = async () => {};
    const update = (patch: Record<string, unknown>) => settings({ operation: 'update', section, patch }, current);
    const invoke = vi.fn(async (_session: null, input: {
      operation: 'get' | 'update' | 'reset'; instanceId: string; patch?: Record<string, unknown>;
    }) => settings({ operation: input.operation, section: `plugins.${input.instanceId}`, patch: input.patch }, current));
    vi.stubGlobal('electronAPI', {
      maker: { mcpApps: invoke },
      appPreferenceControl: {
        onSettingsChanged(listener: Parameters<typeof listeners.add>[0]) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      },
    });
    await update({ size: initialSize });
    render(<PluginSettingsFields instanceId={instanceId} title="Demo" fields={fields} />);
    const size = await screen.findByRole<HTMLInputElement>('spinbutton', { name: 'Size' });
    const caption = screen.getByRole<HTMLInputElement>('textbox', { name: 'Caption' });
    const enabled = screen.getByRole('checkbox', { name: 'Enabled' });
    const save = screen.getByRole<HTMLButtonElement>('button', { name: 'pluginUi.save' });
    const writes = () => invoke.mock.calls.flatMap(([, input]) => input.operation === 'update' ? [input.patch] : []);
    const readDisk = () => JSON.parse(fs.readFileSync(path.join(directory, `${instanceId}.json`), 'utf8'));
    const refresh = async (patch: Record<string, unknown>) => {
      const count = invoke.mock.calls.length;
      await act(async () => { await update(patch); });
      expect(invoke.mock.calls).toHaveLength(count + 1);
      expect(invoke.mock.lastCall?.[1].operation).toBe('get');
    };
    const saveChanges = async () => {
      expect(save.disabled).toBe(false);
      fireEvent.click(save);
      await waitFor(() => expect(save.disabled).toBe(true));
    };
    const rejectNextSave = () => invoke.mockRejectedValueOnce(new Error('save rejected'));
    return { size, caption, enabled, save, writes, readDisk, refresh, saveChanges, rejectNextSave };
  }

  it('refreshes a reverted number after blur and submits only the independently edited switch', async () => {
    const form = await openSettings();
    const user = userEvent.setup();
    act(() => form.size.focus());
    fireEvent.change(form.size, { target: { value: '18' } });
    fireEvent.change(form.size, { target: { value: '14' } });
    expect(form.save.disabled).toBe(true);
    await user.click(form.enabled);
    expect(document.activeElement).toBe(form.enabled);

    await form.refresh({ size: 16, caption: 'outside' });
    expect(form.caption.value).toBe('outside');
    const sizeAfterRefresh = form.size.value;
    await form.saveChanges();

    expect({ sizeAfterRefresh, writes: form.writes(), disk: form.readDisk() }).toEqual({
      sizeAfterRefresh: '16',
      writes: [{ enabled: false }],
      disk: { size: 16, caption: 'outside', enabled: false },
    });
  });

  it('keeps a reverted number if the input is still focused when refreshed', async () => {
    const form = await openSettings();
    act(() => form.size.focus());
    fireEvent.change(form.size, { target: { value: '18' } });
    fireEvent.change(form.size, { target: { value: '14' } });

    await form.refresh({ size: 16, caption: 'outside' });

    expect(document.activeElement).toBe(form.size);
    expect(form.caption.value).toBe('outside');
    expect(form.size.value).toBe('14');
    expect(form.writes()).toEqual([]);
  });

  it('keeps a genuine numeric edit while refreshing an untouched field', async () => {
    const form = await openSettings();
    fireEvent.change(form.size, { target: { value: '18' } });

    await form.refresh({ size: 16, caption: 'outside' });

    expect(form.caption.value).toBe('outside');
    expect(form.size.value).toBe('18');
    await form.saveChanges();
    expect(form.writes()).toEqual([{ size: 18 }]);
    expect(form.readDisk()).toEqual({ size: 18, caption: 'outside' });
  });

  it.each([
    ['empty draft over a saved zero', '', '', 0],
    ['below the lower limit', '-6', '-6', 14],
    ['above the upper limit', '30', '30', 14],
    ['invalid number input', '1e', '', 14],
    ['whitespace-only input', '  ', '', 14],
  ] as const)('keeps %s and blocks saving after refresh', async (_kind, input, visibleValue, initialSize) => {
    const form = await openSettings(initialSize);
    fireEvent.change(form.size, { target: { value: input } });
    fireEvent.blur(form.size);
    fireEvent.click(form.enabled);

    await form.refresh({ size: 16, caption: 'outside' });

    expect(form.caption.value).toBe('outside');
    expect(form.size.value).toBe(visibleValue);
    expect(screen.getByRole('alert').textContent).toBe('pluginUi.invalidSetting');
    expect(form.save.disabled).toBe(true);
    fireEvent.click(form.save);
    expect(form.writes()).toEqual([]);
    expect(form.readDisk()).toEqual({ size: 16, caption: 'outside' });
  });

  it.each([0, -5, 1.5, 20])('preserves and saves the permitted number %s', async value => {
    const form = await openSettings();
    fireEvent.change(form.size, { target: { value: String(value) } });

    await form.refresh({ size: 16, caption: 'outside' });

    expect(form.size.value).toBe(String(value));
    await form.saveChanges();
    expect(form.writes()).toEqual([{ size: value }]);
    expect(form.readDisk()).toEqual({ size: value, caption: 'outside' });
  });

  it.each([
    ['1e0', 1],
    ['014', 14],
  ] as const)('preserves numeric spelling %s over the same saved number', async (draft, initialSize) => {
    const form = await openSettings(initialSize);
    fireEvent.change(form.size, { target: { value: draft } });
    expect(form.size.value).toBe(draft);
    fireEvent.blur(form.size);
    expect(form.save.disabled).toBe(true);

    await form.refresh({ size: 16, caption: 'outside' });

    expect(form.size.value).toBe(draft);
    expect(form.caption.value).toBe('outside');
    expect(form.writes()).toEqual([]);
    expect(form.readDisk()).toEqual({ size: 16, caption: 'outside' });
  });

  it('keeps the draft across a refresh after saving fails', async () => {
    const form = await openSettings();
    fireEvent.change(form.size, { target: { value: '18' } });
    form.rejectNextSave();
    fireEvent.click(form.save);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('pluginUi.settingsFailed'));
    expect(form.readDisk()).toEqual({ size: 14 });

    await form.refresh({ size: 16, caption: 'outside' });

    expect(form.size.value).toBe('18');
    expect(form.caption.value).toBe('outside');
    await form.saveChanges();
    expect(form.writes()).toEqual([{ size: 18 }, { size: 18 }]);
    expect(form.readDisk()).toEqual({ size: 18, caption: 'outside' });
  });

  it('preserves a numeric-looking string as a string during refresh and save', async () => {
    const form = await openSettings();
    fireEvent.change(form.caption, { target: { value: '014' } });
    fireEvent.blur(form.caption);

    await form.refresh({ size: 16, caption: 'outside' });

    expect(form.size.value).toBe('16');
    expect(form.caption.value).toBe('014');
    await form.saveChanges();
    expect(form.writes()).toEqual([{ caption: '014' }]);
    expect(form.readDisk()).toEqual({ size: 16, caption: '014' });
  });

  it('keeps the native input value for an unfinished decimal until the user completes it', async () => {
    const form = await openSettings();
    fireEvent.input(form.size, { target: { value: '1' } });

    await form.refresh({ size: 16, caption: 'outside' });

    expect(form.caption.value).toBe('outside');
    expect(form.size.value).toBe('1');
    expect(form.writes()).toEqual([]);
    fireEvent.input(form.size, { target: { value: '1.5' } });
    await form.saveChanges();
    expect(form.writes()).toEqual([{ size: 1.5 }]);
  });
});
