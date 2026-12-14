import { describe, expect, it, vi } from 'vitest';

type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
type PermissionMode = 'ask' | 'auto' | 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan';

interface DraftVendorPrefs {
  model: string;
  effort: Effort;
  permissionMode: PermissionMode;
}

interface ChatInputDerivedProps {
  initialModel?: string;
  initialEffort?: Effort;
  initialPermissionMode?: PermissionMode;
  localVendorDefaults: DraftVendorPrefs;
}

interface ChatInputDerived {
  activeModel: string;
  activeEffort: Effort;
  activePermissionMode: PermissionMode;
}

function deriveActive(p: ChatInputDerivedProps): ChatInputDerived {
  return {
    activeModel: p.initialModel ?? p.localVendorDefaults.model,
    activeEffort: p.initialEffort ?? p.localVendorDefaults.effort,
    activePermissionMode: p.initialPermissionMode ?? p.localVendorDefaults.permissionMode,
  };
}

interface HandlerDeps {
  sessionId?: string;
  sessionUpdate: (id: string, patch: Record<string, unknown>) => Promise<void>;
  ipcSetEffort?: (id: string, eff: Effort) => Promise<void>;
  ipcSetModel?: (id: string, model: string) => Promise<void>;
  onModelDidChange?: (id: string) => void;
  onEffortDidChange?: (eff: Effort, sourceSessionId?: string) => void;
}

async function handleEffortChange(deps: HandlerDeps, newEffort: Effort): Promise<void> {
  try {
    if (deps.sessionId) {
      await deps.sessionUpdate(deps.sessionId, { effort: newEffort });
      await deps.ipcSetEffort?.(deps.sessionId, newEffort).catch(() => {});
      deps.onEffortDidChange?.(newEffort, deps.sessionId);
      return;
    }

    deps.onEffortDidChange?.(newEffort);
  } catch (err) {
    void err;
  }
}

async function handleModelChange(
  deps: HandlerDeps,
  newModelId: string,
  computeNextEffort: () => Effort,
): Promise<void> {
  const newEffort = computeNextEffort();
  try {
    if (deps.sessionId) {
      await deps.sessionUpdate(deps.sessionId, { model: newModelId, effort: newEffort });
      deps.ipcSetModel?.(deps.sessionId, newModelId).catch(() => {});
      deps.onModelDidChange?.(newModelId);
      deps.onEffortDidChange?.(newEffort, deps.sessionId);
      return;
    }

    deps.onModelDidChange?.(newModelId);
    deps.onEffortDidChange?.(newEffort);
  } catch (err) {
    void err;
  }
}

describe('SSoT derive: activeXxx 永远从 props + 本地草稿兜底派生', () => {
  const baseline: DraftVendorPrefs = {
    model: 'claude-opus-4-7',
    effort: 'high',
    permissionMode: 'auto',
  };

  it('initialEffort 提供时取 initialEffort（即会话持久化值）', () => {
    const derived = deriveActive({
      initialModel: 'claude-opus-4-7',
      initialEffort: 'xhigh',
      initialPermissionMode: 'acceptEdits',
      localVendorDefaults: baseline,
    });
    expect(derived.activeEffort).toBe('xhigh');
    expect(derived.activeModel).toBe('claude-opus-4-7');
    expect(derived.activePermissionMode).toBe('acceptEdits');
  });

  it('initialEffort 缺失时回退到本地草稿 lastByVendor（不再依赖服务端偏好）', () => {
    const derived = deriveActive({ localVendorDefaults: baseline });
    expect(derived.activeEffort).toBe('high');
    expect(derived.activeModel).toBe('claude-opus-4-7');
    expect(derived.activePermissionMode).toBe('auto');
  });

  it('initialPermissionMode 缺失时回退当前 agent 的本地草稿默认', () => {
    const derived = deriveActive({
      initialModel: 'claude-sonnet-4-6',
      localVendorDefaults: baseline,
    });
    expect(derived.activePermissionMode).toBe('auto');
  });

  it('修复场景核心：initialEffort=xhigh 时立刻反映 xhigh（不留任何 local override 路径）', () => {
    const derived = deriveActive({
      initialEffort: 'xhigh',
      localVendorDefaults: baseline,
    });
    expect(derived.activeEffort).toBe('xhigh');
  });

  it('跨 session：父组件喂不同 initialEffort 时立刻切换显示（不卡在前一个 session 的值）', () => {
    const sessA = deriveActive({ initialEffort: 'xhigh', localVendorDefaults: baseline });
    const sessB = deriveActive({ initialEffort: 'medium', localVendorDefaults: baseline });
    expect(sessA.activeEffort).toBe('xhigh');
    expect(sessB.activeEffort).toBe('medium');
    const sessAAgain = deriveActive({ initialEffort: 'xhigh', localVendorDefaults: baseline });
    expect(sessAAgain.activeEffort).toBe('xhigh');
  });
});

describe('handleEffortChange: 上抛 onEffortDidChange 给父组件同步 SSoT', () => {
  it('会话态 high → xhigh：本地 sessionUpdate 通过 → 上抛精确的 xhigh', async () => {
    const sessionUpdate = vi.fn().mockResolvedValue(undefined);
    const ipcSetEffort = vi.fn().mockResolvedValue(undefined);
    const onEffortDidChange = vi.fn();
    await handleEffortChange(
      { sessionId: 'sess-1', sessionUpdate, ipcSetEffort, onEffortDidChange },
      'xhigh',
    );
    expect(sessionUpdate).toHaveBeenCalledWith('sess-1', { effort: 'xhigh' });
    expect(onEffortDidChange).toHaveBeenCalledWith('xhigh', 'sess-1');
    expect(onEffortDidChange).toHaveBeenCalledTimes(1);
  });

  it('会话态失败路径：sessionUpdate 抛错 → onEffortDidChange 不被调用（UI 不会被错误信号刷新）', async () => {
    const onEffortDidChange = vi.fn();
    await handleEffortChange(
      {
        sessionId: 'sess-1',
        sessionUpdate: vi.fn().mockRejectedValue(new Error('db boom')),
        onEffortDidChange,
      },
      'xhigh',
    );
    expect(onEffortDidChange).not.toHaveBeenCalled();
  });

  it('草稿态(无 sessionId)：同步上抛 onEffortDidChange,不碰会话 DB', async () => {
    const sessionUpdate = vi.fn();
    const onEffortDidChange = vi.fn();
    await handleEffortChange({ sessionUpdate, onEffortDidChange }, 'xhigh');
    expect(sessionUpdate).not.toHaveBeenCalled();
    expect(onEffortDidChange).toHaveBeenCalledWith('xhigh');
  });

  it('回归守护(2026-07-17)：草稿态上抛不 await 任何异步前置——服务端/网络不可用不能再冻结档位选择', () => {
    const onEffortDidChange = vi.fn();
    void handleEffortChange({ sessionUpdate: vi.fn(), onEffortDidChange }, 'max');
    expect(onEffortDidChange).toHaveBeenCalledWith('max');
  });
});

describe('handleModelChange: 同时上抛 onModelDidChange + onEffortDidChange', () => {
  it('跨模型回归：Opus → Sonnet effort 自动降级，两个 callback 都触发', async () => {
    const onModelDidChange = vi.fn();
    const onEffortDidChange = vi.fn();
    await handleModelChange(
      {
        sessionId: 'sess-1',
        sessionUpdate: vi.fn().mockResolvedValue(undefined),
        ipcSetModel: vi.fn().mockResolvedValue(undefined),
        onModelDidChange,
        onEffortDidChange,
      },
      'claude-sonnet-4-6',
      () => 'high',
    );
    expect(onModelDidChange).toHaveBeenCalledWith('claude-sonnet-4-6');
    expect(onEffortDidChange).toHaveBeenCalledWith('high', 'sess-1');
  });

  it('Haiku 无 effort 段：computeNextEffort 返回 low，依然走对称化上抛', async () => {
    const onModelDidChange = vi.fn();
    const onEffortDidChange = vi.fn();
    await handleModelChange(
      {
        sessionId: 'sess-1',
        sessionUpdate: vi.fn().mockResolvedValue(undefined),
        onModelDidChange,
        onEffortDidChange,
      },
      'claude-haiku-4-5',
      () => 'low',
    );
    expect(onModelDidChange).toHaveBeenCalledWith('claude-haiku-4-5');
    expect(onEffortDidChange).toHaveBeenCalledWith('low', 'sess-1');
  });

  it('失败路径：sessionUpdate 抛错 → 两个 callback 都不调（UI 保持旧状态）', async () => {
    const onModelDidChange = vi.fn();
    const onEffortDidChange = vi.fn();
    await handleModelChange(
      {
        sessionId: 'sess-1',
        sessionUpdate: vi.fn().mockRejectedValue(new Error('db boom')),
        onModelDidChange,
        onEffortDidChange,
      },
      'claude-opus-4-7',
      () => 'xhigh',
    );
    expect(onModelDidChange).not.toHaveBeenCalled();
    expect(onEffortDidChange).not.toHaveBeenCalled();
  });

  it('草稿态(无 sessionId)：同步上抛两个 callback,不碰会话 DB', async () => {
    const sessionUpdate = vi.fn();
    const onModelDidChange = vi.fn();
    const onEffortDidChange = vi.fn();
    await handleModelChange(
      { sessionUpdate, onModelDidChange, onEffortDidChange },
      'claude-opus-4-8',
      () => 'high',
    );
    expect(sessionUpdate).not.toHaveBeenCalled();
    expect(onModelDidChange).toHaveBeenCalledWith('claude-opus-4-8');
    expect(onEffortDidChange).toHaveBeenCalledWith('high');
  });
});

describe('SSoT 闭环：模拟父组件 merge 后，下次 derive 拿到新值', () => {
  it('会话态:Fable 5 + high → 点 xhigh：父收到精确值后 session.effort 立刻变 xhigh', async () => {
    let serverSessionEffort: Effort = 'high';
    const mergeSessionEffort = vi.fn().mockImplementation((effort: Effort) => {
      serverSessionEffort = effort;
    });
    const localVendorDefaults: DraftVendorPrefs = {
      model: 'claude-fable-5',
      effort: 'high',
      permissionMode: 'auto',
    };

    let derived = deriveActive({ initialEffort: serverSessionEffort, localVendorDefaults });
    expect(derived.activeEffort).toBe('high');

    await handleEffortChange(
      {
        sessionId: 'sess-1',
        sessionUpdate: vi.fn().mockResolvedValue(undefined),
        onEffortDidChange: mergeSessionEffort,
      },
      'xhigh',
    );

    derived = deriveActive({ initialEffort: serverSessionEffort, localVendorDefaults });
    expect(derived.activeEffort).toBe('xhigh');
    expect(mergeSessionEffort).toHaveBeenCalledWith('xhigh', 'sess-1');
    expect(mergeSessionEffort).toHaveBeenCalledTimes(1);
  });

  it('草稿态:点档位 → 父组件 patchVendorPrefs 更新 lastByVendor → props 流回新值(全程零网络)', async () => {
    const draftPrefs: DraftVendorPrefs = {
      model: 'claude-fable-5',
      effort: 'medium',
      permissionMode: 'auto',
    };
    const patchActivePrefs = vi.fn().mockImplementation((eff: Effort) => {
      draftPrefs.effort = eff;
    });

    await handleEffortChange(
      { sessionUpdate: vi.fn(), onEffortDidChange: patchActivePrefs },
      'xhigh',
    );

    const derived = deriveActive({
      initialModel: draftPrefs.model,
      initialEffort: draftPrefs.effort,
      localVendorDefaults: draftPrefs,
    });
    expect(derived.activeEffort).toBe('xhigh');
    expect(patchActivePrefs).toHaveBeenCalledTimes(1);
  });

  it('回归：如果父组件忘记接 onEffortDidChange（未来重构风险），UI 会卡住——本测试守护这条契约', async () => {
    const serverSessionEffort: Effort = 'medium';
    const localVendorDefaults: DraftVendorPrefs = {
      model: 'claude-opus-4-7',
      effort: 'medium',
      permissionMode: 'auto',
    };

    await handleEffortChange(
      {
        sessionId: 'sess-1',
        sessionUpdate: vi.fn().mockResolvedValue(undefined),
      },
      'xhigh',
    );

    const derived = deriveActive({ initialEffort: serverSessionEffort, localVendorDefaults });
    expect(derived.activeEffort).toBe('medium');
  });
});
