import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { isSharedTaskPeer, sharedTaskHostPeer } from '@cindy/device-link';

import { describe, expect, it } from 'vitest';

const read = (relativePath: string): string =>
  readFileSync(resolve(__dirname, '..', relativePath), 'utf8').replace(/\r\n/g, '\n');

describe('remote Orca Worker creation context', () => {
  it('uses SSH-filtered candidates for remote-project models and provider selection', () => {
    const draft = read('features/cc-agent/NewMakerDraftRoute.tsx');
    const start = draft.indexOf('const selection = await loadSshSessionModelSelection(');
    const end = draft.indexOf('const newSession = await createSession(', start);
    expect(start).toBeGreaterThan(-1);
    const selection = draft.slice(start, end);
    expect(selection).toContain('providers: localProviders');
    expect(selection).toContain('agentKind: capabilityAgentKind');
    expect(selection).toContain('if (!selection.ok)');
    // Behavioral filtering and source pinning are covered in sshSessionModelSelection.test.ts.
    expect(selection).toContain('target.hostId');
    expect(read('components/settings/RemoteHostDetail.tsx')).toContain('loadSshSessionModelSelection(hostId)');
  });

  it('writes the SSH no-effort sentinel instead of omitting the session field', () => {
    const draft = read('features/cc-agent/NewMakerDraftRoute.tsx');
    const start = draft.indexOf('const newSession = await createSession(');
    const end = draft.indexOf('if (!newSession)', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(draft.slice(start, end)).toContain("effort: sshEffort ?? '',");
  });
  it('scopes capabilities, providers, and the nested model selector to the controlled device', () => {
    const popover = read('features/cc-agent/CreateWorkerPopover.tsx');

    // #8010：能力、供应商和嵌套选择器共用宿主作用域；整机执行仍读执行电脑。
    // 行为与实际提交 ID 由 CreateWorkerPopover.test.tsx 验证，此处保留跨文件接线约束。
    expect(popover).toContain(
      'const catalogDeviceId = modelCatalogKey(deviceId, executionDeviceId ? undefined : catalogHostDeviceId);',
    );
    expect(popover).toContain("useAgentCapabilities(executionDeviceUnavailable ? null : 'claude-code', catalogDeviceId)");
    expect(popover).toContain("useAgentCapabilities(executionDeviceUnavailable ? null : 'codex', catalogDeviceId)");
    expect(popover).toContain('useDeviceProviders(executionDeviceUnavailable ? undefined : catalogDeviceId)');
    expect(popover).toContain('useModelPickerAgents(agent, catalogDeviceId, !executionDeviceUnavailable)');
    expect(popover).toContain(
      'providersUnsupported: deviceId ? remoteProviders.unsupported : false',
    );
    expect(popover).toContain('!remoteModelListBlocked');
    expect(popover).toContain('deviceId={catalogDeviceId}');
  });

  it('blocks existing remote session sends while the model catalog is loading or failed', () => {
    const chatInput = read('components/new-chat/ChatInput.tsx');

    expect(chatInput).toContain('const remoteModelListStatus = resolveRemoteModelListStatus({');
    expect(chatInput).toContain("remoteModelListStatus !== 'ready'");
    expect(chatInput).toContain('if (remoteModelListBlocked) {');
    expect(chatInput).toContain('remoteModelListBlocked ||');

    const sendPreflightStart = chatInput.indexOf('// 预检(通用、provider-aware)');
    const sendPreflightEnd = chatInput.indexOf('// 评论截图并入发送附件', sendPreflightStart);
    expect(sendPreflightStart).toBeGreaterThan(-1);
    expect(sendPreflightEnd).toBeGreaterThan(sendPreflightStart);
    expect(chatInput.slice(sendPreflightStart, sendPreflightEnd)).toContain(
      '!(deviceLinkDeviceId && remoteProviders.unsupported)',
    );
  });

  it('passes the same device context through both Worker creation entry points', () => {
    const sessionView = read('features/cc-agent/CCAgentSessionView.tsx');
    const workerPanel = read('features/cc-agent/OrcaWorkerPanel.tsx');
    const workersTabBody = read(
      'features/right-sidebar/plugins/orca-workers/OrcaWorkersTabBody.tsx',
    );

    expect(sessionView).toContain('deviceId={remoteDeviceId}');
    expect(sessionView).toContain(
      "pluginEnginesEnabled={Boolean(remoteDeviceId || (session && !session.deviceLinkDeviceId)) && !session?.remoteHostId && !isSharedTaskPeer(remoteDeviceId ?? '')}",
    );
    expect(sessionView).toContain('projectSelectionEnabled={!!session && Boolean(remoteDeviceId || !session.deviceLinkDeviceId)}');
    expect(workerPanel).toContain('deviceId={deviceId ?? undefined}');
    expect(workerPanel).toContain('projectSelectionEnabled={deviceId !== undefined}');
    expect(workerPanel).toContain(
      "pluginEnginesEnabled={deviceId !== undefined && !sshRemote && !isSharedTaskPeer(deviceId ?? '')}",
    );
    expect(workersTabBody).toContain('deviceId: ctx.deviceLinkDeviceId');
  });

  it.each([
    [undefined, {}, true],
    ['peer', { deviceLinkDeviceId: 'peer' }, true],
    ['peer', undefined, false],
    [undefined, undefined, false],
    [undefined, { deviceLinkDeviceId: 'peer' }, false],
    ['peer', { remoteHostId: 'ssh' }, false],
    [undefined, { remoteHostId: 'ssh' }, false],
    [sharedTaskHostPeer('st-1', 'peer'), {}, false],
  ] as const)('gates execution devices in existing session %s / %j: %s', (remoteDeviceId, session, expected) => {
    const sessionView = read('features/cc-agent/CCAgentSessionView.tsx');
    const expression = sessionView.match(/executionDevicesEnabled=\{([^}]+)\}/)?.[1];
    expect(expression).toBeDefined();
    expect(runInNewContext(expression!, { remoteDeviceId, session, isSharedTaskPeer })).toBe(expected);
  });

  it('never uses the controller API key to gate a remote model row', () => {
    const selector = read('components/new-chat/ModelSelector.tsx');

    // 本地会话按 codex/ + hasSavedKey 准入,但该 key gate 只属于 XD 网关折扣路由,
    // 自定义(user)供应商的同前缀模型不受 Cindy 登录门禁(#1568);SSH 远程额外按订阅
    // 直连前缀禁用(不可路由)。device-link 远程在目录未就绪或真实读取失败时禁用旧行，
    // 只有明确判定老被控端不支持 provider:list 时才回退 capabilities flat list；
    // 任一远程路径都不得回退到 controller key 判定。
    expect(selector).toContain('if (!deviceId) {');
    expect(selector).toContain('if (subscriptionDirectDisabledReason(id)) return true;');
    expect(selector).toContain("if (isCustomRoutedProvider(provider)) return false;");
    expect(selector).toContain('return isCodexGatewayWireModel(id) && !hasSavedKey;');
    expect(selector).toContain("if (remoteModelListStatus !== 'ready') return true;");
    // The old-host fallback is covered through the rendered picker in offlineAgentModelPanel.test.tsx.
    expect(selector).toContain('const rowAgentKind = rowAgent ?? resolveVisibleModelAgentKind({');
    expect(selector).toContain('providerOffersModel(provider, id, rowAgentKind)');
  });
});
