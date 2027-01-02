import assert from 'node:assert/strict';
import test from 'node:test';
import { providerShareHostPeer } from '@cindy/device-link';
import { parseTypedError, typedErrorStatus } from '../typed-error.mjs';
import { assertCreateRemoteTargetSupported, remoteTargetKindOf } from './remoteTargetCore.ts';
import { assertHostSshTaskUnsupported } from './create-runtime-session.ts';
import { assertHostTaskExecutionSupported, isDeviceAgentTask } from './send-preflight.ts';
import { parseRemoteTargetUnavailable } from '../../../desktop/src/shared/hostRemoteTargets.ts';

function refusal(run: () => unknown) {
  try {
    run();
  } catch (error) {
    const typed = parseTypedError(error);
    assert.ok(typed, `expected a typed error, got ${String(error)}`);
    return { ...typed, status: typedErrorStatus(typed.code), kind: parseRemoteTargetUnavailable(typed.message) };
  }
  assert.fail('expected a refusal');
}

test('task creation accepts your own computers and shared models, and refuses SSH, plugin engines and malformed targets', () => {
  assert.doesNotThrow(() => assertCreateRemoteTargetSupported({ agentDeviceId: 'device-b', agentKind: 'codex' }));
  assert.doesNotThrow(() => assertCreateRemoteTargetSupported({ agentDeviceId: 'share:abc', agentKind: 'claude-code' }));
  const ssh = refusal(() => assertCreateRemoteTargetSupported({ remoteHostId: 'fixture', agentDeviceId: 'device-b' }));
  assert.deepEqual([ssh.code, ssh.status, ssh.kind], ['UNSUPPORTED_CAPABILITY', 501, 'ssh']);
  assert.match(ssh.message, /Remote SSH tasks are not yet supported/);
  const legacy = refusal(() => assertHostSshTaskUnsupported({ remoteHostId: 'fixture' }));
  assert.equal(legacy.kind, 'ssh');
  for (const [agentDeviceId, kind] of [['device-b', 'device'], ['share:abc', 'share']]) {
    const plugin = refusal(() => assertCreateRemoteTargetSupported({ agentDeviceId, agentKind: 'acp' }));
    assert.deepEqual([plugin.code, plugin.kind], ['UNSUPPORTED_CAPABILITY', kind]);
  }
  for (const agentDeviceId of [7, 'share:', ' device-b', providerShareHostPeer('abc', 'device-b')]) {
    assert.equal(refusal(() => assertCreateRemoteTargetSupported({ agentDeviceId, agentKind: 'codex' })).code, 'INVALID_PARAMS', String(agentDeviceId));
  }
});

test('a task on this computer is not affected', () => {
  assert.doesNotThrow(() => assertCreateRemoteTargetSupported({ workingDir: '/tmp/project', agentKind: 'codex' }));
  assert.doesNotThrow(() => assertCreateRemoteTargetSupported({ agentDeviceId: null, remoteHostId: null }));
  assert.equal(remoteTargetKindOf({}), null);
  assert.doesNotThrow(() => assertHostTaskExecutionSupported({ source: 'user' }));
});

test('sending to a remote row is refused with the target type', () => {
  const device = refusal(() => assertHostTaskExecutionSupported({ source: 'user', agentDeviceId: 'device-b' }));
  assert.deepEqual([device.code, device.kind], ['UNSUPPORTED_CAPABILITY', 'device']);
  const share = refusal(() => assertHostTaskExecutionSupported({ source: 'user', agentDeviceId: 'share:abc' }));
  assert.equal(share.kind, 'share');
  const ssh = refusal(() => assertHostTaskExecutionSupported({ source: 'user', remoteHostId: 'fixture' }));
  assert.equal(ssh.kind, 'ssh');
  const teammate = refusal(() => assertHostTaskExecutionSupported({ source: 'bot' }));
  assert.deepEqual([teammate.code, teammate.kind], ['UNSUPPORTED_CAPABILITY', null]);
});

test('a scheduled task sent to one of your own computers still goes through', () => {
  const facts = { source: 'scheduler', agentDeviceId: 'device-b' };
  assert.equal(isDeviceAgentTask(facts), true);
  assert.doesNotThrow(() => assertHostTaskExecutionSupported(facts, false, false, true));
  const notReady = refusal(() => assertHostTaskExecutionSupported(facts, false, false, false));
  assert.equal(notReady.kind, 'device');
});
