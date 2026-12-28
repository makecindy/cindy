// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import { BUNDLED_CATALOG } from '@cindy/model-providers';
import type { ManagementItem, ManagementResult } from '../../../../shared/settingsManagement';
import type { CloudSettingsClient } from '../client';
import type { CloudProviderWrite } from '../cloudProviderCatalog';
import { useCloudAuthorization } from '../useCloudAuthorization';
import { useCloudProviderSetup } from '../cloudProviderSetup';
import { ProviderSetupSourceContext, type ProviderSetupSource } from '@/components/settings/providerSetupSource';
import { AddProviderWizard } from '@/components/settings/AddProviderWizard';
import { ProviderConnectionDialog } from '@/components/settings/ProviderConnectionDialog';

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (k: string) => k,
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useOptionalConfirmDialog: () => null,
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }),
}));
const toastCalls = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}));
vi.mock('@/lib/toast', () => ({ toast: toastCalls }));
vi.mock('@/hooks/useModelPricing', () => ({
  useGatewayModelPricing: () => null,
  useReferenceModelPricing: () => null,
}));
vi.mock('@/components/icons/ProviderLogoMark', () => ({
  hasProviderLogo: () => false,
  ProviderLogoMark: () => null,
}));
vi.mock('@/components/settings/useFirstRunGuideConnectionDialog', () => ({
  useFirstRunGuideConnectionDialog: () => ({ complete: vi.fn(), cancel: vi.fn() }),
}));
vi.mock('@/components/ui/use-dialog-exit', () => ({
  useDialogExit: () => ({
    closing: false,
    close: (done?: () => void) => done?.(),
  }),
}));

const makeSetupItem = (actionId: string): ManagementItem =>
  ({
    id: 'setup:apply',
    label: 'Provider setup',
    status: 'available',
    group: 'management.providerSetup',
    actions: [
      {
        id: actionId,
        label: 'connect',
        intent: 'connect',
        expiresAt: 9e15,
        fields: [
          { name: 'stage', label: 'stage', kind: 'text', required: true, maxLength: 64 },
          { name: 'secrets', label: 'secrets', kind: 'password', required: false, maxLength: 16384 },
        ],
      },
    ],
  }) as unknown as ManagementItem;

const makeOAuthPanelItem = (actionId: string, status = 'disconnected'): ManagementItem =>
  ({
    id: 'provider:openai',
    label: 'OpenAI',
    status,
    group: 'management.providers',
    actions: [
      {
        id: actionId,
        label: 'authorize',
        intent: 'authorize',
        expiresAt: 9e15,
        fields: [],
      },
    ],
  }) as unknown as ManagementItem;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('326 cloud provider setup disconnect recovery (real useCloudAuthorization)', () => {
  it('unblocks apply queue after ~60s disconnect on run failure and executes subsequent Save Key cleanly', async () => {
    vi.useFakeTimers();
    let disconnected = false;
    let actionSeq = 1;
    let stageSeq = 0;
    const onUnknown = vi.fn();
    const runStages: string[] = [];

    const client = {
      manage: vi.fn(async (command: { operation: string; operationId?: string; values?: Record<string, string> }): Promise<ManagementResult> => {
        if (disconnected) throw new Error('CLOUD_SETTINGS_UNAVAILABLE');
        if (command.operation === 'list') {
          return {
            kind: 'page',
            section: 'providers',
            offset: 0,
            items: [makeSetupItem(`00000000-0000-4000-8000-00000000000${actionSeq++}`)],
          };
        }
        if (command.operation === 'run') {
          if (command.values?.stage) runStages.push(command.values.stage);
          return { kind: 'operation', operationId: command.operationId!, phase: 'succeeded' };
        }
        throw new Error(`unexpected ${command.operation}`);
      }),
    } as unknown as CloudSettingsClient;

    const send = vi.fn(async (request: CloudProviderWrite) => {
      if (request.op === 'setup-stage') {
        return { version: 1, ownerGeneration: 1, revision: 1, value: { stageId: `stage-${++stageSeq}` } };
      }
      if (request.op === 'setup-result') {
        return { version: 1, ownerGeneration: 1, revision: 1, value: { status: 'done', value: { ok: true } } };
      }
      throw new Error(`unexpected ${request.op}`);
    });

    const { result } = renderHook(() => {
      const auth = useCloudAuthorization(
        { client, online: true, active: true, name: 'cloud-1' },
        'providers',
        { all: true },
      );
      const setup = useCloudProviderSetup({ supported: true, scopeKey: 'dev-1', send: send as never, auth, onUnknown });
      return { auth, setup };
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    disconnected = true;
    let firstError: unknown;
    await act(async () => {
      void result.current.setup.source!.builtinApiKeyStore('openai', 'sk-first').catch((e) => { firstError = e; });
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });

    expect(firstError).toBeInstanceOf(Error);
    expect((firstError as Error).message).toBe('SETUP_UNKNOWN');
    expect(toastCalls.warning).toHaveBeenCalledTimes(1);
    expect(toastCalls.warning).toHaveBeenCalledWith('settings.ghosts.remote.unknown');
    expect(toastCalls.error).not.toHaveBeenCalled();
    expect(onUnknown).toHaveBeenCalledTimes(1);
    expect(result.current.auth.settling).toBe(false);
    expect(result.current.auth.operation).toBeUndefined();

    disconnected = false;
    let secondDone = false;
    await act(async () => {
      await result.current.setup.source!.builtinApiKeyStore('anthropic', 'sk-second');
      secondDone = true;
    });

    expect(secondDone).toBe(true);
    expect(runStages).toEqual(['stage-2']);
  });

  it('unblocks apply queue after running OAuth poll disconnects across online false -> true and executes next Save Key', async () => {
    vi.useFakeTimers();
    let disconnected = false;
    let actionSeq = 1;
    let stageSeq = 0;
    let runCount = 0;

    const client = {
      manage: vi.fn(async (command: { operation: string; operationId?: string }): Promise<ManagementResult> => {
        if (disconnected) throw new Error('CLOUD_SETTINGS_UNAVAILABLE');
        if (command.operation === 'list') {
          return {
            kind: 'page',
            section: 'providers',
            offset: 0,
            items: [makeSetupItem(`00000000-0000-4000-8000-00000000010${actionSeq++}`)],
          };
        }
        if (command.operation === 'run') {
          runCount += 1;
          return {
            kind: 'operation',
            operationId: command.operationId!,
            phase: runCount === 1 ? 'running' : 'succeeded',
          };
        }
        throw new Error(`unexpected ${command.operation}`);
      }),
    } as unknown as CloudSettingsClient;

    const send = vi.fn(async (request: CloudProviderWrite) => {
      if (request.op === 'setup-stage') {
        return { version: 1, ownerGeneration: 1, revision: 1, value: { stageId: `stage-${++stageSeq}` } };
      }
      if (request.op === 'setup-result') {
        return { version: 1, ownerGeneration: 1, revision: 1, value: { status: 'done', value: { ok: true } } };
      }
      throw new Error(`unexpected ${request.op}`);
    });

    const { result, rerender } = renderHook(
      ({ online }: { online: boolean }) => {
        const auth = useCloudAuthorization(
          { client, online, active: true, name: 'cloud-1' },
          'providers',
          { all: true },
        );
        const setup = useCloudProviderSetup({ supported: true, scopeKey: 'dev-1', send: send as never, auth });
        return { auth, setup };
      },
      { initialProps: { online: true } },
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    let loginError: unknown;
    await act(async () => {
      void result.current.setup.source!.providerOAuthLogin('openai').catch((e) => { loginError = e; });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.auth.operation?.phase).toBe('running');

    disconnected = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
    });
    rerender({ online: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });

    expect(loginError).toBeInstanceOf(Error);
    expect((loginError as Error).message).toBe('SETUP_UNKNOWN');
    expect(result.current.auth.settling).toBe(false);

    disconnected = false;
    rerender({ online: true });

    let saved = false;
    await act(async () => {
      await result.current.setup.source!.builtinApiKeyStore('openai', 'sk-after');
      saved = true;
    });
    expect(saved).toBe(true);
    expect(runCount).toBe(2);
  });

  it('does not leak settled when !current() happens right before onSettled', async () => {
    vi.useFakeTimers();
    let listGate: (() => void) | null = null;
    let actionSeq = 1;
    let stageSeq = 0;
    let runCalls = 0;

    const client = {
      manage: vi.fn(async (command: { operation: string; operationId?: string }): Promise<ManagementResult> => {
        if (command.operation === 'list') {
          if (runCalls === 1) {
            await new Promise<void>((resolve) => { listGate = resolve; });
          }
          return {
            kind: 'page',
            section: 'providers',
            offset: 0,
            items: [makeSetupItem(`00000000-0000-4000-8000-00000000020${actionSeq++}`)],
          };
        }
        if (command.operation === 'run') {
          runCalls += 1;
          if (runCalls === 1) throw new Error('CLOUD_SETTINGS_UNAVAILABLE');
          return { kind: 'operation', operationId: command.operationId!, phase: 'succeeded' };
        }
        if (command.operation === 'status') {
          throw new Error('NOT_FOUND');
        }
        throw new Error(`unexpected ${command.operation}`);
      }),
    } as unknown as CloudSettingsClient;

    const send = vi.fn(async (request: CloudProviderWrite) => {
      if (request.op === 'setup-stage') {
        return { version: 1, ownerGeneration: 1, revision: 1, value: { stageId: `stage-${++stageSeq}` } };
      }
      if (request.op === 'setup-result') {
        return { version: 1, ownerGeneration: 1, revision: 1, value: { status: 'done', value: { ok: true } } };
      }
      throw new Error(`unexpected ${request.op}`);
    });

    const { result, rerender } = renderHook(
      ({ online }: { online: boolean }) => {
        const auth = useCloudAuthorization(
          { client, online, active: true, name: 'cloud-1' },
          'providers',
          { all: true },
        );
        const setup = useCloudProviderSetup({ supported: true, scopeKey: 'dev-1', send: send as never, auth });
        return { auth, setup };
      },
      { initialProps: { online: true } },
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    let firstError: unknown;
    await act(async () => {
      void result.current.setup.source!.builtinApiKeyStore('openai', 'sk-1').catch((e) => { firstError = e; });
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(listGate).not.toBeNull();

    listGate!();
    await Promise.resolve();
    await Promise.resolve();
    rerender({ online: false });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(firstError).toBeInstanceOf(Error);
    expect((firstError as Error).message).toBe('SETUP_UNKNOWN');
  });

  it('isolates account/instance switch so old unknown exhaustion never touches new client or pops toast', async () => {
    vi.useFakeTimers();
    let client1Down = false;
    const makeClient = (id: string, isDown: () => boolean) =>
      ({
        manage: vi.fn(async (command: { operation: string; operationId?: string }): Promise<ManagementResult> => {
          if (isDown()) throw new Error('CLOUD_SETTINGS_UNAVAILABLE');
          if (command.operation === 'list') {
            return {
              kind: 'page',
              section: 'providers',
              offset: 0,
              items: [makeSetupItem(`00000000-0000-4000-8000-00000000030${id}`)],
            };
          }
          if (command.operation === 'run') {
            return { kind: 'operation', operationId: command.operationId!, phase: 'running' };
          }
          if (command.operation === 'status') {
            return { kind: 'operation', operationId: command.operationId!, phase: 'running' };
          }
          throw new Error(`unexpected ${command.operation}`);
        }),
      }) as unknown as CloudSettingsClient;

    const client1 = makeClient('1', () => client1Down);
    const client2 = makeClient('2', () => false);
    const send = vi.fn(async (request: CloudProviderWrite) => ({
      version: 1,
      ownerGeneration: 1,
      revision: 1,
      value: request.op === 'setup-stage' ? { stageId: 'stage-1' } : { status: 'done', value: { ok: true } },
    }));

    const { result, rerender } = renderHook(
      ({ client }: { client: CloudSettingsClient }) => {
        const auth = useCloudAuthorization(
          { client, online: true, active: true, name: 'cloud' },
          'providers',
          { all: true },
        );
        const setup = useCloudProviderSetup({ supported: true, send: send as never, auth });
        return { auth, setup };
      },
      { initialProps: { client: client1 } },
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    client1Down = true;
    let oldErr: unknown;
    await act(async () => {
      void result.current.setup.source!.builtinApiKeyStore('openai', 'sk-old').catch((e) => { oldErr = e; });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.auth.settling).toBe(true);

    rerender({ client: client2 });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(oldErr).toBeInstanceOf(Error);
    expect((oldErr as Error).message).toBe('SETUP_UNKNOWN');
    expect(toastCalls.warning).not.toHaveBeenCalled();
    expect(result.current.auth.operation).toBeUndefined();
    expect(result.current.auth.settling).toBe(false);

    await act(async () => {
      void result.current.auth.run(result.current.auth.items[0]!, result.current.auth.items[0]!.actions[0]!, { stage: 's' }, { confirmed: true });
      await Promise.resolve();
      await Promise.resolve();
    });
    const newOpId = result.current.auth.operation?.operationId;
    expect(newOpId).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(65_000);
    });

    expect(result.current.auth.operation?.operationId).toBe(newOpId);
    expect(toastCalls.warning).not.toHaveBeenCalled();
  });

  it('auto-rechecks a normal panel OAuth item once on reconnect from unreadable without looping', async () => {
    vi.useFakeTimers();
    let disconnected = false;
    let statusCalls = 0;

    const client = {
      manage: vi.fn(async (command: { operation: string; operationId?: string }): Promise<ManagementResult> => {
        if (command.operation === 'status') statusCalls += 1;
        if (disconnected) throw new Error('CLOUD_SETTINGS_UNAVAILABLE');
        if (command.operation === 'list') {
          return {
            kind: 'page',
            section: 'providers',
            offset: 0,
            items: [makeOAuthPanelItem('00000000-0000-4000-8000-000000000401')],
          };
        }
        throw new Error('CLOUD_SETTINGS_UNAVAILABLE');
      }),
    } as unknown as CloudSettingsClient;

    const { result, rerender } = renderHook(
      ({ online }: { online: boolean }) =>
        useCloudAuthorization({ client, online, active: true, name: 'cloud-1' }, 'providers'),
      { initialProps: { online: true } },
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    disconnected = true;
    await act(async () => {
      await result.current.run(result.current.items[0]!, result.current.items[0]!.actions[0]!);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });
    expect(result.current.settling).toBe(true);
    expect(result.current.checking).toBe(false);

    rerender({ online: false });
    const statusCallsBeforeReconnect = statusCalls;
    rerender({ online: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(65_000);
    });

    expect(statusCalls - statusCallsBeforeReconnect).toBe(1);
    expect(result.current.settling).toBe(true);
    expect(result.current.checking).toBe(false);
  });

  it('keeps normal recovery within 60s unchanged', async () => {
    vi.useFakeTimers();
    let failRun = true;
    const client = {
      manage: vi.fn(async (command: { operation: string; operationId?: string }): Promise<ManagementResult> => {
        if (command.operation === 'list') {
          return {
            kind: 'page',
            section: 'providers',
            offset: 0,
            items: [makeSetupItem('00000000-0000-4000-8000-000000000501')],
          };
        }
        if (command.operation === 'run' && failRun) {
          failRun = false;
          throw new Error('CLOUD_SETTINGS_UNAVAILABLE');
        }
        if (command.operation === 'status') {
          return { kind: 'operation', operationId: command.operationId!, phase: 'succeeded' };
        }
        throw new Error(`unexpected ${command.operation}`);
      }),
    } as unknown as CloudSettingsClient;

    const send = vi.fn(async (request: CloudProviderWrite) => ({
      version: 1,
      ownerGeneration: 1,
      revision: 1,
      value: request.op === 'setup-stage' ? { stageId: 'stage-fast' } : { status: 'done', value: { ok: true } },
    }));

    const { result } = renderHook(() => {
      const auth = useCloudAuthorization(
        { client, online: true, active: true, name: 'cloud-1' },
        'providers',
        { all: true },
      );
      const setup = useCloudProviderSetup({ supported: true, send: send as never, auth });
      return { auth, setup };
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    let resolved = false;
    await act(async () => {
      void result.current.setup.source!.builtinApiKeyStore('openai', 'sk-fast').then(() => { resolved = true; });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(resolved).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });

    expect(resolved).toBe(true);
    expect(toastCalls.warning).not.toHaveBeenCalled();
    expect(toastCalls.error).not.toHaveBeenCalled();
  });

  it('warns once and unblocks queue when status directly returns phase unknown after instance restart', async () => {
    vi.useFakeTimers();
    let actionSeq = 1;
    let stageSeq = 0;
    let runCount = 0;

    const client = {
      manage: vi.fn(async (command: { operation: string; operationId?: string }): Promise<ManagementResult> => {
        if (command.operation === 'list') {
          return {
            kind: 'page',
            section: 'providers',
            offset: 0,
            items: [makeSetupItem(`00000000-0000-4000-8000-00000000060${actionSeq++}`)],
          };
        }
        if (command.operation === 'run') {
          runCount += 1;
          return {
            kind: 'operation',
            operationId: command.operationId!,
            phase: runCount === 1 ? 'running' : 'succeeded',
          };
        }
        if (command.operation === 'status') {
          return { kind: 'operation', operationId: command.operationId!, phase: 'unknown' };
        }
        throw new Error(`unexpected ${command.operation}`);
      }),
    } as unknown as CloudSettingsClient;

    const send = vi.fn(async (request: CloudProviderWrite) => ({
      version: 1,
      ownerGeneration: 1,
      revision: 1,
      value: request.op === 'setup-stage' ? { stageId: `stage-${++stageSeq}` } : { status: 'done', value: { ok: true } },
    }));

    const { result } = renderHook(() => {
      const auth = useCloudAuthorization(
        { client, online: true, active: true, name: 'cloud-1' },
        'providers',
        { all: true },
      );
      const setup = useCloudProviderSetup({ supported: true, scopeKey: 'dev-1', send: send as never, auth });
      return { auth, setup };
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    let firstError: unknown;
    await act(async () => {
      void result.current.setup.source!.providerOAuthLogin('openai').catch((e) => { firstError = e; });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.auth.operation?.phase).toBe('running');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });

    expect(firstError).toBeInstanceOf(Error);
    expect((firstError as Error).message).toBe('SETUP_UNKNOWN');
    expect(toastCalls.warning).toHaveBeenCalledTimes(1);
    expect(toastCalls.warning).toHaveBeenCalledWith('settings.ghosts.remote.unknown');
    expect(toastCalls.error).not.toHaveBeenCalled();

    let nextSaved = false;
    await act(async () => {
      await result.current.setup.source!.builtinApiKeyStore('openai', 'sk-after-restart');
      nextSaved = true;
    });
    expect(nextSaved).toBe(true);
    expect(runCount).toBe(2);
  });

  it('converts setup-result read failure after succeeded operation into SETUP_UNKNOWN with single warning', async () => {
    let actionSeq = 1;
    const onUnknown = vi.fn();
    const client = {
      manage: vi.fn(async (command: { operation: string; operationId?: string }): Promise<ManagementResult> => {
        if (command.operation === 'list') {
          return {
            kind: 'page',
            section: 'providers',
            offset: 0,
            items: [makeSetupItem(`00000000-0000-4000-8000-00000000070${actionSeq++}`)],
          };
        }
        if (command.operation === 'run') {
          return { kind: 'operation', operationId: command.operationId!, phase: 'succeeded' };
        }
        throw new Error(`unexpected ${command.operation}`);
      }),
    } as unknown as CloudSettingsClient;

    const send = vi.fn(async (request: CloudProviderWrite) => {
      if (request.op === 'setup-stage') {
        return { version: 1, ownerGeneration: 1, revision: 1, value: { stageId: 'stage-result-err' } };
      }
      if (request.op === 'setup-result') {
        throw new Error('CLOUD_SETTINGS_UNAVAILABLE');
      }
      throw new Error(`unexpected ${request.op}`);
    });

    const { result } = renderHook(() => {
      const auth = useCloudAuthorization(
        { client, online: true, active: true, name: 'cloud-1' },
        'providers',
        { all: true },
      );
      const setup = useCloudProviderSetup({ supported: true, scopeKey: 'dev-1', send: send as never, auth, onUnknown });
      return { auth, setup };
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    let err: unknown;
    await act(async () => {
      await result.current.setup.source!.providerOAuthLogin('openai').catch((e) => { err = e; });
    });

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('SETUP_UNKNOWN');
    expect(onUnknown).toHaveBeenCalledTimes(1);
    expect(toastCalls.warning).toHaveBeenCalledTimes(1);
    expect(toastCalls.warning).toHaveBeenCalledWith('settings.ghosts.remote.unknown');
    expect(toastCalls.error).not.toHaveBeenCalled();
  });

  it('treats lost status receipt with readable setup list as SETUP_UNKNOWN instead of SETUP_FAILED', async () => {
    vi.useFakeTimers();
    let actionSeq = 1;
    const onUnknown = vi.fn();
    const client = {
      manage: vi.fn(async (command: { operation: string }): Promise<ManagementResult> => {
        if (command.operation === 'list') {
          return {
            kind: 'page',
            section: 'providers',
            offset: 0,
            items: [makeSetupItem(`00000000-0000-4000-8000-00000000080${actionSeq++}`)],
          };
        }
        if (command.operation === 'run') {
          throw new Error('CLOUD_SETTINGS_UNAVAILABLE');
        }
        if (command.operation === 'status') {
          throw new Error('NOT_FOUND');
        }
        throw new Error(`unexpected ${command.operation}`);
      }),
    } as unknown as CloudSettingsClient;

    const send = vi.fn(async (request: CloudProviderWrite) => ({
      version: 1,
      ownerGeneration: 1,
      revision: 1,
      value: request.op === 'setup-stage' ? { stageId: 'stage-lost-receipt' } : { status: 'done', value: { ok: true } },
    }));

    const { result } = renderHook(() => {
      const auth = useCloudAuthorization(
        { client, online: true, active: true, name: 'cloud-1' },
        'providers',
        { all: true },
      );
      const setup = useCloudProviderSetup({ supported: true, scopeKey: 'dev-1', send: send as never, auth, onUnknown });
      return { auth, setup };
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    let err: unknown;
    await act(async () => {
      void result.current.setup.source!.providerOAuthLogin('openai').catch((e) => { err = e; });
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('SETUP_UNKNOWN');
    expect(onUnknown).toHaveBeenCalledTimes(1);
    expect(toastCalls.warning).toHaveBeenCalledTimes(1);
    expect(toastCalls.warning).toHaveBeenCalledWith('settings.ghosts.remote.unknown');
    expect(toastCalls.error).not.toHaveBeenCalled();
  });

  it('clears loading when reconnect verification replaces an in-flight list read', async () => {
    vi.useFakeTimers();
    let disconnected = false;
    let reconnectLists = 0;
    let resolveFirstList: ((value: ManagementResult) => void) | undefined;
    const client = {
      manage: vi.fn(async (command: { operation: string; operationId?: string }): Promise<ManagementResult> => {
        if (command.operation === 'list') {
          if (reconnectLists > 0) {
            reconnectLists += 1;
            if (reconnectLists === 2)
              return new Promise<ManagementResult>((resolve) => {
                resolveFirstList = resolve;
              });
            return {
              kind: 'page',
              section: 'providers',
              offset: 0,
              items: [makeOAuthPanelItem('00000000-0000-4000-8000-000000000402', 'connected')],
            };
          }
          if (disconnected) throw new Error('CLOUD_SETTINGS_UNAVAILABLE');
          return {
            kind: 'page',
            section: 'providers',
            offset: 0,
            items: [makeOAuthPanelItem('00000000-0000-4000-8000-000000000402')],
          };
        }
        if (command.operation === 'status') throw new Error('STATUS_FAILED');
        if (disconnected) throw new Error('CLOUD_SETTINGS_UNAVAILABLE');
        throw new Error(`unexpected ${command.operation}`);
      }),
    } as unknown as CloudSettingsClient;

    const { result, rerender } = renderHook(
      ({ online }: { online: boolean }) =>
        useCloudAuthorization({ client, online, active: true, name: 'cloud-1' }, 'providers'),
      { initialProps: { online: true } },
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    disconnected = true;
    await act(async () => {
      await result.current.run(result.current.items[0]!, result.current.items[0]!.actions[0]!);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });
    expect(result.current.settling).toBe(true);
    expect(result.current.checking).toBe(false);

    rerender({ online: false });
    await act(async () => {
      await Promise.resolve();
    });
    reconnectLists = 1;
    await act(async () => {
      rerender({ online: true });
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
    });

    expect(resolveFirstList).toBeDefined();
    expect(result.current.settling).toBe(false);
    expect(result.current.loading).toBe(false);

    resolveFirstList?.({
      kind: 'page',
      section: 'providers',
      offset: 0,
      items: [makeOAuthPanelItem('00000000-0000-4000-8000-000000000402', 'connected')],
    });
    await act(async () => {
      for (let index = 0; index < 4; index += 1) await Promise.resolve();
    });
    expect(result.current.loading).toBe(false);
  });

  it('records one throttled controlled diagnostic when setup-result fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 120_000);
    const logToMain = vi.fn();
    vi.stubGlobal('electronAPI', { logToMain });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let actionSeq = 1;
    const client = {
      manage: vi.fn(async (command: { operation: string; operationId?: string }): Promise<ManagementResult> => {
        if (command.operation === 'list') {
          return {
            kind: 'page',
            section: 'providers',
            offset: 0,
            items: [makeSetupItem(`00000000-0000-4000-8000-00000000090${actionSeq++}`)],
          };
        }
        if (command.operation === 'run') {
          return { kind: 'operation', operationId: command.operationId!, phase: 'succeeded' };
        }
        throw new Error(`unexpected ${command.operation}`);
      }),
    } as unknown as CloudSettingsClient;
    const send = vi.fn(async (request: CloudProviderWrite) => {
      if (request.op === 'setup-stage') {
        return { version: 1, ownerGeneration: 1, revision: 1, value: { stageId: 'stage-diagnostic' } };
      }
      if (request.op === 'setup-result') throw new Error('INVALID_RECEIPT');
      throw new Error(`unexpected ${request.op}`);
    });
    const { result } = renderHook(() => {
      const auth = useCloudAuthorization(
        { client, online: true, active: true, name: 'cloud-1' },
        'providers',
        { all: true },
      );
      const setup = useCloudProviderSetup({ supported: true, scopeKey: 'dev-1', send: send as never, auth });
      return { auth, setup };
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    try {
      await act(async () => {
        await expect(result.current.setup.source!.builtinApiKeyStore('openai', 'sk-first')).rejects.toThrow(
          'SETUP_UNKNOWN',
        );
      });
      await act(async () => {
        await expect(result.current.setup.source!.builtinApiKeyStore('openai', 'sk-second')).rejects.toThrow(
          'SETUP_UNKNOWN',
        );
      });
      expect(logToMain).toHaveBeenCalledTimes(1);
      expect(logToMain).toHaveBeenCalledWith(
        'warn',
        'CloudProviderSetup',
        'provider setup read failed ' +
          JSON.stringify({ operation: 'setup-result', stage: 'read', code: 'INVALID_RECEIPT' }),
      );
      expect(JSON.stringify(logToMain.mock.calls)).not.toContain('sk-first');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      await act(async () => {
        await expect(result.current.setup.source!.builtinApiKeyStore('openai', 'sk-third')).rejects.toThrow(
          'SETUP_UNKNOWN',
        );
      });
      expect(logToMain).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe('326 UI callers: SETUP_UNKNOWN copy suppression and same-modal ID reuse', () => {
  const baseSetupSource = (overrides: Partial<ProviderSetupSource>): ProviderSetupSource => ({
    localRuntimes: false,
    scopeKey: 'dev-1',
    listProviderPresets: vi.fn(async () => ({ presets: [], modelRegistry: [] })) as never,
    scanLocalCli: vi.fn(async () => ({ detections: [] })) as never,
    readProvider: vi.fn(async () => undefined),
    fetchProviderModels: vi.fn(async () => ({ ok: true, models: [] })) as never,
    testProviderConnection: vi.fn(async () => ({ ok: true, latencyMs: 10, decision: 'ok' })) as never,
    builtinApiKeyStore: vi.fn(async () => undefined),
    createCustomProvider: vi.fn(async () => ({ ok: true })) as never,
    updateCustomProvider: vi.fn(async () => ({ ok: true })) as never,
    deleteCustomProvider: vi.fn(async () => undefined),
    readCustomProviderKey: vi.fn(async () => null),
    providerOAuthLogin: vi.fn(async () => ({ ok: true })) as never,
    providerOAuthCancel: vi.fn(async () => ({ ok: true })) as never,
    ...overrides,
  });

  const xaiRow = {
    id: 'xai',
    name: 'xAI',
    source: 'builtin',
    agents: ['codex'],
    auth: { method: 'oauth' },
    routing: {},
    models: { codex: [] },
    connected: false,
  } as unknown as ProviderView;

  async function startXaiLogin(overrides: Partial<ProviderSetupSource>) {
    const createCustomProvider = vi.fn(async (_config: { id: string }) => ({ ok: true }));
    const deleteCustomProvider = vi.fn(async () => undefined);
    const onDone = vi.fn();
    const source = baseSetupSource({
      createCustomProvider: createCustomProvider as never,
      deleteCustomProvider,
      readProvider: vi.fn(async (id: string) => ({ id, connected: true } as unknown as ProviderView)),
      ...overrides,
    });
    render(
      <ProviderSetupSourceContext.Provider value={source}>
        <AddProviderWizard providers={[xaiRow]} onClose={vi.fn()} onDone={onDone} onOpenCustomForm={vi.fn()} />
      </ProviderSetupSourceContext.Provider>,
    );
    fireEvent.click(await screen.findByTitle('xAI'));
    const login = async () =>
      fireEvent.click(await screen.findByRole('button', { name: /settings\.connections\.xai\.deviceLogin/i }));
    return { createCustomProvider, deleteCustomProvider, onDone, login };
  }

  it.each([
    ['a failed result', async () => ({ ok: false, reason: 'login_failed' })],
    ['a rejected call', async () => { throw new Error('CLOUD_SETTINGS_UNAVAILABLE'); }],
  ])('AddProviderWizard OAuth: keeps reusing a connected provider after %s', async (_case, fail) => {
    const providerOAuthLogin = vi
      .fn()
      .mockRejectedValueOnce(new Error('SETUP_UNKNOWN'))
      .mockImplementationOnce(fail)
      .mockResolvedValueOnce({ ok: true });
    const wizard = await startXaiLogin({ providerOAuthLogin: providerOAuthLogin as never });

    await wizard.login();
    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(1));
    await wizard.login();
    await waitFor(() => expect(toastCalls.error).toHaveBeenCalledTimes(1));
    await wizard.login();
    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(3));

    const ids = providerOAuthLogin.mock.calls.map((call) => call[0]);
    expect(wizard.createCustomProvider).toHaveBeenCalledTimes(1);
    expect(ids).toEqual([ids[0], ids[0], ids[0]]);
    expect(wizard.deleteCustomProvider).not.toHaveBeenCalled();
    await waitFor(() => expect(wizard.onDone).toHaveBeenCalledWith(ids[0]));
  });

  it('AddProviderWizard OAuth: keeps reusing a connected provider after the user cancels a retry', async () => {
    let rejectLogin!: (error: Error) => void;
    const providerOAuthLogin = vi
      .fn()
      .mockRejectedValueOnce(new Error('SETUP_UNKNOWN'))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectLogin = reject; }))
      .mockResolvedValueOnce({ ok: true });
    const wizard = await startXaiLogin({
      providerOAuthLogin: providerOAuthLogin as never,
      providerOAuthCancel: vi.fn(async () => {
        rejectLogin(new Error('SETUP_UNKNOWN'));
        return { ok: true as const };
      }),
    });

    await wizard.login();
    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(1));
    await wizard.login();
    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(2));
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: /settings\.providers\.button\.cancel/i }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await wizard.login();
    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(3));

    const ids = providerOAuthLogin.mock.calls.map((call) => call[0]);
    expect(wizard.createCustomProvider).toHaveBeenCalledTimes(1);
    expect(ids).toEqual([ids[0], ids[0], ids[0]]);
    expect(wizard.deleteCustomProvider).not.toHaveBeenCalled();
    expect(toastCalls.error).not.toHaveBeenCalled();
  });

  it.each(['a failed retry', 'a cancelled retry'] as const)(
    'AddProviderWizard OAuth: does not bring back the old id after %s when the provider was picked again',
    async (outcome) => {
      let rejectLogin!: (error: Error) => void;
      let answerRead!: (view: ProviderView) => void;
      const providerOAuthLogin = vi
        .fn()
        .mockRejectedValueOnce(new Error('SETUP_UNKNOWN'))
        .mockImplementationOnce(outcome === 'a failed retry'
          ? async () => ({ ok: false, reason: 'login_failed' })
          : () => new Promise((_resolve, reject) => { rejectLogin = reject; }))
        .mockResolvedValueOnce({ ok: true });
      const readProvider = vi.fn(() => new Promise<ProviderView>((resolve) => { answerRead = resolve; }));
      const wizard = await startXaiLogin({
        providerOAuthLogin: providerOAuthLogin as never,
        readProvider,
        providerOAuthCancel: vi.fn(async () => {
          rejectLogin(new Error('SETUP_UNKNOWN'));
          return { ok: true as const };
        }),
      });

      await wizard.login();
      await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(1));
      await wizard.login();
      await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(2));
      if (outcome === 'a cancelled retry')
        fireEvent.click(await screen.findByRole('button', { name: /settings\.providers\.button\.cancel/i }));
      await waitFor(() => expect(readProvider).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole('button', { name: /settings\.providers\.wizard\.back/i }));
      fireEvent.click(await screen.findByTitle('xAI'));
      await act(async () => {
        answerRead({ id: providerOAuthLogin.mock.calls[0]![0], connected: true } as unknown as ProviderView);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await wizard.login();
      await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(3));

      const ids = providerOAuthLogin.mock.calls.map((call) => call[0]);
      expect(wizard.createCustomProvider).toHaveBeenCalledTimes(2);
      expect(ids[2]).not.toBe(ids[0]);
      expect(wizard.deleteCustomProvider).not.toHaveBeenCalled();
    },
  );

  const probeDraft = {
    config: {
      id: 'my-gateway',
      name: 'My Gateway',
      auth: { method: 'apiKey' as const },
      runtimes: {
        'claude-code': {
          baseUrl: 'https://gateway.example.test/v1',
          wireProtocol: 'anthropic-messages' as const,
          models: [{ id: 'gpt-x', name: 'GPT X', defaultEnabled: true }],
        },
      },
    },
    keys: { 'claude-code': 'sk-keep-me' },
  };

  async function probeTwice(method: 'fetchProviderModels' | 'testProviderConnection', button: RegExp) {
    const probe = vi
      .fn()
      .mockRejectedValueOnce(new Error('SETUP_UNKNOWN'))
      .mockRejectedValueOnce(new Error('PROBE_FAILED'));
    render(
      <ProviderSetupSourceContext.Provider value={baseSetupSource({ [method]: probe as never })}>
        <ProviderConnectionDialog draft={probeDraft as never} existingIds={[]} onSaved={vi.fn()} onClose={vi.fn()} />
      </ProviderSetupSourceContext.Provider>,
    );
    const click = async (calls: number) => {
      const target = await screen.findByRole('button', { name: button });
      await act(async () => {
        fireEvent.click(target);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(probe).toHaveBeenCalledTimes(calls);
    };
    return click;
  }

  it('ProviderConnectionDialog fetch models: no failure toast on SETUP_UNKNOWN, still one on a real failure', async () => {
    const click = await probeTwice('fetchProviderModels', /settings\.providers\.custom\.fetch\.button/);
    await click(1);
    expect(toastCalls.error).not.toHaveBeenCalled();
    await click(2);
    expect(toastCalls.error).toHaveBeenCalledWith('settings.providers.custom.fetch.failed');
  });

  it('ProviderConnectionDialog test connection: no failed verdict on SETUP_UNKNOWN, still one on a real failure', async () => {
    const click = await probeTwice('testProviderConnection', /settings\.providers\.custom\.test\.button/);
    await click(1);
    expect(screen.queryByText('providerError.UNKNOWN')).toBeNull();
    await click(2);
    expect(screen.getByText('providerError.UNKNOWN')).toBeTruthy();
  });

  it('AddProviderWizard OAuth: does not delete or show error on SETUP_UNKNOWN, reuses same id on retry, and still cleans up on explicit failure', async () => {
    const createCustomProvider = vi.fn(async () => ({ ok: true }));
    const deleteCustomProvider = vi.fn(async () => undefined);
    const providerOAuthLogin = vi
      .fn()
      .mockRejectedValueOnce(new Error('SETUP_UNKNOWN'))
      .mockResolvedValueOnce({ ok: false, reason: 'login_failed' });

    const source = baseSetupSource({
      createCustomProvider: createCustomProvider as never,
      deleteCustomProvider,
      providerOAuthLogin: providerOAuthLogin as never,
    });
    const xaiProvider = {
      id: 'xai',
      name: 'xAI',
      source: 'builtin',
      agents: ['codex'],
      auth: { method: 'oauth' },
      routing: {},
      models: { codex: [] },
      connected: false,
    } as unknown as ProviderView;

    render(
      <ProviderSetupSourceContext.Provider value={source}>
        <AddProviderWizard
          providers={[xaiProvider]}
          onClose={vi.fn()}
          onDone={vi.fn()}
          onOpenCustomForm={vi.fn()}
        />
      </ProviderSetupSourceContext.Provider>,
    );

    fireEvent.click(await screen.findByTitle('xAI'));
    const loginBtn = await screen.findByRole('button', { name: /settings\.connections\.xai\.deviceLogin/i });
    fireEvent.click(loginBtn);

    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(1));
    const firstId = (createCustomProvider.mock.calls[0] as unknown as [{ id: string }])[0].id;
    expect(deleteCustomProvider).not.toHaveBeenCalled();
    expect(toastCalls.error).not.toHaveBeenCalled();

    fireEvent.click(await screen.findByRole('button', { name: /settings\.connections\.xai\.deviceLogin/i }));

    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(2));
    expect(createCustomProvider).toHaveBeenCalledTimes(1);
    expect((providerOAuthLogin.mock.calls[1] as unknown as [string])[0]).toBe(firstId);
    expect(deleteCustomProvider).toHaveBeenCalledWith(firstId);
    expect(toastCalls.error).toHaveBeenCalledTimes(1);
  });

  it('AddProviderWizard OAuth: deletes created provider without error toast when user cancels and remote returns SETUP_UNKNOWN', async () => {
    const createCustomProvider = vi.fn(async () => ({ ok: true }));
    const deleteCustomProvider = vi.fn(async () => undefined);
    let rejectLogin!: (error: Error) => void;
    const providerOAuthLogin = vi.fn(
      () => new Promise<{ ok: boolean }>((_resolve, reject) => { rejectLogin = reject; }),
    );
    const providerOAuthCancel = vi.fn(async () => {
      rejectLogin(new Error('SETUP_UNKNOWN'));
      return { ok: true as const };
    });

    const source = baseSetupSource({
      createCustomProvider: createCustomProvider as never,
      deleteCustomProvider,
      providerOAuthLogin: providerOAuthLogin as never,
      providerOAuthCancel,
    });
    const xaiProvider = {
      id: 'xai',
      name: 'xAI',
      source: 'builtin',
      agents: ['codex'],
      auth: { method: 'oauth' },
      routing: {},
      models: { codex: [] },
      connected: false,
    } as unknown as ProviderView;

    render(
      <ProviderSetupSourceContext.Provider value={source}>
        <AddProviderWizard
          providers={[xaiProvider]}
          onClose={vi.fn()}
          onDone={vi.fn()}
          onOpenCustomForm={vi.fn()}
        />
      </ProviderSetupSourceContext.Provider>,
    );

    fireEvent.click(await screen.findByTitle('xAI'));
    fireEvent.click(await screen.findByRole('button', { name: /settings\.connections\.xai\.deviceLogin/i }));

    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(1));
    const createdId = (createCustomProvider.mock.calls[0] as unknown as [{ id: string }])[0].id;

    fireEvent.click(await screen.findByRole('button', { name: /settings\.providers\.button\.cancel/i }));

    await waitFor(() => expect(deleteCustomProvider).toHaveBeenCalledWith(createdId));
    expect(toastCalls.error).not.toHaveBeenCalled();
  });

  it('AddProviderWizard OAuth: preserves already-connected reused provider when retry fails explicitly', async () => {
    const createCustomProvider = vi.fn(async () => ({ ok: true }));
    const deleteCustomProvider = vi.fn(async () => undefined);
    const readProvider = vi.fn(async (id: string) => ({ id, connected: true } as unknown as ProviderView));
    const providerOAuthLogin = vi
      .fn()
      .mockRejectedValueOnce(new Error('SETUP_UNKNOWN'))
      .mockResolvedValueOnce({ ok: false, reason: 'login_failed' });

    const source = baseSetupSource({
      createCustomProvider: createCustomProvider as never,
      deleteCustomProvider,
      readProvider,
      providerOAuthLogin: providerOAuthLogin as never,
    });
    const xaiProvider = {
      id: 'xai',
      name: 'xAI',
      source: 'builtin',
      agents: ['codex'],
      auth: { method: 'oauth' },
      routing: {},
      models: { codex: [] },
      connected: false,
    } as unknown as ProviderView;

    render(
      <ProviderSetupSourceContext.Provider value={source}>
        <AddProviderWizard
          providers={[xaiProvider]}
          onClose={vi.fn()}
          onDone={vi.fn()}
          onOpenCustomForm={vi.fn()}
        />
      </ProviderSetupSourceContext.Provider>,
    );

    fireEvent.click(await screen.findByTitle('xAI'));
    fireEvent.click(await screen.findByRole('button', { name: /settings\.connections\.xai\.deviceLogin/i }));

    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(1));
    const firstId = (createCustomProvider.mock.calls[0] as unknown as [{ id: string }])[0].id;

    fireEvent.click(await screen.findByRole('button', { name: /settings\.connections\.xai\.deviceLogin/i }));

    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(readProvider).toHaveBeenCalledWith(firstId));
    expect(deleteCustomProvider).not.toHaveBeenCalled();
    expect(toastCalls.error).toHaveBeenCalledTimes(1);
  });

  it('AddProviderWizard Gemini preset: reuses same id on retry after SETUP_UNKNOWN and switches to updateCustomProvider when id appears', async () => {
    const geminiPreset = (BUNDLED_CATALOG.presets ?? []).find((p) => p.id === 'google-gemini-api')!;
    const createCustomProvider = vi.fn().mockRejectedValueOnce(new Error('SETUP_UNKNOWN'));
    const updateCustomProvider = vi.fn(async () => ({ ok: true }));
    const onDone = vi.fn();
    const source = baseSetupSource({
      listProviderPresets: vi.fn(async () => ({ presets: [geminiPreset], modelRegistry: [] })) as never,
      fetchProviderModels: vi.fn(async () => ({ ok: true, models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }] })) as never,
      createCustomProvider: createCustomProvider as never,
      updateCustomProvider: updateCustomProvider as never,
    });

    const { rerender } = render(
      <ProviderSetupSourceContext.Provider value={source}>
        <AddProviderWizard
          providers={[]}
          entry={{ kind: 'preset', presetId: 'google-gemini-api' }}
          onClose={vi.fn()}
          onDone={onDone}
          onOpenCustomForm={vi.fn()}
        />
      </ProviderSetupSourceContext.Provider>,
    );

    const keyInput = await screen.findByPlaceholderText('AIza…');
    fireEvent.change(keyInput, { target: { value: 'AIza-test-key' } });
    fireEvent.click(await screen.findByRole('button', { name: /settings\.providers\.wizard\.next/i }));

    const finishBtn = await screen.findByRole('button', { name: /settings\.providers\.wizard\.finish/i });
    fireEvent.click(finishBtn);

    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    const firstId = (createCustomProvider.mock.calls[0] as unknown as [{ id: string }])[0].id;
    expect(toastCalls.error).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();

    rerender(
      <ProviderSetupSourceContext.Provider value={source}>
        <AddProviderWizard
          providers={[{ id: firstId, name: 'Gemini', source: 'custom', agents: ['codex'], auth: { method: 'apiKey' }, routing: {}, models: { codex: [] }, connected: true } as unknown as ProviderView]}
          entry={{ kind: 'preset', presetId: 'google-gemini-api' }}
          onClose={vi.fn()}
          onDone={onDone}
          onOpenCustomForm={vi.fn()}
        />
      </ProviderSetupSourceContext.Provider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: /settings\.providers\.wizard\.finish/i }));

    await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledTimes(1));
    expect(createCustomProvider).toHaveBeenCalledTimes(1);
    expect((updateCustomProvider.mock.calls[0] as unknown as [{ id: string }])[0].id).toBe(firstId);
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(firstId));
  });

  it('ProviderConnectionDialog create: uses random cloud-scoped suffix so retry never overwrites a same-named provider from another device', async () => {
    const createCustomProvider = vi
      .fn()
      .mockRejectedValueOnce(new Error('SETUP_UNKNOWN'))
      .mockResolvedValueOnce({ ok: true });
    const updateCustomProvider = vi.fn(async () => ({ ok: true }));
    const onSaved = vi.fn();
    const source = baseSetupSource({
      createCustomProvider: createCustomProvider as never,
      updateCustomProvider: updateCustomProvider as never,
    });

    const draft = {
      config: {
        id: 'my-gateway',
        name: 'My Gateway',
        auth: { method: 'apiKey' as const },
        runtimes: {
          codex: {
            baseUrl: 'https://gateway.example.test/v1',
            wireProtocol: 'openai-chat' as const,
            models: [{ id: 'gpt-x', name: 'GPT X', defaultEnabled: true }],
          },
        },
      },
      keys: { codex: 'sk-keep-me' },
    };

    const { rerender } = render(
      <ProviderSetupSourceContext.Provider value={source}>
        <ProviderConnectionDialog
          draft={draft as never}
          existingIds={[]}
          onSaved={onSaved}
          onClose={vi.fn()}
        />
      </ProviderSetupSourceContext.Provider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: /settings\.providers\.custom\.save/i }));

    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    const createdId = (createCustomProvider.mock.calls[0] as unknown as [{ id: string }])[0].id;
    expect(createdId).toMatch(/^my-gateway-[0-9a-f]{8}$/);

    rerender(
      <ProviderSetupSourceContext.Provider value={source}>
        <ProviderConnectionDialog
          draft={draft as never}
          existingIds={['my-gateway']}
          onSaved={onSaved}
          onClose={vi.fn()}
        />
      </ProviderSetupSourceContext.Provider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: /settings\.providers\.custom\.save/i }));

    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(2));
    expect(updateCustomProvider).not.toHaveBeenCalled();
    expect((createCustomProvider.mock.calls[1] as unknown as [{ id: string }])[0].id).toBe(createdId);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it('ProviderConnectionDialog create: keeps modal open without error toast on SETUP_UNKNOWN and switches to update with same id when provider appears', async () => {
    const createCustomProvider = vi.fn().mockRejectedValueOnce(new Error('SETUP_UNKNOWN'));
    const updateCustomProvider = vi.fn(async () => ({ ok: true }));
    const onSaved = vi.fn();
    const source = baseSetupSource({
      createCustomProvider: createCustomProvider as never,
      updateCustomProvider: updateCustomProvider as never,
    });

    const draft = {
      config: {
        id: 'my-gateway',
        name: 'My Gateway',
        auth: { method: 'apiKey' as const },
        runtimes: {
          codex: {
            baseUrl: 'https://gateway.example.test/v1',
            wireProtocol: 'openai-chat' as const,
            models: [{ id: 'gpt-x', name: 'GPT X', defaultEnabled: true }],
          },
        },
      },
      keys: { codex: 'sk-keep-me' },
    };

    const { rerender } = render(
      <ProviderSetupSourceContext.Provider value={source}>
        <ProviderConnectionDialog
          draft={draft as never}
          existingIds={[]}
          onSaved={onSaved}
          onClose={vi.fn()}
        />
      </ProviderSetupSourceContext.Provider>,
    );

    const saveBtn = await screen.findByRole('button', { name: /settings\.providers\.custom\.save/i });
    fireEvent.click(saveBtn);

    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    const createdId = (createCustomProvider.mock.calls[0] as unknown as [{ id: string }])[0].id;
    expect(toastCalls.error).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();

    rerender(
      <ProviderSetupSourceContext.Provider value={source}>
        <ProviderConnectionDialog
          draft={draft as never}
          existingIds={[createdId]}
          onSaved={onSaved}
          onClose={vi.fn()}
        />
      </ProviderSetupSourceContext.Provider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: /settings\.providers\.custom\.save/i }));

    await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledTimes(1));
    expect(createCustomProvider).toHaveBeenCalledTimes(1);
    expect((updateCustomProvider.mock.calls[0] as unknown as [{ id: string }])[0].id).toBe(createdId);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  async function startPresetOAuth(overrides: Partial<ProviderSetupSource>, extraPresetId?: string) {
    const catalog = BUNDLED_CATALOG.presets ?? [];
    const preset = catalog.find((p) => p.id === 'openrouter')!;
    const presets = extraPresetId ? [preset, catalog.find((p) => p.id === extraPresetId)!] : [preset];
    const createCustomProvider = vi.fn(async (_config: { id: string }) => ({ ok: true }));
    const deleteCustomProvider = vi.fn(async (_id: string) => undefined);
    const makeSource = (scopeKey: string) => baseSetupSource({
      listProviderPresets: vi.fn(async () => ({ presets, modelRegistry: [] })) as never,
      createCustomProvider: createCustomProvider as never,
      deleteCustomProvider,
      ...overrides,
      scopeKey,
    });
    const wizard = (
      <AddProviderWizard providers={[]} entry={{ kind: 'preset', presetId: 'openrouter' }}
        onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />
    );
    const view = render(
      <ProviderSetupSourceContext.Provider value={makeSource('dev-1')}>
        {wizard}
      </ProviderSetupSourceContext.Provider>,
    );
    const rerenderWithScope = (scopeKey: string) => {
      view.rerender(
        <ProviderSetupSourceContext.Provider value={makeSource(scopeKey)}>
          {wizard}
        </ProviderSetupSourceContext.Provider>,
      );
    };
    const authorize = async (buttonName = 'settings.providers.button.authorize') => {
      const button = await screen.findByRole('button', { name: buttonName });
      await act(async () => { fireEvent.click(button); });
    };
    await authorize();
    return { createCustomProvider, deleteCustomProvider, authorize, rerenderWithScope };
  }
  const connectedView = (id: string) => ({ id, connected: true } as unknown as ProviderView);

  it.each([
    { name: 'a reused entry and a failed read', reused: true, error: 'read failed', toasts: 1 },
    { name: 'a new entry and a failed read', reused: false, error: 'read failed', toasts: 1 },
    { name: 'a reused entry and an unknown read', reused: true, error: 'SETUP_UNKNOWN', toasts: 0 },
    { name: 'a new entry and an unknown read', reused: false, error: 'SETUP_UNKNOWN', toasts: 0 },
  ])('AddProviderWizard preset OAuth: keeps the signed-in connection and reuses it after $name', async ({ reused, error, toasts }) => {
    const providerOAuthLogin = vi.fn(async (_id: string) => ({ ok: true }));
    if (reused) providerOAuthLogin.mockRejectedValueOnce(new Error('SETUP_UNKNOWN'));
    const readProvider = vi.fn(async (id: string) => connectedView(id));
    readProvider.mockRejectedValueOnce(new Error(error));
    const { createCustomProvider, deleteCustomProvider, authorize } = await startPresetOAuth({
      providerOAuthLogin: providerOAuthLogin as never, readProvider,
    });
    if (reused) await authorize();
    await waitFor(() => expect(readProvider).toHaveBeenCalledTimes(1));
    expect(deleteCustomProvider).not.toHaveBeenCalled();
    expect(toastCalls.error).toHaveBeenCalledTimes(toasts);

    providerOAuthLogin.mockResolvedValueOnce({ ok: false });
    await authorize();
    const attempts = reused ? 3 : 2;
    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(attempts));
    expect(new Set(providerOAuthLogin.mock.calls.map(([id]) => id)).size).toBe(1);
    expect(createCustomProvider).toHaveBeenCalledTimes(1);
    expect(deleteCustomProvider).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'keeps a reused', reused: true },
    { name: 'removes a new', reused: false },
  ])('AddProviderWizard preset OAuth: cancelling while the connection is read back $name one', async ({ reused }) => {
    const providerOAuthLogin = vi.fn(async (_id: string) => ({ ok: true }));
    if (reused) providerOAuthLogin.mockRejectedValueOnce(new Error('SETUP_UNKNOWN'));
    let finishRead!: () => void;
    const gate = new Promise<void>((resolve) => { finishRead = resolve; });
    const readProvider = vi.fn(async (id: string) => { await gate; return connectedView(id); });
    const { createCustomProvider, deleteCustomProvider, authorize } = await startPresetOAuth({
      providerOAuthLogin: providerOAuthLogin as never, readProvider,
    });
    if (reused) await authorize();
    await waitFor(() => expect(readProvider).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /settings\.providers\.button\.cancel/ }));
    });
    await act(async () => { finishRead(); });

    if (!reused) {
      await waitFor(() => expect(deleteCustomProvider).toHaveBeenCalledWith(providerOAuthLogin.mock.calls[0]![0]));
      return;
    }
    expect(deleteCustomProvider).not.toHaveBeenCalled();
    providerOAuthLogin.mockResolvedValueOnce({ ok: false });
    await authorize();
    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(3));
    expect(new Set(providerOAuthLogin.mock.calls.map(([id]) => id)).size).toBe(1);
    expect(createCustomProvider).toHaveBeenCalledTimes(1);
  });

  it.each(['read failed', 'SETUP_UNKNOWN'])(
    'AddProviderWizard preset OAuth: removes a cancelled new connection when the late read ends with %s', async (error) => {
      let failRead!: () => void;
      const gate = new Promise<never>((_resolve, reject) => { failRead = () => reject(new Error(error)); });
      const readProvider = vi.fn(async (_id: string): Promise<ProviderView> => gate);
      const { deleteCustomProvider } = await startPresetOAuth({ readProvider });
      await waitFor(() => expect(readProvider).toHaveBeenCalledTimes(1));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /settings\.providers\.button\.cancel/ }));
      });
      await act(async () => { failRead(); });
      await waitFor(() => expect(deleteCustomProvider).toHaveBeenCalledWith(readProvider.mock.calls[0]![0]));
    });

  it.each(['read failed', 'SETUP_UNKNOWN'])(
    'AddProviderWizard preset OAuth: keeps a cancelled reused connection when the late read ends with %s', async (error) => {
      const providerOAuthLogin = vi.fn(async (_id: string) => ({ ok: true }));
      providerOAuthLogin.mockRejectedValueOnce(new Error('SETUP_UNKNOWN'));
      let failRead!: () => void;
      const gate = new Promise<never>((_resolve, reject) => { failRead = () => reject(new Error(error)); });
      const readProvider = vi.fn(async (_id: string): Promise<ProviderView> => gate);
      const { deleteCustomProvider, authorize } = await startPresetOAuth({
        providerOAuthLogin: providerOAuthLogin as never, readProvider,
      });
      await authorize();
      await waitFor(() => expect(readProvider).toHaveBeenCalledTimes(1));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /settings\.providers\.button\.cancel/ }));
      });
      await act(async () => { failRead(); });
      expect(deleteCustomProvider).not.toHaveBeenCalled();
    });

  it('AddProviderWizard preset OAuth: retries the removal of a cancelled new connection once', async () => {
    let finishRead!: () => void;
    const gate = new Promise<void>((resolve) => { finishRead = resolve; });
    const readProvider = vi.fn(async (id: string) => { await gate; return connectedView(id); });
    const { deleteCustomProvider } = await startPresetOAuth({ readProvider });
    deleteCustomProvider.mockRejectedValueOnce(new Error('delete failed'));
    await waitFor(() => expect(readProvider).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /settings\.providers\.button\.cancel/ }));
    });
    await act(async () => { finishRead(); });
    await waitFor(() => expect(deleteCustomProvider).toHaveBeenCalledTimes(2));
  });

  it('AddProviderWizard preset OAuth: retrying before the cancelled read returns does not add a second connection', async () => {
    const providerOAuthLogin = vi.fn(async (_id: string) => ({ ok: true }));
    providerOAuthLogin.mockRejectedValueOnce(new Error('SETUP_UNKNOWN'));
    let finishRead!: () => void;
    const gate = new Promise<void>((resolve) => { finishRead = resolve; });
    const readProvider = vi.fn(async (id: string) => { await gate; return connectedView(id); });
    const { createCustomProvider, deleteCustomProvider, authorize } = await startPresetOAuth({
      providerOAuthLogin: providerOAuthLogin as never, readProvider,
    });
    await authorize();
    await waitFor(() => expect(readProvider).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /settings\.providers\.button\.cancel/ }));
    });
    providerOAuthLogin.mockResolvedValueOnce({ ok: false });
    await authorize();
    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(3));
    await act(async () => { finishRead(); });
    expect(createCustomProvider).toHaveBeenCalledTimes(1);
    expect(new Set(providerOAuthLogin.mock.calls.map(([id]) => id)).size).toBe(1);
    expect(deleteCustomProvider).not.toHaveBeenCalled();
  });

  it('AddProviderWizard preset OAuth: a late failed retry cleanup does not clear a newer provider retry', async () => {
    let loginCalls = 0;
    const providerOAuthLogin = vi.fn(async (_id: string) => {
      loginCalls += 1;
      if (loginCalls === 1 || loginCalls === 3) throw new Error('SETUP_UNKNOWN');
      if (loginCalls === 2) throw new Error('read failed');
      return { ok: true };
    });
    let releaseOldRead!: (view: ProviderView) => void;
    const oldRead = new Promise<ProviderView>((resolve) => { releaseOldRead = resolve; });
    let oldId = '';
    const readProvider = vi.fn((id: string) => {
      if (!oldId) {
        oldId = id;
        return oldRead;
      }
      return Promise.resolve(connectedView(id));
    });
    const { createCustomProvider, deleteCustomProvider, authorize } = await startPresetOAuth({
      providerOAuthLogin: providerOAuthLogin as never, readProvider,
    }, 'nous');
    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(1));
    await authorize();
    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(readProvider).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: /settings\.providers\.wizard\.back/i }));
    const nous = BUNDLED_CATALOG.presets!.find((p) => p.id === 'nous')!;
    fireEvent.click((await screen.findByText(nous.name)).closest('button')!);
    await authorize('settings.providers.wizard.authorizeWithDeviceCode');
    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(3));
    const newId = providerOAuthLogin.mock.calls[2]![0];
    expect(newId).not.toBe(oldId);

    await act(async () => {
      releaseOldRead({ id: oldId, connected: false } as unknown as ProviderView);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => expect(deleteCustomProvider).toHaveBeenCalledWith(oldId));
    await authorize('settings.providers.wizard.authorizeWithDeviceCode');
    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(4));
    expect(providerOAuthLogin.mock.calls[3]![0]).toBe(newId);
    expect(createCustomProvider).toHaveBeenCalledTimes(2);
  });

  it('AddProviderWizard preset OAuth: a cancelled retry whose connection is gone is not reused later', async () => {
    let releaseLogin!: () => void;
    const loginGate = new Promise<void>((resolve) => { releaseLogin = resolve; });
    let loginCalls = 0;
    const providerOAuthLogin = vi.fn(async (_id: string) => {
      loginCalls += 1;
      if (loginCalls === 1) throw new Error('SETUP_UNKNOWN');
      if (loginCalls === 2) {
        await loginGate;
        return { ok: false, reason: 'login_cancelled' };
      }
      return { ok: true };
    });
    let oldId = '';
    const readProvider = vi.fn(async (id: string) => {
      if (!oldId) oldId = id;
      return id === oldId ? undefined : connectedView(id);
    });
    const { createCustomProvider, deleteCustomProvider, authorize } = await startPresetOAuth({
      providerOAuthLogin: providerOAuthLogin as never, readProvider,
    });
    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(1));
    await authorize();
    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(2));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /settings\.providers\.button\.cancel/ }));
    });
    await act(async () => { releaseLogin(); });
    await waitFor(() => expect(deleteCustomProvider).toHaveBeenCalledWith(providerOAuthLogin.mock.calls[0]![0]));
    await authorize();
    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(3));
    expect(providerOAuthLogin.mock.calls[2]![0]).not.toBe(providerOAuthLogin.mock.calls[0]![0]);
    expect(createCustomProvider).toHaveBeenCalledTimes(2);
  });

  it('AddProviderWizard preset OAuth: an unknown login result after the selection scope resets keeps the new connection', async () => {
    let rejectLogin!: (error: Error) => void;
    const providerOAuthLogin = vi.fn((_id: string) => new Promise((_resolve, reject) => { rejectLogin = reject; }));
    const { createCustomProvider, deleteCustomProvider, rerenderWithScope } = await startPresetOAuth({
      providerOAuthLogin: providerOAuthLogin as never,
    });
    await waitFor(() => expect(providerOAuthLogin).toHaveBeenCalledTimes(1));
    rerenderWithScope('dev-2');
    await act(async () => {
      rejectLogin(new Error('SETUP_UNKNOWN'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(deleteCustomProvider).not.toHaveBeenCalled();
    expect(createCustomProvider).toHaveBeenCalledTimes(1);
  });
});
