export function restoreOpenFolderArgument(value: string): string {
  if (process.platform !== 'win32' || !value.endsWith('"')) return value;
  return `${value.slice(0, -1)}\\`;
}
