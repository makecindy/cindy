import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { acquireHostAdmission, WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import { createLspSettingsOwner } from '../lspSettingsOwnerCore.js';
import { applyAttachedClientElectronPaths, resetAttachedClientDataForTest } from '../../attachedClientDataCore.js';
import { setHostClientMode } from '../../host-client-mode.js';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';
import * as desktop from '../lsp-mode-store.js';

const observed = vi.hoisted(() => ({ listeners: 0, profile: '' }));
vi.mock('electron', () => ({ app: { getPath: () => observed.profile } }));
vi.mock('../logger-adapter.js', () => ({ desktopMakerLogger: { child: () => ({ info() {}, warn() {} }) } }));
vi.mock('../override-settings-file.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../override-settings-file.js')>();
  const create: typeof actual.createOverrideSettingsFile = options => {
    const store = actual.createOverrideSettingsFile(options);
    const subscribe = store.onChanged;
    store.onChanged = listener => { observed.listeners++; return subscribe(listener); };
    return store;
  };
  return { ...actual, createOverrideSettingsFile: create };
});

type Change = 'hold' | 'release' | 'cutover' | 'owner' | 'document' | 'abort' | 'ledger';
const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanup.length) cleanup.pop()!();
});

async function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-owner-')));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'original');
  let held = false, cutover = true, account = 1, document = 1;
  let afterCommit: (() => void) | undefined;
  const abort = new AbortController();
  const occupancy = await acquireHostAdmission(profile, {
    async verifyRetirement() {}, async fenceDatabases() {},
    assertWritable() { if (!cutover) throw new Error('cutover'); },
  }, true);
  cleanup.push(occupancy.release);
  const admission = occupancy.admission!;
  const lease = {
    profile: admission.profile,
    assertCurrent() { admission.assertCurrent(); if (held) throw new Error('held'); },
    assertDeliveryCurrent: admission.assertCurrent,
  };
  const authority = {
    lease, signal: abort.signal, assertWritable() { if (held) throw new Error('held'); },
    assertCallerCurrent() { if (account !== 1 || document !== 1) throw new Error('original caller retired'); },
  };
  const log = { warn() {}, info(message: string) { if (message === 'lsp mode setting written') afterCommit?.(); } };
  const store = createLspSettingsOwner(() => profile, log, 'host');
  const file = path.join(profile, 'lsp-mode-settings.json');
  const change = (which: Change) => {
    if (which === 'hold') held = true;
    if (which === 'release') occupancy.release();
    if (which === 'cutover') cutover = false;
    if (which === 'owner') account++;
    if (which === 'document') document++;
    if (which === 'abort') abort.abort();
    if (which === 'ledger') {
      const ledger = path.join(profile, WRITER_ADMISSION_LEDGER_FILE);
      fs.renameSync(ledger, ledger + '.old');
      fs.writeFileSync(ledger, 'new ledger');
    }
  };
  return {
    store, authority, profile, file, root, change,
    afterCommit(fn: () => void) { afterCommit = fn; },
    temps: () => fs.readdirSync(profile).filter(name => name.endsWith('.tmp')),
  };
}

it('reuses the Desktop singleton and its one cloud cache invalidator across local writers', async () => {
  const registrations = observed.listeners;
  const f = await fixture();
  observed.profile = f.profile;
  expect(registrations).toBe(1);
  const original = desktop.getLspSettingsStore();
  const count = observed.listeners;
  const a = desktop.captureLspSettingsWriter(f.authority);
  const b = desktop.captureLspSettingsWriter(f.authority);
  expect(desktop.getLspSettingsStore()).toBe(original);
  expect(observed.listeners).toBe(count);
  a.writeLspModeEnabled(true);
  expect(desktop.readLspModeSettings()).toEqual({ enabled: true });
  original.writePatch({ enabled: false }, { preserveDefaults: true });
  expect(desktop.readLspModeSettings()).toEqual({ enabled: false });
  b.writeLspModeEnabled(true);
  expect(desktop.inspectLspModeSettings()).toMatchObject({ value: { enabled: true } });
  desktop.writeLspModeEnabled(false);
  expect(JSON.parse(fs.readFileSync(f.file, 'utf8'))).toEqual({ enabled: false });
});

for (const change of ['hold', 'release', 'owner', 'cutover', 'document', 'abort'] as const) {
  it('preserves original bytes when the waiting writer loses ' + change, async () => {
    const f = await fixture();
    const writer = f.store.captureWriter(f.authority);
    fs.writeFileSync(f.file, 'unreadable original');
    f.change(change);
    expect(() => writer.writeLspModeEnabled(true)).toThrow();
    expect(fs.readFileSync(f.file, 'utf8')).toBe('unreadable original');
    expect(f.temps()).toEqual([]);
  });
}

for (const change of ['hold', 'release', 'owner', 'cutover', 'document', 'abort', 'ledger'] as const) {
  it.skipIf(change === 'ledger' && process.platform === 'win32')('checks delivery after committed ' + change, async () => {
    const f = await fixture();
    const writer = f.store.captureWriter(f.authority);
    f.afterCommit(() => f.change(change));
    const apply = () => writer.writeLspModeEnabled(true);
    if (change === 'hold') {
      apply();
      expect(() => writer.writeLspModeEnabled(false)).toThrow();
    } else expect(apply).toThrow();
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8'))).toEqual({ enabled: true });
    expect(f.temps()).toEqual([]);
  });
}

it('uses the original write guard for delivery when an older lease has no delivery method', async () => {
  const f = await fixture();
  const { profile, assertCurrent } = f.authority.lease;
  const writer = f.store.captureWriter({ ...f.authority, lease: { profile, assertCurrent } });
  f.afterCommit(() => f.change('hold'));
  expect(() => writer.writeLspModeEnabled(true)).toThrow('held');
  expect(JSON.parse(fs.readFileSync(f.file, 'utf8'))).toEqual({ enabled: true });
});

it('rejects a different settings directory even when caller and lease checks still succeed', async () => {
  const f = await fixture();
  const second = path.join(f.root, 'second');
  fs.mkdirSync(second);
  let active = f.profile;
  const owner = createLspSettingsOwner(() => active, { info() {}, warn() {} }, 'host');
  const writer = owner.captureWriter(f.authority);
  active = second;
  expect(() => writer.writeLspModeEnabled(true)).toThrow('directory changed');
  expect(fs.readdirSync(second)).toEqual([]);
  expect(fs.existsSync(f.file)).toBe(false);
});

it('does not write a first byte or remove damaged settings after the temporary file opens', async () => {
  const f = await fixture();
  fs.writeFileSync(f.file, 'damaged LSP preferences');
  const writer = f.store.captureWriter(f.authority);
  const write = vi.spyOn(fs, 'writeFileSync');
  expect(() => writer.writeLspModeEnabled(true, () => {
    if (f.temps().length) f.change('hold');
  })).toThrow('held');
  expect(write).not.toHaveBeenCalled();
  expect(fs.readFileSync(f.file, 'utf8')).toBe('damaged LSP preferences');
  expect(f.temps()).toEqual([]);
});

it('removes a partially written file on a write failure and allows retry', async () => {
  const f = await fixture();
  const writer = f.store.captureWriter(f.authority);
  vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(fd => {
    if (typeof fd !== 'number') throw new Error('expected an owned descriptor');
    fs.writeSync(fd, '{');
    throw Object.assign(new Error('file size limit'), { code: 'EFBIG' });
  });
  expect(() => writer.writeLspModeEnabled(true)).toThrow('file size limit');
  expect(fs.existsSync(f.file)).toBe(false);
  expect(f.temps()).toEqual([]);
  writer.writeLspModeEnabled(false);
  expect(JSON.parse(fs.readFileSync(f.file, 'utf8'))).toEqual({ enabled: false });
});

it.skipIf(process.platform === 'win32')('cleans up inside the pinned original directory after replacement before publication', async () => {
  const f = await fixture();
  const writer = f.store.captureWriter(f.authority);
  fs.writeFileSync(f.file, 'original');
  const old = path.join(f.root, 'previous');
  const sync = fs.fsyncSync.bind(fs);
  vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(fd => {
    sync(fd);
    fs.renameSync(f.profile, old);
    fs.mkdirSync(f.profile);
  });
  expect(() => writer.writeLspModeEnabled(true)).toThrow();
  expect(fs.readdirSync(f.profile)).toEqual([]);
  expect(fs.readdirSync(old).filter(n => n.endsWith('.tmp'))).toEqual([]);
  expect(fs.readFileSync(path.join(old, path.basename(f.file)), 'utf8')).toBe('original');
});

it('preserves an unrelated replacement at the temporary name', async () => {
  const f = await fixture();
  const writer = f.store.captureWriter(f.authority);
  let blocked = false;
  const write = () => writer.writeLspModeEnabled(true, () => {
    const name = f.temps()[0];
    if (blocked || !name || fs.statSync(path.join(f.profile, name), { bigint: true }).size === 0n) return;
    try { fs.renameSync(path.join(f.profile, name), path.join(f.profile, 'moved')); }
    catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code!)) throw error;
      blocked = true;
      return;
    }
    fs.writeFileSync(path.join(f.profile, name), 'replacement');
  });
  if (process.platform === 'win32') {
    write();
    expect(blocked).toBe(true);
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8'))).toEqual({ enabled: true });
    expect(f.temps()).toEqual([]);
    return;
  }
  expect(write).toThrow('temporary file changed');
  expect(fs.readFileSync(path.join(f.profile, f.temps()[0]), 'utf8')).toBe('replacement');
  expect(fs.existsSync(f.file)).toBe(false);
});

it('keeps malformed original bytes when hold starts after syncing and before publishing', async () => {
  const f = await fixture();
  fs.writeFileSync(f.file, 'original bytes');
  const writer = f.store.captureWriter(f.authority);
  const sync = fs.fsyncSync.bind(fs);
  vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(fd => { sync(fd); f.change('hold'); });
  expect(() => writer.writeLspModeEnabled(true)).toThrow('held');
  expect(fs.readFileSync(f.file, 'utf8')).toBe('original bytes');
  expect(f.temps()).toEqual([]);
});

it('retires all Desktop LSP writers, including previously captured handles, when Host takes over', async () => {
  const f = await fixture();
  observed.profile = f.profile;
  const cloud = desktop.getLspSettingsStore();
  const portable = desktop.lspModePortableSettings;
  desktop.writeLspModeEnabled(true);
  const old = desktop.captureLspSettingsWriter(f.authority);
  const initial = fs.readFileSync(f.file, 'utf8');
  cleanup.push(() => setHostClientMode(false));
  setHostClientMode(true);
  expect(() => desktop.writeLspModeEnabled(false)).toThrow(/Host/);
  expect(() => desktop.captureLspSettingsWriter(f.authority)).toThrow(/Host/);
  expect(() => old.writeLspModeEnabled(false)).toThrow(/Host/);
  expect(() => cloud.writePatch({ enabled: false })).toThrow(/Host/);
  expect(() => cloud.reset()).toThrow(/Host/);
  await expect(cloud.resetAtomic()).rejects.toThrow(/Host/);
  await expect(cloud.commitAtomic({ set: { enabled: false } })).rejects.toThrow(/Host/);
  await expect(portable.applyPatch(() => ({ enabled: false }))).rejects.toThrow(/Host/);
  expect(fs.readFileSync(f.file, 'utf8')).toBe(initial);
  expect(f.temps()).toEqual([]);
  fs.writeFileSync(f.file, '{"enabled":false}');
  expect(desktop.readLspModeSettings()).toEqual({ enabled: false });
  fs.writeFileSync(f.file, '{');
  expect(desktop.readLspModeSettings()).toEqual({ enabled: false });
  expect(fs.readFileSync(f.file, 'utf8')).toBe('{');
});

it('rejects a pending cloud update when delegation starts before publish', async () => {
  const f = await fixture();
  observed.profile = f.profile;
  const cloud = desktop.getLspSettingsStore();
  cleanup.push(() => setHostClientMode(false));
  await expect(cloud.commitAtomic({ set: { enabled: true } }, {
    beforePublish: async () => { setHostClientMode(true); },
  })).rejects.toThrow(/Host/);
  expect(fs.existsSync(f.file)).toBe(false);
  expect(f.temps()).toEqual([]);
});

it('reads portable LSP choices from the shared profile in an attached client without changing either file', async () => {
  const f = await fixture();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-client-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  cleanup.push(() => { resetAttachedClientDataForTest(); setHostClientMode(false); });
  observed.profile = root;
  const clientFile = path.join(root, 'lsp-mode-settings.json');
  fs.writeFileSync(clientFile, '{"enabled":false}');
  fs.writeFileSync(f.file, '{"enabled":true}');
  applyAttachedClientElectronPaths({ setPath() {} }, {
    root, profileDir: f.profile, scope: 'test', sessionDataDir: root, crashDumpsDir: root,
  });
  setHostClientMode(true);
  expect(desktop.lspModePortableSettings.readCustomized()).toEqual({ enabled: true });
  await expect(desktop.lspModePortableSettings.applyPatch(() => ({ enabled: false }))).rejects.toThrow(/Host/);
  expect(fs.readFileSync(f.file, 'utf8')).toBe('{"enabled":true}');
  expect(fs.readFileSync(clientFile, 'utf8')).toBe('{"enabled":false}');
});

it('writes LSP settings through a startup-approved linked userData root and rejects retargeting or unapproved links', async () => {
  const previousUserDataDir = getUserDataDir();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-linked-owner-')));
  cleanup.push(() => {
    configureUserDataDir(previousUserDataDir);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const physical = path.join(root, 'physical-profile');
  const alternate = path.join(root, 'alternate-profile');
  const linked = path.join(root, 'linked-profile');
  const otherLink = path.join(root, 'other-link');
  fs.mkdirSync(physical, { recursive: true });
  fs.mkdirSync(alternate, { recursive: true });
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(physical, linked, linkType);
  fs.symlinkSync(physical, otherLink, linkType);

  configureUserDataDir(linked);
  const occupancy = await acquireHostAdmission(physical, {
    async verifyRetirement() {}, async fenceDatabases() {}, assertWritable() {},
  }, true);
  cleanup.push(occupancy.release);
  const admission = occupancy.admission!;
  const abort = new AbortController();
  const authority = {
    lease: {
      profile: admission.profile,
      assertCurrent: admission.assertCurrent,
      assertDeliveryCurrent: admission.assertCurrent,
    },
    signal: abort.signal,
    assertWritable() {},
    assertCallerCurrent() {},
  };
  const owner = createLspSettingsOwner(() => linked, { info() {}, warn() {} }, 'host');
  const writer = owner.captureWriter(authority);
  writer.writeLspModeEnabled(true);
  expect(JSON.parse(fs.readFileSync(path.join(physical, 'lsp-mode-settings.json'), 'utf8'))).toEqual({ enabled: true });
  expect(fs.readdirSync(physical).filter(name => name.endsWith('.tmp'))).toEqual([]);

  const unapprovedOwner = createLspSettingsOwner(() => otherLink, { info() {}, warn() {} }, 'host');
  expect(() => unapprovedOwner.captureWriter(authority)).toThrow('directory changed');

  fs.unlinkSync(linked);
  fs.symlinkSync(alternate, linked, linkType);
  expect(() => writer.writeLspModeEnabled(false)).toThrow('directory changed');
  expect(JSON.parse(fs.readFileSync(path.join(physical, 'lsp-mode-settings.json'), 'utf8'))).toEqual({ enabled: true });
  expect(fs.existsSync(path.join(alternate, 'lsp-mode-settings.json'))).toBe(false);
});

it('rejects a previously captured writer when an approved linked userData target directory is replaced', async () => {
  const previousUserDataDir = getUserDataDir();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-linked-replace-')));
  cleanup.push(() => {
    configureUserDataDir(previousUserDataDir);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const physical = path.join(root, 'physical-profile');
  const moved = path.join(root, 'moved-profile');
  const linked = path.join(root, 'linked-profile');
  fs.mkdirSync(physical, { recursive: true });
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(physical, linked, linkType);

  configureUserDataDir(linked);
  const occupancy = await acquireHostAdmission(physical, {
    async verifyRetirement() {}, async fenceDatabases() {}, assertWritable() {},
  }, true);
  cleanup.push(occupancy.release);
  const admission = occupancy.admission!;
  const abort = new AbortController();
  const authority = {
    lease: {
      profile: admission.profile,
      assertCurrent: admission.assertCurrent,
      assertDeliveryCurrent: admission.assertCurrent,
    },
    signal: abort.signal,
    assertWritable() {},
    assertCallerCurrent() {},
  };
  const owner = createLspSettingsOwner(() => linked, { info() {}, warn() {} }, 'host');
  const writer = owner.captureWriter(authority);

  fs.renameSync(physical, moved);
  fs.mkdirSync(physical, { recursive: true });
  expect(() => writer.writeLspModeEnabled(true)).toThrow('directory changed');
  expect(fs.existsSync(path.join(physical, 'lsp-mode-settings.json'))).toBe(false);
  expect(fs.existsSync(path.join(moved, 'lsp-mode-settings.json'))).toBe(false);
});
