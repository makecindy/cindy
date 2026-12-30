import { webTunnelAddress, webTunnelOrigin, type WebTunnelAddress } from '@cindy/device-link';

const MAX_TASKS = 128;
const MAX_ADDRESSES_PER_TASK = 24;

export interface PluginPreviewAddress { linkedOrigins: readonly string[] }

export interface PluginPreviewRecord {
  sessionId: string;
  url: string;
  linkedOrigins: readonly string[];
  isCurrent(): boolean;
}

interface Entry extends PluginPreviewAddress { isCurrent(): boolean }

export type PluginPreviewAddresses = ReturnType<typeof createPluginPreviewAddresses>;

export function createPluginPreviewAddresses() {
  const tasks = new Map<string, Map<string, Entry>>();

  function put(entries: Map<string, Entry>, origin: string, entry: Entry): void {
    entries.delete(origin);
    entries.set(origin, entry);
    while (entries.size > MAX_ADDRESSES_PER_TASK) entries.delete(entries.keys().next().value!);
  }

  return {
    note({ sessionId, url, linkedOrigins, isCurrent }: PluginPreviewRecord): void {
      const address = webTunnelAddress(url);
      if (!address) return;
      const entries = tasks.get(sessionId) ?? new Map<string, Entry>();
      tasks.delete(sessionId);
      tasks.set(sessionId, entries);
      const primary = webTunnelOrigin(address);
      const linked = linkedOrigins.filter((origin) => origin !== primary);
      for (const origin of linked) {
        const known = entries.get(origin);
        put(entries, origin, { linkedOrigins: known?.isCurrent() ? known.linkedOrigins : [], isCurrent });
      }
      put(entries, primary, { linkedOrigins: linked, isCurrent });
      while (tasks.size > MAX_TASKS) tasks.delete(tasks.keys().next().value!);
    },
    find(sessionId: string, address: WebTunnelAddress): PluginPreviewAddress | null {
      const entries = tasks.get(sessionId);
      const origin = webTunnelOrigin(address);
      const entry = entries?.get(origin);
      if (!entry) return null;
      if (entry.isCurrent()) return { linkedOrigins: entry.linkedOrigins };
      entries!.delete(origin);
      return null;
    },
    forget(sessionId: string): void {
      tasks.delete(sessionId);
    },
  };
}

export const pluginPreviewAddresses = createPluginPreviewAddresses();
