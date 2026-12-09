import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CreateWorkerForm } from '../CreateWorkerPopover';
import { createOrcaEnableRequest, requestCreateOrcaMember } from '../orcaMemberCreation';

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
const dispatchOutcome = {
  ok: false,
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

afterEach(() => vi.unstubAllGlobals());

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
      error: { code: 'OTHER', cause: timeout },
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
      error: { code: 'OTHER', cause },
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

  it.each([
    ['DUPLICATE_LABEL', 'not-created', 'DUPLICATE_LABEL'],
    ['WORKER_CREATION_IN_PROGRESS', 'not-created', 'WORKER_CREATION_IN_PROGRESS'],
    ['NOT_FOUND', 'not-created', 'NOT_FOUND'],
    ['WORKER_LIMIT_HARD_EXCEEDED', 'not-created', 'WORKER_LIMIT_HARD_EXCEEDED'],
    ['REMOTE_AGENT_DEVICE_UNREACHABLE', 'not-created', 'DEVICE_UNAVAILABLE'],
    ['DEVICE_LINK_ACCESS_REVOKED', 'uncertain', 'DEVICE_UNAVAILABLE'],
    ['DEVICE_LINK_NOT_CONNECTED', 'uncertain', 'OTHER'],
    ['INTERNAL', 'uncertain', 'OTHER'],
  ])('reports %s without resending the create request', async (ipcCode, status, code) => {
    const { createWorker } = stubIpc();
    const cause = new Error(`[${ipcCode}] creation failed`);
    createWorker.mockRejectedValue(cause);

    await expect(requestCreateOrcaMember(input)).resolves.toEqual({
      status,
      leadSessionId: 'lead-1',
      error: { code, cause },
    });
    expect(createWorker).toHaveBeenCalledTimes(1);
  });
});
