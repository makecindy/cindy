import { describe, expect, it } from 'vitest';

import {
  createAttachedThemeModeArgument,
  createWindowBackdropMaterialArgument,
  readAttachedThemeModeFromArgv,
  readWindowBackdropMaterialFromArgv,
} from '../windowBackdrop';

describe('attached window theme mode', () => {
  it('accepts only an explicit light or dark choice from the last argument', () => {
    const light = createAttachedThemeModeArgument('light');
    const dark = createAttachedThemeModeArgument('dark');
    expect(readAttachedThemeModeFromArgv([dark])).toBe('dark');
    expect(readAttachedThemeModeFromArgv([dark, light])).toBe('light');
    expect(readAttachedThemeModeFromArgv([])).toBeUndefined();
    expect(readAttachedThemeModeFromArgv([dark, '--cindy-attached-theme-mode=system'])).toBeUndefined();
  });
});

describe('window backdrop material renderer argument', () => {
  it('round-trips every supported material', () => {
    for (const material of ['acrylic', 'mica', 'tabbed', 'none'] as const) {
      expect(
        readWindowBackdropMaterialFromArgv([
          '--unrelated=value',
          createWindowBackdropMaterialArgument(material),
        ]),
      ).toBe(material);
    }
  });

  it('falls back to none when the argument is absent or invalid', () => {
    expect(readWindowBackdropMaterialFromArgv([])).toBe('none');
    expect(
      readWindowBackdropMaterialFromArgv(['--cindy-window-backdrop-material=glass']),
    ).toBe('none');
  });

  it('prefers the BrowserWindow-injected trailing value', () => {
    expect(
      readWindowBackdropMaterialFromArgv([
        '--cindy-window-backdrop-material=mica',
        '--cindy-window-backdrop-material=acrylic',
      ]),
    ).toBe('acrylic');
  });
});
