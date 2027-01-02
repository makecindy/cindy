// @vitest-environment jsdom
import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ModelSwitchFailure } from '@/session/ModelSwitchFailure';
import { UnifiedModelPickerSheet } from '@/session/UnifiedModelPickerSheet';
import { boundByokPickerEngines } from '@/session/pluginEngines';
import { ModelComputerUnresponsiveError } from '@/session/modelSelectionCapabilities';
import { mobileWeeklyQuota } from '@/session/mobileModelRowPresentation';
import {
  commitAgentCapabilities,
  getAgentCapabilitiesGeneration,
  markAgentCapabilitiesStaleForDevice,
  resetAgentCapabilitiesCache,
} from '@/session/agentCapabilitiesCache';
import {
  providerShareFavoriteSource,
  providerShareFavoriteWireKey,
  type ProviderShareFavoriteSource,
} from '@cindy/device-link';
import { resolveStoredModelEntry } from '@cindy/model-providers/unified-selection';
import {
  __flushForTest as flushRemoteAgentModelMemory,
  __resetForTest as resetRemoteAgentModelMemory,
  hydrateRemoteAgentModelMemory,
  remoteAgentModelMemoryFor,
} from '@/session/remoteAgentModelMemory';
import {
  __flushForTest as flushDraftModelMemory,
  __resetForTest as resetDraftModelMemory,
  draftModelMemoryFor,
} from '@/session/draftModelMemory';
import { __resetForTest as resetSessionModelMemory, makeSessionModelMemory } from '@/session/sessionModelMemory';
vi.mock('expo-crypto', () => ({ randomUUID: () => 'test-uuid' }));
const asyncStore = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => asyncStore.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { asyncStore.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { asyncStore.delete(key); }),
  },
}));
const test = vi.hoisted(() => ({ view: null as any, prefsReady:true, favoritesReady:true, quotas:{} as any, pluginEngineQuotas:{} as any, now: 0, syncError:null as unknown, storageError:null as unknown, prefs: {favorites:[],engines:{}} as any, save: vi.fn(), entries: [] as any[],
  entriesFor: null as null | ((providers: any[], agents?: any, overrides?: any) => any[]), activeSource: null as null | ((input: any) => string | null),
  balancePools: {} as Record<string, any> }));
vi.mock('@/session/UnifiedModelPickerView', () => ({ UnifiedModelPickerView: (p:any) => {test.view=p;return null;} }));
vi.mock('@/session/useMobileMixedBalances', async () => {
  const real = await vi.importActual<typeof import('@/session/mobileMixedBalance')>('@/session/mobileMixedBalance');
  return { useMobileMixedBalances: (options: any) => (options.visible ? real.buildMobileMixedBalances({
    ...options, nowMs: test.now, poolOf: (device: string | null, id: string) => test.balancePools[`${device ?? ''}/${id}`],
    routeLeftOf: () => null, isShare: () => false,
  }) : new Map()) };
});
vi.mock('@/session/useMobileModelQuotas',()=>({useMobileModelQuotas:()=>({quotas:test.quotas,pluginEngineQuotas:test.pluginEngineQuotas,now:test.now,quotaOf:(device:string,id:string)=>test.quotas[JSON.stringify([device,id])]})}));
vi.mock('@/session/mobileModelPreferences', async () => {
  const {useReducer} = await import('react');
  return {useMobileModelPreferences:()=>{
    const [,refresh] = useReducer(value => value + 1, 0);
    return {ready:test.prefsReady,favoritesReady:test.favoritesReady,error:test.storageError??test.syncError,storageError:test.storageError,value:test.prefs,
      save:async (value:typeof test.prefs)=>{await test.save(value);refresh();}};
  }};
});
vi.mock('@/session/providerModelSections', () => ({buildMobileModelSections:(input:any)=>({activeSourceId:test.activeSource?test.activeSource(input):'account'})}));
vi.mock('@/session/modelPickerRows',()=>({budgetRowDisabled:()=>false,presentPickerPrice:()=>null}));
vi.mock('@/session/unifiedMobileModels',async importOriginal=>({...await importOriginal<any>(),mobileUnifiedEntries:(providers:any[],agents?:any,overrides?:any)=>test.entriesFor?test.entriesFor(providers,agents,overrides):test.entries}));
const translationCalls = vi.hoisted(() => ({ remoteModelVersions: [] as Array<Record<string, unknown>> }));
vi.mock('react-i18next',()=>({useTranslation:()=>({i18n:{language:'en'},t:(key:string, options?: { provider?: string; device?: string }) => {
  if (key === 'message.queue.remoteModelVersions') translationCalls.remoteModelVersions.push({ ...options });
  return key === 'models.unified.remoteCopyUnavailableOn' ? `${options?.provider} on ${options?.device} is unavailable`
    : key === 'models.unified.computerUnresponsive' ? `${options?.device} did not respond` : key;
}})}));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
let root:ReturnType<typeof createRoot>;
beforeEach(async ()=>{
  await Promise.all([flushRemoteAgentModelMemory(),flushDraftModelMemory()]);
  asyncStore.clear();
  resetRemoteAgentModelMemory();
  resetDraftModelMemory();
  resetSessionModelMemory();
  test.prefsReady=true;test.favoritesReady=true;test.syncError=null;test.storageError=null;test.quotas={};test.pluginEngineQuotas={};test.now=0;test.entriesFor=null;test.activeSource=null;translationCalls.remoteModelVersions.length=0;test.save.mockReset().mockImplementation(async value => {test.prefs=value;});test.prefs={favorites:[],engines:{}};test.entries=[{
  providerId:'account',modelId:'model',displayName:'Model',candidates:['codex','claude-code'],recommended:'codex',nativeAgent:'codex',
  capabilities:{codex:{wireModelId:'codex/model',efforts:['medium','high'],defaultEffort:'medium',supportsFastMode:true,contextWindow:200000},
  'claude-code':{wireModelId:'model',efforts:['medium','high'],defaultEffort:'medium',supportsFastMode:false,contextWindow:200000}},
}];root=createRoot(document.createElement('div'));});
afterEach(()=>act(()=>root.unmount()));
async function mount(onSelect=vi.fn(async()=>true),extra: Record<string, unknown>={},options?: {keepInitialFilter?: boolean}) {
  const onClose=vi.fn();
  await act(async()=>root.render(createElement(UnifiedModelPickerSheet,{
    visible:true,onClose,providers:[{id:'account',name:'Provider',models:{},connected:true}],agentKind:'codex',capabilities:{hasFastMode:true},
    activeModelId:'codex/model',selectedProviderId:'account',selectedEffort:'medium',selectedFastMode:false,
    existingSessionRoute:true,modelMemory:{getEffort:()=>undefined,getFast:()=>undefined,setEffort:vi.fn(),setFast:vi.fn(),clearEffort:vi.fn(),clearFast:vi.fn()},
    unified:{scope:'user-device',agents:['codex','claude-code'],loadCapabilities:async()=>({hasFastMode:true}),onSelect},...extra,
  } as any)));
  if (!options?.keepInitialFilter && extra.visible !== false && test.view?.filter && test.view.filter !== 'all') {
    await act(async()=>test.view.onFilter('all'));
  }
  return {onSelect,onClose};
}
it.each([
  { verified: false, limit: undefined, expected: 'models.picker.windowUnverified' },
  { verified: true, limit: undefined, expected: 'models.picker.contextSuffix' },
  { verified: false, limit: 500_000, expected: 'models.picker.contextSuffix' },
])('labels custom Pi windows from their source even at 500K: %j', async ({ verified, limit, expected }) => {
  const entry = test.entries[0];
  test.entries = [{
    ...entry, candidates: ['pi'], recommended: 'pi', nativeAgent: 'pi',
    capabilities: { pi: { ...entry.capabilities.codex, wireModelId: 'model', contextWindow: 500_000,
      contextWindowVerified: verified, contextWindowOverride: limit } },
  }];
  await mount(undefined, {
    agentKind: 'pi', activeModelId: 'model',
    providers: [{ id: 'account', source: 'user', name: 'Provider', models: {}, connected: true }],
    unified: { scope: 'user-device', agents: ['pi'], loadCapabilities: async () => ({}), onSelect: vi.fn() },
  });
  const row = test.view.groups[0].rows[0];
  expect(row.windowNotice).toBe(verified || limit ? undefined : expected);
  await act(async () => test.view.onOptions(row));
  expect(test.view.options.context).toContain(expected);
});

it('shows the Pi window notice for a custom member of a builtin-led route', async () => {
  const { mobileUnifiedEntries } = await vi.importActual<typeof import('@/session/unifiedMobileModels')>('@/session/unifiedMobileModels');
  test.entriesFor = (providers, agents) => mobileUnifiedEntries(providers, agents, undefined, true);
  const providers = ['builtin', 'user'].map(source => ({
    id: source, name: source, source, agents: ['pi'], auth: { method: 'apiKey' }, connected: true, routing: { pi: {} },
    models: { pi: [{ id: source + '-model', name: source, contextWindow: 500_000, efforts: [], defaultEffort: null }] },
  }));
  const route = { id: 'mixed', name: 'Mixed', sources: providers.map(p => ({ providerId: p.id })) };
  await mount(undefined, {
    agentKind: 'pi', activeModelId: 'builtin-model', selectedProviderId: 'builtin', providers,
    unified: { scope: 'user-device', agents: ['pi'], onSelect: vi.fn(), loadCapabilities: async () => ({}),
      modelGroups: { rows: [], onSelect: vi.fn(), onAttach: vi.fn(), sourceRoutesPayload: {
        groups: [], sourceRoutes: [route], expandedRoutes: providers.map(p => ({
          id: 'route-' + p.id, name: p.name, parent: route,
          candidates: [{ agentKind: 'pi', providerId: p.id, model: p.models.pi[0].id }],
        })),
      } },
    },
  });
  const rows = test.view.groups.flatMap((g: any) => g.rows).filter((r: any) => r.entry.providerId === 'sroute:mixed');
  expect(rows.map((r: any) => r.config.modelId).sort()).toEqual(['builtin-model', 'user-model']);
  const custom = rows.find((r: any) => r.config.modelId === 'user-model');
  expect(rows.find((r: any) => r.config.modelId === 'builtin-model').windowNotice).toBeUndefined();
  expect(custom.windowNotice).toBe('models.picker.windowUnverified');
  await act(async () => test.view.onOptions(custom));
  expect(test.view.options.context).toContain('models.picker.windowUnverified');
  expect(test.view.options.context).not.toContain('models.picker.contextSuffix');
});

it('searches and previews a folded source then applies its complete configuration', async () => {
  const hidden = { ...test.entries[0], providerId: 'studio', displayName: 'Studio Reasoning' };
  test.entries.push(hidden);
  const onSelect = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const effortMem = new Map<string, string>();
  const fastMem = new Map<string, boolean | 'ultrafast'>();
  const { onClose } = await mount(onSelect, {
    providers: [
      { id: 'account', name: 'Provider', connected: true, models: {} },
      { id: 'studio', name: 'Studio', connected: true, hidden: true, models: {} },
    ],
    modelMemory: {
      getEffort: (a: string, p: string, m: string) => effortMem.get(`${a}:${p}:${m}`),
      getFast: (a: string, p: string, m: string) => fastMem.get(`${a}:${p}:${m}`),
      setEffort: (a: string, p: string, m: string, v: string) => effortMem.set(`${a}:${p}:${m}`, v),
      setFast: (a: string, p: string, m: string, v: boolean | 'ultrafast') => fastMem.set(`${a}:${p}:${m}`, v),
    },
  });
  expect(test.view.otherModels).toMatchObject({ count: 1, expanded: false, groups: [] });
  expect(test.view.filters.map((f: any) => f.id)).not.toContain('studio');
  await act(async () => test.view.onQuery('Studio'));
  expect(test.view.otherModels.expanded).toBe(true);
  await act(async () => test.view.onQuery(''));
  await act(async () => test.view.otherModels.onToggle());
  expect(test.view.quick).toBeUndefined();
  const folded = test.view.otherModels.groups[0].rows[0];
  expect(test.view.rowQuick.optionsOf(folded)).toMatchObject({ efforts: ['medium', 'high'], speeds: ['standard', 'fast'] });
  await act(async () => test.view.rowQuick.onChange(folded, { ...folded.config, effort: 'high', fast: true }));
  expect(onSelect).not.toHaveBeenCalled();
  const updatedFolded = test.view.otherModels.groups[0].rows[0];
  await act(async () => test.view.onSelect(updatedFolded));
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => test.view.onSelect(updatedFolded));
  expect(onSelect).toHaveBeenLastCalledWith({ ...folded.config, effort: 'high', fast: true }, { deviceId: null });
  expect(onClose).toHaveBeenCalledOnce();
});
it('keeps the sheet and preferences unchanged after cancelled selection',async()=>{
  const {onClose}=await mount(vi.fn(async()=>false));
  await act(async()=>test.view.onSelect(test.view.groups[0].rows[0]));
  expect(onClose).not.toHaveBeenCalled();expect(test.save).not.toHaveBeenCalled();
});
it('only closes after selection succeeds and passes the full wire configuration',async()=>{
  const {onSelect,onClose}=await mount();
  await act(async()=>test.view.onSelect(test.view.groups[0].rows[0]));
  expect(onSelect).toHaveBeenCalledWith({providerId:'account',modelId:'codex/model',agent:'codex',effort:'medium',fast:false},{deviceId:null});
  expect(onClose).toHaveBeenCalledOnce();
});
it('shows favorites before recommendations, with selected mark only on the model',async()=>{
  test.prefs.favorites=[{uid:'fav',providerId:'account',modelId:'codex/model',agent:'codex',effort:'high',fast:true}];
  await mount();expect(test.view.groups.map((g:any)=>g.key)).toEqual(['favorites','recommended']);
  expect(test.view.groups[0].rows[0].selected).toBe(false);
  expect(test.view.groups[0].rows[0].config).toMatchObject({effort:'high',fast:true});
  expect(test.view.groups[1].rows[0].selected).toBe(true);
});
it('marks only the chosen model group, not the concrete model it picked',async()=>{
  test.prefs.favorites=[{uid:'fav',providerId:'account',modelId:'codex/model',agent:'codex',effort:'medium',fast:false}];
  await mount(undefined,{unified:{scope:'user-device',agents:['codex','claude-code'],loadCapabilities:async()=>({hasFastMode:true}),onSelect:vi.fn(async()=>true),
    modelGroups:{rows:[{id:'night',title:'Night',subtitle:'2 sources',selected:true}],onSelect:vi.fn(async()=>true)}}});
  expect(test.view.modelGroups.rows).toEqual([expect.objectContaining({id:'night',selected:true})]);
  expect(test.view.groups.map((g:any)=>g.key)).not.toContain('recommended');
  expect(test.view.groups.flatMap((g:any)=>g.rows).some((row:any)=>row.selected)).toBe(false);
});
it('lists model groups only under all, search and their own source entry, and a source keeps its own favorites',async()=>{
  test.prefs.favorites=[{uid:'fav',providerId:'account',modelId:'codex/model',agent:'codex',effort:'medium',fast:false}];
  await mount(undefined,{unified:{scope:'user-device',agents:['codex','claude-code'],loadCapabilities:async()=>({hasFastMode:true}),onSelect:vi.fn(async()=>true),
    modelGroups:{rows:[{id:'night',title:'Night',subtitle:'2 sources'}],onSelect:vi.fn(async()=>true)}}});
  expect(test.view.filters.map((f:any)=>f.id)).toContain('model-groups');
  expect(test.view.modelGroups.rows).toHaveLength(1);
  await act(async()=>test.view.onFilter('account'));
  expect(test.view.modelGroups).toBeUndefined();
  expect(test.view.groups.map((g:any)=>g.key)).toEqual(['favorites','account']);
  await act(async()=>test.view.onFilter('model-groups'));
  expect(test.view.modelGroups.rows).toHaveLength(1);
  expect(test.view.groups).toEqual([]);
  await act(async()=>test.view.onFilter('account'));
  await act(async()=>test.view.onQuery('Night'));
  expect(test.view.modelGroups.rows).toHaveLength(1);
});
it('keeps a merged member listed as its own source and tells a routed row from a member-only row',async()=>{
  const entry=(providerId:string)=>({providerId,modelId:'codex/model',displayName:'Model',candidates:['codex'],recommended:'codex',nativeAgent:'codex',
    capabilities:{codex:{wireModelId:'codex/model',efforts:['medium','high'],defaultEffort:'medium',supportsFastMode:true,contextWindow:200000}}});
  test.entriesFor=(providers)=>providers.map((provider:any)=>entry(provider.id));
  const onAttach=vi.fn();
  const onSelect=vi.fn(async()=>true);
  test.prefs.favorites=[{uid:'fav',providerId:'account',modelId:'codex/model',agent:'codex',effort:'high',fast:true}];
  await mount(undefined,{existingSessionRoute:false,
    providers:[{id:'account',name:'Provider',agents:['codex'],routing:{codex:{}},connected:true,models:{codex:[{id:'codex/model',name:'Model',efforts:[]}]}}],
    unified:{scope:'user-device',agents:['codex'],loadCapabilities:async()=>({hasFastMode:true}),onSelect,
      modelGroups:{rows:[],onSelect:vi.fn(async()=>true),onAttach,sourceRoutesPayload:{groups:[],
        sourceRoutes:[{id:'auto:account',name:'Account',sources:[{providerId:'account'}]}],
        expandedRoutes:[{id:'src:model',name:'Model',parent:{id:'auto:account',name:'Account'},candidates:[{agentKind:'codex',providerId:'account',model:'codex/model'}]}]}}}});
  expect(test.view.filters.map((f:any)=>[f.id,!!f.routeBlock])).toEqual([['all',false],['model-groups',true],['account',false]]);
  expect(test.view.groups.map((g:any)=>g.key)).toEqual(['favorites','sroute:auto:account','account']);
  await act(async()=>test.view.onSelect(test.view.groups[2].rows[0]));
  expect(onAttach).toHaveBeenLastCalledWith(null);
  await act(async()=>test.view.onSelect(test.view.groups[1].rows[0]));
  expect(onAttach).toHaveBeenLastCalledWith('src:model');
  await act(async()=>test.view.subTabs.onSelect('favorites'));
  const favorite=test.view.groups.find((group:any)=>group.key==='favorites').rows[0];
  await act(async()=>test.view.onSelect(favorite));
  expect(onSelect).toHaveBeenLastCalledWith({providerId:'account',modelId:'codex/model',agent:'codex',effort:'high',fast:true},{deviceId:null});
  expect(onAttach).toHaveBeenLastCalledWith('src:model');
  expect(test.prefs.favorites[0].providerId).toBe('account');
});
it('edits a favorite only through explicit editing and save, without changing the current task',async()=>{
  test.prefs.favorites=[{uid:'fav',providerId:'account',modelId:'codex/model',agent:'codex',effort:'high',fast:false}];
  const {onSelect}=await mount();
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  await act(async()=>test.view.options.onEditFavorite());
  await act(async()=>test.view.options.onChange({...test.view.options.row.config,effort:'medium'}));
  expect(test.save).not.toHaveBeenCalled();
  await act(async()=>test.view.options.onSaveEdit());
  expect(onSelect).not.toHaveBeenCalled();expect(test.save).toHaveBeenCalledWith(expect.objectContaining({favorites:[expect.objectContaining({uid:'fav',effort:'medium'})]}));
});
it('does not save an engine override when applying the selected row is cancelled',async()=>{
  await mount(vi.fn(async()=>false));
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  await act(async()=>test.view.options.onChange({...test.view.options.row.config,agent:'claude-code',modelId:'model'}));
  expect(test.save).not.toHaveBeenCalled();
});
it('marks the pending model, leaves the sheet open on failure and allows a retry', async () => {
  let fail!: (error: Error) => void;
  const select = vi.fn(async () => true).mockImplementationOnce(() =>
    new Promise<boolean>((_, reject) => { fail = reject; }));
  const { onClose } = await mount(select);
  const row = test.view.groups[0].rows[0];
  await act(async () => test.view.onSelect(row));
  expect(test.view.selectingModelKey).toBe(row.key);
  expect(test.view.busy).toBe(true);
  await act(async () => test.view.onSelect(row));
  expect(select).toHaveBeenCalledOnce();
  await act(async () => fail(new Error('offline')));
  expect(test.view.error).toBe('models.switchOutcome.failed');
  expect(test.view.busy).toBe(false);
  expect(test.view.selectingModelKey).toBeUndefined();
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => test.view.onSelect(row));
  expect(test.view.error).toBeNull();
  expect(onClose).toHaveBeenCalledOnce();
});
it('search spans all sources and clearing preserves the selected filter',async()=>{
  await mount();
  expect(test.view.subTabs.tabs.map((tab:any)=>tab.key)).toEqual(['all','favorites']);
  expect(test.view.subTabs.tabs.map((tab:any)=>tab.symbol)).toEqual(['all','favorites']);
  await act(async()=>test.view.subTabs.onSelect('favorites'));
  expect(test.view.groups).toHaveLength(0);
  await act(async()=>test.view.onQuery('Model'));expect(test.view.groups).toHaveLength(1);
  await act(async()=>test.view.onQuery(''));expect(test.view.groups).toHaveLength(0);expect(test.view.subTabs.active).toBe('favorites');
});

it('preserves remote provider branding in model rows and source choices',async()=>{
  const customIcon = '<svg/>';
  await mount(undefined,{providers:[{id:'account',name:'OpenAI · account',models:{},connected:true,logoKind:'openai',customIcon}]});
  expect(test.view.groups[0].rows[0].providerMark).toMatchObject({providerId:'account',name:'OpenAI · account',logoKind:'openai',customIcon});
  expect(test.view.filters.find((item:any)=>item.id==='account').providerMark).toMatchObject({logoKind:'openai',customIcon});
});

it('attaches account remaining quota only to the matching source filter',async()=>{
  test.quotas={account:{remaining:37,resetsAt:3600},other:{remaining:99,resetsAt:7200}};
  await mount();
  expect(test.view.filters.find((item:any)=>item.id==='account').quota).toMatchObject({remaining:37});
  expect(test.view.filters.filter((item:any)=>item.id==='all'||item.id==='favorites').every((item:any)=>item.quota===undefined)).toBe(true);
});
it('uses the same account identity in source choices and rows for each computer',async()=>{
  test.quotas={account:{accountIdentity:'local-second@example.test',remaining:80,source:'claude',raw:{sevenDay:{utilization:20}}},
    '["device-studio-mac","account"]':{accountIdentity:'remote-second@example.test',remaining:60,source:'claude',raw:{sevenDay:{utilization:40}}}};
  await mountRemote(null,undefined,{...studioCatalog,providers:[{...studioCatalog.providers[0],subscriptionAccount:{identity:'old-default@example.test'}}]});
  const local=test.view.groups.flatMap((group:any)=>group.rows).find((row:any)=>!row.remoteDevice);
  const remote=test.view.groups.flatMap((group:any)=>group.rows).find((row:any)=>row.remoteDevice);
  expect(local.subtitle).toContain('local-second@example.test');
  expect(remote.subtitle).toContain('remote-second@example.test');
  expect(remote.subtitle).not.toContain('old-default');
  expect(remote.quotaLabel).toBe('60%');
  expect(test.view.filters.find((item:any)=>item.id==='account').label).toContain('local-second@example.test');
  expect(test.view.filters.find((item:any)=>item.id===remoteId)).toMatchObject({
    quota:{remaining:60},remote:{providerLabel:'Studio Provider · remote-second@example.test'},
  });
});
it('a provider with several accounts shows one mixed balance, its members and the quota about to expire unused',async()=>{
  const nowMs=Date.UTC(2026,11,1,12); test.now=nowMs;
  const week=(used:number,hours:number)=>({claude:{fiveHour:{utilization:10,resetsAt:nowMs/1000+3600},sevenDay:{utilization:used,resetsAt:nowMs/1000+hours*3600}}});
  test.quotas={account:{accountIdentity:null,source:'claude',raw:null,members:[]}};
  test.balancePools={'/account':{accounts:[
    {id:'a',identity:'first@example.test',usage:week(70,96)},
    {id:'b',identity:'second@example.test',usage:week(30,5)},
    {id:'c',identity:'paused@example.test',paused:true,usage:week(0,5)},
  ]}};
  await mount();
  const quota=test.view.groups[0].quota;
  expect(quota).toMatchObject({remaining:50,summary:'session.menu.usage.remaining',mixed:{expiringLeft:35}});
  expect(quota.reset).toBeUndefined();
  expect(test.view.groups[0].rows[0].quotaLabel).toBeNull();
  const lines=test.view.filters.find((item:any)=>item.id==='account').quota.label.split('\n');
  expect(lines[0]).toBe('session.menu.usage.remaining · models.unified.mixed.expiringShort');
  expect(lines.slice(1,3)).toEqual(['first@example.test · 30%','second@example.test · 70%']);
  expect(lines[3]).toContain('models.unified.mixed.expiringTitle');
  expect(lines[3]).toContain('models.unified.mixed.expiringTotal');
  expect(lines[4]).toContain('second@example.test · 70%');
  expect(lines.at(-1)).toBe('models.unified.mixed.memberNote');
  test.balancePools={}; test.now=0;
});
it('opens on the current selection source and maker sub-tab, and lets the user switch freely',async()=>{
  const entry=(modelId:string)=>({...test.entries[0],modelId,displayName:modelId,
    capabilities:{codex:{...test.entries[0].capabilities.codex,wireModelId:modelId}}});
  test.entries=['anthropic/claude-a','openai/gpt-a','google/gemini-a','google/gemini-b','minimax-m4','MiniMax-M3.1-Flash','unknown-model'].map(entry);
  const unified={scope:JSON.stringify(['user','device']),agents:['codex'] as const,loadCapabilities:async()=>({hasFastMode:true}),onSelect:vi.fn(async()=>true)};
  await mount(undefined,{activeModelId:'google/gemini-a',selectedProviderId:'account',unified},{keepInitialFilter:true});
  expect(test.view.filter).toBe('account');
  expect(test.view.subTabs.tabs.map((tab:any)=>tab.key)).toEqual(['all','anthropic','openai','google','minimax']);
  expect(test.view.subTabs.tabs.map((tab:any)=>tab.symbol ?? tab.providerMark?.logoKind)).toEqual(['all','anthropic','openai','google','minimax']);
  expect(test.view.subTabs.active).toBe('google');
  expect(test.view.groups.flatMap((group:any)=>group.rows.map((row:any)=>row.entry.modelId))).toEqual(['google/gemini-a','google/gemini-b']);
  await act(async()=>test.view.subTabs.onSelect('minimax'));
  expect(test.view.groups.flatMap((group:any)=>group.rows.map((row:any)=>row.entry.modelId))).toEqual(['minimax-m4','MiniMax-M3.1-Flash']);
  await act(async()=>test.view.onFilter('all'));
  expect(test.view.filter).toBe('all');
  expect(test.view.subTabs.tabs.map((tab:any)=>tab.key)).toEqual(['all','favorites']);
  await act(async()=>test.view.subTabs.onSelect('favorites'));
  expect(test.view.subTabs.active).toBe('favorites');
  await act(()=>root.unmount()); root=createRoot(document.createElement('div'));
  await mount(undefined,{activeModelId:'anthropic/claude-a',selectedProviderId:'account',unified},{keepInitialFilter:true});
  expect(test.view.filter).toBe('account');
  expect(test.view.subTabs.active).toBe('anthropic');
  await act(()=>root.unmount()); root=createRoot(document.createElement('div'));
  await mount(undefined,{activeModelId:'',selectedProviderId:null,unified},{keepInitialFilter:true});
  expect(test.view.filter).toBe('all');
});
it('adjusts effort and speed from the row end without selecting the row or closing the sheet',async()=>{
  const other={...test.entries[0],modelId:'other',displayName:'Other',
    capabilities:{codex:{...test.entries[0].capabilities.codex,wireModelId:'codex/other',supportsUltrafastMode:true}}};
  const fixed={...test.entries[0],modelId:'fixed',displayName:'Fixed',
    capabilities:{codex:{...test.entries[0].capabilities.codex,wireModelId:'codex/fixed',efforts:['medium'],supportsFastMode:false}}};
  test.entries=[test.entries[0],other,fixed];
  test.prefs.favorites=[{uid:'fav',providerId:'account',modelId:'codex/model',agent:'codex',effort:'high',fast:true}];
  const setEffort=vi.fn(); const setFast=vi.fn();
  const {onSelect,onClose}=await mount(undefined,{modelMemory:{getEffort:()=>undefined,getFast:()=>undefined,setEffort,setFast}});
  const rows=test.view.groups.flatMap((group:any)=>group.rows);
  const row=(modelId:string,favorite=false)=>rows.find((item:any)=>item.entry.modelId===modelId&&!!item.favorite===favorite);
  expect(test.view.rowQuick.optionsOf(row('model'))).toEqual({efforts:['medium','high'],speeds:['standard','fast']});
  expect(test.view.rowQuick.optionsOf(row('other')).speeds).toEqual(['standard','fast','ultrafast']);
  expect(test.view.rowQuick.optionsOf(row('fixed'))).toBeNull();
  expect(test.view.rowQuick.optionsOf(row('model',true))).toBeNull();
  await act(async()=>test.view.rowQuick.onChange(row('other'),{...row('other').config,effort:'high'}));
  expect(onSelect).not.toHaveBeenCalled();
  expect(setEffort).toHaveBeenCalledWith('codex','account','codex/other','high');
  await act(async()=>test.view.rowQuick.onChange(row('model'),{...row('model').config,fast:true}));
  expect(onSelect).toHaveBeenCalledWith({providerId:'account',modelId:'codex/model',agent:'codex',effort:'medium',fast:true});
  expect(setFast).toHaveBeenCalledWith('codex','account','codex/model',true);
  expect(onClose).not.toHaveBeenCalled();
  expect(test.view.options).toBeUndefined();
});
it('does not show an empty or full quota bar when account quota is unknown',async()=>{
  await mount();
  expect(test.view.filters.find((item:any)=>item.id==='account').quota).toBeUndefined();
});
it('shows one pool average above models and separate source details',async()=>{
  test.quotas={account:{accountIdentity:null,source:'claude',raw:null,members:[
    {accountIdentity:'first@example.test',source:'claude',raw:{sevenDay:{utilization:66}},remaining:34},
    {accountIdentity:'second@example.test',source:'claude',raw:{sevenDay:{utilization:20}},remaining:80},
  ]}};
  await mount();
  expect(test.view.groups[0].rows[0].quotaLabel).toBeNull();
  expect(test.view.groups[0].quota).toMatchObject({remaining:57,summary:'models.unified.quotaAverage',resetSoon:false});
  const source=test.view.filters.find((item:any)=>item.id==='account');
  expect(source.quota.remaining).toBe(57);
  expect(source.quota.members.map((member:any)=>member.remaining)).toEqual([34,80]);
  expect(source.quota.label).toContain('first@example.test');
  expect(source.quota.label).toContain('second@example.test');
  expect(source.label).toContain('models.unified.accountCount');
});

it('silences background favorite sync failures',async()=>{
  test.syncError=new Error('offline');
  await mount();
  expect(test.view.error).toBeNull();
});

it('surfaces local preferences storage errors while keeping the picker interactive',async()=>{
  test.storageError=new Error('corrupt storage');
  await mount();
  expect(test.view.busy).toBe(false);
  expect(test.view.error).toBe('models.unified.saveFailed');
});

it('puts only a compact countdown and remaining percentage in the model quota line',async()=>{
  test.quotas={account:{remaining:40,resetsAt:273600,source:'claude',raw:{sevenDay:{utilization:60,resetsAt:273600}}}};
  await mount();
  const row=test.view.groups[0].rows[0];
  expect(row.quotaLabel).toBe('4models.unified.timeUnit.day · 40%');
  expect(row.effortLabel).toBe('models.options.effortLevels.medium');
});

it('keeps model selection and settings usable when an old host lacks favorites',async()=>{
  test.favoritesReady=false;
  test.syncError=new Error('CHANNEL_NOT_ALLOWED');
  const {onSelect,onClose}=await mount();
  expect(test.view.busy).toBe(false);
  expect(test.view.filters.some((f:any)=>f.id==='favorites')).toBe(false);
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  expect(test.view.options.favoritesDisabled).toBe(true);
  await act(async()=>test.view.options.onFavorite());
  expect(test.save).not.toHaveBeenCalled();
  await act(async()=>test.view.options.onChange({...test.view.options.row.config,effort:'high'}));
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({effort:'high'}));
  await act(async()=>test.view.onSelect(test.view.options.row));
  expect(onClose).toHaveBeenCalled();
  expect(test.view.error).toBeNull();
});

it('preserves search and source filtering when returning from model details', async () => {
  await mount();
  await act(async () => test.view.onFilter('account'));
  await act(async () => test.view.onQuery('Model'));
  const groups = test.view.groups;
  await act(async () => test.view.onOptions(groups[0].rows[0]));
  await act(async () => test.view.onBack());
  expect(test.view.options).toBeUndefined();
  expect(test.view.query).toBe('Model');
  expect(test.view.filter).toBe('account');
  expect(test.view.groups).toEqual(groups);
});

it('adds and removes a favorite in place only after saving, without changing the current configuration', async () => {
  let finishSave!: () => void;
  test.save.mockImplementation(value => new Promise<void>(resolve => {
    finishSave = () => {
      test.prefs = { ...value, favorites: value.favorites.map((item: any) => ({ ...item, uid: 'remote-saved' })) };
      resolve();
    };
  }));
  const { onSelect, onClose } = await mount(undefined, {selectedEffort:'high', selectedFastMode:true});
  await act(async () => test.view.onOptions(test.view.groups[0].rows[0]));
  const source = test.view.options.row;
  await act(async () => test.view.options.onFavorite());
  expect(test.view.busy).toBe(true);
  expect(test.view.options.isFavorite).toBe(false);
  await act(async () => test.view.options.onFavorite());
  expect(test.save).toHaveBeenCalledTimes(1);
  expect(test.save).toHaveBeenCalledWith(expect.objectContaining({
    favorites: [expect.objectContaining({ ...source.config, modelId: source.entry.modelId })],
  }));
  await act(async () => finishSave());
  expect(test.view.busy).toBe(false);
  expect(test.view.options.isFavorite).toBe(true);
  expect(test.view.options.row).toEqual(source);
  expect(test.view.groups[0].rows[0].favorite.uid).toBe('remote-saved');
  await act(async () => test.view.options.onFavorite());
  expect(test.view.busy).toBe(true);
  expect(test.view.options.isFavorite).toBe(true);
  expect(test.save).toHaveBeenLastCalledWith(expect.objectContaining({ favorites: [] }));
  await act(async () => finishSave());
  expect(test.view.options.isFavorite).toBe(false);
  expect(test.view.options.row).toEqual(source);
  expect(onSelect).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

it.each([false, true])('preserves favorite state after a failed toggle and allows retry (saved=%s)', async saved => {
  if (saved) test.prefs.favorites = [{ uid: 'existing', providerId: 'account', modelId: 'model', agent: 'codex', effort: 'medium', fast: false }];
  test.save.mockRejectedValueOnce(new Error('offline'));
  await mount();
  await act(async () => test.view.onOptions(test.view.groups.find((g:any) => g.key === 'recommended').rows[0]));
  await act(async () => test.view.options.onFavorite());
  expect(test.view.error).toBe('models.unified.saveFailed');
  expect(test.view.busy).toBe(false);
  expect(test.view.options.isFavorite).toBe(saved);
  await act(async () => test.view.options.onFavorite());
  expect(test.view.error).toBeNull();
  expect(test.view.options.isFavorite).toBe(!saved);
});

it.each(['model', 'codex/model'])('recognizes an existing favorite with ID %s and removes only the matching configuration', async modelId => {
  const matching = { uid: 'existing', providerId: 'account', modelId, agent: 'codex', effort: 'medium', fast: false };
  const others = [
    { ...matching, uid: 'other-effort', effort: 'high' },
    { ...matching, uid: 'other-fast', fast: true },
    { ...matching, uid: 'other-provider', providerId: 'other' },
    { ...matching, uid: 'other-model', modelId: 'other' },
    { ...matching, uid: 'other-agent', agent: 'claude-code' },
    { ...matching, uid: 'unsupported-effort', effort: 'max' },
  ];
  test.prefs.favorites = [...others, matching];
  await mount();
  await act(async () => test.view.onOptions(test.view.groups[1].rows[0]));
  expect(test.view.options.isFavorite).toBe(true);
  await act(async () => test.view.options.onFavorite());
  expect(test.prefs.favorites).toEqual(others);
  expect(test.view.options.isFavorite).toBe(false);
});

it('updates favorite state after changing the displayed effort or Fast without editing existing copies', async () => {
  const saved = { uid: 'existing', providerId: 'account', modelId: 'model', agent: 'codex', effort: 'high', fast: true };
  test.prefs.favorites = [saved];
  await mount();
  await act(async () => test.view.onOptions(test.view.groups[1].rows[0]));
  expect(test.view.options.isFavorite).toBe(false);
  await mount(undefined, { selectedEffort: 'high', selectedFastMode: true });
  expect(test.view.options.isFavorite).toBe(true);
  await mount(undefined, { selectedEffort: 'high', selectedFastMode: false });
  expect(test.view.options.isFavorite).toBe(false);
  await act(async () => test.view.options.onFavorite());
  expect(test.prefs.favorites).toEqual([saved, expect.objectContaining({ effort: 'high', fast: false })]);
  expect(test.view.options.isFavorite).toBe(true);
});

it('reflects persisted favorite state after reopening the source details', async () => {
  await mount();
  const source = test.view.groups[0].rows[0];
  await act(async () => test.view.onOptions(source));
  await act(async () => test.view.options.onFavorite());
  await act(async () => test.view.onBack());
  await act(async () => test.view.onOptions(source));
  expect(test.view.options.isFavorite).toBe(true);
  await act(async () => test.view.options.onFavorite());
  await act(async () => test.view.onBack());
  await act(async () => test.view.onOptions(source));
  expect(test.view.options.isFavorite).toBe(false);
});

it('removes a favorite copy without applying a fallback and keeps its details open', async () => {
  const saved = { uid: 'existing', providerId: 'account', modelId: 'model', agent: 'codex', effort: 'high', fast: true };
  test.prefs.favorites = [saved];
  const {onSelect} = await mount(vi.fn(async () => false), {selectedEffort:'high', selectedFastMode:true});
  await act(async () => test.view.onOptions(test.view.groups[0].rows[0]));
  await act(async () => test.view.options.onFavorite());
  expect(onSelect).not.toHaveBeenCalled();
  expect(test.save).toHaveBeenCalledWith(expect.objectContaining({favorites:[]}));
  expect(test.view.options.row.config).toMatchObject({effort:'high',fast:true});
  expect(test.view.options.isFavorite).toBe(false);
});

it.each([false, true])('removes a seeded favorite by identity after resolving its default effort (remote=%s)', async remote => {
  const saved = {uid:'seed',providerId:remote ? studioSource : 'account',modelId:'model',agent:'codex',effort:'',fast:false};
  test.prefs.favorites=[saved];
  const {onSelect}=remote ? await mountRemote(null) : await mount();
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  expect(test.view.options.row.config.effort).toBe('medium');
  expect(test.view.options.isFavorite).toBe(true);
  await act(async()=>test.view.options.onFavorite());
  expect(test.prefs.favorites).toEqual([]);
  expect(test.view.options.isFavorite).toBe(false);
  expect(test.view.groups.some((group:any)=>group.key==='favorites')).toBe(false);
  expect(onSelect).not.toHaveBeenCalled();
});

it('removes the opened stale copy rather than another favorite matching its fallback', async () => {
  const other = {uid:'other',providerId:'account',modelId:'model',agent:'codex',effort:'medium',fast:false};
  const saved = {...other,uid:'stale',effort:'retired'};
  test.prefs.favorites=[other,saved];
  await mount();
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[1]));
  await act(async()=>test.view.options.onFavorite());
  expect(test.prefs.favorites).toEqual([other]);
});

const modelRow = (remote: boolean) => test.view.groups.flatMap((group: any) => group.rows)
  .find((row: any) => !row.favorite && !!row.remoteDevice === remote);
it.each([
  [false, ''],
  [false, null],
  [true, ''],
] as const)('unfavorites a seeded default from the model row instead of saving a duplicate (remote=%s, effort=%s)', async (remote, effort) => {
  const saved = {uid:'seed',providerId:remote ? studioSource : 'account',modelId:'model',agent:'codex',effort,fast:false};
  test.prefs.favorites=[saved];
  await (remote ? mountRemote(null) : mount());
  await act(async()=>test.view.onOptions(modelRow(remote)));
  expect(test.view.options.row.favorite).toBeUndefined();
  expect(test.view.options.row.config.effort).toBe('medium');
  expect(test.view.options.isFavorite).toBe(true);
  await act(async()=>test.view.options.onFavorite());
  expect(test.prefs.favorites).toEqual([]);
  expect(test.view.options.isFavorite).toBe(false);
  expect(test.view.groups.some((group:any)=>group.key==='favorites')).toBe(false);
});
it.each([
  {effort:'',selected:'high'},
  {effort:'retired',selected:'medium'},
])('keeps the star hollow when stored effort $effort is not the displayed $selected row', async ({effort,selected}) => {
  const saved = {uid:'seed',providerId:'account',modelId:'model',agent:'codex',effort,fast:false};
  test.prefs.favorites=[saved];
  await mount(undefined,{selectedEffort:selected});
  await act(async()=>test.view.onOptions(modelRow(false)));
  expect(test.view.options.isFavorite).toBe(false);
  await act(async()=>test.view.options.onFavorite());
  expect(test.prefs.favorites).toHaveLength(2);
  expect(test.prefs.favorites[0]).toEqual(saved);
});
it.each([false, true])('says the original favorite is kept when a seeded favorite changes parameters (remote=%s)', async remote => {
  const saved = {uid:'seed',providerId:remote ? studioSource : 'account',modelId:'model',agent:'codex',effort:'',fast:false};
  test.prefs.favorites=[saved];
  const {onSelect}=remote ? await mountRemote(null) : await mount();
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  expect(test.view.options.isFavorite).toBe(true);
  await act(async()=>test.view.options.onChange({...test.view.options.row.config,effort:'high'}));
  expect(test.view.options.notice).toBe('models.unified.originalFavoriteKept');
  expect(test.prefs.favorites).toEqual([saved]);
  expect(test.view.options.isFavorite).toBe(false);
  if (remote) expect(onSelect).not.toHaveBeenCalled();
});
it('rejects saving a seeded favorite onto another copy of the same default', async () => {
  const seed = {uid:'seed',providerId:'account',modelId:'model',agent:'codex',effort:'',fast:false};
  const explicit = {...seed,uid:'explicit',effort:'medium'};
  test.prefs.favorites=[seed,explicit];
  await mount();
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  await act(async()=>test.view.options.onEditFavorite());
  await act(async()=>test.view.options.onSaveEdit());
  expect(test.view.error).toBe('models.unified.favoriteExists');
  expect(test.save).not.toHaveBeenCalled();
  expect(test.prefs.favorites).toEqual([seed,explicit]);
});

it('adjusts model preferences from favorite details without overwriting the original copy', async () => {
  const saved = {uid:'original',providerId:'account',modelId:'model',agent:'codex',effort:'high',fast:true};
  test.prefs.favorites=[saved];
  const {onSelect}=await mount();
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  expect(test.view.options.isFavorite).toBe(true);
  await act(async()=>test.view.options.onChange({...test.view.options.row.config,fast:false}));
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({effort:'high',fast:false}));
  expect(test.prefs.favorites).toEqual([saved]);
  expect(test.view.options.row.config).toMatchObject({effort:'high',fast:false});
  expect(test.view.options.isFavorite).toBe(false);
  expect(test.view.options.notice).toBe('models.unified.originalFavoriteKept');
  await act(async()=>test.view.options.onFavorite());
  expect(test.prefs.favorites).toEqual([saved,expect.objectContaining({effort:'high',fast:false})]);
});

it('cancels explicit editing without saving or changing the active configuration', async () => {
  const saved={uid:'original',providerId:'account',modelId:'model',agent:'codex',effort:'medium',fast:false};
  test.prefs.favorites=[saved];
  const {onSelect}=await mount();
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  await act(async()=>test.view.options.onEditFavorite());
  await act(async()=>test.view.options.onChange({...test.view.options.row.config,effort:'high'}));
  expect(test.view.options.editingFavorite).toBe(true);
  await act(async()=>test.view.onBack());
  expect(test.view.options.editingFavorite).toBe(false);
  expect(test.view.options.row.config.effort).toBe('medium');
  expect(test.prefs.favorites).toEqual([saved]);
  expect(onSelect).not.toHaveBeenCalled();
  expect(test.save).not.toHaveBeenCalled();
});

it('keeps explicit edits after failed saving and updates only the favorite when retried', async () => {
  const saved={uid:'original',providerId:'account',modelId:'model',agent:'codex',effort:'medium',fast:false};
  test.prefs.favorites=[saved];
  const {onSelect}=await mount();
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  await act(async()=>test.view.options.onEditFavorite());
  await act(async()=>test.view.options.onChange({...test.view.options.row.config,effort:'high'}));
  test.save.mockRejectedValueOnce(new Error('offline'));
  await act(async()=>test.view.options.onSaveEdit());
  expect(test.view.error).toBe('models.unified.saveFailed');
  expect(test.view.options.editingFavorite).toBe(true);
  expect(test.view.options.row.config.effort).toBe('high');
  expect(test.prefs.favorites).toEqual([saved]);
  await act(async()=>test.view.options.onSaveEdit());
  expect(test.view.options.editingFavorite).toBe(false);
  expect(test.prefs.favorites).toEqual([{...saved,effort:'high'}]);
  expect(onSelect).not.toHaveBeenCalled();
});

it.each(['changed','removed'])('rejects a stale edit when the original was %s remotely',async mode=>{
  const saved={uid:'original',providerId:'account',modelId:'model',agent:'codex',effort:'medium',fast:false};
  test.prefs.favorites=[saved];
  await mount();
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  await act(async()=>test.view.options.onEditFavorite());
  await act(async()=>test.view.options.onChange({...test.view.options.row.config,effort:'high'}));
  test.prefs={...test.prefs,favorites:mode==='changed'?[{...saved,fast:true}]:[]};
  await mount();
  await act(async()=>test.view.options.onSaveEdit());
  expect(test.save).not.toHaveBeenCalled();
  expect(test.view.error).toBe('models.unified.favoriteChanged');
  expect(test.view.options.editingFavorite).toBe(true);
});

it('rejects duplicate configurations during explicit favorite editing',async()=>{
  const saved={uid:'original',providerId:'account',modelId:'model',agent:'codex',effort:'medium',fast:false};
  test.prefs.favorites=[saved,{...saved,uid:'other',modelId:'codex/model',effort:'high'}];
  await mount();
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  await act(async()=>test.view.options.onEditFavorite());
  await act(async()=>test.view.options.onChange({...test.view.options.row.config,effort:'high'}));
  await act(async()=>test.view.options.onSaveEdit());
  expect(test.save).not.toHaveBeenCalled();
  expect(test.view.error).toBe('models.unified.favoriteExists');
});

it('distinguishes recommended settings from explicit overrides with the same values',async()=>{
  await mount();
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  expect(test.view.options.canReset).toBe(false);
  test.prefs.engines[JSON.stringify(['account','model'])]='codex';
  await mount();
  expect(test.view.options.canReset).toBe(true);
  await act(async()=>test.view.options.onReset());
  expect(test.view.options.canReset).toBe(false);
  expect(test.prefs.engines).toEqual({});
});

it('resets engine, effort and Fast overrides for this model while preserving favorites and other models',async()=>{
  const effort=new Map([['codex:codex/model','high'],['claude-code:model','high'],['codex:other','high']]);
  const fast=new Map([['codex:codex/model',true],['claude-code:model',false],['codex:other',true]]);
  const memory={
    getEffort:(a:string,_p:string,m:string)=>effort.get(`${a}:${m}`),
    getFast:(a:string,_p:string,m:string)=>fast.get(`${a}:${m}`),
    setEffort:vi.fn(),setFast:vi.fn(),
    clearEffort:vi.fn((a:string,_p:string,m:string)=>{effort.delete(`${a}:${m}`);}),
    clearFast:vi.fn((a:string,_p:string,m:string)=>{fast.delete(`${a}:${m}`);}),
  };
  const saved={uid:'original',providerId:'account',modelId:'model',agent:'codex',effort:'high',fast:true};
  test.prefs={favorites:[saved],engines:{[JSON.stringify(['account','model'])]:'claude-code',[JSON.stringify(['account','other'])]:'codex'}};
  const {onSelect}=await mount(undefined,{activeModelId:'other',modelMemory:memory});
  const source=test.view.groups.flatMap((g:any)=>g.rows).find((r:any)=>!r.favorite);
  await act(async()=>test.view.onOptions(source));
  expect(test.view.options.canReset).toBe(true);
  await act(async()=>test.view.options.onReset());
  expect(test.view.options.canReset).toBe(false);
  expect(test.view.options.row.config).toMatchObject({agent:'codex',effort:'medium',fast:false});
  expect([...effort.entries()]).toEqual([['codex:other','high']]);
  expect([...fast.entries()]).toEqual([['codex:other',true]]);
  expect(test.prefs.engines).toEqual({[JSON.stringify(['account','other'])]:'codex'});
  expect(test.prefs.favorites).toEqual([saved]);
  expect(onSelect).not.toHaveBeenCalled();
});

it('does not clear model memory when restoring the active configuration is cancelled',async()=>{
  const memory={getEffort:()=>undefined,getFast:()=>undefined,setEffort:vi.fn(),setFast:vi.fn(),clearEffort:vi.fn(),clearFast:vi.fn()};
  await mount(vi.fn(async()=>false),{selectedEffort:'high',selectedFastMode:true,modelMemory:memory});
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  await act(async()=>test.view.options.onReset());
  expect(test.view.options.canReset).toBe(true);
  expect(test.view.options.row.config).toMatchObject({effort:'high',fast:true});
  expect(memory.clearEffort).not.toHaveBeenCalled();
  expect(memory.clearFast).not.toHaveBeenCalled();
  expect(test.save).not.toHaveBeenCalled();
});

it('resets settings changed in a task and sends the recommended ones to its computer',async()=>{
  const send=vi.fn();
  const memory=makeSessionModelMemory('mac',send);
  memory.setEffort('codex','account','codex/model','high');
  memory.setFast('codex','account','codex/model',true);
  send.mockClear();
  await mount(undefined,{activeModelId:'other',modelMemory:memory});
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  expect(test.view.options.row.config).toMatchObject({effort:'high',fast:true});
  expect(test.view.options.canReset).toBe(true);
  await act(async()=>test.view.options.onReset());
  expect(memory.getEffort('codex','account','codex/model')).toBeUndefined();
  expect(memory.getFast('codex','account','codex/model')).toBeUndefined();
  expect(send).toHaveBeenCalledWith('codex','account','codex/model',{effort:'medium'});
  expect(send).toHaveBeenCalledWith('codex','account','codex/model',{fast:false});
  expect(test.view.options.canReset).toBe(false);
});

it('rolls back the active configuration if saving a recommendation reset fails',async()=>{
  const memory={getEffort:()=>undefined,getFast:()=>undefined,setEffort:vi.fn(),setFast:vi.fn(),clearEffort:vi.fn(),clearFast:vi.fn()};
  const {onSelect}=await mount(undefined,{selectedEffort:'high',selectedFastMode:true,modelMemory:memory});
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  test.save.mockRejectedValueOnce(new Error('disk unavailable'));
  await act(async()=>test.view.options.onReset());
  expect(onSelect).toHaveBeenNthCalledWith(1,expect.objectContaining({effort:'medium',fast:false}));
  expect(onSelect).toHaveBeenNthCalledWith(2,expect.objectContaining({effort:'high',fast:true}));
  expect(memory.clearEffort).not.toHaveBeenCalled();
  expect(memory.clearFast).not.toHaveBeenCalled();
  expect(test.view.options.notice).toBeNull();
  expect(test.view.error).toBe('models.unified.saveFailed');
});

it('restores the session-pinned baseline without leaving a reset button', async () => {
  test.entries[0].nativeAgent = null;
  test.entries[0].recommended = 'claude-code';
  const memory = {getEffort:()=>undefined,getFast:()=>undefined,setEffort:vi.fn(),setFast:vi.fn()};
  await mount(undefined, {activeModelId:'other',modelMemory:memory});
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  expect(test.view.options.canReset).toBe(false);
  await act(async()=>test.view.options.onChange({...test.view.options.row.config,agent:'claude-code',modelId:'model',effort:'high'}));
  expect(test.view.options.canReset).toBe(true);
  await act(async()=>test.view.options.onReset());
  expect(test.view.options.row.config).toMatchObject({agent:'codex',effort:'medium',fast:false});
  expect(test.view.options.canReset).toBe(false);
  expect(test.prefs.engines).toEqual({});
});

it.each(['edit','parameters','favorite','failure'])('ignores late %s UI completion after close and reopen', async (operation) => {
  test.prefs.favorites=[{uid:'fav',providerId:'account',modelId:'model',agent:'codex',effort:'medium',fast:false}];
  await mount();
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  if (operation === 'edit' || operation === 'failure') {
    await act(async()=>test.view.options.onEditFavorite());
    await act(async()=>test.view.options.onChange({...test.view.options.row.config,effort:'high'}));
  }
  let finish!:()=>void;
  const pending=new Promise<void>(resolve=>{finish=resolve;});
  test.save.mockImplementationOnce(async value=>{await pending;if(operation==='failure') throw new Error('offline');test.prefs=value;});
  await act(async()=>{
    if(operation==='parameters') test.view.options.onChange({...test.view.options.row.config,effort:'high'});
    else if(operation==='favorite') test.view.options.onFavorite();
    else test.view.options.onSaveEdit();
  });
  expect(test.view.busy).toBe(true);
  await mount(undefined,{visible:false});
  await mount(undefined,{visible:true});
  expect(test.view.options).toBeUndefined();
  expect(test.view.busy).toBe(true);
  await act(async()=>{finish();await pending;});
  expect(test.view.options).toBeUndefined();
  expect(test.view.error).toBeNull();
  expect(test.view.busy).toBe(false);
  if(operation==='edit') expect(test.prefs.favorites[0].effort).toBe('high');
});

it.each(['success', 'cancel', 'save-failure'])('applies ordinary edits of the running favorite while another model is pending: %s', async outcome => {
  const saved = {uid:'running',providerId:'account',modelId:'codex/model',agent:'codex',effort:'high',fast:true};
  test.prefs.favorites = [saved];
  const onSelect = vi.fn(async () => outcome !== 'cancel');
  const memory = {getEffort:()=>undefined,getFast:()=>undefined,setEffort:vi.fn(),setFast:vi.fn()};
  await mount(onSelect, {
    agentKind:'claude-code',activeModelId:'pending-model',modelMemory:memory,
    unified:{scope:'user-device',agents:['codex','claude-code'],loadCapabilities:async()=>({hasFastMode:true}),onSelect,
      currentSelection:{agentKind:'codex',activeModelId:'codex/model',selectedProviderId:'account',selectedEffort:'high',selectedFastMode:true}},
  });
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  expect(test.view.options.row.selected).toBe(false);
  if(outcome === 'save-failure') test.save.mockRejectedValueOnce(new Error('offline'));
  await act(async()=>test.view.options.onChange({...test.view.options.row.config,effort:'medium'}));
  expect(onSelect).toHaveBeenNthCalledWith(1,{providerId:'account',modelId:'codex/model',agent:'codex',effort:'medium',fast:true});
  expect(test.prefs.favorites).toEqual([saved]);
  if(outcome === 'cancel') {
    expect(test.save).not.toHaveBeenCalled();
    expect(memory.setEffort).not.toHaveBeenCalled();
  } else if(outcome === 'save-failure') {
    expect(onSelect).toHaveBeenNthCalledWith(2,{providerId:'account',modelId:'codex/model',agent:'codex',effort:'high',fast:true});
    expect(memory.setEffort).not.toHaveBeenCalled();
    expect(test.view.error).toBe('models.unified.saveFailed');
  } else {
    expect(onSelect).toHaveBeenCalledOnce();
    expect(memory.setEffort).toHaveBeenCalledWith('codex','account','codex/model','medium');
  }
});

it.each(['closed', 'reopened', 'rebound'])('does not roll back a newer selection after the original panel is %s', async lifecycle => {
  let rejectSave!: (error: Error) => void;
  const pending = new Promise<void>((_resolve,reject)=>{rejectSave=reject;});
  test.save.mockImplementationOnce(()=>pending);
  const onSelect = vi.fn(async()=>true);
  await mount(onSelect);
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  await act(async()=>test.view.options.onChange({...test.view.options.row.config,effort:'high'}));
  expect(onSelect).toHaveBeenCalledOnce();
  expect(test.save).toHaveBeenCalledOnce();
  if(lifecycle === 'rebound') {
    await mount(onSelect,{activeModelId:'new-model',unified:{scope:'other-device',agents:['codex','claude-code'],loadCapabilities:async()=>({hasFastMode:true}),onSelect}});
  } else {
    await mount(onSelect,{visible:false,activeModelId:'new-model'});
    if(lifecycle === 'reopened') await mount(onSelect,{activeModelId:'new-model'});
  }
  await act(async()=>{rejectSave(new Error('stale favorite binding'));});
  expect(onSelect).toHaveBeenCalledOnce();
  expect(test.view.error).toBeNull();
  expect(test.view.busy).toBe(false);
});

it('does not start preference writes after selection completes for a closed panel', async()=>{
  let finish!: (applied: boolean)=>void;
  const onSelect = vi.fn(()=>new Promise<boolean>(resolve=>{finish=resolve;}));
  const memory = {getEffort:()=>undefined,getFast:()=>undefined,setEffort:vi.fn(),setFast:vi.fn()};
  await mount(onSelect,{modelMemory:memory});
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  await act(async()=>test.view.options.onChange({...test.view.options.row.config,effort:'high'}));
  await mount(onSelect,{visible:false,modelMemory:memory});
  await mount(onSelect,{modelMemory:memory});
  await act(async()=>{finish(true);});
  expect(test.save).not.toHaveBeenCalled();
  expect(memory.setEffort).not.toHaveBeenCalled();
  expect(onSelect).toHaveBeenCalledOnce();
  expect(test.view.options).toBeUndefined();
  expect(test.view.error).toBeNull();
});

it('explains a closed current model without changing it and still allows choosing a replacement', async () => {
  const { onSelect } = await mount(undefined, {
    providersReady: true,
    modelVisibilityOverrides: { 'codex:account:codex/model': false },
  });
  expect(test.view.error).toBe('session.common.modelHiddenReselect');
  expect(onSelect).not.toHaveBeenCalled();
  expect(test.view.busy).toBe(false);
  await act(async () => test.view.onSelect(test.view.groups[0].rows[0]));
  expect(onSelect).toHaveBeenCalledOnce();
});

const studioCatalog = {
  deviceId:'device-studio-mac', name:'Studio Mac', status:'ready',
  providers:[{id:'account',name:'Studio Provider',models:{},connected:true,logoKind:'anthropic',subscriptionAccountKeys:['studio-login']}],
};
const remoteId = 'remote:["device-studio-mac","account"]';
async function mountRemote(selectedDeviceId:string|null,onSelect=vi.fn(async()=>true),catalog:any=studioCatalog,visible=true,extra:Record<string,unknown>={}) {
  const onClose=vi.fn();
  const modelMemory={getEffort:()=>undefined,getFast:()=>undefined,setEffort:vi.fn(),setFast:vi.fn(),clearEffort:vi.fn(),clearFast:vi.fn()};
  await act(async()=>root.render(createElement(UnifiedModelPickerSheet,{
    visible,onClose,providers:[{id:'account',name:'Provider',models:{},connected:true}],agentKind:'codex',capabilities:{hasFastMode:true},
    activeModelId:'codex/model',selectedProviderId:'account',selectedEffort:'medium',selectedFastMode:false,
    existingSessionRoute:true,modelMemory,
    unified:{scope:'user-device',agents:['codex','claude-code'],loadCapabilities:async()=>({hasFastMode:true}),onSelect,
      remote:{catalogs:[catalog],selectedDeviceId}},
    ...extra,
  } as any)));
  if (visible && selectedDeviceId === null && test.view?.filter && test.view.filter !== 'all') {
    await act(async()=>test.view.onFilter('all'));
  }
  return {onSelect,onClose,modelMemory};
}
async function mountClaudeCatalog({ stale = false, verified = true, merged = false, differentVersion = false, window = 400000 } = {}) {
  test.entriesFor = (providers, agents) => realEntries(providers, agents, undefined, true);
  const provider = (model: string) => ({
    id: 'account', name: 'Anthropic', source: 'builtin', agents: ['claude-code'], auth: { method: 'apiKey' },
    connected: true, remoteInvocationEnabled: true, routing: { 'claude-code': {} },
    models: { 'claude-code': [{ id: model, name: model, contextWindow: window, contextWindowVerified: verified,
      efforts: ['high'], defaultEffort: 'high' }] },
  });
  const deviceId = studioCatalog.deviceId;
  const catalog = { ...studioCatalog, providers: [provider('claude-opus-5-6')], providerContinuity: { stale, remainingMs: 120000 } };
  const getPresenceSnapshots = () => [
    { deviceId: 'host', online: true, appVersion: differentVersion ? '0.1.192' : '0.1.198' },
    { deviceId, online: true, appVersion: '0.1.198' },
  ];
  const onSelect = vi.fn(async () => true);
  const onPickMerged = vi.fn(async () => true);
  const sources = [{ providerId: 'account' }, { providerId: 'account', agentDeviceId: deviceId }];
  const parent = { id: 'mixed', name: 'Mixed', sources };
  await mount(onSelect, {
    providers: [provider('claude-opus-5-5')], agentKind: 'claude-code', activeModelId: 'claude-opus-5-5', selectedEffort: 'high',
    unified: { scope: 'user-device', agents: ['claude-code'], loadCapabilities: async () => ({}), onSelect,
      remote: { catalogs: [catalog], selectedDeviceId: merged ? null : deviceId, hostDeviceId: 'host', getPresenceSnapshots },
      modelGroups: merged ? { rows: [], onSelect: vi.fn(), onPickMerged, onAttach: vi.fn(), sourceRoutesPayload: {
        groups: [], sourceRoutes: [parent], expandedRoutes: sources.map((source, i) => ({
          id: 'route-' + i, name: 'Opus ' + i, parent,
          candidates: [{ ...source, agentKind: 'cc', model: 'claude-opus-5-' + (5 + i) }],
        })),
      } } : undefined,
    },
  });
  return { onSelect, onPickMerged };
}

it.each([{ stale: true }, { window: 0 }])('warns before selecting a verified remote Claude model with %j', async input => {
  const { onSelect } = await mountClaudeCatalog(input);
  const row = test.view.groups.find((group: any) => group.key === remoteId).rows[0];
  expect(row.entry.capabilities['claude-code'].contextWindowVerified).toBe(true);
  expect(row.windowNotice).toBe('models.picker.windowUnverified');
  await act(async () => test.view.onOptions(row));
  expect(test.view.options.context).toContain('models.picker.windowUnverified');
  await act(async () => test.view.onSelect(row));
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'claude-opus-5-6' }), { deviceId: studioCatalog.deviceId });
});

it('warns only on the remote candidate of a merged Claude source', async () => {
  const { onPickMerged } = await mountClaudeCatalog({ merged: true, verified: false });
  const rows = test.view.groups.flatMap((group: any) => group.rows).filter((r: any) => r.entry.providerId === 'sroute:mixed');
  const row = rows.find((r: any) => r.config.modelId === 'claude-opus-5-6');
  expect(rows.find((r: any) => r.config.modelId === 'claude-opus-5-5').windowNotice).toBeUndefined();
  expect(row.windowNotice).toBe('models.picker.windowUnverified');
  await act(async () => test.view.onOptions(row));
  expect(test.view.options.context).toContain('models.picker.windowUnverified');
  await act(async () => test.view.onSelect(row));
  expect(onPickMerged).toHaveBeenCalledWith('route-1', expect.objectContaining({ modelId: 'claude-opus-5-6' }));
});

it('hides the supplier version on verified remote Claude favorites, rows, and merged routes when versions differ', async () => {
  test.prefs.favorites = [{ uid: 'remote', providerId: studioSource, modelId: 'claude-opus-5-6', agent: 'claude-code', effort: 'high', fast: false }];
  const { onSelect } = await mountClaudeCatalog({ differentVersion: true });
  const favRow = test.view.groups.find((group: any) => group.key === 'favorites').rows[0];
  const remoteRow = test.view.groups.find((group: any) => group.key === remoteId).rows[0];
  expect(test.view.warningNotice).toBeNull();
  expect(favRow.windowNotice).toBeUndefined();
  expect(remoteRow.windowNotice).toBeUndefined();
  await act(async () => test.view.onOptions(favRow));
  expect(test.view.options.context).toContain('models.picker.contextSuffix');
  expect(test.view.options.context).not.toContain('message.queue.remoteModelVersions');
  await act(async () => test.view.onBack());
  await act(async () => test.view.onSelect(favRow));
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'claude-opus-5-6' }), { deviceId: studioCatalog.deviceId });

  test.prefs.favorites = [];
  await mountClaudeCatalog({ merged: true, verified: true, differentVersion: true });
  const mergedRows = test.view.groups.flatMap((group: any) => group.rows).filter((r: any) => r.entry.providerId === 'sroute:mixed');
  expect(mergedRows.find((r: any) => r.config.modelId === 'claude-opus-5-6').windowNotice).toBeUndefined();
  expect(test.view.warningNotice).toBeNull();
});

it('shows the supplier version on an unverified merged remote Claude candidate without a panel warning', async () => {
  await mountClaudeCatalog({ merged: true, verified: false, differentVersion: true });
  const mergedRows = test.view.groups.flatMap((group: any) => group.rows).filter((r: any) => r.entry.providerId === 'sroute:mixed');
  const mergedRemote = mergedRows.find((r: any) => r.config.modelId === 'claude-opus-5-6');
  expect(mergedRows.find((r: any) => r.config.modelId === 'claude-opus-5-5').windowNotice).toBeUndefined();
  expect(mergedRemote.windowNotice).toBe('models.picker.windowUnverified · message.queue.remoteModelVersions');
  expect(test.view.warningNotice).toBeNull();
  expect(translationCalls.remoteModelVersions.at(-1)).toMatchObject({ host: '0.1.192', supplier: '0.1.198' });
});

it('shows the supplier version on an unverified single-device remote Claude row without disabling selection', async () => {
  const onSelect = vi.fn(async () => true);
  const entry = test.entries[0];
  test.entries = [{ ...entry, candidates: ['claude-code'], recommended: 'claude-code', nativeAgent: 'claude-code',
    capabilities: { 'claude-code': { ...entry.capabilities['claude-code'], contextWindowVerified: false } } }];
  const getPresenceSnapshots = () => [
    { deviceId: 'host', online: true, appVersion: '0.1.192' },
    { deviceId: studioCatalog.deviceId, online: true, appVersion: '0.1.198' },
  ];
  await mountRemote(studioCatalog.deviceId, onSelect, studioCatalog, true, {
    agentKind: 'claude-code', activeModelId: 'old', selectedEffort: 'high',
    unified: { scope: 'user-device', agents: ['claude-code'], loadCapabilities: async () => ({}), onSelect,
      remote: { catalogs: [studioCatalog], selectedDeviceId: studioCatalog.deviceId, hostDeviceId: 'host', getPresenceSnapshots } },
  });
  const row = test.view.groups.find((group: any) => group.key === remoteId).rows[0];
  expect(row.config.agent).toBe('claude-code');
  expect(row.disabled).toBe(false);
  expect(test.view.warningNotice).toBeNull();
  expect(row.windowNotice).toBe('models.picker.windowUnverified · message.queue.remoteModelVersions');
  await act(async () => test.view.onSelect(row));
  expect(onSelect).toHaveBeenCalledOnce();
});
it('marks a remote Claude model with an unverified context window even when both computers run the same version', async () => {
  const onSelect = vi.fn(async () => true);
  const entry = test.entries[0];
  test.entries = [{ ...entry, candidates: ['claude-code'], recommended: 'claude-code', nativeAgent: 'claude-code',
    capabilities: { 'claude-code': { ...entry.capabilities['claude-code'], contextWindowVerified: false } } }];
  const getPresenceSnapshots = () => [
    { deviceId: 'host', online: true, appVersion: '0.1.198' },
    { deviceId: studioCatalog.deviceId, online: true, appVersion: '0.1.198' },
  ];
  await mountRemote(studioCatalog.deviceId, onSelect, studioCatalog, true, {
    agentKind: 'claude-code', activeModelId: 'old', selectedEffort: 'high',
    unified: { scope: 'user-device', agents: ['claude-code'], loadCapabilities: async () => ({}), onSelect,
      remote: { catalogs: [studioCatalog], selectedDeviceId: studioCatalog.deviceId, hostDeviceId: 'host', getPresenceSnapshots } },
  });
  const row = test.view.groups.find((group: any) => group.key === remoteId).rows[0];
  expect(row.config.agent).toBe('claude-code');
  expect(row.disabled).toBe(false);
  expect(row.windowNotice).toBe('models.picker.windowUnverified');
  expect(test.view.warningNotice).toBeNull();
  await act(async () => test.view.onOptions(row));
  expect(test.view.options.context).toContain('models.picker.windowUnverified');
  await act(async () => test.view.onSelect(row));
  expect(onSelect).toHaveBeenCalledOnce();
});

it('marks a remote Claude model with an unverified context window when a window override is set', async () => {
  const onSelect = vi.fn(async () => true);
  const entry = test.entries[0];
  test.entries = [{ ...entry, candidates: ['claude-code'], recommended: 'claude-code', nativeAgent: 'claude-code',
    capabilities: { 'claude-code': { ...entry.capabilities['claude-code'], contextWindowVerified: false,
      contextWindow: 400000, contextWindowOverride: 400000 } } }];
  await mountRemote(studioCatalog.deviceId, onSelect, studioCatalog, true, {
    agentKind: 'claude-code', activeModelId: 'old', selectedEffort: 'high',
    unified: { scope: 'user-device', agents: ['claude-code'], loadCapabilities: async () => ({}), onSelect,
      remote: { catalogs: [studioCatalog], selectedDeviceId: studioCatalog.deviceId, hostDeviceId: 'host' } },
  });
  const row = test.view.groups.find((group: any) => group.key === remoteId).rows[0];
  expect(row.windowNotice).toBe('models.picker.windowUnverified');
});
it('shows per-computer version differences on unverified remote rows without a panel warning across tabs', async () => {
  const onSelect = vi.fn(async () => true);
  const entry = test.entries[0];
  test.entriesFor = (providers) => providers.map((provider) => ({ ...entry, providerId: provider.id,
    candidates: ['claude-code'], recommended: 'claude-code', nativeAgent: 'claude-code',
    capabilities: { 'claude-code': { ...entry.capabilities['claude-code'], contextWindowVerified: false } } }));
  const officeCatalog = { ...studioCatalog, deviceId: 'device-office-pc', name: 'Office PC',
    providers: [{ ...studioCatalog.providers[0], id: 'office-account', name: 'Office Provider',
      subscriptionAccountKeys: ['office-login'] }] };
  const getPresenceSnapshots = () => [
    { deviceId: 'host', online: true, appVersion: '0.1.192' },
    { deviceId: studioCatalog.deviceId, online: true, appVersion: '0.1.198' },
    { deviceId: officeCatalog.deviceId, online: true, appVersion: '0.1.190' },
  ];
  await mountRemote(studioCatalog.deviceId, onSelect, studioCatalog, true, {
    agentKind: 'claude-code', activeModelId: 'old', selectedEffort: 'high',
    unified: { scope: 'user-device', agents: ['claude-code'], loadCapabilities: async () => ({}), onSelect,
      remote: { catalogs: [studioCatalog, officeCatalog], selectedDeviceId: studioCatalog.deviceId,
        hostDeviceId: 'host', getPresenceSnapshots } },
  });
  expect(test.view.warningNotice).toBeNull();
  expect(test.view.groups.find((group: any) => group.key === remoteId).rows[0].windowNotice)
    .toBe('models.picker.windowUnverified · message.queue.remoteModelVersions');
  expect(translationCalls.remoteModelVersions.some((item) => item.host === '0.1.192' && item.supplier === '0.1.198')).toBe(true);
  await act(async () => test.view.onFilter('remote:["device-office-pc","office-account"]'));
  expect(test.view.warningNotice).toBeNull();
  expect(test.view.groups.find((group: any) => group.key === 'remote:["device-office-pc","office-account"]').rows[0].windowNotice)
    .toBe('models.picker.windowUnverified · message.queue.remoteModelVersions');
  expect(translationCalls.remoteModelVersions.some((item) => item.host === '0.1.192' && item.supplier === '0.1.190')).toBe(true);
  await act(async () => test.view.onFilter('all'));
  expect(test.view.warningNotice).toBeNull();
  expect(test.view.groups.find((group: any) => group.key === 'recommended').rows[0].windowNotice).toBeUndefined();
});
it('shows the browsed remote version difference on unverified rows when the session runs on the task host', async () => {
  const onSelect = vi.fn(async () => true);
  const entry = test.entries[0];
  test.entriesFor = (providers) => providers.map((provider) => ({ ...entry, providerId: provider.id,
    candidates: ['claude-code'], recommended: 'claude-code', nativeAgent: 'claude-code',
    capabilities: { 'claude-code': { ...entry.capabilities['claude-code'], contextWindowVerified: false } } }));
  const officeCatalog = { ...studioCatalog, deviceId: 'device-office-pc', name: 'Office PC',
    providers: [{ ...studioCatalog.providers[0], id: 'office-account', name: 'Office Provider',
      subscriptionAccountKeys: ['office-login'] }] };
  const getPresenceSnapshots = () => [
    { deviceId: 'host', online: true, appVersion: '0.1.192' },
    { deviceId: officeCatalog.deviceId, online: true, appVersion: '0.1.190' },
  ];
  await mountRemote(null, onSelect, officeCatalog, true, {
    agentKind: 'claude-code', activeModelId: 'old', selectedEffort: 'high',
    unified: { scope: 'user-device', agents: ['claude-code'], loadCapabilities: async () => ({}), onSelect,
      remote: { catalogs: [officeCatalog], selectedDeviceId: null, hostDeviceId: 'host', getPresenceSnapshots } },
  });
  expect(test.view.warningNotice).toBeNull();
  await act(async () => test.view.onFilter('remote:["device-office-pc","office-account"]'));
  expect(test.view.warningNotice).toBeNull();
  expect(test.view.groups.find((group: any) => group.key === 'remote:["device-office-pc","office-account"]').rows[0].windowNotice)
    .toBe('models.picker.windowUnverified · message.queue.remoteModelVersions');
  expect(translationCalls.remoteModelVersions.at(-1)).toMatchObject({ host: '0.1.192', supplier: '0.1.190' });
});

it('lists another computer\'s providers after the controlled computer\'s own',async()=>{
  await mountRemote(null);
  expect(test.view.groups.map((g:any)=>g.key)).toEqual(['recommended',remoteId]);
  expect(test.view.groups[1].title).toBe('models.unified.remoteProvider');
  const remoteRow = test.view.groups[1].rows[0];
  expect(remoteRow.remoteDevice).toEqual({deviceId:'device-studio-mac',name:'Studio Mac'});
  expect(remoteRow.providerMark).toMatchObject({name:'Studio Provider',logoKind:'anthropic'});
  expect(remoteRow.selected).toBe(false);
  expect(test.view.groups[0].rows[0].selected).toBe(true);
  expect(test.view.filters.at(-1)).toMatchObject({
    id:remoteId,
    remote:{deviceId:'device-studio-mac',deviceName:'Studio Mac',providerLabel:'Studio Provider'},
  });
  await act(async()=>test.view.onFilter('account'));
  expect(test.view.groups.map((g:any)=>g.key)).toEqual(['account']);
  await act(async()=>test.view.onFilter(remoteId));
  expect(test.view.groups.map((g:any)=>g.key)).toEqual([remoteId]);
});
it.each(['pick', 'effort'])('names the computer that did not respond after a failed %s', async action => {
  const onSelect = vi.fn(async (): Promise<boolean> => { throw new ModelComputerUnresponsiveError('device-studio-mac'); });
  const picked = action === 'effort' ? 'device-studio-mac' : null;
  const { onClose } = await mountRemote(picked, onSelect, studioCatalog, true, {
    ...(picked ? { selectedProviderId: studioCatalog.providers[0].id } : {}),
  });
  const row = test.view.groups.find((group: any) => group.key === remoteId).rows[0];
  await act(async () => action === 'pick' ? test.view.onSelect(row) : test.view.rowQuick.onChange(row, { ...row.config, effort: 'high' }));
  expect(onSelect).toHaveBeenCalledOnce();
  expect(test.view.error).toBe('Studio Mac did not respond');
  expect(onClose).not.toHaveBeenCalled();
});
it('passes the computer of the picked row with the selection',async()=>{
  const {onSelect}=await mountRemote(null);
  await act(async()=>test.view.onSelect(test.view.groups[1].rows[0]));
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({providerId:'account',agent:'codex'}),{deviceId:'device-studio-mac'});
});
it('labels an available copy without automatically selecting it', async () => {
  const onSelect = vi.fn(async () => true);
  await mount(onSelect, {
    providers: [{ ...studioCatalog.providers[0], name: 'Home Provider', connected: false }],
    unified: {
      scope: 'user-device', agents: ['codex'], loadCapabilities: async () => ({ hasFastMode: true }), onSelect,
      remote: { catalogs: [studioCatalog], selectedDeviceId: null, hostDeviceName: 'Home Mac' },
    },
  });
  const remoteRow = test.view.groups.find((group: any) => group.key === remoteId).rows[0];
  const reason = 'Home Provider on Home Mac is unavailable';
  expect(test.view.filters.find((filter: any) => filter.id === remoteId)?.sourceUnavailableReason).toBe(reason);
  expect(remoteRow).toMatchObject({ selected: false, sourceUnavailableReason: reason });
  expect(onSelect).not.toHaveBeenCalled();
  await act(async () => test.view.onSelect(remoteRow));
  expect(onSelect).toHaveBeenCalledOnce();
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'account' }), { deviceId: studioCatalog.deviceId });
});
it('omits sourceUnavailableReason when the task computer only has an unconfigured builtin slot', async () => {
  const unconfiguredBuiltin = {
    id: 'anthropic',
    name: 'Anthropic',
    source: 'builtin',
    connected: false,
    agents: ['claude-code'],
    auth: { method: 'oauth' },
    models: {},
    subscriptionAccount: { source: 'unknown' },
  };
  const remoteAnthropic = {
    id: 'anthropic',
    name: 'Anthropic',
    source: 'builtin',
    connected: true,
    agents: ['claude-code'],
    auth: { method: 'oauth' },
    models: {},
    subscriptionAccountKeys: ['studio-claude'],
  };
  const remoteCatalog = {
    deviceId: 'device-studio-mac',
    name: 'Studio Mac',
    status: 'ready',
    providers: [remoteAnthropic],
  };
  const remoteAnthropicId = 'remote:["device-studio-mac","anthropic"]';
  test.entriesFor = (providers: any[]) =>
    providers.filter((provider: any) => provider.connected).map((provider: any) => ({
      ...test.entries[0],
      providerId: provider.id,
      modelId: provider.id === 'anthropic' ? 'claude-sonnet' : 'model',
      displayName: provider.id === 'anthropic' ? 'Claude Sonnet' : 'Model',
    }));

  await mount(undefined, {
    providers: [
      { id: 'account', name: 'Provider', models: {}, connected: true },
      unconfiguredBuiltin,
    ],
    unified: {
      scope: 'user-device',
      agents: ['codex', 'claude-code'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect: vi.fn(async () => true),
      remote: { catalogs: [remoteCatalog], selectedDeviceId: null, hostDeviceName: 'Home Mac' },
    },
  });
  const remoteRow = test.view.groups.find((group: any) => group.key === remoteAnthropicId)?.rows[0];
  expect(remoteRow).toBeDefined();
  expect(remoteRow.sourceUnavailableReason).toBeUndefined();
  expect(test.view.filters.find((filter: any) => filter.id === remoteAnthropicId)?.sourceUnavailableReason).toBeUndefined();

  await mount(undefined, {
    providers: [
      { id: 'account', name: 'Provider', models: {}, connected: true },
      { ...unconfiguredBuiltin, removed: false },
    ],
    unified: {
      scope: 'user-device',
      agents: ['codex', 'claude-code'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect: vi.fn(async () => true),
      remote: { catalogs: [remoteCatalog], selectedDeviceId: null, hostDeviceName: 'Home Mac' },
    },
  });
  const retainedRow = test.view.groups.find((group: any) => group.key === remoteAnthropicId)?.rows[0];
  expect(retainedRow?.sourceUnavailableReason).toBe('Anthropic on Home Mac is unavailable');
});
it.each([false, true])('uses the running provider to explain a third computer’s row (connected: %s)', async connected => {
  const otherDeviceId = 'office';
  const other = { ...studioCatalog, deviceId: otherDeviceId, name: 'Office PC' };
  const running = {
    ...studioCatalog,
    providers: [{ ...studioCatalog.providers[0], connected,
      subscriptionAccountKeys: connected ? ['different-login'] : ['studio-login'] }],
  };
  await mount(undefined, {
    providers: connected ? [{ ...studioCatalog.providers[0], name: 'Home Provider', connected: false }] : [],
    unified: {
      scope: 'user-device', agents: ['codex'], loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect: vi.fn(async () => true),
      remote: {
        catalogs: [running, other], selectedDeviceId: studioCatalog.deviceId, hostDeviceName: 'Home Mac',
        providerGroup: { bound: null, running: { deviceId: studioCatalog.deviceId, providerId: 'account' } },
      },
    },
  });
  await act(async () => test.view.onFilter('all'));
  const remoteRow = test.view.groups.flatMap((group: any) => group.rows)
    .find((row: any) => row.remoteDevice?.deviceId === otherDeviceId);
  expect(remoteRow).toBeDefined();
  expect(remoteRow?.sourceUnavailableReason).toBe(connected ? undefined : 'Studio Provider on Studio Mac is unavailable');
});
it('keeps the unavailable-source reason on a pending selection before the move applies', async () => {
  await mount(undefined, {
    providers: [{ ...studioCatalog.providers[0], name: 'Home Provider', connected: false }],
    unified: {
      scope: 'user-device', agents: ['codex'], loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect: vi.fn(async () => true),
      remote: {
        catalogs: [studioCatalog], selectedDeviceId: studioCatalog.deviceId, hostDeviceName: 'Home Mac',
        providerGroup: { bound: null, running: { deviceId: null, providerId: 'account' } },
      },
    },
  });
  const remoteRow = test.view.groups.find((group: any) => group.key === remoteId).rows[0];
  expect(remoteRow).toMatchObject({ selected: true, sourceUnavailableReason: 'Home Provider on Home Mac is unavailable' });
});
it('opens on the Agent\'s computer and marks the current model there',async()=>{
  await mountRemote('device-studio-mac');
  expect(test.view.filter).toBe(remoteId);
  expect(test.view.groups.map((g:any)=>g.key)).toEqual([remoteId]);
  expect(test.view.groups[0].rows[0].selected).toBe(true);
  await act(async()=>test.view.onFilter('all'));
  expect(test.view.groups.find((g:any)=>g.key==='recommended')?.rows.some((row:any)=>row.selected)??false).toBe(false);
});
it('keeps settings of another computer\'s rows out of this phone\'s preferences',async()=>{
  const {onSelect}=await mountRemote(null);
  await act(async()=>test.view.onOptions(test.view.groups[1].rows[0]));
  expect(test.view.options.favoritesDisabled).toBe(false);
  expect(test.view.options.canReset).toBe(false);
  await act(async()=>test.view.options.onChange({...test.view.options.row.config,effort:'high'}));
  expect(test.save).not.toHaveBeenCalled();
  expect(onSelect).not.toHaveBeenCalled();
  expect(test.view.options.row.config.effort).toBe('high');
  expect(test.view.options.canReset).toBe(true);
  await act(async()=>test.view.onBack());
  await act(async()=>test.view.onSelect(test.view.groups[1].rows[0]));
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({effort:'high'}),{deviceId:'device-studio-mac'});
});

it('remembers effort and Fast for another computer\'s model across reopen and restart', async () => {
  const first = await mountRemote(null);
  const remoteRow = () => test.view.groups.find((group: any) => group.key === remoteId).rows[0];
  await act(async () => test.view.onOptions(remoteRow()));
  await act(async () => test.view.options.onChange({ ...test.view.options.row.config, effort: 'high', fast: true }));
  expect(test.save).not.toHaveBeenCalled();
  expect(first.modelMemory.setEffort).not.toHaveBeenCalled();
  expect(first.modelMemory.setFast).not.toHaveBeenCalled();
  expect(remoteRow().config).toMatchObject({ effort: 'high', fast: true });

  await mountRemote(null, first.onSelect, studioCatalog, false);
  await mountRemote(null, first.onSelect, studioCatalog, true);
  expect(remoteRow().config).toMatchObject({ effort: 'high', fast: true });

  await mountRemote(null, first.onSelect, studioCatalog, false);
  await act(async () => {
    await flushRemoteAgentModelMemory();
    resetRemoteAgentModelMemory();
    await hydrateRemoteAgentModelMemory();
  });
  await mountRemote(null, first.onSelect, studioCatalog, true);
  expect(remoteRow().config).toMatchObject({ effort: 'high', fast: true });
  expect(remoteAgentModelMemoryFor('device-other').getEffort('codex', 'account', 'codex/model')).toBeUndefined();

  await mountRemote(null, first.onSelect, { ...studioCatalog, deviceId: 'device-other', name: 'Other' }, true);
  const otherRow = test.view.groups.flatMap((group: any) => group.rows).find((row: any) => row.remoteDevice);
  expect(otherRow.config).toMatchObject({ effort: 'medium', fast: false });

  await mountRemote(null, first.onSelect, studioCatalog, true);
  await act(async () => test.view.onOptions(remoteRow()));
  await act(async () => test.view.options.onReset());
  expect(test.view.options.row.config).toMatchObject({ effort: 'medium', fast: false });
  expect(test.view.options.canReset).toBe(false);
  await mountRemote(null, first.onSelect, studioCatalog, false);
  await mountRemote(null, first.onSelect, studioCatalog, true);
  expect(remoteRow().config).toMatchObject({ effort: 'medium', fast: false });

  const selected = await mountRemote('device-studio-mac', first.onSelect);
  const selectedRemote = test.view.groups.flatMap((group: any) => group.rows).find((row: any) => row.selected && row.remoteDevice);
  await act(async () => test.view.onOptions(selectedRemote));
  await act(async () => test.view.options.onChange({ ...test.view.options.row.config, effort: 'high', fast: true }));
  expect(first.onSelect).toHaveBeenCalledWith(expect.objectContaining({ effort: 'high', fast: true }), { deviceId: 'device-studio-mac' });
  expect(selected.modelMemory.setEffort).not.toHaveBeenCalled();
  await mountRemote(null, first.onSelect, studioCatalog, false);
  await mountRemote(null, first.onSelect, studioCatalog, true);
  expect(remoteRow().selected).toBe(false);
  expect(remoteRow().config).toMatchObject({ effort: 'high', fast: true });
});

const studioSource = 'agent-device-favorite:["device-studio-mac","account"]';
it('favorites another computer\'s model with its location and lists it beside local favorites',async()=>{
  const {onSelect,onClose}=await mountRemote(null);
  await act(async()=>test.view.onOptions(test.view.groups[1].rows[0]));
  expect(test.view.options.isFavorite).toBe(false);
  await act(async()=>test.view.options.onFavorite());
  expect(test.save).toHaveBeenCalledWith(expect.objectContaining({favorites:[
    {uid:expect.any(String),providerId:studioSource,modelId:'model',agent:'codex',effort:'medium',fast:false},
  ]}));
  expect(test.view.options.isFavorite).toBe(true);
  expect(test.view.options.notice).toBe('models.unified.favoriteSaved');
  await act(async()=>test.view.onBack());
  expect(test.view.groups.map((g:any)=>g.key)).toEqual(['favorites','recommended',remoteId]);
  const favorite=test.view.groups[0].rows[0];
  expect(favorite.remoteDevice).toEqual({deviceId:'device-studio-mac',name:'Studio Mac'});
  expect(favorite.subtitle).toContain('Studio Mac');
  expect(favorite.providerMark).toMatchObject({name:'Studio Provider'});
  expect(favorite.selected).toBe(false);
  await act(async()=>test.view.onSelect(favorite));
  expect(onSelect).toHaveBeenCalledWith({providerId:'account',modelId:'codex/model',agent:'codex',effort:'medium',fast:false},{deviceId:'device-studio-mac'});
  expect(onClose).toHaveBeenCalledOnce();
});
it('keeps a local favorite and another computer\'s favorite of the same model apart',async()=>{
  test.prefs.favorites=[{uid:'local',providerId:'account',modelId:'codex/model',agent:'codex',effort:'medium',fast:false}];
  await mountRemote(null);
  await act(async()=>test.view.onOptions(test.view.groups.find((g:any)=>g.key===remoteId).rows[0]));
  expect(test.view.options.isFavorite).toBe(false);
  await act(async()=>test.view.onBack());
  test.prefs.favorites=[{uid:'remote',providerId:studioSource,modelId:'codex/model',agent:'codex',effort:'medium',fast:false}];
  await mountRemote(null);
  await act(async()=>test.view.onOptions(test.view.groups.find((g:any)=>g.key==='recommended').rows[0]));
  expect(test.view.options.isFavorite).toBe(false);
});
it('removes and edits another computer\'s favorite without losing its location',async()=>{
  test.prefs.favorites=[{uid:'remote',providerId:studioSource,modelId:'codex/model',agent:'codex',effort:'medium',fast:false}];
  await mountRemote(null);
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  expect(test.view.options.isFavorite).toBe(true);
  await act(async()=>test.view.options.onEditFavorite());
  await act(async()=>test.view.options.onChange({...test.view.options.row.config,effort:'high'}));
  await act(async()=>test.view.options.onSaveEdit());
  expect(test.save).toHaveBeenLastCalledWith(expect.objectContaining({favorites:[
    {uid:'remote',providerId:studioSource,modelId:'model',agent:'codex',effort:'high',fast:false},
  ]}));
  expect(test.view.options.isFavorite).toBe(true);
  await act(async()=>test.view.options.onFavorite());
  expect(test.save).toHaveBeenLastCalledWith(expect.objectContaining({favorites:[]}));
});
it('adjusts parameters from another computer\'s favorite details without changing the copy',async()=>{
  test.prefs.favorites=[{uid:'remote',providerId:studioSource,modelId:'codex/model',agent:'codex',effort:'medium',fast:false}];
  const {onSelect}=await mountRemote(null);
  await act(async()=>test.view.onOptions(test.view.groups[0].rows[0]));
  expect(test.view.options.isFavorite).toBe(true);
  await act(async()=>test.view.options.onChange({...test.view.options.row.config,effort:'high'}));
  expect(test.view.options.row.config.effort).toBe('high');
  expect(test.view.options.isFavorite).toBe(false);
  expect(test.view.options.notice).toBe('models.unified.originalFavoriteKept');
  expect(test.view.options.canReset).toBe(true);
  expect(test.save).not.toHaveBeenCalled();
  expect(onSelect).not.toHaveBeenCalled();
  await act(async()=>test.view.options.onReset());
  expect(test.view.options.row.config.effort).toBe('medium');
  expect(test.view.options.isFavorite).toBe(true);
});
it('hides favorites of a computer that is only listed because the Agent was there and it went offline',async()=>{
  test.prefs.favorites=[{uid:'remote',providerId:studioSource,modelId:'codex/model',agent:'codex',effort:'medium',fast:false}];
  await mountRemote(null,undefined,{...studioCatalog,offline:true});
  expect(test.view.groups.some((g:any)=>g.key==='favorites')).toBe(false);
  expect(test.save).not.toHaveBeenCalled();
});
it('hides a favorite whose computer is not in the list without deleting it',async()=>{
  test.prefs.favorites=[{uid:'away',providerId:'agent-device-favorite:["device-offline","account"]',modelId:'codex/model',agent:'codex',effort:'medium',fast:false}];
  await mountRemote(null);
  expect(test.view.groups.map((g:any)=>g.key)).toEqual(['recommended',remoteId]);
  expect(test.save).not.toHaveBeenCalled();
});
it('does not offer favorites for a shared provider whose host did not send an identity',async()=>{
  const onSelect=vi.fn(async()=>true);
  await act(async()=>root.render(createElement(UnifiedModelPickerSheet,{
    visible:true,onClose:vi.fn(),providers:[{id:'account',name:'Provider',models:{},connected:true}],agentKind:'codex',capabilities:{hasFastMode:true},
    activeModelId:'codex/model',selectedProviderId:'account',selectedEffort:'medium',selectedFastMode:false,
    existingSessionRoute:true,modelMemory:{getEffort:()=>undefined,getFast:()=>undefined,setEffort:vi.fn(),setFast:vi.fn(),clearEffort:vi.fn(),clearFast:vi.fn()},
    unified:{scope:'user-device',agents:['codex','claude-code'],loadCapabilities:async()=>({hasFastMode:true}),onSelect,
      remote:{catalogs:[{...studioCatalog,deviceId:'share:abc',name:'Shared'}],selectedDeviceId:null}},
  } as any)));
  await act(async()=>test.view.onFilter('all'));
  expect(test.view.rowQuick.favorite.savedOf(test.view.groups[1].rows[0])).toBeNull();
  await act(async()=>test.view.onOptions(test.view.groups[1].rows[0]));
  expect(test.view.options.favoritesDisabled).toBe(true);
});
const shareFavoriteSource = {
  shareId:'abc', memberId:'member-1', providerId:'account', owner:{ region:'global' as const },
};
const shareFavoriteKey = providerShareFavoriteSource(shareFavoriteSource);
async function mountShare(favoriteSource: ProviderShareFavoriteSource | undefined = shareFavoriteSource, extra: Record<string, unknown> = {}) {
  const onSelect=vi.fn(async()=>true);
  await act(async()=>root.render(createElement(UnifiedModelPickerSheet,{
    visible:true,onClose:vi.fn(),providers:[{id:'account',name:'Provider',models:{},connected:true}],agentKind:'codex',capabilities:{hasFastMode:true},
    activeModelId:'codex/model',selectedProviderId:'account',selectedEffort:'medium',selectedFastMode:false,
    existingSessionRoute:true,modelMemory:{getEffort:()=>undefined,getFast:()=>undefined,setEffort:vi.fn(),setFast:vi.fn(),clearEffort:vi.fn(),clearFast:vi.fn()},
    unified:{scope:'user-device',agents:['codex','claude-code'],loadCapabilities:async()=>({hasFastMode:true}),onSelect,
      remote:{catalogs:[{...studioCatalog,deviceId:'share:abc',name:'Shared',...(favoriteSource?{favoriteSource}:{}),...extra}],selectedDeviceId:null}},
  } as any)));
  if (test.view?.filter && test.view.filter !== 'all') {
    await act(async()=>test.view.onFilter('all'));
  }
  return {onSelect};
}
it('favorites and removes a shared provider model with the desktop share and member key',async()=>{
  const {onSelect}=await mountShare();
  await act(async()=>test.view.onOptions(test.view.groups[1].rows[0]));
  expect(test.view.options.favoritesDisabled).toBe(false);
  expect(test.view.options.isFavorite).toBe(false);
  await act(async()=>test.view.options.onFavorite());
  expect(test.save).toHaveBeenLastCalledWith(expect.objectContaining({favorites:[
    {uid:expect.any(String),providerId:shareFavoriteKey,modelId:'model',agent:'codex',effort:'medium',fast:false},
  ]}));
  expect(test.view.options.isFavorite).toBe(true);
  await act(async()=>test.view.onBack());
  const favorite=test.view.groups.find((group:any)=>group.key==='favorites').rows[0];
  expect(favorite.remoteDevice).toEqual({deviceId:'share:abc',name:'Shared'});
  await act(async()=>test.view.onSelect(favorite));
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({providerId:'account',modelId:'codex/model'}),{deviceId:'share:abc'});
  await mountShare();
  await act(async()=>test.view.onOptions(test.view.groups.find((group:any)=>group.key==='favorites').rows[0]));
  await act(async()=>test.view.options.onFavorite());
  expect(test.save).toHaveBeenLastCalledWith(expect.objectContaining({favorites:[]}));
});
it('does not treat another membership or an offline share as the saved favorite',async()=>{
  test.prefs.favorites=[{uid:'share',providerId:shareFavoriteKey,modelId:'model',agent:'codex',effort:'medium',fast:false}];
  await mountShare({...shareFavoriteSource, memberId:'someone-else'});
  expect(test.view.groups.some((group:any)=>group.key==='favorites')).toBe(false);
  await act(async()=>test.view.onOptions(test.view.groups[1].rows[0]));
  expect(test.view.options.isFavorite).toBe(false);
  expect(test.save).not.toHaveBeenCalled();
  await mountShare(shareFavoriteSource,{offline:true});
  expect(test.view.groups.some((group:any)=>group.key==='favorites')).toBe(false);
  expect(test.prefs.favorites).toHaveLength(1);
});
it('does not offer a star when the share key cannot round-trip on the favorites channel',async()=>{
  const favoriteSource={
    shareId:'s'.repeat(240), memberId:'m'.repeat(240), providerId:'account', owner:{region:'global' as const},
  };
  expect(providerShareFavoriteWireKey(favoriteSource)).toBeNull();
  await mountShare(favoriteSource);
  await act(async()=>test.view.onOptions(test.view.groups[1].rows[0]));
  expect(test.view.options.favoritesDisabled).toBe(true);
  expect(test.save).not.toHaveBeenCalled();
});

const groupProvider = (id:string,name:string,extra:Record<string,unknown>={}) =>
  ({id,name,models:{},connected:true,remoteInvocationEnabled:true,...extra});
const groupSummary = (owner:string,members:{agentDeviceId:string,providerId:string}[]) => ({group:{strategy:'least',autoSwitch:true,members:[
  {key:'local',kind:'local',agentDeviceId:null,providerId:owner,paused:false},
  ...members.map(m=>({key:`device:${m.agentDeviceId}:${m.providerId}`,kind:'device',...m,paused:false})),
]}});
const miniCatalog = {deviceId:'mini',name:'Mac Mini',status:'ready',
  providers:[groupProvider('anthropic','Anthropic',groupSummary('anthropic',[{agentDeviceId:'vm',providerId:'anthropic-9z'}]))]};
const vmCatalog = {deviceId:'vm',name:'grok-bot-vm',status:'ready',
  providers:[groupProvider('anthropic-9z','Anthropic'),groupProvider('fp','FP')]};
const miniGroupId = 'remote:["mini","anthropic"]';
const vmMemberId = 'remote:["vm","anthropic-9z"]';
async function mountGroup(options:{bound?:{deviceId:string|null,providerId:string}|null,host?:any[],catalogs?:any[]},onSelect=vi.fn(async()=>true)) {
  test.entriesFor = providers => providers.map((provider:any)=>({...test.entries[0],providerId:provider.id}));
  test.activeSource = input => input.providers.some((provider:any)=>provider.id===input.selectedProviderId) ? input.selectedProviderId : null;
  await act(async()=>root.render(createElement(UnifiedModelPickerSheet,{
    visible:true,onClose:vi.fn(),providers:options.host??[{id:'account',name:'Provider',models:{},connected:true}],agentKind:'codex',capabilities:{hasFastMode:true},
    activeModelId:'codex/model',selectedProviderId:'anthropic-9z',selectedEffort:'medium',selectedFastMode:false,
    existingSessionRoute:true,modelMemory:{getEffort:()=>undefined,getFast:()=>undefined,setEffort:vi.fn(),setFast:vi.fn(),clearEffort:vi.fn(),clearFast:vi.fn()},
    unified:{scope:'user-device',agents:['codex','claude-code'],loadCapabilities:async()=>({hasFastMode:true}),onSelect,
      remote:{catalogs:options.catalogs??[miniCatalog,vmCatalog],selectedDeviceId:'vm',hostDeviceId:'host',
        providerGroup:{bound:options.bound??null,running:{deviceId:'vm',providerId:'anthropic-9z'}}}},
  } as any)));
  return {onSelect};
}
it('folds a group member into the group entry and opens there without marking it as in use',async()=>{
  const {onSelect}=await mountGroup({bound:null});
  expect(test.view.filters.map((f:any)=>f.id)).not.toContain(vmMemberId);
  expect(test.view.filters.map((f:any)=>f.id)).toContain('remote:["vm","fp"]');
  expect(test.view.filters.find((f:any)=>f.id===miniGroupId).remote.providerLabel).toBe('models.unified.providerGroup');
  expect(test.view.filter).toBe(miniGroupId);
  expect(test.view.groups.map((g:any)=>g.key)).toEqual([miniGroupId]);
  expect(test.view.groups[0].title).toBe('models.unified.remoteProviderGroup');
  expect(test.view.groups[0].rows[0].selected).toBe(false);
  await act(async()=>test.view.onSelect(test.view.groups[0].rows[0]));
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({providerId:'anthropic'}),{deviceId:'mini'});
});
it('keeps a task that belongs to the group on the computer it runs on',async()=>{
  const {onSelect}=await mountGroup({bound:{deviceId:'mini',providerId:'anthropic'}});
  expect(test.view.filter).toBe(miniGroupId);
  expect(test.view.groups[0].rows[0].selected).toBe(true);
  await act(async()=>test.view.onSelect(test.view.groups[0].rows[0]));
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({providerId:'anthropic-9z',modelId:'codex/model'}),{deviceId:'vm'});
});
it('shows the group entry of the controlled computer itself and stays put inside it',async()=>{
  const host=[groupProvider('account','Provider',groupSummary('account',[{agentDeviceId:'vm',providerId:'anthropic-9z'}]))];
  const {onSelect}=await mountGroup({bound:{deviceId:null,providerId:'account'},host,catalogs:[vmCatalog]});
  expect(test.view.filters.map((f:any)=>f.id)).not.toContain(vmMemberId);
  expect(test.view.filter).toBe('account');
  const group=test.view.groups.find((g:any)=>g.key==='account');
  expect(group.title).toBe('models.unified.providerGroup');
  expect(group.rows[0].selected).toBe(true);
  await act(async()=>test.view.onSelect(group.rows[0]));
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({providerId:'anthropic-9z'}),{deviceId:'vm'});
});
it('lists the member again when the group owner is not in the list',async()=>{
  await mountGroup({bound:{deviceId:'mini',providerId:'anthropic'},catalogs:[vmCatalog]});
  expect(test.view.filter).toBe(vmMemberId);
  expect(test.view.groups[0].rows[0].selected).toBe(true);
});

it('selects remote Pi using its catalog when the controlled host has no Pi binary', async () => {
  test.entries = [{ providerId: 'account', modelId: 'pi-model', displayName: 'Pi Model',
    candidates: ['pi'], recommended: 'pi', nativeAgent: 'pi',
    capabilities: { pi: { wireModelId: 'pi-model', efforts: ['high'], defaultEffort: 'high', supportsFastMode: true } } }];
  const onSelect = vi.fn(async () => true);
  await mount(onSelect, { agentKind: 'pi', capabilities: null, activeModelId: 'pi-model',
    selectedFastMode: true, unified: { scope: 'no-local-pi', agents: ['pi'],
      loadCapabilities: async () => { throw new Error('Pi not installed'); }, onSelect,
      remote: { catalogs: [studioCatalog], selectedDeviceId: studioCatalog.deviceId } } });
  await act(async () => test.view.onFilter('all'));
  const local = test.view.groups.find((g:any) => g.key === 'recommended').rows[0];
  expect(local.disabled).toBe(true);
  const remote = test.view.groups.find((g:any) => g.key === remoteId).rows[0];
  expect(remote.disabled).toBe(false);
  expect(remote.config).toMatchObject({ agent: 'pi', fast: true });
  await act(async () => test.view.onOptions(remote));
  expect(test.view.options.fastCapable).toBe(true);
  await act(async () => test.view.onSelect(remote));
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ agent: 'pi', modelId: 'pi-model', fast: true }),
    { deviceId: studioCatalog.deviceId });
});

function gatewayEntries() {
  return ['chatgpt/foo', 'foo'].map(id => ({ ...test.entries[0], modelId: id,
    displayName: id, enginePreferenceId: JSON.stringify(['magpie-route', id]),
    legacyEnginePreferenceId: undefined,
    capabilities: { codex: { ...test.entries[0].capabilities.codex, wireModelId: id } },
    candidates: ['codex'], recommended: 'codex', nativeAgent: 'codex' }));
}
it.each([false, true])('restores Desktop gateway favorites and selects the exact wire route (remote=%s)', async remote => {
  test.entries = gatewayEntries();
  const providerId = remote ? studioSource : 'account';
  const modelId = test.entries[0].enginePreferenceId;
  test.prefs.favorites = [{ uid: 'gateway', providerId, modelId, agent: 'codex', effort: 'medium', fast: false }];
  const { onSelect } = remote ? await mountRemote(null) : await mount();
  const favorite = test.view.groups.find((group:any) => group.key === 'favorites')?.rows[0];
  expect(favorite?.entry.modelId).toBe('chatgpt/foo');
  await act(async () => test.view.onSelect(favorite));
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'chatgpt/foo' }),
    { deviceId: remote ? studioCatalog.deviceId : null });
});
it.each([false, true])('keeps ambiguous legacy gateway favorites stored without restoring or starring a different route (remote=%s)', async remote => {
  test.entries = gatewayEntries();
  const original = { uid: 'legacy', providerId: remote ? studioSource : 'account', modelId: 'foo', agent: 'codex', effort: 'medium', fast: false };
  test.prefs.favorites = [original];
  if (remote) await mountRemote(null); else await mount();
  expect(test.view.groups.some((group:any) => group.key === 'favorites')).toBe(false);
  const bare = test.view.groups.flatMap((group:any) => group.rows).find((row:any) => row.entry.modelId === 'foo' && !!row.remoteDevice === remote);
  await act(async () => test.view.onOptions(bare));
  expect(test.view.options.isFavorite).toBe(false);
  expect(test.prefs.favorites).toEqual([original]);
});
it('saves and edits a Mobile gateway shortcut without downgrading its exact stored identity', async () => {
  test.entries = gatewayEntries();
  await mount();
  const bare = test.view.groups.flatMap((group:any) => group.rows).find((row:any) => row.entry.modelId === 'foo');
  await act(async () => test.view.onOptions(bare));
  await act(async () => test.view.options.onFavorite());
  expect(test.prefs.favorites[0].modelId).toBe('["magpie-route","foo"]');
  const copy = JSON.parse(JSON.stringify(test.prefs.favorites[0]));
  expect(resolveStoredModelEntry(test.entries, copy.providerId, copy.modelId)?.modelId).toBe('foo');
  expect(test.view.options.isFavorite).toBe(true);
  const favorite = test.view.groups.find((group:any) => group.key === 'favorites').rows[0];
  await act(async () => test.view.onOptions(favorite));
  await act(async () => test.view.options.onEditFavorite());
  await act(async () => test.view.options.onChange({ ...test.view.options.row.config, effort: 'high' }));
  await act(async () => test.view.options.onSaveEdit());
  expect(test.prefs.favorites[0]).toMatchObject({ modelId: '["magpie-route","foo"]', effort: 'high' });
});

it('keeps a reset warning when another account makes the pool average unknown', async()=>{
  test.quotas={account:{accountIdentity:null,source:'claude',raw:null,members:[
    {accountIdentity:'unknown@example.test',source:'claude',raw:null},
    {accountIdentity:'soon@example.test',source:'claude',raw:null,remaining:80,resetsAt:21600},
  ]}};
  await mount();
  const quota=test.view.groups[0].quota;
  expect(quota.remaining).toBeUndefined();
  expect(quota.summary).toBe('models.unified.quotaUpdating');
  expect(quota.resetDescription).toBe('models.unified.quotaResetIn · session.menu.usage.remaining');
  expect(quota.reset).toEqual({remaining:80,time:'6h',level:'crit'});
  expect(quota.resetSoon).toBe(true);
  expect(quota.label).toContain('soon@example.test');
  expect(quota.label).toContain('models.unified.quotaResetSoon');
  expect(test.view.groups[0].rows[0].quotaLabel).toBeNull();
});

it.each([
  {weeklyResetsAt:6*86400,soon:false},
  {weeklyResetsAt:3*3600,soon:true},
])('judges a throttled account on its weekly reset at $weeklyResetsAt, not on the 5h countdown', async({weeklyResetsAt,soon})=>{
  test.quotas={account:{accountIdentity:null,source:'claude',raw:null,members:[
    {accountIdentity:'throttled@example.test',source:'claude',raw:null,remaining:30,resetsAt:3600,windowMinutes:300,cycleRemaining:60,cycleResetsAt:weeklyResetsAt,shortThrottled:true},
    {accountIdentity:'steady@example.test',source:'claude',raw:null,remaining:50,resetsAt:5*86400},
  ]}};
  await mount();
  const quota=test.view.groups[0].quota;
  expect(quota.resetSoon).toBe(soon);
  expect(quota.reset).toEqual(soon?{remaining:30,time:'3h',level:'crit'}:undefined);
  expect(quota.label.includes('models.unified.quotaResetSoon')).toBe(soon);
});

it.each([
  { state: 'another member can run', secondShortUsed: 40, shortHours: 2, cycleDays: 4, remaining: 90, countdown: / · 4models\.unified\.timeUnit\.day$/ },
  { state: 'every member is short-window blocked', secondShortUsed: 100, shortHours: 2, cycleDays: 4, remaining: 0, countdown: / · 2models\.unified\.timeUnit\.hour$/ },
  { state: 'the cycle reset is unknown', secondShortUsed: 40, shortHours: 2, cycleDays: null, remaining: 90, countdown: null },
  { state: 'the short reset is unknown while blocked', secondShortUsed: 100, shortHours: null, cycleDays: 4, remaining: 0, countdown: null },
])('pairs account quota and countdown when $state', async ({ secondShortUsed, shortHours, cycleDays, remaining, countdown }) => {
  const account = (id: string, shortUsed: number, cycleUsed: number, hours: number | null, days: number | null) => {
    const raw = {
      fiveHour: { utilization: shortUsed, resetsAt: hours === null ? null : hours * 3600 },
      sevenDay: { utilization: cycleUsed, resetsAt: days === null ? null : days * 86400 },
    };
    return { id, accountIdentity: `${id}@example.test`, source: 'claude', raw,
      usage: { claude: raw }, ...mobileWeeklyQuota('claude', raw, test.now) };
  };
  test.quotas = { account: { accountIdentity: null, source: 'claude', raw: null, members: [
    account('first', 100, 10, shortHours, cycleDays), account('second', secondShortUsed, 30, 3, 5),
  ] } };
  await mount();
  const member = test.view.groups[0].quota.members[0];
  expect(member.remaining).toBe(remaining);
  if (countdown) expect(member.label).toMatch(countdown);
  else expect(member.label).not.toContain('models.unified.timeUnit.');
});

it('only counts the spendable remainder of the retained verified login in the picker pie', async () => {
  const soon = { source: 'claude', raw: null, remaining: 80, resetsAt: 3 * 3600 };
  test.quotas = { account: { accountIdentity: null, source: 'claude', raw: null, members: [
    { ...soon, id: 'first', accountKey: 'verified-a' },
    { ...soon, id: 'duplicate', accountKey: 'verified-a' },
    { ...soon, id: 'blocked', accountKey: 'verified-b', remaining: 0, resetsAt: 3600,
      cycleRemaining: 80, cycleResetsAt: 3 * 3600, shortThrottled: true },
  ] } };
  await mount();
  const quota = test.view.groups[0].quota;
  expect(quota.mixed.expiringLeft).toBe(40);
  expect(quota.members.map((member: { label: string }) => member.label.includes('models.unified.quotaResetSoon')))
    .toEqual([true, false, false]);
});

it('folds own duplicate subscriptions but keeps different workspaces and third-party shares', async () => {
  const base = { id: 'account', name: 'Primary', connected: true, agents: ['codex'], models: { codex: [{ id: 'model', name: 'Model' }] }, subscriptionAccountKeys: ['verified-a'] };
  const duplicate = { ...base, id: 'second', name: 'Duplicate' };
  const other = { ...base, id: 'different', name: 'Other workspace', subscriptionAccountKeys: ['verified-b'] };
  const entry = test.entries[0];
  test.entriesFor = providers => providers.map(provider => ({ ...entry, providerId: provider.id }));
  test.activeSource = input => input.selectedProviderId;
  await mount(undefined, { providers: [base, duplicate, other], existingSessionRoute: false,
    unified: { scope: 'user-device', agents: ['codex'], loadCapabilities: async () => ({ hasFastMode: true }), onSelect: vi.fn(),
      remote: { hostDeviceId: 'host', selectedDeviceId: null, catalogs: [
        { deviceId: 'peer', name: 'Other computer', status: 'ready', providers: [{ ...duplicate, remoteInvocationEnabled: true }] },
        { deviceId: 'share:friend', name: 'Friend', status: 'ready', providers: [{ ...duplicate, remoteInvocationEnabled: true }] },
      ] } } });
  expect(test.view.filters.map((filter: any) => filter.id)).toContain('account');
  expect(test.view.filters.map((filter: any) => filter.id)).toContain('different');
  expect(test.view.filters.map((filter: any) => filter.id)).not.toContain('second');
  expect(test.view.filters.some((filter: any) => filter.remote?.deviceId === 'peer')).toBe(false);
  expect(test.view.filters.some((filter: any) => filter.remote?.deviceId === 'share:friend')).toBe(true);
});

it('keeps a listed share in the Source page while it has no models, and explains when the sharer is offline', async () => {
  const shareFilter = 'remote:["share:friend","xd"]';
  const catalog = (offline: boolean) => ({
    deviceId: 'share:friend', name: offline ? 'Friend · Offline' : 'Friend', status: 'ready',
    shareSource: { providerId: 'xd', providerLabel: 'Cindy AI', offline },
    providers: [{ id: 'xd', name: 'Cindy AI', models: {}, connected: false, remoteInvocationEnabled: true }],
  });
  test.entriesFor = providers => providers.some((provider: any) => provider.id === 'xd') ? [] : test.entries;

  await mountRemote(null, vi.fn(async () => true), catalog(true));
  expect(test.view.filters.find((filter: any) => filter.id === shareFilter)?.remote)
    .toMatchObject({ deviceId: 'share:friend', deviceName: 'Friend · Offline' });
  await act(async () => test.view.onFilter(shareFilter));
  expect(test.view.groups).toHaveLength(0);
  expect(test.view.emptyHint).toBe('providerShare.picker.offlineNote');

  await mountRemote(null, vi.fn(async () => true), catalog(false));
  expect(test.view.filters.some((filter: any) => filter.id === shareFilter)).toBe(true);
  await act(async () => test.view.onFilter(shareFilter));
  expect(test.view.emptyHint).toBe('models.picker.noResults');
});

it.each([
  { models: ['claude-sonnet-4-6', 'gpt-5.5', 'gemini-3-pro'], brands: ['anthropic', 'openai', 'google'] },
  { models: ['gpt-5.5', 'gemini-3-pro'], brands: ['anthropic', 'openai', 'google'] },
  { models: ['gpt-5.5', 'gemini-3-pro', 'llama-3'], brands: ['anthropic', 'openai', 'google', 'meta'] },
])('keeps a resolved host-routed plugin favorite under its provider and matching brand with $models', async ({ models, brands }) => {
  const providerId = 'byok-fixture';
  const routeProviderId = 'acp-plugin:mock-engine:droid@byok-fixture';
  const modelId = 'claude-sonnet-4-6';
  const engines = boundByokPickerEngines('computer', { version: 1, routes: [{
    providerId, routeProviderId, modelId, modelName: 'Sonnet', engineName: 'Droid',
    efforts: ['low', 'high'], defaultEffort: 'high', permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    defaultPermissionMode: 'ask', pluginOwnLogin: true,
  }] });
  const selectPlugin = vi.fn(async () => true);
  test.prefs.favorites = [{ uid: 'saved', providerId: routeProviderId, modelId, agent: 'claude-code', effort: 'low', fast: false }];
  const entry = test.entries[0];
  test.entries = [entry, ...models.map(id => ({
    ...entry, providerId, modelId: id, displayName: id,
    capabilities: { ...entry.capabilities, codex: { ...entry.capabilities.codex, wireModelId: id } },
  }))];
  await mount(undefined, {
    providers: ['account', providerId].map(id => ({ id, name: id, models: {}, connected: true })),
    unified: {
      scope: 'user-device', agents: ['codex'], loadCapabilities: async () => ({}), onSelect: vi.fn(),
      pluginEngines: { engines, active: null, onSelect: selectPlugin },
    },
  });
  const favorites = () => test.view.groups.find((group: any) => group.key === 'favorites')?.items;
  expect(favorites()).toHaveLength(1);
  await act(async () => test.view.onFilter('account'));
  expect(favorites()).toBeUndefined();
  await act(async () => test.view.onFilter(providerId));
  expect(favorites()).toHaveLength(1);
  expect(test.view.subTabs?.tabs.map((tab: any) => tab.key)).toEqual(['all', ...brands]);
  await act(async () => test.view.subTabs.onSelect('openai'));
  expect(favorites()).toBeUndefined();
  await act(async () => test.view.subTabs.onSelect('anthropic'));
  expect(favorites()).toHaveLength(1);
  await act(async () => test.view.pluginEngines.onSelect(favorites()[0].row));
  expect(selectPlugin).toHaveBeenCalledExactlyOnceWith({ providerId: routeProviderId, modelId, effort: 'low' });
});

it('favorites, edits, selects, and removes plugin engine models in UnifiedModelPickerSheet', async () => {
  const selectPlugin = vi.fn(async () => true);
  const pluginEngine = {
    key: 'dsh-plugin:dsh',
    providerId: 'acp-plugin:dsh-plugin:dsh',
    name: 'DeepSeek Harness',
    availability: { state: 'available' as const },
    models: [
      { id: 'pro', displayName: 'Pro', efforts: ['low', 'high', 'max'] as ('low' | 'high' | 'max')[], defaultEffort: 'high' as const },
    ],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    defaultPermissionMode: 'ask',
  };
  const { onClose } = await mount(undefined, {
    unified: {
      scope: 'user-device',
      agents: ['codex', 'claude-code'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect: vi.fn(async () => true),
      pluginEngines: { engines: [pluginEngine], active: null, onSelect: selectPlugin },
    },
  });

  const pluginRow = test.view.pluginEngines.groups[0].rows[0];
  await act(async () => test.view.pluginEngines.onOptions(pluginRow));
  expect(test.view.pluginEngineOptions.isFavorite).toBe(false);
  await act(async () => test.view.pluginEngineOptions.onChangeEffort('max'));
  await act(async () => test.view.pluginEngineOptions.onFavorite());
  expect(test.prefs.favorites).toEqual([
    expect.objectContaining({
      providerId: pluginEngine.providerId,
      modelId: 'pro',
      agent: 'claude-code',
      effort: 'max',
      fast: false,
    }),
  ]);
  expect(test.view.pluginEngineOptions.isFavorite).toBe(true);

  await act(async () => test.view.onBack());
  await act(async () => test.view.subTabs.onSelect('favorites'));
  const favGroup = test.view.groups.find((g: any) => g.key === 'favorites');
  expect(favGroup.items).toHaveLength(1);
  expect(favGroup.items[0]).toMatchObject({
    kind: 'pluginEngine',
    row: expect.objectContaining({ providerId: pluginEngine.providerId, modelId: 'pro', effort: 'max' }),
  });

  await act(async () => test.view.pluginEngines.onOptions(favGroup.items[0].row));
  await act(async () => test.view.pluginEngineOptions.onEditFavorite());
  await act(async () => test.view.pluginEngineOptions.onChangeEffort('low'));
  await act(async () => test.view.pluginEngineOptions.onSaveEdit());
  expect(test.prefs.favorites[0]).toMatchObject({ providerId: pluginEngine.providerId, modelId: 'pro', effort: 'low' });

  await act(async () => test.view.onBack());
  const updatedFavRow = test.view.groups.find((g: any) => g.key === 'favorites').items[0].row;
  await act(async () => test.view.pluginEngines.onSelect(updatedFavRow));
  expect(selectPlugin).toHaveBeenCalledWith({
    providerId: pluginEngine.providerId,
    modelId: 'pro',
    effort: 'low',
  });
  expect(onClose).toHaveBeenCalledOnce();
});

it('retains adjusted effort for unselected plugin engine rows after returning to list and applies live favorite edits', async () => {
  const selectPlugin = vi.fn(async () => true);
  const pluginEngine = {
    key: 'dsh-plugin:dsh',
    providerId: 'acp-plugin:dsh-plugin:dsh',
    name: 'DeepSeek Harness',
    availability: { state: 'available' as const },
    models: [
      { id: 'pro', displayName: 'Pro', efforts: ['low', 'high', 'max'] as ('low' | 'high' | 'max')[], defaultEffort: 'high' as const },
    ],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    defaultPermissionMode: 'ask',
  };
  await mount(undefined, {
    unified: {
      scope: 'user-device',
      agents: ['codex', 'claude-code'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect: vi.fn(async () => true),
      pluginEngines: { engines: [pluginEngine], active: null, onSelect: selectPlugin },
    },
  });

  const initialRow = test.view.pluginEngines.groups[0].rows[0];
  expect(initialRow.effort).toBe('high');
  await act(async () => test.view.pluginEngines.onOptions(initialRow));
  await act(async () => test.view.pluginEngineOptions.onChangeEffort('max'));
  expect(test.view.pluginEngineOptions.notice).toBe('models.unified.parametersSaved');
  await act(async () => test.view.onBack());

  const updatedRow = test.view.pluginEngines.groups[0].rows[0];
  expect(updatedRow.effort).toBe('max');
  await act(async () => test.view.pluginEngines.onOptions(updatedRow));
  expect(test.view.pluginEngineOptions.effort).toBe('max');
  await act(async () => test.view.onBack());

  await act(async () => test.view.pluginEngines.onSelect(test.view.pluginEngines.groups[0].rows[0]));
  expect(selectPlugin).toHaveBeenCalledWith({
    providerId: pluginEngine.providerId,
    modelId: 'pro',
    effort: 'max',
  });

  selectPlugin.mockClear();
  test.prefs.favorites = [
    { uid: 'fav-live', providerId: pluginEngine.providerId, modelId: 'pro', agent: 'claude-code', effort: 'max', fast: false },
  ];
  await mount(undefined, {
    unified: {
      scope: 'user-device',
      agents: ['codex', 'claude-code'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect: vi.fn(async () => true),
      pluginEngines: {
        engines: [pluginEngine],
        active: { providerId: pluginEngine.providerId, modelId: 'pro', effort: 'max' },
        onSelect: selectPlugin,
      },
    },
  });
  const favRow = test.view.groups.find((g: any) => g.key === 'favorites').items[0].row;
  await act(async () => test.view.pluginEngines.onOptions(favRow));
  await act(async () => test.view.pluginEngineOptions.onChangeEffort('low'));
  expect(selectPlugin).toHaveBeenCalledWith({
    providerId: pluginEngine.providerId,
    modelId: 'pro',
    effort: 'low',
  });
  expect(test.view.pluginEngineOptions.notice).toBe('models.unified.originalFavoriteKept');
  expect(test.prefs.favorites[0].effort).toBe('max');
});

it('lists local and remote plugin engines in Sources, supports shared plugin engine favorites, and uses onConfigure without closing', async () => {
  const onSelectPlugin = vi.fn(async () => true);
  const onConfigurePlugin = vi.fn(async () => true);
  const localEngine = {
    key: 'dsh:dsh',
    providerId: 'acp-plugin:dsh:dsh',
    ghostId: 'dsh',
    harnessId: 'dsh',
    name: 'DeepSeek Harness',
    availability: { state: 'available' as const },
    models: [{ id: 'deepseek-v4', displayName: 'DeepSeek V4', efforts: ['low', 'high'] as ('low' | 'high')[], defaultEffort: 'high' as const }],
    permissionModes: [{ id: 'default', displayName: 'Default' }],
    defaultPermissionMode: 'default',
  };
  const sharedEngine = {
    ...localEngine,
    deviceId: 'share:plugin-1',
    deviceName: 'Alice Share',
    favoriteSource: { shareId: 'plugin-1', memberId: 'alice', providerId: 'acp-plugin:dsh:dsh', owner: { region: 'global' as const } },
  };
  const { onClose } = await mount(undefined, {
    unified: {
      scope: 'user-device',
      agents: ['codex'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect: vi.fn(async () => true),
      pluginEngines: {
        engines: [localEngine, sharedEngine],
        active: { providerId: 'acp-plugin:dsh:dsh', deviceId: 'share:plugin-1', modelId: 'deepseek-v4', effort: 'high' },
        onSelect: onSelectPlugin,
        onConfigure: onConfigurePlugin,
      },
    },
  });

  const pluginFilters = test.view.filters.filter((f: any) => f.pluginEngineMark);
  expect(pluginFilters).toHaveLength(2);
  expect(pluginFilters[1].remote).toMatchObject({ deviceId: 'share:plugin-1', deviceName: 'Alice Share' });

  await act(async () => test.view.onFilter(pluginFilters[1].id));
  expect(test.view.groups).toEqual([]);
  expect(test.view.pluginEngines.groups).toHaveLength(1);
  expect(test.view.pluginEngines.groups[0].deviceId).toBe('share:plugin-1');
  expect(test.view.pluginEngines.groups[0].rows[0].remoteDevice).toEqual({ deviceId: 'share:plugin-1', name: 'Alice Share' });

  const sharedRow = test.view.pluginEngines.groups[0].rows[0];
  await act(async () => test.view.pluginEngines.onOptions(sharedRow));
  await act(async () => test.view.pluginEngineOptions.onFavorite());
  expect(test.prefs.favorites).toEqual([expect.objectContaining({
    agent: 'claude-code',
    providerId: 'provider-share-favorite:["plugin-1","alice","acp-plugin:dsh:dsh","global"]',
    modelId: 'deepseek-v4',
    effort: 'high',
    fast: false,
  })]);
  await act(async () => test.view.onFilter('all'));
  const favGroup = test.view.groups.find((g: any) => g.key === 'favorites');
  expect(favGroup.items).toEqual([expect.objectContaining({
    kind: 'pluginEngine',
    row: expect.objectContaining({
      providerId: 'acp-plugin:dsh:dsh',
      deviceId: 'share:plugin-1',
      modelId: 'deepseek-v4',
      effort: 'high',
    }),
  })]);

  await act(async () => test.view.pluginEngineOptions.onChangeEffort('low'));
  expect(onConfigurePlugin).toHaveBeenCalledWith({
    providerId: 'acp-plugin:dsh:dsh',
    deviceId: 'share:plugin-1',
    modelId: 'deepseek-v4',
    effort: 'low',
  });
  expect(onSelectPlugin).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

it('calls pluginEngines.onOpen once per open even when re-rendered with a fresh callback reference', async () => {
  const firstOpen = vi.fn();
  const secondOpen = vi.fn();
  const engine = {
    key: 'dsh:dsh',
    providerId: 'acp-plugin:dsh:dsh',
    name: 'DeepSeek Harness',
    availability: { state: 'available' as const },
    models: [{ id: 'deepseek-v4', displayName: 'DeepSeek V4', efforts: [] }],
    permissionModes: [{ id: 'default', displayName: 'Default' }],
    defaultPermissionMode: 'default',
  };
  await mount(undefined, {
    unified: {
      scope: 'user-device',
      agents: ['codex'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect: vi.fn(async () => true),
      pluginEngines: { engines: [engine], active: null, onSelect: vi.fn(async () => true), onOpen: firstOpen },
    },
  });
  expect(firstOpen).toHaveBeenCalledTimes(1);

  await mount(undefined, {
    unified: {
      scope: 'user-device',
      agents: ['codex'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect: vi.fn(async () => true),
      pluginEngines: { engines: [engine], active: null, onSelect: vi.fn(async () => true), onOpen: secondOpen },
    },
  });
  expect(firstOpen).toHaveBeenCalledTimes(1);
  expect(secondOpen).not.toHaveBeenCalled();
});

it('aligns plugin engine group header, Sources quota bar/label, model rows, and favorite rows with built-in providers', async () => {
  const now = 1_700_000_000_000;
  test.now = now;
  const agy = {
    key: 'antigravity:agy',
    providerId: 'acp-plugin:antigravity:agy',
    name: 'Antigravity',
    reportsUsage: true,
    availability: { state: 'available' as const },
    models: [
      { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high' as const, 'max' as const], defaultEffort: 'high' as const },
      { id: 'claude-opus-4-7', displayName: 'Claude Opus 4.7', efforts: ['high' as const], defaultEffort: 'high' as const },
    ],
    permissionModes: [{ id: 'default', displayName: 'Default' }],
    defaultPermissionMode: 'default',
  };
  test.pluginEngineQuotas = {
    [agy.providerId]: {
      updatedAt: now,
      windows: [
        { label: 'Gemini Models · weekly', windowMinutes: 10080, remainingPercent: 95, resetsAt: now + 7 * 24 * 3_600_000 },
        { label: 'Gemini Models · 5h', windowMinutes: 300, remainingPercent: 80, resetsAt: now + 4 * 3_600_000 },
        { label: 'Claude and GPT models · weekly', windowMinutes: 10080, remainingPercent: 60, resetsAt: now + 6 * 24 * 3_600_000 },
        { label: 'Claude and GPT models · 5h', windowMinutes: 300, remainingPercent: 8, resetsAt: now + 2 * 3_600_000 },
      ],
    },
  };
  test.prefs = {
    favorites: [
      { uid: 'fav-agy', providerId: agy.providerId, modelId: 'gemini-4-neon', agent: 'claude-code', effort: 'max', fast: false },
    ],
    engines: {},
  };

  await mount(undefined, {
    unified: {
      scope: 'user-device',
      agents: ['codex'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect: vi.fn(async () => true),
      pluginEngines: { engines: [agy], active: null, onSelect: vi.fn(async () => true) },
    },
  });

  const agyGroup = test.view.pluginEngines.groups[0];
  expect(agyGroup.quota).toMatchObject({
    summary: 'Gemini 95%',
    remaining: 95,
    isMultiGroup: true,
  });
  expect(agyGroup.quota.groups.map((group: any) => [group.label, group.remaining, group.level]))
    .toEqual([['Gemini', 95, 'normal']]);

  const agyFilter = test.view.filters.find((item: any) => item.pluginEngineMark?.name === 'Antigravity');
  expect(agyFilter?.quota).toEqual({
    remaining: 60,
    label: expect.stringContaining('session.menu.usage.remaining'),
  });
  expect(agyFilter?.quota?.label).not.toMatch(/^8%/);

  const geminiRow = agyGroup.rows.find((row: any) => row.modelId === 'gemini-4-neon');
  const claudeRow = agyGroup.rows.find((row: any) => row.modelId === 'claude-opus-4-7');
  expect(geminiRow?.quotaLabel).toContain('95%');
  expect(claudeRow?.quotaLabel).toContain('60%');

  const favGroup = test.view.groups.find((group: any) => group.key === 'favorites');
  expect(favGroup?.items?.[0]?.row?.quotaLabel).toContain('95%');
});

it('isolates focused pool and keeps exhausted pool calm in Mobile UnifiedModelPickerSheet', async () => {
  const now = 1_700_000_000_000;
  test.now = now;
  const agy = {
    key: 'antigravity:agy',
    providerId: 'acp-plugin:antigravity:agy',
    name: 'Antigravity',
    reportsUsage: true,
    availability: { state: 'available' as const },
    models: [
      { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high' as const], defaultEffort: 'high' as const },
      { id: 'claude-opus-4-7', displayName: 'Claude Opus 4.7', efforts: ['high' as const], defaultEffort: 'high' as const },
    ],
    permissionModes: [{ id: 'default', displayName: 'Default' }],
    defaultPermissionMode: 'default',
  };
  test.pluginEngineQuotas = {
    [agy.providerId]: {
      updatedAt: now,
      windows: [
        { label: 'Gemini Models · weekly', windowMinutes: 10080, remainingPercent: 19, resetsAt: now + 4 * 24 * 3_600_000 },
        { label: 'Gemini Models · 5h', windowMinutes: 300, remainingPercent: 97, resetsAt: now + 3 * 3_600_000 },
        { label: 'Claude and GPT models · weekly', windowMinutes: 10080, remainingPercent: 50, resetsAt: now + 6 * 24 * 3_600_000 },
        { label: 'Claude and GPT models · 5h', windowMinutes: 300, remainingPercent: 0, resetsAt: now + 92 * 60_000 },
      ],
    },
  };

  await mount(undefined, {
    unified: {
      scope: 'user-device',
      agents: ['codex'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect: vi.fn(async () => true),
      pluginEngines: {
        engines: [agy],
        active: { providerId: agy.providerId, modelId: 'gemini-4-neon', effort: 'high' },
        onSelect: vi.fn(async () => true),
      },
    },
  });

  const geminiFocused = test.view.pluginEngines.groups[0];
  expect(geminiFocused.quota).toMatchObject({ summary: 'Gemini 19%', remaining: 19, level: 'warn' });
  expect(geminiFocused.quota.groups).toHaveLength(1);
  const agyFilter = test.view.filters.find((item: any) => item.pluginEngineMark?.name === 'Antigravity');
  expect(agyFilter?.quota?.remaining).toBe(19);
  const claudeRow = geminiFocused.rows.find((row: any) => row.modelId === 'claude-opus-4-7');
  expect(claudeRow?.quotaLabel).toContain('providerShare.manage.computers.status.quotaExhausted');
  expect(claudeRow?.quotaLabel).not.toContain('50%');

  await mount(undefined, {
    unified: {
      scope: 'user-device',
      agents: ['codex'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect: vi.fn(async () => true),
      pluginEngines: {
        engines: [agy],
        active: { providerId: agy.providerId, modelId: 'claude-opus-4-7', effort: 'high' },
        onSelect: vi.fn(async () => true),
      },
    },
  });
  const claudeFocused = test.view.pluginEngines.groups[0];
  expect(claudeFocused.quota?.level).toBe('normal');
  expect(claudeFocused.quota?.groups?.[0]).toMatchObject({
    label: 'Claude & GPT',
    level: 'normal',
    statusText: expect.stringContaining('providerShare.manage.computers.status.quotaExhausted'),
  });
});

it('clears plugin engine row highlight when a saved model group is selected', async () => {
  const agy = {
    key: 'antigravity:agy',
    providerId: 'acp-plugin:antigravity:agy',
    ghostId: 'antigravity',
    harnessId: 'agy',
    name: 'Antigravity',
    availability: { state: 'available' as const },
    models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high' as const] }],
    permissionModes: [],
    defaultPermissionMode: 'ask',
  };
  await mount(undefined, {
    unified: {
      scope: 'user-device',
      agents: ['codex'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect: vi.fn(async () => true),
      modelGroups: {
        rows: [{ id: 'dashen', title: '大神', subtitle: '2 个来源 · 自动 · 高', selected: true }],
        managedMeta: { routeName: '大神', isSourceRoute: false },
        onSelect: vi.fn(async () => true),
      },
      pluginEngines: {
        engines: [agy],
        active: { providerId: agy.providerId, modelId: 'gemini-4-neon', effort: 'high' },
        onSelect: vi.fn(async () => true),
      },
    },
  }, { keepInitialFilter: true });
  expect(test.view.filter).toBe('model-groups');
  expect(test.view.filters.find((f: any) => f.id === 'model-groups')?.label).toBe('models.modelGroups.routing');
  expect(test.view.modelGroups.title).toBeUndefined();
  expect(test.view.modelGroups.rows[0].selected).toBe(true);
  await act(async () => test.view.onFilter('all'));
  expect(test.view.modelGroups.title).toBe('models.modelGroups.title');
  const agyGroup = test.view.pluginEngines.groups[0];
  const geminiRow = agyGroup.rows.find((row: any) => row.modelId === 'gemini-4-neon');
  expect(geminiRow?.selected).toBe(false);
});

it('routes merged plugin engine picks, stores concrete favorite identities for sroute entries, and suppresses hidden-model error under smart routing', async () => {
  const onSelect = vi.fn(async () => true);
  const onPluginSelect = vi.fn(async () => true);
  const onAttach = vi.fn();
  const agyLocal = {
    key: 'antigravity:agy',
    providerId: 'acp-plugin:antigravity:agy',
    name: 'Antigravity',
    availability: { state: 'available' as const },
    models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high' as const] }],
    permissionModes: [],
    defaultPermissionMode: 'ask',
  };
  const agyShared = { ...agyLocal, deviceId: 'share:s1', deviceName: 'Alice' };
  const payload = {
    groups: [],
    sourceRoutes: [
      { id: 'auto:account', name: 'Account', sources: [{ providerId: 'account' }] },
      {
        id: 'auto:agy',
        name: 'Antigravity',
        sources: [
          { providerId: 'acp-plugin:antigravity:agy' },
          { providerId: 'acp-plugin:antigravity:agy', agentDeviceId: 'share:s1' },
        ],
      },
    ],
    expandedRoutes: [
      {
        id: 'auto:account:codex/model',
        name: 'Model',
        parent: { id: 'auto:account', name: 'Account' },
        candidates: [{ agentKind: 'codex' as const, providerId: 'account', model: 'codex/model' }],
      },
      {
        id: 'auto:agy:gemini-4-neon',
        name: 'Gemini 4 Neon',
        parent: { id: 'auto:agy', name: 'Antigravity' },
        candidates: [
          { agentKind: 'acp' as const, providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon' },
          { agentKind: 'acp' as const, providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon', agentDeviceId: 'share:s1' },
        ],
      },
    ],
  };

  const entry = (providerId: string) => ({
    providerId,
    modelId: 'codex/model',
    displayName: 'Model',
    candidates: ['codex'],
    recommended: 'codex',
    nativeAgent: 'codex',
    capabilities: {
      codex: { wireModelId: 'codex/model', efforts: ['medium', 'high'], defaultEffort: 'medium', supportsFastMode: true, contextWindow: 200000 },
    },
  });
  test.entriesFor = (providers) => providers.map((provider: any) => entry(provider.id));

  await mount(undefined, {
    existingSessionRoute: false,
    providersReady: true,
    providers: [{
      id: 'account',
      name: 'Provider',
      agents: ['codex'],
      routing: { codex: {} },
      connected: true,
      models: { codex: [{ id: 'codex/model', name: 'Model', efforts: ['medium', 'high'] }] },
    }],
    modelVisibilityOverrides: { 'codex:account:codex/model': false },
    activeModelId: 'codex/model',
    selectedProviderId: 'account',
    unified: {
      scope: 'user-device',
      agents: ['codex'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect,
      modelGroups: {
        rows: [],
        sourceRoutesPayload: payload,
        activeRouteId: 'auto:account:codex/model',
        onSelect: vi.fn(async () => true),
        onAttach,
      },
      pluginEngines: {
        engines: [agyLocal, agyShared],
        active: null,
        onSelect: onPluginSelect,
      },
    },
  });

  expect(test.view.error).toBeNull();

  expect(test.view.filters.some((item: any) => String(item.id).startsWith('sroute:'))).toBe(false);
  expect(test.view.filters.find((item: any) => item.routeBlock)?.id).toBe('model-groups');
  await act(async () => test.view.onFilter('model-groups'));
  expect(test.view.subTabs.tabs.some((tab: any) => String(tab.key).includes('sroute:auto:agy'))).toBe(true);
  expect(test.view.subTabs.tabs.some((tab: any) => tab.key === 'sroute:auto:account')).toBe(true);
  await act(async () => test.view.onFilter('all'));

  const mergedGroup = test.view.groups.find((group: any) => group.key === 'sroute:auto:account');
  expect(mergedGroup?.rows.length).toBeGreaterThan(0);
  await act(async () => test.view.onOptions(mergedGroup.rows[0]));
  await act(async () => test.view.options.onFavorite());
  expect(test.save).toHaveBeenCalled();
  const savedBuiltInFavs = test.save.mock.calls.at(-1)?.[0]?.favorites ?? [];
  expect(savedBuiltInFavs.some((fav: any) => fav.providerId === 'account' && fav.modelId === 'codex/model')).toBe(true);
  expect(savedBuiltInFavs.some((fav: any) => String(fav.providerId).startsWith('sroute:'))).toBe(false);

  const mergedPluginGroup = test.view.pluginEngines.groups.find((group: any) => group.providerId === 'sroute:auto:agy');
  expect(mergedPluginGroup?.rows[0]).toBeTruthy();
  await act(async () => test.view.pluginEngines.onOptions(mergedPluginGroup.rows[0]));
  await act(async () => test.view.pluginEngineOptions.onFavorite());
  const savedPluginFavs = test.save.mock.calls.at(-1)?.[0]?.favorites ?? [];
  expect(savedPluginFavs.some((fav: any) => fav.providerId === 'acp-plugin:antigravity:agy' && fav.modelId === 'gemini-4-neon')).toBe(true);
  expect(savedPluginFavs.some((fav: any) => String(fav.providerId).startsWith('sroute:'))).toBe(false);

  await act(async () => test.view.pluginEngines.onSelect(mergedPluginGroup.rows[0]));
  expect(onPluginSelect).toHaveBeenCalledWith(expect.objectContaining({
    providerId: 'acp-plugin:antigravity:agy',
    modelId: 'gemini-4-neon',
  }));
  expect(onAttach).toHaveBeenCalledWith('auto:agy:gemini-4-neon');

  await act(async () => test.view.onOptions(mergedGroup.rows[0]));
  await act(async () => test.view.options.onChange({ ...test.view.options.row.config }));
  expect(test.view.options.canReset).toBe(true);
});

it('honors memberPinned, projects pendingSourceRoute with deferredEffort, and passes taskEffort on merged row adjust', async () => {
  const payload = {
    groups: [],
    sourceRoutes: [{
      id: 'auto:account',
      name: 'Provider',
      sources: [{ providerId: 'account' }, { providerId: 'account-2' }],
    }],
    expandedRoutes: [{
      id: 'auto:account:codex/model',
      name: 'Model',
      parent: { id: 'auto:account', name: 'Provider', model: 'codex/model' },
      candidates: [{ agentKind: 'codex' as const, providerId: 'account', model: 'codex/model' }],
    }],
  };
  const providers = [
    { id: 'account', name: 'Provider', connected: true, models: { codex: [{ id: 'codex/model', name: 'Model', efforts: ['medium', 'high'], defaultEffort: 'medium' }] } },
    { id: 'account-2', name: 'Provider 2', connected: true, models: { codex: [{ id: 'codex/model', name: 'Model', efforts: ['medium', 'high'], defaultEffort: 'medium' }] } },
  ];
  test.entriesFor = (list: any[]) => list.map((prov) => ({
    ...test.entries[0],
    providerId: prov.id,
    modelId: prov.id.startsWith('sroute:') ? 'codex/model' : test.entries[0].modelId,
  }));

  await mount(vi.fn(async () => true), {
    providers,
    selectedProviderId: 'account',
    activeModelId: 'codex/model',
    unified: {
      scope: 'user-device',
      agents: ['codex'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect: vi.fn(async () => true),
      modelGroups: {
        rows: [],
        sourceRoutesPayload: payload,
        activeRouteId: null,
        memberPinned: true,
        onSelect: vi.fn(async () => true),
      },
    },
  }, { keepInitialFilter: true });
  expect(test.view.filter).toBe('account');

  const onPickMerged = vi.fn(async () => true);
  const pendingProps = {
    providers,
    selectedProviderId: 'account-2',
    activeModelId: 'other-running-model',
    selectedEffort: 'medium',
    modelMemory: { getEffort: () => 'high', getFast: () => true, setEffort: vi.fn(), setFast: vi.fn() },
    unified: {
      scope: 'user-device',
      agents: ['codex'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect: vi.fn(async () => true),
      modelGroups: {
        rows: [],
        sourceRoutesPayload: payload,
        activeRouteId: 'auto:account:codex/model',
        pendingSourceRoute: { routeId: 'auto:account:codex/model', deferredEffort: 'high' } as {
          routeId: string;
          deferredEffort?: string | null;
          deferredFastMode?: boolean | 'ultrafast';
        },
        onSelect: vi.fn(async () => true),
        onPickMerged,
      },
    },
  };
  await mount(vi.fn(async () => true), pendingProps);
  const mergedRow = test.view.groups
    .flatMap((group: any) => group.rows)
    .find((row: any) => row.entry.providerId === 'sroute:auto:account');
  expect(mergedRow?.selected).toBe(true);
  expect(mergedRow?.config.effort).toBe('high');
  await act(async () => test.view.rowQuick.onChange(mergedRow, { ...mergedRow.config, effort: 'medium' }));
  expect(onPickMerged).toHaveBeenCalledWith(
    'auto:account:codex/model',
    expect.objectContaining({ providerId: 'account', modelId: 'codex/model', effort: 'medium' }),
    { taskEffort: true },
  );
  await act(async () => test.view.rowQuick.onChange(mergedRow, { ...mergedRow.config, fast: true }));
  expect(onPickMerged).toHaveBeenLastCalledWith(
    'auto:account:codex/model',
    expect.objectContaining({ fast: true }),
    { speedOnly: true },
  );
  pendingProps.unified.modelGroups.pendingSourceRoute = {
    ...pendingProps.unified.modelGroups.pendingSourceRoute,
    deferredEffort: '',
  };
  await mount(vi.fn(async () => true), pendingProps);
  const defaultRow = test.view.groups.flatMap((group: any) => group.rows)
    .find((row: any) => row.entry.providerId === 'sroute:auto:account');
  expect(defaultRow).toMatchObject({ selected: true, config: { effort: 'medium', fast: false } });
  pendingProps.unified.modelGroups.pendingSourceRoute = {
    ...pendingProps.unified.modelGroups.pendingSourceRoute,
    deferredFastMode: true,
  };
  await mount(vi.fn(async () => true), pendingProps);
  const fastRow = test.view.groups.flatMap((group: any) => group.rows)
    .find((row: any) => row.entry.providerId === 'sroute:auto:account');
  expect(fastRow).toMatchObject({ selected: true, config: { effort: 'medium', fast: true } });
  const callsBeforeNoop = onPickMerged.mock.calls.length;
  await act(async () => test.view.rowQuick.onChange(fastRow, { ...fastRow.config }));
  expect(onPickMerged).toHaveBeenCalledTimes(callsBeforeNoop);
  await act(async () => test.view.rowQuick.onChange(fastRow, { ...fastRow.config, fast: false }));
  expect(onPickMerged).toHaveBeenLastCalledWith(
    'auto:account:codex/model',
    expect.objectContaining({ fast: false }),
    { speedOnly: true },
  );
});

it('surfaces pure host-routed plugin harnesses in Harness sub-page and excludes them from standalone lists', async () => {
  const hostRoutedEngine = {
    key: 'ohmy:harness',
    providerId: 'acp-plugin:ohmy:harness',
    name: 'OhMy Harness',
    hostModelRouting: {
      protocols: ['openai-completions'],
    },
    availability: { state: 'available' as const },
    models: [],
    permissionModes: [{ id: 'default', displayName: 'Default' }],
    defaultPermissionMode: 'default',
  };
  const onSelectPlugin = vi.fn(async () => true);
  const customProvider = {
    id: 'user-proxy',
    name: 'Custom Proxy',
    source: 'user',
    connected: true,
    auth: { method: 'api-key' },
    models: { codex: [{ id: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6' }] },
  } as any;
  test.entries = [{
    ...test.entries[0],
    providerId: 'user-proxy',
    providerName: 'Custom Proxy',
    modelId: 'claude-sonnet-4-6',
    displayName: 'Sonnet 4.6',
    capabilities: {
      codex: {
        wireModelId: 'claude-sonnet-4-6',
        efforts: ['medium', 'high'],
        defaultEffort: 'medium',
        supportsFastMode: false,
        outboundApi: 'openai-completions',
      },
    },
  }];
  await mount(undefined, {
    providers: [customProvider],
    unified: {
      scope: 'user-device',
      agents: ['codex'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect: vi.fn(async () => true),
      pluginEngines: {
        engines: [hostRoutedEngine as any],
        active: null,
        onSelect: onSelectPlugin,
      },
    },
  });
  expect(test.view.filters.some((f: any) => f.id === hostRoutedEngine.providerId)).toBe(false);
  expect(test.view.pluginEngines?.groups ?? []).toHaveLength(0);

  const row = test.view.groups.flatMap((g: any) => g.rows)[0];
  await act(async () => test.view.onOptions(row));
  expect(test.view.options?.hostRoutedHarnesses).toHaveLength(1);
  expect(test.view.options.hostRoutedHarnesses[0].name).toBe('OhMy Harness');
  await act(async () => test.view.options.hostRoutedHarnesses[0].onSelect());
  expect(onSelectPlugin).toHaveBeenCalledWith(expect.objectContaining({
    providerId: 'acp-plugin:ohmy:harness@user-proxy',
    modelId: 'claude-sonnet-4-6',
    effort: 'medium',
  }));
});

it('folds individually hidden models into otherModels and auto-expands when selected (#15292)', async () => {
  const hiddenEntry = {
    ...test.entries[0],
    providerId: 'account',
    modelId: 'hidden-model',
    displayName: 'Hidden Model',
    capabilities: {
      codex: { ...test.entries[0].capabilities.codex, wireModelId: 'hidden-model' },
    },
  };
  const visibleEntry = test.entries[0];
  test.entriesFor = (_providers, _agents, overrides) => {
    if (overrides && Object.keys(overrides).length > 0) return [visibleEntry];
    return [visibleEntry, hiddenEntry];
  };
  await mount(undefined, {
    activeModelId: 'hidden-model',
    selectedProviderId: 'account',
    modelVisibilityOverrides: { 'account:hidden-model': false },
  });
  expect(test.view.otherModels?.expanded).toBe(true);
  expect(test.view.otherModels?.groups.flatMap((g: any) => g.rows.map((r: any) => r.entry.modelId))).toContain('hidden-model');
});

it('recognizes and removes a favorite from an unselected hidden model’s details', async () => {
  const visible = test.entries[0];
  const hidden = {
    ...visible,
    modelId: 'hidden-model',
    displayName: 'Hidden Model',
    capabilities: { codex: { ...visible.capabilities.codex, wireModelId: 'codex/hidden-model' } },
  };
  test.entriesFor = (_providers, _agents, overrides) =>
    overrides && Object.keys(overrides).length > 0 ? [visible] : [visible, hidden];
  const saved = { uid: 'hidden-favorite', providerId: hidden.providerId, modelId: 'codex/hidden-model', agent: 'codex', effort: 'medium', fast: false };
  const other = { ...saved, uid: 'other-effort', effort: 'high' };
  test.prefs.favorites = [saved, other];
  await mount(undefined, { modelVisibilityOverrides: { 'account:hidden-model': false } });
  await act(async () => test.view.otherModels.onToggle());
  const row = test.view.otherModels.groups.flatMap((group: any) => group.rows)
    .find((candidate: any) => candidate.entry.modelId === hidden.modelId);
  expect(row.selected).toBe(false);
  expect(test.view.groups.find((group: any) => group.key === 'favorites').rows)
    .toEqual(expect.arrayContaining([expect.objectContaining({ favorite: saved })]));
  await act(async () => test.view.onOptions(row));
  expect(test.view.options.isFavorite).toBe(true);
  await act(async () => test.view.options.onFavorite());
  expect(test.prefs.favorites).toEqual([other]);
  expect(test.view.options.isFavorite).toBe(false);
});

it('syncs custom smart route favorites via model-group-favorite: and builds smart route sub-tabs', async () => {
  const providers = [
    { id: 'account', name: 'OpenAI · a@example.com', connected: true, auth: { method: 'oauth' }, models: { codex: [{ id: 'codex/model', displayName: 'Model' }] } } as any,
    { id: 'account-2', name: 'OpenAI · b@example.com', connected: true, auth: { method: 'oauth' }, models: { codex: [{ id: 'codex/model', displayName: 'Model' }] } } as any,
  ];
  const payload = {
    groups: [
      {
        id: 'route-daily',
        name: 'Daily Mix',
        enabled: true,
        strategy: 'priority',
        targets: [{ agentKind: 'codex', providerId: 'account', modelId: 'codex/model' }],
      },
    ],
    sourceRoutes: [{
      id: 'auto:account',
      name: 'OpenAI',
      sources: [{ providerId: 'account' }, { providerId: 'account-2' }],
    }],
    expandedRoutes: [{
      id: 'auto:account:codex/model',
      name: 'Model',
      parent: { id: 'auto:account', name: 'OpenAI', model: 'codex/model' },
      candidates: [
        { agentKind: 'codex' as const, providerId: 'account', model: 'codex/model' },
        { agentKind: 'codex' as const, providerId: 'account-2', model: 'codex/model' },
      ],
    }],
  };
  test.entriesFor = (list: any[]) => list.map((prov) => ({
    ...test.entries[0],
    providerId: prov.id,
    modelId: prov.id.startsWith('sroute:') ? 'codex/model' : test.entries[0].modelId,
  }));
  test.prefs = {
    favorites: [
      { uid: 'fav-route', providerId: 'model-group-favorite:', modelId: 'route-daily', agent: 'cc' },
    ],
    engines: {},
  };
  await mount(undefined, {
    providers,
    unified: {
      scope: 'user-device',
      agents: ['codex'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect: vi.fn(async () => true),
      fallbackOption: { title: 'Follow default', subtitle: 'Now GPT', selected: false, onSelect: vi.fn() },
      warningNotice: 'Saved model unavailable',
      catalogDeviceLabel: 'Studio Mac',
      modelGroups: {
        rows: [{
          id: 'route-daily',
          title: 'Daily Mix',
          subtitle: 'OpenAI · Priority',
          selected: false,
        }],
        sourceRoutesPayload: payload,
        activeRouteId: null,
        onSelect: vi.fn(async () => true),
      },
    },
  });
  expect(test.view.fallbackOption?.title).toBe('Follow default');
  expect(test.view.warningNotice).toBe('Saved model unavailable');
  expect(test.view.catalogDeviceLabel).toBe('Studio Mac');
  expect(test.view.modelGroups?.rows[0]?.favorited).toBe(true);
  const favGroup = test.view.groups.find((g: any) => g.key === 'favorites');
  expect(favGroup?.items?.some((item: any) => item.kind === 'modelGroup' && item.row.id === 'route-daily')).toBe(true);
  await act(async () => test.view.subTabs.onSelect('favorites'));
  expect(test.view.modelGroups?.rows).toEqual([]);
  expect(typeof test.view.modelGroups?.onSelect).toBe('function');
  expect(typeof test.view.modelGroups?.onToggleFavorite).toBe('function');
  await act(async () => test.view.modelGroups.onToggleFavorite('route-daily'));
  expect(test.save).toHaveBeenCalled();
  expect(test.prefs.favorites).toHaveLength(0);
  await act(async () => test.view.subTabs.onSelect('all'));
  await act(async () => test.view.onFilter('model-groups'));
  expect(test.view.subTabs?.tabs.map((tab: any) => tab.key)).toEqual(['all', 'custom', 'sroute:auto:account']);
  const [allTab, customTab, mergedTab] = test.view.subTabs.tabs;
  expect([allTab.symbol, customTab.symbol]).toEqual(['all', 'routes']);
  expect(mergedTab.providerMark).toMatchObject({ providerId: 'sroute:auto:account', routed: true });
});

it('reads, saves, and resets non-recommended engine preferences consistently when a merged row spans different members per agent', async () => {
  const providers: any[] = [
    {
      id: 'member-a', name: 'Member A', connected: true, source: 'builtin', auth: { method: 'api-key' },
      agents: ['claude-code'],
      models: { 'claude-code': [{ id: 'shared-id', name: 'Shared Model', efforts: ['low', 'high'], defaultEffort: 'low' }] },
      routing: { 'claude-code': {} },
    },
    {
      id: 'member-b', name: 'Member B', connected: true, source: 'builtin', auth: { method: 'api-key' },
      agents: ['pi'],
      models: { pi: [{ id: 'shared-id', name: 'Shared Model', efforts: ['low', 'high'], defaultEffort: 'low' }] },
      routing: { pi: {} },
    },
  ];
  const payload = {
    groups: [],
    sourceRoutes: [{
      id: 'auto:shared',
      name: 'Shared Pool',
      sources: [{ providerId: 'member-a' }, { providerId: 'member-b' }],
    }],
    expandedRoutes: [
      {
        id: 'src:shared:cc',
        name: 'Shared Model',
        parent: { id: 'auto:shared', name: 'Shared Pool', model: 'shared-id' },
        candidates: [{ agentKind: 'cc' as const, providerId: 'member-a', model: 'shared-id' }],
      },
      {
        id: 'src:shared:pi',
        name: 'Shared Model',
        parent: { id: 'auto:shared', name: 'Shared Pool', model: 'shared-id' },
        candidates: [{ agentKind: 'pi' as const, providerId: 'member-b', model: 'shared-id' }],
      },
    ],
  };
  test.entriesFor = (list: any[]) => list.map((prov) => ({
    providerId: prov.id,
    modelId: 'shared-id',
    displayName: 'Shared Model',
    recommended: prov.id === 'member-b' ? 'pi' : 'claude-code',
    candidates: prov.id === 'sroute:auto:shared' ? ['claude-code', 'pi'] : prov.agents,
    nativeAgent: null,
    capabilities: {
      ...(prov.models?.['claude-code']
        ? { 'claude-code': { wireModelId: 'shared-id', efforts: ['low', 'high'], defaultEffort: 'low', supportsFastMode: false, contextWindow: 200000 } }
        : {}),
      ...(prov.models?.pi
        ? { pi: { wireModelId: 'shared-id', efforts: ['low', 'high'], defaultEffort: 'low', supportsFastMode: false, contextWindow: 200000 } }
        : {}),
    },
  }));
  const effortStore = new Map<string, string>();
  const fastStore = new Map<string, boolean | 'ultrafast'>();
  const modelMemory = {
    getEffort: (agent: string, pid: string, mid: string) => effortStore.get(`${agent}:${pid}:${mid}`),
    setEffort: (agent: string, pid: string, mid: string, effort: string) => { effortStore.set(`${agent}:${pid}:${mid}`, effort); },
    clearEffort: (agent: string, pid: string, mid: string) => { effortStore.delete(`${agent}:${pid}:${mid}`); },
    getFast: (agent: string, pid: string, mid: string) => fastStore.get(`${agent}:${pid}:${mid}`),
    setFast: (agent: string, pid: string, mid: string, fast: boolean | 'ultrafast') => { fastStore.set(`${agent}:${pid}:${mid}`, fast); },
    clearFast: (agent: string, pid: string, mid: string) => { fastStore.delete(`${agent}:${pid}:${mid}`); },
  };
  await mount(undefined, {
    existingSessionRoute: false,
    providers,
    agentKind: 'claude-code',
    activeModelId: 'other-model',
    selectedProviderId: 'other-provider',
    modelMemory,
    unified: {
      scope: 'user-device',
      agents: ['claude-code', 'pi'],
      loadCapabilities: async () => ({ hasFastMode: false }),
      onSelect: vi.fn(async () => true),
      modelGroups: {
        rows: [],
        sourceRoutesPayload: payload,
        activeRouteId: null,
        onSelect: vi.fn(async () => true),
      },
    },
  });

  const mergedGroup = () => test.view.groups.find((g: any) => g.key === 'sroute:auto:shared');
  const mergedRow = () => mergedGroup().rows[0];
  expect(mergedRow().config).toMatchObject({ agent: 'claude-code', effort: 'low' });

  await act(async () => test.view.onOptions(mergedRow()));
  await act(async () => test.view.options.onChange({
    ...test.view.options.row.config,
    agent: 'pi',
    effort: 'high',
    fast: false,
  }));

  expect(mergedRow().config).toMatchObject({ agent: 'pi', effort: 'high' });
  expect(effortStore.get('pi:member-b:shared-id')).toBe('high');
  expect(test.view.options.canReset).toBe(true);

  await act(async () => test.view.options.onReset());
  expect(mergedRow().config).toMatchObject({ agent: 'claude-code', effort: 'low' });
  expect(effortStore.get('pi:member-b:shared-id')).toBeUndefined();
  expect(Object.keys(test.prefs.engines)).toEqual([]);
});

it('loads capabilities when unified.agents expands asynchronously without resetting query or filter', async () => {
  const loadCapabilities = vi.fn(async (agent: string, _active: () => boolean) => ({ hasFastMode: agent === 'codex' }));
  const onSelect = vi.fn(async () => true);
  const renderWithAgents = async (agents: string[]) => {
    await act(async () => root.render(createElement(UnifiedModelPickerSheet, {
      visible: true,
      onClose: vi.fn(),
      providers: [{ id: 'account', name: 'Provider', models: {}, connected: true }],
      agentKind: 'claude-code',
      capabilities: { hasFastMode: false },
      activeModelId: 'model',
      selectedProviderId: 'account',
      selectedEffort: 'medium',
      selectedFastMode: false,
      modelMemory: { getEffort: () => undefined, getFast: () => undefined, setEffort: vi.fn(), setFast: vi.fn() },
      unified: { scope: 'user-device', agents, loadCapabilities, onSelect },
    } as any)));
  };
  await renderWithAgents(['claude-code']);
  await act(async () => { test.view.onQuery('gpt'); });
  expect(loadCapabilities).toHaveBeenCalledExactlyOnceWith('claude-code', expect.any(Function));
  const active = vi.mocked(loadCapabilities).mock.calls[0]![1]!;
  expect(active()).toBe(true);
  await renderWithAgents(['claude-code', 'codex']);
  expect(loadCapabilities).toHaveBeenCalledWith('codex', expect.any(Function));
  expect(test.view.query).toBe('gpt');
  await act(async () => root.render(null));
  expect(active()).toBe(false);
});

it('formats ultrafast via i18n in configurationSummary, removes only one favorite by uid, and wraps quickEffort in transact', async () => {
  test.entries[0] = {
    ...test.entries[0],
    capabilities: {
      ...test.entries[0].capabilities,
      codex: { ...test.entries[0].capabilities.codex, supportsUltrafastMode: true },
    },
  };
  test.prefs = {
    engines: {},
    favorites: [
      { uid: 'mg-1', providerId: 'model-group-favorite:', modelId: 'route-daily', agent: 'codex', effort: '', fast: false },
      { uid: 'mg-2', providerId: 'model-group-favorite:', modelId: 'route-daily', agent: 'codex', effort: '', fast: false },
    ],
  };
  const quickOnChange = vi.fn();
  await mount(vi.fn(async () => true), {
    selectedFastMode: 'ultrafast',
    unified: {
      scope: 'user-device',
      agents: ['codex'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect: vi.fn(async () => true),
      modelGroups: {
        rows: [{ id: 'route-daily', title: 'Daily', subtitle: 'OpenAI', selected: false }],
        onSelect: vi.fn(async () => true),
        quickEffort: {
          efforts: ['medium', 'high'],
          effort: 'medium',
          effortLabel: 'Medium',
          onChange: quickOnChange,
        },
      },
    },
  });
  const modelRow = test.view.groups.find((g: any) => g.key !== 'favorites' && g.rows.length > 0).rows[0];
  await act(async () => test.view.onOptions(modelRow));
  expect(test.view.options.configurationSummary).toContain('models.options.speed.ultrafast');
  expect(test.view.options.configurationSummary).not.toContain('Fast');
  await act(async () => test.view.modelGroups.onToggleFavorite('route-daily'));
  expect(test.prefs.favorites.map((f: any) => f.uid)).toEqual(['mg-2']);
  await mount(vi.fn(async () => true), {
    disabled: true,
    unified: {
      scope: 'user-device',
      agents: ['codex'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect: vi.fn(async () => true),
      modelGroups: {
        rows: [{ id: 'route-daily', title: 'Daily', subtitle: 'OpenAI', selected: false }],
        onSelect: vi.fn(async () => true),
        quickEffort: {
          efforts: ['medium', 'high'],
          effort: 'medium',
          effortLabel: 'Medium',
          onChange: quickOnChange,
        },
      },
    },
  });
  await act(async () => test.view.modelGroups.quickEffort.onChange('high'));
  expect(quickOnChange).not.toHaveBeenCalled();
});

it.each([
  ['remote', true],
  ['local', false],
] as const)('does not overwrite an active smart route when editing an unselected %s favorite matching its concrete fallback', async (_label, isRemote) => {
  const onSelect = vi.fn(async () => true);
  const onAttach = vi.fn();
  test.prefs = {
    engines: {},
    favorites: [
      {
        uid: isRemote ? 'fav-remote' : 'fav-local',
        providerId: isRemote ? studioSource : 'account',
        modelId: 'model',
        agent: 'codex',
        effort: 'medium',
        fast: false,
      },
    ],
  };
  await act(async () => root.render(createElement(UnifiedModelPickerSheet, {
    visible: true,
    onClose: vi.fn(),
    providers: [{ id: 'account', name: 'Provider', models: {}, connected: true }],
    agentKind: 'codex',
    capabilities: { hasFastMode: true },
    activeModelId: 'codex/model',
    selectedProviderId: 'account',
    selectedEffort: 'medium',
    selectedFastMode: false,
    modelMemory: { getEffort: () => undefined, getFast: () => undefined, setEffort: vi.fn(), setFast: vi.fn(), clearEffort: vi.fn(), clearFast: vi.fn() },
    unified: {
      scope: 'user-device',
      agents: ['codex', 'claude-code'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect,
      remote: isRemote ? { catalogs: [studioCatalog], selectedDeviceId: studioCatalog.deviceId } : undefined,
      modelGroups: {
        rows: [{ id: 'route-daily', title: 'Daily', subtitle: 'OpenAI', selected: true }],
        onSelect: vi.fn(async () => true),
        onAttach,
      },
    },
  } as any)));
  if (test.view.filter !== 'all') {
    await act(async () => test.view.onFilter('all'));
  }
  const favoriteGroup = test.view.groups.find((g: any) => g.key === 'favorites');
  const favoriteRow = favoriteGroup?.rows.find((r: any) => r.favorite && !!r.remoteDevice === isRemote);
  expect(favoriteRow).toBeDefined();
  expect(favoriteRow.selected).toBe(false);
  await act(async () => test.view.onOptions(favoriteRow));
  await act(async () => test.view.options.onChange({ ...favoriteRow.config, effort: 'high' }));
  expect(onSelect).not.toHaveBeenCalled();
  expect(onAttach).not.toHaveBeenCalled();
});

it('enables model rows and retries failed agent capabilities when capabilities arrive while open', async () => {
  const onSelect = vi.fn(async () => true);
  const loadCapabilities = vi.fn()
    .mockRejectedValueOnce(new Error('LINK_TIMEOUT'))
    .mockResolvedValue({ hasFastMode: true });
  const renderSheet = async (capabilities: { hasFastMode: boolean } | null, agents: string[]) => {
    await act(async () => root.render(createElement(UnifiedModelPickerSheet, {
      visible: true,
      onClose: vi.fn(),
      providers: [{ id: 'account', name: 'Provider', models: {}, connected: true }],
      agentKind: 'codex',
      capabilities,
      activeModelId: 'codex/model',
      selectedProviderId: 'account',
      selectedEffort: 'medium',
      selectedFastMode: false,
      modelMemory: { getEffort: () => undefined, getFast: () => undefined, setEffort: vi.fn(), setFast: vi.fn() },
      unified: { scope: 'user-device', agents, loadCapabilities, onSelect },
    } as any)));
  };

  await renderSheet(null, ['codex']);
  expect(test.view.groups[0].rows[0].disabled).toBe(true);
  expect(loadCapabilities).toHaveBeenCalledTimes(1);

  await renderSheet({ hasFastMode: true }, ['codex']);
  expect(test.view.groups[0].rows[0].disabled).toBe(false);
  expect(loadCapabilities).toHaveBeenCalledTimes(2);
  await act(async () => test.view.onSelect(test.view.groups[0].rows[0]));
  expect(onSelect).toHaveBeenCalledTimes(1);
});

it('updates already-cached primary capabilities when refreshed capabilities arrive while open', async () => {
  const onSelect = vi.fn(async () => true);
  const loadCapabilities = vi.fn(async () => ({ hasFastMode: false }));
  const renderSheet = async (capabilities: { hasFastMode: boolean }) => {
    await act(async () => root.render(createElement(UnifiedModelPickerSheet, {
      visible: true,
      onClose: vi.fn(),
      providers: [{ id: 'account', name: 'Provider', models: {}, connected: true }],
      agentKind: 'codex',
      capabilities,
      activeModelId: 'codex/model',
      selectedProviderId: 'account',
      selectedEffort: 'medium',
      selectedFastMode: false,
      modelMemory: { getEffort: () => undefined, getFast: () => undefined, setEffort: vi.fn(), setFast: vi.fn() },
      unified: { scope: 'user-device', agents: ['codex'], loadCapabilities, onSelect },
    } as any)));
  };

  await renderSheet({ hasFastMode: false });
  const row = test.view.groups[0].rows[0];
  await act(async () => test.view.onOptions(row));
  expect(test.view.options.fastCapable).toBe(false);

  await renderSheet({ hasFastMode: true });
  expect(test.view.options.fastCapable).toBe(true);
});

it('keeps the route failure in the picker and resets the source details on retry', async () => {
  const onSelect = vi.fn(async () => { throw new ModelSwitchFailure('Still using A', 'Account B offline'); });
  const { onClose } = await mount(vi.fn(), {
    unified: {
      scope: 'user-device', agents: ['codex'], loadCapabilities: async () => ({}), onSelect: vi.fn(),
      modelGroups: { rows: [{ id: 'smart', title: 'Smart', subtitle: '2 sources', selected: false }], onSelect },
    },
  });
  await act(async () => test.view.modelGroups.onSelect('smart'));
  expect(onClose).not.toHaveBeenCalled();
  expect(test.view.error).toBe('Still using A');
  await act(async () => test.view.errorDisclosure.onPress());
  expect(test.view.error).toContain('Account B offline');
  await act(async () => test.view.modelGroups.onSelect('smart'));
  expect(test.view.error).toBe('Still using A');
});

it('shows visible failure feedback and keeps the sheet open when selection callbacks resolve to false', async () => {
  const onSelect = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const onSelectGroup = vi.fn(async () => false);
  const onSelectPlugin = vi.fn(async () => false);
  const { onClose } = await mount(onSelect, {
    unified: {
      scope: 'user-device',
      agents: ['codex', 'claude-code'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect,
      modelGroups: {
        rows: [{ id: 'smart-1', title: 'Smart', subtitle: '2 sources', selected: false }],
        onSelect: onSelectGroup,
      },
      pluginEngines: {
        engines: [{
          key: 'demo-plugin:demo',
          providerId: 'acp-plugin:demo-plugin:demo',
          name: 'Demo Engine',
          availability: { state: 'available' as const },
          models: [{ id: 'demo-1', displayName: 'Demo 1', efforts: ['medium' as const], defaultEffort: 'medium' as const }],
          permissionModes: [{ id: 'ask', displayName: 'Ask' }],
          defaultPermissionMode: 'ask',
        }],
        active: null,
        onSelect: onSelectPlugin,
      },
    },
  });

  await act(async () => test.view.onSelect(test.view.groups[0].rows[0]));
  expect(onClose).not.toHaveBeenCalled();
  expect(test.view.error).toBe('models.unified.saveFailed');

  await act(async () => test.view.modelGroups.onSelect('smart-1'));
  expect(onClose).not.toHaveBeenCalled();
  expect(test.view.error).toBe('models.unified.saveFailed');

  await act(async () => test.view.pluginEngines.onSelect(test.view.pluginEngines.groups[0].rows[0]));
  expect(onClose).not.toHaveBeenCalled();
  expect(test.view.error).toBe('models.unified.saveFailed');

  await act(async () => test.view.onSelect(test.view.groups[0].rows[0]));
  expect(onClose).toHaveBeenCalledOnce();
  expect(test.view.error).toBeNull();
});

it('allows model selection while local preferences are still hydrating and surfaces false returns on quick controls', async () => {
  test.prefsReady = false;
  const onSelect = vi.fn(async () => true);
  const onConfigure = vi.fn(async () => false);
  const { onClose } = await mount(onSelect, {
    unified: {
      scope: 'user-device',
      agents: ['codex', 'claude-code'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect,
      onConfigure,
    },
  });

  expect(test.view.busy).toBe(false);

  const activeRow = test.view.groups[0].rows[0];
  expect(activeRow.selected).toBe(true);
  await act(async () => test.view.rowQuick.onChange(activeRow, { ...activeRow.config, effort: 'high' }));
  expect(onConfigure).toHaveBeenCalledOnce();
  expect(test.view.error).toBe('models.unified.saveFailed');

  await act(async () => test.view.onSelect(activeRow));
  expect(onSelect).toHaveBeenCalledOnce();
  expect(onClose).toHaveBeenCalledOnce();
  expect(test.view.error).toBeNull();

  const onPickEffort = vi.fn(async () => false);
  const onQuickEffort = vi.fn(async () => false);
  const onDetach = vi.fn(async () => false);
  await mount(onSelect, {
    unified: {
      scope: 'user-device',
      agents: ['codex', 'claude-code'],
      loadCapabilities: async () => ({ hasFastMode: true }),
      onSelect,
      modelGroups: {
        rows: [{ id: 'smart-1', title: 'Smart', subtitle: '2 sources', selected: true }],
        managedMeta: { routeName: 'Smart' },
        onSelect: vi.fn(async () => true),
        onDetach,
        rowEffort: { efforts: ['medium', 'high'], onPick: onPickEffort },
        quickEffort: {
          efforts: ['medium', 'high'],
          effort: 'medium',
          effortLabel: 'Medium',
          onChange: onQuickEffort,
        },
      },
    },
  });

  await act(async () => test.view.modelGroups.rowEffort.onPick('smart-1', 'high'));
  expect(onPickEffort).toHaveBeenCalledWith('smart-1', 'high');
  expect(test.view.error).toBe('models.unified.saveFailed');

  await act(async () => test.view.modelGroups.quickEffort.onChange('high'));
  expect(onQuickEffort).toHaveBeenCalledWith('high');
  expect(test.view.error).toBe('models.unified.saveFailed');

  await act(async () => test.view.modelGroups.onDetach());
  expect(onDetach).toHaveBeenCalledOnce();
  expect(test.view.error).toBe('models.unified.saveFailed');

  await act(async () => test.view.modelGroups.onToggleFavorite('smart-1'));
  expect(test.save).not.toHaveBeenCalled();
});

it('auto-retries an empty online share once on selection, allows re-tap retry, and uses per-filter remote loading state', async () => {
  const shareFilter = 'remote:["share:lizi","anthropic"]';
  const offlineShareFilter = 'remote:["share:offline","anthropic"]';
  const onRetry = vi.fn();
  const mountWithCatalogs = async (catalogs: any[], hostLoading: boolean, keepInitialFilter = false) => {
    await mount(undefined, {
      loading: hostLoading,
      unified: {
        scope: 'user-device',
        agents: ['codex', 'claude-code'],
        loadCapabilities: async () => ({ hasFastMode: true }),
        onSelect: vi.fn(async () => true),
        remote: { selectedDeviceId: null, catalogs },
      },
    }, { keepInitialFilter });
  };
  const onlineEmpty = (status: 'error' | 'loading' | 'ready') => ({
    deviceId: 'share:lizi',
    name: 'Lizi Mac',
    status,
    shareSource: { providerId: 'anthropic', providerLabel: 'Anthropic', offline: false },
    providers: [],
    onRetry,
  });
  const offlineEmpty = {
    deviceId: 'share:offline',
    name: 'Offline Mac',
    status: 'error' as const,
    offline: true as const,
    shareSource: { providerId: 'anthropic', providerLabel: 'Anthropic', offline: true },
    providers: [],
    onRetry: vi.fn(),
  };

  await mountWithCatalogs([onlineEmpty('error'), offlineEmpty], true);
  expect(test.view.loading).toBe(true);
  expect(onRetry).not.toHaveBeenCalled();

  await act(async () => test.view.onFilter(shareFilter));
  expect(onRetry).toHaveBeenCalledTimes(1);
  expect(test.view.loading).toBe(false);

  await mountWithCatalogs([onlineEmpty('loading'), offlineEmpty], false, true);
  expect(test.view.loading).toBe(true);
  expect(onRetry).toHaveBeenCalledTimes(1);

  await mountWithCatalogs([onlineEmpty('error'), offlineEmpty], true, true);
  expect(test.view.loading).toBe(false);
  expect(onRetry).toHaveBeenCalledTimes(1);

  await act(async () => test.view.onFilter(shareFilter));
  expect(onRetry).toHaveBeenCalledTimes(2);

  await act(async () => test.view.onFilter(offlineShareFilter));
  expect(offlineEmpty.onRetry).not.toHaveBeenCalled();
  expect(test.view.loading).toBe(false);
  expect(test.view.emptyHint).toBe('providerShare.picker.offlineNote');

  await act(async () => test.view.onFilter(shareFilter));
  expect(onRetry).toHaveBeenCalledTimes(3);
});

it('seeds retained capabilities from cache on open, updates on cache commits, and auto-retries transient failures', async () => {
  vi.useFakeTimers();
  resetAgentCapabilitiesCache();
  try {
    const devId = 'dev-seeded';
    const gen = getAgentCapabilitiesGeneration(devId);
    commitAgentCapabilities(devId, 'codex', gen, {
      availableModels: [],
      hasFastMode: true,
      effortLevels: [],
      permissionModes: [],
      planModeSupported: false,
    });
    markAgentCapabilitiesStaleForDevice(devId);

    const pendingCodex = new Promise<{ hasFastMode: boolean }>(() => {});
    const onSelect = vi.fn(async () => true);
    await mount(onSelect, {
      agentKind: 'claude-code',
      activeModelId: '',
      selectedProviderId: null,
      capabilities: null,
      existingSessionRoute: false,
      unified: {
        scope: JSON.stringify(['u1', devId]),
        agents: ['codex', 'claude-code'],
        loadCapabilities: (agent: string) =>
          agent === 'codex' ? pendingCodex : Promise.reject(new Error('DEVICE_OFFLINE')),
        onSelect,
      },
    });
    expect(test.view.groups[0].rows[0].disabled).toBe(false);

    resetAgentCapabilitiesCache();
    let attempts = 0;
    const loadCapabilities = vi.fn(async (agent: string) => {
      if (agent === 'claude-code') throw new Error('Pi not installed');
      attempts += 1;
      if (attempts === 1) throw new Error('[DEVICE_OFFLINE] offline');
      return { hasFastMode: true };
    });
    await mount(onSelect, {
      agentKind: 'codex',
      capabilities: null,
      unified: {
        scope: JSON.stringify(['u1', 'dev-retry']),
        agents: ['codex', 'claude-code'],
        loadCapabilities,
        onSelect,
      },
    });
    expect(test.view.groups[0].rows[0].disabled).toBe(true);
    expect(loadCapabilities).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(test.view.groups[0].rows[0].disabled).toBe(false);
    expect(loadCapabilities.mock.calls.filter(([agent]) => agent === 'codex')).toHaveLength(2);
    expect(loadCapabilities.mock.calls.filter(([agent]) => agent === 'claude-code')).toHaveLength(1);
  } finally {
    resetAgentCapabilitiesCache();
    vi.useRealTimers();
  }
});

it('rereads an agent capability snapshot that is retired while the picker stays open', async () => {
  resetAgentCapabilitiesCache();
  try {
    const devId = 'dev-retired';
    const loadCapabilities = vi.fn(async () => ({ hasFastMode: true }));
    await mount(vi.fn(async () => true), {
      agentKind: 'codex',
      capabilities: null,
      unified: {
        scope: JSON.stringify(['u1', devId]),
        agents: ['codex'],
        loadCapabilities,
        onSelect: vi.fn(async () => true),
      },
    });
    const before = loadCapabilities.mock.calls.length;
    commitAgentCapabilities(devId, 'codex', getAgentCapabilitiesGeneration(devId), {
      availableModels: [],
      hasFastMode: true,
      effortLevels: [],
      permissionModes: [],
      planModeSupported: false,
    });
    await act(async () => {
      resetAgentCapabilitiesCache();
      await Promise.resolve();
    });
    expect(loadCapabilities.mock.calls.length).toBeGreaterThan(before);
  } finally {
    resetAgentCapabilitiesCache();
  }
});

const { mobileUnifiedEntries: realEntries } = await vi.importActual<typeof import('@/session/unifiedMobileModels')>('@/session/unifiedMobileModels');
function mergedAccounts(accounts: string[], onSelect = vi.fn(async () => true)) {
  test.entriesFor = (providers, agents) => realEntries(providers, agents, undefined, true);
  const parent = { id: 'auto:xai', name: 'xAI', model: 'grok-5' };
  const merged = accounts.length > 1;
  return {
    providers: accounts.map((id) => ({
      id, name: id, source: 'builtin', agents: ['codex'], auth: { method: 'oauth' }, connected: true, routing: { codex: {} },
      models: { codex: [{ id: 'xai/grok-5', name: 'Grok 5', efforts: ['medium', 'high'], defaultEffort: 'medium', supportsFastMode: true }] },
    })),
    activeModelId: 'other',
    modelMemory: draftModelMemoryFor('mac'),
    unified: {
      scope: 'user-device', agents: ['codex'], loadCapabilities: async () => ({ hasFastMode: true }), onSelect,
      modelGroups: {
        rows: [], activeRouteId: null, onSelect: vi.fn(async () => true),
        sourceRoutesPayload: {
          groups: [],
          sourceRoutes: merged ? [{ ...parent, sources: accounts.map((providerId) => ({ providerId })) }] : [],
          expandedRoutes: merged ? [{
            id: 'auto:xai:grok-5', name: 'Grok 5', parent,
            candidates: accounts.map((providerId) => ({ agentKind: 'codex' as const, providerId, model: 'xai/grok-5' })),
          }] : [],
        },
      },
    },
  };
}
const harness = {
  key: 'agy:agy',
  providerId: 'acp-plugin:agy:agy',
  name: 'Antigravity',
  availability: { state: 'available' as const },
  models: [{ id: 'gemini', displayName: 'Gemini', efforts: ['low', 'high', 'max'], defaultEffort: 'high' }],
  permissionModes: [{ id: 'ask', displayName: 'Ask' }],
  defaultPermissionMode: 'ask',
};
const studioHarness = { ...harness, deviceId: 'device-studio-mac', deviceName: 'Studio Mac' };
function withHarnesses(engines: any[], { merged = false, active = null, onSelect = vi.fn(async () => true) }: any = {}) {
  const parent = { id: 'auto:agy', name: 'Antigravity' };
  const sources = engines.map(({ providerId, deviceId }) => ({ providerId, ...(deviceId ? { agentDeviceId: deviceId } : {}) }));
  return {
    modelMemory: draftModelMemoryFor('mac'),
    unified: {
      scope: 'user-device', agents: ['codex'], loadCapabilities: async () => ({ hasFastMode: true }), onSelect: vi.fn(async () => true),
      pluginEngines: { engines, active, onSelect },
      ...(merged ? {
        modelGroups: {
          rows: [], activeRouteId: null, onSelect: vi.fn(async () => true),
          sourceRoutesPayload: {
            groups: [],
            sourceRoutes: [{ ...parent, sources }],
            expandedRoutes: [{
              id: 'auto:agy:gemini', name: 'Gemini', parent,
              candidates: sources.map((source) => ({ ...source, agentKind: 'acp' as const, model: 'gemini' })),
            }],
          },
        },
      } : {}),
    },
  };
}
const firstRow = () => test.view.groups.find((group: any) => group.key !== 'favorites').rows[0];
const harnessRows = () => test.view.pluginEngines.groups.flatMap((group: any) => group.rows);

it('keeps the settings of a merged model while its accounts disconnect, split up and come back', async () => {
  await mount(undefined, mergedAccounts(['home', 'work', 'spare']));
  await act(async () => test.view.rowQuick.onChange(firstRow(), { ...firstRow().config, effort: 'high', fast: true }));
  for (const accounts of [['home', 'work', 'spare'], ['work', 'spare'], ['spare'], ['home'], ['work', 'home']]) {
    await mount(undefined, mergedAccounts(accounts));
    expect(firstRow().entry.providerId).toBe(accounts.length > 1 ? 'sroute:auto:xai' : accounts[0]);
    expect(firstRow().config).toMatchObject({ effort: 'high', fast: true });
  }
});

it('runs a merged model on its current account when it is picked or adjusted', async () => {
  const onSelect = vi.fn(async () => true);
  const running = { agent: 'codex', providerId: 'home', modelId: 'xai/grok-5', fast: false };
  await mount(onSelect, mergedAccounts(['home', 'work'], onSelect));
  await act(async () => test.view.onSelect(firstRow()));
  expect(onSelect).toHaveBeenLastCalledWith({ ...running, effort: 'medium' }, { deviceId: null });

  const accounts = mergedAccounts(['home', 'work'], onSelect);
  await mount(onSelect, {
    ...accounts, activeModelId: running.modelId, selectedProviderId: running.providerId,
    unified: { ...accounts.unified, modelGroups: { ...accounts.unified.modelGroups, activeRouteId: 'auto:xai:grok-5' } },
  });
  expect(firstRow().selected).toBe(true);
  await act(async () => test.view.rowQuick.onChange(firstRow(), { ...firstRow().config, effort: 'high' }));
  expect(onSelect).toHaveBeenLastCalledWith({ ...running, effort: 'high' }, { deviceId: null });
});

it('remembers plugin engine effort on every computer after the picker is opened again', async () => {
  await mount(undefined, withHarnesses([harness, studioHarness]));
  await act(async () => test.view.pluginEngines.onQuickEffort(harnessRows()[0], 'max'));
  await act(async () => test.view.pluginEngines.onOptions(harnessRows()[1]));
  await act(async () => test.view.pluginEngineOptions.onChangeEffort('low'));
  await act(async () => root.unmount());
  root = createRoot(document.createElement('div'));
  await mount(undefined, withHarnesses([harness, studioHarness]));
  expect(harnessRows().map((row: any) => [row.deviceId ?? null, row.effort])).toEqual([[null, 'max'], ['device-studio-mac', 'low']]);
});

it('keeps the effort of a merged plugin engine when another account takes over', async () => {
  await mount(undefined, withHarnesses([harness, studioHarness], { merged: true }));
  const mergedRow = () => harnessRows().find((row: any) => row.providerId === 'sroute:auto:agy');
  await act(async () => test.view.pluginEngines.onQuickEffort(mergedRow(), 'max'));
  await act(async () => root.unmount());
  root = createRoot(document.createElement('div'));
  await mount(undefined, withHarnesses([studioHarness, harness], { merged: true }));
  expect(mergedRow().effort).toBe('max');
});

it.each([[true, 'low'], [false, undefined]])('remembers the effort of the running plugin engine only if the task takes it: %s', async (accepted, remembered) => {
  const running = { providerId: harness.providerId, modelId: 'gemini', effort: 'high' };
  await mount(undefined, withHarnesses([harness], { active: running, onSelect: vi.fn(async () => accepted) }));
  await act(async () => test.view.pluginEngines.onQuickEffort(harnessRows()[0], 'low'));
  expect(draftModelMemoryFor('mac').getEffort('acp', harness.providerId, 'gemini')).toBe(remembered);
});

it.each<[string, () => Promise<unknown>, () => any, () => any, Record<string, unknown>]>([
  ['a model', () => mount(), firstRow, () => test.view.rowQuick.favorite,
    { providerId: 'account', modelId: 'model', agent: 'codex', effort: 'medium' }],
  ['a model on another computer', () => mountRemote(null), () => test.view.groups.find((group: any) => group.key === remoteId).rows[0],
    () => test.view.rowQuick.favorite, { providerId: studioSource, modelId: 'model', agent: 'codex', effort: 'medium' }],
  ['a merged model', () => mount(undefined, mergedAccounts(['home', 'work'])), firstRow, () => test.view.rowQuick.favorite,
    { providerId: 'home', modelId: 'xai/grok-5', agent: 'codex', effort: 'medium' }],
  ['a plugin engine model', () => mount(undefined, withHarnesses([harness])), () => harnessRows()[0], () => test.view.pluginEngines.favorite,
    { providerId: harness.providerId, modelId: 'gemini', agent: 'claude-code', effort: 'high' }],
  ['a merged plugin engine model', () => mount(undefined, withHarnesses([harness, studioHarness], { merged: true })),
    () => harnessRows().find((row: any) => row.providerId === 'sroute:auto:agy'), () => test.view.pluginEngines.favorite,
    { providerId: harness.providerId, modelId: 'gemini', agent: 'claude-code', effort: 'high' }],
])('saves and removes %s as a favorite from its row menu', async (_name, open, row, favorite, saved) => {
  await open();
  expect(favorite().savedOf(row())).toBe(false);
  await act(async () => favorite().onToggle(row()));
  expect(test.prefs.favorites).toEqual([{ uid: expect.any(String), fast: false, ...saved }]);
  expect(favorite().savedOf(row())).toBe(true);
  await act(async () => favorite().onToggle(row()));
  expect(test.prefs.favorites).toEqual([]);
  expect(favorite().savedOf(row())).toBe(false);
});

it('offers the row menu favorite for the settings the row shows now', async () => {
  test.prefs.favorites = [{ uid: 'saved', providerId: 'account', modelId: 'model', agent: 'codex', effort: 'medium', fast: false }];
  await mount(undefined, { activeModelId: 'other', modelMemory: draftModelMemoryFor('mac') });
  expect(test.view.rowQuick.favorite.savedOf(firstRow())).toBe(true);
  await act(async () => test.view.rowQuick.onChange(firstRow(), { ...firstRow().config, effort: 'high' }));
  expect(test.view.rowQuick.favorite.savedOf(firstRow())).toBe(false);
  await act(async () => test.view.rowQuick.favorite.onToggle(firstRow()));
  expect(test.prefs.favorites.map((item: any) => item.effort)).toEqual(['medium', 'high']);
});

it.each<[string, () => Record<string, unknown>, () => any, () => any, Record<string, unknown>]>([
  ['model', () => mergedAccounts(['home', 'work']), firstRow, () => test.view.rowQuick.favorite,
    { providerId: 'work', modelId: 'grok-5', agent: 'codex', effort: 'medium' }],
  ['plugin engine model', () => withHarnesses([harness, studioHarness], { merged: true }),
    () => harnessRows().find((row: any) => row.providerId === 'sroute:auto:agy'), () => test.view.pluginEngines.favorite,
    { providerId: `agent-device-favorite:["device-studio-mac","${harness.providerId}"]`, modelId: 'gemini', agent: 'claude-code', effort: 'high' }],
])('recognizes a merged %s saved under another of its accounts', async (_name, extra, row, favorite, saved) => {
  test.prefs.favorites = [{ uid: 'saved', fast: false, ...saved }];
  await mount(undefined, extra());
  expect(favorite().savedOf(row())).toBe(true);
  await act(async () => favorite().onToggle(row()));
  expect(test.prefs.favorites).toEqual([]);
});

it.each([
  ['the same account', 'home'],
  ['another account', 'work'],
])('rejects editing a merged favorite onto a configuration already saved under %s', async (_name, otherAccount) => {
  const saved = { fast: false, agent: 'codex', modelId: 'xai/grok-5' };
  const edited = { ...saved, uid: 'edited', providerId: 'home', effort: 'medium' };
  const other = { ...saved, uid: 'other', providerId: otherAccount, effort: 'high' };
  test.prefs.favorites = [edited, other];
  await mount(undefined, mergedAccounts(['home', 'work']));
  const favorites = test.view.groups.find((group: any) => group.key === 'favorites').rows;
  const row = favorites.find((item: any) => item.favorite?.uid === 'edited');
  await act(async () => test.view.onOptions(row));
  await act(async () => test.view.options.onEditFavorite());
  await act(async () => test.view.options.onChange({ ...test.view.options.row.config, effort: 'high' }));
  await act(async () => test.view.options.onSaveEdit());
  expect(test.view.error).toBe('models.unified.favoriteExists');
  expect(test.prefs.favorites).toEqual([edited, other]);
});

it('leaves favorites out of the row menus until they are ready', async () => {
  test.favoritesReady = false;
  await mount(undefined, withHarnesses([harness]));
  expect(test.view.rowQuick.favorite).toBeUndefined();
  expect(test.view.pluginEngines.favorite).toBeUndefined();
  test.favoritesReady = true;
  await mount(undefined, withHarnesses([harness]));
  expect(test.view.rowQuick.favorite.savedOf(firstRow())).toBe(false);
  expect(test.view.pluginEngines.favorite.savedOf(harnessRows()[0])).toBe(false);
});
