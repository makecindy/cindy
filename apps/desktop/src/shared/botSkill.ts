export interface BotSkillSummary {
  slug: string;
  name: string;
  description: string;
  updatedAt: string;
  enabled?: boolean;
}

export interface BotSkillListItem extends BotSkillSummary {
  unreadable?: true;
  hasSidecarFiles?: true;
}

export interface BotSkillDetail extends BotSkillSummary {
  body: string;
}

export interface BotSkillSaveInput {
  slug: string;
  name: string;
  description: string;
  body: string;
  expectedUpdatedAt?: string;
}

export interface BotCoreSkill {
  name: string;
  description: string;
  body: string;
}
