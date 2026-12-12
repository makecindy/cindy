import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import JSZip from 'jszip';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAndroidSettingsActions, publishAndroidTools } from '../androidSettingsActionsCore.js';
import { prepareAndroidAdb, setAndroidAutomationSettingsReaderForTest, setServerPreExistedForTest } from '../../mcp-integrations/android.js';

const env = vi.hoisted(() => ({ root: '', get: vi.fn(), commands: [] as string[] }));
vi.mock('electron', () => ({ app: { getPath: () => env.root, getAppPath: () => env.root } }));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({ outboundFetch: (...args: unknown[]) => env.get(...args) }));
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(),
  spawn(command: string, args: string[]) {
    env.commands.push(args.join(' '));
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    queueMicrotask(() => {
      const ok = command.startsWith(env.root + path.sep) && fs.existsSync(command) && fs.readFileSync(command, 'utf8') === 'candidate';
      if (ok) child.stdout.emit('data', Buffer.from('Android Debug Bridge version 1.0.41'));
      child.emit('close', ok ? 0 : 1);
    });
    return child;
  },
}));
const settings = { adbPathOverride: null as string | null, defaultDeviceSerial: null };
beforeEach(() => {
  env.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'android-publish-')));
  env.commands.length = 0;
  env.get.mockReset();
  settings.adbPathOverride = null;
  setAndroidAutomationSettingsReaderForTest(() => settings);
  setServerPreExistedForTest(true);
});
afterEach(() => {
  setAndroidAutomationSettingsReaderForTest(null);
  vi.restoreAllMocks();
  fs.rmSync(env.root, { recursive: true, force: true });
});

it('prepares the same physical install once and never downloads for an invalid explicit override', async () => {
  const zip = new JSZip();
  zip.file('platform-tools/' + (process.platform === 'win32' ? 'adb.exe' : 'adb'), 'candidate');
  const body = await zip.generateAsync({ type: 'arraybuffer' });
  env.get.mockImplementation(async (_url: string, _init: unknown, check?: () => void) => { check?.(); return new Response(body); });
  const actions = createAndroidSettingsActions({ prepareAdb: prepareAndroidAdb } as Parameters<typeof createAndroidSettingsActions>[0]);
  const lease = { assertCurrent() {}, assertDelivery() {} };
  const answers = await Promise.all([actions.prepare(lease), actions.prepare(lease)]);
  expect(answers.map(item => item.ready)).toEqual([true, true]);
  expect(env.get).toHaveBeenCalledTimes(1);
  expect(answers[0]!.path).toBe(answers[1]!.path);
  settings.adbPathOverride = path.join(env.root, 'missing');
  expect((await actions.prepare(lease)).ready).toBe(false);
  expect(env.get).toHaveBeenCalledTimes(1);
  expect(env.commands).not.toContain('kill-server');
});

it.each(['lease', 'rename', 'invalid'])('retains the old tools and unrelated staging entries after %s failure', async mode => {
  const root = path.join(env.root, 'install');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'old'), 'working');
  let current = true;
  let foreign = '';
  const original = fs.renameSync;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (mode === 'rename' && String(from).includes('.adb-install-') && to === root) throw Error('rename failed');
    original(from, to);
  });
  const publish = publishAndroidTools({ root, executable: 'adb', check() { if (!current) throw Error('retired'); },
    async unpack(write) { write('platform-tools/adb', Buffer.from('candidate')); },
    async validate(file) {
      expect(fs.readFileSync(file, 'utf8')).toBe('candidate');
      foreign = mode === 'invalid' ? path.join(path.dirname(file), 'other-task') : path.join(env.root, 'other-task');
      fs.writeFileSync(foreign, 'keep');
      if (mode === 'invalid') throw Error('invalid');
      if (mode === 'lease') current = false;
    },
  });
  await expect(publish).rejects.toThrow();
  expect(fs.readFileSync(path.join(root, 'old'), 'utf8')).toBe('working');
  expect(fs.readFileSync(foreign, 'utf8')).toBe('keep');
});

it('serializes both setting fields and rejects a revoked queued writer', async () => {
  const { updateAndroidSetting, readAndroidAutomationSettingsState } = await import('../../android-automation-settings-store.js');
  const { assertAndroidDispatch } = await import('../androidSettingsActionsCore.js');
  const actions = createAndroidSettingsActions({
    getSettingsState: readAndroidAutomationSettingsState,
    setDefaultDeviceSerial: serial => updateAndroidSetting('defaultDeviceSerial', serial, assertAndroidDispatch),
    setAdbPathOverride: file => updateAndroidSetting('adbPathOverride', file, assertAndroidDispatch),
  } as Parameters<typeof createAndroidSettingsActions>[0]);
  let valid = true;
  const lease = () => ({ assertCurrent() { if (!valid) throw Error('expired'); }, assertDelivery() {} });
  await Promise.all([actions.configure(lease, 'defaultDeviceSerial', { defaultDeviceSerial: 'offline' }),
    actions.configure(lease, 'adbPathOverride', { adbPathOverride: 'fake-adb' })]);
  const file = path.join(env.root, 'android-automation-settings.json');
  const before = await fs.promises.readFile(file, 'utf8');
  expect(JSON.parse(before)).toEqual({ defaultDeviceSerial: 'offline', adbPathOverride: 'fake-adb' });
  const late = actions.configure(lease, 'defaultDeviceSerial', { defaultDeviceSerial: 'later' });
  valid = false;
  await expect(late).rejects.toThrow('expired');
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
});
