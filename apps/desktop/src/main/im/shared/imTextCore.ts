export type ImTextVars = Record<string, string | number | null | undefined>;

const PLACEHOLDER = /\{\{\s*([\w.-]+)\s*\}\}/g;

export function createImText(
  t: (key: string) => string,
  tCount: (key: string, count: number) => string,
) {
  return function imText(key: string, vars?: ImTextVars): string {
    const count = vars?.count;
    const raw = typeof count === 'number' ? tCount(key, count) : t(key);
    if (!vars) return raw;
    return raw.replace(PLACEHOLDER, (match, name: string) => {
      const value = vars[name];
      return value === undefined || value === null ? match : String(value);
    });
  }
}
