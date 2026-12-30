import { beforeEach, expect, it, vi } from 'vitest';

import { __testing as authTesting } from '@/auth/authOwnerGeneration';
import type { HostExpandedCandidate, HostExpandedRoute } from '@/session/coldStartProjectionTypes';
import * as phoneMemory from '@/session/draftModelMemory';
import { mergedModelMemory, modelSourceOf, rememberModelChoice, routeContainsModel } from '@/session/mergedModelMemory';
import type { MobileModelMemoryAccessors } from '@/session/modelMemoryStore';
import * as otherComputerMemory from '@/session/remoteAgentModelMemory';
import { __resetForTest as resetSessionModelMemory, makeSessionModelMemory } from '@/session/sessionModelMemory';

const disk = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => disk.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { disk.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { disk.delete(key); }),
  },
}));

const home: HostExpandedCandidate = { agentKind: 'codex', providerId: 'home', model: 'gpt-6' };
const work: HostExpandedCandidate = { agentKind: 'codex', providerId: 'work', model: 'gpt-6-work' };
const spare: HostExpandedCandidate = { agentKind: 'codex', providerId: 'spare', model: 'gpt-6-spare' };
const studio: HostExpandedCandidate = { agentKind: 'cc', providerId: 'studio', model: 'gpt-6', agentDeviceId: 'studio-mac' };
const plugin: HostExpandedCandidate = { agentKind: 'acp', providerId: 'acp-plugin:agy', model: 'gpt-6' };

const onMac = () => phoneMemory.draftModelMemoryFor('mac');
const memoryAt = (local: () => MobileModelMemoryAccessors) => (agentDeviceId: string | null) =>
  agentDeviceId ? otherComputerMemory.remoteAgentModelMemoryFor(agentDeviceId) : local();
const routeOf = (candidates: HostExpandedCandidate[]): HostExpandedRoute => ({
  id: 'merged:gpt-6', name: 'GPT-6', parent: { id: 'merged', name: 'OpenAI' }, candidates,
});
function merged(candidates: HostExpandedCandidate[], local = onMac) {
  const current = modelSourceOf(candidates[0]!);
  const memory = mergedModelMemory(() => ({ current, route: routeOf(candidates) }), memoryAt(local));
  const id = [current.agent, 'sroute:merged', 'gpt-6'] as const;
  return {
    effort: () => memory.getEffort(...id),
    fast: () => memory.getFast(...id),
    setEffort: (effort: string) => memory.setEffort(...id, effort),
    setFast: (fast: boolean) => memory.setFast(...id, fast),
    reset: (effort: string, fast: boolean) => { memory.clearEffort(...id, effort); memory.clearFast(...id, fast); },
  };
}
const effortOf = (candidate: HostExpandedCandidate) => {
  const source = modelSourceOf(candidate);
  return memoryAt(onMac)(source.agentDeviceId).getEffort(source.agent, source.providerId, source.modelId);
};
async function restartApp() {
  await phoneMemory.__flushForTest();
  phoneMemory.__resetForTest();
  await phoneMemory.hydrateDraftModelMemory();
}

beforeEach(() => {
  disk.clear();
  authTesting.reset();
  phoneMemory.__resetForTest();
  otherComputerMemory.__resetForTest();
  resetSessionModelMemory();
});

it('keeps the chosen settings whichever account takes over', () => {
  merged([home, work, studio]).setEffort('high');
  merged([home, work, studio]).setFast(true);
  for (const connected of [[work, studio], [studio], [home], [studio, home, work]]) {
    expect(merged(connected).effort()).toBe('high');
    expect(merged(connected).fast()).toBe(true);
  }
  expect([home, work, studio].map(effortOf)).toEqual(['high', 'high', 'high']);
});

it('follows the most recent change on any account, also after the app restarts', async () => {
  const pool = merged([home, work]);
  onMac().setEffort('codex', 'home', 'gpt-6', 'low');
  onMac().setEffort('codex', 'work', 'gpt-6-work', 'high');
  expect(pool.effort()).toBe('high');
  onMac().setEffort('codex', 'home', 'gpt-6', 'low');
  expect(pool.effort()).toBe('low');
  await restartApp();
  expect(pool.effort()).toBe('low');
});

it('counts a new change as the latest even if the phone clock was set back', async () => {
  disk.set(phoneMemory.__storageKeyFor(''), JSON.stringify({
    mac: { 'codex:home': { effortByModel: { 'gpt-6': 'low' }, effortChangedAt: { 'gpt-6': Date.now() + 86_400_000 } } },
  }));
  await phoneMemory.hydrateDraftModelMemory();
  onMac().setEffort('codex', 'work', 'gpt-6-work', 'high');
  expect(merged([home, work]).effort()).toBe('high');
});

it('counts changes made before the stored settings were read as the latest, in the order they were made', async () => {
  disk.set(phoneMemory.__storageKeyFor(''), JSON.stringify({
    mac: { 'codex:home': { effortByModel: { 'gpt-6': 'low' }, effortChangedAt: { 'gpt-6': Date.now() + 86_400_000 } } },
  }));
  onMac().setEffort('codex', 'work', 'gpt-6-work', 'medium');
  onMac().setEffort('codex', 'spare', 'gpt-6-spare', 'high');
  await phoneMemory.hydrateDraftModelMemory();
  expect(merged([home, work]).effort()).toBe('medium');
  expect(merged([home, work, spare]).effort()).toBe('high');
  await phoneMemory.__flushForTest();
  phoneMemory.__resetForTest();
  await phoneMemory.hydrateDraftModelMemory();
  expect(merged([home, work, spare]).effort()).toBe('high');
});

it('uses settings saved by earlier versions until the next change', async () => {
  disk.set(phoneMemory.__storageKeyFor(''), JSON.stringify({
    mac: { 'codex:work': { effortByModel: { 'gpt-6-work': 'low' }, fastByModel: { 'gpt-6-work': true } } },
  }));
  await phoneMemory.hydrateDraftModelMemory();
  const pool = merged([home, work]);
  expect([pool.effort(), pool.fast()]).toEqual(['low', true]);
  onMac().setEffort('codex', 'home', 'gpt-6', 'high');
  expect([pool.effort(), pool.fast()]).toEqual(['high', true]);
});

it('leaves out accounts turned off in the merged provider', () => {
  onMac().setEffort('codex', 'work', 'gpt-6-work', 'low');
  const pool = merged([home, { ...work, off: true }]);
  expect(pool.effort()).toBeUndefined();
  pool.setEffort('high');
  expect(effortOf(work)).toBe('low');
});

it('keeps plugin engine accounts and built-in accounts apart', () => {
  merged([home, plugin]).setEffort('high');
  expect(effortOf(plugin)).toBeUndefined();
  merged([plugin, home]).setEffort('low');
  expect([effortOf(plugin), effortOf(home)]).toEqual(['low', 'high']);
});

it('resets every account but tells the computer only about the current one', () => {
  const send = vi.fn();
  const task = makeSessionModelMemory('mac', send);
  const pool = merged([home, work], () => task);
  pool.setEffort('high');
  pool.setFast(true);
  pool.reset('medium', false);
  expect([home, work].map(effortOf)).toEqual([undefined, undefined]);
  expect([pool.effort(), pool.fast()]).toEqual([undefined, undefined]);
  expect(send.mock.calls).toEqual([
    ['codex', 'home', 'gpt-6', { effort: 'high' }],
    ['codex', 'home', 'gpt-6', { fast: true }],
    ['codex', 'home', 'gpt-6', { effort: 'medium' }],
    ['codex', 'home', 'gpt-6', { fast: false }],
  ]);
});

it.each<[string, HostExpandedRoute | null, (string | undefined)[]]>([
  ['shares it with the merged provider it belongs to', routeOf([home, work]), ['high', 'high']],
  ['keeps it to itself outside the merged provider', routeOf([work]), ['high', undefined]],
  ['keeps it to itself while turned off there', routeOf([{ ...home, off: true }, work]), ['high', undefined]],
  ['keeps it to itself without a merged provider', null, ['high', undefined]],
])('a choice made for one account %s', (_name, route, expected) => {
  rememberModelChoice(modelSourceOf(home), route, memoryAt(onMac), { effort: 'high' });
  expect([home, work].map(effortOf)).toEqual(expected);
  expect(onMac().getFast('codex', 'home', 'gpt-6')).toBeUndefined();
});

it('checks whether a route contains the requested model before merging its memories', () => {
  expect(routeContainsModel(routeOf([home, work]), { agent: 'codex', providerId: 'home', modelId: 'gpt-6', agentDeviceId: null })).toBe(true);
  expect(routeContainsModel(routeOf([home, work]), { agent: 'codex', providerId: 'spare', modelId: 'gpt-6', agentDeviceId: null })).toBe(false);
  expect(routeContainsModel(routeOf([{ ...home, off: true }]), { agent: 'codex', providerId: 'home', modelId: 'gpt-6', agentDeviceId: null })).toBe(false);
  expect(routeContainsModel(routeOf([{ ...home, agentDeviceId: 'studio-mac' }]), { agent: 'codex', providerId: 'home', modelId: 'gpt-6', agentDeviceId: null })).toBe(false);
  expect(routeContainsModel(routeOf([{ ...home, agentDeviceId: 'studio-mac' }]), { agent: 'codex', providerId: 'home', modelId: 'gpt-6', agentDeviceId: 'studio-mac' })).toBe(true);
});
