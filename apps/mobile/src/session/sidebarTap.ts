import Constants, { ExecutionEnvironment } from 'expo-constants';
import { Platform } from 'react-native';
import { Gesture } from '@/platform/gestureHandler';

export const sidebarTapsInWorklet = Platform.OS === 'android' && Constants.executionEnvironment !== ExecutionEnvironment.StoreClient;
const LONGEST_PRESS_MS = 60_000;

export function sidebarTap() {
  return Gesture.Tap().maxDuration(LONGEST_PRESS_MS).shouldCancelWhenOutside(false);
}
