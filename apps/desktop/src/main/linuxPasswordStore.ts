export function linuxPasswordStoreRelaunchArgs(value: string): string[] {
  return ['gnome-libsecret', 'kwallet', 'kwallet5', 'kwallet6', 'basic'].includes(value)
    ? ['--password-store=' + value]
    : [];
}

export const LINUX_PASSWORD_STORE_ENV = 'CINDY_HOST_PASSWORD_STORE';

export function linuxPasswordStoreEnvironment(argv: readonly string[]): NodeJS.ProcessEnv {
  const value = argv.findLast(arg => arg.startsWith('--password-store='))?.slice('--password-store='.length) ?? '';
  return linuxPasswordStoreRelaunchArgs(value).length ? { [LINUX_PASSWORD_STORE_ENV]: value } : {};
}

const GNOME_LIBSECRET_DESKTOPS = new Set(['hyprland', 'labwc']);
const KNOWN_PASSWORD_STORES = new Set([
  'gnome-libsecret',
  'kwallet',
  'kwallet5',
  'kwallet6',
  'basic',
]);
const KNOWN_STORAGE_BACKENDS = new Set([
  'basic_text',
  'gnome_libsecret',
  'kwallet',
  'kwallet5',
  'kwallet6',
  'unknown',
  'unavailable',
]);

export function linuxDesktopIdentity(env: NodeJS.ProcessEnv): string {
  return (
    env.XDG_CURRENT_DESKTOP?.trim() ||
    env.XDG_SESSION_DESKTOP?.trim() ||
    env.DESKTOP_SESSION?.trim() ||
    ''
  );
}

export function linuxDesktopNeedsGnomeLibsecret(identity: string): boolean {
  if (!identity.trim()) return true;
  return identity
    .split(':')
    .some((name) => GNOME_LIBSECRET_DESKTOPS.has(name.trim().toLowerCase()));
}

export function configureLinuxPasswordStore({
  platform,
  env,
  commandLine,
}: {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  commandLine: {
    hasSwitch(name: string): boolean;
    appendSwitch(name: string, value: string): void;
  };
}): void {
  if (platform !== 'linux' || commandLine.hasSwitch('password-store')) return;
  if (linuxDesktopNeedsGnomeLibsecret(linuxDesktopIdentity(env))) {
    commandLine.appendSwitch('password-store', 'gnome-libsecret');
  }
}

export function redactPasswordStoreSwitch(value: string | undefined): string {
  if (value === undefined) return 'unset';
  if (value === '') return 'empty';
  return KNOWN_PASSWORD_STORES.has(value) ? value : 'explicit';
}

export function redactStorageBackend(value: string | undefined): string {
  if (!value) return 'unknown';
  return KNOWN_STORAGE_BACKENDS.has(value) ? value : 'unknown';
}

export function linuxCredentialFailureFields(input: {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  backend?: string;
  passwordStoreSwitch?: string;
}): Record<string, string | boolean> {
  if (input.platform !== 'linux') return {};
  return {
    backend: redactStorageBackend(input.backend),
    passwordStore: redactPasswordStoreSwitch(input.passwordStoreSwitch),
    desktopIdentityPresent: linuxDesktopIdentity(input.env).length > 0,
    sessionBusPresent: Boolean(input.env.DBUS_SESSION_BUS_ADDRESS?.trim()),
  };
}
