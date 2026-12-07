import type { TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';

import {
  executionDeviceErrorMessage,
  getCollaborationStartErrorMessage,
  getWorkerCreationErrorMessage,
} from '../collaborationErrors';

const t = ((key: string) => key) as unknown as TFunction;

describe('getCollaborationStartErrorMessage', () => {
  it.each([
    'INVALID_PARAMS',
    'PRECONDITION_FAILED',
    'NO_PROVIDER_FOR_AGENT',
    'PROVIDER_ROUTE_UNAVAILABLE',
    'BUDGET_MODEL_REQUIRES_API_MODE',
  ])(
    'maps %s to a controlled-device action when the Lead is remote',
    (code) => {
      expect(
        getCollaborationStartErrorMessage(new Error(`[${code}] rejected`), t, {
          remoteDevice: true,
        }),
      ).toBe(`newChat.collaboration.errors.${code}_REMOTE`);
    },
  );

  it('keeps the continue-as-single-session suffix for local draft failures', () => {
    expect(
      getCollaborationStartErrorMessage(new Error('[NO_PROVIDER_FOR_AGENT] unavailable'), t, {
        continueAsSingleSession: true,
      }),
    ).toBe('newChat.collaboration.errors.NO_PROVIDER_FOR_AGENT_CONTINUE');
  });

  it('explains revoked access and tells the user when their draft continues alone', () => {
    const failure = new Error('[DEVICE_LINK_ACCESS_REVOKED] denied');
    expect(getCollaborationStartErrorMessage(failure, t, { remoteDevice: true }))
      .toBe('settings.remoteControl.accessRevokedByPeer');
    expect(getCollaborationStartErrorMessage(failure, t, { continueAsSingleSession: true }))
      .toBe('settings.remoteControl.accessRevokedByPeernewChat.collaboration.remoteContinueNotice');
  });

  it('falls back to the generic collaboration error for unknown failures', () => {
    expect(getCollaborationStartErrorMessage(new Error('boom'), t)).toBe(
      'newChat.collaboration.startFailed',
    );
  });

  it('maps a device-link capability mismatch to the upgrade hint', () => {
    expect(
      getCollaborationStartErrorMessage(
        new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] capability missing'),
        t,
        { remoteDevice: true },
      ),
    ).toBe('newChat.collaboration.unsupportedRemoteHint');
  });
});

describe('executionDeviceErrorMessage', () => {
  it('explains why a Worker could not be created on another computer', () => {
    expect(
      executionDeviceErrorMessage(new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] x'), t, 'Mac mini', undefined),
    ).toBe('orca.createWorker.errors.deviceUnreachable');
    expect(
      executionDeviceErrorMessage(new Error('[UNSUPPORTED_CAPABILITY] x'), t, 'Mac mini', undefined),
    ).toBe('orca.createWorker.errors.deviceOutdated');
    expect(
      executionDeviceErrorMessage(new Error('[INVALID_PARAMS] working_dir must be an absolute directory on the execution device'), t, 'Mac mini', '/project'),
    ).toBe('orca.createWorker.errors.dirRejected');
  });

  it('falls back to the generic collaboration message for anything else', () => {
    expect(executionDeviceErrorMessage(new Error('[INVALID_PARAMS] x'), t, 'Mac mini', undefined)).toBeNull();
    expect(executionDeviceErrorMessage(new Error('[INTERNAL] x'), t, undefined, '/project')).toBeNull();
  });

  it.each(['REMOTE_WORKDIR_NOT_FOUND', 'REMOTE_WORKDIR_NOT_DIRECTORY', 'REMOTE_WORKDIR_INVALID', 'REMOTE_WORKDIR_UNAVAILABLE'])(
    'shows an actionable directory error for %s instead of generic startup failure', (code) => {
      expect(executionDeviceErrorMessage(new Error(`[${code}] unavailable`), t, 'Mac mini', '/project'))
        .toBe(code === 'REMOTE_WORKDIR_UNAVAILABLE' ? 'orca.createWorker.errors.dirUnavailable' : 'orca.createWorker.errors.dirRejected');
    },
  );
});

describe('remote session capacity errors', () => {
  it.each(['DEVICE_LIMIT', 'TOTAL_LIMIT'])('retains %s through INTERNAL and IPC wrappers', reason => {
    const error = new Error('Error invoking remote method: Error: [INTERNAL] [REMOTE_AGENT_BUSY] [' + reason + '] reached');
    expect(getCollaborationStartErrorMessage(error, t)).toBe('chat.remoteError.REMOTE_AGENT_' + reason);
    expect(getCollaborationStartErrorMessage(error, t, { continueAsSingleSession: true }))
      .toContain('newChat.collaboration.remoteContinueNotice');
  });

  // Unit: shared-task capacity/rate recovery errors wrapped in [REMOTE_AGENT_BUSY]
  // must resolve to sharedTaskRecovery copy instead of single-host REMOTE_AGENT_BUSY.
  it.each(['capacity', 'rate'] as const)('maps shared-task %s errors to sharedTaskRecovery copy', reason => {
    const error = new Error(`[REMOTE_AGENT_BUSY] [SHARED_TASK_RECOVERY_${reason}] [SHARED_TASK_STAGE_allocation] Shared task recovery failed`);
    expect(getCollaborationStartErrorMessage(error, t)).toBe(`sharedTaskRecovery.reason.${reason}`);
    expect(getCollaborationStartErrorMessage(error, t, { continueAsSingleSession: true }))
      .toBe(`sharedTaskRecovery.reason.${reason}newChat.collaboration.remoteContinueNotice`);
  });
});

describe('first and subsequent Worker creation errors', () => {
  it.each([false, true])('names the execution computer for a rejected directory (remote Lead: %s)', remote => {
    const translate = ((key: string, options?: { device?: string }) => `${key}:${options?.device ?? ''}`) as unknown as TFunction;
    expect(getWorkerCreationErrorMessage(new Error('[REMOTE_WORKDIR_NOT_FOUND] unavailable'), translate, {
      executionDeviceId: 'work-pc', executionDeviceName: 'Work PC', workingDir: '/gone',
    }, remote)).toBe('orca.createWorker.errors.dirRejected:Work PC');
  });

  it.each([false, true])('keeps model failures distinct from directory rejection even with a selected directory (remote Lead: %s)', remote => {
    const error = new Error('[INVALID_PARAMS] model unavailable');
    const expected = remote ? 'newChat.collaboration.errors.INVALID_PARAMS_REMOTE' : 'newChat.collaboration.errors.INVALID_PARAMS';
    expect(getWorkerCreationErrorMessage(error, t, {
      executionDeviceId: 'work-pc', executionDeviceName: 'Work PC', workingDir: '/project',
    }, remote)).toBe(expected);
    expect(getWorkerCreationErrorMessage(error, t, {
      executionDeviceId: 'work-pc', executionDeviceName: 'Work PC',
    }, remote)).toBe(expected);
    expect(getWorkerCreationErrorMessage(error, t, {}, remote)).toBe(expected);
  });

  it.each([
    'working_dir must be an absolute directory on the execution device',
    'Work PC 上找不到这个目录或不允许使用：/project。Worker 没有创建。',
  ])('retains the known legacy INVALID_PARAMS directory rejection: %s', message => {
    expect(getWorkerCreationErrorMessage(new Error(`[INVALID_PARAMS] ${message}`), t, {
      executionDeviceId: 'work-pc', executionDeviceName: 'Work PC', workingDir: '/project',
    }, false)).toBe('orca.createWorker.errors.dirRejected');
  });
});
