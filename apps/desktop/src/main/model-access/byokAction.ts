import type { ByokStatus } from '../../shared/modelAccess.js';

interface ByokControl {
  getStatus(): ByokStatus | Promise<ByokStatus>;
  sync(): Promise<unknown>;
}

export async function runByokAction(control: ByokControl, action: 'status' | 'retry') {
  if (action === 'retry') await control.sync();
  return control.getStatus();
}
