import { Lexer, walkTokens } from 'marked';

export type GroupPluginScope = 'public' | 'organization';
export type BotGroupPluginCard = {
  type: 'card';
  namespace: 'cindy.plugin';
  schemaRevision: 1;
  data: { pluginId: string; scope: GroupPluginScope };
  fallback: string;
};

const marketId = /^c[a-z0-9]{24}$/;

export function buildBotGroupPluginCard(pluginId: string, scope: GroupPluginScope, name: string, label?: string): BotGroupPluginCard {
  if (!marketId.test(pluginId) || (scope !== 'public' && scope !== 'organization')) throw Error('INVALID_PARAMS');
  const title = scope === 'public' ? name.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  const fallback = '[' + (label || (scope === 'public' ? '插件' : '企业插件')) + ']';
  return { type: 'card', namespace: 'cindy.plugin', schemaRevision: 1, data: { pluginId, scope }, fallback: title ? fallback + ' ' + title : fallback };
}

export function isBotGroupPluginCard(value: unknown): value is BotGroupPluginCard {
  if (!value || typeof value !== 'object') return false;
  const card = value as Partial<BotGroupPluginCard>;
  return card.type === 'card' && card.namespace === 'cindy.plugin' && card.schemaRevision === 1
    && typeof card.fallback === 'string' && !!card.fallback.trim() && card.fallback.length <= 4000
    && typeof card.data?.pluginId === 'string' && marketId.test(card.data.pluginId)
    && (card.data.scope === 'public' || card.data.scope === 'organization');
}

export function readBotGroupPluginCard(message: { deleted?: boolean; content: readonly unknown[] }) {
  if (message.deleted) return;
  const cards = message.content.filter(isBotGroupPluginCard);
  return cards.length === 1 ? cards[0] : undefined;
}

export function groupPluginCaption(text: string, card?: BotGroupPluginCard) {
  if (!card) return text;
  if (text === card.fallback) return '';
  return text.endsWith('\n' + card.fallback) ? text.slice(0, -card.fallback.length - 1) : text;
}

function nextCodeFence(fence: string, line: string) {
  const marker = /^ {0,3}(\x60{3,}|~{3,})/.exec(line)?.[1];
  if (!marker) return fence;
  if (!fence) return marker;
  return marker.startsWith(fence) && line.trim() === marker ? '' : fence;
}

function groupPluginProseLines(text: string) {
  const inCode = new Set<number>();
  if (text.includes('`') || text.includes('~~~')) {
    const indexed = text.replaceAll('/s/', (_, offset) => '/s/' + offset + '/');
    walkTokens(Lexer.lex(indexed), token => {
      if (token.type !== 'code' && token.type !== 'codespan') return;
      for (const match of token.raw.matchAll(/\/s\/(\d+)\//g)) inCode.add(Number(match[1]));
    });
  }
  const prose = inCode.size ? text.replaceAll('/s/', (path, offset) => inCode.has(offset) ? ' ' : path) : text;
  return prose.split('\n').map(line => /^(?: {4}|\t|\s*>)/.test(line) ? '' : line);
}

export function groupPluginUrls(text: string, base: string): string[] {
  if (!base || !text.includes('/s/')) return [];
  const urls = new Set<string>();
  for (const plain of groupPluginProseLines(text)) {
    for (const match of plain.matchAll(/(?:^|[\s(<[:;［【「“"'（：，、\u3400-\u9fff])(https:\/\/[a-z0-9.-]+(?::\d+)?\/s\/[a-zA-Z0-9_-]{32})(?=$|[\s)>\]］】」”"'），。、！；：\u3400-\u9fff]|[.,!;:](?=\s|$))/g)) {
      if (groupPluginSharePath(match[1]!, base)) urls.add(match[1]!);
    }
  }
  return [...urls];
}

export interface GroupPluginPreview {
  pluginId: string;
  name: string;
  description: string | null;
  icon?: string | null;
  marketId?: string;
}

export function groupPluginMessage(caption: string, reference?: string): string {
  return reference ? (caption ? caption + '\n' + reference : reference) : caption;
}

export function organizationPluginReference(pluginId: string): string {
  if (!marketId.test(pluginId)) throw Error('INVALID_PARAMS');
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
  for (const line of caption.split('\n')) fence = nextCodeFence(fence, line);
  return fence ? null : { caption, url, ...(organizationPluginId ? { organizationPluginId } : {}) };
}

export function groupPluginSummaryReference(text: string) {
  if (!text.includes('/s/') && !text.includes('[[cindy:org-plugin:')) return;
  const ref = /(?:^|\s)(\S+)$/.exec(text.trimEnd())?.[1];
  return ref && groupPluginLink(ref) ? ref : undefined;
}

export function groupPluginSummary(text: string, label: string, link?: GroupPluginLinkPreview): string {
  const ref = groupPluginSummaryReference(text);
  if (!ref || (ref !== link?.url && !ref.startsWith('[[cindy:org-plugin:'))) return text;
  const caption = text.slice(0, text.lastIndexOf(ref)).trimEnd();
  return (caption ? caption + ' ' : '') + (link && !link.plugin ? '…' : '[' + label + ']');
}

export function organizationPluginDenied(error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : error instanceof Error ? error.message : undefined;
  return code === 'NOT_FOUND' || code === 'PERMISSION_DENIED' || code === 'FORBIDDEN';
}

export function marketPluginPreviews() {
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

export type GroupPluginLinkPreview = { url: string; plugin?: GroupPluginPreview; failed?: boolean };
export type PublicMarketPreview = { plugin: GroupPluginPreview; at: number; shares: { url: string; at: number }[] };

export function mergePublicMarketPreview(
  previous: PublicMarketPreview | undefined, plugin: GroupPluginPreview, at: number, maxShares: number, url?: string,
): PublicMarketPreview {
  let shares = previous?.shares ?? [];
  if (url && !shares.some(link => link.url === url && link.at >= at)) {
    shares = [{ url, at }, ...shares.filter(link => link.url !== url)]
      .sort((a, b) => b.at - a.at).slice(0, maxShares);
  }
  return previous && previous.at > at ? { ...previous, shares } : { plugin, at, shares };
}

export type GroupPluginLinkResult = { initial: GroupPluginLinkPreview[]; links: GroupPluginLinkPreview[] };

export function resolveGroupPluginLinks(
  displayed: GroupPluginLinkPreview[],
  peek: (url: string) => GroupPluginPreview | undefined,
  read: (url: string) => Promise<{ plugin: GroupPluginPreview | null } | null>,
  remember: (plugin: GroupPluginPreview, url: string) => void,
  publish: (links: GroupPluginLinkPreview[]) => void,
) {
  let live = true;
  const pending: string[] = [];
  let links: GroupPluginLinkPreview[] = displayed.map(link => {
    const plugin = peek(link.url);
    if (plugin) return plugin === link.plugin ? link : { url: link.url, plugin };
    pending.push(link.url);
    return link.failed ? { url: link.url } : link;
  });
  if (links.some((link, index) => link !== displayed[index])) publish(links);
  for (const url of pending) {
    void read(url).then(response => {
      if (!live) return;
      if (response?.plugin) remember(response.plugin, url);
      if (response && !response.plugin) links = links.filter(link => link.url !== url);
      else {
        const next = response?.plugin ? { url, plugin: response.plugin } : { url, failed: true };
        links = links.map(link => link.url === url ? next : link);
      }
      publish(links);
    });
  }
  return () => { live = false; };
}

export type GroupPluginPresentation = {
  caption: string;
  market?: BotGroupPluginCard['data'];
  links: GroupPluginLinkPreview[];
};

export function groupPluginPresentation(body: string, card: BotGroupPluginCard | undefined, previews: GroupPluginLinkPreview[]): GroupPluginPresentation | null {
  const links = previews.filter(link => !link.failed);
  const legacy = !card && body.includes('[[cindy:org-plugin:') ? groupPluginLink(body) : null;
  const market = card?.data ?? (legacy?.organizationPluginId ? { scope: 'organization' as const, pluginId: legacy.organizationPluginId } : undefined);
  if (!market && !links.length) return null;
  let caption = legacy?.organizationPluginId ? legacy.caption : groupPluginCaption(body, card);
  if (links.length) {
    const cardUrls = new Set(links.map(link => link.url));
    const prose = groupPluginProseLines(caption);
    caption = caption.split('\n').filter((line, index) => line !== prose[index] || !cardUrls.has(line.trim())).join('\n').trimEnd();
  }
  return { caption, market, links };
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

export function groupPluginPreviews<T>(read: (url: string) => Promise<T>, getOwner?: () => object) {
  const pending = new Map<string, Promise<T | null>>();
  let owner = getOwner?.();
  return (url: string) => {
    const current = getOwner?.();
    if (owner !== current) {
      owner = current;
      pending.clear();
    }
    const previous = pending.get(url);
    if (previous) return previous;
    const request = read(url).catch(() => null).finally(() => {
      if (pending.get(url) === request) pending.delete(url);
    });
    pending.set(url, request);
    return request;
  };
}
