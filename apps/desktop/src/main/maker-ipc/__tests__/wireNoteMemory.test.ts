import { describe, expect, it, vi } from 'vitest';

import { createWireNoteMemory } from '../wireNoteMemory';

const UI = '[UI language] zh-CN';
const PHONE = '[客户端说明] 手机';
const PC = '[客户端说明] 另一台电脑';

describe('wireNoteMemory', () => {
  it('sends every note the first time and nothing unchanged afterwards', () => {
    const memory = createWireNoteMemory();
    const first = memory.plan('s1', { 'ui-language': UI, 'client-environment': PHONE });
    expect(first.notes).toEqual({ 'ui-language': UI, 'client-environment': PHONE });
    first.commit();

    const second = memory.plan('s1', { 'ui-language': UI, 'client-environment': PHONE });
    expect(second.notes).toEqual({});
  });

  it('resends only the note whose content changed', () => {
    const memory = createWireNoteMemory();
    memory.plan('s1', { 'ui-language': UI, 'client-environment': PHONE }).commit();

    const switched = memory.plan('s1', { 'ui-language': UI, 'client-environment': PC });
    expect(switched.notes).toEqual({ 'client-environment': PC });
    switched.commit();
    expect(memory.plan('s1', { 'ui-language': UI, 'client-environment': PC }).notes).toEqual({});
  });

  it.each([PHONE, PC])('announces return from %s only after a committed remote turn', remote => {
    const memory = createWireNoteMemory();
    const local = () => memory.plan('s1', {}, { confirmedLocal: true });
    const device = () => memory.plan('s1', { 'client-environment': remote });
    for (let turn = 0; turn < 3; turn++) {
      const plan = local();
      expect(plan.notes).toEqual({});
      plan.commit();
    }
    device().commit();
    expect(device().notes).toEqual({});
    device().commit();
    const unknown = memory.plan('s1', { 'client-environment': null });
    expect(unknown.notes).toEqual({});
    unknown.commit();
    expect(device().notes).toEqual({});
    expect(local().notes['client-environment']).toContain('切回本机');
    expect(memory.plan('s2', {}, { confirmedLocal: true }).notes).toEqual({});
    local().commit();
    expect(local().notes).toEqual({});
    expect(device().notes).toEqual({ 'client-environment': remote });
  });

  it('does not treat an uncommitted (rejected) send as delivered', () => {
    const memory = createWireNoteMemory();
    memory.plan('s1', { 'ui-language': UI });
    expect(memory.plan('s1', { 'ui-language': UI }).notes).toEqual({ 'ui-language': UI });
  });

  it('resends everything when forced (handoff first turn) or after reset (compact / clear)', () => {
    const memory = createWireNoteMemory();
    memory.plan('s1', { 'ui-language': UI, 'client-environment': PHONE }).commit();

    expect(memory.plan('s1', { 'ui-language': UI, 'client-environment': PHONE }, { force: true }).notes)
      .toEqual({ 'ui-language': UI, 'client-environment': PHONE });

    memory.reset('s1');
    expect(memory.plan('s1', { 'ui-language': UI, 'client-environment': PHONE }).notes)
      .toEqual({ 'ui-language': UI, 'client-environment': PHONE });
  });

  it('a reset during an in-flight send invalidates the earlier plan so the next turn resends everything', () => {
    const memory = createWireNoteMemory();
    memory.plan('s1', { 'ui-language': UI, 'client-environment': PHONE }).commit();
    const inFlight = memory.plan('s1', { 'ui-language': UI, 'client-environment': PHONE });
    expect(inFlight.notes).toEqual({});
    memory.reset('s1');
    inFlight.commit();
    expect(memory.plan('s1', { 'ui-language': UI, 'client-environment': PHONE }).notes)
      .toEqual({ 'ui-language': UI, 'client-environment': PHONE });
    const fresh = memory.plan('s1', { 'ui-language': UI });
    fresh.commit();
    expect(memory.plan('s1', { 'ui-language': UI }).notes).toEqual({});
    const other = memory.plan('s1', { 'ui-language': UI, 'client-environment': PC });
    memory.reset('s2');
    other.commit();
    expect(memory.plan('s1', { 'ui-language': UI, 'client-environment': PC }).notes).toEqual({});
  });

  it('keeps sessions independent', () => {
    const memory = createWireNoteMemory();
    memory.plan('s1', { 'ui-language': UI }).commit();
    expect(memory.plan('s2', { 'ui-language': UI }).notes).toEqual({ 'ui-language': UI });
  });

  it('invalidates queued reservations on reset without blocking another session', async () => {
    const memory = createWireNoteMemory();
    const remote = { 'client-environment': PHONE };
    using first = await memory.reserve('one', remote);
    const pending = memory.reserve('one', remote);
    using other = await memory.reserve('two', remote);
    other.commit();
    memory.reset('one');
    using fresh = await memory.reserve('one', { 'client-environment': PC });
    expect(fresh.notes).toEqual({ 'client-environment': PC });
    fresh.commit();
    first.commit();
    await expect(pending).rejects.toThrow('[STALE_TURN]');
    expect(memory.plan('one', { 'client-environment': PC }).notes).toEqual({});
    expect(memory.plan('one', remote).notes).toEqual(remote);
    expect(memory.plan('two', remote).notes).toEqual({});
  });

  it('announces the return to local once after native compaction retains a phone turn', async () => {
    const memory = createWireNoteMemory();
    const local = () => memory.reserve('same', {}, { confirmedLocal: true });
    using phone = await memory.reserve('same', { 'client-environment': PHONE });
    phone.commit();
    memory.compact('same');
    memory.plan('same', {}).commit();
    using returning = await local();
    expect(returning.notes['client-environment']).toContain('切回本机');
    returning.commit();
    memory.compact('same');
    using unchanged = await local();
    expect(unchanged.notes).toEqual({});
  });

  it('keeps the branch change pending across late ACKs and reasserts even the same phone once', async () => {
    const memory = createWireNoteMemory();
    const phone = { 'client-environment': PHONE };
    memory.plan('same', phone).commit();
    using stale = await memory.reserve('same', {}, { confirmedLocal: true });
    const waiting = memory.reserve('same', phone);
    memory.markDeviceForReassertion('same');
    stale.commit();
    expect(memory.plan('same', {}, { confirmedLocal: true }).notes['client-environment']).toContain('切回本机');
    using returning = await waiting;
    expect(returning.notes).toEqual(phone);
    returning.commit();
    expect(memory.plan('same', phone).notes).toEqual({});
  });

  it('records a replayed remote device after recovery without adding local-only notes', () => {
    const memory = createWireNoteMemory();
    const stale = memory.plan('same', {}, { confirmedLocal: true });
    memory.reset('same', PHONE);
    stale.commit();
    expect(memory.plan('same', { 'client-environment': PHONE }).notes).toEqual({});
    const local = memory.plan('same', {}, { confirmedLocal: true });
    expect(local.notes['client-environment']).toContain('切回本机');
    local.commit();
    expect(memory.plan('same', {}, { confirmedLocal: true }).notes).toEqual({});
    memory.reset('local-only');
    memory.plan('local-only', {}, { confirmedLocal: true }).commit();
    expect(memory.plan('local-only', {}, { confirmedLocal: true }).notes).toEqual({});
  });

  it('records a phone accepted after native compaction without accepting a reset-stale plan', async () => {
    const memory = createWireNoteMemory();
    using phone = await memory.reserve('same', { 'client-environment': PHONE });
    memory.compact('same');
    phone.commit();
    expect(memory.plan('same', { 'client-environment': PHONE }).notes).toEqual({ 'client-environment': PHONE });
    using returning = await memory.reserve('same', {}, { confirmedLocal: true });
    expect(returning.notes['client-environment']).toContain('切回本机');
    returning.commit();
    expect(memory.plan('same', {}, { confirmedLocal: true }).notes).toEqual({});

    const stale = memory.plan('same', { 'client-environment': PHONE });
    memory.reset('same');
    stale.commit();
    expect(memory.plan('same', {}, { confirmedLocal: true }).notes).toEqual({});
  });

  it('replans waiting inputs after an uncertain device note and ignores its late ACK', async () => {
    const memory = createWireNoteMemory();
    const local = () => memory.reserve('same', {}, { confirmedLocal: true });
    using first = await memory.reserve('same', { 'client-environment': PHONE, 'side-chat': 'side' });
    const waiting = local();
    first.markDeviceUncertain();
    using rejected = await waiting;
    expect(rejected.notes['client-environment']).toContain('切回本机');
    rejected[Symbol.dispose]();
    expect(memory.plan('same', { 'side-chat': 'side' }).notes).toEqual({ 'side-chat': 'side' });
    memory.compact('same');
    using retry = await local();
    expect(retry.notes['client-environment']).toContain('切回本机');
    retry.commit();
    first.commit();
    using next = await local();
    expect(next.notes).toEqual({});
  });

  it('ignores uncertain reservations after reset and steers without a device note', async () => {
    const memory = createWireNoteMemory();
    using stale = await memory.reserve('same', { 'client-environment': PHONE });
    memory.reset('same');
    stale.markDeviceUncertain();
    using internal = await memory.reserve('same', { 'side-chat': 'side' });
    internal.markDeviceUncertain();
    using local = await memory.reserve('same', {}, { confirmedLocal: true });
    expect(local.notes).toEqual({});
  });

  it('keeps native compaction in the same FIFO and replans waiting inputs', async () => {
    const memory = createWireNoteMemory();
    const remote = { 'client-environment': PHONE };
    memory.plan('same', remote).commit();
    using first = await memory.reserve('same', remote);
    const prepared = vi.fn();
    const pending = memory.reserve('same', remote).then(plan => { prepared(); return plan; });
    memory.compact('same');
    await Promise.resolve();
    expect(prepared).not.toHaveBeenCalled();
    first.commit();
    using next = await pending;
    expect(next.notes).toEqual(remote);
    next.commit();
    expect(memory.plan('same', remote).notes).toEqual({});
  });
});
