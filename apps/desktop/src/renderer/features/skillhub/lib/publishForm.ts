import type { SkillAudience } from '../../../../shared/skillhubAudience';

export type PublishVisibility = 'PUBLIC' | 'DEPARTMENT_SCOPED' | 'PRIVATE';

export type PublisherMode = 'personal' | 'team';

export interface PublishFormValues {
  name: string;
  version: string;
  displayName: string;
  summary: string;
  description: string;
  visibility: PublishVisibility;
  publisherMode: PublisherMode;
  ownerTeamSlug: string;
  visibleDeptIds: string[];
  sharedTeamSlugs: string[];
  changelog: string;
  categorySlugs: string[];
}

export interface PublishCategoryOption {
  slug: string;
  name?: string;
}

export type PlatformTagSelectionValidation =
  | { ok: true }
  | { ok: false; reason: 'loading' | 'load-error' | 'empty' | 'invalid' };

export function validatePlatformTagSelection({
  loading,
  error,
  categories = [],
  selectedSlugs,
}: {
  loading: boolean;
  error: string | null;
  categories?: PublishCategoryOption[];
  selectedSlugs: string[];
}): PlatformTagSelectionValidation {
  const slugs = [...new Set(selectedSlugs.map((slug) => slug.trim()).filter(Boolean))];
  if (slugs.length === 0) return { ok: true };
  if (loading) return { ok: false, reason: 'loading' };
  if (error) return { ok: false, reason: 'load-error' };
  if (categories.length === 0) return { ok: false, reason: 'empty' };

  if (slugs.length > 50 || slugs.some((slug) => !categories.some((category) => category.slug === slug))) {
    return { ok: false, reason: 'invalid' };
  }
  return { ok: true };
}

export type VisibilityScopeValidation =
  | { ok: true }
  | { ok: false; reason: 'publisher-team-required' }
  | { ok: false; reason: 'audience-required' };

export function validateVisibilityScope(form: Pick<
  PublishFormValues,
  'visibility' | 'publisherMode' | 'ownerTeamSlug' | 'visibleDeptIds' | 'sharedTeamSlugs'
>): VisibilityScopeValidation {
  if (form.publisherMode === 'team' && !form.ownerTeamSlug) {
    return { ok: false, reason: 'publisher-team-required' };
  }
  if (
    form.visibility === 'DEPARTMENT_SCOPED' &&
    form.publisherMode === 'personal' &&
    form.visibleDeptIds.length === 0 &&
    form.sharedTeamSlugs.length === 0
  ) {
    return { ok: false, reason: 'audience-required' };
  }
  return { ok: true };
}

export function isDeptSlug(slug: string): boolean {
  return slug.startsWith('od-');
}

export function deptMirrorTeamSlug(deptId: string): string {
  return deptId;
}

export function matchesDeptMirrorTeamSlug(
  deptId: string,
  teamSlug: string,
  teamSource?: string | null,
): boolean {
  if (deptMirrorTeamSlug(deptId) === teamSlug) return true;
  if (teamSource !== 'dept' && teamSource !== 'xdt-maker') return false;
  const sanitized = deptId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `dept-${sanitized}` === teamSlug;
}

export function buildSkillhubPublishParams({
  form,
  publishAbsolutePath,
  submitName,
  isFirstPublish,
  ownerType,
  categories = [],
  audience,
}: {
  form: PublishFormValues;
  publishAbsolutePath: string;
  submitName: string;
  isFirstPublish: boolean;
  ownerType?: 'personal' | 'organization' | null;
  categories?: PublishCategoryOption[];
  audience?: SkillAudience;
}): SkillhubPublishParams {
  const availableSlugs = new Set(categories.map((category) => category.slug));
  const categorySlugs = [...new Set(form.categorySlugs.map((slug) => slug.trim()).filter(Boolean))]
    .filter((slug) => availableSlugs.has(slug));
  const teamPublisher = ownerType === undefined
    && form.visibility !== 'PRIVATE' && form.publisherMode === 'team' && form.ownerTeamSlug
    ? form.ownerTeamSlug
    : undefined;

  const params: SkillhubPublishParams = {
    absolutePath: publishAbsolutePath,
    name: submitName,
    isFirstPublish,
    version: form.version,
    displayName: form.displayName,
    summary: form.summary,
    description: form.description,
    ...(isFirstPublish && {
      tags: categorySlugs,
      visibility: form.visibility,
      visibleSlugs: ownerType === undefined && form.visibility === 'DEPARTMENT_SCOPED'
        ? [...form.visibleDeptIds, ...form.sharedTeamSlugs]
        : [],
      ...(ownerType === 'organization' && form.visibility === 'DEPARTMENT_SCOPED' && audience
        ? { audience }
        : {}),
      ...(teamPublisher
        ? isDeptSlug(teamPublisher)
          ? { deptTeamSlug: teamPublisher }
          : { teamSlug: teamPublisher }
        : {}),
    }),
    ...(form.changelog.trim() && { changelog: form.changelog.trim() }),
  };

  return params;
}
