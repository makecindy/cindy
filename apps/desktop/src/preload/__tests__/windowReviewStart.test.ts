import path from 'node:path';
import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setupWindow, disposeWindow, ipc, openedFiles, root, windowFixture, checkWindowDelivery } from './windowReview.fixture';
import { consumeWindowReview, releaseWindowReview } from '../../main/reviewer/windowReviewStart';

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

async function startWindowReview() {
  ipc.decision.mockResolvedValue(true);
  const fixture = await windowFixture(request => request.step === 'start' ? { ok: true } : true);
  await fixture.send(fixture.click());
  const start = fixture.actions.find(request => request.step === 'start') as {
    ticket: string; child: string; scope: { operationId: string };
  };
  const consume = () => consumeWindowReview(start.ticket, start.scope.operationId, start.child);
  return { ...fixture, consume };
}

it('keeps an accepted handoff grant across capture pressure and consumes it only once', async () => {
  const { click, consume } = await startWindowReview();
  for (let index = 0; index < 256; index++) {
    click();
    await ipc.invoke.mock.results.at(-1)!.value;
  }
  expect(consume()).toBe('consumed');
  expect(consume()).toBe('unknown');
});

it.each(['owner', 'peer', 'document'])('definitely denies an unused handoff after %s retirement', async mode => {
  const { owner, peer, abort, consume } = await startWindowReview();
  if (mode === 'owner') owner.ownerGeneration++;
  if (mode === 'peer') peer.id = 'replacement';
  if (mode === 'document') abort.abort();
  expect(consume()).toBe('never-granted');
});

it.each(['owner', 'peer'] as const)('definitely denies an unused handoff when %s retires after start is accepted', async mode => {
  ipc.decision.mockResolvedValue(true);
  let retire: () => void = () => {};
  const fixture = await windowFixture(request => {
    if (request.step === 'start') {
      retire();
      return { ok: true };
    }
    return true;
  });
  retire = () => {
    if (mode === 'owner') fixture.owner.ownerGeneration++;
    else fixture.peer.id = 'replacement';
  };
  await expect(fixture.send(fixture.click())).rejects.toThrow();
  const start = fixture.actions.find(request => request.step === 'start') as {
    ticket: string; child: string; scope: { operationId: string };
  };
  expect(consumeWindowReview(start.ticket, start.scope.operationId, start.child)).toBe('never-granted');
});

it('keeps consumed handoff ambiguous after retirement or release', async () => {
  const { owner, actions, consume } = await startWindowReview();
  const start = actions.find(request => request.step === 'start') as {
    ticket: string; child: string; scope: { operationId: string };
  };
  expect(consume()).toBe('consumed');
  expect(releaseWindowReview(start.ticket, start.scope.operationId, start.child)).toBe(true);
  owner.ownerGeneration++;
  expect(consume()).toBe('unknown');
});

it('releases no-delivery handoff grants so more than 256 completed reviews stay within the capture cap', async () => {
  ipc.decision.mockResolvedValue(true);
  const fixture = await windowFixture(request => request.step === 'start' ? { ok: true } : true);
  for (let index = 0; index < 260; index++) {
    await fixture.send(fixture.click());
    const start = [...fixture.actions].reverse().find(request => request.step === 'start') as {
      ticket: string; child: string; scope: { operationId: string };
    };
    expect(releaseWindowReview(start.ticket, start.scope.operationId, start.child)).toBe(true);
    expect(consumeWindowReview(start.ticket, start.scope.operationId, start.child)).toBe('never-granted');
  }
});

it('reuses the original operation when a second click follows a lost observation', async () => {
  await checkWindowDelivery(async (f, submit) => submit(f.click()), () => {}, true);
}, 120000);
