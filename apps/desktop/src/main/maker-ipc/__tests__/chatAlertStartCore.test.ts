import { describe, expect, it } from 'vitest';
import { createChatAlertStart } from '../chatAlertStartCore.js';

const ROOM = 'room';

function setup(serverAheadMs = 0) {
  let clock = Date.UTC(2026, 9, 10);
  const start = createChatAlertStart(() => clock);
  const serverIso = (shiftMs = 0) => new Date(clock + serverAheadMs + shiftMs).toISOString();
  return {
    start, serverIso,
    advance: (ms: number) => { clock += ms; },
    respond: (latencyMs = 0) => {
      const startedAt = clock;
      const date = new Date(clock + serverAheadMs).toUTCString();
      clock += latencyMs;
      start.observeServerTime(date, startedAt);
    },
  };
}

describe('createChatAlertStart', () => {
  it('treats nothing as new before the first connection', () => {
    const { start, serverIso } = setup();
    expect(start.isNew(ROOM, serverIso(60_000), true)).toBe(false);
  });

  it('separates messages sent before and after the connection by server time', () => {
    const { start, serverIso, respond, advance } = setup(-3_600_000);
    respond();
    start.connected();
    const before = serverIso(-2_000);
    advance(2_000);
    expect(start.isNew(ROOM, before, true)).toBe(false);
    expect(start.isNew(ROOM, serverIso(), true)).toBe(true);
  });

  it('corrects the start point with the first server time seen after connecting, then keeps it', () => {
    const { start, serverIso, respond, advance } = setup(600_000);
    start.connected();
    const missed = serverIso(-5_000);
    expect(start.isNew(ROOM, missed, true)).toBe(true);
    respond();
    expect(start.isNew(ROOM, missed, true)).toBe(false);
    const live = serverIso(1_000);
    advance(60_000);
    start.observeServerTime(new Date(Date.UTC(2030, 0, 1)).toUTCString(), Date.UTC(2026, 9, 10) + 60_000);
    expect(start.isNew(ROOM, live, true)).toBe(true);
  });

  it('ignores missing and invalid server times', () => {
    const { start, serverIso } = setup(-600_000);
    start.connected();
    start.observeServerTime(null, 0);
    start.observeServerTime('not a date', Date.UTC(2026, 9, 10));
    expect(start.isNew(ROOM, serverIso(), true)).toBe(false);
  });

  it('keeps the start point within a fraction of a second although server times are whole seconds', () => {
    const { start, serverIso, respond, advance } = setup(-3_600_000);
    for (let n = 0; n < 20; n += 1) { respond(80); advance(1_037); }
    advance(800 - (Date.parse(serverIso()) % 1_000));
    const missed = serverIso(-200);
    start.connected();
    const live = serverIso(200);
    respond(100);
    expect(start.isNew(ROOM, missed, true)).toBe(false);
    expect(start.isNew(ROOM, live, true)).toBe(true);
  });

  it('recovers from a changed computer clock even when the next response is slow', () => {
    let clock = Date.UTC(2026, 9, 10);
    const start = createChatAlertStart(() => clock);
    start.observeServerTime(new Date(clock).toUTCString(), clock);
    const serverBefore = clock;
    clock += 3_600_000;
    start.connected();
    const live = new Date(serverBefore + 10_000).toISOString();
    expect(start.isNew(ROOM, live, true)).toBe(false);
    const requestedAt = clock;
    clock += 9_000;
    start.observeServerTime(new Date(serverBefore + 8_000).toUTCString(), requestedAt);
    expect(start.isNew(ROOM, live, true)).toBe(true);
    expect(start.isNew(ROOM, new Date(serverBefore - 10_000).toISOString(), true)).toBe(false);
  });

  it('keeps the original start point while a joined group is briefly unfollowed', () => {
    const { start, serverIso, advance } = setup();
    start.connected();
    advance(1_000);
    const waiting = serverIso();
    advance(1_000);
    start.keep(ROOM);
    start.follow(ROOM);
    expect(start.isNew(ROOM, waiting, true)).toBe(true);
  });

  it('starts a newly joined group at the moment it was joined and forgets it after leaving', () => {
    const { start, serverIso, advance } = setup();
    start.connected();
    advance(60_000);
    const earlier = serverIso();
    expect(start.isNew(ROOM, earlier, false)).toBe(false);
    advance(1_000);
    start.follow(ROOM);
    advance(1_000);
    start.follow(ROOM);
    expect(start.isNew(ROOM, earlier, true)).toBe(false);
    expect(start.isNew(ROOM, serverIso(-1_000), true)).toBe(true);
    start.markSynced(ROOM);
    start.forget(ROOM);
    expect(start.synced(ROOM)).toBe(false);
    expect(start.isNew(ROOM, serverIso(), false)).toBe(false);
  });

  it('moves every start point forward on reconnect', () => {
    const { start, serverIso, advance } = setup();
    start.connected();
    start.follow(ROOM);
    start.markSynced(ROOM);
    advance(1_000);
    const missed = serverIso();
    advance(1_000);
    start.connected();
    expect(start.synced(ROOM)).toBe(false);
    expect(start.isNew(ROOM, missed, true)).toBe(false);
  });
});
