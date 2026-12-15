import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  collectFontFamilies,
  familyHasUsableGlyphs,
  getFontFamilyAlias,
  isBlockedFontFamilyName,
  loadLocalFontFamilies,
  resetLocalFontFamiliesCache,
  searchFontFamilies,
} from '../localFonts';

interface CanvasBehavior {
  readonly fallbackSupportsCjk: boolean;
  readonly brokenLatinFamilies?: ReadonlySet<string>;
  readonly brokenCjkFamilies?: ReadonlySet<string>;
}

function makePixelBuffer(signature: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(64 * 64 * 4);
  if (signature !== 0) {
    data[0] = signature & 0xff;
    data[3] = 255;
  }
  return data;
}

function stubCanvasDocument(behavior: CanvasBehavior) {
  const seenFonts: string[] = [];
  let currentFont = '';
  let currentPixels = makePixelBuffer(0);

  const ctx = {
    textBaseline: 'alphabetic',
    get font() {
      return currentFont;
    },
    set font(value: string) {
      currentFont = value;
      seenFonts.push(value);
    },
    clearRect: () => {
      currentPixels = makePixelBuffer(0);
    },
    fillText: (ch: string) => {
      const match = /^48px "((?:\\.|[^"\\])*)"\s*,/.exec(currentFont);
      const family = match ? match[1].replace(/\\(["\\])/g, '$1') : null;
      const isCjk = ch === '中' || ch === '文';

      if (isCjk) {
        if (!behavior.fallbackSupportsCjk) {
          currentPixels = makePixelBuffer(99);
          return;
        }
        if (family && behavior.brokenCjkFamilies?.has(family)) {
          currentPixels = makePixelBuffer(99);
          return;
        }
        currentPixels = makePixelBuffer(ch === '中' ? 201 : 202);
        return;
      }

      if (family && behavior.brokenLatinFamilies?.has(family)) {
        currentPixels = makePixelBuffer(88);
        return;
      }
      currentPixels = makePixelBuffer(ch.charCodeAt(0));
    },
    getImageData: () => ({ data: currentPixels }),
  };

  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected tag ${tag}`);
      return {
        width: 0,
        height: 0,
        getContext: () => ctx,
      };
    },
  });

  return { seenFonts };
}

beforeEach(() => {
  resetLocalFontFamiliesCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetLocalFontFamiliesCache();
});

describe('localFonts runtime guards', () => {
  it('invokes window.queryLocalFonts with window as its receiver', async () => {
    const fakeWindow: { queryLocalFonts?: () => Promise<Array<{ family: string }>> } = {};
    fakeWindow.queryLocalFonts = async function (this: unknown) {
      if (this !== fakeWindow) {
        throw new TypeError('Illegal invocation');
      }
      return [{ family: '0xProto' }, { family: 'Inter' }];
    };
    vi.stubGlobal('window', fakeWindow);

    const result = await loadLocalFontFamilies();
    expect(result).toEqual({ status: 'ready', families: ['0xProto', 'Inter'] });
  });

  it('does not false-block Latin fonts when host sans-serif fallback has no CJK glyphs', () => {
    const { seenFonts } = stubCanvasDocument({
      fallbackSupportsCjk: false,
      brokenLatinFamilies: new Set(['BrokenLatin']),
    });

    expect(familyHasUsableGlyphs('Inter')).toBe(true);
    expect(familyHasUsableGlyphs('0xProto')).toBe(true);
    expect(familyHasUsableGlyphs('Weird "Font"')).toBe(true);
    expect(familyHasUsableGlyphs('BrokenLatin')).toBe(false);
    expect(seenFonts).toContain('48px "0xProto", monospace');
    expect(seenFonts).toContain('48px "Weird \\"Font\\"", monospace');
  });

  it('still blocks broken CJK fonts when host sans-serif distinguishes CJK glyphs', () => {
    stubCanvasDocument({
      fallbackSupportsCjk: true,
      brokenCjkFamilies: new Set(['迷你简汉真广标']),
    });

    expect(familyHasUsableGlyphs('Inter')).toBe(true);
    expect(familyHasUsableGlyphs('迷你简汉真广标')).toBe(false);
  });

  it('blocks platform emoji and symbol fonts including Segoe UI Emoji while keeping Segoe UI', () => {
    for (const blocked of [
      'Segoe UI Emoji',
      '"Segoe UI Emoji"',
      'Segoe UI Symbol',
      'Apple Color Emoji',
      'Apple Symbols',
      'Noto Color Emoji',
      'Noto Emoji',
    ]) {
      expect(isBlockedFontFamilyName(blocked)).toBe(true);
    }
    expect(isBlockedFontFamilyName('Segoe UI')).toBe(false);
    expect(isBlockedFontFamilyName('Segoe UI Variable')).toBe(false);
    expect(
      collectFontFamilies([
        { family: 'Segoe UI Emoji' },
        { family: 'Segoe UI Symbol' },
        { family: 'Segoe UI' },
      ]),
    ).toEqual(['Segoe UI']);
  });

  it('ignores Object.prototype keys in alias lookup and search', () => {
    const families = [
      'constructor',
      'toString',
      '__proto__',
      'valueOf',
      'hasOwnProperty',
      'PingFang SC',
    ];
    for (const key of families.slice(0, 5)) {
      expect(getFontFamilyAlias(key)).toBeUndefined();
    }
    expect(getFontFamilyAlias('PingFang SC')).toBe('苹方-简');
    expect(searchFontFamilies(families, '')).toEqual([
      { family: 'constructor', alias: undefined, matchedByAlias: false },
      { family: 'toString', alias: undefined, matchedByAlias: false },
      { family: '__proto__', alias: undefined, matchedByAlias: false },
      { family: 'valueOf', alias: undefined, matchedByAlias: false },
      { family: 'hasOwnProperty', alias: undefined, matchedByAlias: false },
      { family: 'PingFang SC', alias: '苹方-简', matchedByAlias: false },
    ]);
    expect(searchFontFamilies(families, 'con')).toEqual([
      { family: 'constructor', alias: undefined, matchedByAlias: false },
    ]);
    expect(searchFontFamilies(families, '苹方')).toEqual([
      { family: 'PingFang SC', alias: '苹方-简', matchedByAlias: true },
    ]);
  });
});
