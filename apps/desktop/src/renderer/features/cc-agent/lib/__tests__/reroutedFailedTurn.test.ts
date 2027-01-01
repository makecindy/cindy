import { describe, expect, it } from 'vitest';
import { isReroutedSwitch } from '../reroutedFailedTurn';

const shared = { agentKind: 'codex', providerId: 'shared-provider', agentDeviceId: 'share:provider' };
const local = { agentKind: 'codex', providerId: 'own-provider', agentDeviceId: null };
const acp = { agentKind: 'acp', providerId: 'plugin:a', agentDeviceId: null };

describe('isReroutedSwitch', () => {
  it.each([
    ['shared computer back to this computer on the same engine', shared,
      { target: 'codex', providerId: 'own-provider', agentDeviceId: null }, true],
    ['this computer to another computer on the same engine', local,
      { target: 'codex', providerId: 'own-provider', agentDeviceId: 'device-b' }, true],
    ['another built-in engine on the same computer', local,
      { target: 'pi', providerId: 'own-provider' }, true],
    ['Claude Code to a plugin engine', { agentKind: 'cc', providerId: null },
      { target: 'acp', providerId: 'plugin:a' }, true],
    ['plugin engine to Claude Code on the same computer', acp,
      { target: 'claude-code', providerId: 'own-provider' }, true],
    ['one plugin engine to another on the same computer', acp,
      { target: 'acp', providerId: 'plugin:b', agentDeviceId: null }, true],
    ['the same plugin engine', acp, { target: 'acp', providerId: 'plugin:a', agentDeviceId: null }, false],
    ['Claude Code staying on Claude Code', { agentKind: 'cc', providerId: null },
      { target: 'claude-code', providerId: 'own-provider' }, false],
    ['only the model or provider changed', shared, { target: 'codex', providerId: 'other-provider' }, false],
    ['the same shared computer', shared,
      { target: 'codex', providerId: 'shared-provider', agentDeviceId: 'share:provider' }, false],
    ['null and missing device both meaning this computer', { agentKind: 'codex', providerId: 'own-provider' },
      { target: 'codex', providerId: 'own-provider', agentDeviceId: null }, false],
    ['a route still preparing', shared,
      { target: 'codex', providerId: 'own-provider', agentDeviceId: null, preparation: 'preparing' as const }, false],
    ['a route that is unavailable', shared,
      { target: 'codex', providerId: 'own-provider', agentDeviceId: null, preparation: 'failed' as const }, false],
    ['nothing staged', shared, null, false],
  ] as const)('%s', (_name, current, intent, expected) => {
    expect(isReroutedSwitch(intent, current)).toBe(expected);
  });

  it('offers nothing without a current task', () => {
    expect(isReroutedSwitch({ target: 'pi', providerId: null }, null)).toBe(false);
  });
});
