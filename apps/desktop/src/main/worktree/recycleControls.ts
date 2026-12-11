import { isWorktreeRecycleRetrySuspended } from './recycleMaintenance.js';
import { listWorktreeRecycleStatus as listStatus } from './recycleControlsCore.js';

export { controlWorktreeRecycle } from './recycleControlsCore.js';
export function listWorktreeRecycleStatus() {
  return listStatus(isWorktreeRecycleRetrySuspended);
}
