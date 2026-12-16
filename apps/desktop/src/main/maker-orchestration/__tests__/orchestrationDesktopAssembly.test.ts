import { describe, expect, it, vi } from 'vitest';
import type { ForkOrchestrationPorts } from '../fork.js';
import type { RewindOrchestrationPorts } from '../rewind.js';

const state = vi.hoisted(() => ({
  fork: undefined as ForkOrchestrationPorts | undefined,
  rewind: undefined as RewindOrchestrationPorts | undefined,
  runtimeError: new Error('cindy-host owns the runtime; this process is a client'),
  getMaker: vi.fn(),
  handoffWindow: vi.fn(async () => 64_000),
  authorizeHistory: vi.fn(async () => ({ direct: true, target: 'peer-history' })),
  authorizeExecutor: vi.fn(async () => ({ generation: 'g-1' })),
  release: vi.fn(async () => undefined),
  invoke: vi.fn(async () => ({ ok: true })),
  setLastAssistantTranscriptUuid: vi.fn(),
  boundFork: { prepareSessionForkAtMessage: vi.fn(), createSideChat: vi.fn(), forkSessionAtMessage: vi.fn(), forkSessionStripEncrypted: vi.fn() },
  boundRewind: { previewRewindAtMessage: vi.fn(), commitRewindAtMessage: vi.fn() },
}));

vi.mock('../fork.js', () => ({
  createForkOrchestration: (ports: ForkOrchestrationPorts) => { state.fork = ports; return state.boundFork; },
}));
vi.mock('../rewind.js', () => ({
  createRewindOrchestration: (ports: RewindOrchestrationPorts) => { state.rewind = ports; return state.boundRewind; },
}));
vi.mock('../side-chat-list.js', () => ({ listSideChats: vi.fn() }));
vi.mock('../../maker-host/index.js', () => ({ getMaker: state.getMaker }));
vi.mock('../../maker-host/model-context-settings.js', () => ({ resolveDesktopHandoffWindow: state.handoffWindow }));
vi.mock('../../device-link/index.js', () => ({ remoteBackgroundInvoke: state.invoke }));
vi.mock('../../remote-agent/controller/providerShareTaskLocation.js', () => ({
  authorizeSharedTaskHistory: state.authorizeHistory,
  authorizeSharedTaskExecutor: state.authorizeExecutor,
  releaseSharedTaskAuthorization: state.release,
}));
vi.mock('../../messagePersistBroadcaster.desktop.js', () => ({
  setLastAssistantTranscriptUuid: state.setLastAssistantTranscriptUuid,
}));

state.getMaker.mockImplementation(() => { throw state.runtimeError; });
const fork = await import('../fork.desktop.js');
const rewind = await import('../rewind.desktop.js');

describe('Desktop assembly of the orchestration ports', () => {
  it('loads without a runtime and reaches the Desktop runtime only when a port is called', () => {
    expect(state.getMaker).not.toHaveBeenCalled();
    expect(fork.forkSessionAtMessage).toBe(state.boundFork.forkSessionAtMessage);
    expect(fork.prepareSessionForkAtMessage).toBe(state.boundFork.prepareSessionForkAtMessage);
    expect(fork.createSideChat).toBe(state.boundFork.createSideChat);
    expect(fork.forkSessionStripEncrypted).toBe(state.boundFork.forkSessionStripEncrypted);
    expect(rewind.commitRewindAtMessage).toBe(state.boundRewind.commitRewindAtMessage);
    expect(rewind.previewRewindAtMessage).toBe(state.boundRewind.previewRewindAtMessage);
    expect(() => state.fork!.getMaker()).toThrow(state.runtimeError);
    expect(() => state.rewind!.getMaker()).toThrow(state.runtimeError);

    const maker = { forkSdkSession: vi.fn(), getSession: vi.fn(), getSessionMeta: vi.fn(), closeSession: vi.fn() };
    state.getMaker.mockReturnValue(maker);
    expect(state.fork!.getMaker()).toBe(maker);
    expect(state.rewind!.getMaker()).toBe(maker);
    expect(state.getMaker).toHaveBeenCalledTimes(4);
  });

  it('forwards every port call with its arguments to the Desktop implementation', async () => {
    const route = { agentKind: 'codex' as const, model: 'gpt-5.5', providerId: null };
    await expect(state.fork!.resolveHandoffWindow('source', route)).resolves.toBe(64_000);
    await expect(state.rewind!.resolveHandoffWindow('rewound', route)).resolves.toBe(64_000);
    expect(state.handoffWindow.mock.calls).toEqual([['source', route], ['rewound', route]]);

    const shared = state.fork!.sharedTask;
    await expect(shared.authorizeHistory('owner', 'source', 'codex', 'gpt-5.5')).resolves.toEqual({ direct: true, target: 'peer-history' });
    await expect(shared.authorizeExecutor('owner', 'child', 'codex', 'gpt-5.5', 'device-b', true)).resolves.toEqual({ generation: 'g-1' });
    await shared.release('owner', 'child', 'g-1');
    await expect(shared.invoke('device-b', 'maker:remote-agent:v1', [{ op: 'fork' }])).resolves.toEqual({ ok: true });
    expect(state.authorizeHistory).toHaveBeenCalledWith('owner', 'source', 'codex', 'gpt-5.5');
    expect(state.authorizeExecutor).toHaveBeenCalledWith('owner', 'child', 'codex', 'gpt-5.5', 'device-b', true);
    expect(state.release).toHaveBeenCalledWith('owner', 'child', 'g-1');
    expect(state.invoke).toHaveBeenCalledWith('device-b', 'maker:remote-agent:v1', [{ op: 'fork' }]);

    state.rewind!.setLastAssistantTranscriptUuid('rewound', 'assistant-uuid');
    state.rewind!.setLastAssistantTranscriptUuid('rewound', undefined);
    expect(state.setLastAssistantTranscriptUuid.mock.calls).toEqual([['rewound', 'assistant-uuid'], ['rewound', undefined]]);
  });
});
