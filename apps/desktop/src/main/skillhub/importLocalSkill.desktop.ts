import { app } from 'electron';
import { getCurrentDataOwnerId, getCurrentUserId } from '../authManager';
import { importLocalSkill as importSkill } from './importLocalSkill';

export { inspectLocalSkill } from './importLocalSkill';

export const importLocalSkill = importSkill.bind(null, {
  userDataDir: () => app.getPath('userData'),
  getCurrentDataOwnerId: () => getCurrentDataOwnerId(),
  getCurrentUserId: () => getCurrentUserId(),
});
