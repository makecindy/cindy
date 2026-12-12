import { expect, it, vi } from 'vitest';
import type { LocalRuntimeStatus } from '../../../shared/localModelRuntime.js';
import { MAKER_INVOKE } from '../../maker-ipc/channels.js';
import type { IpcHandler } from '../../maker-ipc/ipcHandlerRegistry.js';
import { registerLocalModelHandlers } from '../ipc.js';
import { buildEmptyManagedOllamaProvider } from '../managedOllamaProvider.js';
import { createLocalModelService } from '../service.js';

vi.mock('../../lifecycle.js', () => ({ onQuit: vi.fn() }));

it.each([
  { channel: MAKER_INVOKE.LOCAL_MODEL_ENSURE, method: 'ensureProvider', args: [] },
  { channel: MAKER_INVOKE.LOCAL_MODEL_DELETE, method: 'deleteInstalled', args: ['qwen3:4b'] },
] as const)('rejects $channel if the account changes while checking readiness', async ({ channel, method, args }) => {
  let owner = { dataOwnerId: 'owner-a', generation: 1 };
  let resolveStatus!: (status: LocalRuntimeStatus) => void;
  const pendingStatus = new Promise<LocalRuntimeStatus>((resolve) => {
    resolveStatus = resolve;
  });
  const service = createLocalModelService();
  const status = vi.spyOn(service, 'status').mockReturnValue(pendingStatus);
  const write = vi.spyOn(service, method).mockResolvedValue({
    ok: true,
    created: false,
    provider: buildEmptyManagedOllamaProvider(),
  });
  const handlers = new Map<string, IpcHandler>();
  registerLocalModelHandlers(
    {
      handle: (key, handler) => {
        handlers.set(key, handler);
      },
    },
    {
      service,
      currentOwnerSession: () => owner,
      assertTrustedSender: vi.fn(),
      refreshCatalog: async () => undefined,
      broadcastChanged: vi.fn(),
      broadcastStatus: vi.fn(),
      broadcastPullProgress: vi.fn(),
      broadcastInstallProgress: vi.fn(),
    },
  );

  const request = handlers.get(channel)!({}, ...args);
  expect(status).toHaveBeenCalledOnce();
  owner = { dataOwnerId: 'owner-b', generation: 2 };
  resolveStatus({ kind: 'ready', runtime: 'ollama', appInstalled: true });

  await expect(request).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(write).not.toHaveBeenCalled();
});
