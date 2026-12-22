import { DEVICE_TERMINAL_IPC } from '../hostIpcEntries/deviceTerminal.js';
import { WAVE4_DEVICE_OPS_IPC } from '../hostIpcEntries/wave4DeviceOps.js';
import { WAVE4_TASK_SHARING_IPC } from '../hostIpcEntries/wave4TaskSharing.js';

export const families = {
  'device-terminal': DEVICE_TERMINAL_IPC,
  'wave4-device-ops': WAVE4_DEVICE_OPS_IPC,
  'wave4-task-sharing': WAVE4_TASK_SHARING_IPC,
};
