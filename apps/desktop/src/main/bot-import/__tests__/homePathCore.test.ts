import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { expandHome, isHomePath } from '../homePathCore.js';

const realPlatform = process.platform;
const setPlatform = (platform: NodeJS.Platform) => { Object.defineProperty(process, 'platform', { value: platform, configurable: true }); };
afterEach(() => setPlatform(realPlatform));

const home = path.join(path.parse(process.cwd()).root, 'home', 'ada');

describe.each(['win32', 'darwin', 'linux'] as const)('home paths on %s', platform => {
  it('recognizes ~ and ~/ on every platform', () => {
    setPlatform(platform);
    expect(isHomePath('~')).toBe(true);
    expect(isHomePath('~/skills')).toBe(true);
  });

  it('recognizes ~\\ only on Windows', () => {
    setPlatform(platform);
    expect(isHomePath('~\\skills')).toBe(platform === 'win32');
  });

  it('leaves other paths alone', () => {
    setPlatform(platform);
    for (const value of ['', '~skills', '~~', ' ~', 'C:\\~\\skills', '/home/ada/~', 'a~\\b']) expect(isHomePath(value)).toBe(false);
  });

  it('expands home-relative paths against the home directory', () => {
    setPlatform(platform);
    expect(expandHome(home, '~')).toBe(home);
    expect(expandHome(home, '~/skills/demo')).toBe(path.join(home, 'skills', 'demo'));
    expect(expandHome(home, '~\\skills')).toBe(path.join(home, 'skills'));
  });
});
