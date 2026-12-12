type ManageRole = 'admin' | 'publisher' | 'viewer';

export function lacksTeamManagePermission(
  skill: { ownerType?: string; authorId: string },
  myRoleByTeamSlug: Map<string, ManageRole | undefined>,
): boolean {
  if (skill.ownerType !== 'org' && skill.ownerType !== 'organization') return false;
  const role = myRoleByTeamSlug.get(skill.authorId);
  if (role === undefined) return false;
  return role !== 'admin' && role !== 'publisher';
}
