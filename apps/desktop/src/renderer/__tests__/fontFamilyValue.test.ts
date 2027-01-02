import { describe, expect, it } from 'vitest';

import {
  formatFontFamilyCss,
  hasUnquotedComma,
  isCssFontExpression,
  isCssFontKeyword,
  quoteFontFamily,
  unquoteFontFamily,
} from '@/components/settings/fontFamilyValue';

describe('unquoteFontFamily', () => {
  it('strips surrounding double quotes for trigger labels', () => {
    expect(unquoteFontFamily('"PingFang SC"')).toBe('PingFang SC');
  });

  it('strips surrounding single quotes', () => {
    expect(unquoteFontFamily("'Comic Sans MS'")).toBe('Comic Sans MS');
  });

  it('leaves unquoted values (plain names / var()) untouched', () => {
    expect(unquoteFontFamily('Menlo')).toBe('Menlo');
    expect(unquoteFontFamily('var(--app-font-code-default)')).toBe('var(--app-font-code-default)');
  });

  it('unescapes quoted values', () => {
    expect(unquoteFontFamily('"Weird \\"Font\\" \\\\ Name"')).toBe('Weird "Font" \\ Name');
  });

  it('does not corrupt multi-font quoted stacks', () => {
    expect(unquoteFontFamily('"JetBrains Mono Variable", "JetBrains Mono"')).toBe(
      '"JetBrains Mono Variable", "JetBrains Mono"',
    );
  });
});

describe('quoteFontFamily & formatFontFamilyCss', () => {
  it('wraps single family names in escaped CSS quotes', () => {
    expect(quoteFontFamily('0xProto')).toBe('"0xProto"');
    expect(quoteFontFamily('PingFang SC')).toBe('"PingFang SC"');
    expect(quoteFontFamily('Weird "Font" \\ Name')).toBe('"Weird \\"Font\\" \\\\ Name"');
    expect(unquoteFontFamily(quoteFontFamily('Weird "Font" \\ Name'))).toBe('Weird "Font" \\ Name');
  });

  it('preserves CSS stacks, var(), generic families, platform aliases, and quotes single families', () => {
    expect(formatFontFamilyCss('0xProto')).toBe('"0xProto"');
    expect(formatFontFamilyCss('"0xProto"')).toBe('"0xProto"');
    expect(formatFontFamilyCss('-apple-system, "Segoe UI"')).toBe('-apple-system, "Segoe UI"');
    expect(formatFontFamilyCss('var(--app-font-code-default)')).toBe('var(--app-font-code-default)');
    expect(formatFontFamilyCss('VAR(--my-font)')).toBe('VAR(--my-font)');
    expect(formatFontFamilyCss('Var(--my-font)')).toBe('Var(--my-font)');
    expect(formatFontFamilyCss('monospace')).toBe('monospace');
    expect(formatFontFamilyCss('-apple-system')).toBe('-apple-system');
    expect(formatFontFamilyCss('BlinkMacSystemFont')).toBe('BlinkMacSystemFont');
    expect(isCssFontKeyword('-apple-system')).toBe(true);
    expect(isCssFontKeyword('BlinkMacSystemFont')).toBe(true);
    expect(isCssFontKeyword('PingFang SC')).toBe(false);
    expect(isCssFontExpression('VAR(--my-font)')).toBe(true);
    expect(isCssFontExpression('-apple-system')).toBe(true);
    expect(isCssFontExpression('PingFang SC')).toBe(false);
  });

  it('detects unquoted commas without misclassifying quoted family names', () => {
    expect(hasUnquotedComma('-apple-system, "Segoe UI"')).toBe(true);
    expect(hasUnquotedComma('"JetBrains Mono Variable", "JetBrains Mono"')).toBe(true);
    expect(hasUnquotedComma('"Font, Inc."')).toBe(false);
  });
});
