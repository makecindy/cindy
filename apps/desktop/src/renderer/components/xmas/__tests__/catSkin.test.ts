// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest';

import {
  CAT_SKIN_STORAGE_KEY,
  parseCatSkinPack,
  readCatSkin,
  writeCatSkin,
  type CatSkin,
} from '../catSkin';
import {
  _resetLimitedAppearancePreferenceForTests,
  getLimitedAppearanceCatSkin,
  setLimitedAppearanceCatSkin,
} from '@/hooks/useLimitedAppearancePreference';

const skin: CatSkin = {
  name: '奶咖三花',
  pattern: 'calico',
  fur: '#4a3a32',
  eye: '#e7b45a',
  collar: '#b83f47',
  accent: '#d8895f',
  belly: '#f4e8d7',
  tag: '#e3e6ec',
};

afterEach(() => {
  _resetLimitedAppearancePreferenceForTests();
  localStorage.clear();
});

describe('cat skin packs', () => {
  it('reads the exported pack and keeps its name', () => {
    expect(parseCatSkinPack({ format: 'cindy-cat-skin', version: 1, name: skin.name, art: skin }))
      .toEqual(skin);
  });

  it('accepts a raw art object as well as the package wrapper', () => {
    expect(parseCatSkinPack(skin)).toEqual(skin);
  });

  it.each([
    ['wrong format', { ...skin, format: 'other' }],
    ['wrong version', { ...skin, format: 'cindy-cat-skin', version: 2 }],
    ['unknown pattern', { ...skin, pattern: 'zebra' }],
    ['short colour', { ...skin, fur: '#123' }],
    ['missing tag', { ...skin, tag: undefined }],
  ])('rejects %s', (_label, value) => {
    expect(parseCatSkinPack(value)).toBeNull();
  });

  it('stores and restores the selected skin', () => {
    expect(writeCatSkin(skin)).toBe(true);
    expect(readCatSkin()).toEqual(skin);
    expect(writeCatSkin(null)).toBe(true);
    expect(readCatSkin()).toBeNull();
    expect(localStorage.getItem(CAT_SKIN_STORAGE_KEY)).toBeNull();
  });

  it('keeps a corrupt stored value from breaking the cat', () => {
    localStorage.setItem(CAT_SKIN_STORAGE_KEY, '{not json');
    expect(readCatSkin()).toBeNull();
  });

  it('survives a preference cache reset like an app restart', () => {
    expect(setLimitedAppearanceCatSkin(skin)).toBe(true);
    _resetLimitedAppearancePreferenceForTests();
    expect(getLimitedAppearanceCatSkin()).toEqual(skin);
  });
});
