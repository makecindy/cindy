import { describe, expect, it, vi } from 'vitest';
import {
  DeviceLinkError,
  DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  DEVICE_LINK_CAPABILITY_READ_DEADLINE_V1,
  DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
  DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
  DEVICE_LINK_CAPABILITY_TRANSPORT_ACK_V2,
  type LinkAcceptPayload,
} from '@cindy/device-link';
import { PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS } from '@cindy/maker-shared/device-link-contract';
import { HistoryViewController, isHistoryViewUnavailable, projectHistoryView } from '@cindy/maker-shared/message-window';
import { invokeWithHistoryViewCapability } from '../device-link/historyViewCapability';
import { createMobileMakerTransport, type RemoteInvoke } from '../device-link/mobileMakerTransport';
import type { RemoteMessage } from '../session/types';
import { readLegacyOutboxHistory } from '../session/outboxHistoryConfirmation';
import { buildOutboxItem } from '../session/sessionOutbox';

const message: RemoteMessage = { id: 'm', clientId: 'm', sessionId: 's', role: 'assistant',
  content: 'saved answer', createdAt: '2026-09-10T00:00:00Z', toolUseId: null, agentMeta: null };
const page = { version: 1 as const, items: projectHistoryView([message], false), hasMore: false, nextCursor: null };
const accepted = (capabilities?: string[]): LinkAcceptPayload => ({ appVersion: 'test', allowlistHash: 'test', capabilities });
const historyChannels = ['local-db:messages:view', 'local-db:messages:work-details', 'local-db:messages:view-intent'];
const oldHostTransport = [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM];
const backgroundServiceTransport = [
  ...oldHostTransport, DEVICE_LINK_CAPABILITY_TRANSPORT_ACK_V2, DEVICE_LINK_CAPABILITY_READ_DEADLINE_V1,
];

describe('history capability negotiation', () => {
  it.each([undefined, ['unrelated-capability'], oldHostTransport])('falls back on old hosts with capabilities %j and still loads older messages', async (capabilities) => {
    const open = vi.fn(async () => accepted(capabilities));
    const wire = vi.fn<RemoteInvoke>(async (_device, channel) => {
      if (channel === 'local-db:messages:list') return [message] as never;
      throw new Error('unsupported channel reached old host');
    });
    const maker = createMobileMakerTransport({ deviceId: 'd',
      invoke: <T,>(device: string, channel: string, args?: unknown[]) =>
        invokeWithHistoryViewCapability(channel, open, () => wire(device, channel, args) as Promise<T>),
    });
    const view = new HistoryViewController<RemoteMessage>({
      page: before => maker.readHistoryView('s', before),
      details: (ref, after) => maker.readWorkDetails('s', ref, after),
      expanded: refs => maker.setHistoryExpanded('s', refs),
    });
    await view.refresh();
    expect(isHistoryViewUnavailable(view.getSnapshot().error)).toBe(true);
    expect(view.getSnapshot()).toMatchObject({ ready: false, loading: false });
    expect(wire).not.toHaveBeenCalled();
    expect(await maker.listMessages('s', { limit: 20 })).toEqual([message]);
    expect(await maker.listMessages('s', { limit: 20, before: 'older' })).toEqual([message]);
    expect(open).toHaveBeenCalledTimes(1);
    await expect(maker.setHistoryExpanded('s', [])).rejects.toThrow('CHANNEL_NOT_ALLOWED');
    view.setNetworkAvailable(false);
    view.setActive(false);
  });

  it.each(historyChannels)(
    'waits for the host handshake before sending %s', async (channel) => {
      let resolve!: (value: LinkAcceptPayload) => void;
      const open = vi.fn(() => new Promise<LinkAcceptPayload>(done => { resolve = done; }));
      const wire = vi.fn(async () => page);
      const pending = invokeWithHistoryViewCapability(channel, open, wire);
      expect(wire).not.toHaveBeenCalled();
      resolve(accepted([DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1]));
      expect(await pending).toBe(page);
      expect(wire).toHaveBeenCalledTimes(1);
    },
  );

  it('uses only the same peer, task, saved user row and original ID for legacy confirmation', async () => {
    const row = { ...message, role: 'user' as const, id: 'stored-row', clientId: 'original', rowid: 22 };
    const foreign = { ...row, sessionId: 'other-task' };
    const wrongId = { ...row, clientId: 'other-id' };
    const live = { ...row, rowid: undefined };
    const assistant = { ...row, role: 'assistant' as const };
    const open = vi.fn(async () => accepted());
    const wire = vi.fn<RemoteInvoke>(async () => ({ ...page, hasMore: true, nextCursor: 'older', items: [
      { type: 'messages', key: 'batch', messages: [foreign, wrongId, live, assistant] },
    ] }) as never);
    const read: RemoteInvoke = <T,>(device: string, channel: string, args?: unknown[]) =>
      invokeWithHistoryViewCapability(channel, open, () => wire(device, channel, args) as Promise<T>, true);
    const record = { deviceId: 'original-device', item: buildOutboxItem({
      sessionId: 's', clientId: 'original', text: 'hi', permissionModeAtSend: 'ask',
      readyAttachments: [], claimedUploads: [],
    }) };
    expect(await readLegacyOutboxHistory(record, read)).toBeUndefined();
    expect(wire.mock.calls).toEqual([['original-device', 'local-db:messages:view', ['s', { lazyDetails: true }]]]);
    expect(open).not.toHaveBeenCalled();
    wire.mockResolvedValueOnce({ ...page, items: [{ type: 'messages', key: 'batch', messages: [row] }] });
    expect(await readLegacyOutboxHistory(record, read)).toEqual(row);
    await expect(read('original-device', 'local-db:messages:work-details')).rejects.toMatchObject({ code: 'CHANNEL_NOT_ALLOWED' });
    await expect(read('original-device', 'local-db:messages:view-intent')).rejects.toMatchObject({ code: 'CHANNEL_NOT_ALLOWED' });
    expect(wire).toHaveBeenCalledTimes(2);
  });

  it('retires cached projection on downgrade, preserves it on transient failure, and recovers on upgrade', async () => {
    const open = vi.fn(async () => accepted([DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1]));
    const wire = vi.fn(async () => page);
    const view = new HistoryViewController<RemoteMessage>({
      page: () => invokeWithHistoryViewCapability('local-db:messages:view', open, wire),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => {},
    });
    await view.refresh();
    expect(view.getSnapshot().ready).toBe(true);
    const offline = new DeviceLinkError('NOT_CONNECTED', 'offline');
    open.mockRejectedValueOnce(offline);
    await view.refresh();
    expect(view.getSnapshot()).toMatchObject({ ready: true, error: offline });
    expect(isHistoryViewUnavailable(view.getSnapshot().error)).toBe(false);
    open.mockResolvedValueOnce(accepted());
    await view.refresh();
    expect(view.getSnapshot()).toMatchObject({ ready: false, items: [] });
    expect(isHistoryViewUnavailable(view.getSnapshot().error)).toBe(true);
    await view.refresh();
    expect(view.getSnapshot()).toMatchObject({ ready: true, error: null });
    expect(wire).toHaveBeenCalledTimes(2);
    view.setNetworkAvailable(false);
    view.setActive(false);
  });

  describe.each([
    ['Agent-Net', []],
    ['the relay', backgroundServiceTransport],
  ])('while the app is closed and its background service answers over %s', (_path, capabilities) => {
    it.each(PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS)('keeps loaded history on %s and reads again over the same handshake', async (marker) => {
      const open = vi.fn(async () => accepted([DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1]));
      const wire = vi.fn(async () => page);
      const view = new HistoryViewController<RemoteMessage>({
        page: () => invokeWithHistoryViewCapability('local-db:messages:view', open, wire),
        details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
        expanded: async () => {},
      });
      await view.refresh();
      const { items } = view.getSnapshot();
      const refusal = new Error(marker);
      open.mockResolvedValue(accepted(capabilities));
      wire.mockRejectedValueOnce(refusal);
      await view.refresh();
      expect(view.getSnapshot()).toMatchObject({ ready: true, loading: false, error: refusal });
      expect(view.getSnapshot().items).toBe(items);
      expect(wire).toHaveBeenCalledTimes(2);
      await view.refresh();
      expect(view.getSnapshot()).toMatchObject({ ready: true, error: null });
      expect(wire).toHaveBeenCalledTimes(3);
      view.setNetworkAvailable(false);
      view.setActive(false);
    });

    it.each(historyChannels)('still reports the history view as unavailable when the host refuses %s', async (channel) => {
      const refusal = new DeviceLinkError('CHANNEL_NOT_ALLOWED', `channel '${channel}' not allowed remotely`);
      const error = await invokeWithHistoryViewCapability(channel, async () => accepted(capabilities),
        async () => { throw refusal; }).catch((reason: unknown) => reason);
      expect(error).toMatchObject({ code: 'CHANNEL_NOT_ALLOWED' });
      expect(isHistoryViewUnavailable(error)).toBe(true);
    });
  });
});
