import { createLogger } from './logger';

const log = createLogger('startup');
const reached = new Set<string>();

export function msSinceProcessStart(): number {
  return Math.round(process.uptime() * 1000);
}

export function markStartupMilestone(name: string): boolean {
  if (reached.has(name)) return false;
  reached.add(name);
  log.info(`milestone ${name} t+${msSinceProcessStart()}ms`);
  return true;
}

export function __resetStartupMilestonesForTests(): void {
  reached.clear();
}
