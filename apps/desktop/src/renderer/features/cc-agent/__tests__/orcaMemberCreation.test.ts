import { createInstance } from 'i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  __testing as dataOwnerTesting,
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import type { CollabDispatchOutcome } from '../../../../main/maker-ipc/collabSendOutcome';
import type { CreateWorkerForm } from '../CreateWorkerPopover';
import { createSingleOrcaWorker } from '../createSingleOrcaWorker';
import { createOrcaEnableRequest, requestCreateOrcaMember } from '../orcaMemberCreation';
import { submitSingleOrcaEnable } from '../singleOrcaEnable';

vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));

vi.mock('@/features/device-link/refreshRemoteSessions', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/device-link/refreshRemoteSessions')>(),
  refreshRemoteDeviceSessions: vi.fn().mockResolvedValue('ok'),
}));

const form: CreateWorkerForm = {
  role: 'tester',
  agent: 'codex',
  model: 'gpt-5.4',
  providerId: null,
  initialTask: 'Check the form',
  followsWorkerPermissionDefault: true,
};
const input = { leadSessionId: 'lead-1', label: 'tester-2', form };
const worker = { workerId: 'worker-1', workerSessionId: 'worker-session-1' };
const dispatchOutcome: CollabDispatchOutcome = {
  kind: 'host-send',
  accepted: false,
  code: 'SEND_FAILED',
  message: 'Agent rejected the task',
  source: 'orca-enable',
  context: 'first worker',
};

function stubIpc() {
  const enableOrca = vi.fn();
  const createWorker = vi.fn();
  const createSession = vi.fn();
  const updateSession = vi.fn();
  const invoke = vi.fn();
  vi.stubGlobal('window', {
    electronAPI: {
      maker: { enableOrca },
      localDb: { sessions: { create: createSession, update: updateSession }, orcaWorkflows: { createWorker } },
      deviceLink: { invoke },
    },
  });
  return { enableOrca, createWorker, createSession, updateSession, invoke };
}

afterEach(() => {
  dataOwnerTesting.reset();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('requesting the first Orca member', () => {
  it('returns a created worker even when the first task was not dispatched', async () => {
    const { enableOrca } = stubIpc();
    enableOrca.mockResolvedValue({ ...worker, dispatched: false, dispatchOutcome });

    await expect(createOrcaEnableRequest()(input)).resolves.toEqual({
      status: 'created',
      leadSessionId: 'lead-1',
      label: 'tester-2',
      ...worker,
      dispatched: false,
      dispatchOutcome,
    });
    expect(enableOrca).toHaveBeenCalledExactlyOnceWith('lead-1', expect.objectContaining({
      label: 'tester-2',
      role: 'tester',
      model: 'gpt-5.4',
      delegateTask: 'Check the form',
    }));
  });

  it('returns BUSY without sending the second request and runs single-mode effects before IPC', async () => {
    const { enableOrca } = stubIpc();
    const firstReceipt = Promise.withResolvers<typeof worker>();
    const beforeRequest = vi.fn();
    enableOrca.mockImplementationOnce(() => {
      expect(beforeRequest).toHaveBeenCalledTimes(1);
      return firstReceipt.promise;
    });
    const request = createOrcaEnableRequest();
    const first = request(input, beforeRequest);
    await expect(request(input)).resolves.toMatchObject({
      status: 'not-created',
      error: { code: 'BUSY' },
    });
    expect(enableOrca).toHaveBeenCalledTimes(1);

    firstReceipt.resolve(worker);
    await expect(first).resolves.toEqual({ status: 'single-complete', leadSessionId: 'lead-1' });
  });

  it('returns a confirmed remote reply with its actual worker IDs and dispatch status', async () => {
    const { invoke, enableOrca } = stubIpc();
    invoke.mockResolvedValueOnce({ supportsOrcaWorkerPermissionMode: true })
      .mockResolvedValueOnce({ ...worker, dispatched: true });

    await expect(createOrcaEnableRequest()({ ...input, deviceId: 'remote-1' })).resolves.toEqual({
      status: 'created',
      leadSessionId: 'lead-1',
      label: 'tester-2',
      ...worker,
      dispatched: true,
    });
    expect(enableOrca).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith('remote-1', 'maker:session:enable-orca', [
      'lead-1', expect.objectContaining({ label: 'tester-2' }),
    ]);
  });

  it('keeps a remote write timeout uncertain and does not use another member to confirm it', async () => {
    const { invoke } = stubIpc();
    const timeout = new Error('[DEVICE_LINK_TIMEOUT] no result from remote device');
    invoke.mockResolvedValueOnce({ supportsOrcaWorkerPermissionMode: true })
      .mockRejectedValueOnce(timeout)
      .mockResolvedValueOnce([{ sessionId: 'another-worker', label: input.label }]);

    await expect(createOrcaEnableRequest()({ ...input, deviceId: 'remote-1' })).resolves.toEqual({
      status: 'uncertain',
      leadSessionId: 'lead-1',
      error: { code: 'OTHER', ipcCode: 'DEVICE_LINK_TIMEOUT', cause: timeout },
    });
    expect(invoke.mock.calls.map(([, channel]) => channel)).toEqual([
      'maker:get-capabilities', 'maker:session:enable-orca',
    ]);
  });

  it('creates a separate Lead for a companion and returns that Lead with the created member', async () => {
    const { createSession, enableOrca, invoke } = stubIpc();
    createSession.mockResolvedValue({ id: 'companion-lead-1' });
    enableOrca.mockResolvedValue({ ...worker, dispatched: true });

    await expect(createOrcaEnableRequest()({
      ...input,
      leadSessionId: 'companion-chat-1',
      companion: {
        botId: 'bot-1',
        defaultContinueTask: 'Continue',
        fallbackTitle: 'Companion collaboration',
      },
    })).resolves.toMatchObject({ status: 'created', leadSessionId: 'companion-lead-1', ...worker });
    expect(createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: 'Check the form',
      workspaceKind: 'dialogue',
    }));
    expect(enableOrca).toHaveBeenCalledExactlyOnceWith('companion-lead-1', expect.objectContaining({
      leadBotId: 'bot-1',
      sourceSessionId: 'companion-chat-1',
      carrySourceContext: true,
    }));
    expect(invoke).not.toHaveBeenCalled();
  });

  it('does not report a companion Lead creation timeout as safe to retry', async () => {
    const { createSession, enableOrca } = stubIpc();
    createSession.mockRejectedValue(new Error('[DEVICE_LINK_TIMEOUT] no Lead receipt'));
    const companion = { botId: 'bot-1', defaultContinueTask: 'Continue', fallbackTitle: 'Collaboration' };

    await expect(createOrcaEnableRequest()({ ...input, companion })).resolves.toMatchObject({
      status: 'uncertain',
      leadSessionId: null,
    });
    expect(enableOrca).not.toHaveBeenCalled();
  });

  it('checks authorization before each of the companion writes', async () => {
    const { createSession, enableOrca, updateSession } = stubIpc();
    const companion = { botId: 'bot-1', defaultContinueTask: 'Continue', fallbackTitle: 'Collaboration' };
    const request = createOrcaEnableRequest();
    await expect(request({ ...input, companion, shouldProceed: () => false })).resolves.toMatchObject({
      status: 'not-created', leadSessionId: null, error: { code: 'CANCELLED' },
    });
    expect(createSession).not.toHaveBeenCalled();

    const leadReceipt = Promise.withResolvers<{ id: string }>();
    createSession.mockReturnValueOnce(leadReceipt.promise);
    setDataOwnerGeneration('owner-a');
    const owner = getDataOwnerGeneration();
    const pending = request({ ...input, companion, shouldProceed: () => isDataOwnerGenerationCurrent(owner) });
    expect(createSession).toHaveBeenCalledTimes(1);
    setDataOwnerGeneration('owner-b');
    leadReceipt.resolve({ id: 'companion-lead-1' });

    await expect(pending).resolves.toMatchObject({
      status: 'not-created', leadSessionId: 'companion-lead-1', error: { code: 'CANCELLED' },
    });
    expect(enableOrca).not.toHaveBeenCalled();
    expect(updateSession).not.toHaveBeenCalled();
  });

  it('dispatches companion compensation in the account that passed the final authorization check', async () => {
    const { createSession, enableOrca, updateSession } = stubIpc();
    createSession.mockResolvedValue({ id: 'companion-lead-1' });
    setDataOwnerGeneration('owner-a');
    const owner = getDataOwnerGeneration();
    const ownersAtUpdate: (string | null)[] = [];
    updateSession.mockImplementation(async () => {
      ownersAtUpdate.push(getDataOwnerGeneration().dataOwnerId);
      return { id: 'companion-lead-1', status: 'archived' };
    });
    enableOrca.mockRejectedValueOnce(new Error('[INVALID_PARAMS] unsupported collaboration settings'));
    const shouldProceed = vi.fn(() => isDataOwnerGenerationCurrent(owner))
      .mockImplementationOnce(() => true)
      .mockImplementationOnce(() => true)
      .mockImplementationOnce(() => {
        queueMicrotask(() => setDataOwnerGeneration('owner-b'));
        return isDataOwnerGenerationCurrent(owner);
      });
    const companion = { botId: 'bot-1', defaultContinueTask: 'Continue', fallbackTitle: 'Collaboration' };

    await expect(createOrcaEnableRequest()({ ...input, companion, shouldProceed })).resolves.toMatchObject({
      status: 'not-created', leadSessionId: 'companion-lead-1',
    });
    expect(getDataOwnerGeneration().dataOwnerId).toBe('owner-b');
    expect(updateSession).toHaveBeenCalledExactlyOnceWith('companion-lead-1', { status: 'archived', pinnedAt: null });
    expect(ownersAtUpdate).toEqual(['owner-a']);
  });

  it.each([
    ['DEVICE_LINK_NOT_CONNECTED', 'uncertain'],
    ['INVALID_PARAMS', 'not-created'],
  ])('handles a new companion Lead after an enable failure with %s', async (ipcCode, status) => {
    const { createSession, enableOrca, updateSession } = stubIpc();
    createSession.mockResolvedValue({ id: 'companion-lead-1' });
    updateSession.mockResolvedValue({ id: 'companion-lead-1', status: 'archived' });
    const cause = new Error(`[${ipcCode}] enable failed`);
    enableOrca.mockRejectedValue(cause);
    const companion = { botId: 'bot-1', defaultContinueTask: 'Continue', fallbackTitle: 'Collaboration' };

    await expect(createOrcaEnableRequest()({ ...input, companion })).resolves.toEqual({
      status,
      leadSessionId: 'companion-lead-1',
      error: { code: 'OTHER', ipcCode, cause },
    });
    if (status === 'not-created') {
      expect(updateSession).toHaveBeenCalledExactlyOnceWith('companion-lead-1', {
        status: 'archived', pinnedAt: null,
      });
    } else {
      expect(updateSession).not.toHaveBeenCalled();
    }
  });
});

describe('requesting an additional Orca member', () => {
  it('keeps the assigned label and recommendation flag with an older reply that omits dispatch status', async () => {
    const { createWorker } = stubIpc();
    createWorker.mockResolvedValue({ ...worker, ok: true, softLimitExceeded: true });

    await expect(requestCreateOrcaMember({ ...input, label: ' TESTER-2 ' })).resolves.toEqual({
      status: 'created',
      leadSessionId: 'lead-1',
      label: 'tester-2',
      ...worker,
      softLimitExceeded: true,
      dispatched: undefined,
    });
    expect(createWorker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      followsWorkerPermissionDefault: true,
      initialTask: 'Check the form',
    }));
  });

  it('omits the permission default marker for a manual single member', async () => {
    const { createWorker } = stubIpc();
    createWorker.mockResolvedValue({ ...worker, ok: true });

    await expect(requestCreateOrcaMember({
      ...input, form: { ...form, workerPermissionMode: 'auto' },
    }, 'single')).resolves.toMatchObject({ status: 'created', ...worker });
    expect(createWorker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      workerPermissionMode: 'auto',
      initialTask: form.initialTask,
    }));
    expect(createWorker.mock.calls[0][0]).not.toHaveProperty('followsWorkerPermissionDefault');
  });

  it('prefers the actual assigned label reported by the creation receipt', async () => {
    const { createWorker } = stubIpc();
    createWorker.mockResolvedValue({ ...worker, ok: true, label: ' TESTER-3 ' });
    await expect(requestCreateOrcaMember({ ...input, label: 'tester-2' })).resolves.toMatchObject({
      status: 'created', label: 'tester-3',
    });
  });

  it.each([
    ['DUPLICATE_LABEL', 'not-created', 'DUPLICATE_LABEL'],
    ['WORKER_CREATION_IN_PROGRESS', 'not-created', 'WORKER_CREATION_IN_PROGRESS'],
    ['NOT_FOUND', 'not-created', 'NOT_FOUND'],
    ['WORKER_LIMIT_HARD_EXCEEDED', 'not-created', 'WORKER_LIMIT_HARD_EXCEEDED'],
    ['SESSION_RUNNING', 'not-created', 'BUSY'],
    ['REMOTE_AGENT_DEVICE_UNREACHABLE', 'not-created', 'DEVICE_UNAVAILABLE'],
    ['DEVICE_LINK_ACCESS_REVOKED', 'uncertain', 'DEVICE_UNAVAILABLE'],
    ['DEVICE_LINK_NOT_CONNECTED', 'uncertain', 'OTHER'],
    ['ORCA_ENABLE_ROLLED_BACK', 'uncertain', 'OTHER'],
    ['INTERNAL', 'uncertain', 'OTHER'],
  ])('reports %s without resending the create request', async (ipcCode, status, code) => {
    const { createWorker } = stubIpc();
    const cause = new Error(`[${ipcCode}] creation failed`);
    createWorker.mockRejectedValue(cause);

    await expect(requestCreateOrcaMember(input)).resolves.toEqual({
      status,
      leadSessionId: 'lead-1',
      error: { code, cause, ...(ipcCode === code ? {} : { ipcCode }) },
    });
    expect(createWorker).toHaveBeenCalledTimes(1);
  });
});

describe('remote Orca request phases', () => {
  const remote = { ...input, deviceId: 'remote-1' };
  const operations = [
    { kind: 'enable', channel: 'maker:session:enable-orca', request: () => createOrcaEnableRequest()(remote) },
    { kind: 'append', channel: 'maker:worker:create', request: () => requestCreateOrcaMember(remote) },
  ] as const;

  describe.each(operations)('$kind', ({ kind, channel, request }) => {
    it('reports a local control refusal as definitely not created', async () => {
      const { invoke } = stubIpc();
      const cause = new Error('[DEVICE_LINK_CONTROL_DISABLED] device control is disabled locally');
      invoke.mockRejectedValueOnce(cause);

      await expect(request()).resolves.toEqual({
        status: 'not-created',
        leadSessionId: remote.leadSessionId,
        error: { code: 'DEVICE_UNAVAILABLE', ipcCode: 'DEVICE_LINK_CONTROL_DISABLED', cause },
      });
      expect(invoke.mock.calls.map(([, requested]) => requested)).toEqual([
        kind === 'enable' ? 'maker:get-capabilities' : channel,
      ]);
    });

    it.each([
      ['NOT_FOUND', 'NOT_FOUND'],
      ['ORCA_ENABLE_ROLLED_BACK', 'OTHER'],
      ['DEVICE_LINK_REMOTE_DISABLED', 'DEVICE_UNAVAILABLE'],
    ])('keeps %s uncertain when access changes after the host creates the member', async (ipcCode, code) => {
      const { invoke } = stubIpc();
      const cause = new Error(`[${ipcCode}] access changed before replying`);
      const hostWorkers = [{ workerId: 'unrelated-worker', label: 'different-label', sessionId: 'unrelated-session' }];
      invoke.mockImplementation(async (_device: string, requested: string) => {
        if (requested === 'maker:get-capabilities') return { supportsOrcaWorkerPermissionMode: true };
        if (requested === channel) {
          hostWorkers.push({ workerId: 'committed-worker', label: remote.label, sessionId: 'committed-session' });
          throw cause;
        }
        return hostWorkers;
      });

      await expect(request()).resolves.toEqual({
        status: 'uncertain',
        leadSessionId: remote.leadSessionId,
        error: { code, cause, ...(ipcCode === code ? {} : { ipcCode }) },
      });
      expect(hostWorkers).toHaveLength(2);
      expect(invoke.mock.calls.map(([, requested]) => requested)).toEqual(
        kind === 'enable' ? ['maker:get-capabilities', channel] : [channel],
      );
    });
  });

  it('reports an enable capability timeout before sending the write', async () => {
    const { invoke } = stubIpc();
    const cause = new Error('[DEVICE_LINK_TIMEOUT] capability request timed out');
    invoke.mockRejectedValueOnce(cause);

    await expect(createOrcaEnableRequest()(remote)).resolves.toEqual({
      status: 'not-created',
      leadSessionId: remote.leadSessionId,
      error: { code: 'DEVICE_UNAVAILABLE', ipcCode: 'DEVICE_LINK_TIMEOUT', cause },
    });
    expect(invoke).toHaveBeenCalledExactlyOnceWith('remote-1', 'maker:get-capabilities', ['codex']);
  });

  it('reports a project capability disconnect without attempting to append', async () => {
    const { invoke } = stubIpc();
    const cause = new Error('[DEVICE_LINK_NOT_CONNECTED] disconnected during capability request');
    invoke.mockRejectedValueOnce(cause);

    await expect(requestCreateOrcaMember({ ...remote, form: { ...form, workingDir: '/project' } })).resolves.toMatchObject({
      status: 'not-created',
      leadSessionId: remote.leadSessionId,
      error: { code: 'DEVICE_UNAVAILABLE', ipcCode: 'DEVICE_LINK_NOT_CONNECTED', cause: { cause } },
    });
    expect(invoke).toHaveBeenCalledExactlyOnceWith('remote-1', 'maker:get-capabilities', ['claude-code']);
  });

  it.each(['preflight', 'duplicate-label'] as const)('stops single-member creation on an account change during %s', async stage => {
    const { invoke } = stubIpc();
    const reply = Promise.withResolvers<unknown>();
    invoke.mockReturnValueOnce(reply.promise);
    setDataOwnerGeneration('owner-a');
    const pending = createSingleOrcaWorker({
      leadSessionId: remote.leadSessionId,
      deviceId: remote.deviceId,
      form: stage === 'preflight' ? { ...form, workingDir: '/project' } : form,
      workers: [],
      t: createInstance().t,
    });
    const channel = stage === 'preflight' ? 'maker:get-capabilities' : 'maker:worker:create';
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith(remote.deviceId, channel, expect.any(Array)));
    setDataOwnerGeneration('owner-b');
    if (stage === 'preflight') reply.resolve({ supportsOrcaWorkerProject: true });
    else reply.reject(new Error('[DUPLICATE_LABEL]'));

    await expect(pending).resolves.toBe(false);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it.each(['enable', 'append'] as const)('does not write the remote %s after switching accounts during preflight', async (kind) => {
    const { invoke } = stubIpc();
    const capabilityReply = Promise.withResolvers<{
      supportsOrcaWorkerPermissionMode: boolean;
      supportsOrcaWorkerProject: boolean;
    }>();
    invoke.mockReturnValueOnce(capabilityReply.promise);
    setDataOwnerGeneration('owner-a');
    const owner = getDataOwnerGeneration();
    const guarded = {
      ...remote,
      form: { ...form, workingDir: '/project' },
      shouldProceed: () => isDataOwnerGenerationCurrent(owner),
    };

    const pending = kind === 'enable' ? createOrcaEnableRequest()(guarded) : requestCreateOrcaMember(guarded);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('remote-1', 'maker:get-capabilities', ['claude-code']);
    setDataOwnerGeneration('owner-b');
    capabilityReply.resolve({ supportsOrcaWorkerPermissionMode: true, supportsOrcaWorkerProject: true });

    await expect(pending).resolves.toMatchObject({
      status: 'not-created', leadSessionId: remote.leadSessionId, error: { code: 'CANCELLED' },
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

describe('single-member collaboration submission', () => {
  it('starts showing the sidebar and closes the dialog before IPC resolves, then rolls back a host BUSY', async () => {
    const { enableOrca } = stubIpc();
    const receipt = Promise.withResolvers<typeof worker>();
    const t = await createInstance().init({
      lng: 'en',
      resources: { en: { translation: { newChat: { collaboration: { startFailed: 'Could not start collaboration' } } } } },
    });
    const request = createOrcaEnableRequest();
    const effects = {
      leadSessionId: input.leadSessionId,
      form,
      remoteProject: false,
      remoteDevice: false,
      t,
      enable: (beforeRequest: () => void) => request(input, beforeRequest),
      revealWorkers: vi.fn(async () => 'attached' as const),
      closeWorkers: vi.fn(async () => undefined),
      setBusy: vi.fn(),
      selectWorker: vi.fn(),
      restoreWorker: vi.fn(),
      closeDialog: vi.fn(),
      onEnabled: vi.fn(),
    };
    enableOrca.mockReturnValueOnce(receipt.promise);

    const first = submitSingleOrcaEnable(effects);
    expect(effects.revealWorkers).toHaveBeenCalledTimes(1);
    expect(effects.closeDialog).toHaveBeenCalledTimes(1);
    expect(effects.setBusy.mock.calls).toEqual([[true]]);
    expect(effects.closeWorkers).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    await submitSingleOrcaEnable(effects);
    expect(enableOrca).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();

    receipt.reject(new Error('[SESSION_RUNNING] the host rejected startup'));
    await first;
    expect(effects.closeWorkers).toHaveBeenCalledTimes(1);
    expect(effects.restoreWorker).toHaveBeenCalledTimes(1);
    expect(effects.onEnabled).not.toHaveBeenCalled();
    expect(effects.setBusy.mock.calls).toEqual([[true], [false]]);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith('Could not start collaboration');
  });
});
