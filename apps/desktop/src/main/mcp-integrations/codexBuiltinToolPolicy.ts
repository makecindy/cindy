export const CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY = '__cindyDisabledBuiltinPluginIds';
export const CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY = '__cindyAllowedBuiltinPluginIds';

function readStringArray(
  vendorOptions: Readonly<Record<string, unknown>> | undefined,
  key: string,
): string[] | null {
  const raw = vendorOptions?.[key];
  if (!Array.isArray(raw) || !raw.every((value) => typeof value === 'string')) return null;
  return [...raw];
}

export function readDisabledBuiltinPluginIds(
  vendorOptions: Readonly<Record<string, unknown>> | undefined,
): string[] | null {
  return readStringArray(vendorOptions, CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY);
}

export function readAllowedBuiltinPluginIds(
  vendorOptions: Readonly<Record<string, unknown>> | undefined,
): string[] | null {
  return readStringArray(vendorOptions, CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY);
}

export function isFrozenMcpServerAllowed(
  vendorOptions: Readonly<Record<string, unknown>> | undefined,
  serverName: string,
): boolean {
  if (readAllowedBuiltinPluginIds(vendorOptions) === null) return true;
  const mounted = vendorOptions?.cindyRuntimeMcpServerNames;
  return Array.isArray(mounted) && mounted.includes(serverName);
}

export function isFrozenBuiltinPluginAllowed(
  vendorOptions: Readonly<Record<string, unknown>> | undefined,
  pluginId: string,
): boolean {
  const allowed = readAllowedBuiltinPluginIds(vendorOptions);
  if (allowed) return allowed.includes(pluginId);
  return !readDisabledBuiltinPluginIds(vendorOptions)?.includes(pluginId);
}
