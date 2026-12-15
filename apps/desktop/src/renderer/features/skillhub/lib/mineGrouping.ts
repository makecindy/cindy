export interface MineOwnerGroup<T> {
  key: string;
  label: string;
  isPersonal: boolean;
  skills: T[];
}

export function groupMineByOwner<T extends {
  ownerType?: string;
  authorId: string;
  authorName: string;
}>(items: T[]): MineOwnerGroup<T>[] {
  const personal: T[] = [];
  const teams = new Map<string, { name: string; skills: T[] }>();
  for (const it of items) {
    if (it.ownerType === 'org' || it.ownerType === 'organization') {
      const g = teams.get(it.authorId) ?? { name: it.authorName, skills: [] };
      g.skills.push(it);
      teams.set(it.authorId, g);
    } else {
      personal.push(it);
    }
  }
  const groups: MineOwnerGroup<T>[] = [];
  if (personal.length > 0) {
    groups.push({ key: 'personal', label: '', isPersonal: true, skills: personal });
  }
  for (const [slug, g] of teams) {
    groups.push({ key: slug, label: g.name, isPersonal: false, skills: g.skills });
  }
  return groups;
}
