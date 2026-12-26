export interface PluginCatalogAnchor { id: string; top: number; following?: string[] }
export function readPluginCatalogAnchor(root: HTMLElement): PluginCatalogAnchor | null {
  const top = root.getBoundingClientRect().top;
  const visibleTop = Math.max(top, root.querySelector<HTMLElement>('.sticky')?.getBoundingClientRect().bottom ?? top);
  const cards = [...root.querySelectorAll<HTMLElement>('[data-plugin-id]')].filter(node => !node.closest('[hidden]'));
  const card = cards
    .find(node => node.getBoundingClientRect().bottom > visibleTop && node.getBoundingClientRect().top < top + root.clientHeight);
  return card ? { id: card.dataset.pluginId!, top: card.getBoundingClientRect().top - top,
    following: cards.slice(cards.indexOf(card) + 1).map(node => node.dataset.pluginId!) } : null;
}
export function findPluginCatalogCard(
  root: HTMLElement,
  id: string,
  following: readonly string[] = [],
): HTMLElement | undefined {
  const priority = new Map<string, number>([[id, 0]]);
  for (const candidate of following) {
    if (!priority.has(candidate)) priority.set(candidate, priority.size);
  }
  let bestPriority = priority.size;
  let best: HTMLElement | undefined;
  for (const card of root.querySelectorAll<HTMLElement>('[data-plugin-id]')) {
    const candidate = card.getAttribute('data-plugin-id');
    const rank = candidate === null ? undefined : priority.get(candidate);
    if (rank === undefined || rank >= bestPriority || card.closest('[hidden]')) continue;
    if (rank === 0) return card;
    best = card;
    bestPriority = rank;
  }
  return best;
}
export function restorePluginCatalogAnchor(root: HTMLElement, anchor: PluginCatalogAnchor | null) {
  if (!anchor) return false;
  const card = findPluginCatalogCard(root, anchor.id, anchor.following);
  if (!card) return false;
  root.scrollTop += card.getBoundingClientRect().top - root.getBoundingClientRect().top - anchor.top;
  return true;
}
