import AsyncStorage from '@react-native-async-storage/async-storage';
import { DEFAULT_READING_SCALE, READING_SCALES, type ReadingScale } from './tokens';

const SCALE_KEY = 'cindy.mobile.reading-scale.v1';
const STATUS_KEY = 'cindy.mobile.color-blind-friendly.v1';
let writes = Promise.resolve();

export async function readReadingAppearance() {
  await writes;
  const [size, status] = await Promise.all([
    AsyncStorage.getItem(SCALE_KEY).catch(() => null),
    AsyncStorage.getItem(STATUS_KEY).catch(() => null),
  ]);
  return {
    scale: READING_SCALES.find(option => option === size) ?? DEFAULT_READING_SCALE,
    colorBlindFriendly: status === 'true',
  };
}

function saveOverride(key: string, value: string | null): Promise<void> {
  const write = writes.then(() => value === null
    ? AsyncStorage.removeItem(key)
    : AsyncStorage.setItem(key, value));
  writes = write.catch(() => undefined);
  return write;
}

export function saveReadingScale(scale: ReadingScale): Promise<void> {
  return saveOverride(SCALE_KEY, scale === DEFAULT_READING_SCALE ? null : scale);
}

export function saveColorBlindFriendly(enabled: boolean): Promise<void> {
  return saveOverride(STATUS_KEY, enabled ? 'true' : null);
}
