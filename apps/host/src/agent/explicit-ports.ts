type OptionalKeys<T> = { [K in keyof T]-?: {} extends Pick<T, K> ? K : never }[keyof T];
type RequiredKeys<T> = Exclude<keyof T, OptionalKeys<T>>;

export type Explicit<T> = { [K in RequiredKeys<T>]: T[K] } & { [K in OptionalKeys<T>]: T[K] | undefined };

export function explicitPorts<T>(ports: Explicit<NonNullable<T>>): NonNullable<T> {
  return ports as NonNullable<T>;
}
