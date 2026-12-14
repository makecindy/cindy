import { describe, expect, it } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import type { InstalledGhost } from '../../../../shared/ghost';
import {
  buildTabAvailabilities,
  mergeAvailableTabOrder,
  projectAvailableTabs,
} from '../tabAvailability';
import type { TabState } from '../types';
const tabs = [
  { id: 'file', kind: 'file-browser', state: null },
  { id: 'old', kind: 'ios-simulator', state: { instanceId: 'unused' } },
  { id: 'sub', kind: 'subagents', state: null },
] as unknown as TabState[];
const affected = {
  manifest: { id: 'ios-simulator' },
  enabled: false,
  retirement: { id: 'embedded-ios-simulator', eligible: true, unread: true },
} as InstalledGhost;
describe('sidebar availability', () => {
  it('waits for ownership before restoring Review for guests, owners and paired devices', () => {
    const files = tabs[0]!;
    const review: TabState = { ...files, id: 'git', kind: 'review' };
    const project = (deviceLinkDeviceId?: string | null) => projectAvailableTabs(
      [files, review], review.id,
      buildTabAvailabilities({ installedGhosts: [], remoteHostId: null, deviceLinkDeviceId }).session,
    );
    expect(project(undefined)).toEqual({ tabs: [files], activeTabId: files.id });
    for (const owner of [null, 'paired-device', sharedTaskHostPeer('task', 'owner-device')]) {
      expect(project(owner)).toEqual({ tabs: [files, review], activeTabId: review.id });
    }
  });
  it('hides plugin-view tabs whose plugin is gone or disabled, only when the local plugin list is given', () => {
    const pluginTabs = [
      { id: 'view-a', kind: 'plugin-view', state: { instanceId: 'alpha' } },
      { id: 'view-b', kind: 'plugin-view', state: { instanceId: 'beta' } },
      { id: 'view-c', kind: 'plugin-view', state: { instanceId: 'gone' } },
    ] as unknown as TabState[];
    const alpha = { manifest: { id: 'alpha', panel: { html: 'p.html' } }, enabled: true } as InstalledGhost;
    const beta = { manifest: { id: 'beta', mainView: { html: 'm.html' } }, enabled: false } as InstalledGhost;
    const visible = projectAvailableTabs(pluginTabs, 'view-b', {
      installedGhosts: [],
      subagentsAvailable: true,
      pluginViewGhosts: [alpha, beta],
    });
    expect(visible.tabs.map((tab) => tab.id)).toEqual(['view-a']);
    expect(visible.activeTabId).toBe('view-a');
    expect(
      projectAvailableTabs(pluginTabs, null, { installedGhosts: [], subagentsAvailable: true }).tabs,
    ).toHaveLength(3);
  });
  it('hides plugin-task tabs whose plugin is gone, disabled or no longer has a task page', () => {
    const taskTabs = [
      { id: 'task-a', kind: 'plugin-task', state: { instanceId: 'alpha' } },
      { id: 'task-b', kind: 'plugin-task', state: { instanceId: 'beta' } },
      { id: 'task-c', kind: 'plugin-task', state: { instanceId: 'gamma' } },
      { id: 'task-d', kind: 'plugin-task', state: { instanceId: 'gone' } },
    ] as unknown as TabState[];
    const alpha = { manifest: { id: 'alpha', taskView: { html: 't.html' } }, enabled: true } as InstalledGhost;
    const beta = { manifest: { id: 'beta', taskView: { html: 't.html' } }, enabled: false } as InstalledGhost;
    const gamma = { manifest: { id: 'gamma', mainView: { html: 'm.html' } }, enabled: true } as InstalledGhost;
    expect(
      projectAvailableTabs(taskTabs, 'task-b', { installedGhosts: [alpha, beta, gamma], subagentsAvailable: true }).tabs.map((tab) => tab.id),
    ).toEqual(['task-a']);
    expect(projectAvailableTabs(taskTabs, null, { installedGhosts: [], subagentsAvailable: true }).tabs).toEqual([]);
  });
  it('keeps only remote-capable plugin task pages for a task on another computer', () => {
    const taskTabs = [
      { id: 'task-sim', kind: 'plugin-task', state: { instanceId: 'sim' } },
      { id: 'task-notes', kind: 'plugin-task', state: { instanceId: 'notes' } },
    ] as unknown as TabState[];
    const sim = {
      manifest: { id: 'sim', taskView: { html: 't.html', remote: true } },
      enabled: true,
    } as InstalledGhost;
    const notes = { manifest: { id: 'notes', taskView: { html: 't.html' } }, enabled: true } as InstalledGhost;
    const visible = (remoteHostId: string | null, deviceLinkDeviceId: string | null | undefined) =>
      projectAvailableTabs(
        taskTabs,
        null,
        buildTabAvailabilities({
          installedGhosts: [sim, notes],
          remoteHostId,
          deviceLinkDeviceId,
          subagentsAvailable: true,
        }).session,
      ).tabs.map((tab) => tab.id);
    expect(visible(null, null)).toEqual(['task-sim', 'task-notes']);
    expect(visible(null, 'other-computer')).toEqual(['task-sim']);
    expect(visible('ssh-host', null)).toEqual([]);
    expect(visible(null, undefined)).toEqual(['task-sim', 'task-notes']);
  });
  it('filters persisted Cindy Make tabs when the product is disabled', () => {
    const cindyTabs = [
      { id: 'file', kind: 'file-browser', state: null },
      { id: 'make', kind: 'cindy-make', state: null },
    ] as unknown as TabState[];
    const visible = projectAvailableTabs(cindyTabs, 'make', { installedGhosts: [], subagentsAvailable: true });
    expect(visible.tabs.map((tab) => tab.id)).toEqual(['file']);
    expect(visible.activeTabId).toBe('file');
  });
  it.each([true, false])('preserves an installed plugin old tab (migration eligible=%s)', (eligible) => {
    const visible = projectAvailableTabs(tabs, 'old', {
      installedGhosts: [{
        ...affected,
        retirement: { ...affected.retirement!, eligible, unread: eligible },
      }],
      subagentsAvailable: true,
    });
    expect(visible.activeTabId).toBe('old');
    expect(visible.tabs[1]).toMatchObject({
      id: 'old',
      kind: 'retired-feature',
      state: { pluginId: 'ios-simulator' },
    });
    expect(tabs[1].kind).toBe('ios-simulator');
  });
  it('does not show retired tabs to users without an affected install', () => {
    expect(
      projectAvailableTabs(tabs, 'old', { installedGhosts: [], subagentsAvailable: true }),
    ).toMatchObject({ activeTabId: 'file', tabs: [tabs[0], tabs[2]] });
  });
  it('preserves the separate Subagents eligibility and hidden ordering', () => {
    const availability = { installedGhosts: [affected], subagentsAvailable: false };
    expect(projectAvailableTabs(tabs, 'sub', availability).tabs.map((t) => t.id)).toEqual([
      'file',
      'old',
    ]);
    expect(mergeAvailableTabOrder(tabs, ['old', 'file'], availability)).toEqual([
      'old',
      'file',
      'sub',
    ]);
    expect(mergeAvailableTabOrder(tabs, ['file'], availability)).toEqual(['file', 'old', 'sub']);
  });
});

it('keeps resource task views local while preserving the same plugin remote task page', () => {
  const ghost = { enabled:true, dir:'/fixture/planner', uiCapabilityApproved:true,
    approval:{state:'approved',revision:'one'}, manifest:{id:'planner',name:'Planner',mcpApps:{
      ui:{resources:[{uri:'ui://board',file:'board.html'}],tools:{}},
      host:{views:[{id:'board',title:'Board',resourceUri:'ui://board',scope:'task'}]},
    }} } as unknown as InstalledGhost;

  const resource = {id:'resource',kind:'plugin-task',state:{instanceId:'planner',resourceViewId:'board'}} as unknown as TabState;
  const legacy = {id:'legacy',kind:'plugin-task',state:{instanceId:'planner'}} as unknown as TabState;
  const visible = (deviceLinkDeviceId:string|null|undefined,remoteHostId:string|null=null) => projectAvailableTabs([resource,legacy],null,buildTabAvailabilities({installedGhosts:[ghost],remoteHostId,deviceLinkDeviceId,subagentsAvailable:true}).session).tabs.map(tab=>tab.id);
  expect(visible(null)).toEqual(['resource']);
  ghost.manifest.taskView = {html:'task.html',remote:true};
  expect(visible(null)).toEqual(['resource','legacy']);
  expect(visible('remote')).toEqual(['legacy']);
  expect(visible(undefined)).toEqual(['legacy']);
  expect(visible(null,'ssh')).toEqual([]);
});
