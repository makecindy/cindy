import path from 'node:path';
import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setupWindow, disposeWindow, ipc, openedFiles, root, windowFixture, checkWindowDelivery } from './windowReview.fixture';

beforeEach(setupWindow);
afterEach(disposeWindow);
it.each(['cancel','navigate','switch-back'] as const)('a %s during original-window confirmation leaves material unopened', async mode => {
  const { click, send, actions, owner, abort } = await windowFixture();
  ipc.decision.mockReset().mockImplementation(async () => {
    if (mode === 'navigate') abort.abort();
    if (mode === 'switch-back') owner.ownerGeneration += 2;
    return mode !== 'cancel';
  });
  openedFiles().mockClear();
  await expect(send(click())).rejects.toThrow();
  expect(ipc.decision).toHaveBeenCalledOnce();
  expect(actions.some(r => ['manifest','chunk','start'].includes(String(r.step)))).toBe(false);
  expect(openedFiles().mock.calls.some(([file]) => file === path.join(root, 'finding.txt'))).toBe(false);
});

it('a new account cannot read the attachment of an action captured by the previous account', async () => {
  const { click, send, owner, actions } = await windowFixture();
  const id = click();
  await vi.waitFor(() => expect(actions[0]?.step).toBe('describe'));
  owner.dataOwnerId = 'B'; owner.ownerGeneration++;
  await expect(send(id)).rejects.toThrow();
  expect(actions.map(r => r.step)).toEqual(['describe']);
  expect(ipc.decision).not.toHaveBeenCalled();
});

it('bounds document abort listeners after 300 sequential original-window captures', async () => {
  const f = await windowFixture();
  for (let i = 0; i < 300; i++) {
    f.click();
    await ipc.invoke.mock.results.at(-1)!.value;
  }
  expect(getEventListeners(f.doc.signal, 'abort')).toHaveLength(1);
});

it('reuses the original operation when a second click follows a lost observation', async () => {
  await checkWindowDelivery(async (f, submit) => submit(f.click()), () => {}, true);
}, 120000);
