/**
 * 远程 Agent · 已建任务换电脑的渲染端接线(2026-10-07 用户裁决:选模型即可换 Agent 位置)。
 *
 * 起因:Agent 在另一台电脑运行的任务里选了本机模型,选择被转给那台电脑报 Model not found,
 * 之后每次发送都卡住。这里锁住渲染端的几条不变量:
 *   1. 面板浏览的不是 Agent 落点那台的目录时,同引擎 / 跨引擎两条会话链路都改道给 onRelocate;
 *   2. 换位置带着目标电脑进切换事务,意图期内的后续改选沿用意图里的电脑;
 *   3. 意图期内模型目录跟随意图里的电脑,选回任务当前所在电脑不带位置;
 *   4. 只对本机任务、或支持远程 Agent 的被控电脑上的任务开放,且要能走切换事务(SSH / 旧被控端 /
 *      共享任务访客 / 协同任务不开放)。
 *
 * 2026-10-09 起被控电脑上的任务也开放(用户反馈:A 远控 B 的任务选不到 C 的远程供应商,手机能)。
 */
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
    // 默认:带上正在浏览的那台电脑。
    expect(call).toMatch(/:\s*\{[^{}]*\bagentDevice:\s*remoteBrowseDevice[,\s}]/);
    // 任务归组、在组那一项里选同一供应商:留在此刻运行的那台,只换模型(provider-groups.md §10)。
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

  it('回声匹配把位置算进意图;登记时写入位置;换电脑不写本机新建任务记忆', () => {
    expect(chatInputSource).toContain('registeredIntent.agentDeviceId === relocateTo;');
    expect(chatInputSource).toContain(
      '...(relocateTo !== undefined ? { agentDeviceId: relocateTo } : {}),',
    );
    // 换电脑只把档位记进目标目录的记忆,不走写新建任务记忆的 syncSessionDraftModelPrefs。
    expect(chatInputSource.split('if (relocateTo !== undefined) {').length - 1).toBe(2);
    expect(chatInputSource).not.toContain('if (relocateTo === undefined) syncSessionDraftModelPrefs(');
  });

  it('意图期内目录跟随意图里的电脑', () => {
    expect(chatInputSource).toContain(
      'const catalogDeviceId = modelCatalogKey(effectiveAgentDeviceId ?? deviceLinkDeviceId ?? undefined, catalogHostDeviceId);',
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
      // 草稿(还没有 sessionId)的落点只来自候选电脑;已建任务另看当前与挂着的位置。
      '(!sessionId ||',
      'controlledTaskAgentLocationReadable({',
    ]) {
      expect(block).toContain(guard);
    }
    expect(chatInputSource).toContain(
      'const agentLocationAware = !deviceLinkDeviceId || deviceLinkAgentLocation;',
    );
    // 不支持时位置一律按被控电脑处理,与改动前相同。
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
    // 只有浏览其他电脑时才按「允许被远程调用」裁剪;被控电脑自己的目录照远程控制列全部。
    expect(selectorSource).toContain(
      'const remoteAgentBrowsing = remoteAgent !== undefined && remoteBrowse !== null;',
    );
    // 退化到单设备路径但 deviceId 仍指向远程 Agent 设备时，同样必须过滤 remoteInvocationEnabled 并保留当前已选来源例外。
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
      '(!remoteBrowse.providerId || matchedGroup.providerIds.includes(remoteBrowse.providerId))',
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
      'controlledAgentDeviceId ?? remoteDeviceId ?? agentDeviceId, controlledModelRoute.catalogHostDeviceId,',
    );
    expect(sessionViewSource).toContain('deviceLinkDeviceName={controlledDeviceName}');
  });

  it('Agent 在分享上:按分享目录显示,暂停的当前位置仍保留,其他可用分享也能选', () => {
    // 2026-10-10 用户反馈:A 远控 B 上用分享供应商的任务,模型按钮显示「模型信息暂不可用」。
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
    // ChatInput 只认调用方放进候选的分享。
    const inputStart = chatInputSource.indexOf('const deviceLinkAgentLocation =');
    expect(chatInputSource.slice(inputStart, inputStart + 800)).toContain(
      'readableShareIds: new Set(remoteAgentDevices.map((device) => device.deviceId)),',
    );
  });
});
