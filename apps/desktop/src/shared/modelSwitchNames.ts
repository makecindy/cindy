import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';

function safeName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (!name || name.length > 100 || /[\p{C}{}"\\=]|:\/\/|\b(?:bearer\s|sk-)/iu.test(name)) return null;
  return redactSensitiveText(name) === name ? name : null;
}

// Electron preserves the error message but drops custom Error properties.
export function modelSwitchNamesSuffix(current?: string, target?: string): string {
  const names = [safeName(current), safeName(target)];
  return names.some(Boolean) ? ` models=${JSON.stringify(names)}` : '';
}

export function readModelSwitchNames(message: string) {
  const match = / models=(\[.{1,220}\])$/u.exec(message);
  if (!match) return null;
  try {
    const names: unknown = JSON.parse(match[1]);
    if (!Array.isArray(names) || names.length !== 2) return null;
    return { current: safeName(names[0]), target: safeName(names[1]) };
  } catch {
    return null;
  }
}
