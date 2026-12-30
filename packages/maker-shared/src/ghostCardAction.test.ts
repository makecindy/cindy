import { describe, expect, it } from 'vitest';

import {
  createTaskShortcutPeerCooldown,
  ghostCardActionRestoresWorkspace,
  GHOST_CARD_PENDING_LEGACY_MS,
  isTaskShortcutUnavailableError,
  parseGhostCardPendingView,
  readGhostCardPendingLabel,
  resolveGhostCardBusy,
  shouldReleaseGhostCardLocalClick,
  TASK_SHORTCUT_COOLDOWN_TTL_MS,
} from './ghostCardAction';

describe('ghostCardAction client helpers', () => {
  it('tells an older host (no field) apart from nothing in flight and drops malformed records', () => {
    expect(parseGhostCardPendingView({ items: [] })).toBeUndefined();
    expect(parseGhostCardPendingView({ pending: null })).toBeNull();
    expect(parseGhostCardPendingView({ pending: { clickId: 'x', actionId: 'a', phase: 'slow' } })).toBeNull();
    expect(parseGhostCardPendingView({ pending: { clickId: 'click0001', actionId: 'a', phase: 'done' } })).toBeNull();
    expect(parseGhostCardPendingView({ pending: { clickId: 'click0001', actionId: 'pr:publish', phase: 'slow', label: 'x'.repeat(40) } }))
      .toEqual({ clickId: 'click0001', actionId: 'pr:publish', phase: 'slow', label: 'x'.repeat(32) });
  });

  it('reads the processing text declared on the clicked control only', () => {
    const html = '<button data-ghost-action="pr:draft">Draft</button>' +
      '<button data-ghost-action="pr:publish" data-ghost-pending-label="Publishing &amp; following…">Create PR</button>';
    expect(readGhostCardPendingLabel(html, 'pr:publish')).toBe('Publishing & following…');
    expect(readGhostCardPendingLabel(html, 'pr:draft')).toBeUndefined();
  });

  it('asks for the task workspace only for the clicked button that declares it', () => {
    const html = '<button data-ghost-action="play" data-ghost-restore-workspace="">Play</button>' +
      '<button data-ghost-action="stop">Stop</button>' +
      '<div data-ghost-action="row" data-ghost-restore-workspace="">Row</div>';
    expect(['play', 'stop', 'row', 'missing', 'bad id"'].map(id => ghostCardActionRestoresWorkspace(html, id)))
      .toEqual([true, false, false, false, false]);
  });

  it('keeps the optimistic lock until the host reports the click, the card changes, or the legacy window ends', () => {
    const local = { actionId: 'pr:publish', label: 'Publishing…', startedAt: 0, revision: 'r1' };
    expect(shouldReleaseGhostCardLocalClick(local, { revision: 'r1', host: null, now: 3_000 })).toBe(false);
    expect(shouldReleaseGhostCardLocalClick(local, { revision: 'r1', host: { clickId: 'click0001', actionId: 'pr:publish', phase: 'pending' }, now: 100 })).toBe(true);
    expect(shouldReleaseGhostCardLocalClick(local, { revision: 'r2', host: null, now: 100 })).toBe(true);
    expect(shouldReleaseGhostCardLocalClick(local, { revision: 'r1', host: undefined, now: GHOST_CARD_PENDING_LEGACY_MS })).toBe(true);
    const retry = { ...local, seenClickId: 'click0001' };
    expect(shouldReleaseGhostCardLocalClick(retry, { revision: 'r1', host: { clickId: 'click0001', actionId: 'pr:publish', phase: 'unconfirmed' }, now: 100 })).toBe(false);
    expect(shouldReleaseGhostCardLocalClick(retry, { revision: 'r1', host: { clickId: 'click0002', actionId: 'pr:publish', phase: 'pending' }, now: 100 })).toBe(true);
  });

  it('on this computer ignores a card refresh but releases a click the host reported and already finished', () => {
    const local = { actionId: 'prset:toggle', startedAt: 0, revision: 'r1', seenSeq: 3 };
    expect(shouldReleaseGhostCardLocalClick(local, { revision: 'r2', host: null, reportedSeq: 3, now: 100 })).toBe(false);
    expect(shouldReleaseGhostCardLocalClick(local, { revision: 'r2', host: null, reportedSeq: 4, now: 100 })).toBe(true);
  });

  it('draws the host record over the local click and unlocks for finished outcomes', () => {
    const local = { actionId: 'pr:publish', label: 'Publishing…', startedAt: 0, revision: 'r1' };
    expect(resolveGhostCardBusy(local, null)).toEqual({ actionId: 'pr:publish', label: 'Publishing…', slow: false });
    expect(resolveGhostCardBusy(null, { clickId: 'click0001', actionId: 'pr:publish', label: 'Publishing…', phase: 'slow' }))
      .toEqual({ actionId: 'pr:publish', label: 'Publishing…', slow: true });
    expect(resolveGhostCardBusy(null, { clickId: 'click0001', actionId: 'pr:publish', phase: 'unconfirmed' })).toBeNull();
  });

  it('matches only deterministic peer capability-missing shortcut errors', () => {
    const channel = 'maker:remote-resources:get';
    expect(isTaskShortcutUnavailableError(new Error('[NOT_FOUND] Card does not exist'), channel)).toBe(true);
    expect(isTaskShortcutUnavailableError({ code: 'NOT_FOUND', message: 'Task shortcuts unavailable' }, channel)).toBe(true);
    expect(isTaskShortcutUnavailableError({ code: 'IPC_ERROR', message: "[NOT_FOUND] remote resource collection 'plugin-results' does not exist" }, channel)).toBe(true);
    expect(isTaskShortcutUnavailableError({ code: 'NOT_FOUND', message: `no local IPC handler for channel '${channel}'` }, channel)).toBe(true);
    expect(isTaskShortcutUnavailableError(new Error('[NOT_FOUND] Task unavailable'), channel)).toBe(false);
    expect(isTaskShortcutUnavailableError({ code: 'NOT_FOUND', message: 'Task unavailable' }, channel)).toBe(false);
    expect(isTaskShortcutUnavailableError({ code: 'PERMISSION_DENIED', message: 'Card does not exist' }, channel)).toBe(false);
    expect(isTaskShortcutUnavailableError({ code: 'TIMEOUT', message: '[NOT_FOUND] Card does not exist' }, channel)).toBe(false);
    expect(isTaskShortcutUnavailableError({ code: 'NOT_FOUND', message: "no local IPC handler for channel 'other'" }, channel)).toBe(false);
    expect(isTaskShortcutUnavailableError(null, channel)).toBe(false);
  });

  it('bounds peer shortcut cooldown by LRU, owner scope, exact epoch pair, and TTL, including after epoch rollback', () => {
    const channel = 'maker:remote-resources:get';
    const cooldown = createTaskShortcutPeerCooldown(channel, { maxEntries: 2 });
    const miss = new Error('[NOT_FOUND] Card does not exist');
    const peerA = { ownerScope: 'owner-1', deviceId: 'dev-a', epoch: 1, peerEpoch: 0 };
    const peerB = { ownerScope: 'owner-1', deviceId: 'dev-b', epoch: 1, peerEpoch: 0 };
    const peerC = { ownerScope: 'owner-1', deviceId: 'dev-c', epoch: 1, peerEpoch: 0 };

    expect(cooldown.recordMiss(peerA, miss, 1_000)).toBe(true);
    expect(cooldown.recordMiss(peerB, miss, 1_000)).toBe(true);
    expect(cooldown.active(peerA, 1_001)).toBe(true);
    expect(cooldown.recordMiss(peerC, miss, 1_002)).toBe(true);
    expect(cooldown.active(peerB, 1_003)).toBe(false);
    expect(cooldown.active(peerA, 1_003)).toBe(true);
    expect(cooldown.active({ ...peerA, ownerScope: 'owner-2' }, 1_003)).toBe(false);

    expect(cooldown.active({ ...peerA, peerEpoch: 1 }, 1_004)).toBe(false);
    expect(cooldown.recordMiss({ ...peerA, epoch: 2, peerEpoch: 1 }, miss, 1_005)).toBe(true);
    expect(cooldown.active({ ...peerA, epoch: 2, peerEpoch: 1 }, 1_006)).toBe(true);
    expect(cooldown.active({ ...peerA, epoch: 1, peerEpoch: 0 }, 1_007)).toBe(false);
    expect(cooldown.recordMiss({ ...peerA, epoch: 1, peerEpoch: 0 }, miss, 1_008)).toBe(true);
    expect(cooldown.active({ ...peerA, epoch: 1, peerEpoch: 0 }, 1_009)).toBe(true);

    const peerD = { ownerScope: 'owner-1', deviceId: 'dev-d', epoch: 2, peerEpoch: 0 };
    expect(cooldown.recordMiss(peerD, miss, 2_000)).toBe(true);
    expect(cooldown.active(peerD, 2_000 + TASK_SHORTCUT_COOLDOWN_TTL_MS - 1)).toBe(true);
    expect(cooldown.active(peerD, 2_000 + TASK_SHORTCUT_COOLDOWN_TTL_MS)).toBe(false);

    expect(cooldown.recordMiss(peerD, miss, 3_000)).toBe(true);
    cooldown.clearDevice('dev-d');
    expect(cooldown.active(peerD, 3_001)).toBe(false);
    expect(cooldown.recordMiss(peerC, miss, 3_002)).toBe(true);
    cooldown.clear();
    expect(cooldown.active(peerC, 3_003)).toBe(false);
  });
  it('ignores a late refusal that started before a newer success cleared the same peer', () => {
    const cooldown = createTaskShortcutPeerCooldown('maker:remote-resources:get');
    const miss = new Error('[NOT_FOUND] Card does not exist');
    const peer = { ownerScope: 'owner-1', deviceId: 'dev-a', epoch: 1, peerEpoch: 0 };
    const lateSince = cooldown.begin();
    const newerSince = cooldown.begin();
    cooldown.clearScope(peer);
    expect(cooldown.recordMiss(peer, miss, 1_000, lateSince)).toBe(false);
    expect(cooldown.active(peer, 1_001)).toBe(false);
    expect(cooldown.recordMiss(peer, miss, 1_002, newerSince)).toBe(false);
    expect(cooldown.recordMiss(peer, miss, 1_003, cooldown.begin())).toBe(true);
    expect(cooldown.active(peer, 1_004)).toBe(true);
  });
});
