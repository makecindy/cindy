import { describe, expect, it } from 'vitest';

import {
  PRIVACY_SCREEN_WALLPAPERS,
  formatPrivacyScreenImage,
  parsePrivacyScreenImage,
} from '../awayGuard';

describe('privacy screen image choice', () => {
  it('offers exactly the wallpaper presets, without none or the custom slot', () => {
    expect(PRIVACY_SCREEN_WALLPAPERS).toContain('cindy-whisper');
    expect(PRIVACY_SCREEN_WALLPAPERS).not.toContain('none');
    expect(PRIVACY_SCREEN_WALLPAPERS).not.toContain('custom');
  });

  it('round-trips a saved preset and ignores unknown ids', () => {
    const image = { kind: 'wallpaper', id: 'cindy-prism' } as const;
    expect(parsePrivacyScreenImage(formatPrivacyScreenImage(image))).toEqual(image);
    expect(parsePrivacyScreenImage('wallpaper:cindy-window')).toEqual({ kind: 'default' });
    expect(parsePrivacyScreenImage('wallpaper:../../etc/passwd')).toEqual({ kind: 'default' });
  });

  it('falls back to the bundled cover for malformed preferences', () => {
    for (const value of [undefined, null, 42, '', 'wallpaper:', 'custom:x']) {
      expect(parsePrivacyScreenImage(value)).toEqual({ kind: 'default' });
    }
  });
});
