import { describe, expect, it, vi } from 'vitest';
import { createProcessPushSender } from '../processPush.js';

describe('process-level Device Link push routing', () => {
  it('uses the embedded client while Desktop owns the edge', () => {
    const sendViaRemoteDaemon = vi.fn(() => true);
    const sendEmbedded = vi.fn();
    const send = createProcessPushSender({
      isDelegatedToLiveDaemon: () => false,
      sendViaRemoteDaemon,
      sendEmbedded,
    });

    send('device-b', 'device-link:voice-dictionary:v1', { version: 1 });

    expect(sendEmbedded).toHaveBeenCalledExactlyOnceWith(
      'device-b', 'device-link:voice-dictionary:v1', { version: 1 },
    );
    expect(sendViaRemoteDaemon).not.toHaveBeenCalled();
  });

  it('uses the daemon bridge once the independent daemon owns the edge', () => {
    const sendViaRemoteDaemon = vi.fn(() => true);
    const sendEmbedded = vi.fn();
    const send = createProcessPushSender({
      isDelegatedToLiveDaemon: () => true,
      sendViaRemoteDaemon,
      sendEmbedded,
    });

    send('device-b', 'plugin-sync:v1', { kind: 'state' });

    expect(sendViaRemoteDaemon).toHaveBeenCalledExactlyOnceWith(
      'device-b', 'plugin-sync:v1', { kind: 'state' },
    );
    expect(sendEmbedded).not.toHaveBeenCalled();
  });

  it('does not fall back to the stopped embedded client when the daemon bridge is unavailable', () => {
    const sendEmbedded = vi.fn();
    const send = createProcessPushSender({
      isDelegatedToLiveDaemon: () => true,
      sendViaRemoteDaemon: () => false,
      sendEmbedded,
    });

    send('device-b', 'device-link:ssh-access:announce', { online: true });

    expect(sendEmbedded).not.toHaveBeenCalled();
  });
});
