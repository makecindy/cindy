import { AppState } from 'react-native';
import { flushParkedHistoryDiskWrites } from './remoteHistoryDiskCache';

/**
 * Leaving a task parks its history snapshot instead of serializing it on the navigation path.
 * Write the parked snapshots when the app goes to the background, before the OS may stop it.
 */
export function startHistoryDiskBackgroundFlush(): () => void {
  const subscription = AppState.addEventListener('change', (state) => {
    if (state === 'background') void flushParkedHistoryDiskWrites();
  });
  return () => subscription.remove();
}
