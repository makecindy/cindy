import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

it('keeps the login and startup cover markers that the release startup check drives', () => {
  const script = read('../../../../../scripts/startup-packaged.mts');
  const markers = [...new Set([...script.matchAll(/data-testid="([^"]+)"/g)].map(match => match[1]))].sort();
  expect(markers).toEqual(['login-consent-agree', 'login-local-mode', 'login-skip-entry', 'splash-root']);

  const screens = ['../LoginControls.tsx', '../LoginPage.tsx', '../../splash/SplashScreen.tsx'].map(read).join('\n');
  for (const marker of markers) {
    expect(screens, `${marker} is used by scripts/startup-packaged.mts; update it before renaming`)
      .toMatch(new RegExp(`(?:data-testid|testId)="${marker}"`));
  }
});
