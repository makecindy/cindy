import AsyncStorage from '@react-native-async-storage/async-storage';

export const DISMISSED_TESTFLIGHT_BUILD_KEY = 'cindy.mobile.update.dismissedTestFlightBuild';

const DIGITS_ONLY_PATTERN = /^\d+$/;

export function isValidTestFlightBuildNumber(value: string | null | undefined): value is string {
  const trimmed = String(value ?? '').trim();
  return DIGITS_ONLY_PATTERN.test(trimmed);
}

export function isTestFlightBuildDismissed(
  buildNumber: string | null | undefined,
  dismissedBuildNumber: string | null | undefined,
): boolean {
  const target = String(buildNumber ?? '').trim();
  const dismissed = String(dismissedBuildNumber ?? '').trim();
  if (!DIGITS_ONLY_PATTERN.test(target) || !DIGITS_ONLY_PATTERN.test(dismissed)) {
    return false;
  }
  return BigInt(dismissed) >= BigInt(target);
}

export function pickHigherBuildNumber(
  a: string | null | undefined,
  b: string | null | undefined,
): string | null {
  const cleanA = String(a ?? '').trim();
  const cleanB = String(b ?? '').trim();
  const validA = DIGITS_ONLY_PATTERN.test(cleanA);
  const validB = DIGITS_ONLY_PATTERN.test(cleanB);
  if (validA && validB) {
    return BigInt(cleanA) >= BigInt(cleanB) ? cleanA : cleanB;
  }
  if (validA) return cleanA;
  if (validB) return cleanB;
  return null;
}

export async function readDismissedTestFlightBuild(): Promise<string | null> {
  try {
    const raw = await AsyncStorage.getItem(DISMISSED_TESTFLIGHT_BUILD_KEY);
    if (!raw) return null;
    const trimmed = raw.trim();
    return DIGITS_ONLY_PATTERN.test(trimmed) ? trimmed : null;
  } catch {
    return null;
  }
}

let dismissWriteChain: Promise<void> = Promise.resolve();

export function writeDismissedTestFlightBuild(buildNumber: string): Promise<boolean> {
  const trimmed = String(buildNumber ?? '').trim();
  if (!DIGITS_ONLY_PATTERN.test(trimmed)) return Promise.resolve(false);

  const task = dismissWriteChain.then(async (): Promise<boolean> => {
    try {
      const existing = await readDismissedTestFlightBuild();
      if (existing && BigInt(existing) >= BigInt(trimmed)) {
        return true;
      }
      await AsyncStorage.setItem(DISMISSED_TESTFLIGHT_BUILD_KEY, trimmed);
      return true;
    } catch {
      return false;
    }
  });

  dismissWriteChain = task.then(() => undefined, () => undefined);
  return task;
}
