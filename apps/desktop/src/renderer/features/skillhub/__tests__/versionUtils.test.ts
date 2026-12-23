import { describe, expect, it } from 'vitest';

import {
  bumpPatch,
  latestKnownVersion,
  normalizeFrontmatterVersion,
  pickDefaultVersion,
  readFrontmatterString,
  semverCompare,
} from '../versionUtils';

describe('semverCompare', () => {
  it('treats missing patch or minor segments as zero', () => {
    expect(semverCompare('1.0', '1.0.0')).toBe(0);
    expect(semverCompare('1', '1.0.0')).toBe(0);
    expect(semverCompare('1.0.1', '1.0')).toBeGreaterThan(0);
  });

  it('does not return NaN for non-numeric segments', () => {
    expect(Number.isNaN(semverCompare('1.0.0', 'abc'))).toBe(false);
    expect(Number.isNaN(semverCompare('abc', 'def'))).toBe(false);
  });

  it('handles non-string runtime inputs safely without throwing or returning NaN', () => {
    expect(semverCompare(1.0 as unknown as string, '1.0.0')).toBe(0);
    expect(semverCompare(2 as unknown as string, '1.0.0')).toBeGreaterThan(0);
    expect(semverCompare(1.2 as unknown as string, '1.2.0')).toBe(0);
    expect(semverCompare(1.0 as unknown as string, '1.0.1')).toBeLessThan(0);
    for (const invalid of [
      true,
      false,
      new Date('2026-01-01T00:00:00Z'),
      [1, 0, 0],
      { major: 1 },
      null,
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      1e21,
    ]) {
      const cmp = semverCompare(invalid as unknown as string, '1.0.0');
      expect(Number.isNaN(cmp)).toBe(false);
      expect(cmp).toBeLessThan(0);
      expect(semverCompare('1.0.0', invalid as unknown as string)).toBeGreaterThan(0);
    }
  });
});

describe('SkillHub legacy version compatibility', () => {
  it('treats legacy integer registry versions as migrated Hub versions', () => {
    expect(semverCompare('1.0.1', '1')).toBe(0);
    expect(semverCompare('1.0.1', 'v1')).toBe(0);
    expect(semverCompare('1.0.2', '2')).toBe(0);
  });

  it('still detects real Hub updates after migration normalization', () => {
    expect(semverCompare('1.0.2', '1')).toBeGreaterThan(0);
    expect(semverCompare('1.0.1', '2')).toBeLessThan(0);
  });

  it('compares two legacy integer versions correctly', () => {
    expect(semverCompare('1', '2')).toBeLessThan(0);
    expect(semverCompare('v2', 'v1')).toBeGreaterThan(0);
    expect(semverCompare('3', '3')).toBe(0);
  });
});

describe('frontmatter normalization', () => {
  it('normalizes trimmed strings and finite non-negative numeric versions to x.y.z consistently', () => {
    expect(normalizeFrontmatterVersion(' 2.1.3 ')).toBe('2.1.3');
    expect(normalizeFrontmatterVersion(1.0)).toBe('1.0.0');
    expect(normalizeFrontmatterVersion('1.0')).toBe('1.0.0');
    expect(normalizeFrontmatterVersion(2)).toBe('2.0.0');
    expect(normalizeFrontmatterVersion('2')).toBe('2.0.0');
    expect(normalizeFrontmatterVersion(1.2)).toBe('1.2.0');
    expect(normalizeFrontmatterVersion('1.2')).toBe('1.2.0');
    expect(normalizeFrontmatterVersion(0)).toBe('0.0.0');
    expect(normalizeFrontmatterVersion(0.1)).toBe('0.1.0');
  });

  it('treats empty strings, booleans, Dates, arrays, objects, leading-zero decimals, and unsafe numbers as missing version', () => {
    for (const raw of [
      '',
      '   ',
      true,
      false,
      new Date('2026-01-01T00:00:00Z'),
      [1, 0, 0],
      { major: 1 },
      null,
      undefined,
      -0,
      -1,
      -1.2,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1.05,
      1e-7,
      Number.MAX_SAFE_INTEGER + 1,
      1e21,
      1n,
    ]) {
      expect(normalizeFrontmatterVersion(raw)).toBeUndefined();
    }
  });

  it('reads only non-empty strings from frontmatter text fields', () => {
    expect(readFrontmatterString('My Skill')).toBe('My Skill');
    expect(readFrontmatterString('')).toBeUndefined();
    expect(readFrontmatterString('   ')).toBeUndefined();
    expect(readFrontmatterString({ en: 'My Skill' })).toBeUndefined();
    expect(readFrontmatterString(new Date('2026-01-01T00:00:00Z'))).toBeUndefined();
    expect(readFrontmatterString(123)).toBeUndefined();
    expect(readFrontmatterString(true)).toBeUndefined();
    expect(readFrontmatterString(['a'])).toBeUndefined();
  });
});

describe('publish version defaults', () => {
  it('bumps from the higher pending review version', () => {
    expect(latestKnownVersion('1.0.0', { version: '1.0.1', status: 'scanning' })).toBe('1.0.1');
    expect(pickDefaultVersion('1.0.1', '1.0.0', { version: '1.0.1', status: 'scanning' })).toBe('1.0.2');
  });

  it('reuses a rejected version instead of bumping it', () => {
    expect(latestKnownVersion('1.0.0', { version: '1.0.1', status: 'rejected' })).toBe('1.0.0');
    expect(pickDefaultVersion('1.0.1', '1.0.0', { version: '1.0.1', status: 'rejected' })).toBe('1.0.1');
  });

  it('reuses a rejected latest version when Hub exposes review state at the top level', () => {
    expect(latestKnownVersion('1.0.1', null, 'rejected')).toBeNull();
    expect(pickDefaultVersion('1.0.1', '1.0.1', null, 'rejected')).toBe('1.0.1');
    expect(pickDefaultVersion('1.0.0', '1.0.1', null, 'rejected')).toBe('1.0.1');
    expect(pickDefaultVersion(undefined, '1.0.1', null, 'rejected')).toBe('1.0.1');
  });

  it('keeps an explicitly higher local frontmatter version', () => {
    expect(pickDefaultVersion('2.0.0', '1.0.0', { version: '1.0.1', status: 'scanning' })).toBe('2.0.0');
  });

  it('picks valid x.y.z defaults for numeric and non-string frontmatter versions', () => {
    expect(pickDefaultVersion(1.0, undefined)).toBe('1.0.0');
    expect(pickDefaultVersion(1.0, '1.0.0')).toBe('1.0.1');
    expect(pickDefaultVersion(2.0, undefined)).toBe('2.0.0');
    expect(pickDefaultVersion(1.2, '1.0.0')).toBe('1.2.0');
    expect(pickDefaultVersion(0, undefined)).toBe('1.0.0');
    expect(pickDefaultVersion(true, undefined)).toBe('1.0.0');
    expect(pickDefaultVersion(new Date('2026-01-01T00:00:00Z'), undefined)).toBe('1.0.0');
    expect(pickDefaultVersion([1, 0, 0], undefined)).toBe('1.0.0');
    expect(pickDefaultVersion('', undefined)).toBe('1.0.0');
    expect(pickDefaultVersion('   ', '1.0.0')).toBe('1.0.1');
    expect(pickDefaultVersion(Number.MAX_SAFE_INTEGER + 1, undefined)).toBe('1.0.0');
    expect(pickDefaultVersion(1e21, '1.0.0')).toBe('1.0.1');
  });

  it('keeps quoted and unquoted major.minor versions consistent and falls back for invalid dotted strings', () => {
    expect(pickDefaultVersion('1.0', undefined)).toBe('1.0.0');
    expect(pickDefaultVersion('1.2', undefined)).toBe('1.2.0');
    expect(pickDefaultVersion('1.2', '1.0.0')).toBe('1.2.0');
    expect(pickDefaultVersion('2', undefined)).toBe('2.0.0');
    expect(pickDefaultVersion('1.05', undefined)).toBe('1.0.0');
    expect(pickDefaultVersion('01.2', undefined)).toBe('1.0.0');
    expect(pickDefaultVersion('2..0', undefined)).toBe('1.0.0');
    expect(pickDefaultVersion('2.0.-1', undefined)).toBe('1.0.0');
    expect(pickDefaultVersion('9007199254740993.0.0', undefined)).toBe('1.0.0');
    expect(pickDefaultVersion('2.0.0-beta.1', undefined)).toBe('1.0.0');
  });

  it('guards bumpPatch and latestKnownVersion against non-string or unsafe runtime inputs', () => {
    expect(bumpPatch(1.0 as unknown as string)).toBe('1.0.1');
    expect(bumpPatch(true as unknown as string)).toBe('1.0.0');
    expect(bumpPatch(`1.0.${Number.MAX_SAFE_INTEGER}`)).toBe('1.0.0');
    expect(latestKnownVersion(1.0 as unknown as string, { version: true as unknown as string, status: 'scanning' })).toBe('1.0.0');
    expect(latestKnownVersion(true as unknown as string, null)).toBeNull();
  });
});
