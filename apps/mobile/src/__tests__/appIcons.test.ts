import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_ICONS, appIconAlternateName } from '@cindy/maker-shared';

const native = vi.hoisted(() => ({
  module: null as null | { getState: () => Promise<unknown>; setIcon: (name: string | null) => Promise<void> },
}));
const platform = vi.hoisted(() => ({ OS: 'ios' }));
const shortcuts = vi.hoisted(() => ({
  readCatalog: vi.fn<() => string | null>(() => null),
  writeCatalog: vi.fn<(json: string) => boolean>(() => true),
}));
vi.mock('react-native', () => ({ Platform: platform }));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name: string) => name === 'CindyShortcuts' ? shortcuts : native.module,
}));

import { applyAppIcon, readAppIconState } from '@/platform/appIcon';

const require = createRequire(import.meta.url);
type AlternateIcon = {
  name: string;
  light: string;
  dark: string | null;
  android: { resource: string; legacy: string; layer: string };
};
type ManifestElement = {
  $: Record<string, string>;
  'intent-filter'?: Array<Record<string, ManifestElement[]>>;
  'meta-data'?: ManifestElement[];
};
type Manifest = {
  manifest: {
    $: Record<string, string>;
    application: Array<ManifestElement & { activity: ManifestElement[]; 'activity-alias'?: ManifestElement[] }>;
  };
};
const { configureLauncherAliases, readAlternateIcons, writeAndroidIcons, writeIconSets } =
  require('../../plugins/with-app-icons.js') as {
    configureLauncherAliases: (manifest: Manifest, icons: AlternateIcon[]) => Manifest;
    readAlternateIcons: () => AlternateIcon[];
    writeAndroidIcons: (resDir: string, icons: AlternateIcon[]) => void;
    writeIconSets: (catalogDir: string, icons: AlternateIcon[]) => void;
  };

const alternates = APP_ICONS.map(appIconAlternateName).filter((name): name is string => name !== null);
const state = (overrides: Record<string, unknown>) => ({
  supported: true,
  current: null,
  available: alternates,
  darkArtwork: true,
  ...overrides,
});

afterEach(() => {
  native.module = null;
  platform.OS = 'ios';
  vi.clearAllMocks();
});

describe('app icon state', () => {
  it('hides the setting without the native module or on devices that cannot switch', async () => {
    expect(await readAppIconState()).toBeNull();
    native.module = { getState: async () => state({ supported: false }), setIcon: vi.fn() };
    expect(await readAppIconState()).toBeNull();
  });

  it('offers only the icons compiled into the installed build', async () => {
    const [kept] = alternates;
    native.module = { getState: async () => state({ available: [kept], current: kept }), setIcon: vi.fn() };
    const result = await readAppIconState();
    expect(result?.icons).toEqual([APP_ICONS[0], APP_ICONS.find((icon) => appIconAlternateName(icon) === kept)]);
    expect(appIconAlternateName(result!.current)).toBe(kept);
  });

  it('reads an icon this version no longer knows as the built-in one', async () => {
    native.module = { getState: async () => state({ current: 'AppIcon-retired' }), setIcon: vi.fn() };
    expect((await readAppIconState())?.current).toBe(APP_ICONS[0]);
  });

  it('restores the built-in icon with null and passes native failures on', async () => {
    const setIcon = vi.fn(async () => undefined);
    native.module = { getState: async () => state({}), setIcon };
    await applyAppIcon(APP_ICONS[0]);
    expect(setIcon).toHaveBeenLastCalledWith(null);
    setIcon.mockRejectedValueOnce(new Error('denied'));
    await expect(applyAppIcon(APP_ICONS[1])).rejects.toThrow('denied');
  });

  it('reads the state Android reports and keeps the light previews', async () => {
    native.module = {
      getState: async () => state({ available: [...alternates].sort(), current: 'AppIcon-cat', darkArtwork: false }),
      setIcon: vi.fn(),
    };
    expect(await readAppIconState()).toEqual({ icons: [...APP_ICONS], current: 'cat', darkArtwork: false });
  });

  it('hides the setting when the installed native module cannot answer', async () => {
    native.module = { getState: async () => { throw new Error('no context'); }, setIcon: vi.fn() };
    expect(await readAppIconState()).toBeNull();
    native.module = null;
    await expect(applyAppIcon(APP_ICONS[1])).rejects.toThrow();
  });

  it('publishes Android shortcuts again under the new launcher entry, only after the switch', async () => {
    platform.OS = 'android';
    shortcuts.readCatalog.mockReturnValue('{"accountId":"a"}');
    const setIcon = vi.fn(async () => { expect(shortcuts.writeCatalog).not.toHaveBeenCalled(); });
    native.module = { getState: async () => state({}), setIcon };
    await applyAppIcon(APP_ICONS[1]);
    expect(shortcuts.writeCatalog.mock.calls).toEqual([['{"accountId":"a"}']]);

    shortcuts.writeCatalog.mockImplementationOnce(() => { throw new Error('busy'); });
    setIcon.mockResolvedValueOnce(undefined);
    await expect(applyAppIcon(APP_ICONS[2])).resolves.toBeUndefined();

    shortcuts.writeCatalog.mockClear();
    setIcon.mockRejectedValueOnce(new Error('denied'));
    await expect(applyAppIcon(APP_ICONS[0])).rejects.toThrow('denied');
    platform.OS = 'ios';
    setIcon.mockResolvedValueOnce(undefined);
    await applyAppIcon(APP_ICONS[0]);
    expect(shortcuts.writeCatalog).not.toHaveBeenCalled();
  });
});

describe('with-app-icons config plugin', () => {
  it('compiles one icon set per shared choice under the name JavaScript asks for', () => {
    const icons = readAlternateIcons();
    expect(icons.map((icon) => icon.name)).toEqual(alternates);

    const catalog = mkdtempSync(join(tmpdir(), 'cindy-app-icons-'));
    try {
      writeIconSets(catalog, icons);
      expect(readdirSync(catalog).sort()).toEqual(alternates.map((name) => `${name}.appiconset`).sort());
      for (const icon of icons) {
        const setDir = join(catalog, `${icon.name}.appiconset`);
        const { images } = JSON.parse(readFileSync(join(setDir, 'Contents.json'), 'utf8')) as {
          images: Array<{ filename: string; appearances?: Array<{ value: string }> }>;
        };
        expect(images.every((image) => existsSync(join(setDir, image.filename)))).toBe(true);
        expect(images.some((image) => image.appearances?.[0]?.value === 'dark')).toBe(icon.dark !== null);
      }
    } finally {
      rmSync(catalog, { recursive: true, force: true });
    }
  });
});

describe('with-app-icons on Android', () => {
  const named = (name: string): ManifestElement => ({ $: { 'android:name': name } });
  const launcherFilter = () => ({
    action: [named('android.intent.action.MAIN')],
    category: [named('android.intent.category.LAUNCHER')],
  });
  const deepLinkFilter = () => ({
    action: [named('android.intent.action.VIEW')],
    category: [named('android.intent.category.DEFAULT'), named('android.intent.category.BROWSABLE')],
    data: [{ $: { 'android:scheme': 'cindy' } }],
  });
  const appLinkFilter = () => ({
    $: { 'android:autoVerify': 'true' } as never,
    action: [named('android.intent.action.VIEW')],
    category: [named('android.intent.category.DEFAULT'), named('android.intent.category.BROWSABLE')],
    data: [{ $: { 'android:scheme': 'https', 'android:host': 'cindy.app', 'android:pathPrefix': '/app/login' } }],
  });
  const shortcutsMetaData = () => ({
    $: { 'android:name': 'android.app.shortcuts', 'android:resource': '@xml/cindy_shortcuts' },
  });
  const manifest = (): Manifest => ({
    manifest: {
      $: { 'xmlns:android': 'http://schemas.android.com/apk/res/android' },
      application: [{
        $: {
          'android:name': '.MainApplication',
          'android:icon': '@mipmap/ic_launcher',
          'android:roundIcon': '@mipmap/ic_launcher_round',
        },
        activity: [
          {
            $: { 'android:name': '.MainActivity', 'android:exported': 'true', 'android:launchMode': 'singleTask' },
            'intent-filter': [launcherFilter(), deepLinkFilter(), appLinkFilter()],
            'meta-data': [shortcutsMetaData(), named('other.meta')],
          },
          { $: { 'android:name': '.wxapi.WXEntryActivity', 'android:exported': 'true' } },
        ],
        'activity-alias': [{ $: { 'android:name': '.OtherAlias', 'android:targetActivity': '.MainActivity' } }],
      }],
    },
  });

  it('moves only the launcher entry off MainActivity', () => {
    const [application] = configureLauncherAliases(manifest(), readAlternateIcons()).manifest.application;
    const [before] = manifest().manifest.application;
    expect(application.activity).toEqual([
      { ...before.activity[0], 'intent-filter': [deepLinkFilter(), appLinkFilter()] },
      before.activity[1],
    ]);
  });

  it('keeps every other action of a filter that also carries the launcher entry', () => {
    const input = manifest();
    input.manifest.application[0].activity[0]['intent-filter'] = [{
      action: [named('android.intent.action.MAIN'), named('android.intent.action.SEND')],
      category: [named('android.intent.category.LAUNCHER'), named('android.intent.category.DEFAULT')],
    }];
    const [application] = configureLauncherAliases(input, readAlternateIcons()).manifest.application;
    expect(application.activity[0]['intent-filter']).toEqual([{
      action: [named('android.intent.action.SEND')],
      category: [named('android.intent.category.DEFAULT')],
    }]);
  });

  it('declares one launcher alias per icon and enables only the built-in one', () => {
    const icons = readAlternateIcons();
    const [application] = configureLauncherAliases(manifest(), icons).manifest.application;
    const [other, ...aliases] = application['activity-alias']!;
    expect(other.$['android:name']).toBe('.OtherAlias');
    expect(aliases.map((alias) => alias.$)).toEqual([
      {
        'android:name': '.AppIcon',
        'android:targetActivity': '.MainActivity',
        'android:enabled': 'true',
        'android:exported': 'true',
        'android:icon': '@mipmap/ic_launcher',
        'android:roundIcon': '@mipmap/ic_launcher_round',
      },
      ...icons.map(({ name, android }) => ({
        'android:name': `.${name.replaceAll('-', '_')}`,
        'android:targetActivity': '.MainActivity',
        'android:enabled': 'false',
        'android:exported': 'true',
        'android:icon': `@mipmap/${android.resource}`,
        'android:roundIcon': `@mipmap/${android.resource}`,
      })),
    ]);
    for (const alias of aliases) {
      expect(alias.$['android:name']).toMatch(/^\.[A-Za-z_][A-Za-z0-9_]*$/);
      expect(alias['intent-filter']).toEqual([launcherFilter()]);
      expect(alias['meta-data']?.slice(1)).toEqual([shortcutsMetaData()]);
    }
    expect(aliases.map((alias) => alias['meta-data']![0].$)).toEqual(
      ['AppIcon', ...alternates].map((name) => ({
        'android:name': 'app.cindy.appicon.NAME',
        'android:value': name,
      })),
    );
  });

  it('gives the same manifest when it runs again and drops icons that left the list', () => {
    const icons = readAlternateIcons();
    const once = configureLauncherAliases(manifest(), icons);
    const snapshot = structuredClone(once);
    expect(configureLauncherAliases(once, icons)).toEqual(snapshot);
    const [application] = configureLauncherAliases(once, icons.slice(1)).manifest.application;
    expect(application['activity-alias']).toHaveLength(icons.length + 1);
  });

  it('keeps static shortcuts on every launcher alias through the app.json plugin order', async () => {
    const { getConfig } = require('@expo/config') as {
      getConfig: (root: string, options: object) => {
        exp: { mods: { android: { manifest: (config: object) => Promise<{ modResults: Manifest }> } } };
      };
    };
    const { exp } = getConfig(process.cwd(), { isModdedConfig: true, skipSDKVersionRequirement: true });
    const input = manifest();
    delete input.manifest.application[0].activity[0]['meta-data'];
    const { modResults } = await exp.mods.android.manifest({
      modRequest: {
        projectRoot: process.cwd(),
        platformProjectRoot: join(process.cwd(), 'android'),
        modName: 'manifest',
        platform: 'android',
        introspect: true,
      },
      modResults: input,
    });
    const aliases = modResults.manifest.application[0]['activity-alias']!.slice(1);
    expect(aliases).toHaveLength(alternates.length + 1);
    for (const alias of aliases) expect(alias['meta-data']).toContainEqual(shortcutsMetaData());
  });

  it('writes a legacy bitmap and an adaptive icon for every alias', () => {
    const icons = readAlternateIcons();
    const res = mkdtempSync(join(tmpdir(), 'cindy-android-icons-'));
    const snapshot = () => ['mipmap-anydpi-v26', 'mipmap-xxxhdpi'].map((dir) =>
      readdirSync(join(res, dir)).sort().map((file) => [file, readFileSync(join(res, dir, file), 'base64')]));
    try {
      mkdirSync(join(res, 'mipmap-xxxhdpi'), { recursive: true });
      writeFileSync(join(res, 'mipmap-xxxhdpi', 'ic_launcher.webp'), 'built-in');
      writeFileSync(join(res, 'mipmap-xxxhdpi', 'ic_launcher_alternate_retired.png'), 'stale');
      writeAndroidIcons(res, icons);
      const first = snapshot();
      expect(first[0].map(([file]) => file)).toEqual(icons.map(({ android }) => `${android.resource}.xml`).sort());
      expect(first[1].map(([file]) => file)).toEqual([
        'ic_launcher.webp',
        ...icons.flatMap(({ android }) => [`${android.resource}.png`, `${android.resource}_layer.png`]),
      ].sort());
      for (const { android } of icons) {
        expect(android.resource).toMatch(/^[a-z][a-z0-9_]*$/);
        expect(readFileSync(join(res, 'mipmap-anydpi-v26', `${android.resource}.xml`), 'utf8'))
          .toContain(`"@mipmap/${android.resource}_layer"`);
        const layer = readFileSync(join(res, 'mipmap-xxxhdpi', `${android.resource}_layer.png`));
        expect([layer.readUInt32BE(16), layer.readUInt32BE(20)]).toEqual([432, 432]);
      }
      writeAndroidIcons(res, icons);
      expect(snapshot()).toEqual(first);
    } finally {
      rmSync(res, { recursive: true, force: true });
    }
  });
});
