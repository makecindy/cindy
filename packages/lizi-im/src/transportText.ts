export type TransportTextVars = Record<string, string | number>;
export type TransportTextResolver = (key: string, vars?: TransportTextVars) => string | null;

let resolver: TransportTextResolver | null = null;

export function setTransportTextResolver(fn: TransportTextResolver | null): void {
  resolver = fn;
}

const PLACEHOLDER = /\{\{\s*([\w.-]+)\s*\}\}/g;

function fill(template: string, vars?: TransportTextVars): string {
  if (!vars) return template;
  return template.replace(PLACEHOLDER, (match, name: string) => {
    const value = vars[name];
    return value === undefined ? match : String(value);
  });
}

export function tt(key: string, fallbackZh: string, vars?: TransportTextVars): string {
  if (resolver) {
    try {
      const resolved = resolver(key, vars);
      if (typeof resolved === 'string' && resolved.length > 0) return resolved;
    } catch {
    }
  }
  return fill(fallbackZh, vars);
}
