// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

import type { SetupMigrationChecklistItem } from '../../../../shared/setupMigration';
import { toast } from '@/lib/toast';
import { openChecklistRoute } from '../checklistTargets';
import { startChecklistWalkthrough } from '../SetupMigrationChecklist';
import { SetupMigrationWalkthroughBar, nextWalkthroughItem } from '../SetupMigrationWalkthroughBar';
import { getSetupMigrationWalkthrough, stopSetupMigrationWalkthrough } from '../setupMigrationStore';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../checklistTargets', () => ({ BUILTIN_KEY_NAMES: {}, openChecklistRoute: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));

const item = (id: string, done = false): SetupMigrationChecklistItem => ({ id, kind: 'provider-sign-in', label: id, ...(done ? { done } : {}) });

afterEach(() => {
  act(() => stopSetupMigrationWalkthrough());
  cleanup();
  vi.unstubAllGlobals();
});

describe('setup checklist walkthrough', () => {
  it('opens the first pending item and skips items finished meanwhile', () => {
    const open = vi.fn();
    startChecklistWalkthrough([item('done-before', true), item('a'), item('b'), item('c')], open);
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }));
    expect(getSetupMigrationWalkthrough()).toEqual({ ids: ['a', 'b', 'c'], index: 0 });

    expect(nextWalkthroughItem([item('a', true), item('b', true), item('c')])?.id).toBe('c');
    expect(nextWalkthroughItem([item('a', true), item('b', true), item('c', true)])).toBeNull();
    expect(getSetupMigrationWalkthrough()?.index).toBe(3);
  });
});

it('persists Done/next and advances through the real button without marking skipped items', async () => {
  let checklist = [item('a'), item('b')];
  const dismiss = vi.fn(async ({ id }: { id: string }) => {
    checklist = checklist.map((entry) => entry.id === id ? { ...entry, done: true } : entry);
    return { ok: true };
  });
  const oldApi = window.electronAPI;
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    setupMigration: { state: async () => ({ lastRun: { checklist } }), dismiss },
  } });
  try {
    startChecklistWalkthrough(checklist, vi.fn());
    await act(async () => { render(createElement(SetupMigrationWalkthroughBar)); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'setupMigration.walkthrough.next' })); });
    expect(dismiss).toHaveBeenCalledWith({ kind: 'checklist-item', id: 'a' });
    expect(checklist.map((entry) => !!entry.done)).toEqual([true, false]);
    expect(getSetupMigrationWalkthrough()?.index).toBe(1);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'setupMigration.walkthrough.skip' })); });
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(checklist[1].done).toBeUndefined();
    expect(screen.getByText('setupMigration.walkthrough.allDone')).toBeTruthy();
  } finally {
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: oldApi });
  }
});

describe('marking a step done', () => {
  let stored: SetupMigrationChecklistItem[];
  let saves: PromiseWithResolvers<void>[];
  const dismiss = vi.fn(() => {
    const save = Promise.withResolvers<void>();
    saves.push(save);
    return save.promise;
  });
  const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name: `setupMigration.walkthrough.${name}` });
  const step = () => getSetupMigrationWalkthrough()?.index;
  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const markStored = (id: string) => { stored = stored.map((entry) => entry.id === id ? { ...entry, done: true } : entry); };
  const succeed = async (id: string) => {
    markStored(id);
    saves.at(-1)!.resolve();
    await wait(0);
  };

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    stored = [item('a'), item('b'), item('c')];
    saves = [];
    vi.stubGlobal('electronAPI', { setupMigration: { state: async () => ({ lastRun: { checklist: stored } }), dismiss } });
    startChecklistWalkthrough(stored, vi.fn());
    render(createElement(SetupMigrationWalkthroughBar));
    await wait(0);
  });
  afterEach(() => vi.useRealTimers());

  it('stays on the step when saving fails, and can be tried again', async () => {
    fireEvent.click(button('next'));
    saves[0]!.reject(new Error('disk full'));
    await wait(5_000);
    expect(toast.error).toHaveBeenCalledOnce();
    expect(step()).toBe(0);
    expect(openChecklistRoute).not.toHaveBeenCalled();
    fireEvent.click(button('next'));
    await succeed('a');
    expect(step()).toBe(1);
    expect(openChecklistRoute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'b' }));
  });

  it('waits for a save slower than the automatic next step, then moves on by one', async () => {
    fireEvent.click(button('next'));
    await wait(10_000);
    expect(step()).toBe(0);
    await succeed('a');
    expect(step()).toBe(1);
    await wait(10_000);
    expect(step()).toBe(1);
    expect(openChecklistRoute).toHaveBeenCalledOnce();
  });

  it.each(['finished by itself', 'skipped'])('does not skip another step when the reply comes after this one was %s', async (how) => {
    fireEvent.click(button('next'));
    if (how === 'skipped') fireEvent.click(button('skip'));
    else markStored('a');
    await wait(4_000);
    await wait(1_200);
    expect(step()).toBe(1);
    await succeed('a');
    await wait(6_000);
    expect(step()).toBe(1);
  });

  it('saves once and moves on by one when clicked repeatedly', async () => {
    const next = button('next');
    for (let click = 0; click < 3; click += 1) fireEvent.click(next);
    expect(dismiss).toHaveBeenCalledOnce();
    expect(next.disabled).toBe(true);
    await succeed('a');
    await wait(6_000);
    expect(step()).toBe(1);
    expect(openChecklistRoute).toHaveBeenCalledOnce();
    expect(button('next').disabled).toBe(false);
  });
});
