import type { GamepadFamily } from '../../shared/xboxGamepad.js';

export function computeSwitch2UsbWanted(input: {
  taskSlotsSuspended: boolean;
  nintendoDeviceEnabled: boolean;
  previewFamily: GamepadFamily | null;
}): boolean {
  if (input.taskSlotsSuspended) return false;
  return input.nintendoDeviceEnabled || input.previewFamily === 'nintendo';
}
