// These registered local conditions measure endpoints that a remapped account
// turn cannot supply by itself. Shared logical drivers run under a single owner.
export const supplementalOwners = new Map([
  ['dev-reply-cadence','package-reply'],
  ['renderer-final-layout','package-reply'],
  ['responses-body','terminal-codex-success'],
  ['sdk-preparation','pi-growth'],
  ['sqlite-write','pi-growth'],
  ['mcp-cold-list','tool-result-restore'],
  ['stdio-formal-list','tool-result-restore'],
  ['host-stdio','tool-result-restore'],
  ['sdk-result-append','tool-result-restore'],
  ['sdk-next-turn','tool-result-restore'],
  ['tool-result-restore','tool-result-restore'],
  ['sdk-summary-http','native-compaction'],
  ...['native-compaction','claude-native-stdio','codex-native-stdio','pi-fork','claude-fork','codex-fork']
    .map(id=>[id,id]),
]);

export function withSupplementalScenes(owner, registry, requested) {
  if (!owner.accountRun) return owner;
  const supplements = registry.filter(s => requested.has(s.id) && supplementalOwners.get(s.id) === owner.id);
  if (!supplements.length) return owner;
  return {...owner,supplements:supplements.map(s=>({id:s.id,scope:s.scope,metrics:s.metrics})),
    dependencies:[...new Set([...owner.dependencies,...supplements.flatMap(s=>s.dependencies)])]};
}

// Metric inventory and inter-run comparison have different boundaries. Each
// entry names the registered source and the field that its actual adapter
// validates. A live single-window value retains its comparison eligibility.
const inventoryFields = new Map(Object.entries({
  'plugin-discovery':['A2.ready'],
  'provider-readiness':['A4.connect'],
  'process-probe-cpu':['H2.probeCpu'],
  'role-cpu':['H3.main','H3.renderer','H3.gpu','H3.utility','H3.other',
    'H4.main','H4.renderer','H4.gpu','H4.utility','H4.other'],
  'renderer-final-layout':['B3.layout'],
  'dev-reply-cadence':['B2.cadence','G2.oldestAge','G2.latestAge'],
  'responses-body':['H7.firstByte','H7.body'],
  'stdio-formal-list':['A3.list','D1.rpc','D2.coldCall'],
  'mcp-cold-list':['A3.initializeList','D2.coldCall'],
  'host-stdio':['D1.rpc','D1.toolService','D2.coldCall','D4.wall'],
  'sdk-preparation':['C1.restore','C1.projection','C2.prepare','C3.estimate','C4.payload'],
  'sdk-result-append':['D3.encode'],
  'sdk-next-turn':['D5.resume','D5.restore'],
  'tool-result-restore':['D5.resume','D5.restore'],
  'sdk-summary-http':['E2.response'],
  'native-compaction':['E1.compact','E2.response','E2.server'],
  'native-compaction-sequence':['E4.cycle','E1.compact'],
  'sqlite-write':['F1.append','F1.encode','F4.databaseBytes','F4.shmBytes','F4.walBytes'],
  ...Object.fromEntries(['claude-native-stdio','codex-native-stdio'].map(id=>[id,['D1.rpc','D1.toolService','D2.coldCall']])),
  ...Object.fromEntries(['pi-fork','claude-fork','codex-fork'].map(id=>[id,['F3.readable']])),
}));
export function registeredFieldSource(sceneId,field) {
  return inventoryFields.get(sceneId)?.includes(field) === true;
}
