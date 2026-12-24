import { expect, it, vi } from 'vitest';
import {
  capturePluginInteraction, createCardReplyOwnership, currentPendingSnapshot, dispatchPluginPipe, pingPluginLogic,
  confirmPluginInteraction, currentPluginMedia, recordCurrentViewActivation, runPluginInteraction,
} from '../pluginInteractionCommandsCore.js';
import { PluginUsageService } from '../../plugin-usage/service.js';
import type { PluginUsageIdentity } from '../../../shared/pluginUsage.js';
import type { DbClient } from '../../localDb/client/DbClient.js';

const identity: PluginUsageIdentity = { ghostId: 'fixture', displayName: 'Fixture', revision: 'r1', stableKey: 'fixture',
  sourceKind: 'manual', pluginId: null, organizationId: null, sourceKey: null, serverRoot: null, version: null, releaseId: null };

it.each(['owner', 'hold', 'revision', 'current'])('checks %s after a pending confirmation before recording its decision', async change => {
  let owner = 'a', hold = 1, revision = 1;
  const confirm = Promise.withResolvers<boolean>(), publish = vi.fn();
  const check = capturePluginInteraction({ owner: () => owner, profileHoldGeneration: () => hold, assertWritable() {} }, () => {
    if (revision !== 1) throw Error('revision');
  });
  const pending = runPluginInteraction(check, async () => {
    const approved = await confirmPluginInteraction(() => confirm.promise, () => { try { check(); return true; } catch { return false; } });
    if (approved !== undefined) publish(approved);
  });
  if (change === 'owner') owner = 'b';
  if (change === 'hold') hold++;
  if (change === 'revision') revision++;
  confirm.resolve(true);
  if (change === 'current') {
    await pending;
    expect(publish.mock.calls).toEqual([[true]]);
  } else {
    await expect(pending).rejects.toThrow();
    expect(publish).not.toHaveBeenCalled();
  }
});

it('reads only resident consumers and dispatches the execution pipe before fallback', async () => {
  const fallback = vi.fn(), activity = vi.fn(), run = vi.fn(async () => 7);
  expect(currentPendingSnapshot(false, { snapshot() { throw Error('other owner'); } })).toEqual({});
  expect(() => pingPluginLogic(null, vi.fn(), vi.fn())).toThrow();
  expect(await dispatchPluginPipe('fixture', { type: 'host-request' }, () => true, run, activity, vi.fn(), fallback)).toBe(7);
  expect(activity).toHaveBeenCalledWith('fixture');
  expect(() => dispatchPluginPipe('fixture', {}, () => false, run, activity, vi.fn(), fallback)).toThrow();
  expect(run).toHaveBeenCalledTimes(1);
  expect(fallback).not.toHaveBeenCalled();
  const acks = createCardReplyOwnership(), accept = vi.fn(() => true);
  let revision = 'r1';
  acks.issued('c', 'old', () => revision === 'r1');
  revision = 'r2';
  expect(acks.acknowledge({ clickId: 'old' }, accept)).toBe(false);
  expect(accept).not.toHaveBeenCalled();
  acks.issued('c', 'new', () => true);
  expect(acks.acknowledge({ clickId: 'new' }, accept)).toBe(true);
  const concurrentAccept = vi.fn(() => true);
  acks.issued('same-card', 'click-a', () => true);
  acks.issued('same-card', 'click-b', () => true);
  acks.forgetClick('click-b');
  expect(acks.acknowledge({ clickId: 'click-b' }, concurrentAccept)).toBe(false);
  expect(acks.acknowledge({ clickId: 'click-a' }, concurrentAccept)).toBe(true);
  expect(concurrentAccept).toHaveBeenCalledTimes(1);
});

it.each([true, false])('rechecks the original usage lease at the queued transactions, expired=%s', async expired => {
  const waiting = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const writes: string[] = [];
  const service = new PluginUsageService({ isCurrent: () => true, deviceName: 'fixture', warn() {},
    client: { async tx(_key: string, body: { action: string; identity?: PluginUsageIdentity }) {
      if (body.identity?.ghostId === 'blocker') { entered.resolve(); await waiting.promise; }
      else writes.push(body.action);
      return { subjectId: 'subject', historyGeneration: 1, identity: body.identity ?? identity };
    } } as unknown as DbClient });
  try {
    const first = service.bind({ ...identity, ghostId: 'blocker' });
    await entered.promise;
    let hold = 1;
    const check = capturePluginInteraction({ owner: () => 'owner', profileHoldGeneration: () => hold, assertWritable() {} }, () => {});
    const bind = service.ensure(identity, check);
    service.accept({ identity, historyGeneration: 1, subjectId: 'subject' }, 'click', 'view', null, 1,
      'main-view', null, 'user', false, check);
    if (expired) hold++;
    waiting.resolve();
    await first;
    const handle = await bind;
    expect(handle?.subjectId ?? null).toBe(expired ? null : 'subject');
    await service.close();
    expect(writes).toEqual(expired ? [] : ['bind', 'accept']);
  } finally { waiting.resolve(); await service.close(); }
});

it('withholds the media path and usage event after replacement of the source instance', () => {
  const record = vi.fn();
  const activation = { kind: 'panel', revision: 'r1', instanceId: 'fixture', eventId: 'event',
    source: 'user', owner: { dataOwnerId: 'local', ownerGeneration: 1 } } as const;
  const ghost = { enabled: true, manifest: { panel: {} }, approval: { state: 'approved', revision: 'r2' } };
  expect(() => currentPluginMedia('/fixture', () => false)).toThrow();
  recordCurrentViewActivation(activation, ghost, record);
  expect(record).not.toHaveBeenCalled();
  expect(currentPluginMedia('/fixture', () => true)).toBe('/fixture');
  ghost.approval.revision = 'r1';
  recordCurrentViewActivation(activation, ghost, record);
  expect(record).toHaveBeenCalledTimes(1);
});
