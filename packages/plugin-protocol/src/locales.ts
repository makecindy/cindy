export const GHOST_LOCALES = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'pt-PT', 'pt-BR', 'id', 'it'] as const;
export type GhostLocale = (typeof GHOST_LOCALES)[number];
