import { describe, expect, it, vi } from 'vitest';

import { createAppSettingsService } from '../service.js';
import { runtimeSettingsSections } from '../runtime.js';
import { registerMemoryRuntimeSettingsSection } from '../memoryRuntimeSection.js';

// 测试价值
// - 生产入口与可观察结果：registerMakerIpc 使用的真实 memory section helper，经 runtime registry 和 app-settings service 的 read/update wire。
// - Bug／规则依据：PR #9007；memory/native 冲突必须返回可操作字段和 requires，不得吞成通用失败。
// - 现有覆盖缺口：原 MCP 测试只覆盖 helper callback，Desktop service 测试注入合成 section.update，均未执行生产 memory section 注册逻辑。
// - 最小失败输入：maker=true 时更新 { claudeCode: true }；service 必须返回 MEMORY_SETTINGS_CONFLICT 且不写入；额外字段必须被 schema 拒绝。
// - tier：integration（生产 section registration + runtime registry + service wire；底层 store 与 Maker writer 以可观察 spy 隔离）。
// - 实测耗时：未能在当前无 checkout 环境运行；CI 应记录单文件耗时。

describe('production memory runtime settings registration', () => {
  it('serves read, valid write, schema rejection and actionable conflict through the registered section', async () => {
    const value = { maker: true, claudeCode: false, codex: false, pi: false };
    const maker = { makerMemory: { isEnabled: () => value.maker } };
    const writeNative = vi.fn(async (agentKind: 'claude-code' | 'codex' | 'pi', enabled: boolean) => {
      value[agentKind === 'claude-code' ? 'claudeCode' : agentKind] = enabled;
    });
    const writeMaker = vi.fn(async (enabled: boolean, nativePatch: Record<string, unknown>) => {
      value.maker = enabled;
      for (const key of ['claudeCode', 'codex', 'pi'] as const) {
        if (typeof nativePatch[key] === 'boolean') value[key] = nativePatch[key];
      }
      return { saved: true };
    });
    registerMemoryRuntimeSettingsSection({
      maker,
      readSettings: () => ({ value }),
      readWire: () => ({ ...value }),
      updateMaker: writeMaker,
      updateNative: writeNative,
      reset: async () => ({ ...value }),
    });
    const service = createAppSettingsService(runtimeSettingsSections(), async () => {});

    const initial = await service({ operation: 'get', section: 'memory' }, async () => {});
    expect(initial).toMatchObject({ section: 'memory', state: { maker: true, runtime: { maker: true } } });

    const saved = await service({ operation: 'update', section: 'memory', patch: { pi: true } }, async () => {});
    expect(saved).toMatchObject({ section: 'memory', state: { pi: true } });
    expect(writeNative).toHaveBeenCalledExactlyOnceWith('pi', true);

    const invalid = await service({ operation: 'update', section: 'memory', patch: { unknown: true } }, async () => {});
    expect(invalid).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(writeNative).toHaveBeenCalledOnce();

    const conflict = await service({ operation: 'update', section: 'memory', patch: { claudeCode: true } }, async () => {});
    expect(conflict).toMatchObject({
      ok: false,
      errorCode: 'MEMORY_SETTINGS_CONFLICT',
      result: {
        conflictingFields: ['claudeCode'],
        requires: { maker: false },
      },
    });
    expect(writeNative).toHaveBeenCalledOnce();
    expect(writeMaker).not.toHaveBeenCalled();
  });
});
