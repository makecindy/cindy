export interface PluginAlertControl {
  pageId: string;
  enabled: boolean;
  current(): boolean;
  bound(): boolean;
  write(enabled: boolean): Promise<{ enabled: boolean }>;
}

export async function updatePluginAlert(
  control: PluginAlertControl,
  enabled: boolean,
  allowed: () => Promise<boolean>,
): Promise<"saved" | "denied" | "stale" | "unknown"> {
  if (!control.current()) return "stale";
  try {
    if (enabled && !(await allowed())) return "denied";
    if (!control.current()) return "stale";
    const result = await control.write(enabled);
    if (!control.bound()) return "stale";
    return result?.enabled === enabled ? "saved" : "unknown";
  } catch {
    return control.current() ? "unknown" : "stale";
  }
}
