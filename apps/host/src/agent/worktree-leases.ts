import * as hostWorktreeRuntimeLeases from '../../../desktop/src/main/worktree/runtimeLeases.js';
import { createPrecreatedCancellation } from '../../../desktop/src/main/worktree/precreatedCancellationCore.js';
import { getAppDataDir, getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';

const app = {
  getPath: (name: 'userData' | 'appData') => (name === 'appData' ? getAppDataDir() : getUserDataDir()),
};

export { hostWorktreeRuntimeLeases };
export const hostPrecreatedCancellation = createPrecreatedCancellation({
  app, readOwnerId: () => getActiveDataOwnerPushStamp().dataOwnerId,
});
