import { ORGANIZATION_ROLES, parseVisibilityAudience, type VisibilityAudience } from '@cindy/plugin-protocol';

import {
  COLLEAGUE_SEARCH_LIMIT,
  COLLEAGUE_SEARCH_MAX_LENGTH,
  isAudienceEmail,
  type AuthorMemberReference,
  sameAuthorAudience,
  type AuthorVisibilityAudience,
  type Colleague,
} from '../../shared/pluginAuthor.js';
import {
  PUBLISHER_AUDIENCE_HINT_MAX_ITEMS,
  type PluginPublisherConfirmDecision,
  type PublisherAudienceContext,
  type PublisherAudienceHint,
  type PublisherAudienceUnresolved,
  type PublisherDeniedReason,
} from '../../shared/pluginPublisher.js';
import type { PluginAuthorApi } from '../plugin-author/api.js';
import { ServerApiError } from '../serverApiClient.js';

const ALL: AuthorVisibilityAudience = { type: 'all' };

export interface AudienceContextDeps {
  api: Pick<PluginAuthorApi, 'publishContext' | 'departments' | 'searchColleagues'>;
}

function deniedReason(error: unknown): PublisherDeniedReason | null {
  if (!(error instanceof ServerApiError)) return null;
  if (error.statusCode === 403) return 'forbidden';
  if (error.statusCode !== 409) return null;
  if (error.code === 'PLUGIN_ARCHIVED') return 'archived';
  if (error.code === 'COMMON_PLUGIN_MANAGED') return 'commonManaged';
  if (error.code === 'PLUGIN_REPOSITORY_MANAGED') return 'repositoryManaged';
  return null;
}

function cleanHintList(values: readonly string[] | undefined): string[] {
  const result: string[] = [];
  for (const value of values ?? []) {
    const text = value.trim();
    if (text && !result.includes(text)) result.push(text);
    if (result.length >= PUBLISHER_AUDIENCE_HINT_MAX_ITEMS) break;
  }
  return result;
}

export function normalizeAudienceHint(hint: PublisherAudienceHint | undefined) {
  if (!hint) return null;
  const normalized = {
    departments: cleanHintList(hint.departments),
    members: cleanHintList(hint.members),
    emails: cleanHintList(hint.emails),
  };
  return normalized.departments.length + normalized.members.length + normalized.emails.length > 0 ? normalized : null;
}

export async function resolveAudienceHint(
  api: AudienceContextDeps['api'],
  hint: NonNullable<ReturnType<typeof normalizeAudienceHint>>,
  signal: AbortSignal,
): Promise<{
  departmentIds: string[];
  members: AuthorMemberReference[];
  emails: string[];
  unresolved: PublisherAudienceUnresolved[];
}> {
  const unresolved: PublisherAudienceUnresolved[] = [];
  const departmentIds: string[] = [];
  const members: AuthorMemberReference[] = [];
  const emails: string[] = [];

  if (hint.departments.length > 0) {
    let departments: Awaited<ReturnType<PluginAuthorApi['departments']>> | null = null;
    try {
      departments = await api.departments(signal);
    } catch {
      departments = null;
    }
    for (const text of hint.departments) {
      const matches = (departments ?? []).filter((department) => department.name.trim() === text);
      if (matches.length === 1) {
        if (!departmentIds.includes(matches[0].id)) departmentIds.push(matches[0].id);
      } else {
        unresolved.push({ kind: 'department', text, reason: matches.length > 1 ? 'ambiguous' : 'not_found' });
      }
    }
  }

  for (const text of hint.members) {
    let found: Colleague[] = [];
    let truncated = false;
    try {
      if (text.length <= COLLEAGUE_SEARCH_MAX_LENGTH) {
        const results = await api.searchColleagues(text, signal);
        truncated = results.length >= COLLEAGUE_SEARCH_LIMIT;
        found = results.filter((member) => member.active);
      }
    } catch {
      found = [];
    }
    const lower = text.toLowerCase();
    const isEmail = isAudienceEmail(text);
    const matches = isEmail
      ? found.filter((member) => member.email?.toLowerCase() === lower)
      : found.filter((member) => member.displayName?.trim() === text);
    if (truncated && !isEmail) {
      unresolved.push({ kind: 'member', text, reason: 'ambiguous' });
    } else if (matches.length === 1) {
      const [match] = matches;
      if (!members.some((member) => member.membershipId === match.membershipId)) {
        members.push({
          membershipId: match.membershipId, displayName: match.displayName, email: match.email,
          ...(match.department ? { department: match.department } : {}),
        });
      }
    } else if (matches.length === 0 && isEmail) {
      if (!emails.includes(lower)) emails.push(lower);
    } else {
      unresolved.push({ kind: 'member', text, reason: matches.length > 1 ? 'ambiguous' : 'not_found' });
    }
  }

  for (const text of hint.emails) {
    const lower = text.toLowerCase();
    if (isAudienceEmail(lower)) {
      if (!emails.includes(lower)) emails.push(lower);
    } else {
      unresolved.push({ kind: 'email', text, reason: 'not_found' });
    }
  }
  return { departmentIds, members, emails, unresolved };
}

export async function loadPublisherAudienceContext(
  deps: AudienceContextDeps,
  input: { ghostId: string; hint?: PublisherAudienceHint },
  signal: AbortSignal,
): Promise<PublisherAudienceContext> {
  const hint = normalizeAudienceHint(input.hint);
  const keep = (reason?: 'legacyRoles'): PublisherAudienceContext =>
    hint || input.hint?.mode ? { kind: 'blocked', reason: reason ?? 'locked' } : { kind: 'locked', ...(reason ? { reason } : {}) };
  let context: Awaited<ReturnType<PluginAuthorApi['publishContext']>>;
  try {
    context = await deps.api.publishContext(input.ghostId, signal);
  } catch (error) {
    const reason = deniedReason(error);
    return reason ? { kind: 'denied', reason } : keep();
  }
  let current: AuthorVisibilityAudience = ALL;
  let members: AuthorMemberReference[] = [];
  const isNew = !context.exists;
  if (context.exists) {
    if (!context.canEdit) return keep();
    current = context.visibilityAudience;
    if (hasLegacyRoles(current)) return keep('legacyRoles');
    members = context.visibilityAudienceMembers;
  }

  const revision = context.audienceRevision ? { audienceRevision: context.audienceRevision } : {};
  if (!hint) {
    const reuse = !input.hint && context.exists && context.audienceRevision && context.canReuseAudience;
    return {
      kind: 'editable', isNew, current, initial: input.hint?.mode === 'all' ? ALL : current,
      members, unresolved: [], ...revision, ...(reuse ? { canReuseAudience: true } : {}),
    };
  }
  const resolved = await resolveAudienceHint(deps.api, hint, signal);
  const initial: AuthorVisibilityAudience | { type: 'matchAny' } = {
    type: 'matchAny',
    ...(resolved.departmentIds.length ? { departmentIds: resolved.departmentIds } : {}),
    ...(resolved.members.length ? { membershipIds: resolved.members.map((member) => member.membershipId) } : {}),
    ...(resolved.emails.length ? { emails: resolved.emails } : {}),
  };
  const known = new Map([...members, ...resolved.members].map((member) => [member.membershipId, member]));
  return {
    kind: 'editable',
    isNew,
    ...revision,
    current,
    initial,
    members: [...known.values()],
    unresolved: resolved.unresolved,
  };
}

function hasLegacyRoles(audience: AuthorVisibilityAudience): boolean {
  return audience.type === 'matchAny' &&
    (audience.roles ?? []).some((role) => !(ORGANIZATION_ROLES as readonly string[]).includes(role));
}

export class PublisherAudienceInvalidError extends Error {}

export function audienceToSend(
  context: PublisherAudienceContext | null,
  decision: PluginPublisherConfirmDecision,
): VisibilityAudience | undefined {
  if (!context || context.kind !== 'editable' || decision.visibilityAudience === undefined) return undefined;
  if (sameAuthorAudience(decision.visibilityAudience, context.current)) return undefined;
  let chosen: VisibilityAudience;
  try {
    const existingRoles = context.current.type === 'matchAny' ? context.current.roles ?? [] : [];
    chosen = parseVisibilityAudience(decision.visibilityAudience, 'visibilityAudience', { existingRoles });
  } catch {
    throw new PublisherAudienceInvalidError('Invalid visibility audience');
  }
  if (context.isNew && chosen.type === 'all') return undefined;
  if (sameAuthorAudience(chosen, context.current)) return undefined;
  return chosen;
}
