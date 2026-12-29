import type {
  MobileUsageWidgetRoute as Route,
  MobileUsageWidgetSnapshot as Snapshot,
  MobileUsageWidgetSource as Source,
} from '@cindy/maker-shared/device-link-contract';

export function quotaOverviewSources(snapshot: Snapshot): Source[] {
  const routing = snapshot.routing;
  const selected = routing?.scopes.find(scope => scope.id === routing.defaultScope);
  return selected?.sources.length ? selected.sources : snapshot.sources;
}

export function quotaTabs(snapshot: Snapshot, accounts: Source[]) {
  const routing = snapshot.routing;
  if (!routing) return [];
  const retained = new Set(accounts.map(source => source.id));
  const excluded = new Set(snapshot.sources.filter(source =>
    source.kind === 'subscription' && !retained.has(source.id)).map(source => source.id));

  function hasExcludedAccount(node: Route): boolean {
    return !!(node.sourceId && excluded.has(node.sourceId)) || !!node.children?.some(hasExcludedAccount);
  }

  function visible(node: Route, isSmartRoute: boolean): Route[] {
    if (node.kind !== 'subscription') return [];
    if (!excluded.size || !hasExcludedAccount(node)) return [node];
    if (isSmartRoute || node.sourceId) return [];
    return node.children?.flatMap(child => visible(child, false)) ?? [];
  }

  const tabs = routing.scopes.flatMap(({ id, label, sources }) => {
    const rows = sources.flatMap(node => visible(node, id === 'routes'));
    return rows.length ? [{ id, label, sources: rows }] : [];
  });
  if (routing.allModelsLabel && accounts.length) {
    tabs.push({ id: 'all', label: routing.allModelsLabel, sources: accounts });
  }
  return tabs;
}
