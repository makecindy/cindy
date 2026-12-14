import type { SnapshotColor } from './snapshot.ts';
import { SEMANTIC_ROLE_IDS } from './semantic-roles.ts';

export const CLASSIFICATION_CATEGORIES = [
  'literal',
  'alias',
  'hsl-triplet',
  'runtime-derived-or-protected',
] as const;

export type ClassificationCategory = (typeof CLASSIFICATION_CATEGORIES)[number];

export type ClassificationDestination =
  | 'reference-candidate'
  | 'semantic-or-component-candidate'
  | 'hsl-pair'
  | 'register-only';

export interface ProtectedRule {
  family: 'cindy-skin-family' | 'u2-secondary-info' | 'annotation-accent';
  owner: string;
  rule: string;
  mode: 'semantic-modeled' | 'register-only';
}

export interface ExemptionRule {
  family: 'semantic-exemption';
  owner: string;
  rule: string;
}

export interface ClassificationEntry {
  id: string;
  category: ClassificationCategory;
  destination: ClassificationDestination;
  lightKind: ValueKind;
  darkKind: ValueKind;
  aliasOf?: { light: string | null; dark: string | null };
  hslPairOf?: string;
  protected?: ProtectedRule;
  exemption?: ExemptionRule;
  modeledAsSemantic: boolean;
}

export interface ClassificationDocument {
  source: string;
  generatedBy: 'packages/design-tokens/src/classify.ts';
  snapshotCount: number;
  categories: Record<ClassificationCategory, number>;
  entries: ClassificationEntry[];
}

export type ValueKind =
  | 'null'
  | 'alias'
  | 'hex'
  | 'rgb'
  | 'hsl-function'
  | 'hsl-triplet'
  | 'transparent'
  | 'css-keyword'
  | 'color-mix'
  | 'shadow'
  | 'non-color'
  | 'mixed';

const VAR_RE = /^(?:hsl\()?var\(--([a-z0-9-]+)\)\)?$/;
const HEX_RE = /^#([0-9a-fA-F]{3,8})$/;
const RGB_RE = /^rgba?\(/;
const HSL_FN_RE = /^hsla?\(/;
const TRIPLET_RE = /^-?\d+(?:\.\d+)?\s+\d+(?:\.\d+)?%\s+\d+(?:\.\d+)?%$/;
const LENGTH_RE = /^\d+(?:\.\d+)?(?:px|rem|ms|em)$/;
const NUMBER_RE = /^\d+(?:\.\d+)?$/;

export const PROTECTED_IDS: Readonly<Record<string, ProtectedRule>> = {
  'annotation-accent': {
    family: 'annotation-accent',
    owner: 'DESIGN.md §15.4',
    rule: '图片标注烧录墨色，exempt, do not change',
    mode: 'register-only',
  },
  'text-secondary': {
    family: 'u2-secondary-info',
    owner: 'DESIGN.md §15.16',
    rule: '文字次要档：改值须用户裁决（2026-10-22 起墨水文字阶梯取代 U2，保护延续到整条阶梯）',
    mode: 'semantic-modeled',
  },
  'text-secondary-cross': {
    family: 'u2-secondary-info',
    owner: 'DESIGN.md §15.16',
    rule: '文字次要档：改值须用户裁决（2026-10-22 起墨水文字阶梯取代 U2，保护延续到整条阶梯）',
    mode: 'semantic-modeled',
  },
  'login-brand-accent': {
    family: 'cindy-skin-family',
    owner: 'DESIGN.md §15.1',
    rule: 'CINDY 皮肤族品牌红，实现期零裁量',
    mode: 'register-only',
  },
  'login-brand-accent-pressed': {
    family: 'cindy-skin-family',
    owner: 'DESIGN.md §15.1',
    rule: 'CINDY 皮肤族品牌红（pressed），实现期零裁量',
    mode: 'register-only',
  },
};

export const SEMANTIC_EXEMPTION_IDS: Readonly<Record<string, ExemptionRule>> = {
  destructive: {
    family: 'semantic-exemption',
    owner: 'DESIGN.md §10',
    rule: 'theme-invariant 语义豁免色（Tier-3 singleton），外部主题不覆盖',
  },
  'error-flat': {
    family: 'semantic-exemption',
    owner: 'DESIGN.md §10',
    rule: 'theme-invariant 语义豁免色（Tier-3 singleton），外部主题不覆盖',
  },
  'error-bg': {
    family: 'semantic-exemption',
    owner: 'DESIGN.md §10',
    rule: 'theme-invariant 语义豁免色（Tier-3 singleton），外部主题不覆盖',
  },
  'error-border': {
    family: 'semantic-exemption',
    owner: 'DESIGN.md §10',
    rule: 'theme-invariant 语义豁免色（Tier-3 singleton），外部主题不覆盖',
  },
  'error-fg': {
    family: 'semantic-exemption',
    owner: 'DESIGN.md §10',
    rule: 'theme-invariant 语义豁免色（Tier-3 singleton），外部主题不覆盖',
  },
  'error-fg-strong': {
    family: 'semantic-exemption',
    owner: 'DESIGN.md §10',
    rule: 'theme-invariant 语义豁免色（Tier-3 singleton），外部主题不覆盖',
  },
  'warning-accent': {
    family: 'semantic-exemption',
    owner: 'DESIGN.md §10',
    rule: 'theme-invariant 语义豁免色（Tier-3 singleton），外部主题不覆盖',
  },
  'warning-fg': {
    family: 'semantic-exemption',
    owner: 'DESIGN.md §10',
    rule: 'theme-invariant 语义豁免色（Tier-3 singleton），外部主题不覆盖',
  },
  'warning-bg-soft': {
    family: 'semantic-exemption',
    owner: 'DESIGN.md §10',
    rule: 'theme-invariant 语义豁免色（Tier-3 singleton），外部主题不覆盖',
  },
  'focus-ring': {
    family: 'semantic-exemption',
    owner: 'DESIGN.md §10',
    rule: 'theme-invariant 语义豁免色（Tier-3 singleton），外部主题不覆盖',
  },
  'focus-ring-soft': {
    family: 'semantic-exemption',
    owner: 'DESIGN.md §10',
    rule: 'theme-invariant 语义豁免色（Tier-3 singleton），外部主题不覆盖',
  },
};

export function parseAliasTarget(value: string | null): string | null {
  if (value == null) return null;
  const match = VAR_RE.exec(value.trim());
  return match ? match[1] : null;
}

export function classifyValue(value: string | null): ValueKind {
  if (value == null) return 'null';
  const text = value.trim();
  if (text.startsWith('color-mix(')) return 'color-mix';
  if (parseAliasTarget(text)) return 'alias';
  if (text === 'transparent') return 'transparent';
  if (text === 'inherit' || text === 'none' || text === 'currentColor') {
    return 'css-keyword';
  }
  if (HEX_RE.test(text)) return 'hex';
  if (RGB_RE.test(text)) return 'rgb';
  if (HSL_FN_RE.test(text)) return 'hsl-function';
  if (TRIPLET_RE.test(text)) return 'hsl-triplet';
  if (LENGTH_RE.test(text) || NUMBER_RE.test(text) || text.startsWith('cubic-bezier')) {
    return 'non-color';
  }
  if (/\brgba?\(/.test(text)) return 'shadow';
  return 'mixed';
}

export function isLiteralKind(kind: ValueKind): boolean {
  return (
    kind === 'hex' ||
    kind === 'rgb' ||
    kind === 'hsl-function' ||
    kind === 'hsl-triplet' ||
    kind === 'transparent'
  );
}

export function classifyColor(entry: SnapshotColor): ClassificationEntry {
  const lightKind = classifyValue(entry.light);
  const darkKind = classifyValue(entry.dark);
  const protectedRule = PROTECTED_IDS[entry.id];
  const exemptionRule = SEMANTIC_EXEMPTION_IDS[entry.id];

  if (protectedRule) {
    if (protectedRule.mode === 'register-only') {
      return {
        id: entry.id,
        category: 'runtime-derived-or-protected',
        destination: 'register-only',
        lightKind,
        darkKind,
        protected: protectedRule,
        modeledAsSemantic: false,
      };
    }
    return {
      id: entry.id,
      category: isLiteralKind(lightKind) && isLiteralKind(darkKind)
        ? 'literal'
        : lightKind === 'alias' && darkKind === 'alias'
          ? 'alias'
          : 'runtime-derived-or-protected',
      destination: isLiteralKind(lightKind) && isLiteralKind(darkKind)
        ? 'reference-candidate'
        : lightKind === 'alias' && darkKind === 'alias'
          ? 'semantic-or-component-candidate'
          : 'register-only',
      lightKind,
      darkKind,
      aliasOf: lightKind === 'alias' && darkKind === 'alias'
        ? { light: parseAliasTarget(entry.light), dark: parseAliasTarget(entry.dark) }
        : undefined,
      protected: protectedRule,
      modeledAsSemantic: true,
    };
  }

  if (
    entry.id.endsWith('-hsl') &&
    lightKind === 'hsl-triplet' &&
    darkKind === 'hsl-triplet'
  ) {
    return {
      id: entry.id,
      category: 'hsl-triplet',
      destination: 'hsl-pair',
      lightKind,
      darkKind,
      hslPairOf: entry.id.slice(0, -'-hsl'.length),
      ...(exemptionRule ? { exemption: exemptionRule } : {}),
      modeledAsSemantic: SEMANTIC_ROLE_IDS.has(entry.id),
    };
  }

  if (lightKind === 'alias' && darkKind === 'alias') {
    return {
      id: entry.id,
      category: 'alias',
      destination: 'semantic-or-component-candidate',
      lightKind,
      darkKind,
      aliasOf: {
        light: parseAliasTarget(entry.light),
        dark: parseAliasTarget(entry.dark),
      },
      ...(exemptionRule ? { exemption: exemptionRule } : {}),
      modeledAsSemantic: SEMANTIC_ROLE_IDS.has(entry.id),
    };
  }

  if (isLiteralKind(lightKind) && isLiteralKind(darkKind)) {
    return {
      id: entry.id,
      category: 'literal',
      destination: 'reference-candidate',
      lightKind,
      darkKind,
      ...(exemptionRule ? { exemption: exemptionRule } : {}),
      modeledAsSemantic: SEMANTIC_ROLE_IDS.has(entry.id),
    };
  }

  return {
    id: entry.id,
    category: 'runtime-derived-or-protected',
    destination: 'register-only',
    lightKind,
    darkKind,
    modeledAsSemantic: false,
  };
}

export function classifySnapshot(
  colors: readonly SnapshotColor[],
  source: string,
): ClassificationDocument {
  const entries = colors.map(classifyColor);
  const categories = {
    literal: 0,
    alias: 0,
    'hsl-triplet': 0,
    'runtime-derived-or-protected': 0,
  } satisfies Record<ClassificationCategory, number>;
  for (const entry of entries) {
    categories[entry.category] += 1;
  }
  return {
    source,
    generatedBy: 'packages/design-tokens/src/classify.ts',
    snapshotCount: colors.length,
    categories,
    entries,
  };
}

export function stableStringify(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
