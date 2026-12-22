const CLOUD_WINDOW_ARGUMENT = '--cindy-cloud-window=';

export interface CloudWindowRole {
  instance: boolean;
}

export function createCloudWindowArgument(role: CloudWindowRole): string {
  return `${CLOUD_WINDOW_ARGUMENT}${role.instance ? 'instance' : 'client'}`;
}

export function readCloudWindowRole(argv: readonly string[]): CloudWindowRole | null {
  for (let index = argv.length - 1; index >= 0; index -= 1) {
    const argument = argv[index];
    if (!argument?.startsWith(CLOUD_WINDOW_ARGUMENT)) continue;
    const value = argument.slice(CLOUD_WINDOW_ARGUMENT.length);
    return value === 'instance' || value === 'client' ? { instance: value === 'instance' } : null;
  }
  return null;
}
