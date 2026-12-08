import { expect, it } from 'vitest';
import { rightSidebarExpansionReady, rightSidebarRetractOnUnready } from '../rightSidebarReadiness';

const ready = {
  windowLoaded: true,
  detached: false,
  taskSidebarAvailable: false,
  tabsRestored: false,
  globalViewAvailable: false,
};

it('treats a task-free global view as ready without waiting for a restore', () => {
  expect(rightSidebarExpansionReady({ ...ready, globalViewAvailable: true })).toBe(true);
});

it('keeps the bootstrap gate while a task sidebar waits for its remembered state', () => {
  expect(
    rightSidebarExpansionReady({ ...ready, taskSidebarAvailable: true, globalViewAvailable: true }),
  ).toBe(false);
  expect(
    rightSidebarExpansionReady({
      ...ready,
      taskSidebarAvailable: true,
      tabsRestored: true,
      globalViewAvailable: true,
    }),
  ).toBe(true);
});

it('is never ready before main reports the pane state or while detached', () => {
  expect(
    rightSidebarExpansionReady({ ...ready, windowLoaded: false, globalViewAvailable: true }),
  ).toBe(false);
  expect(rightSidebarExpansionReady({ ...ready, detached: true, globalViewAvailable: true })).toBe(
    false,
  );
  expect(rightSidebarExpansionReady(ready)).toBe(false);
});

it('keeps the window width through a task-to-task loading gap', () => {
  expect(
    rightSidebarRetractOnUnready({
      settingsRoute: false,
      detached: false,
      collapsed: false,
      lastNamedGlobalPageClosed: false,
      taskSessionRoute: true,
    }),
  ).toBe(false);
});

it('still retracts when leaving the task route, detaching or opening settings', () => {
  const base = {
    settingsRoute: false,
    detached: false,
    collapsed: false,
    lastNamedGlobalPageClosed: false,
    taskSessionRoute: false,
  };
  expect(rightSidebarRetractOnUnready(base)).toBe(true);
  expect(rightSidebarRetractOnUnready({ ...base, settingsRoute: true, taskSessionRoute: true })).toBe(true);
  expect(rightSidebarRetractOnUnready({ ...base, detached: true, taskSessionRoute: true })).toBe(true);
});

it('keeps the window rect when the last global tab auto-collapses', () => {
  expect(
    rightSidebarRetractOnUnready({
      settingsRoute: false,
      detached: false,
      collapsed: false,
      lastNamedGlobalPageClosed: true,
      taskSessionRoute: false,
    }),
  ).toBe(false);
  expect(
    rightSidebarRetractOnUnready({
      settingsRoute: false,
      detached: false,
      collapsed: true,
      lastNamedGlobalPageClosed: false,
      taskSessionRoute: false,
    }),
  ).toBe(false);
});
