// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement, Fragment, useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { createRoot } from 'react-dom/client';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { getRemoteSessionPreviewCollapse, type RemoteAutomationSessionGroup } from '@cindy/maker-shared/session-list';
import { createHomeSearchSessionFilter } from '@/session/conversationSearch';
import { buildMobileHomePresentation, type MobileHomeProjectGroup, type MobileHomeSessionLike } from '@/session/mobileHome';
import { getHomeViewSession, useRetainedHomeState } from '@/session/homeViewSession';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';

const source = ts.createSourceFile('HomeSurface.tsx', readFileSync(
  resolve(process.cwd(), 'src/session/HomeSurface.tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function initializer(name: string): string {
  let result = '';
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name && node.initializer) {
      result = node.initializer.getText(source);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!result) throw new Error(`Missing ${name}`);
  return result;
}

function jsxAttribute(tag: string, name: string): string {
  let result = '';
  function visit(node: ts.Node) {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(source) === tag) {
      const attr = node.attributes.properties.find((property): property is ts.JsxAttribute =>
        ts.isJsxAttribute(property) && property.name.getText(source) === name);
      if (attr?.initializer && ts.isJsxExpression(attr.initializer)) result = attr.initializer.expression?.getText(source) ?? '';
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!result) throw new Error(`Missing ${tag}.${name}`);
  return result;
}

function projectPreviewLimit(): string {
  const row = source.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === 'ProjectRow');
  let result = '';
  function visit(node: ts.Node) {
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'limit') result = node.initializer.getText(source);
    ts.forEachChild(node, visit);
  }
  if (row) visit(row);
  if (!result) throw new Error('Missing project preview limit');
  return result;
}

function openProjectAction(filtered: boolean, project: MobileHomeProjectGroup, sharedSetter?: Dispatch<SetStateAction<string[]>>) {
  let expanded: string[] = [];
  let collapsed = [project.key];
  const guardedPush = vi.fn();
  const swipeRegistry = { closeOpenRow: vi.fn() };
  const setExpandedSearchProjects = sharedSetter ?? ((update: (value: string[]) => string[]) => { expanded = update(expanded); });
  const setCollapsedProjectKeys = (update: (value: string[]) => string[]) => { collapsed = update(collapsed); };
  const code = ts.transpileModule(`const action = ${initializer('openProjectSessions')};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const action = new Function('useCallback', 'guardedPush', 'listStatus', 'swipeRegistry', 'filterWithoutQuery',
    'runDisclosure', 'setExpandedSearchProjects', 'setCollapsedProjectKeys', `${code}\nreturn action;`)(
    (callback: unknown) => callback, guardedPush, 'active', swipeRegistry, filtered,
    (apply: () => void) => apply(), setExpandedSearchProjects, setCollapsedProjectKeys,
  ) as (project: MobileHomeProjectGroup, search?: boolean) => void;
  return { action, guardedPush, expanded: () => expanded, collapsed: () => collapsed };
}

// #4605 review / unit: click the production project action after empty-query
// engine + activity filters. Earlier projection tests never followed View all.
// Minimal failure: six matching old-enough rows plus one nonmatching engine.
// Single-file validation: 2.78s.
it('expands the already filtered project instead of opening an unfiltered device page', () => {
  const now = Date.now();
  const recent = new Date(now - 2 * 86400000).toISOString();
  const old = new Date(now - 10 * 86400000).toISOString();
  const make = (id: string, agentKind: string, updatedAt: string): MobileHomeSessionLike => ({
    id, title: id, agentKind, model: 'x', status: 'active', createdAt: updatedAt, updatedAt,
    userSendAt: updatedAt, deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio',
    workingDir: '/repo', workspaceKind: 'project',
  });
  const sessions = [...Array.from({ length: 6 }, (_, index) => make(`match-${index}`, 'codex', recent)),
    make('other-engine', 'cc', recent), make('too-old', 'codex', old)];
  const project = buildMobileHomePresentation({
    sessions, searchQuery: '', statusFilter: 'active',
    sessionFilter: createHomeSearchSessionFilter([{ deviceId: 'dev-a', deviceName: 'Studio', reachable: false }],
      { agentKind: 'codex', lastActivity: '3d', status: 'active' }, now, { projects: 'all' }),
  }).projects[0]!;
  expect(project.sessions.map(item => item.session.id).sort()).toEqual(
    Array.from({ length: 6 }, (_, index) => `match-${index}`).sort(),
  );
  expect(getRemoteSessionPreviewCollapse(project.sessions, { limit: 5, nowMs: now }).hiddenCount).toBe(1);

  const entry = openProjectAction(true, project);
  entry.action(project);
  expect(entry.guardedPush).not.toHaveBeenCalled();
  expect(entry.collapsed()).toEqual([]);
  const item = { kind: 'project', project };
  const showAllFilteredProject = new Function('filterWithoutQuery', 'isFolderHomeRow', 'item', 'expandedSearchProjects',
    `return (${jsxAttribute('HomeListRow', 'showAllFilteredProject')});`)(true, () => true, item, entry.expanded());
  const showAll = new Function('item', 'showAllDialogue', 'showAllFilteredProject',
    `return (${jsxAttribute('ProjectRow', 'showAll')});`)(item, false, showAllFilteredProject);
  const limit = new Function('showAll', 'project', 'PROJECT_PREVIEW_LIMIT',
    `return (${projectPreviewLimit()});`)(showAll, project, 5);
  const visible = getRemoteSessionPreviewCollapse(project.sessions, { limit, nowMs: now });
  expect(visible.visibleItems.map(row => row.session.id).sort()).toEqual(project.sessions.map(row => row.session.id).sort());
  expect(visible.hiddenCount).toBe(0);
});

// #4605 review / unit: the real Home state initializer and View all action
// must hand the expanded project from the page to the separately mounted sidebar.
it('keeps a filtered project expanded across the Home page and task sidebar', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  setMobileAuthOwner(null); setMobileAuthOwner('filtered-project-handoff');
  const container = document.createElement('div');
  const root = createRoot(container);
  const stateCode = ts.transpileModule(
    `const value = ${initializer('[expandedSearchProjects, setExpandedSearchProjects]')};`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const useProductionExpansion = new Function('useState', 'useRetainedHomeState', 'viewSession',
    `${stateCode}\nreturn value;`) as (state: typeof useState, retained: typeof useRetainedHomeState,
      session: ReturnType<typeof getHomeViewSession>) => [string[], Dispatch<SetStateAction<string[]>>];
  let resetEffect = '';
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect'
      && node.getText(source).includes('setExpandedSearchProjects')) resetEffect = node.getText(source);
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!resetEffect) throw new Error('Missing filtered project reset effect');
  const runResetEffect = new Function('useEffect', 'filterWithoutQuery', 'setExpandedSearchProjects', `${resetEffect};`);
  const values: Record<string, string[]> = {};
  let setPageExpanded: Dispatch<SetStateAction<string[]>>;
  function Probe({ label, filtered }: { label: string; filtered: boolean }) {
    const [expanded, setExpanded] = useProductionExpansion(useState, useRetainedHomeState, getHomeViewSession()) as
      [string[], Dispatch<SetStateAction<string[]>>];
    runResetEffect(useEffect, filtered, setExpanded);
    values[label] = expanded;
    if (label === 'page') setPageExpanded = setExpanded;
    return null;
  }
  const render = (filtered: boolean, sidebar: boolean) => root.render(createElement(Fragment, null,
    createElement(Probe, { key: 'page', label: 'page', filtered }),
    sidebar ? createElement(Probe, { key: 'sidebar', label: 'sidebar', filtered }) : null,
  ));
  const project = { key: 'dev-a:/repo', deviceId: 'dev-a' } as MobileHomeProjectGroup;
  try {
    await act(async () => render(true, false));
    await act(async () => openProjectAction(true, project, setPageExpanded).action(project));
    expect(values.page).toEqual([project.key]);
    await act(async () => render(true, true));
    expect(values.sidebar).toEqual([project.key]);
    await act(async () => render(false, true));
    expect(values.page).toEqual([]);
    expect(values.sidebar).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    setMobileAuthOwner(null);
  }
});

it('keeps project navigation for an unfiltered list and for project search', () => {
  const project = { key: 'p', deviceId: 'dev-a', deviceName: 'Studio', title: 'repo', workingDir: '/repo' } as MobileHomeProjectGroup;
  const normal = openProjectAction(false, project);
  normal.action(project);
  expect(normal.guardedPush).toHaveBeenCalledWith(expect.objectContaining({
    pathname: '/devices/[deviceId]', params: expect.objectContaining({ statusFilter: 'active', workingDir: '/repo' }),
  }));
  const search = openProjectAction(true, project);
  search.action(project, true);
  expect(search.guardedPush).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({ search: '1' }) }));
});

// #4605 review / unit: View all must keep an automation group's filtered runs.
// Minimal failure: six matching runs and one older run with the same group key.
it('expands filtered automation runs in place without adding excluded runs', () => {
  const now = Date.now();
  const make = (id: string, daysAgo: number): MobileHomeSessionLike => {
    const date = new Date(now - daysAgo * 86400000).toISOString();
    return {
      id, title: '[Schedule] Daily', source: 'scheduler', agentKind: 'codex', model: 'x', status: 'active',
      createdAt: date, updatedAt: date, userSendAt: date, deviceLinkDeviceId: 'dev-a',
      deviceLinkDeviceName: 'Studio', workingDir: '/repo', workspaceKind: 'project',
    };
  };
  const sessions = [...Array.from({ length: 6 }, (_, index) => make(`match-${index}`, 2)), make('too-old', 10)];
  const project = buildMobileHomePresentation({
    sessions, searchQuery: '', statusFilter: 'active', now,
    sessionFilter: createHomeSearchSessionFilter([{ deviceId: 'dev-a', deviceName: 'Studio', reachable: false }],
      { agentKind: 'codex', lastActivity: '3d', status: 'active' }, now, { projects: 'all' }),
  }).projects[0]!;
  const group = project.sessions[0]!.automationGroup!;
  expect(group.items.map(item => item.session.id).sort()).toEqual(
    Array.from({ length: 6 }, (_, index) => `match-${index}`).sort(),
  );
  expect(getRemoteSessionPreviewCollapse(group.items, { limit: 5, nowMs: now }).hiddenCount).toBe(1);

  const guardedPush = vi.fn();
  let expanded: string[] = [];
  const setExpandedSearchAutomationGroups = (update: (current: string[]) => string[]) => { expanded = update(expanded); };
  const code = ts.transpileModule(`const action = ${initializer('openAutomationGroup')};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const createAction = (filtered: boolean) => new Function('useCallback', 'guardedPush', 't', 'filterWithoutQuery', 'runDisclosure',
    'setExpandedSearchAutomationGroups', 'remoteSessionStore', 'deviceDisplayName', 'setError', `${code}\nreturn action;`)(
    (callback: unknown) => callback, guardedPush, (key: string) => key, filtered, (apply: () => void) => apply(),
    setExpandedSearchAutomationGroups, { getSessionDeviceId: () => 'dev-a' }, () => 'Studio', vi.fn(),
  ) as (group: RemoteAutomationSessionGroup) => void;
  createAction(true)(group);
  expect(guardedPush).not.toHaveBeenCalled();
  expect(expanded).toEqual([group.key]);

  const children = source.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === 'AutomationGroupChildren');
  let limitExpression = '';
  function visit(node: ts.Node) {
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'limit') limitExpression = node.initializer.getText(source);
    ts.forEachChild(node, visit);
  }
  if (children) visit(children);
  const limit = new Function('expandedFilteredAutomationGroups', 'group', 'PROJECT_PREVIEW_LIMIT',
    `return (${limitExpression});`)(new Set(expanded), group, 5);
  const visible = getRemoteSessionPreviewCollapse(group.items, { limit, nowMs: now });
  expect(visible.hiddenCount).toBe(0);
  expect(visible.visibleItems.map(item => item.session.id).sort()).toEqual(group.items.map(item => item.session.id).sort());

  const estimate = source.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === 'estimateHomeProjectChildHeight');
  limitExpression = '';
  if (estimate) visit(estimate);
  const estimatedLimit = new Function('expandedFilteredAutomationGroups', 'group', 'PROJECT_PREVIEW_LIMIT',
    `return (${limitExpression});`)(new Set(expanded), group, 5);
  expect(estimatedLimit).toBe(limit);

  createAction(false)(group);
  expect(guardedPush).toHaveBeenCalledWith(expect.objectContaining({
    pathname: '/devices/[deviceId]', params: expect.objectContaining({ automationGroupKey: group.baseKey }),
  }));
});
