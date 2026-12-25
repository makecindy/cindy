import { deviceTerminalFamily } from '../device-terminal.js';
import { wave4DeviceOpsFamily } from '../wave4-device-ops.js';
import { wave4TaskSharingFamily } from '../wave4-task-sharing.js';

export const families = [
  deviceTerminalFamily,
  wave4DeviceOpsFamily,
  wave4TaskSharingFamily,
] as const;
