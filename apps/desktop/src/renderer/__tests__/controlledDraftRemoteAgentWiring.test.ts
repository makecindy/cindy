import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (relative: string): string =>
  readFileSync(resolve(__dirname, relative), 'utf8').replace(/\r\n/g, '\n');

const draftRouteSource = read('../features/cc-agent/NewMakerDraftRoute.tsx');
const remoteDraftHooksSource = read('../features/cc-agent/useRemoteDraftDefaults.ts');
const chatInputSource = read('../components/new-chat/ChatInput.tsx');

describe('草稿页:建到被控电脑的任务也能选第三台电脑', () => {
  it('被控电脑认得 agentDeviceId 才开放;共享任务访客与 SSH 不开放', () => {
    const start = draftRouteSource.indexOf('const deviceLinkRemoteAgentSupported =');
    expect(start).toBeGreaterThan(0);
    const block = draftRouteSource.slice(start, draftRouteSource.indexOf(';\n', start));
    expect(block).toContain('!isSharedTaskPeer(effectiveDeviceLinkDeviceId)');
    expect(block).toContain('controlledComputerSupportsRemoteAgent(deviceLinkHostProviders)');
    expect(block).toContain('(draft.agentDeviceId != null && deviceLinkHostProviders.length === 0)');
    expect(draftRouteSource).toContain(
      'const { providers: deviceLinkHostProviders, loading: deviceLinkHostProvidersLoading } = useDeviceProviders(effectiveDeviceLinkDeviceId);',
    );
    const agentStart = draftRouteSource.indexOf('const effectiveAgentDeviceId =');
    const agentBlock = draftRouteSource.slice(agentStart, draftRouteSource.indexOf(';\n', agentStart));
    expect(agentBlock).toContain('!effectiveRemoteHostId');
    expect(agentBlock).toContain('(!effectiveDeviceLinkDeviceId || deviceLinkRemoteAgentSupported)');
  });

  it('被控电脑默认模型在另一台电脑上时草稿跟随过去;共享任务访客不跟随', () => {
    const start = draftRouteSource.indexOf('useControlledLeadAgentMirror({');
    expect(start).toBeGreaterThan(0);
    const call = draftRouteSource.slice(start, draftRouteSource.indexOf('});', start));
    expect(call).toContain('enabled: isDeviceLinkDraft && !isSharedTaskPeer(effectiveDeviceLinkDeviceId),');
    expect(call).toContain('remoteDraft: remoteDraftState.value,');
    expect(call).toContain('manualTakeover: controlledLeadAgentManualTakeover,');
    expect(call).toContain('onLeadChange: applyControlledLeadAgent,');
    expect(draftRouteSource).toContain('const controlledLeadAgentPending = controlledLeadAgent.pending;');
    expect(draftRouteSource).toContain('controlledLeadAgentPending,\n    controlledPluginEnginePending,');
    expect(remoteDraftHooksSource).toContain('if (controlledLeadAgentPending) return;');
    const defaultsMemo = draftRouteSource.indexOf('const deviceDraftDefaults = useMemo<RemoteDraftDefaults | null>(');
    expect(defaultsMemo).toBeGreaterThan(0);
    const controlledDefaultPos = draftRouteSource.indexOf(
      'controlledAgentDeviceDraftDefaults(effectiveAgentDeviceId, remoteDraftState.value)',
      defaultsMemo,
    );
    const recallPos = draftRouteSource.indexOf(
      'recallAgentDeviceSelection(effectiveAgentDeviceId, capabilityAgentKind)',
      defaultsMemo,
    );
    expect(controlledDefaultPos).toBeGreaterThan(defaultsMemo);
    expect(recallPos).toBeGreaterThan(controlledDefaultPos);
  });

  it('候选电脑去掉被控电脑本身,并入同账号可用分享;不支持时不传', () => {
    const start = draftRouteSource.indexOf('const remoteAgentDevices = useMemo(() => {');
    expect(start).toBeGreaterThan(0);
    const branchEnd = draftRouteSource.indexOf(': undefined;', start);
    const controlledBranch = draftRouteSource.slice(start, branchEnd);
    expect(controlledBranch).toContain('if (effectiveDeviceLinkDeviceId) {');
    expect(controlledBranch).toContain('selectControlledTaskAgentDevices({');
    expect(controlledBranch).toContain('controlledDeviceId: effectiveDeviceLinkDeviceId,');
    expect(controlledBranch).toContain('shareDevices: providerShareDevices,');
    expect(draftRouteSource).toContain('useProviderShareAgentDevices([effectiveAgentDeviceId], effectiveDeviceLinkDeviceId)');
  });

  it('选了另一台电脑时模型目录跟着那台', () => {
    expect(draftRouteSource).toContain(
      'effectiveAgentDeviceId ?? effectiveDeviceLinkDeviceId, controlledModelRoute.catalogHostDeviceId,',
    );
  });

  it('另一台电脑的模型也写回被控电脑的新建草稿，且只在被控电脑支持时写；选回被控电脑自己的模型时不带那台电脑', () => {
    const push = draftRouteSource.indexOf('const pushActiveDraftPref = useCallback(');
    expect(push).toBeGreaterThan(0);
    const guard = draftRouteSource.indexOf('if (agentDevice && !taskComputerAcceptsAgentDevicePref) return;', push);
    const invoke = draftRouteSource.indexOf("'maker:apply-new-maker-draft-pref'", push);
    expect(guard).toBeGreaterThan(push);
    expect(invoke).toBeGreaterThan(guard);
    const body = draftRouteSource.slice(push, draftRouteSource.indexOf('.catch(() => {});', invoke));
    expect(body).toContain('options?.taskComputerSelection ? null');
    expect(body).toContain('agentDeviceId: agentDevice.deviceId');
    expect(draftRouteSource).toContain(
      'taskComputerCapabilities.capabilities?.supportsNewMakerAgentDevicePref === true;',
    );
    expect(remoteDraftHooksSource).toContain('if (capabilities && !effectiveAgentDeviceId) {');
  });

  it('权限在被控电脑上生效:换 Agent 所在电脑沿用被控电脑草稿的权限档,被夹掉时也不掺本机偏好', () => {
    expect(draftRouteSource).toContain(
      "(isAgentDeviceDraft && !isDeviceLinkDraft) || remoteDraftState.status === 'ready';",
    );
    expect(draftRouteSource).toContain('? { ...recalled, permissionMode: taskComputerPermission }');
    expect(draftRouteSource).toContain(
      '...(taskComputerPermission ? { permissionMode: taskComputerPermission } : {}),',
    );
    const start = draftRouteSource.indexOf('const chatInitialPermissionMode = isDeviceLinkDraft');
    const block = draftRouteSource.slice(start, draftRouteSource.indexOf(';\n', start));
    const remote = block.indexOf('remoteDraftState.value?.permissionMode');
    const local = block.indexOf('chatPrefs.permissionMode)');
    expect(remote).toBeGreaterThan(0);
    expect(local).toBeGreaterThan(remote);
  });

  it('来源与协同 Worker 只用那台电脑开放了远程调用的供应商(那台是最终裁决方)', () => {
    expect(draftRouteSource).toContain(
      '() => (effectiveAgentDeviceId ? remoteAgentProviders(deviceProviders) : deviceProviders),',
    );
    expect(draftRouteSource.split('deviceProviders: agentCatalogProviders,').length - 1).toBe(2);
    const initialProvider = draftRouteSource.indexOf('const chatInitialProviderId = useMemo');
    expect(initialProvider).toBeGreaterThan(0);
    const providerMemo = draftRouteSource.slice(
      initialProvider,
      draftRouteSource.indexOf('\n  const ', initialProvider),
    );
    expect(providerMemo).toContain('effectiveSourceIdForModel(\n      targetSelectableProviders,');
    expect(
      draftRouteSource.match(/draftEnableOrcaOptions\(\s*effectiveCollab,\s*agentCatalogProviders,/g),
    ).toHaveLength(2);
  });

  it('选回被控电脑的模型:这次选择作为被控电脑目录的种子并写穿被控端,不写本机草稿', () => {
    const start = draftRouteSource.indexOf(
      'if (switchesAgentDevice && isDeviceLinkDraft && effectiveDeviceLinkDeviceId) {',
    );
    expect(start).toBeGreaterThan(0);
    const branch = draftRouteSource.slice(start, draftRouteSource.indexOf('return;', start));
    expect(branch).toContain('seedSwitchedCatalog(effectiveDeviceLinkDeviceId);');
    expect(branch).toContain('{ taskComputerSelection: true },');
    expect(branch).toContain('patchDraft({ agentDeviceId: null, agentDeviceName: null });');
    expect(branch).not.toContain('patchVendorPrefs(');
  });

  it('同一台被控电脑重新验证时不拿它的能力快照覆盖另一台电脑的选择', () => {
    expect(draftRouteSource).toContain(
      'if (req.remoteSnapshot && !deviceChanged && effectiveAgentDeviceId) {',
    );
  });

  it('普通发送与新建目标都把 agentDeviceId 交给被控电脑', () => {
    expect(draftRouteSource.split('agentDeviceId: routeAgentDeviceId,').length - 1).toBe(2);
  });

  it('两条标识都显示:上一条写任务在哪台,下一条写 Agent 在哪台', () => {
    expect(draftRouteSource).toContain("? 'ccAgent.draft.agentDeviceElsewhereBanner'");
    const deviceBanner = draftRouteSource.indexOf("t('ccAgent.draft.remoteDialogueBanner'");
    const agentBanner = draftRouteSource.indexOf("'ccAgent.draft.agentDeviceElsewhereBanner'");
    expect(agentBanner).toBeGreaterThan(deviceBanner);
  });
});

describe('输入框:草稿的模型面板', () => {
  it('建到被控电脑的草稿也给远程 Agent 入口,先列被控电脑的目录与它的镜像记忆', () => {
    const start = chatInputSource.indexOf(
      'const remoteAgentOptions = useMemo<RemoteAgentSelectorOptions | undefined>(',
    );
    expect(start).toBeGreaterThan(0);
    const block = chatInputSource.slice(start, chatInputSource.indexOf('\n  );\n', start));
    expect(block).toContain('!sessionId &&');
    expect(block).toContain('agentLocationAware &&');
    expect(block).not.toContain('!deviceLinkDeviceId');
    expect(block).toContain('...(deviceLinkDeviceId ? { homeDeviceId: deviceLinkDeviceId } : {}),');
    expect(block).toContain(
      '...(taskComputerModelMemory ? { localModelMemory: taskComputerModelMemory } : {}),',
    );
  });

  it('选回任务所在电脑时档位记进那份记忆(被控电脑的镜像),不写本机预设', () => {
    const start = chatInputSource.indexOf('const handleUnifiedDraftSelect = useCallback(');
    const block = chatInputSource.slice(start, chatInputSource.indexOf('onUnifiedDraftSelect?.({', start));
    expect(block).toContain(': taskComputerModelMemory;');
    expect(block).not.toContain(': LOCAL_MODEL_MEMORY;');
  });
});
