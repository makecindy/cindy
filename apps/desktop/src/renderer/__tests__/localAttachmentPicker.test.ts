import { describe, expect, it } from 'vitest';

import { canUseLocalAttachmentPicker } from '../components/new-chat/localAttachmentPicker';

describe('canUseLocalAttachmentPicker', () => {
  it('allows a local new-chat draft before a session exists', () => {
    expect(canUseLocalAttachmentPicker({})).toBe(true);
  });

  it('waits for an existing session identity before exposing controller-local files', () => {
    expect(
      canUseLocalAttachmentPicker({
        sessionId: 'session-loading',
        runtimeAgentKind: null,
      }),
    ).toBe(false);
  });

  it('allows an existing session after its local runtime identity resolves', () => {
    expect(
      canUseLocalAttachmentPicker({
        sessionId: 'session-local',
        runtimeAgentKind: 'claude-code',
      }),
    ).toBe(true);
  });

  it('allows an existing local ACP session once the plugin session is loaded', () => {
    const session = { sessionId: 'session-acp', runtimeAgentKind: null };

    expect(canUseLocalAttachmentPicker(session)).toBe(false);
    expect(canUseLocalAttachmentPicker({ ...session, isPluginEngineSession: true })).toBe(true);
  });

  it('keeps SSH excluded and allows device-link uploads', () => {
    expect(
      canUseLocalAttachmentPicker({
        sessionId: 'session-ssh',
        runtimeAgentKind: 'claude-code',
        remoteHostId: 'ssh-host',
      }),
    ).toBe(false);
    expect(
      canUseLocalAttachmentPicker({
        sessionId: 'session-device-link',
        runtimeAgentKind: null,
        deviceLinkDeviceId: 'remote-device',
      }),
    ).toBe(true);
  });

  it('keeps SSH excluded even with a loaded plugin session and a device link', () => {
    expect(
      canUseLocalAttachmentPicker({
        sessionId: 'session-ssh-acp',
        runtimeAgentKind: null,
        isPluginEngineSession: true,
        remoteHostId: 'ssh-host',
        deviceLinkDeviceId: 'remote-device',
      }),
    ).toBe(false);
  });
});
