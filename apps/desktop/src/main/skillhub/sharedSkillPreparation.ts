import { createLogger } from '../logger';

const log = createLogger('skillhub');

export async function joinSharedSkillPreparation(
  prepare: (() => Promise<void>) | undefined,
  listing: 'scan' | 'remote-scan' | 'setup-migration' | 'bot-runtime' | 'bot-capability',
): Promise<void> {
  try {
    await prepare?.();
  } catch (error) {
    log.warn('shared Skill preparation failed before listing', {
      listing,
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
}
