import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  classicalReplyStyleContextOf,
  isClassicalReplyStyle,
  type ClassicalReplyStyleContext,
  type ClassicalReplyStyleId,
} from '@cindy/maker-shared/classical-reply';

const STORAGE_KEYS = {
  classical: 'xdt-maker.mobile.classical-reply-style.v1',
  modern: 'xdt-maker.mobile.classical-reply-style.modern.v1',
} as const satisfies Record<ClassicalReplyStyleContext, string>;

type StoredStyles = Record<ClassicalReplyStyleContext, ClassicalReplyStyleId | null>;

const current: StoredStyles = { classical: null, modern: null };
const dirtyContexts = new Set<ClassicalReplyStyleContext>();

export function currentClassicalStyle(context: ClassicalReplyStyleContext): ClassicalReplyStyleId | null {
  return current[context];
}

export function currentClassicalStyleForLocale(locale: string | null | undefined): ClassicalReplyStyleId | null {
  return currentClassicalStyle(classicalReplyStyleContextOf(locale));
}

let hydration: Promise<StoredStyles> | null = null;

export function readClassicalStyle(): Promise<StoredStyles> {
  hydration ??= (async () => {
    const read = (key: string) => AsyncStorage.getItem(key).catch(() => null);
    const [classical, modern] = await Promise.all([read(STORAGE_KEYS.classical), read(STORAGE_KEYS.modern)]);
    if (!dirtyContexts.has('classical')) {
      current.classical = isClassicalReplyStyle(classical) ? classical : null;
    }
    if (!dirtyContexts.has('modern')) {
      current.modern = isClassicalReplyStyle(modern) ? modern : null;
    }
    return { ...current };
  })();
  return hydration;
}

export async function saveClassicalStyle(
  context: ClassicalReplyStyleContext,
  style: ClassicalReplyStyleId,
): Promise<void> {
  dirtyContexts.add(context);
  current[context] = style;
  await AsyncStorage.setItem(STORAGE_KEYS[context], style).catch(() => undefined);
}

void readClassicalStyle();
