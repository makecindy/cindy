import { EventEmitter } from 'node:events';
import type { Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../_generated/extension/src/browser/playwright-core.runtime.js', () => ({
  playwrightCore: { chromium: { connectOverCDP: vi.fn(() => { throw new Error('unexpected connect'); }) } },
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

function fixture() {
  const events = new EventEmitter();
  const page = events as unknown as Page;
  ensurePageState(page);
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
