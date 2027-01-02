import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (relative: string): string =>
  readFileSync(resolve(__dirname, relative), 'utf8').replace(/\r\n/g, '\n');

const selectorSource = read('../components/new-chat/ModelSelector.tsx');
const chatInputSource = read('../components/new-chat/ChatInput.tsx');
const sessionViewSource = read('../features/cc-agent/CCAgentSessionView.tsx');

describe('ModelSelector:浏览别的电脑的目录时改道换位置', () => {
  it('只在已建任务、且浏览的不是落点目录时改道', () => {
    expect(selectorSource).toContain(
      'remoteAgent?.onRelocate && !onUnifiedSelect && !browsingSelectedCatalog',
    );
  });

  it('行选中在同引擎会话链路之前先走 relocate', () => {
    const relocateBranch = selectorSource.indexOf('if (relocate) {');
    const sessionApply = selectorSource.indexOf('return applyUnifiedSessionSelect({', relocateBranch);
    expect(relocateBranch).toBeGreaterThan(0);
    expect(sessionApply).toBeGreaterThan(relocateBranch);
  });

  it('跨引擎行也改道:替换 onCrossEngineSelect / onCrossEngineConfigure,并把整份过滤器交给面板', () => {
    const filter = selectorSource.indexOf('const panelSessionEngineFilter =');
    expect(filter).toBeGreaterThan(0);
    expect(selectorSource.indexOf('onCrossEngineSelect: (args', filter)).toBeGreaterThan(filter);
    expect(selectorSource.indexOf('onCrossEngineConfigure: (args', filter)).toBeGreaterThan(filter);
    expect(selectorSource).toContain(
      '{...(panelSessionEngineFilter ? { sessionEngineFilter: panelSessionEngineFilter } : {})}',
    );
  });

  it('改道的行带上所属电脑', () => {
    const start = selectorSource.indexOf('relocate!(');
    expect(start).toBeGreaterThan(0);
    const call = selectorSource.slice(start, selectorSource.indexOf('.then(', start));
    expect(call).toMatch(/:\s*\{[^{}]*\bagentDevice:\s*remoteBrowseDevice[,\s}]/);
    expect(call).toMatch(/\?\s*\{[^{}]*\bproviderId:\s*currentProviderId,\s*agentDevice:\s*currentAgentDevice[,\s}]/);
  });
});

describe('ChatInput:换位置进切换事务', () => {
  it('位置来自显式选择,否则沿用意图里的电脑;与任务当前所在电脑相同就不带', () => {
    expect(chatInputSource).toContain(
      'overrides?.agentDeviceId !== undefined ? overrides.agentDeviceId : pendingAgentDeviceId;',
    );
    expect(chatInputSource).toContain('requestedAgentDeviceId !== agentDeviceId');
    const start = chatInputSource.indexOf('const switchOptions = {');
    expect(start).toBeGreaterThan(0);
    const options = chatInputSource.slice(start, chatInputSource.indexOf('};', start));
    expect(options).toContain('...(relocateTo !== undefined ? { agentDeviceId: relocateTo } : {})');
    expect(options).toContain('!deviceLinkDeviceId && confirmedContextWindow !== undefined');
    const invoke = chatInputSource.indexOf('await switchApi.switchSessionAgent(', start);
    expect(invoke).toBeGreaterThan(start);
    expect(chatInputSource.slice(invoke, chatInputSource.indexOf(')', invoke))).toContain('switchOptions,');
  });

  it('回声匹配把位置算进意图;登记时写入位置;换电脑后把模型选择写回任务所在电脑', () => {
    const match = chatInputSource.match(/const registeredIntentMatchesCurrent =[^;]+;/)?.[0];
    expect(match?.replace(/\s+/g, ' ')).toContain(
      '&& (registeredIntent.agentDeviceId === relocateTo || ' +
      '(registeredIntentRev !== intentRevAtSend && registeredIntent.agentDeviceId === null && ' +
      'relocateTo === undefined && agentDeviceId === null && !deviceLinkDeviceId && !remoteHostId));',
    );
    expect(chatInputSource).toContain(
      '...(relocateTo !== undefined ? { agentDeviceId: relocateTo } : {}),',
    );
    expect(chatInputSource.split('if (relocateTo !== undefined) {').length - 1).toBe(2);
    expect(chatInputSource.split('syncRelocatedModelPrefs(relocateTo, targetAgentKind,').length - 1).toBe(2);
    expect(chatInputSource).toContain('syncSessionDraftModelPrefs(modelId, patch, relocatedDraftPrefSyncOptions({');
    expect(chatInputSource).not.toContain('if (relocateTo === undefined) syncSessionDraftModelPrefs(');
  });

  it('意图期内目录跟随意图里的电脑', () => {
    expect(chatInputSource).toContain(
      'const pluginEngineShareCatalogSkipped =\n    isProviderShareAgentDeviceId(effectiveAgentDeviceId)',
    );
    expect(chatInputSource).toContain(
      'const catalogDeviceId = modelCatalogKey(\n    (pluginEngineShareCatalogSkipped ? undefined : effectiveAgentDeviceId) ?? deviceLinkDeviceId ?? undefined,\n    catalogHostDeviceId,\n  );',
    );
  });

  it('只对本机任务、或支持远程 Agent 的被控端任务开放,且要能走切换事务', () => {
    expect(chatInputSource).toContain(
      'if (!sessionId || !agentLocationAware || remoteHostId || !sessionEngineFilter ||\n' +
        '        sessionOrcaRole === undefined ||\n' +
        '        (sessionOrcaRole !== null && deviceLinkDeviceId && !hostSupportsOrcaAgentRelocation) ||\n' +
        '        (sessionOrcaRemoteWorker && deviceLinkDeviceId && !hostSupportsOrcaRemoteWorkerAgentRelocation)) return undefined;',
    );
    expect(chatInputSource).toContain('agentDeviceId: selection.agentDevice?.deviceId ?? null,');
  });
});

describe('被控电脑上的任务:换 Agent 所在电脑', () => {
  it('只在调用方传了候选电脑(被控端支持)、不是 SSH / 共享任务访客时开放;已建任务还要位置本机读得到', () => {
    const start = chatInputSource.indexOf('const deviceLinkAgentLocation =');
    expect(start).toBeGreaterThan(0);
    const block = chatInputSource.slice(start, chatInputSource.indexOf('}));\n', start));
    for (const guard of [
      '!!deviceLinkDeviceId',
      '!remoteHostId',
      '!sharedGuest',
      'remoteAgentDevices !== undefined',
      '(!sessionId ||',
      'controlledTaskAgentLocationReadable({',
    ]) {
      expect(block).toContain(guard);
    }
    expect(chatInputSource).toContain(
      'const agentLocationAware = !deviceLinkDeviceId || deviceLinkAgentLocation;',
    );
    expect(chatInputSource).toContain(
      'const agentDeviceId = agentLocationAware ? (_agentDeviceId ?? null) : null;',
    );
  });

  it('换位置带给被控端的前提与面板入口同一个判定', () => {
    const start = chatInputSource.indexOf('const resolveRelocateTo = () => {');
    expect(start).toBeGreaterThan(0);
    expect(chatInputSource.slice(start, start + 400)).toContain('return agentLocationAware &&');
    expect(chatInputSource).toContain('const relocateTo = resolveRelocateTo();');
  });

  it('面板不浏览其他电脑时列被控电脑的目录与它的镜像记忆', () => {
    expect(chatInputSource).toContain(
      '...(deviceLinkDeviceId ? { homeDeviceId: deviceLinkDeviceId } : {}),',
    );
    expect(chatInputSource).toContain(
      '...(taskComputerModelMemory ? { localModelMemory: taskComputerModelMemory } : {}),',
    );
    expect(selectorSource).toContain(
      'const deviceId = remoteAgent ? (remoteBrowse?.deviceId ?? homeDeviceId) : deviceIdProp;',
    );
    expect(selectorSource).toContain(
      'const remoteAgentBrowsing = remoteAgent !== undefined && remoteBrowse !== null;',
    );
    expect(selectorSource).toContain(
      'const catalogTargetDeviceId = deviceId ? (parseModelCatalogKey(deviceId)?.agentDeviceId ?? deviceId) : null;',
    );
    expect(selectorSource).toContain(
      'const remoteAgentCatalogOnly = !remoteAgent && Boolean(fallbackAgentDeviceId && catalogTargetDeviceId === fallbackAgentDeviceId);',
    );
    expect(selectorSource).toContain(
      'const filterRemoteInvocationOnly = remoteAgentBrowsing || remoteAgentCatalogOnly;',
    );
    expect(selectorSource).toContain(
      'fallbackAgentDeviceId={agentDevice?.deviceId ?? null}',
    );
  });

  it('老会话远程设备失权或目录不支持时：保留多设备 rail 且目录结算后回退浏览本机', () => {
    expect(chatInputSource).toContain(
      'const hasRemoteAgentRail =\n    agentLocationAware && !remoteHostId && Boolean(remoteAgentDevices && remoteAgentDevices.length > 0);',
    );
    expect(chatInputSource).toContain(
      'const unifiedModelPanelEnabled = !catalogDeviceId || !remoteProviders.unsupported || hasRemoteAgentRail;',
    );
    expect(selectorSource).toContain(
      "const unifiedPanel = useUnifiedPanel && (configurationEnabled === 'harness' || remoteAgent !== undefined || !(deviceId && remoteProviders.unsupported));",
    );
    expect(selectorSource).toContain(
      'const unifiedPanel = useUnifiedPanel && (remoteAgent !== undefined || !(deviceId && remoteProviders.unsupported));',
    );
    expect(selectorSource).toContain(
      'if (!remoteAgent || !remoteBrowse || remoteBrowseTouched) return;',
    );
    expect(selectorSource).toContain(
      'if (!remoteAgentDevices?.some((device) => device.deviceId === remoteBrowse.deviceId)) return;',
    );
    expect(selectorSource).toContain(
      'if (remoteProviders.loading || (remoteProviders.error && !remoteProviders.unsupported)) return;',
    );
    expect(selectorSource).toContain(
      'const sharedProviders = remoteAgentProviders(remoteProviders.providers);',
    );
    expect(selectorSource).toContain('setRemoteBrowse(null);');
  });

  it('会话视图:候选电脑去掉被控电脑本身,并入全部可用分享;目录跟随 Agent 所在电脑', () => {
    expect(sessionViewSource).toContain('controlledTaskSupportsAgentLocation(session) &&');
    expect(sessionViewSource).toContain('!isSharedTaskPeer(remoteDeviceId) &&');
    const branch = sessionViewSource.indexOf(
      'if (remoteDeviceId) {\n      if (controlledModelRoute.catalogHostDeviceId) return controlledModelRoute.devices;',
    );
    expect(branch).toBeGreaterThan(0);
    const remoteBranch = sessionViewSource.slice(
      branch,
      sessionViewSource.indexOf(': undefined;', branch),
    );
    expect(remoteBranch).toContain('selectControlledTaskAgentDevices({');
    expect(remoteBranch).toContain('shareDevices: providerShareDevices,');
    expect(sessionViewSource).toContain(
      'const pluginEngineShareCatalogSkipped =\n    pluginEngineTask && !agentSwitchIntent && isProviderShareAgentDeviceId(controlledAgentDeviceId ?? agentDeviceId);',
    );
    expect(sessionViewSource).toContain(
      'pluginEngineShareCatalogSkipped\n      ? remoteDeviceId\n      : (controlledAgentDeviceId ?? remoteDeviceId ?? agentDeviceId),\n    controlledModelRoute.catalogHostDeviceId,',
    );
    expect(sessionViewSource).toContain('deviceLinkDeviceName={controlledDeviceName}');
  });

  it('Agent 在分享上:按分享目录显示,暂停的当前位置仍保留,其他可用分享也能选', () => {
    const start = sessionViewSource.indexOf('const controlledShareIds = useMemo(');
    expect(start).toBeGreaterThan(0);
    const block = sessionViewSource.slice(start, sessionViewSource.indexOf('[remoteDeviceId,', start));
    expect(block).toContain('controlledTaskReadableShareIds({');
    expect(block).toContain('agentDeviceId: session?.agentDeviceId,');
    expect(block).toContain('isReceived: isReceivedProviderShare,');
    expect(sessionViewSource).toContain(
      '...(controlledShareIds ? { readableShareIds: controlledShareIds } : {}),',
    );
    const branch = sessionViewSource.indexOf(
      'if (remoteDeviceId) {\n      if (controlledModelRoute.catalogHostDeviceId) return controlledModelRoute.devices;',
    );
    const remoteBranch = sessionViewSource.slice(
      branch,
      sessionViewSource.indexOf(': undefined;', branch),
    );
    expect(remoteBranch).toContain('shareDevices: providerShareDevices,');
    expect(sessionViewSource).toContain('useProviderShareAgentDevices([session?.agentDeviceId, pendingAgentDeviceId], remoteDeviceId)');
    const inputStart = chatInputSource.indexOf('const deviceLinkAgentLocation =');
    expect(chatInputSource.slice(inputStart, inputStart + 800)).toContain(
      'readableShareIds: new Set(remoteAgentDevices.map((device) => device.deviceId)),',
    );
  });
});
