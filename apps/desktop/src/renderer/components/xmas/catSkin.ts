export const CAT_SKIN_STORAGE_KEY = 'appearance.limitedAppearanceCatSkin';

export const CAT_SKIN_PATTERNS = ['plain', 'tuxedo', 'calico', 'tabby', 'socks', 'siamese'] as const;

export type CatSkinPattern = (typeof CAT_SKIN_PATTERNS)[number];

export interface CatSkin {
  name?: string;
  pattern: CatSkinPattern;
  fur: string;
  eye: string;
  collar: string;
  accent: string;
  belly: string;
  tag: string;
}

const COLOR = /^#[0-9a-fA-F]{6}$/;
const PATTERNS = new Set<string>(CAT_SKIN_PATTERNS);
const COLOR_FIELDS = ['fur', 'eye', 'collar', 'accent', 'belly', 'tag'] as const;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim().slice(0, 64);
  return name || undefined;
}

export function parseCatSkin(value: unknown): CatSkin | null {
  if (!record(value)) return null;
  const art = record(value.art) ? value.art : value;
  if (typeof art.pattern !== 'string' || !PATTERNS.has(art.pattern)) return null;
  for (const field of COLOR_FIELDS) {
    if (typeof art[field] !== 'string' || !COLOR.test(art[field])) return null;
  }
  const skin: CatSkin = {
    pattern: art.pattern as CatSkinPattern,
    fur: art.fur as string,
    eye: art.eye as string,
    collar: art.collar as string,
    accent: art.accent as string,
    belly: art.belly as string,
    tag: art.tag as string,
  };
  const name = readName(value.name) ?? readName(art.name);
  if (name) skin.name = name;
  return skin;
}

export function parseCatSkinPack(value: unknown): CatSkin | null {
  if (!record(value)) return null;
  if (value.format !== undefined && value.format !== 'cindy-cat-skin') return null;
  if (value.version !== undefined && value.version !== 1) return null;
  return parseCatSkin(value);
}

export function readCatSkin(): CatSkin | null {
  try {
    const raw = localStorage.getItem(CAT_SKIN_STORAGE_KEY);
    return raw ? parseCatSkin(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export function writeCatSkin(skin: CatSkin | null): boolean {
  try {
    if (skin === null) localStorage.removeItem(CAT_SKIN_STORAGE_KEY);
    else localStorage.setItem(CAT_SKIN_STORAGE_KEY, JSON.stringify(skin));
    return true;
  } catch {
    return false;
  }
}
