import { EventEmitter } from 'node:events';
import type { Page } from 'playwright-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../_generated/extension/src/browser/playwright-core.runtime.js', () => ({
  playwrightCore: { chromium: { connectOverCDP: vi.fn(() => { throw new Error('unexpected connect'); }) } },
}));

const routePage = vi.hoisted(() => ({ current: undefined as unknown }));
const operation = vi.hoisted(() => ({ run: undefined as undefined | (() => void) }));

vi.mock('../_generated/extension/src/browser/pw-ai-module.js', () => ({
  getPwAiModule: async () => {
    const session = await import('../_generated/extension/src/browser/pw-session.js');
    const known: Record<string, unknown> = {
      getPageForTargetId: async () => routePage.current,
      ...('prepareUserClosedDialogRetirementOnPage' in session
        ? { prepareUserClosedDialogRetirementOnPage: session.prepareUserClosedDialogRetirementOnPage }
        : {}),
    };
    return new Proxy(known, {
      get: (target, key) => (key === 'then' ? undefined : target[key as string] ?? (async () => {
        operation.run?.();
        return {};
      })),
    });
  },
}));

vi.mock('../_generated/extension/src/browser/pw-session.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../_generated/extension/src/browser/pw-session.js')>(),
  getPageForTargetId: vi.fn(),
}));

import { armDialogViaPlaywright } from '../_generated/extension/src/browser/pw-tools-core.downloads.js';
import {
  getPageForTargetId,
  createObservedDialogAbortSignalForPage,
  ensurePageState,
  getObservedBrowserStateForPage,
  respondToObservedDialogOnPage,
} from '../_generated/extension/src/browser/pw-session.js';
import { registerBrowserAgentRoutes } from '../_generated/extension/src/browser/routes/agent.js';
import type { BrowserRouteHandler } from '../_generated/extension/src/browser/routes/types.js';

function fixture() {
  const events = new EventEmitter();
  const page = events as unknown as Page;
  ensurePageState(page);
  routePage.current = page;
  vi.mocked(getPageForTargetId).mockResolvedValue(page);
  const dialog = {
    type: () => 'confirm',
    message: () => 'Synthetic question',
    defaultValue: () => '',
    accept: vi.fn(async () => { throw new Error('No dialog is showing'); }),
    dismiss: vi.fn(async () => { events.emit('dialogclosed', dialog); }),
  };
  const blocked = () => {
    const action = createObservedDialogAbortSignalForPage({ page });
    try {
      return action.signal.aborted;
    } finally {
      action.cleanup();
    }
  };
  const state = () => getObservedBrowserStateForPage(page).dialogs;
  events.emit('dialog', dialog);
  const nextDialog = () => {
    const next = { ...dialog, message: () => 'Next question', accept: vi.fn(async () => {}) };
    events.emit('dialog', next);
    return next;
  };
  const accept = (dialogId?: string) => armDialogViaPlaywright({ cdpUrl: 'http://127.0.0.1', accept: true, dialogId });
  return { page, dialog, events, blocked, state, nextDialog, accept };
}

const PAGE_CHANGING: Array<[string, Record<string, unknown>, Record<string, string>?]> = [
  ['/navigate', { url: 'about:blank' }],
  ['/download', { ref: 'e1', path: 'report.txt' }],
  ['/hooks/file-chooser', { paths: ['report.txt'] }],
  ['/cookies/set', { cookie: { name: 'a', value: 'b', url: 'http://example.test' } }],
  ['/cookies/clear', {}],
  ['/storage/:kind/set', { key: 'a', value: 'b' }, { kind: 'local' }],
  ['/storage/:kind/clear', {}, { kind: 'local' }],
  ['/set/offline', { offline: true }],
  ['/set/headers', { headers: {} }],
  ['/set/credentials', { clear: true }],
  ['/set/geolocation', { clear: true }],
  ['/set/media', { colorScheme: 'dark' }],
  ['/set/timezone', { timezoneId: 'UTC' }],
  ['/set/locale', { locale: 'en-US' }],
  ['/set/device', { name: 'iPhone 13' }],
];
const OBSERVING: Array<[string, Record<string, unknown>]> = [
  ['/screenshot', {}],
  ['/pdf', {}],
  ['/highlight', { ref: 'e1' }],
  ['/trace/start', {}],
];
const OBSERVING_NOT_EXERCISED = ['/trace/stop', '/response/body', '/wait/download'];

function routes() {
  const posts = new Map<string, BrowserRouteHandler>();
  const tab = { targetId: 'tab-1', title: '', url: 'about:blank', type: 'page' };
  const profile = { name: 'synthetic', cdpUrl: 'http://127.0.0.1:9', cdpIsLoopback: true, driver: 'openclaw' };
  registerBrowserAgentRoutes(
    { get: () => {}, delete: () => {}, post: (path, handler) => { posts.set(path, handler); } },
    {
      state: () => ({ resolved: { evaluateEnabled: true, extraArgs: [] } }),
      forProfile: () => ({ profile, ensureTabAvailable: async () => tab, listTabs: async () => [tab] }),
      mapTabError: () => null,
    } as never,
  );
  const post = async (path: string, body: Record<string, unknown>, params: Record<string, string> = {}) => {
    const sent = { status: 200, body: undefined as unknown };
    const response = {
      status: (code: number) => { sent.status = code; return response; },
      json: (payload: unknown) => { sent.body = payload; },
    };
    await posts.get(path)!({ params, query: {}, body }, response);
    return sent;
  };
  return { posts, post };
}

describe('dialog replies after other browser operations', () => {
  beforeEach(() => { operation.run = undefined; });

  it('classifies every state-changing route', () => {
    expect([...routes().posts.keys()].sort()).toEqual([
      ...PAGE_CHANGING.map(([path]) => path),
      ...OBSERVING.map(([path]) => path),
      ...OBSERVING_NOT_EXERCISED,
      '/act',
      '/hooks/dialog',
    ].sort());
  });

  it.each(PAGE_CHANGING)('arms the next dialog after %s', async (path, body, params) => {
    const { dialog, events, accept, nextDialog } = fixture();
    events.emit('dialogclosed', dialog);
    await routes().post(path, body, params);
    await accept();
    expect(nextDialog().accept).toHaveBeenCalledOnce();
  });

  it.each(OBSERVING)('still treats a reply after %s as late', async (path, body) => {
    const { dialog, events, accept, nextDialog } = fixture();
    events.emit('dialogclosed', dialog);
    await routes().post(path, body);
    await accept();
    expect(nextDialog().accept).not.toHaveBeenCalled();
  });

  const REJECTED: Array<[string, number, string, Record<string, unknown>, boolean]> = [
    ['a stale download ref', 500, '/download', { ref: 'e777', path: 'report.txt' }, true],
    ['a stale upload ref', 500, '/hooks/file-chooser', { ref: 'e777', paths: ['report.txt'] }, true],
    ['an unknown device', 500, '/set/device', { name: 'No Such Device' }, true],
    ['conflicting upload refs', 400, '/hooks/file-chooser', { ref: 'e1', inputRef: 'e2', paths: ['report.txt'] }, false],
  ];

  it.each(REJECTED)('still treats a reply as late after %s', async (_name, status, path, body, throws) => {
    const { dialog, events, accept, nextDialog } = fixture();
    events.emit('dialogclosed', dialog);
    if (throws) operation.run = () => { throw new Error('operation failed'); };
    expect((await routes().post(path, body)).status).toBe(status);
    await accept();
    expect(nextDialog().accept).not.toHaveBeenCalled();
  });

  it('keeps the dialog ID requirement when a failed operation is followed by another dialog', async () => {
    const { dialog, events, accept, nextDialog } = fixture();
    events.emit('dialogclosed', dialog);
    operation.run = () => { throw new Error('operation failed'); };
    await routes().post('/download', { ref: 'e777', path: 'report.txt' });
    const next = nextDialog();
    await expect(accept()).rejects.toThrow('pass dialogId');
    expect(next.accept).not.toHaveBeenCalled();
  });

  it('keeps a marker left by a dialog the user closed while the operation ran', async () => {
    const { dialog, events, accept, nextDialog } = fixture();
    events.emit('dialogclosed', dialog);
    operation.run = () => {
      const during = nextDialog();
      events.emit('dialogclosed', during);
    };
    expect((await routes().post('/navigate', { url: 'about:blank' })).status).toBe(200);
    await accept();
    expect(nextDialog().accept).not.toHaveBeenCalled();
  });

  it('keeps the marker while a dialog opened by the operation is still pending', async () => {
    const { dialog, events, accept, nextDialog } = fixture();
    events.emit('dialogclosed', dialog);
    let opened: ReturnType<typeof nextDialog> | undefined;
    operation.run = () => { opened = nextDialog(); };
    await routes().post('/navigate', { url: 'about:blank' });
    await expect(accept()).rejects.toThrow('pass dialogId');
    expect(opened!.accept).not.toHaveBeenCalled();
  });

  it('keeps the dialog ID requirement while another dialog is already open', async () => {
    const { dialog, events, accept, nextDialog } = fixture();
    events.emit('dialogclosed', dialog);
    const next = nextDialog();
    await routes().post('/set/offline', { offline: true });
    await expect(accept()).rejects.toThrow('pass dialogId');
    expect(next.accept).not.toHaveBeenCalled();
  });
});

describe('manually closed browser dialogs', () => {
  it('allows subsequent actions after the user closes an idle-page dialog', () => {
    const { dialog, events, blocked, state } = fixture();
    expect(blocked()).toBe(true);
    events.emit('dialogclosed', dialog);
    expect(dialog.dismiss).not.toHaveBeenCalled();
    expect({ pending: state().pending.length, attempts: [blocked(), blocked()] })
      .toEqual({ pending: 0, attempts: [false, false] });
  });

  it('does not clear the current dialog for a different close event', () => {
    const { dialog, events, blocked, state } = fixture();
    events.emit('dialogclosed', { ...dialog });
    expect(state().pending).toHaveLength(1);
    expect(blocked()).toBe(true);
  });

  it('retires only the closed dialog and ignores a duplicate close notification', () => {
    const { dialog, events, blocked, state } = fixture();
    const second = { ...dialog, message: () => 'Other question' };
    events.emit('dialog', second);
    events.emit('dialogclosed', dialog);
    events.emit('dialogclosed', dialog);
    expect(state().pending).toMatchObject([{ message: 'Other question' }]);
    expect(state().recent).toMatchObject([{ message: 'Synthetic question', closedBy: 'remote' }]);
    expect(blocked()).toBe(true);
    events.emit('dialogclosed', second);
    expect(blocked()).toBe(false);
    expect(state().recent).toHaveLength(2);
  });

  it('does not arm the next dialog with a late reply after a manual close', async () => {
    const { dialog, events, accept, nextDialog, state } = fixture();
    events.emit('dialogclosed', dialog);
    await accept();
    const next = nextDialog();
    expect(next.accept).not.toHaveBeenCalled();
    expect(state().pending).toMatchObject([{ message: 'Next question' }]);
  });

  it('requires a dialog ID when a second dialog is already open after a manual close', async () => {
    const { dialog, events, accept, nextDialog, state } = fixture();
    events.emit('dialogclosed', dialog);
    const next = nextDialog();
    await expect(accept()).rejects.toThrow('pass dialogId');
    expect(next.accept).not.toHaveBeenCalled();
    await accept(state().pending.find(item => item.message === 'Next question')!.id);
    expect(next.accept).toHaveBeenCalledOnce();
  });

  it('allows a pre-armed reply after the agent starts a new action', async () => {
    const { dialog, events, blocked, accept, nextDialog, state } = fixture();
    events.emit('dialogclosed', dialog);
    expect(blocked()).toBe(false);
    await accept();
    const next = nextDialog();
    expect(next.accept).toHaveBeenCalledOnce();
    expect(state().pending).toHaveLength(0);
  });

  it('records an agent dismissal once and allows the next action', async () => {
    const { page, dialog, blocked, state } = fixture();
    await respondToObservedDialogOnPage({ page, accept: false });
    expect(dialog.dismiss).toHaveBeenCalledOnce();
    expect(state().recent).toMatchObject([{ closedBy: 'agent' }]);
    expect(blocked()).toBe(false);
  });
});
