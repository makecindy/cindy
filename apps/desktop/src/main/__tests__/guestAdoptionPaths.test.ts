import { afterEach, describe, expect, it, vi } from 'vitest';

import { guestAdoptionPathMapper } from '../guestAdoptionPaths.js';

vi.mock('node:path', async (importOriginal) => {
  const { win32 } = await importOriginal<typeof import('node:path')>();
  return { ...win32, default: win32 };
});

afterEach(() => vi.unstubAllGlobals());

describe('guest adoption Windows paths', () => {
  it.each([
    ['C:/Users/İ/Guest', 'c:/users/İ/guest', 'D:/Adopted'],
    ['C:/Users/İ/Guest', 'c:/users/i\u0307/guest', 'D:/Adopted'],
    ['C:/Users/i\u0307/Guest', 'c:/users/İ/guest', 'D:/Adopted'],
    ['//Server/Share/İ/Guest', '//server/share/i\u0307/guest', '//Server/Adopted'],
    [String.raw`\\?\UNC\Server\Share\i̇\Guest`, '//server/share/İ/guest', '//Server/Adopted'],
  ])('preserves suffixes and boundaries under %s', (source, input, target) => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
    const map = guestAdoptionPathMapper([{ source: source + '/', target, excluded: [source + '/Excluded'] }]);

    expect(map(input + '/')).toBe(target);
    expect(map(input + '/unused/../workspace/')).toBe(target.replaceAll('/', '\\') + '\\workspace');
    expect(map('project:local:' + input + '/WorkSpace')).toBe('project:local:' + target + '/WorkSpace');
    expect(map(input + '-neighbor/workspace')).toBe(input + '-neighbor/workspace');
    expect(map('Z:/Unrelated/workspace')).toBe('Z:/Unrelated/workspace');
    expect(map(input + '/excluded/workspace')).toBe(input + '/excluded/workspace');
  });
});
