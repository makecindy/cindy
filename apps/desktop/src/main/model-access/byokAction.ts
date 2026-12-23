import type { ByokStatus } from '../../shared/modelAccess.js';

interface ByokControl {
  getStatus(): ByokStatus | Promise<ByokStatus>;
  sync(signal?: AbortSignal): Promise<unknown>;
}

export async function runByokAction(control: ByokControl, action: 'status' | 'retry', signal?: AbortSignal) {
  if (action === 'retry') await control.sync(signal);
  return control.getStatus();
}
