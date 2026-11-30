import { AppState } from 'react-native';
import { flushParkedHistoryDiskWrites } from './remoteHistoryDiskCache';

/**
 * Leaving a task parks its history snapshot instead of serializing it on the navigation path.
 * Write the parked snapshots when the app goes to the background, before the OS may stop it.
 * The open task page parks its own snapshot from its AppState listener, which may run after this
 * root one; flush after every listener of this change event has run.
 */
export function startHistoryDiskBackgroundFlush(): () => void {
  const subscription = AppState.addEventListener('change', (state) => {
    if (state === 'background') setTimeout(() => { void flushParkedHistoryDiskWrites(); }, 0);
  });
  return () => subscription.remove();
}
