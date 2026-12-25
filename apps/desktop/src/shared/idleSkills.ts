export interface IdleSkill {
  id: string;
  absolutePath: string;
  lastUsedAt: number | null;
}

export type IdleSkillsResult =
  | { status: 'ready'; windowDays: number; skills: IdleSkill[] }
  | { status: 'pending' | 'unavailable'; windowDays: number; skills: [] };
