import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

const envByUse = {
  mainView: 'CINDY_PLUGIN_WCV_MAIN_VIEW',
  panel: 'CINDY_PLUGIN_WCV_PANEL',
  taskView: 'CINDY_PLUGIN_WCV_TASK_VIEW',
  settingsLocal: 'CINDY_PLUGIN_WCV_SETTINGS_LOCAL',
  settingsRemote: 'CINDY_PLUGIN_WCV_SETTINGS_REMOTE',
  popupGeometry: 'CINDY_PLUGIN_WCV_POPUP_GEOMETRY',
  popupOverlay: 'CINDY_PLUGIN_WCV_POPUP_OVERLAY',
} as const;
const allOff = {
  mainView: false, panel: false, taskView: false, settingsLocal: false,
  settingsRemote: false, popupGeometry: false, popupOverlay: false,
};
const typeStripArgs = process.features.typescript ? [] : ['--experimental-strip-types'];
const allowlistEnv = 'CINDY_PLUGIN_WCV_INSTANCE_ALLOWLIST';

function startup(values: Record<string, string | undefined> = {}) {
  const env = { ...process.env };
  for (const name of [...Object.values(envByUse), allowlistEnv]) {
    const value = values[name];
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  const flagModule = new URL('../pluginWebContentsViewFlags.ts', import.meta.url).href;
  const output = execFileSync(process.execPath, [...typeStripArgs, '--input-type=module', '--eval', `
    const flags = await import(${JSON.stringify(flagModule)});
    const initial = flags.pluginWebContentsViewFlags;
    process.env.CINDY_PLUGIN_WCV_MAIN_VIEW = '0';
    process.env.CINDY_PLUGIN_WCV_PANEL = '1';
    process.env.CINDY_PLUGIN_WCV_INSTANCE_ALLOWLIST = 'other';
    const cached = await import(${JSON.stringify(flagModule)});
    const matches = Object.fromEntries(
      ['notes', '_root__notes', '_ns__acme__notes', '', 'Notes', 'notes-other', ' notes ', 'other', 'acme/notes']
        .map(id => [id, cached.isPluginWebContentsViewInstanceAllowed(id)])
    );
    process.stdout.write(JSON.stringify({
      flags: cached.pluginWebContentsViewFlags,
      cached: cached.pluginWebContentsViewFlags === initial,
      frozen: Object.isFrozen(initial),
      matches,
    }));
  `], { encoding: 'utf8', env });
  return JSON.parse(output);
}

it.each([undefined, '0', 'false', 'OFF', 'unknown', 'yes', '01', '', '  ', 'true', ' TRUE ', 'on', 'oN'])(
  'keeps all uses disabled for %j',
  value => {
    const snapshot = startup(Object.fromEntries(Object.values(envByUse).map(name => [name, value])));
    expect(snapshot.flags).toEqual(allOff);
    expect(Object.values(snapshot.matches)).not.toContain(true);
  },
);

it.each(Object.entries(envByUse))('enables %s independently', (use, variable) => {
  expect(startup({ [variable]: '1' }).flags).toEqual({ ...allOff, [use]: true });
});

it('accepts an explicit 1 surrounded by whitespace', () => {
  expect(startup({ [envByUse.mainView]: ' 1 ' }).flags.mainView).toBe(true);
});

it.each([
  { flag: '1', list: undefined, enabled: true, matches: false, admitted: false },
  { flag: '1', list: '', enabled: true, matches: false, admitted: false },
  { flag: '0', list: 'notes', enabled: false, matches: true, admitted: false },
  { flag: '1', list: 'notes', enabled: true, matches: true, admitted: true },
])('requires both the use flag and the instance match (flag=$flag, list=$list)', ({ flag, list, enabled, matches, admitted }) => {
  const snapshot = startup({ [envByUse.mainView]: flag, [allowlistEnv]: list });
  expect(snapshot.flags.mainView).toBe(enabled);
  expect(snapshot.matches.notes).toBe(matches);
  expect(snapshot.flags.mainView && snapshot.matches.notes).toBe(admitted);
});

it.each(['notes', '_root__notes', '_ns__acme__notes', '*'])(
  'does not match other physical instances when the list contains %s',
  list => {
    const { matches } = startup({ [allowlistEnv]: list });
    for (const instance of ['notes', '_root__notes', '_ns__acme__notes']) {
      expect(matches[instance]).toBe(instance === list);
    }
  },
);

it('locks both the flags and exact instance matches at startup', () => {
  const snapshot = startup({
    [envByUse.mainView]: '1',
    [allowlistEnv]: ' notes, _ns__acme__notes, , notes ',
  });
  expect(snapshot).toEqual({
    flags: { ...allOff, mainView: true },
    cached: true,
    frozen: true,
    matches: {
      notes: true, _root__notes: false, _ns__acme__notes: true, '': false, Notes: false,
      'notes-other': false, ' notes ': false, other: false, 'acme/notes': false,
    },
  });
});
