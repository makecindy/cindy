export function pluginCardPlainText(escaped: string): string {
  return escaped.replace(/\\([\\`*_{}[\]()<>#+.!|~-])/g, '$1');
}
