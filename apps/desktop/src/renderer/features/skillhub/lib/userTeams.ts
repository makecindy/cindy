export interface SkillhubUserTeam {
  slug: string;
  type?: string;
  source?: string | null;
  isPersonal?: boolean;
}

export function isMaterializedDepartmentTeam(
  team: Pick<SkillhubUserTeam, 'slug' | 'source'>,
): boolean {
  return (
    team.source === 'dept' ||
    team.source === 'xdt-maker' ||
    team.slug.startsWith('od-')
  );
}

export function selectableUserTeams<T extends SkillhubUserTeam>(teams: readonly T[]): T[] {
  const seenSlugs = new Set<string>();
  return teams.filter((team) => {
    if (
      team.isPersonal ||
      team.type === 'personal' ||
      isMaterializedDepartmentTeam(team) ||
      seenSlugs.has(team.slug)
    ) {
      return false;
    }
    seenSlugs.add(team.slug);
    return true;
  });
}
