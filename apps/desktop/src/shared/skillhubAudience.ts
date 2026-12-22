import { parseVisibilityAudience } from '@cindy/plugin-protocol';

export type SkillAudience =
  | { type: 'all' }
  | { type: 'matchAny'; departmentIds?: string[]; membershipIds?: string[]; emails?: string[] };

export const SKILL_AUDIENCE_EMAIL_MAX_LENGTH = 254;
export const ALL_MEMBERS_SKILL_AUDIENCE: SkillAudience = { type: 'all' };

export function parseSkillAudience(value: unknown): SkillAudience | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (Object.keys(value).some(key => !['type', 'departmentIds', 'membershipIds', 'emails'].includes(key))) return null;
  if ('type' in value && value.type === 'all' && Object.keys(value).length !== 1) return null;
  try {
    const audience = parseVisibilityAudience(value, 'visibilityAudience', { existingRoles: [] });
    if (audience.type === 'all') return { type: 'all' };
    if (audience.emails?.some(email => email.length > SKILL_AUDIENCE_EMAIL_MAX_LENGTH || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) return null;
    if (audience.membershipIds?.some(id => id.length > 128 || id !== id.trim())) return null;
    if (audience.departmentIds?.some(id => id.length > 191 || id !== id.trim())) return null;
    const { roles: _roles, ...rest } = audience;
    return { ...rest, type: 'matchAny' };
  } catch {
    return null;
  }
}

export function isDepartmentOnlyAudience(audience: SkillAudience): boolean {
  return audience.type === 'all' || (!audience.membershipIds?.length && !audience.emails?.length);
}

export function isMissingSkillAudienceRoute(error: { statusCode: number; code: string; message: string }): boolean {
  return error.statusCode === 404 && (
    error.code === 'HTTP_404' || error.code === 'ROUTE_NOT_FOUND'
    || (error.code === 'NOT_FOUND' && error.message === '资源不存在')
  );
}

export function skillAudienceRequest(audience: SkillAudience, replaceIdentityAudience = false): {
  version: 'v2' | 'v3';
  body: Record<string, unknown>;
} {
  if (replaceIdentityAudience || !isDepartmentOnlyAudience(audience)) return { version: 'v3', body: { visibilityAudience: audience } };
  const departmentIds = audience.type === 'matchAny' ? audience.departmentIds ?? [] : [];
  return {
    version: 'v2',
    body: { audienceMode: departmentIds.length ? 'departments' : 'all', visibilityDepartmentIds: departmentIds },
  };
}

export function skillAudienceFromServer(raw: {
  visibilityAudience?: unknown;
  audienceMode?: unknown;
  visibleDepts?: unknown;
  sharedTeams?: unknown;
}): SkillAudience | null {
  if (raw.visibilityAudience !== undefined) return parseSkillAudience(raw.visibilityAudience);
  if (raw.audienceMode === 'all') return { type: 'all' };
  if (raw.audienceMode === undefined && raw.sharedTeams !== undefined
    && (!Array.isArray(raw.sharedTeams) || raw.sharedTeams.length > 0)) return null;
  if (raw.audienceMode === undefined && Array.isArray(raw.visibleDepts) && !raw.visibleDepts.length) {
    return { type: 'all' };
  }
  if ((raw.audienceMode === 'departments' || raw.audienceMode === undefined) && Array.isArray(raw.visibleDepts)) {
    return parseSkillAudience({ type: 'matchAny', departmentIds: raw.visibleDepts });
  }
  return null;
}
