import type { MobileAgentCommandListResult, MobileAgentSkillListResult, MobileDesktopCommandListResult, MobileSlashCommand } from '@/device-link/mobileMakerTransport';
import { withTransientRemoteRetry } from '@/device-link/remoteRetry';
import { readSlashCommandCacheEntry, writeSlashCommandCache } from './composerPaletteCache';
import { mergeSlashCommands } from './composerPalette';
import { filterMobileDesktopCommands } from './desktopSlashCommands';

interface SlashSources {
  commands?: () => Promise<MobileAgentCommandListResult>;
  skills?: () => Promise<MobileAgentSkillListResult>;
  desktop?: () => Promise<MobileDesktopCommandListResult>;
}

export async function loadSlashPalette(sources: SlashSources & {
  previous?: readonly MobileSlashCommand[];
  cancelled?: () => boolean;
}) {
  let incomplete = false;
  async function read<T extends { success: boolean }>(
    source: (() => Promise<T>) | undefined,
    kind: MobileSlashCommand['kind'],
    items: (result: T) => MobileSlashCommand[] | undefined,
  ) {
    if (!source) return [];
    const result = await withTransientRemoteRetry(async () => sources.cancelled?.() ? null : source())
      .catch(() => null);
    const list = result?.success ? items(result) : undefined;
    if (Array.isArray(list)) return list;
    if (result?.success && list === undefined) return [];
    incomplete = true;
    return sources.previous?.filter(item => item.kind === kind) ?? [];
  }
  const [commands, skills, desktop] = await Promise.all([
    read(sources.commands, 'agent-builtin', result => result.commands),
    read(sources.skills, 'agent-skill', result => result.skills),
    read(sources.desktop, 'desktop', result => result.commands),
  ]);
  return { items: mergeSlashCommands(commands, skills, filterMobileDesktopCommands(desktop)), incomplete };
}

export function startSlashPaletteLoad({
  key, partial, connect, sources, setItems, setLoading, setFailed,
}: {
  key: string;
  partial: { current: { key: string; items: MobileSlashCommand[] } | null };
  connect(): Promise<unknown>;
  sources: SlashSources;
  setItems(items: MobileSlashCommand[]): void;
  setLoading(loading: boolean): void;
  setFailed(failed: boolean): void;
}) {
  const cache = readSlashCommandCacheEntry(key);
  if (partial.current?.key !== key || cache?.fresh) partial.current = null;
  const previous = partial.current?.items ?? cache?.commands;
  setItems(previous ? [...previous] : []);
  setFailed(false);
  setLoading(!previous?.length && !cache?.fresh);
  if (cache?.fresh) return;

  let cancelled = false;
  async function refresh() {
    try {
      await withTransientRemoteRetry(() => cancelled ? Promise.resolve() : connect());
      if (cancelled) return;
      const result = await loadSlashPalette({ ...sources, previous, cancelled: () => cancelled });
      if (cancelled) return;
      setItems(result.items);
      setFailed(result.incomplete);
      partial.current = result.incomplete ? { key, items: result.items } : null;
      if (!result.incomplete) writeSlashCommandCache(key, result.items);
    } catch {
      if (!cancelled) setFailed(true);
    } finally {
      if (!cancelled) setLoading(false);
    }
  }
  void refresh();
  return () => { cancelled = true; };
}
