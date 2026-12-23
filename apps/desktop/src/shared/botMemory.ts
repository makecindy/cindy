export const BOT_MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'] as const;
export type BotMemoryType = (typeof BOT_MEMORY_TYPES)[number];

export const BOT_MEMORY_TITLE_MAX = 100;
export const BOT_MEMORY_BODY_MAX_BYTES = 8192;
export const BOT_PROJECT_MEMORY_BODY_MAX_BYTES = 56 * 1024;

export interface BotMemorySummary {
  filename: string;
  type: BotMemoryType;
  title: string;
  preview: string;
  updatedAt: string;
}

export interface BotMemoryDetail {
  filename: string;
  type: BotMemoryType;
  title: string;
  body: string;
  updatedAt: string;
}

export interface BotMemoryUpdateInput {
  botId: string;
  filename: string;
  title: string;
  body: string;
  expectedUpdatedAt: string;
}

export interface BotMemoryDeleteInput {
  botId: string;
  filename: string;
  expectedUpdatedAt: string;
}

export const BOT_MEMORY_CHANGED = 'bot-memory-changed';
