import { app } from 'electron';
import { getCurrentDataOwnerId, getCurrentUserId } from '../authManager';
import { importLocalSkill as importSkill } from './importLocalSkill';

export { inspectLocalSkill, type LocalSkillImportOwner } from './importLocalSkill';

export function currentLocalSkillImportIdentity(): { userId: string | null; dataOwnerId: string | null } {
  return { userId: getCurrentUserId(), dataOwnerId: getCurrentDataOwnerId() };
}

export const importLocalSkill = importSkill.bind(null, {
  userDataDir: () => app.getPath('userData'),
  getCurrentDataOwnerId: () => getCurrentDataOwnerId(),
  getCurrentUserId: () => getCurrentUserId(),
});
