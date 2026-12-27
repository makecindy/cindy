import { describe, expect, it, vi } from 'vitest';
import { createOrcaMemberCommands, type OrcaMemberCommandPorts } from '../orcaMemberCommandsCore';

function createPorts(overrides: Partial<OrcaMemberCommandPorts> = {}): OrcaMemberCommandPorts {
  return {
    projectOptions: vi.fn(async () => ({ fields: {}, remember: vi.fn(async () => undefined) })),
    assertLead: vi.fn(async () => undefined),
    enableOrca: vi.fn(async () => ({ ok: true })),
    disableOrca: vi.fn(async () => ({ ok: true as const })),
    createWorker: vi.fn(async () => ({
      ok: true,
      workerId: 'worker-1',
      workerSessionId: 'worker-session-1',
      softLimitExceeded: false,
    })) as unknown as OrcaMemberCommandPorts['createWorker'],
    sendToWorker: vi.fn() as unknown as OrcaMemberCommandPorts['sendToWorker'],
    captureAuthority: vi.fn(async () => ({ assertCurrent: async () => undefined })),
    waitForLeadHistory: vi.fn(async () => true),
    runAssignmentOnce: vi.fn() as unknown as OrcaMemberCommandPorts['runAssignmentOnce'],
    ...overrides,
  };
}

describe('Orca member commands remote working directory', () => {
  it('keeps a trailing-space POSIX directory when creating a Worker', async () => {
    const createWorker = vi.fn(async () => ({
      ok: true,
      workerId: 'worker-1',
      workerSessionId: 'worker-session-1',
      softLimitExceeded: false,
    })) as unknown as OrcaMemberCommandPorts['createWorker'];
    const commands = createOrcaMemberCommands(createPorts({ createWorker }));

    await commands.create({}, {
      leadSessionId: 'lead-1',
      role: 'developer',
      label: 'dev',
      agent: 'codex',
      executionDeviceId: 'mac-mini',
      workingDir: '/Users/demo/Interview ',
    });

    expect(createWorker).toHaveBeenCalledWith(expect.objectContaining({
      executionDeviceId: 'mac-mini',
      workingDir: '/Users/demo/Interview ',
    }));
  });

  it('keeps a trailing-space POSIX directory when enabling a team', async () => {
    const enableOrca = vi.fn(async () => ({ ok: true }));
    const commands = createOrcaMemberCommands(createPorts({ enableOrca }));

    await commands.enable({}, 'lead-1', {
      workerAgent: 'codex',
      role: 'developer',
      label: 'dev',
      executionDeviceId: 'mac-mini',
      workingDir: '/Users/demo/Interview ',
    });

    expect(enableOrca).toHaveBeenCalledWith('lead-1', expect.objectContaining({
      executionDeviceId: 'mac-mini',
      workingDir: '/Users/demo/Interview ',
    }));
  });
});
