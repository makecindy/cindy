/**
 * 测试价值
 * - 生产入口与可观察结果：通过真实 `model-groups/ipc.ts` 的 `registerModelGroupPendingSelection` + `desktopModelGroupHandlers.bindSession`
 *   验证桌面 IPC 包装层原样透传 `saveDeferredRouteChoice` 的布尔返回值。
 * - Bug／规则依据：PR #14928 Greptile review `discussion_r4772391097`（`ipc.ts` 包装层漏 `return`，导致 `register.ts` CAS 冲突返回
 *   `false` 时 `handlersCore.ts` 收到 `undefined` 并误报 `{ deferred: true }`）。
 * - 最小失败输入：读阶段通过同一 `kind: 'route'` + 同一 `selection` 校验后，在保存比对 `expectedRaw` 前并发改写会话模型选择，
 *   验证真实装配链在无竞争时返回 `{ deferred: true }`、CAS 冲突时返回 `{ deferred: false }` 且保留并发新选择。tier: unit。
 */
import { afterEach, expect, it, vi } from 'vitest';
import { testModelChoiceStore } from '../../maker-ipc/__tests__/helpers/modelChoiceStore.js';
import type { ModelGroupRoute } from '../../../shared/modelGroups.js';

const fixture = vi.hoisted(() => ({
  sessionRow: {
    status: 'active',
    agentKind: 'cc',
    providerId: 'anthropic',
    model: 'claude-sonnet-4-6',
    source: 'desktop',
  } as {
    status: string;
    agentKind: string;
    providerId: string;
    model: string;
    source: string;
  } | null,
  routes: [
    {
      id: 'src:gpt6',
      name: 'GPT-6',
      strategy: 'order',
      parent: { id: 'auto:openai', name: 'OpenAI' },
      candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6' }],
    },
  ] as ModelGroupRoute[],
}));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../../device-link/invoke-context.js', () => ({
  isDeviceLinkInvoke: () => false,
  readDeviceLinkModelSelectionOrigin: () => undefined,
}));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => { throw new Error('unexpected db read'); },
}));
vi.mock('../../localDb/ipc/messages.js', () => ({
  createMessage: vi.fn(),
}));
vi.mock('../../localDb/sessionDispatchSnapshot.js', () => ({
  getSessionRowSnapshot: async () => fixture.sessionRow,
  getSessionRowSnapshotStrict: async () => fixture.sessionRow,
}));
vi.mock('../../plugin-engine-accounts/runtime.js', () => ({
  bindSessionPluginEngineAccount: vi.fn(),
}));
vi.mock('../../provider-group/bindings.desktop.js', () => ({
  markProviderGroupReleased: vi.fn(),
}));
vi.mock('../../provider-group/store.js', () => ({
  readProviderGroup: () => null,
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: () => undefined,
}));
vi.mock('../../subscription-accounts/runtime.js', () => ({
  bindSessionSubscriptionAccount: vi.fn(),
}));
vi.mock('../desktopResolver.js', () => ({
  desktopModelGroupRuntime: { resolver: {} },
  warmDesktopAutoUsageProfile: vi.fn(),
}));
vi.mock('../store.js', () => ({
  readModelGroupsConfigForSelected: () => ({ routes: fixture.routes }),
  readModelGroupsConfig: () => ({ routes: fixture.routes }),
  writeModelGroupsConfig: async () => ({ routes: fixture.routes }),
}));

import { desktopModelGroupHandlers, registerModelGroupPendingSelection } from '../ipc.js';

afterEach(() => {
  registerModelGroupPendingSelection({});
});

it('propagates saveDeferredRouteChoice boolean results through the real desktopModelGroupHandlers IPC wrapper', async () => {
  const sessionId = 'ipc-cas-session';
  const selection = { type: 'route' as const, id: 'src:gpt6' };
  const store = testModelChoiceStore(() => 'owner-1');
  let simulateConcurrentOverwriteBeforeWrite = false;

  registerModelGroupPendingSelection({
    withSelectionLock: (_id, work) => work(() => {}),
    readSessionModelChoice: store.read,
    saveDeferredRouteChoice: async (id, nextSelection, options, expectedRaw) => {
      if (simulateConcurrentOverwriteBeforeWrite) {
        await store.write(id, {
          kind: 'manual',
          intent: {
            targetAgentKind: 'codex',
            providerId: 'openai',
            model: 'gpt-6-manual',
            targetAgentDeviceId: 'computer-b',
            rememberRemoteSelection: true,
          },
        });
      }
      if (expectedRaw !== undefined) {
        try {
          await store.write(id, { kind: 'route', selection: nextSelection, options }, expectedRaw);
        } catch {
          return false;
        }
      } else {
        await store.write(id, { kind: 'route', selection: nextSelection, options });
      }
      return true;
    },
  });

  // 1. 普通暂存成功返回 { deferred: true }，保留 fastMode。
  await expect(desktopModelGroupHandlers.bindSession({
    sessionId,
    selection,
    deferSelection: { fastMode: true },
  })).resolves.toEqual({ deferred: true });

  // 2. 无并发冲突时原地调档经真实 ipc.ts 包装器返回 { deferred: true } 并合并更新。
  await expect(desktopModelGroupHandlers.bindSession({
    sessionId,
    selection,
    deferSelection: { effort: 'medium', taskEffort: true },
    updateExistingDeferred: true,
  })).resolves.toEqual({ deferred: true });
  expect((await store.read(sessionId))?.choice).toEqual({
    kind: 'route',
    selection,
    options: { fastMode: true, effort: 'medium', taskEffort: true },
  });

  // 3. 读阶段通过同一路由校验后、写入前发生 CAS 冲突返回 false 时，ipc.ts 包装器原样透传 { deferred: false }，且并发新选择不被覆盖。
  simulateConcurrentOverwriteBeforeWrite = true;
  await expect(desktopModelGroupHandlers.bindSession({
    sessionId,
    selection,
    deferSelection: { effort: 'low', taskEffort: true },
    updateExistingDeferred: true,
  })).resolves.toEqual({ deferred: false });
  expect((await store.read(sessionId))?.choice).toMatchObject({
    kind: 'manual',
    intent: {
      targetAgentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-6-manual',
      targetAgentDeviceId: 'computer-b',
    },
  });
});
