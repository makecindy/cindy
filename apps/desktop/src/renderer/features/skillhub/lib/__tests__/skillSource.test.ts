import { describe, expect, it } from 'vitest';

import { deriveSkillSource } from '../skillSource';

describe('deriveSkillSource', () => {
  it('treats explicit installed origin as skillhub', () => {
    expect(deriveSkillSource('installed', true, false)).toBe('skillhub');
    expect(deriveSkillSource('installed', true, true)).toBe('skillhub');
  });

  it('treats explicit published origin as local', () => {
    expect(deriveSkillSource('published', true, true)).toBe('local');
  });

  it('treats explicit learned origin as local', () => {
    expect(deriveSkillSource('learned', true, false)).toBe('local');
  });

  it('treats explicit imported origin as local', () => {
    expect(deriveSkillSource('imported', true, false)).toBe('local');
    expect(deriveSkillSource('imported', true, true)).toBe('local');
  });

  it('treats pre-origin foreign registry records as skillhub', () => {
    expect(deriveSkillSource(undefined, true, false)).toBe('skillhub');
    expect(deriveSkillSource(null, true, false)).toBe('skillhub');
  });

  it('treats pre-origin own / unknown registry records as local (conservative)', () => {
    expect(deriveSkillSource(undefined, true, true)).toBe('local');
    expect(deriveSkillSource(undefined, true, null)).toBe('local');
    expect(deriveSkillSource(undefined, true, undefined)).toBe('local');
  });

  it('treats hand-authored skills without registry as local', () => {
    expect(deriveSkillSource(undefined, false, null)).toBe('local');
    expect(deriveSkillSource(undefined, false, false)).toBe('local');
  });
});
