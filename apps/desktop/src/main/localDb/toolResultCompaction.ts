import { drainPersistQueue } from '../messagePersistBroadcaster.desktop.js';
import { compactSessionToolResults } from './toolResultCompactionCore.js';

export function compactSessionToolResultsBestEffort(options: Omit<Parameters<typeof compactSessionToolResults>[0], 'drainWrites'>) {
  return compactSessionToolResults({ ...options, drainWrites: drainPersistQueue });
}
