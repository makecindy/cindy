import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { DEVICE_LINK_PUSH, type RemoteControlConsentPrompt } from '../../shared/deviceLinkIpc';
import { createRemoteControlConsentSubscriptions } from '../remoteControlConsentSubscriptions';

const request: RemoteControlConsentPrompt = {
  requestId: 'consent-1', title: 'Enable remote control?', detail: 'Test computer',
  confirmText: 'Enable', cancelText: 'Decline',
};

function fixture() {
  const ipc = new EventEmitter();
  const subscriptions = createRemoteControlConsentSubscriptions(ipc);
  return {
    ...subscriptions,
    request: (payload = request) => ipc.emit(DEVICE_LINK_PUSH.REMOTE_CONTROL_CONSENT_REQUEST, {}, payload),
    dismiss: (id = request.requestId) => ipc.emit(DEVICE_LINK_PUSH.REMOTE_CONTROL_CONSENT_DISMISSED, {}, id),
  };
}

describe('remote control consent preload subscriptions', () => {
  it('delivers an initialization request once when the renderer subscribes', () => {
    const h = fixture();
    h.request();
    h.request();
    const receive = vi.fn();
    const off = h.onRequest(receive);
    expect(receive).toHaveBeenCalledExactlyOnceWith(request);
    off();
    h.onRequest(receive);
    expect(receive).toHaveBeenCalledOnce();
  });

  it('does not replay requests dismissed before the renderer subscribes', () => {
    const h = fixture();
    h.request();
    h.dismiss();
    const receive = vi.fn();
    h.onRequest(receive);
    expect(receive).not.toHaveBeenCalled();
    h.request({ ...request, requestId: 'next' });
    expect(receive).toHaveBeenCalledExactlyOnceWith({ ...request, requestId: 'next' });
  });

  it('keeps only undismissed requests while the renderer is absent', () => {
    const h = fixture();
    h.request();
    h.request({ ...request, requestId: 'other' });
    h.dismiss();
    const receive = vi.fn();
    h.onRequest(receive);
    expect(receive).toHaveBeenCalledExactlyOnceWith({ ...request, requestId: 'other' });
  });

  it('fans out live events and buffers new requests after all subscribers leave', () => {
    const h = fixture();
    const first = vi.fn(), second = vi.fn(), dismissed = vi.fn();
    const offFirst = h.onRequest(first);
    const offSecond = h.onRequest(second);
    const offDismiss = h.onDismissed(dismissed);
    h.request();
    expect(first).toHaveBeenCalledExactlyOnceWith(request);
    expect(second).toHaveBeenCalledExactlyOnceWith(request);
    h.dismiss();
    expect(dismissed).toHaveBeenCalledExactlyOnceWith(request.requestId);
    offFirst(); offSecond(); offDismiss();
    h.request({ ...request, requestId: 'remount' });
    h.dismiss();
    h.onRequest(first);
    expect(first).toHaveBeenLastCalledWith({ ...request, requestId: 'remount' });
    expect(second).toHaveBeenCalledOnce();
    expect(dismissed).toHaveBeenCalledOnce();
  });
});
