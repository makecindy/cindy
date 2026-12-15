import { COMPOSER_DRAFTS_IPC } from './composerDrafts.js';

export const WAVE4_SESSION_RECORDS_IPC = COMPOSER_DRAFTS_IPC.map(entry => ({
  ...entry,
  documentScope: 'connection' as const,
}));
