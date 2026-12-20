import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('maps MAS to the darwin helper before invoking the Forge build', () => {
  const forge = readFileSync(new URL('../../../forge.config.ts', import.meta.url), 'utf8');
  expect(forge).toMatch(/function isMacForgePlatform\(platform: ForgePlatform\): boolean\s*\{\s*return platform === 'darwin' \|\| platform === 'mas';/);
  expect(forge).toMatch(/if \(platform === 'linux' \|\| isMacForgePlatform\(platform\)\)\s*\{\s*const ownerPlatform = isMacForgePlatform\(platform\) \? 'darwin' : platform;/);
  expect(forge).toMatch(/resources\/tools\/posix-resident-owner\/cindy-resident-owner'\), ownerPlatform, arch/);
});
