export interface GroupPluginPreview {
  pluginId: string;
  name: string;
  description: string | null;
  icon?: string | null;
}

export function groupPluginMessage(caption: string, reference?: string): string {
  return reference ? (caption ? caption + '\n' + reference : reference) : caption;
}

export function organizationPluginReference(pluginId: string): string {
  if (!/^c[a-z0-9]{24}$/.test(pluginId)) throw Error('INVALID_PARAMS');
  return '[[cindy:org-plugin:' + pluginId + ']]';
}

export function groupPluginLink(text: string) {
  if (!text.includes('/s/') && !text.includes('[[cindy:org-plugin:')) return null;
  const end = text.trimEnd();
  const index = end.lastIndexOf('\n') + 1;
  const url = end.slice(index);
  const organizationPluginId = /^\[\[cindy:org-plugin:(c[a-z0-9]{24})\]\]$/.exec(url)?.[1];
  if (!organizationPluginId && !/^https:\/\/[a-z0-9.-]+(?::\d+)?\/s\/[a-zA-Z0-9_-]{32}$/.test(url)) return null;
  const caption = end.slice(0, index).trimEnd();
  let fence = '';
  for (const line of caption.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!marker) continue;
    if (!fence) fence = marker;
    else if (marker.startsWith(fence) && line.trim() === marker) fence = '';
  }
  return fence ? null : { caption, url, ...(organizationPluginId ? { organizationPluginId } : {}) };
}

export function groupPluginSummaryReference(text: string) {
  if (!text.includes('/s/') && !text.includes('[[cindy:org-plugin:')) return;
  const ref = /(?:^|\s)(\S+)$/.exec(text.trimEnd())?.[1];
  return ref && groupPluginLink(ref) ? ref : undefined;
}

export function groupPluginSummary(text: string, label: string, publicUrl?: string): string {
  const ref = groupPluginSummaryReference(text);
  if (!ref || (ref !== publicUrl && !ref.startsWith('[[cindy:org-plugin:'))) return text;
  const caption = text.slice(0, text.lastIndexOf(ref)).trimEnd();
  return (caption ? caption + ' ' : '') + '[' + label + ']';
}

export function organizationPluginDenied(error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : error instanceof Error ? error.message : undefined;
  return code === 'NOT_FOUND' || code === 'PERMISSION_DENIED' || code === 'FORBIDDEN';
}

export function organizationPluginPreviews() {
  type Batch = { ids: Set<string>; result: Promise<Map<string, GroupPluginPreview>> };
  const queues = new WeakMap<object, Batch>();
  return async (owner: object, id: string, read: (ids: string[]) => Promise<GroupPluginPreview[]>) => {
    let batch = queues.get(owner);
    if (!batch || (batch.ids.size === 100 && !batch.ids.has(id))) {
      const ids = new Set<string>();
      const result = Promise.resolve().then(async () => {
        if (queues.get(owner)?.ids === ids) queues.delete(owner);
        const items = await read([...ids]);
        return new Map(items.map(item => [item.pluginId, item]));
      });
      batch = { ids, result };
      queues.set(owner, batch);
    }
    batch.ids.add(id);
    return batch.result.then(items => items.get(id) ?? null, error => organizationPluginDenied(error) ? null : undefined);
  };
}

export function groupPluginSharePath(url: string, base: string): string | null {
  const id = url.slice(-32);
  return base.startsWith('https://') && /^[a-zA-Z0-9_-]{32}$/.test(id) && url === base + '/s/' + id
    ? '/api/shares/' + id : null;
}

export function publicGroupPlugin(
  value: unknown, url: string, parse: (input: unknown) => GroupPluginPreview, expectedId?: string,
): GroupPluginPreview | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (row.schemaVersion !== 1 || row.kind !== 'plugin' || row.url !== url) return null;
  try {
    const plugin = parse(row.plugin);
    return expectedId && plugin.pluginId !== expectedId ? null : plugin;
  } catch { return null; }
}

export function groupPluginPreviews(read: (url: string) => Promise<GroupPluginPreview | null>) {
  const pending = new Map<string, Promise<GroupPluginPreview | null>>();
  const cache = new Map<string, { plugin: GroupPluginPreview; expires: number }>();
  return (url: string): Promise<GroupPluginPreview | null> => {
    const cached = cache.get(url);
    if (cached && cached.expires > Date.now()) return Promise.resolve(cached.plugin);
    const previous = pending.get(url);
    if (previous) return previous;
    const request = read(url).then(plugin => {
      if (plugin) {
        cache.delete(url);
        if (cache.size >= 24) cache.delete(cache.keys().next().value!);
        cache.set(url, { plugin, expires: Date.now() + 60_000 });
      }
      return plugin;
    }).catch(() => null).finally(() => pending.delete(url));
    pending.set(url, request);
    return request;
  };
}
