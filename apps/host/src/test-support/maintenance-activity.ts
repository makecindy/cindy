import type { MaintenanceActivity } from '../maintenance-drain.js';

export function idleMaintenanceSources(): MaintenanceActivity {
  const idle = () => 0;
  return {
    turn: idle, interaction: idle, 'queue-write': idle, background: idle, scheduler: idle,
    terminal: idle, pi: idle, collaboration: idle, remote: idle, ghost: idle, slot: idle,
  };
}
