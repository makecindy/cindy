export type SkillInstallLockOwner =
  | 'market-install'
  | 'market-uninstall'
  | 'learn-apply'
  | 'local-import'
  | 'local-rename';

interface LockHolder {
  owner: SkillInstallLockOwner;
  token: symbol;
}

const holders = new Map<string, LockHolder>();

export function skillInstallLockKey(skillName: string): string {
  return skillName.toLowerCase();
}

export function tryAcquireSkillInstallLock(
  skillName: string,
  owner: SkillInstallLockOwner,
): (() => void) | null {
  const key = skillInstallLockKey(skillName);
  if (holders.has(key)) return null;
  const token = Symbol(skillName);
  holders.set(key, { owner, token });
  return () => {
    const current = holders.get(key);
    if (current && current.token === token) holders.delete(key);
  };
}

export function getSkillInstallLockOwner(skillName: string): SkillInstallLockOwner | null {
  return holders.get(skillInstallLockKey(skillName))?.owner ?? null;
}
