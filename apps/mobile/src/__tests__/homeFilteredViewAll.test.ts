import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { getRemoteSessionPreviewCollapse } from '@cindy/maker-shared/session-list';
import { createHomeSearchSessionFilter } from '@/session/conversationSearch';
import { buildMobileHomePresentation, type MobileHomeProjectGroup, type MobileHomeSessionLike } from '@/session/mobileHome';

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

function openProjectAction(filtered: boolean, project: MobileHomeProjectGroup) {
  let expanded: string[] = [];
  let collapsed = [project.key];
  const guardedPush = vi.fn();
  const swipeRegistry = { closeOpenRow: vi.fn() };
  const setExpandedSearchProjects = (update: (value: string[]) => string[]) => { expanded = update(expanded); };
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
