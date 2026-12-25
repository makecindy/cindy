type Relabel = (text: string) => string;

type AnyFn = (...args: never[]) => unknown;

export type UiPackOverrides<T> = {
  [K in keyof T]?: NonNullable<T[K]> extends AnyFn
    ? T[K]
    : NonNullable<T[K]> extends readonly unknown[]
      ? T[K]
      : NonNullable<T[K]> extends object
        ? Partial<NonNullable<T[K]>>
        : T[K];
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function relabelValue(value: unknown, relabel: Relabel): unknown {
  if (typeof value === 'string') return relabel(value);
  if (typeof value === 'function') {
    return (...args: unknown[]) =>
      relabelValue((value as (...input: unknown[]) => unknown)(...args), relabel);
  }
  if (Array.isArray(value)) return value.map((item) => relabelValue(item, relabel));
  if (isPlainObject(value)) return relabeledView(value, relabel);
  return value;
}

function readOwn(target: object, key: string): { found: boolean; value?: unknown } {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (!descriptor) return { found: false };
  return { found: true, value: descriptor.get ? descriptor.get.call(target) : descriptor.value };
}

function relabeledView(
  source: Record<string, unknown>,
  relabel: Relabel,
  overrides?: Record<string, unknown>,
): Record<string, unknown> {
  const view: Record<string, unknown> = {};
  const keys = new Set([...Object.keys(source), ...(overrides ? Object.keys(overrides) : [])]);
  for (const key of keys) {
    Object.defineProperty(view, key, {
      enumerable: true,
      configurable: true,
      get: () => {
        const override = overrides ? readOwn(overrides, key) : { found: false };
        if (override.found) {
          const base = source[key];
          if (isPlainObject(override.value) && isPlainObject(base)) {
            return relabeledView(base, relabel, override.value);
          }
          return override.value;
        }
        return relabelValue(source[key], relabel);
      },
    });
  }
  return view;
}

export function relabeledUiPack<T extends object>(
  source: T,
  relabel: Relabel,
  overrides?: UiPackOverrides<T>,
): T {
  return relabeledView(
    source as Record<string, unknown>,
    relabel,
    overrides as Record<string, unknown> | undefined,
  ) as T;
}

export function telegramChannelRelabel(channelName: () => string): Relabel {
  return (text) => {
    if (!text.includes('Telegram') && !text.includes('TG')) return text;
    const name = channelName();
    return text.replaceAll('Telegram', name).replace(/\bTG\b/g, name);
  };
}
