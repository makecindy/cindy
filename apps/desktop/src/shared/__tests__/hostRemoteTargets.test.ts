import { describe, expect, it } from 'vitest';
import {
  hostClientUiCapabilities,
  hostRemoteTargetAllowed,
  hostRemoteTargetErrorI18nKey,
  parseRemoteTargetUnavailable,
  remoteTargetUnavailableMessage,
} from '../hostRemoteTargets';
import { createIpcError } from '../ipc-errors';
import { mapIpcErrorToI18nKey } from '../ipcError';

describe('Host remote target capabilities', () => {
  it('keeps only the capabilities the desktop interface reads', () => {
    expect(hostClientUiCapabilities(['ghosts-mirrors', 'remote-target:ssh', 'provider-groups', 'remote-target:ssh']))
      .toEqual(['provider-groups', 'remote-target:ssh']);
    expect(hostClientUiCapabilities(['ghosts-mirrors', 'ghosts-roster-sync'])).toEqual([]);
  });

  it('allows every target on the standalone desktop and only reported ones in client mode', () => {
    for (const kind of ['device', 'share', 'share-cross-region', 'ssh'] as const) {
      expect(hostRemoteTargetAllowed(false, undefined, kind)).toBe(true);
      expect(hostRemoteTargetAllowed(true, undefined, kind)).toBe(false);
      expect(hostRemoteTargetAllowed(true, [], kind)).toBe(false);
    }
    expect(hostRemoteTargetAllowed(true, ['remote-target:share'], 'share')).toBe(true);
    expect(hostRemoteTargetAllowed(true, ['remote-target:share'], 'share-cross-region')).toBe(false);
  });
});

describe('Host remote target refusal text', () => {
  it('maps a Host refusal to wording that names the target, keeping the older code', () => {
    const relayed = new Error(`Error invoking remote method 'maker:create-session': Error: [UNSUPPORTED_CAPABILITY] ${
      remoteTargetUnavailableMessage('share', 'Host does not yet support remote execution')}`);
    expect(parseRemoteTargetUnavailable(relayed.message)).toBe('share');
    expect(hostRemoteTargetErrorI18nKey(relayed)).toBe('hostClient.remoteTarget.share');
    expect(mapIpcErrorToI18nKey(relayed)).toBe('hostClient.remoteTarget.share');
    const ssh = createIpcError('UNSUPPORTED_CAPABILITY', remoteTargetUnavailableMessage('ssh', 'Remote SSH tasks are not yet supported in Host client mode'));
    expect(mapIpcErrorToI18nKey(ssh, { namespace: 'chat.remoteError' })).toBe('hostClient.remoteTarget.ssh');
  });

  it('leaves other unsupported-capability errors as they were', () => {
    const other = createIpcError('UNSUPPORTED_CAPABILITY', 'Host does not yet support teammate tasks');
    expect(hostRemoteTargetErrorI18nKey(other)).toBeNull();
    expect(mapIpcErrorToI18nKey(other)).toBe('ipcError.UNSUPPORTED_CAPABILITY');
  });
});
