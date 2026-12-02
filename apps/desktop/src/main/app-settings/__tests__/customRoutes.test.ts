/**
 * 2026-12-02 回归：manageAppModels(operation='customRoutes') 的 list 与 setNote 行为：
 * 读取脱敏自定义路由列表、设置与清空 note、保留其他配置字段与广播变更、路由不存在时返回 ROUTE_NOT_FOUND。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ProviderView } from '@cindy/model-providers';
import { afterEach, describe, expect, it, vi } from 'vitest';

const paths = vi.hoisted(() => ({ file: '' }));
vi.mock('../../maker-host/logger-adapter.js', () => {
  const noop = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn() };
  return {
    desktopMakerLogger: { child: () => noop },
    createMakerLogger: () => noop,
  };
});
vi.mock('../../ownerContext.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../ownerContext.js')>();
  return { ...actual, ownerScopedPath: () => paths.file };
});

import { readModelGroupsConfig, writeModelGroupsConfig } from '../../model-groups/store.js';
import { configureModelSettingsActions, manageAppModels } from '../models.js';

afterEach(() => {
  if (paths.file) fs.rmSync(path.dirname(paths.file), { recursive: true, force: true });
});

describe('manageAppModels customRoutes', () => {
  it('lists custom routes, updates and clears route note, broadcasts change, and rejects missing routeId', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'app-models-routes-')), 'model-groups.json');
    writeModelGroupsConfig({
      routes: [
        {
          id: 'worker',
          name: '苦工',
          strategy: 'expiring',
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4-mini' }],
        },
      ],
    });

    const broadcastChanged = vi.fn();
    configureModelSettingsActions({
      owner: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
      list: async () => ({
        providers: [
          {
            id: 'openai',
            name: 'OpenAI',
            connected: true,
            models: { codex: [{ id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini', disabled: false }] },
          },
        ] as unknown as ProviderView[],
        defaultProviderId: 'openai',
      }),
      broadcastChanged,
    } as unknown as Parameters<typeof configureModelSettingsActions>[0]);

    const listed = await manageAppModels(
      { operation: 'customRoutes', change: { action: 'list' } },
      async () => {},
    );
    expect(listed).toMatchObject({
      scope: 'local',
      routes: [{ id: 'worker', name: '苦工', models: ['GPT-5.4 Mini'], available: true }],
    });

    const updated = await manageAppModels(
      { operation: 'customRoutes', change: { action: 'setNote', routeId: 'worker', note: '  批量改写与日常杂活\x00  ' } },
      async () => {},
    );
    expect(updated).toMatchObject({
      scope: 'local',
      updated: true,
      route: { id: 'worker', name: '苦工', note: '批量改写与日常杂活' },
    });
    expect(readModelGroupsConfig().routes[0]?.note).toBe('批量改写与日常杂活');
    expect(broadcastChanged).toHaveBeenCalledTimes(1);

    const cleared = await manageAppModels(
      { operation: 'customRoutes', change: { action: 'setNote', routeId: 'worker', note: null } },
      async () => {},
    );
    expect(cleared).toMatchObject({ scope: 'local', updated: true });
    expect(readModelGroupsConfig().routes[0]?.note).toBeUndefined();
    expect(broadcastChanged).toHaveBeenCalledTimes(2);

    const missing = await manageAppModels(
      { operation: 'customRoutes', change: { action: 'setNote', routeId: 'nope', note: 'x' } },
      async () => {},
    );
    expect(missing).toMatchObject({ ok: false, errorCode: 'ROUTE_NOT_FOUND' });
    expect(broadcastChanged).toHaveBeenCalledTimes(2);
  });

  // PR #14869 (unit): two AI tasks saving different notes must both persist. The
  // single-write test cannot catch a stale list read before an async owner check.
  it('preserves both route notes when two tasks save concurrently', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'app-models-routes-')), 'model-groups.json');
    writeModelGroupsConfig({ routes: [
      { id: 'worker', name: '苦工', strategy: 'expiring', candidates: [] },
      { id: 'expert', name: '专家', strategy: 'expiring', candidates: [] },
    ] });
    configureModelSettingsActions({
      owner: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
      list: async () => ({ providers: [] }),
    } as unknown as Parameters<typeof configureModelSettingsActions>[0]);

    const save = (routeId: string, note: string) => manageAppModels(
      { operation: 'customRoutes', change: { action: 'setNote', routeId, note } },
      async () => {},
    );
    const receipts = await Promise.all([save('worker', '批量改写'), save('expert', '排障')]);
    expect(receipts).toMatchObject([{ updated: true }, { updated: true }]);
    expect(readModelGroupsConfig().routes).toMatchObject([
      { id: 'worker', note: '批量改写' },
      { id: 'expert', note: '排障' },
    ]);
  });
});
