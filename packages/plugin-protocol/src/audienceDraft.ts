import { sameVisibilityAudience, VISIBILITY_AUDIENCE_EMAIL_MAX_LENGTH, VISIBILITY_AUDIENCE_MAX_EMAILS, VISIBILITY_AUDIENCE_MAX_ITEMS } from './visibilityAudience.js';

export interface AudienceDepartment {
  id: string;
  name: string;
  parentId: string | null;
  sortOrder: number;
}

export type DraftVisibilityAudience = { type: 'all' } | {
  type: 'matchAny';
  departmentIds?: string[];
  membershipIds?: string[];
  emails?: string[];
  roles?: string[];
};

export interface AudienceMember {
  membershipId: string;
  displayName: string | null;
  email: string | null;
  department?: { id: string; name: string } | null;
}

export interface AudienceDraft {
  mode: 'all' | 'matchAny';
  departmentIds: string[];
  members: AudienceMember[];
  emails: string[];
  roles: string[];
}

export const EMPTY_SPECIFIED_DRAFT: AudienceDraft = {
  mode: 'matchAny', departmentIds: [], members: [], emails: [], roles: [],
};

export const ALL_MEMBERS_DRAFT: AudienceDraft = {
  mode: 'all', departmentIds: [], members: [], emails: [], roles: [],
};

export function memberLabel(member: AudienceMember): string {
  return member.displayName || member.email || member.membershipId;
}

export function memberDetail(member: AudienceMember): string | null {
  if (member.department?.name) return member.department.name;
  return member.email && member.email !== memberLabel(member) ? member.email : null;
}

export function draftOf(
  audience: DraftVisibilityAudience | undefined,
  known: readonly AudienceMember[] = [],
): AudienceDraft {
  if (!audience || audience.type === 'all') return { ...ALL_MEMBERS_DRAFT };
  const byId = new Map(known.map((member) => [member.membershipId, member]));
  return {
    mode: 'matchAny',
    departmentIds: [...(audience.departmentIds ?? [])],
    members: (audience.membershipIds ?? []).map(
      (id) => byId.get(id) ?? { membershipId: id, displayName: null, email: null },
    ),
    emails: [...(audience.emails ?? [])],
    roles: [...(audience.roles ?? [])],
  };
}

export function draftItemCount(draft: AudienceDraft): number {
  return draft.departmentIds.length + draft.members.length + draft.emails.length + draft.roles.length;
}

export type AudienceLimitKind = 'departments' | 'members' | 'emails' | 'roles';

export type AudienceLimit = { kind: AudienceLimitKind; count: number; max: number } | { kind: 'payload' };

type AudienceWrite = {
  sizeBytes?: number;
  current?: DraftVisibilityAudience;
  expectedVisibilityRevision?: string;
  explicit?: boolean;
};

export function audiencePayloadTooLarge(visibilityAudience: DraftVisibilityAudience, write?: AudienceWrite): boolean {
  const request = {
    visibilityAudience,
    expectedVisibilityRevision: write?.expectedVisibilityRevision,
    ...(write?.sizeBytes !== undefined ? { sizeBytes: write.sizeBytes, sha256: '0'.repeat(64) } : {}),
  };
  if (new TextEncoder().encode(JSON.stringify(request)).length <= 512 * 1024) return false;
  if (write?.explicit || !write?.current) return true;
  const roles = write.current.type === 'matchAny' ? write.current.roles : undefined;
  return !sameVisibilityAudience(visibilityAudience, write.current, roles);
}

export function audienceOverLimit(
  draft: AudienceDraft,
  write?: AudienceWrite,
): AudienceLimit | null {
  if (draft.mode === 'all') return null;
  const counts: Array<[AudienceLimitKind, number]> = [
    ['departments', draft.departmentIds.length],
    ['members', draft.members.length],
    ['emails', draft.emails.length],
    ['roles', draft.roles.length],
  ];
  for (const [kind, count] of counts) {
    const max = kind === 'emails' ? VISIBILITY_AUDIENCE_MAX_EMAILS : VISIBILITY_AUDIENCE_MAX_ITEMS;
    if (count > max) return { kind, count, max };
  }
  const visibilityAudience = audienceOf(draft);
  if (!visibilityAudience) return null;
  if (audiencePayloadTooLarge(visibilityAudience, write)) return { kind: 'payload' };
  return null;
}

export function audienceOf(draft: AudienceDraft): DraftVisibilityAudience | null {
  if (draft.mode === 'all') return { type: 'all' };
  if (draftItemCount(draft) === 0) return null;
  const membershipIds = draft.members.map((member) => member.membershipId);
  return {
    type: 'matchAny',
    ...(draft.departmentIds.length ? { departmentIds: [...draft.departmentIds] } : {}),
    ...(membershipIds.length ? { membershipIds } : {}),
    ...(draft.emails.length ? { emails: [...draft.emails] } : {}),
    ...(draft.roles.length ? { roles: [...draft.roles] } : {}),
  };
}

export type DepartmentIndex = ReadonlyMap<string, AudienceDepartment>;

export function indexDepartments(departments: readonly AudienceDepartment[] | null): DepartmentIndex {
  return new Map((departments ?? []).map((department) => [department.id, department]));
}

export function departmentAncestors(id: string, byId: DepartmentIndex): string[] {
  const chain: string[] = [];
  for (
    let parent = byId.get(id)?.parentId ?? null;
    parent && byId.has(parent) && !chain.includes(parent) && parent !== id;
    parent = byId.get(parent)?.parentId ?? null
  ) {
    chain.push(parent);
  }
  return chain;
}

export function isDepartmentCovered(id: string, selected: ReadonlySet<string>, byId: DepartmentIndex): boolean {
  return departmentAncestors(id, byId).some(parent => selected.has(parent));
}

export function isMemberCovered(member: AudienceMember, selected: ReadonlySet<string>, byId: DepartmentIndex): boolean {
  const id = member.department?.id;
  return !!id && (selected.has(id) || isDepartmentCovered(id, selected, byId));
}

export function departmentParentName(id: string, byId: DepartmentIndex): string | null {
  const parent = departmentAncestors(id, byId)[0];
  return parent ? byId.get(parent)?.name || null : null;
}

export function departmentPath(id: string, byId: DepartmentIndex): string {
  return departmentAncestors(id, byId)
    .reverse()
    .map((parent) => byId.get(parent)?.name ?? '')
    .filter(Boolean)
    .join(' / ');
}

export function childDepartments(
  departments: readonly AudienceDepartment[],
  byId: DepartmentIndex,
  parent: string | null,
): AudienceDepartment[] {
  return departments
    .filter((department) => (department.parentId && byId.has(department.parentId) ? department.parentId : null) === parent)
    .sort((left, right) => left.sortOrder - right.sortOrder || left.name.localeCompare(right.name));
}

export function toggleDepartment(draft: AudienceDraft, id: string, checked: boolean, byId: DepartmentIndex): AudienceDraft {
  return {
    ...draft,
    departmentIds: checked
      ? [...draft.departmentIds.filter((other) => other !== id && !departmentAncestors(other, byId).includes(id)), id]
      : draft.departmentIds.filter((other) => other !== id),
  };
}

export function toggleMember(draft: AudienceDraft, member: AudienceMember, checked: boolean): AudienceDraft {
  const without = draft.members.filter((item) => item.membershipId !== member.membershipId);
  return { ...draft, members: checked ? [...without, member] : without };
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function isAudienceEmail(text: string): boolean {
  return text.length <= VISIBILITY_AUDIENCE_EMAIL_MAX_LENGTH && EMAIL_PATTERN.test(text);
}

export function audienceEmailCandidate(keyword: string, found: readonly AudienceMember[] | null, searchFailed: boolean): string | null {
  const email = keyword.trim().toLowerCase();
  if (!isAudienceEmail(email) || (!found && !searchFailed) || found?.some(member => member.email?.toLowerCase() === email)) return null;
  return email;
}

export function toggleEmail(draft: AudienceDraft, email: string, checked: boolean): AudienceDraft {
  const normalized = email.trim().toLowerCase();
  const without = draft.emails.filter((item) => item !== normalized);
  return { ...draft, emails: checked ? [...without, normalized] : without };
}

export function removeRole(draft: AudienceDraft, role: string): AudienceDraft {
  return { ...draft, roles: draft.roles.filter((item) => item !== role) };
}

export function audienceSummaryNames(
  draft: AudienceDraft,
  departments: readonly AudienceDepartment[] | null,
  labels: { unknownDepartment: string; role: (role: string) => string; memberId: (id: string) => string },
): string[] | null {
  if (draft.departmentIds.length > 0 && !departments) return null;
  const byId = indexDepartments(departments);
  return [
    ...draft.departmentIds.map((id) => byId.get(id)?.name ?? labels.unknownDepartment),
    ...draft.members.map((member) =>
      member.displayName || member.email ? memberLabel(member) : labels.memberId(member.membershipId)),
    ...draft.emails,
    ...draft.roles.map(labels.role),
  ];
}
