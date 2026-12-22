import { ownerScopedUserDataPath } from '../appSessionState.js';
import { CindyMakeHistoryStore } from './historyStore.js';

export function captureMakeHistoryStore(): CindyMakeHistoryStore {
  return new CindyMakeHistoryStore(ownerScopedUserDataPath('cindy-make-history'));
}
