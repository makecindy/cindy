export type SkillSource = 'skillhub' | 'local';

export function deriveSkillSource(
  origin: 'installed' | 'published' | 'learned' | 'imported' | null | undefined,
  hasRegistryEntry: boolean,
  isMine: boolean | null | undefined,
): SkillSource {
  if (origin === 'installed') return 'skillhub';
  if (origin === 'published' || origin === 'learned' || origin === 'imported') return 'local';
  if (hasRegistryEntry && isMine === false) return 'skillhub';
  return 'local';
}
