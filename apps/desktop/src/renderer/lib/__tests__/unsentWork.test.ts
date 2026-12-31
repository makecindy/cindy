import { afterEach, expect, it, vi } from 'vitest';
import type { UnsentWorkApi } from '../../../shared/unsentWork';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { collectUnsentWork, holdUnsentWork, installUnsentWorkResponder, registerUnsentWork } from '../unsentWork';
import { writeUserMessageEditDraft } from '../userMessageEditDrafts';

afterEach(() => vi.unstubAllGlobals());

it('names each kind once and stops counting what is gone', async () => {
  const releases = [
    registerUnsentWork('draft', () => true),
    registerUnsentWork('draft', async () => true),
    registerUnsentWork('question', () => false),
  ];
  expect(await collectUnsentWork()).toEqual(['draft']);
  for (const release of releases) release();
  expect(await collectUnsentWork()).toEqual([]);
});

it('counts content that cannot be checked', async () => {
  const release = registerUnsentWork('question', () => { throw new Error('broken'); });
  expect(await collectUnsentWork()).toEqual(['question']);
  release();
});

it('holds a file only while it is being added, even when that fails', async () => {
  let fail!: (error: Error) => void;
  const adding = holdUnsentWork('attachment', () => new Promise((_resolve, reject) => { fail = reject; }));
  expect(await collectUnsentWork()).toEqual(['attachment']);
  fail(new Error('unreadable'));
  await expect(adding).rejects.toThrow('unreadable');
  expect(await collectUnsentWork()).toEqual([]);
});

it('counts a sent message while its edit is unsaved', async () => {
  const owner = getDataOwnerGeneration();
  writeUserMessageEditDraft('task-1', 'message-1', 'edited', owner);
  expect(await collectUnsentWork()).toEqual(['message-edit']);
  writeUserMessageEditDraft('task-1', 'message-1', null, owner);
  expect(await collectUnsentWork()).toEqual([]);
});

it('answers only while the window is listening', async () => {
  let ask: ((requestId: string) => void) | undefined;
  const api: UnsentWorkApi = {
    onRequest: (listener) => { ask = listener; return () => { ask = undefined; }; },
    answer: vi.fn(async () => true),
    notifyReady: vi.fn(),
  };
  vi.stubGlobal('window', { electronAPI: { unsentWork: api } });
  const stop = installUnsentWorkResponder();
  expect(api.notifyReady).toHaveBeenLastCalledWith(true);
  const release = registerUnsentWork('draft', () => true);
  ask?.('request-1');
  await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('request-1', ['draft']));
  release();
  stop();
  expect(api.notifyReady).toHaveBeenLastCalledWith(false);
  expect(ask).toBeUndefined();
});
