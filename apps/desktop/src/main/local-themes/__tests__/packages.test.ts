import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import sharp from 'sharp';
import { nativeImage } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const home = vi.hoisted(() => ({ value: '' }));
const task = vi.hoisted(() => ({ owner: 'owner-a', pending: false, refresh: vi.fn() }));
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return { ...actual, default: { ...actual, homedir: () => home.value } };
});
vi.mock('../../logger', () => ({ createLogger: () => log }));
vi.mock('../../appSessionState', () => ({ activeOwnerScopeKey: () => task.owner, isAppSessionBoundaryPending: () => task.pending }));
vi.mock('../../app-settings/preferences', () => ({ manageAppPreferences: task.refresh }));

import { inspectCindyFile } from '../../cindy-files/cindyFilesCore';
import { getLocalThemesDir, loadLocalThemes, loadLocalThemesSync, resetLocalThemesMigrationForTest } from '../loader';
import { installThemePackage, readThemePackageResource, removeInstalledTheme } from '../packages';
import { importThemePackageFromTask } from '../agent';
import { LOCAL_THEME_ID_MAX_LENGTH, LOCAL_THEME_SUFFIX } from '../../../shared/local-themes';
import * as atomicWrites from '../../utils/atomicWriteFile';

let root: string;
const light = { id: 'mist-light', name: 'Mist', type: 'light', family: 'mist', colors: { surface: '#fafafa' }, brand: { icon: 'assets/icon.png' } };
const dark = { ...light, id: 'mist-dark', type: 'dark', colors: { surface: '#181b20' } };
const icon = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64');

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-theme-package-')));
  home.value = path.join(root, 'home');
  resetLocalThemesMigrationForTest();
  task.owner = 'owner-a';
  task.pending = false;
  task.refresh.mockReset().mockResolvedValue({ value: { theme: 'system', themeFamily: 'cindy' } });
  log.info.mockReset();
  log.warn.mockReset();
});

describe('theme imports from a Cindy task', () => {
  const guards = () => ({ assertCurrent: async () => {}, assertCurrentSync: () => {}, authorizePath: vi.fn(async () => ({ allowed: true as const })) });

  it('imports relative task files, returns usable family IDs and confirms the current renderer refresh', async () => {
    await packageFile();
    const access = guards();
    const result = await importThemePackageFromTask({ filePath: 'mist.cindy', workingDir: root }, access);
    expect(result).toMatchObject({ ok: true, scope: 'local', status: 'installed', refreshed: true, names: ['Mist'],
      current: { theme: 'system', themeFamily: 'cindy' },
      themes: [expect.objectContaining({ id: 'mist-light-local', themeFamily: 'mist-local' }), expect.objectContaining({ id: 'mist-dark-local', themeFamily: 'mist-local' })] });
    expect(task.refresh).toHaveBeenCalledExactlyOnceWith('refresh-themes');
    expect(loadLocalThemesSync().themes).toHaveLength(2);
    expect(access.authorizePath).not.toHaveBeenCalled();
  });

  it('does not treat plugin packages as themes or refresh after rejected imports', async () => {
    const zip = new JSZip();
    zip.file('ghost.json', JSON.stringify({ id: 'plugin' }));
    const source = path.join(root, 'plugin.cindy');
    fs.writeFileSync(source, await zip.generateAsync({ type: 'nodebuffer' }));
    expect(await importThemePackageFromTask({ filePath: source, workingDir: root }, guards()))
      .toMatchObject({ ok: false, errorCode: 'NOT_THEME_PACKAGE' });
    expect(fs.existsSync(getLocalThemesDir())).toBe(false);
    expect(task.refresh).not.toHaveBeenCalled();
  });

  it('reports an installed theme separately when the renderer cannot confirm refresh', async () => {
    await packageFile();
    task.refresh.mockRejectedValueOnce(new Error('Window unavailable'));
    expect(await importThemePackageFromTask({ filePath: 'mist.cindy', workingDir: root }, guards()))
      .toMatchObject({ ok: true, status: 'installed', refreshed: false });
    expect(loadLocalThemesSync().themes).toHaveLength(2);
  });

  it('uses the original outside-file grant and rejects a revoked task before publication', async () => {
    await packageFile();
    const workdir = path.join(root, 'work');
    fs.mkdirSync(workdir);
    const denied = guards();
    denied.authorizePath.mockResolvedValueOnce({ allowed: false, reason: 'denied' } as never);
    expect(await importThemePackageFromTask({ filePath: path.join(root, 'mist.cindy'), workingDir: workdir }, denied))
      .toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(fs.existsSync(getLocalThemesDir())).toBe(false);
    const access = guards();
    access.assertCurrentSync = () => {
      const packages = path.join(getLocalThemesDir(), '.packages');
      if (fs.existsSync(packages) && fs.readdirSync(packages).some(name => name.startsWith('.staging-')))
        throw new Error('Task revoked');
    };
    await expect(importThemePackageFromTask({ filePath: 'mist.cindy', workingDir: root }, access)).rejects.toThrow('Task revoked');
    expect(loadLocalThemesSync().themes).toEqual([]);
    expect(task.refresh).not.toHaveBeenCalled();
  });
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

async function packageFile(themes: unknown[] = [light, dark], assets: Record<string, Buffer> = { 'assets/icon.png': icon }, options: { formatVersion?: number; resources?: unknown[] } = {}) {
  const zip = new JSZip();
  const names = themes.map((_, i) => `themes/${i}.json`);
  zip.file('wrapped/cindy.json', JSON.stringify({ formatVersion: 1, type: 'theme', themes: names, ...options }));
  themes.forEach((theme, i) => zip.file(`wrapped/${names[i]}`, JSON.stringify(theme)));
  for (const [name, bytes] of Object.entries(assets)) zip.file(`wrapped/${name}`, bytes);
  const file = path.join(root, 'mist.cindy');
  fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  const inspected = await inspectCindyFile(file);
  if (inspected.type !== 'theme') throw new Error('Expected theme package');
  return inspected;
}

describe('theme package installation and loading', () => {
  it('lists installed themes without opening binary appearance resources', async () => {
    const font = fs.readFileSync(new URL('../../../../resources/system-skills/cindy-plugin-creator/references/examples/interactive-pages/host-ui/assets/JetBrainsMono-Regular.ttf', import.meta.url));
    const inspected = await packageFile([{ ...light, appearance: { bodyFont: { resource: 'asset:body' } } }],
      { 'assets/icon.png': icon, 'assets/body.ttf': font },
      { formatVersion: 2, resources: [{ id: 'body', kind: 'font', path: 'assets/body.ttf' }] });
    await installThemePackage(inspected, getLocalThemesDir());
    const file = path.join(getLocalThemesDir(), '.packages', inspected.packageSha256, 'assets/body.ttf');
    fs.writeFileSync(file, Buffer.alloc(font.length));
    const open = vi.spyOn(fs, 'openSync');
    const result = loadLocalThemesSync();
    expect(result.themes.map(theme => theme.id)).toEqual(['mist-light-local']);
    expect(result.diagnostics).toEqual([]);
    expect(open.mock.calls.some(([opened]) => opened === file)).toBe(false);
  });

  it('skips package file I/O when the existing directory scan has no packages', () => {
    fs.mkdirSync(getLocalThemesDir(), { recursive: true });
    const realpath = vi.spyOn(fs, 'realpathSync'), lstat = vi.spyOn(fs, 'lstatSync');
    expect(loadLocalThemesSync()).toMatchObject({ success: true, themes: [], diagnostics: [] });
    expect(realpath).not.toHaveBeenCalled();
    expect(lstat).not.toHaveBeenCalled();
  });

  it('bounds brand decoding and releases cached bounds for removed packages', async () => {
    const inspected = await packageFile();
    await installThemePackage(inspected, getLocalThemesDir());
    const decodePath = vi.spyOn(nativeImage, 'createFromPath'), decodeBytes = vi.spyOn(nativeImage, 'createFromBuffer');
    const decoded = () => decodePath.mock.calls.length + decodeBytes.mock.calls.length;
    const index = path.join(getLocalThemesDir(), '.packages', 'installed.json');
    const original = fs.readFileSync(index);
    loadLocalThemesSync(); expect(decoded()).toBe(1);
    loadLocalThemesSync(); expect(decoded()).toBe(1);
    fs.writeFileSync(index, JSON.stringify({ formatVersion: 1, themes: [] }));
    loadLocalThemesSync();
    fs.writeFileSync(index, original);
    loadLocalThemesSync(); expect(decoded()).toBe(2);
    fs.truncateSync(path.join(getLocalThemesDir(), '.packages', inspected.packageSha256, 'assets/icon.png'), 20 * 1024 * 1024 + 1);
    expect(loadLocalThemesSync().themes).toHaveLength(2);
    expect(decoded()).toBe(2);
  });
  it('loads complete v2 appearance without rewriting authored documents', async () => {
    const appearance = { uiFont: { family: 'Inter', size: 15 }, terminalFont: { family: 'Menlo', size: 14 },
      bodyFont: { resource: 'asset:body', size: 16 }, wallpaper: { resource: 'asset:bg', visibility: 0.4 },
      reading: { bodyLineHeight: 1.8 }, contentStyle: { messageGap: 12 }, density: 0.9, motion: 0.5 };
    const font = fs.readFileSync(new URL('../../../../resources/system-skills/cindy-plugin-creator/references/examples/interactive-pages/host-ui/assets/JetBrainsMono-Regular.ttf', import.meta.url));
    const background = await sharp({ create: { width: 1, height: 1, channels: 4, background: '#808080' } }).png().toBuffer();
    const theme = { ...light, appearance };
    const inspected = await packageFile([theme], { 'assets/icon.png': icon, 'assets/bg.png': background, 'assets/body.ttf': font },
      { formatVersion: 2, resources: [{ id: 'body', kind: 'font', path: 'assets/body.ttf' }, { id: 'bg', kind: 'image', path: 'assets/bg.png' }] });
    await installThemePackage(inspected, getLocalThemesDir());
    expect(loadLocalThemesSync().themes[0]).toMatchObject({ appearance });
    expect((await loadLocalThemes()).themes).toEqual(loadLocalThemesSync().themes);
    const dir = path.join(getLocalThemesDir(), '.packages', inspected.packageSha256);
    expect(fs.readFileSync(path.join(dir, 'themes/0.json'), 'utf8')).toBe(JSON.stringify(theme));
    expect(fs.readFileSync(path.join(dir, 'assets/body.ttf')).equals(font)).toBe(true);
    const alias = path.join(root, 'theme-root-alias');
    fs.symlinkSync(getLocalThemesDir(), alias, process.platform === 'win32' ? 'junction' : 'dir');
    const originalRealpath = fs.realpathSync;
    const legacyRealpath = vi.spyOn(fs, 'realpathSync').mockImplementation(((...args: Parameters<typeof fs.realpathSync>) => {
      const resolved = originalRealpath(...args);
      return typeof args[0] === 'string' && args[0].startsWith(alias) ? args[0] : resolved;
    }) as typeof fs.realpathSync);
    Object.assign(legacyRealpath, { native: originalRealpath.native });
    try {
      expect((await readThemePackageResource(alias, light.id, 'asset:body')).bytes.equals(font)).toBe(true);
    } finally { legacyRealpath.mockRestore(); }
    expect((await readThemePackageResource(getLocalThemesDir(), light.id, 'asset:body')).bytes.equals(font)).toBe(true);
    await expect(readThemePackageResource(getLocalThemesDir(), light.id, 'asset:undeclared')).rejects.toThrow();
    const open = vi.spyOn(fs, 'openSync');
    expect((await readThemePackageResource(getLocalThemesDir(), light.id, 'asset:body')).bytes.equals(font)).toBe(true);
    expect(open.mock.calls.some(([file]) => file === path.join(dir, 'assets/body.ttf'))).toBe(false);
  });

  it('rejects a brand image beyond the pixel budget before publishing its package', async () => {
    const image = await sharp({ create: { width: 3000, height: 3000, channels: 4, background: '#ffffff' } }).png().toBuffer();
    const inspected = await packageFile([light], { 'assets/icon.png': image });
    await expect(installThemePackage(inspected, getLocalThemesDir())).rejects.toMatchObject({ code: 'invalid' });
    expect(fs.existsSync(path.join(getLocalThemesDir(), '.packages'))).toBe(false);
  });

  it.each([
    [{ bodyFont: { resource: 'asset:missing' } }, []],
    [{ bodyFont: { resource: 'asset:bg' } }, [{ id: 'bg', kind: 'image', path: 'assets/icon.png' }]],
    [{ wallpaper: { resource: 'library:private.png' } }, []],
    [{ density: 99 }, []],
    [{ motion: -1 }, []],
    [{ terminalFont: { weight: 600 } }, []],
    [{ terminalFont: { style: 'italic' } }, []],
    [{ arbitraryCss: 'body { display:none }' }, []],
    [{ bodyFont: { resource: 'asset:font' } }, [{ id: 'font', kind: 'font', path: 'assets/icon.png' }]],
  ])('rejects invalid v2 appearance or resource types before publication: %j', async (appearance, resources) => {
    const inspected = await packageFile([{ ...light, appearance }], { 'assets/icon.png': icon }, { formatVersion: 2, resources });
    await expect(installThemePackage(inspected, getLocalThemesDir())).rejects.toMatchObject({ code: 'invalid' });
    expect(fs.existsSync(path.join(getLocalThemesDir(), '.packages'))).toBe(false);
  });

  it('loads v2 decorations and ignores slots this client does not know', async () => {
    const hover = { placement: 'underline', viewBox: [0, 0, 120, 8], paths: ['M0 4 Q30 0 60 4 T120 4'], tile: true, color: 'accent', revealMs: 160 };
    const selected = { placement: 'frame', viewBox: [0, 0, 48, 34], paths: ['M9 2 Q24 1 39 2 Q46 2 46 9 L46 25 Q46 32 39 32 L9 32 Q2 32 2 25 L2 9 Q2 2 9 2'], slice: 9, glideMs: 230 };
    const signature = { viewBox: [0, 0, 200, 60], lines: ['M10 40 C40 10 60 50 90 20'], lineWidth: 3, writeMs: 1200 };
    const theme = { ...light, decorations: { row: { hover: { ...hover, wobble: 'future' }, selected }, signature, sticker: { at: 'corner' } } };
    await installThemePackage(await packageFile([theme], { 'assets/icon.png': icon }, { formatVersion: 2 }), getLocalThemesDir());
    expect(loadLocalThemesSync().themes[0].decorations).toEqual({ row: { hover, selected }, signature });
    expect((await loadLocalThemes()).themes).toEqual(loadLocalThemesSync().themes);
  });

  const selection = { style: 'wavy-underline', color: '#e8618c' };
  const frame = { placement: 'frame', viewBox: [0, 0, 40, 40], paths: ['M0 0 L40 40'], slice: 12 };
  it.each([
    [{ row: { hover: { placement: 'underline', viewBox: [0, 0, 10, 4], paths: ['M0 2"/><script>'] }, selected: frame } }, { row: { selected: frame } }],
    [{ row: { selected: { ...frame, slice: 20 } }, selection }, { selection }],
    [{ row: { hover: { ...frame, glideMs: 200 }, selected: frame } }, { row: { selected: frame } }],
    [{ row: { selected: { ...frame, glideMs: 401 } }, selection }, { selection }],
    [{ row: { hover: { ...frame, placement: 'corner' } }, selection }, { selection }],
    [{ composer: { rest: { ...frame, placement: undefined, outset: 99 } }, selection }, { selection }],
    [{ composer: { rest: { viewBox: [0, 0, 4096, 40], paths: ['M0 0 L40 40'], slice: 8 } }, selection }, { selection }],
    [{ selection: { style: ['highlight'], background: '#ffcc00' }, row: { selected: frame } }, { row: { selected: frame } }],
    [{ signature: { viewBox: [0, 0, 10, 10], fill: ['M0 0 L10 10 Z'], writeMs: 800 }, selection }, { selection }],
    [{ signature: { viewBox: [0, 0, 10, 10], lines: ['M0 0 L10 10'], pen: [{ d: 'M0 0 L10 10', delayMs: 1000, durationMs: 900 }] }, selection }, { selection }],
    [{ signature: { viewBox: [0, 0, 10, 10], lines: ['M0 0 L10 10'], color: 'url(x)' }, selection }, { selection }],
  ])('drops only the invalid decoration slot: %j', async (decorations, expected) => {
    await installThemePackage(await packageFile([{ ...light, decorations }], { 'assets/icon.png': icon }, { formatVersion: 2 }), getLocalThemesDir());
    expect(loadLocalThemesSync().themes[0].decorations).toEqual(expected);
  });

  it.each([{ selection }, { selection: { style: 'bogus' } }, { futureSlot: {} }, {}, null])('rejects decorations %j in a v1 package before publication', async (decorations) => {
    const inspected = await packageFile([{ ...light, decorations }], { 'assets/icon.png': icon }, { formatVersion: 1 });
    await expect(installThemePackage(inspected, getLocalThemesDir())).rejects.toMatchObject({ code: 'invalid' });
    expect(fs.existsSync(path.join(getLocalThemesDir(), '.packages'))).toBe(false);
  });

  it('keeps an already-installed v1 package that carries a decorations key, ignoring it', async () => {
    const inspected = await packageFile();
    await installThemePackage(inspected, getLocalThemesDir());
    const themePath = path.join(getLocalThemesDir(), '.packages', inspected.packageSha256, 'themes/0.json');
    const authored = JSON.parse(fs.readFileSync(themePath, 'utf8'));
    fs.writeFileSync(themePath, JSON.stringify({ ...authored, decorations: { selection } }));

    const loaded = loadLocalThemesSync();
    expect(loaded.diagnostics).toEqual([]);
    expect(loaded.themes.map(theme => theme.id)).toEqual(['mist-light-local', 'mist-dark-local']);
    expect(loaded.themes[0].decorations).toBeUndefined();
  });

  it('loads both variants and local assets, preserves old themes, and repeats without duplication', async () => {
    const dir = getLocalThemesDir();
    fs.mkdirSync(dir, { recursive: true });
    const legacy = JSON.stringify({ ...light, id: 'unrelated', family: 'unrelated', brand: undefined,
      appearance: { unknown: true, density: 99 }, decorations: { selection: { style: 'wavy-underline' } } }, null, 4) + '\n';
    fs.writeFileSync(path.join(dir, 'old.json'), legacy);
    const inspected = await packageFile();
    expect(await installThemePackage(inspected, dir)).toEqual(['Mist']);
    expect(await installThemePackage(inspected, dir)).toEqual(['Mist']);
    const result = await loadLocalThemes();
    expect(result.diagnostics).toEqual([]);
    expect(result.themes).toHaveLength(3);
    expect(result.themes.find(theme => theme.id === 'unrelated-local')).toEqual({
      id: 'unrelated-local', name: 'Mist', type: 'light', family: 'unrelated', colors: light.colors,
    });
    const added = result.themes.filter(theme => theme.id !== 'unrelated-local');
    expect(new Set(added.map(theme => theme.family)).size).toBe(1);
    expect(added[0].family).toBe('mist');
    expect(added.map(theme => theme.type)).toEqual(['light', 'dark']);
    expect(fs.readFileSync(added[0].brand!.icon!)).toEqual(icon);
    expect(fs.readFileSync(path.join(dir, 'old.json'), 'utf8')).toBe(legacy);
    expect(fs.readdirSync(path.join(dir, '.packages')).filter(name => /^[a-f0-9]{64}$/.test(name))).toEqual([inspected.packageSha256]);
    const installed = path.dirname(path.dirname(added[0].brand!.icon!));
    expect(fs.readFileSync(path.join(installed, 'themes/0.json'), 'utf8')).toBe(JSON.stringify(light));
    expect(loadLocalThemesSync()).toEqual(result);

    const movedHome = path.join(root, 'other-home');
    fs.cpSync(home.value, movedHome, { recursive: true });
    home.value = movedHome;
    const moved = loadLocalThemesSync();
    expect(moved.themes.map(theme => theme.id)).toEqual(result.themes.map(theme => theme.id));
    const movedTheme = moved.themes.find(theme => theme.id === 'mist-light-local')!;
    expect(movedTheme.brand!.icon).toContain(movedHome);
    expect(fs.readFileSync(movedTheme.brand!.icon!)).toEqual(icon);
  });

  it('accepts the longest theme id that can still be removed and rejects one character more before publication', async () => {
    const dir = getLocalThemesDir();
    const longest = 'a'.repeat(LOCAL_THEME_ID_MAX_LENGTH - LOCAL_THEME_SUFFIX.length);
    await installThemePackage(await packageFile([{ ...light, id: longest, family: undefined, brand: undefined }]), dir);
    expect(await removeInstalledTheme(`${longest}${LOCAL_THEME_SUFFIX}`, dir)).toMatchObject({ success: true });

    const tooLong = `${longest}a`;
    await expect(installThemePackage(await packageFile([{ ...light, id: tooLong, family: undefined, brand: undefined }]), dir))
      .rejects.toMatchObject({ code: 'invalid' });
    expect(fs.existsSync(path.join(dir, '.packages', 'installed.json')) && fs.readFileSync(path.join(dir, '.packages', 'installed.json'), 'utf8')).not.toContain(tooLong);
  });

  it('installs a package with unusable color values and loads it, then and later, without them', async () => {
    const mixed = { surface: '#fafafa', 'text-primary': '#fff;', 'code-bg': 'url(a.png)' };
    const inspected = await packageFile([{ ...light, colors: mixed }, { ...dark, colors: { ...mixed, surface: '#181b20' } }]);
    await installThemePackage(inspected, getLocalThemesDir());
    const expected = [{ surface: '#fafafa' }, { surface: '#181b20' }];
    for (const loaded of [loadLocalThemesSync(), await loadLocalThemes(), loadLocalThemesSync({ passive: true })]) {
      expect(loaded.themes.map(theme => theme.colors)).toEqual(expected);
      expect(loaded.themes.every(theme => !('ignoredColors' in theme))).toBe(true);
      expect(loaded.diagnostics.map(entry => entry.error)).toEqual(Array(2).fill(
        'Ignored 2 unsupported color value(s); defaults apply: text-primary, code-bg'));
    }
  });

  it('checks color values of an already-installed package when it is read', async () => {
    const inspected = await packageFile();
    await installThemePackage(inspected, getLocalThemesDir());
    const themePath = path.join(getLocalThemesDir(), '.packages', inspected.packageSha256, 'themes/0.json');
    fs.writeFileSync(themePath, JSON.stringify({ ...light, colors: { ...light.colors, 'text-primary': '#fff}' } }));
    const loaded = loadLocalThemesSync();
    expect(loaded.themes.map(theme => theme.colors)).toEqual([light.colors, dark.colors]);
    expect(loaded.diagnostics).toHaveLength(1);
  });

  it('updates matching IDs and their assets without changing identity or unrelated themes', async () => {
    const dir = getLocalThemesDir();
    await installThemePackage(await packageFile(), dir);
    const before = loadLocalThemesSync().themes;
    const replacement = Buffer.concat([icon, Buffer.from('new-image')]);
    await installThemePackage(await packageFile([{ ...light, name: 'Mist Updated', colors: { surface: '#abcdef' } }], { 'assets/icon.png': replacement }), dir);
    const after = loadLocalThemesSync().themes;
    expect(after).toHaveLength(2);
    expect(after.map(theme => theme.id).sort()).toEqual(before.map(theme => theme.id).sort());
    const updated = after.find(theme => theme.id === 'mist-light-local')!;
    expect(updated.family).toBe('mist');
    expect(updated.name).toBe('Mist Updated');
    expect(updated.colors.surface).toBe('#abcdef');
    expect(fs.readFileSync(updated.brand!.icon!)).toEqual(replacement);
    expect(after.find(theme => theme.id === 'mist-dark-local')).toEqual(before.find(theme => theme.id === 'mist-dark-local'));
    expect((await loadLocalThemes()).themes).toEqual(after);

    await installThemePackage(await packageFile([{ ...light, id: 'different-id', family: 'another-family', name: 'Mist Updated' }]), dir);
    expect(loadLocalThemesSync().themes).toHaveLength(3);
  });

  it('overrides a matching loose theme without rewriting its source file', async () => {
    const dir = getLocalThemesDir();
    fs.mkdirSync(dir, { recursive: true });
    const loose = JSON.stringify({ ...light, brand: undefined }, null, 4) + '\n';
    fs.writeFileSync(path.join(dir, 'old.json'), loose);
    const selectedId = loadLocalThemesSync().themes[0].id;
    await installThemePackage(await packageFile([{ ...light, colors: { surface: '#abcdef' } }]), dir);
    const result = loadLocalThemesSync();
    expect(result.diagnostics).toEqual([]);
    expect(result.themes).toHaveLength(1);
    expect(result.themes[0].id).toBe(selectedId);
    expect(result.themes[0].colors.surface).toBe('#abcdef');
    expect(fs.readFileSync(path.join(dir, 'old.json'), 'utf8')).toBe(loose);
  });

  it('preserves the last installed version when an update is invalid or cancelled', async () => {
    const dir = getLocalThemesDir();
    await installThemePackage(await packageFile(), dir);
    const before = loadLocalThemesSync();
    await expect(installThemePackage(await packageFile([{ ...light, brand: { icon: 'missing.png' } }]), dir)).rejects.toThrow();
    const changed = await packageFile([{ ...light, colors: { surface: '#abcdef' } }]);
    await expect(installThemePackage(changed, dir, () => { throw new Error('Session changed'); })).rejects.toThrow('Session changed');
    expect(loadLocalThemesSync()).toEqual(before);
  });

  it('does not expose new colors or assets when committing an update fails', async () => {
    const dir = getLocalThemesDir();
    await installThemePackage(await packageFile(), dir);
    const before = loadLocalThemesSync();
    const index = path.join(dir, '.packages', 'installed.json');
    const beforeIndex = fs.readFileSync(index);
    vi.spyOn(atomicWrites, 'atomicWriteFileSync').mockImplementation(() => {
      throw Object.assign(new Error('Write failed'), { code: 'EIO' });
    });
    const update = await packageFile([{ ...light, colors: { surface: '#abcdef' } }], { 'assets/icon.png': Buffer.concat([icon, Buffer.from('replacement')]) });
    await expect(installThemePackage(update, dir)).rejects.toThrow('Write failed');
    expect(fs.readFileSync(index)).toEqual(beforeIndex);
    expect(loadLocalThemesSync()).toEqual(before);
    expect(fs.readFileSync(before.themes[0].brand!.icon!)).toEqual(icon);
  });

  it('serializes concurrent imports without dropping unrelated installed IDs', async () => {
    const dir = getLocalThemesDir();
    const first = await packageFile([light]);
    const second = await packageFile([{ ...light, id: 'other-light', family: 'other' }]);
    await Promise.all([installThemePackage(first, dir), installThemePackage(second, dir)]);
    expect(loadLocalThemesSync().themes.map(theme => theme.id).sort()).toEqual(['mist-light-local', 'other-light-local']);
  });

  it.each([
    [{ ...light, colors: { surface: 1 } }],
    [{ ...light, brand: { icon: '/author/icon.png' } }],
    [{ ...light, brand: { icon: '../outside.png' } }],
    [{ ...light, brand: { icon: 'missing.png' } }],
    [{ ...light, appearance: { density: 0.9 } }],
    [light, light],
    [light, { ...light, id: 'other' }],
  ])('rejects invalid or ambiguous themes before publishing: %j', async (...themes) => {
    const dir = getLocalThemesDir();
    await expect(installThemePackage(await packageFile(themes), dir)).rejects.toMatchObject({ code: 'invalid' });
    expect(fs.existsSync(path.join(dir, '.packages'))).toBe(false);
  });

  it('does not load staging directories or publish after the initiating session ends', async () => {
    const dir = getLocalThemesDir();
    const inspected = await packageFile();
    const assertCurrent = () => {
      if (fs.existsSync(path.join(dir, '.packages')) && fs.readdirSync(path.join(dir, '.packages')).some(name => name.startsWith('.staging-'))) {
        expect(loadLocalThemesSync().themes).toEqual([]);
        throw new Error('Session changed');
      }
    };
    await expect(installThemePackage(inspected, dir, assertCurrent)).rejects.toThrow('Session changed');
    expect(fs.readdirSync(path.join(dir, '.packages'))).toEqual([]);
    expect(loadLocalThemesSync().themes).toEqual([]);
  });

  it('rejects oversized theme output and cannot load assets replaced by out-of-package links', async () => {
    const dir = getLocalThemesDir();
    await expect(installThemePackage(await packageFile([{ ...light, name: 'x'.repeat(1024 * 1024) }]), dir)).rejects.toMatchObject({ code: 'invalid' });
    const inspected = await packageFile();
    await installThemePackage(inspected, dir);
    const asset = loadLocalThemesSync().themes[0].brand!.icon!;
    const outside = path.join(root, 'outside.png');
    fs.writeFileSync(outside, icon);
    fs.unlinkSync(asset);
    fs.symlinkSync(outside, asset);
    const result = loadLocalThemesSync();
    expect(result.themes).toEqual([]);
    expect(result.diagnostics).toHaveLength(1);
    await expect(installThemePackage(inspected, dir)).rejects.toThrow();
    expect(fs.readFileSync(outside)).toEqual(icon);
  });

  const packagesDir = () => path.join(getLocalThemesDir(), '.packages');
  const installedEntries = (hash: string) => fs.readdirSync(packagesDir()).filter(name => name === hash || name.startsWith('.')).sort();

  it.each<[string, (dir: string) => void]>([
    ['a missing asset', dir => fs.unlinkSync(path.join(dir, 'assets/icon.png'))],
    ['a missing manifest', dir => fs.unlinkSync(path.join(dir, 'cindy.json'))],
    ['a missing directory', dir => fs.rmSync(path.join(dir, 'themes'), { recursive: true })],
    ['a truncated theme', dir => fs.truncateSync(path.join(dir, 'themes/0.json'), 5)],
    ['same-size corrupt bytes', dir => fs.writeFileSync(path.join(dir, 'assets/icon.png'), Buffer.alloc(icon.length))],
    ['an oversized file', dir => fs.appendFileSync(path.join(dir, 'themes/1.json'), 'garbage')],
    ['a directory in place of a file', dir => {
      fs.unlinkSync(path.join(dir, 'assets/icon.png'));
      fs.mkdirSync(path.join(dir, 'assets/icon.png'));
    }],
  ])('restores %s when the same intact package is imported again', async (_damage, breakPackage) => {
    const dir = getLocalThemesDir();
    const inspected = await packageFile();
    await installThemePackage(inspected, dir);
    const before = loadLocalThemesSync();
    const index = fs.readFileSync(path.join(packagesDir(), 'installed.json'));
    const target = path.join(packagesDir(), inspected.packageSha256);
    breakPackage(target);

    const again = await inspectCindyFile(path.join(root, 'mist.cindy'));
    if (again.type !== 'theme') throw new Error('Expected theme package');
    expect(again.packageSha256).toBe(inspected.packageSha256);
    expect(await installThemePackage(again, dir)).toEqual(['Mist']);

    expect(fs.readFileSync(path.join(target, 'themes/0.json'), 'utf8')).toBe(JSON.stringify(light));
    expect(fs.readFileSync(path.join(target, 'themes/1.json'), 'utf8')).toBe(JSON.stringify(dark));
    expect(fs.readFileSync(path.join(target, 'assets/icon.png'))).toEqual(icon);
    const restored = loadLocalThemesSync();
    expect(restored.diagnostics).toEqual([]);
    expect(restored.themes).toEqual(before.themes.map(theme => ({ ...theme, brandRevisions: expect.any(Object) })));
    expect(fs.readFileSync(path.join(packagesDir(), 'installed.json'))).toEqual(index);
    expect(installedEntries(inspected.packageSha256)).toEqual([inspected.packageSha256]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it.each(['assets/icon.png', 'assets', 'extra', '.'])('refuses to repair a damaged package whose %s is a link', async (linked) => {
    const dir = getLocalThemesDir();
    const inspected = await packageFile();
    await installThemePackage(inspected, dir);
    const target = path.join(packagesDir(), inspected.packageSha256);
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'icon.png'), 'private');
    fs.truncateSync(path.join(target, 'themes/0.json'), 5);
    const link = path.join(target, linked);
    const destination = linked === 'assets/icon.png' ? path.join(outside, 'icon.png') : outside;
    fs.rmSync(link, { recursive: true, force: true });
    fs.symlinkSync(destination, link, process.platform === 'win32' && destination === outside ? 'junction' : undefined);

    await expect(installThemePackage(inspected, dir)).rejects.toMatchObject({ code: 'invalid' });

    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readdirSync(outside)).toEqual(['icon.png']);
    expect(fs.readFileSync(path.join(outside, 'icon.png'), 'utf8')).toBe('private');
    expect(installedEntries(inspected.packageSha256)).toEqual([inspected.packageSha256]);
  });

  it('puts the damaged directory back when its replacement cannot be published', async () => {
    const dir = getLocalThemesDir();
    const inspected = await packageFile();
    await installThemePackage(inspected, dir);
    const target = path.join(packagesDir(), inspected.packageSha256);
    fs.unlinkSync(path.join(target, 'assets/icon.png'));
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.basename(String(from)).startsWith('.staging-')) throw Object.assign(new Error('Write failed'), { code: 'EIO' });
      rename(from, to);
    });
    await expect(installThemePackage(inspected, dir)).rejects.toThrow('Write failed');
    expect(fs.readdirSync(path.join(target, 'themes')).sort()).toEqual(['0.json', '1.json']);
    expect(installedEntries(inspected.packageSha256)).toEqual([inspected.packageSha256]);
    spy.mockRestore();
    expect(await installThemePackage(inspected, dir)).toEqual(['Mist']);
    expect(loadLocalThemesSync().themes).toHaveLength(2);
  });

  it('keeps the publish error and logs only codes when restoring the damaged package also fails', async () => {
    const dir = getLocalThemesDir();
    const inspected = await packageFile();
    await installThemePackage(inspected, dir);
    const target = path.join(packagesDir(), inspected.packageSha256);
    fs.unlinkSync(path.join(target, 'assets/icon.png'));
    const publishError = Object.assign(new Error(`Cannot publish ${target}`), { code: 'EIO' });
    const rollbackError = Object.assign(new Error(`Cannot restore ${target}`), { code: 'EPERM' });
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === target) {
        const name = path.basename(String(from));
        if (name.startsWith('.staging-')) throw publishError;
        if (name.startsWith('.damaged-')) throw rollbackError;
      }
      rename(from, to);
    });

    await expect(installThemePackage(inspected, dir)).rejects.toBe(publishError);
    expect(log.warn.mock.calls).toEqual([
      ['Damaged theme package replacement failed stage=publish code=EIO stage=rollback code=EPERM'],
    ]);
  });

  it('leaves the damaged package alone when the session ends or reading fails for another reason', async () => {
    const dir = getLocalThemesDir();
    const inspected = await packageFile();
    await installThemePackage(inspected, dir);
    const target = path.join(packagesDir(), inspected.packageSha256);
    fs.unlinkSync(path.join(target, 'assets/icon.png'));
    await expect(installThemePackage(inspected, dir, () => {
      if (fs.readdirSync(packagesDir()).some(name => name.startsWith('.staging-'))) throw new Error('Session changed');
    })).rejects.toThrow('Session changed');
    expect(fs.existsSync(path.join(target, 'assets/icon.png'))).toBe(false);
    const open = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (file, ...rest) => {
      if (String(file).startsWith(target + path.sep)) throw Object.assign(new Error('Too many files'), { code: 'EMFILE' });
      return open(file, ...rest);
    });
    await expect(installThemePackage(inspected, dir)).rejects.toMatchObject({ code: 'EMFILE' });
    expect(fs.existsSync(path.join(target, 'assets/icon.png'))).toBe(false);
    expect(installedEntries(inspected.packageSha256)).toEqual([inspected.packageSha256]);
  });

  it('logs a controlled warning and still restores when damaged quarantine cleanup fails', async () => {
    const dir = getLocalThemesDir();
    const inspected = await packageFile();
    await installThemePackage(inspected, dir);
    const target = path.join(packagesDir(), inspected.packageSha256);

    fs.unlinkSync(path.join(target, 'assets/icon.png'));
    expect(await installThemePackage(inspected, dir)).toEqual(['Mist']);
    expect(log.warn).not.toHaveBeenCalled();

    fs.unlinkSync(path.join(target, 'assets/icon.png'));
    const fakePath = '/fake/user/home/.cindy/themes/.packages/.damaged-leak';
    const originalRm = fs.promises.rm.bind(fs.promises);
    let rmCalls = 0;
    const rmSpy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (targetPath, options) => {
      if (path.basename(String(targetPath)).startsWith('.damaged-')) {
        rmCalls += 1;
        if (rmCalls === 1) {
          throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${fakePath}'`), { code: 'EBUSY' });
        }
        throw Object.assign(new Error(`Failed removing '${fakePath}' for ${inspected.packageSha256}`), { code: 'bad/code' });
      }
      return originalRm(targetPath, options);
    });

    expect(await installThemePackage(inspected, dir)).toEqual(['Mist']);
    const loaded = loadLocalThemesSync();
    expect(loaded.diagnostics).toEqual([]);
    expect(loaded.themes).toHaveLength(2);
    expect(fs.readFileSync(path.join(target, 'assets/icon.png'))).toEqual(icon);
    expect(log.warn).toHaveBeenCalledTimes(1);
    const [firstCall] = log.warn.mock.calls;
    expect(firstCall).toHaveLength(1);
    const firstMessage = String(firstCall[0]);
    expect(firstMessage).toContain('stage=quarantine-cleanup');
    expect(firstMessage).toContain('code=EBUSY');
    expect(firstMessage).not.toContain(fakePath);
    expect(firstMessage).not.toContain('.damaged-');
    expect(firstMessage).not.toContain(root);
    expect(firstMessage).not.toContain(dir);
    expect(firstMessage).not.toContain(inspected.packageSha256);
    expect(firstMessage).not.toContain('Mist');

    log.warn.mockClear();
    fs.unlinkSync(path.join(target, 'assets/icon.png'));
    expect(await installThemePackage(inspected, dir)).toEqual(['Mist']);
    expect(log.warn).toHaveBeenCalledTimes(1);
    const [secondCall] = log.warn.mock.calls;
    expect(secondCall).toHaveLength(1);
    const secondMessage = String(secondCall[0]);
    expect(secondMessage).toContain('stage=quarantine-cleanup');
    expect(secondMessage).toContain('code=UNKNOWN');
    expect(secondMessage).not.toContain('bad/code');
    expect(secondMessage).not.toContain(fakePath);
    expect(secondMessage).not.toContain(inspected.packageSha256);
    rmSpy.mockRestore();
  });
});

describe('theme package removal', () => {
  const wireId = (id: string) => `${id}-local`;
  const installedIndex = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, '.packages', 'installed.json'), 'utf8'));

  it('recovers when only the backup install index remains before removing a theme', async () => {
    const dir = getLocalThemesDir();
    const inspected = await packageFile();
    await installThemePackage(inspected, dir);
    const packages = path.join(dir, '.packages');
    const index = path.join(packages, 'installed.json');
    const backup = path.join(packages, 'installed.json.bak');

    fs.renameSync(index, backup);
    expect(await removeInstalledTheme(wireId(light.id), dir)).toEqual({
      success: true, id: wireId(light.id), packageRemoved: false,
    });
    expect(installedIndex(dir)).toEqual({
      formatVersion: 1,
      themes: [{ id: dark.id, packageSha256: inspected.packageSha256, themePath: 'themes/1.json' }],
    });
    expect(fs.existsSync(backup)).toBe(false);
    expect(loadLocalThemesSync().themes.map(theme => theme.id)).toEqual([wireId(dark.id)]);

    fs.renameSync(index, backup);
    expect(await removeInstalledTheme(wireId(dark.id), dir)).toEqual({
      success: true, id: wireId(dark.id), packageRemoved: true,
    });
    expect(installedIndex(dir)).toEqual({ formatVersion: 1, themes: [] });
    expect(fs.existsSync(path.join(packages, inspected.packageSha256))).toBe(false);
    expect(loadLocalThemesSync().themes).toEqual([]);
  });

  it('removes one theme from a shared package while keeping the other theme and its package files', async () => {
    const dir = getLocalThemesDir();
    const inspected = await packageFile();
    await installThemePackage(inspected, dir);

    expect(await removeInstalledTheme(wireId(light.id), dir)).toEqual({
      success: true, id: wireId(light.id), packageRemoved: false,
    });

    expect(installedIndex(dir)).toEqual({
      formatVersion: 1,
      themes: [{ id: dark.id, packageSha256: inspected.packageSha256, themePath: 'themes/1.json' }],
    });
    const loaded = loadLocalThemesSync();
    expect(loaded.diagnostics).toEqual([]);
    expect(loaded.themes.map(theme => theme.id)).toEqual([wireId(dark.id)]);
    expect(fs.readFileSync(loaded.themes[0].brand!.icon!)).toEqual(icon);
    expect(fs.existsSync(path.join(dir, '.packages', inspected.packageSha256, 'themes/0.json'))).toBe(true);
  });

  it('removes the shared package directory after its last reference and leaves other packages intact', async () => {
    const dir = getLocalThemesDir();
    const first = await packageFile();
    const second = await packageFile([{ ...light, id: 'other-light', family: 'other' }], { 'assets/icon.png': icon });
    await installThemePackage(first, dir);
    await installThemePackage(second, dir);

    await removeInstalledTheme(wireId(light.id), dir);
    expect(await removeInstalledTheme(wireId(dark.id), dir)).toEqual({
      success: true, id: wireId(dark.id), packageRemoved: true,
    });

    expect(fs.existsSync(path.join(dir, '.packages', first.packageSha256))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.packages', second.packageSha256, 'themes/0.json'))).toBe(true);
    expect(installedIndex(dir)).toEqual({
      formatVersion: 1,
      themes: [{ id: 'other-light', packageSha256: second.packageSha256, themePath: 'themes/0.json' }],
    });
    expect(loadLocalThemesSync().themes.map(theme => theme.id)).toEqual([wireId('other-light')]);
  });

  it('serializes concurrent removals without dropping the remaining reference', async () => {
    const dir = getLocalThemesDir();
    const inspected = await packageFile();
    await installThemePackage(inspected, dir);

    const results = await Promise.all([
      removeInstalledTheme(wireId(light.id), dir),
      removeInstalledTheme(wireId(dark.id), dir),
    ]);

    expect(results).toEqual([
      expect.objectContaining({ success: true }),
      expect.objectContaining({ success: true }),
    ]);
    expect(installedIndex(dir)).toEqual({ formatVersion: 1, themes: [] });
    expect(fs.existsSync(path.join(dir, '.packages', inspected.packageSha256))).toBe(false);
    expect(loadLocalThemesSync().themes).toEqual([]);
  });

  it('keeps the index and package intact when the atomic index update fails', async () => {
    const dir = getLocalThemesDir();
    const inspected = await packageFile();
    await installThemePackage(inspected, dir);
    const index = path.join(dir, '.packages', 'installed.json');
    const before = fs.readFileSync(index);
    const write = vi.spyOn(atomicWrites, 'atomicWriteFileSync').mockImplementation(() => {
      throw Object.assign(new Error('Write failed'), { code: 'EIO' });
    });

    expect(await removeInstalledTheme(wireId(light.id), dir)).toEqual({
      success: false, code: 'THEME_REMOVE_FAILED',
    });

    expect(write).toHaveBeenCalledOnce();
    expect(fs.readFileSync(index)).toEqual(before);
    expect(loadLocalThemesSync().themes).toHaveLength(2);
    expect(fs.existsSync(path.join(dir, '.packages', inspected.packageSha256, 'themes/0.json'))).toBe(true);
  });

  it('reports missing or malformed theme IDs without changing installed files', async () => {
    const dir = getLocalThemesDir();
    const inspected = await packageFile();
    await installThemePackage(inspected, dir);
    const index = path.join(dir, '.packages', 'installed.json');
    const before = fs.readFileSync(index);

    expect(await removeInstalledTheme(wireId('missing'), dir)).toEqual({
      success: false, code: 'THEME_REMOVE_NOT_FOUND',
    });
    expect(await removeInstalledTheme(light.id, dir)).toEqual({
      success: false, code: 'THEME_REMOVE_INVALID',
    });
    expect(await removeInstalledTheme('', dir)).toEqual({
      success: false, code: 'THEME_REMOVE_INVALID',
    });

    expect(fs.readFileSync(index)).toEqual(before);
    expect(fs.existsSync(path.join(dir, '.packages', inspected.packageSha256, 'themes/0.json'))).toBe(true);
  });

  it('refuses to clean up a package directory that has been replaced by a symlink', async () => {
    const dir = getLocalThemesDir();
    const inspected = await packageFile([light]);
    await installThemePackage(inspected, dir);
    const packages = path.join(dir, '.packages');
    const target = path.join(packages, inspected.packageSha256);
    const outside = path.join(root, 'outside-package');
    fs.renameSync(target, outside);
    fs.symlinkSync(outside, target, process.platform === 'win32' ? 'junction' : 'dir');

    expect(await removeInstalledTheme(wireId(light.id), dir)).toEqual({
      success: false, code: 'THEME_REMOVE_FAILED',
    });
    expect(fs.existsSync(path.join(outside, 'themes/0.json'))).toBe(true);
    expect(installedIndex(dir).themes).toHaveLength(1);
  });
});
