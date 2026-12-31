import { describe, expect, it } from 'vitest';
import { createChatAlertStart } from '../chatAlertStartCore.js';

const ROOM = 'room';
const SERVER_START = Date.UTC(2026, 9, 10);

function setup(wallAheadMs = 0) {
  let elapsed = 0;
  let wallShift = wallAheadMs;
  const start = createChatAlertStart({ monotonic: () => 5_000 + elapsed, wall: () => SERVER_START + elapsed + wallShift });
  const at = (shiftMs = 0) => new Date(SERVER_START + elapsed + shiftMs).toISOString();
  const header = () => new Date(SERVER_START + elapsed).toUTCString();
  return {
    start, at, header,
    advance: (ms: number) => { elapsed += ms; },
    changeWallClock: (ms: number) => { wallShift += ms; },
    respond: ({ there = 0, back = 0 } = {}) => {
      const received = start.timeRequest();
      elapsed += there;
      const date = header();
      elapsed += back;
      received(date);
    },
  };
}

describe('createChatAlertStart', () => {
  it('treats nothing as new before the first connection', () => {
    const { start, at, respond } = setup();
    respond();
    expect(start.isNew(ROOM, at(60_000), true)).toBe(false);
  });

  it.each([3_600_000, -3_600_000, 0])('separates messages around the connection when this computer clock is off by %i ms', wallAheadMs => {
    const { start, at, respond, advance } = setup(wallAheadMs);
    start.connected();
    const missed = at(-1_100);
    const live = at(1_100);
    respond({ there: 50, back: 50 });
    advance(5_000);
    expect(start.isNew(ROOM, missed, true)).toBe(false);
    expect(start.isNew(ROOM, live, true)).toBe(true);
  });

  it.each([['there', { there: 9_000 }], ['back', { back: 9_000 }]])('stays undecided after a response that was slow on the way %s, then settles the same start point', (_label, latency) => {
    const { start, at, respond, advance } = setup(3_600_000);
    start.connected();
    const missed = at(-1_100);
    const live = at(1_100);
    respond(latency);
    expect([start.isNew(ROOM, missed, true), start.isNew(ROOM, live, true)]).toContain('undecided');
    expect(start.isNew(ROOM, at(-30_000), true)).toBe(false);
    expect(start.isNew(ROOM, at(30_000), true)).toBe(true);
    respond({ there: 50, back: 50 });
    advance(5_000);
    expect(start.isNew(ROOM, missed, true)).toBe(false);
    expect(start.isNew(ROOM, live, true)).toBe(true);
  });

  it('decides at the middle of a range up to two seconds wide and not beyond it', () => {
    const at = (ms: number) => new Date(SERVER_START + ms).toISOString();
    const narrow = setup();
    narrow.start.connected();
    narrow.respond({ back: 1_000 });
    expect(narrow.start.isNew(ROOM, at(-1), true)).toBe(false);
    expect(narrow.start.isNew(ROOM, at(0), true)).toBe(true);
    const wide = setup();
    wide.start.connected();
    wide.respond({ back: 1_001 });
    expect(wide.start.isNew(ROOM, at(-1_002), true)).toBe(false);
    expect(wide.start.isNew(ROOM, at(-1_001), true)).toBe('undecided');
    expect(wide.start.isNew(ROOM, at(999), true)).toBe('undecided');
    expect(wide.start.isNew(ROOM, at(1_000), true)).toBe(true);
  });

  it('is unaffected when this computer clock changes while connected', () => {
    const { start, at, respond, advance, changeWallClock } = setup();
    start.connected();
    const missed = at(-1_100);
    const live = at(1_100);
    respond();
    for (const shift of [3_600_000, -7_200_000]) {
      changeWallClock(shift);
      advance(3_000);
      respond({ back: 80 });
      expect(start.isNew(ROOM, missed, true)).toBe(false);
      expect(start.isNew(ROOM, live, true)).toBe(true);
    }
  });

  it('waits for a response requested on this connection', () => {
    const { start, at, header, respond, advance } = setup(3_600_000);
    const early = start.timeRequest();
    advance(9_000);
    start.connected();
    const live = at(1_100);
    expect(start.isNew(ROOM, live, true)).toBe('undecided');
    early(header());
    expect(start.isNew(ROOM, live, true)).toBe('undecided');
    respond();
    expect(start.isNew(ROOM, live, true)).toBe(true);
    start.connected();
    expect(start.isNew(ROOM, at(), true)).toBe('undecided');
  });

  it('falls back to this computer clock only while the server sends no usable time', () => {
    const { start, at, respond } = setup(600_000);
    start.connected();
    const live = at(1_100);
    start.timeRequest()(null);
    expect(start.isNew(ROOM, live, true)).toBe(false);
    expect(start.isNew(ROOM, at(601_000), true)).toBe(true);
    start.timeRequest()('not a date');
    expect(start.isNew(ROOM, live, true)).toBe(false);
    respond();
    expect(start.isNew(ROOM, live, true)).toBe(true);
  });

  it('follows the server time again when the steady clock stood still during a short sleep', () => {
    let steady = 0;
    let server = SERVER_START;
    const start = createChatAlertStart({ monotonic: () => steady, wall: () => server });
    const respond = () => start.timeRequest()(new Date(server).toUTCString());
    start.connected();
    respond();
    server += 30_000;
    respond();
    const earlier = new Date(server - 2_000).toISOString();
    start.follow(ROOM);
    steady += 2_000; server += 2_000;
    expect(start.isNew(ROOM, earlier, true)).toBe(false);
    expect(start.isNew(ROOM, new Date(server).toISOString(), true)).toBe(true);
  });

  it('keeps the original start point while a joined group is briefly unfollowed', () => {
    const { start, at, respond, advance } = setup();
    start.connected();
    respond();
    advance(2_000);
    const waiting = at();
    advance(5_000);
    start.keep(ROOM);
    start.follow(ROOM);
    expect(start.isNew(ROOM, waiting, true)).toBe(true);
  });

  it('starts a newly joined group at the moment it was joined and forgets it after leaving', () => {
    const { start, at, respond, advance } = setup(3_600_000);
    start.connected();
    respond();
    advance(60_000);
    const earlier = at();
    expect(start.isNew(ROOM, earlier, false)).toBe(false);
    advance(2_000);
    start.follow(ROOM);
    advance(2_000);
    const live = at();
    start.follow(ROOM);
    expect(start.isNew(ROOM, earlier, true)).toBe(false);
    expect(start.isNew(ROOM, live, true)).toBe(true);
    start.markSynced(ROOM);
    start.forget(ROOM);
    expect(start.synced(ROOM)).toBe(false);
    expect(start.isNew(ROOM, at(), false)).toBe(false);
  });

  it('moves every start point forward on reconnect', () => {
    const { start, at, respond, advance } = setup();
    start.connected();
    start.follow(ROOM);
    start.markSynced(ROOM);
    respond();
    advance(2_000);
    const missed = at();
    expect(start.isNew(ROOM, missed, true)).toBe(true);
    advance(2_000);
    start.connected();
    respond();
    expect(start.synced(ROOM)).toBe(false);
    expect(start.isNew(ROOM, missed, true)).toBe(false);
  });
});
