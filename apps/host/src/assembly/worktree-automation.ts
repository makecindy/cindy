import { admittedOperation, type DomainAdmission } from '../agent/maintenance/admissionCore.js';
import { assembleWorktreeMaintenance } from './worktree-lifecycle.js';
import { assembleMemoryMaintenance } from './maker-memory-settings.js';
import { assembleScheduleWebhooks } from './schedule-webhooks-stage5.js';

export function assembleWorktreeAutomation(deps: {
  admission?: DomainAdmission;
  worktrees: Parameters<typeof assembleWorktreeMaintenance>[1];
  webhooks: Parameters<typeof assembleScheduleWebhooks>[1];
  memory: Parameters<typeof assembleMemoryMaintenance>[1];
}) {
  const webhooks = assembleScheduleWebhooks(deps.admission, deps.webhooks);
  return {
    startWebhookReceiver: admittedOperation(deps.admission, 'schedule-webhooks:start-receiver', lease => webhooks.start(lease)),
    stopWebhookReceiver: webhooks.stop,
    operations: {
      ...assembleWorktreeMaintenance(deps.admission, deps.worktrees),
      ...webhooks.operations,
      ...assembleMemoryMaintenance(deps.admission, deps.memory),
    },
  };
}
