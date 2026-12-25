import { describe, expect, it } from 'vitest';
import { isMissingSkillAudienceRoute, parseSkillAudience, skillAudienceFromServer, skillAudienceRequest } from '../skillhubAudience';

describe('Skill team visibility', () => {
  it.each([
    [404, 'HTTP_404', 'Not Found', true],
    [404, 'ROUTE_NOT_FOUND', 'Not Found', true],
    [404, 'NOT_FOUND', '资源不存在', true],
    [404, 'NOT_FOUND', '版本不存在', false],
    [404, 'SKILL_NOT_FOUND', '资源不存在', false],
    [403, 'NOT_FOUND', '资源不存在', false],
  ] as const)('classifies missing audience routes by status and envelope (%i, %s, %s)', (statusCode, code, message, missing) => {
    expect(isMissingSkillAudienceRoute({ statusCode, code, message })).toBe(missing);
  });

  it('rejects empty, mixed and unsupported rules without widening to all', () => {
    for (const value of [
      { type: 'all', emails: ['a@example.com'] },
      { type: 'matchAny', roles: ['owner'] },
      { type: 'matchAny', departmentIds: [] },
      { type: 'matchAny', emails: ['not-an-email'] },
      { type: 'matchAny', membershipIds: ['  '] },
      { type: 'matchAny', departmentIds: [' d1'] },
      { type: 'matchAny', emails: ['a'.repeat(250) + '@example.com'] },
    ]) {
      expect(parseSkillAudience(value)).toBeNull();
      expect(skillAudienceFromServer({ visibilityAudience: value, audienceMode: 'all' })).toBeNull();
    }
  });

  it('only infers legacy department scopes when there is no explicit rule or mode', () => {
    expect(skillAudienceFromServer({ visibleDepts: ['d1'] })).toEqual({ type: 'matchAny', departmentIds: ['d1'] });
    expect(skillAudienceFromServer({ visibleDepts: [] })).toEqual({ type: 'all' });
    expect(skillAudienceFromServer({ visibleDepts: ['d1'], visibilityAudience: null })).toBeNull();
    expect(skillAudienceFromServer({ visibleDepts: ['d1'], audienceMode: 'unsupported' })).toBeNull();
    expect(skillAudienceFromServer({ visibleDepts: [], audienceMode: 'departments' })).toBeNull();
    expect(skillAudienceFromServer({ visibleDepts: [' '] })).toBeNull();
    expect(skillAudienceFromServer({})).toBeNull();
  });

  it('does not drop legacy team selectors or mistake modern owner metadata for a selector', () => {
    const sharedTeams = [{ id: 1, slug: 'team-a', name: 'Team A' }];
    expect(skillAudienceFromServer({ sharedTeams, visibleDepts: [] })).toBeNull();
    expect(skillAudienceFromServer({ sharedTeams, visibleDepts: ['d1'] })).toBeNull();
    expect(skillAudienceFromServer({ sharedTeams: null, visibleDepts: [] })).toBeNull();
    expect(skillAudienceFromServer({ sharedTeams: [], visibleDepts: [] })).toEqual({ type: 'all' });
    expect(skillAudienceFromServer({ sharedTeams, audienceMode: 'all', visibleDepts: [] })).toEqual({ type: 'all' });
    expect(skillAudienceFromServer({ sharedTeams, audienceMode: 'departments', visibleDepts: ['d1'] }))
      .toEqual({ type: 'matchAny', departmentIds: ['d1'] });
  });

  it('keeps a complete audience on read and requires v3 even to remove member rules', () => {
    const rule = { type: 'matchAny', membershipIds: ['member'], emails: ['future@example.com'] };
    expect(skillAudienceFromServer({ visibilityAudience: rule, audienceMode: 'departments', visibleDepts: [] })).toEqual(rule);
    expect(skillAudienceRequest({ type: 'all' }, true)).toEqual({ version: 'v3', body: { visibilityAudience: { type: 'all' } } });
    expect(skillAudienceRequest({ type: 'all' })).toEqual({ version: 'v2', body: { audienceMode: 'all', visibilityDepartmentIds: [] } });
  });
});
